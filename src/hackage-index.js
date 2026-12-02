// A copy of the Hackage package index in D1.
// Hackage only appends entries to 01-index.tar, so each sync reads the bytes after the saved offset.
import { NAME, VERSION, digest } from '../documentation/contract.js';
import { limitedBytes } from './http.js';

export const HACKAGE = 'https://hackage.haskell.org';
export const CHUNK_SIZE = 4 * 1024 * 1024;
// The site uses the copy only when a sync read the complete index during this period.
export const MAX_AGE = 3 * 3600;
const LEASE = 15 * 60;
const BLOCK = 512;
const BATCH = 100;
const USER_AGENT = 'aihc-hackage/0.1 (https://hackage.aihc.app)';
const now = () => Math.floor(Date.now() / 1000);
const text = bytes => new TextDecoder().decode(bytes);

function field(header, start, end) {
  const bytes = header.subarray(start, end);
  const nul = bytes.indexOf(0);
  return text(nul < 0 ? bytes : bytes.subarray(0, nul));
}
function octal(header, start, end) {
  const value = field(header, start, end).trim();
  if (!/^[0-7]+$/.test(value)) throw new Error('The Hackage index contains an invalid tar header.');
  return parseInt(value, 8);
}

// Read the complete tar entries in bytes. offset is the index position of bytes[0].
// The result stops before an incomplete entry or at the end-of-archive block.
export function parseIndexEntries(bytes, offset = 0) {
  const entries = [];
  let position = 0;
  let end = false;
  while (position + BLOCK <= bytes.length) {
    const header = bytes.subarray(position, position + BLOCK);
    if (header.every(byte => byte === 0)) { end = true; break; }
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (sum !== octal(header, 148, 156)) throw new Error('The Hackage index contains a tar header with an incorrect checksum.');
    const size = octal(header, 124, 136);
    const total = BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (position + total > bytes.length) break;
    const name = field(header, 0, 100);
    const prefix = field(header, 257, 262) === 'ustar' ? field(header, 345, 500) : '';
    const type = header[156];
    entries.push({
      offset: offset + position, path: prefix ? `${prefix}/${name}` : name, regular: type === 48 || type === 0,
      mtime: octal(header, 136, 148), data: bytes.slice(position + BLOCK, position + BLOCK + size),
    });
    position += total;
  }
  return { entries, consumed: position, end };
}

// Return the package name and version for a Cabal file entry, or the package name for a preferred-versions entry.
export function classifyEntry(path) {
  const cabal = /^([^/]+)\/([^/]+)\/([^/]+)\.cabal$/.exec(path);
  if (cabal && cabal[1] === cabal[3] && NAME.test(cabal[1]) && VERSION.test(cabal[2])) return { kind: 'cabal', name: cabal[1], version: cabal[2] };
  const preferred = /^([^/]+)\/preferred-versions$/.exec(path);
  if (preferred && NAME.test(preferred[1])) return { kind: 'preferred', name: preferred[1] };
  return null;
}

// Remove the package name from a preferred-versions file. The result is a Cabal version range.
export function preferredRanges(name, bytes) {
  const lines = text(bytes).split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('--'));
  const value = lines.join(' ');
  return value === name ? '' : value.startsWith(`${name} `) ? value.slice(name.length + 1).trim() : value;
}

const parts = version => version.split('.').map(Number);
export function compareVersions(a, b) {
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
}
function clause(value) {
  const match = /^(==|>=|<=|>|<|\^>=)\s*(\d+(?:\.\d+)*)(\.\*)?$/.exec(value.trim());
  if (!match || (match[3] && match[1] !== '==')) return null;
  const [, op, bound, wildcard] = match;
  if (wildcard) return version => version === bound || version.startsWith(`${bound}.`);
  if (op === '^>=') {
    const limit = parts(bound);
    const upper = limit.length > 1 ? `${limit[0]}.${limit[1] + 1}` : `${limit[0]}.1`;
    return version => compareVersions(version, bound) >= 0 && compareVersions(version, upper) < 0;
  }
  return version => {
    const order = compareVersions(version, bound);
    return op === '==' ? order === 0 : op === '>=' ? order >= 0 : op === '<=' ? order <= 0 : op === '>' ? order > 0 : order < 0;
  };
}
// Return a test for a Cabal version range, or null if the range syntax is not supported.
// The index uses only comparisons, "==x.*", "&&", and "||". "&&" binds more tightly than "||".
export function versionRange(ranges) {
  const value = ranges.trim();
  if (!value || value === '-any') return () => true;
  if (value === '-none') return () => false;
  const alternatives = value.split('||').map(part => part.split('&&').map(clause));
  if (alternatives.some(part => part.some(test => !test))) return null;
  return version => alternatives.some(part => part.every(test => test(version)));
}

async function state(env) {
  return env.DB.prepare('SELECT next_offset, index_length, checked_at, synced_at, lease_id, lease_until FROM hackage_index_state WHERE id=1').first();
}

// Take the sync lease. Only one Workflow instance reads the index at a time.
export async function acquireLease(env, id) {
  const time = now();
  const result = await env.DB.prepare('UPDATE hackage_index_state SET lease_id=?, lease_until=? WHERE id=1 AND (lease_id IS NULL OR lease_id=? OR lease_until<?)')
    .bind(id, time + LEASE, id, time).run();
  return result.meta.changes === 1;
}
export async function releaseLease(env, id) {
  await env.DB.prepare('UPDATE hackage_index_state SET lease_id=NULL, lease_until=NULL WHERE id=1 AND lease_id=?').bind(id).run();
}

// Read the index length from the Hackage snapshot. The snapshot is less than 1 KiB.
export async function readIndexLength(env, fetcher = fetch) {
  const response = await fetcher(`${HACKAGE}/snapshot.json`, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Hackage returned status ${response.status} for snapshot.json.`); }
  const snapshot = JSON.parse(text(await limitedBytes(response, 64 * 1024)));
  const length = snapshot?.signed?.meta?.['<repo>/01-index.tar']?.length;
  if (!Number.isSafeInteger(length) || length < 2 * BLOCK || length % BLOCK) throw new Error('The Hackage snapshot has an invalid index length.');
  const saved = await state(env);
  if (length < saved.index_length) throw new Error('The Hackage index is shorter than at the last sync.');
  await env.DB.prepare('UPDATE hackage_index_state SET index_length=?, checked_at=? WHERE id=1').bind(length, now()).run();
  return length;
}

// Copy the next part of the index. length is the index length from readIndexLength.
// A repeated call for the same bytes does not change the data, because each entry offset is unique.
export async function syncIndexChunk(env, { length, lease, fetcher = fetch, chunkSize = CHUNK_SIZE }) {
  const saved = await state(env);
  if (lease && saved.lease_id !== lease) throw new Error('Another sync holds the Hackage index lease.');
  const start = saved.next_offset;
  // The archive ends with two zero blocks.
  if (start + 2 * BLOCK >= length) return { done: true, offset: start, entries: 0 };
  const last = Math.min(start + chunkSize, length) - 1;
  const response = await fetcher(`${HACKAGE}/01-index.tar`, {
    redirect: 'manual', signal: AbortSignal.timeout(60000), headers: { Range: `bytes=${start}-${last}`, 'User-Agent': USER_AGENT },
  });
  if (response.status !== 206) { await response.body?.cancel(); throw new Error(`Hackage returned status ${response.status} for an index range.`); }
  const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get('content-range') || '');
  if (!range || Number(range[1]) !== start) { await response.body?.cancel(); throw new Error('Hackage returned a different index range.'); }
  const bytes = await limitedBytes(response, chunkSize);
  const { entries, consumed, end } = parseIndexEntries(bytes, start);
  if (!consumed && !end) throw new Error('An index entry is larger than the sync chunk.');
  const statements = [];
  let cabalFiles = 0;
  for (const entry of entries) {
    const kind = entry.regular && classifyEntry(entry.path);
    if (kind?.kind === 'cabal') {
      cabalFiles++;
      // The revision is the number of earlier entries for the same version.
      statements.push(env.DB.prepare(`INSERT INTO hackage_cabal (name, version, revision, index_offset, uploaded_at, sha256, cabal)
        SELECT ?1, ?2, COALESCE((SELECT MAX(revision) + 1 FROM hackage_cabal WHERE name=?1 AND version=?2), 0), ?3, ?4, ?5, ?6
        WHERE NOT EXISTS (SELECT 1 FROM hackage_cabal WHERE index_offset=?3)`)
        .bind(kind.name, kind.version, entry.offset, entry.mtime, await digest(entry.data), entry.data));
    } else if (kind?.kind === 'preferred') {
      statements.push(env.DB.prepare(`INSERT INTO hackage_preferred (name, ranges, index_offset) VALUES (?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET ranges=excluded.ranges, index_offset=excluded.index_offset, statuses=NULL WHERE excluded.index_offset > hackage_preferred.index_offset`)
        .bind(kind.name, preferredRanges(kind.name, entry.data), entry.offset));
    }
  }
  for (let i = 0; i < statements.length; i += BATCH) await env.DB.batch(statements.slice(i, i + BATCH));
  const offset = start + consumed;
  const update = await env.DB.prepare(`UPDATE hackage_index_state SET next_offset=MAX(next_offset, ?), lease_until=?
    WHERE id=1 AND (? IS NULL OR lease_id=?)`).bind(offset, now() + LEASE, lease ?? null, lease ?? null).run();
  if (update.meta.changes !== 1) throw new Error('Another sync holds the Hackage index lease.');
  return { done: end || offset + 2 * BLOCK >= length, offset, entries: cabalFiles };
}

export async function markSynced(env) {
  await env.DB.prepare('UPDATE hackage_index_state SET synced_at=? WHERE id=1').bind(now()).run();
}

// Return true if the copy is complete and recent.
export async function indexReady(env) {
  const row = await env.DB.prepare('SELECT synced_at FROM hackage_index_state WHERE id=1').first();
  return Boolean(row?.synced_at) && row.synced_at > now() - MAX_AGE;
}

function blob(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  throw new Error('The saved Cabal file has an unknown type.');
}

// Return the latest revision of a Cabal file, or null if the index does not contain the version.
export async function indexCabal(env, name, version) {
  const row = await env.DB.prepare('SELECT cabal FROM hackage_cabal WHERE name=? AND version=? ORDER BY revision DESC LIMIT 1').bind(name, version).first();
  return row ? blob(row.cabal) : null;
}

// Return one revision of a Cabal file, or null if the index does not contain it.
export async function indexCabalRevision(env, name, version, revision) {
  const row = await env.DB.prepare('SELECT cabal FROM hackage_cabal WHERE name=? AND version=? AND revision=?').bind(name, version, revision).first();
  return row ? blob(row.cabal) : null;
}

const STATUSES = ['normal', 'deprecated', 'unpreferred'];
// Get the Hackage version statuses for packages with a new preferred-versions entry.
// The index has one range for deprecated and unpreferred versions, so only Hackage can separate them.
// About 1,400 packages have such an entry, and few entries change each month.
export async function syncStatuses(env, { fetcher = fetch, limit = 50 } = {}) {
  const pending = await env.DB.prepare('SELECT name, index_offset FROM hackage_preferred WHERE statuses IS NULL ORDER BY name LIMIT ?').bind(limit).all();
  const statements = [];
  for (const { name, index_offset: offset } of pending.results) {
    const response = await fetcher(`${HACKAGE}/package/${name}.json`, { redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } });
    let statuses = {};
    if (response.status === 404) await response.body?.cancel();
    else if (!response.ok) { await response.body?.cancel(); throw new Error(`Hackage returned status ${response.status} for the versions of ${name}.`); }
    else statuses = JSON.parse(text(await limitedBytes(response, 1024 * 1024)));
    if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)
      || Object.entries(statuses).some(([version, status]) => !VERSION.test(version) || !STATUSES.includes(status))) {
      throw new Error(`Hackage returned an invalid version list for ${name}.`);
    }
    // The offset check keeps a newer entry from the index without statuses.
    statements.push(env.DB.prepare('UPDATE hackage_preferred SET statuses=? WHERE name=? AND index_offset=?').bind(JSON.stringify(statuses), name, offset));
  }
  if (statements.length) await env.DB.batch(statements);
  return { updated: statements.length, done: pending.results.length < limit };
}

// Return the versions of a package in the format of the Hackage /package/{name}.json API.
// Versions in the preferred range have "normal" status.
// For other versions, the statuses that syncStatuses saved from Hackage give "deprecated" or "unpreferred".
// Without saved statuses, these versions get "deprecated", which is the more frequent value.
export async function indexVersions(env, name) {
  const [versions, preferred] = await env.DB.batch([
    env.DB.prepare('SELECT DISTINCT version FROM hackage_cabal WHERE name=?').bind(name),
    env.DB.prepare('SELECT ranges, statuses FROM hackage_preferred WHERE name=?').bind(name),
  ]);
  const ranges = preferred.results[0]?.ranges ?? '';
  const saved = preferred.results[0]?.statuses ? JSON.parse(preferred.results[0].statuses) : null;
  let test = versionRange(ranges);
  if (!test) {
    console.warn(JSON.stringify({ event: 'hackage-index-range', name, ranges }));
    test = () => true;
  }
  const result = {};
  for (const { version } of versions.results.sort((a, b) => compareVersions(a.version, b.version))) {
    // A version after the saved statuses is not deprecated, because a deprecation changes the index entry.
    result[version] = test(version) ? 'normal' : saved ? (saved[version] === 'deprecated' ? 'deprecated' : 'unpreferred') : 'deprecated';
  }
  return result;
}
