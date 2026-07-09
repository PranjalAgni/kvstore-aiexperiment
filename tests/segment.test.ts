/**
 * Unit tests for the Segment abstraction, focused on the scanRecords contract.
 *
 * scanRecords invokes its callback SYNCHRONOUSLY and does not await async
 * callbacks. Any async work inside the callback (e.g. reading values) runs
 * detached and is NOT complete when scanRecords resolves. Compaction and
 * recovery both depend on this contract, so we pin it down here: a regression
 * that made scanRecords silently drop late-arriving async work would otherwise
 * only surface as intermittent compaction data loss.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { Segment } from '../src/segment.js';
import { encodeRecord, encodeTombstone } from '../src/record.js';

const TEST_DIR = './test-data-segment';

afterEach(async () => {
  try {
    await fs.rm(TEST_DIR, { recursive: true });
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
  }
});

async function makeSegment(records: Buffer[]): Promise<Segment> {
  await fs.mkdir(TEST_DIR, { recursive: true });
  const seg = new Segment(`${TEST_DIR}/segment_000001.dat`);
  await seg.open();
  for (const r of records) {
    await seg.append(r);
  }
  await seg.close();
  return seg;
}

describe('Segment.scanRecords', () => {
  it('invokes the callback synchronously for every record', async () => {
    const seg = await makeSegment([
      encodeRecord('a', 'valueA', 1),
      encodeRecord('b', 'valueB', 2),
      encodeTombstone('c', 3),
    ]);

    const seen: Array<{ key: string; valueSize: number }> = [];
    await seg.scanRecords((key, _ts, _vp, valueSize) => {
      seen.push({ key, valueSize });
    });

    // Callback ran synchronously, so results are complete once scanRecords resolves.
    expect(seen.map((r) => r.key)).toEqual(['a', 'b', 'c']);
    // Tombstone is surfaced with valueSize === -1.
    expect(seen[2].valueSize).toBe(-1);
  });

  it('does NOT await async callbacks (documented contract callers must respect)', async () => {
    const seg = await makeSegment([
      encodeRecord('a', 'valueA', 1),
      encodeRecord('b', 'valueB', 2),
    ]);

    const completed: string[] = [];
    await seg.scanRecords(async (key) => {
      await new Promise((r) => setTimeout(r, 5));
      completed.push(key);
    });

    // The async work is still pending when scanRecords resolves. This is why
    // compaction collects record LOCATIONS synchronously and reads values in a
    // separate awaited phase (see compactor.ts).
    expect(completed).toEqual([]);
  });
});
