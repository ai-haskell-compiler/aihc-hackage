import { WorkflowEntrypoint } from 'cloudflare:workers';
import { acquireLease, markSynced, readIndexLength, releaseLease, syncIndexChunk, syncStatuses } from './hackage-index.js';

// The first sync reads the complete index of about 1 GB in about 250 steps.
// Later syncs read only the new entries, usually in one step.
const MAX_CHUNKS = 400;
// The first sync gets the statuses of about 1,400 packages in about 30 steps.
const MAX_STATUS_STEPS = 100;
const RETRIES = { retries: { limit: 5, delay: '30 seconds', backoff: 'exponential' }, timeout: '5 minutes' };

export class HackageIndexWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const lease = event.instanceId;
    const acquired = await step.do('lease', async () => acquireLease(this.env, lease));
    if (!acquired) return { skipped: true };
    try {
      const length = await step.do('snapshot', RETRIES, async () => readIndexLength(this.env));
      let entries = 0;
      for (let index = 0; index < MAX_CHUNKS; index++) {
        const result = await step.do(`chunk-${index}`, RETRIES, async () => syncIndexChunk(this.env, { length, lease }));
        entries += result.entries;
        if (result.done) {
          for (let page = 0; page < MAX_STATUS_STEPS; page++) {
            const statuses = await step.do(`statuses-${page}`, RETRIES, async () => syncStatuses(this.env));
            if (statuses.done) {
              await step.do('synced', async () => markSynced(this.env));
              return { offset: result.offset, entries };
            }
          }
          return { offset: result.offset, entries, done: false };
        }
      }
      return { entries, done: false };
    } finally {
      await step.do('release', async () => releaseLease(this.env, lease));
    }
  }
}

// The hourly Cron Trigger starts one sync. A sync that is still running keeps the lease, and the new instance stops.
export async function startIndexSync(env, scheduledTime) {
  const hour = new Date(scheduledTime).toISOString().slice(0, 13).replace(/\D/g, '');
  try { await env.INDEX_WORKFLOW.create({ id: `hackage-index-${hour}` }); }
  catch (error) { console.error(JSON.stringify({ event: 'hackage-index-start-error', message: error.message })); }
}
