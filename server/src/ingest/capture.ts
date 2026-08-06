import { openSegment, ensureArchiveWritable } from '../archive/writer.js';
import { logger } from '../log.js';
import type { IngestJob, PipelineDeps } from './pipeline.js';
import type { WindowProcessor } from './orchestrator.js';

/**
 * Writes every fetched transaction to the archive.
 *
 * This is the only job that talks to a node, and the archive it produces is
 * what every derived table is rebuilt from. It runs over history and then
 * follows head, so the archive is complete from the deepest block the node
 * still retains through to now, and stays that way.
 *
 * A transaction whose block time is unknown is not archived. Derivation runs
 * offline and cannot look one up later, and a record with a wrong or missing
 * time would corrupt ordering and the daily rollups downstream. Dropping it
 * leaves the range re-capturable; a wrong time would not be visible at all.
 */
export const processCaptureWindow: WindowProcessor = async function processCaptureWindow(
  chain,
  deps,
  bounds,
  fetched,
) {
  const segment = await openSegment(deps.config.archiveDir, chain.id, bounds);

  try {
    let dropped = 0;
    for (const tx of fetched.txs) {
      const time = fetched.times.get(Number(tx.height));
      if (!time) {
        dropped += 1;
        continue;
      }
      segment.write({ chainId: chain.id, tx, time: time.toISOString() });
    }

    if (dropped > 0) {
      logger.warn('transactions not archived for missing block time', {
        chain: chain.id,
        dropped,
        ...bounds,
      });
    }

    // Committed before the walk advances its cursor. An archive failure throws
    // from here, which is not a source failure, so it propagates and leaves the
    // cursor where it was rather than stepping over unarchived blocks.
    await segment.commit();
  } catch (error) {
    await segment.abort();
    throw error;
  }
};

export const CAPTURE_JOB: IngestJob = {
  name: 'capture',
  phase: 'capture',
  processWindow: processCaptureWindow,
  // Fails at startup rather than an hour into a walk, by which point the
  // cursor has already advanced over blocks that were never archived.
  preflight: async (deps: PipelineDeps) => ensureArchiveWritable(deps.config.archiveDir),
};
