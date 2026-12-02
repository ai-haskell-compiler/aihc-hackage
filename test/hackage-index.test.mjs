import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { tar } from './helpers/documentation.mjs';
import {
  acquireLease, classifyEntry, compareVersions, indexCabal, indexCabalRevision, indexReady, indexVersions, parseIndexEntries, preferredRanges,
  readIndexLength, releaseLease, syncIndexChunk, syncStatuses, markSynced, versionRange,
} from '../src/hackage-index.js';

const decode = bytes => new TextDecoder().decode(bytes);
const cabal = (name, version, extra = '') => `cabal-version: 2.4\nname: ${name}\nversion: ${version}\n${extra}library\n`;
// The Hackage index has no end blocks between entries. A new entry replaces the two end blocks.
const body = archive => archive.subarray(0, archive.length - 1024);
const withEnd = (...parts) => Buffer.concat([...parts, new Uint8Array(1024)]);

// Serve snapshot.json and range requests for an index in memory.
function hackage() {
  const server = { index: tar([]), requests: [], statuses: {} };
  server.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    server.requests.push({ path, range: init.headers?.Range });
    if (path === '/snapshot.json') return Response.json({ signed: { meta: { '<repo>/01-index.tar': { length: server.index.length } } } });
    const versions = /^\/package\/([^/]+)\.json$/.exec(path);
    if (versions) return server.statuses[versions[1]] ? Response.json(server.statuses[versions[1]]) : new Response(null, { status: 404 });
    if (path !== '/01-index.tar') return new Response(null, { status: 404 });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    const last = Math.min(end, server.index.length - 1);
    return new Response(server.index.subarray(start, last + 1), { status: 206,
      headers: { 'Content-Range': `bytes ${start}-${last}/${server.index.length}` } });
  };
  return server;
}

test('The index reader reads complete tar entries and long paths.', () => {
  const archive = tar([['foo/1.0/foo.cabal', 'a'], ['foo/preferred-versions', 'foo <2']]);
  const all = parseIndexEntries(archive, 1000);
  assert.deepEqual(all.entries.map(entry => [entry.offset, entry.path, decode(entry.data)]),
    [[1000, 'foo/1.0/foo.cabal', 'a'], [2024, 'foo/preferred-versions', 'foo <2']]);
  assert.equal(all.consumed, 2048);
  assert.equal(all.end, true);
  const partial = parseIndexEntries(archive.subarray(0, 1500));
  assert.deepEqual([partial.entries.length, partial.consumed, partial.end], [1, 1024, false]);
  // Long paths use the ustar prefix field.
  const long = tar([['x'.repeat(10), 'b']]);
  long.set(new TextEncoder().encode('long-name/1.0'), 345);
  long.fill(0x20, 148, 156);
  long.set(new TextEncoder().encode(`${long.subarray(0, 512).reduce((n, v) => n + v, 0).toString(8).padStart(6, '0')}\0 `), 148);
  assert.equal(parseIndexEntries(long).entries[0].path, `long-name/1.0/${'x'.repeat(10)}`);
  const corrupt = tar([['foo/1.0/foo.cabal', 'a']]); corrupt[0] ^= 1;
  assert.throws(() => parseIndexEntries(corrupt), /checksum/);
});

test('Index paths and preferred version ranges have the Hackage meaning.', () => {
  assert.deepEqual(classifyEntry('foo-bar/1.2/foo-bar.cabal'), { kind: 'cabal', name: 'foo-bar', version: '1.2' });
  assert.deepEqual(classifyEntry('foo/preferred-versions'), { kind: 'preferred', name: 'foo' });
  for (const path of ['foo/1.2/bar.cabal', 'foo/1.2/package.json', 'foo/x/foo.cabal', '../1.0/...cabal']) assert.equal(classifyEntry(path), null, path);
  assert.equal(preferredRanges('foo', new TextEncoder().encode('foo <1.2 || >1.2\n')), '<1.2 || >1.2');
  assert.equal(preferredRanges('foo', new TextEncoder().encode('foo')), '');
  assert.ok(compareVersions('1.0', '1.0.0') < 0);
  assert.ok(compareVersions('1.10', '1.9') > 0);
  const range = versionRange('<0.2.0 || >0.2.0 && <0.2.1 || >0.2.1');
  assert.deepEqual(['0.1', '0.2.0', '0.2.0.5', '0.2.1', '0.3'].map(range), [true, false, true, false, true]);
  assert.deepEqual(['1.3', '1.4.2', '1.5'].map(versionRange('==1.4.*')), [false, true, false]);
  assert.deepEqual(['1.2', '1.2.9', '1.3'].map(versionRange('^>=1.2')), [true, true, false]);
  assert.deepEqual(['0.4', '0.5'].map(versionRange('>=0.5')), [false, true]);
  assert.equal(versionRange('')('9'), true);
  assert.equal(versionRange('(>1 || <2)'), null);
});

test('The sync copies the Hackage index in chunks and reads only new entries later.', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch: () => new Response(null) };', d1Databases: ['DB'] }));
  try {
    const DB = await mf.getD1Database('DB');
    for (const file of (await readdir('migrations')).filter(file => file.endsWith('.sql')).sort()) {
      await DB.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
    }
    const env = { DB };
    const server = hackage();
    const latin1 = Uint8Array.from([...new TextEncoder().encode(cabal('foo', '2.0', 'author: ')), 0xe9, 0x0a]);
    server.index = tar([
      ['foo/1.0/foo.cabal', cabal('foo', '1.0')], ['foo/1.0/package.json', '{}'], ['foo/2.0/foo.cabal', latin1],
      ['foo/1.0/foo.cabal', cabal('foo', '1.0', 'x-revision: 1\n')], ['foo/preferred-versions', 'foo <2.0'],
    ]);
    assert.equal(await indexReady(env), false);
    const sync = async (lease, chunkSize = 1536) => {
      const length = await readIndexLength(env, server.fetch);
      const results = [];
      for (let i = 0; i < 20; i++) {
        const result = await syncIndexChunk(env, { length, lease, fetcher: server.fetch, chunkSize });
        results.push(result);
        if (result.done) break;
      }
      await markSynced(env);
      return results;
    };
    assert.equal(await acquireLease(env, 'first'), true);
    assert.equal(await acquireLease(env, 'second'), false);
    await assert.rejects(syncIndexChunk(env, { length: server.index.length, lease: 'second', fetcher: server.fetch }), /lease/);
    const first = await sync('first');
    assert.ok(first.length > 2, 'The small chunk size makes several range requests.');
    assert.equal(first.at(-1).offset, server.index.length - 1024);
    assert.equal(first.reduce((n, result) => n + result.entries, 0), 3);
    await releaseLease(env, 'first');
    assert.equal(await indexReady(env), true);
    assert.match(decode(await indexCabal(env, 'foo', '1.0')), /x-revision: 1/);
    assert.deepEqual(await indexCabal(env, 'foo', '2.0'), latin1);
    assert.equal(await indexCabal(env, 'foo', '3.0'), null);
    assert.doesNotMatch(decode(await indexCabalRevision(env, 'foo', '1.0', 0)), /x-revision/);
    assert.match(decode(await indexCabalRevision(env, 'foo', '1.0', 1)), /x-revision: 1/);
    assert.equal(await indexCabalRevision(env, 'foo', '1.0', 2), null);
    assert.deepEqual(await indexVersions(env, 'foo'), { '1.0': 'normal', '2.0': 'deprecated' });
    assert.deepEqual(await indexVersions(env, 'missing'), {});
    // Hackage separates unpreferred versions from deprecated versions. The index does not.
    server.statuses.foo = { '1.0': 'normal', '2.0': 'unpreferred' };
    server.requests.length = 0;
    assert.deepEqual(await syncStatuses(env, { fetcher: server.fetch }), { updated: 1, done: true });
    assert.deepEqual(server.requests.map(request => request.path), ['/package/foo.json']);
    assert.deepEqual(await indexVersions(env, 'foo'), { '1.0': 'normal', '2.0': 'unpreferred' });
    assert.deepEqual(await syncStatuses(env, { fetcher: server.fetch }), { updated: 0, done: true });
    server.statuses.foo = { '1.0': 'normal', '2.0': 'deprecated' };
    await DB.prepare("UPDATE hackage_preferred SET statuses=NULL WHERE name='foo'").run();
    await syncStatuses(env, { fetcher: server.fetch });
    assert.deepEqual(await indexVersions(env, 'foo'), { '1.0': 'normal', '2.0': 'deprecated' });
    server.statuses.foo = { '1.0': 'invalid' };
    await DB.prepare("UPDATE hackage_preferred SET statuses=NULL WHERE name='foo'").run();
    await assert.rejects(syncStatuses(env, { fetcher: server.fetch }), /invalid version list/);
    server.statuses.foo = { '1.0': 'normal', '2.0': 'deprecated' };
    await syncStatuses(env, { fetcher: server.fetch });

    // New uploads replace the end blocks. The next sync requests only the new bytes.
    const offset = first.at(-1).offset;
    server.index = withEnd(body(server.index), body(tar([['foo/3.0/foo.cabal', cabal('foo', '3.0')], ['foo/preferred-versions', 'foo']])));
    server.requests.length = 0;
    const second = await sync(null, 1024 * 1024);
    assert.deepEqual(server.requests.map(request => request.range).filter(Boolean), [`bytes=${offset}-${server.index.length - 1}`]);
    assert.equal(second[0].entries, 1);
    assert.deepEqual(await indexVersions(env, 'foo'), { '1.0': 'normal', '2.0': 'normal', '3.0': 'normal' });
    // A new preferred-versions entry removes the saved statuses.
    assert.equal((await DB.prepare("SELECT statuses FROM hackage_preferred WHERE name='foo'").first()).statuses, null);

    // A sync with no new entries does not request the index.
    server.requests.length = 0;
    assert.deepEqual(await sync(null), [{ done: true, offset: server.index.length - 1024, entries: 0 }]);
    assert.deepEqual(server.requests.map(request => request.path), ['/snapshot.json']);

    // A repeated sync of the same bytes does not add revisions.
    await DB.prepare('UPDATE hackage_index_state SET next_offset=0').run();
    await sync(null);
    assert.equal((await DB.prepare('SELECT count(*) AS n FROM hackage_cabal').first()).n, 4);
    assert.deepEqual((await DB.prepare("SELECT revision FROM hackage_cabal WHERE name='foo' AND version='1.0' ORDER BY revision").all()).results.map(row => row.revision), [0, 1]);
    assert.equal((await DB.prepare("SELECT ranges FROM hackage_preferred WHERE name='foo'").first()).ranges, '');

    // A shorter index stops the sync.
    server.index = tar([]);
    await assert.rejects(readIndexLength(env, server.fetch), /shorter/);
    // An old copy is not used.
    await DB.prepare('UPDATE hackage_index_state SET synced_at=1').run();
    assert.equal(await indexReady(env), false);
  } finally {
    await mf.dispose();
  }
});
