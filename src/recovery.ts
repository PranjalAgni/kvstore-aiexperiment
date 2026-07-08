/**
 * Crash recovery for Bitcask storage.
 *
 * On startup, rebuild the in-memory index by scanning all segment files
 * (oldest to newest). For each record, update the index with its location.
 *
 * Crash safety: scanRecords stops at the first CRC error or truncated record,
 * handling partial writes gracefully (DDIA §3.1).
 *
 * Future optimization: Hint files (segment.hint) can speed up recovery by
 * storing just key metadata without values.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { Segment } from './segment.js';
import { MemIndex, IndexEntry } from './mem-index.js';

export interface RecoveryOptions {
  dataDir: string;
}

/**
 * Rebuild the in-memory index by scanning all segment files.
 * Scans segments in order (oldest to newest) so that later writes
 * overwrite earlier ones correctly.
 */
export async function rebuildIndex(options: RecoveryOptions): Promise<{ index: MemIndex; segments: string[] }> {
  const { dataDir } = options;
  const index = new MemIndex();

  // List all segment files in the data directory
  let files: string[];
  try {
    files = await fs.readdir(dataDir);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      // Directory doesn't exist yet — empty index
      return { index, segments: [] };
    }
    throw error;
  }

  // Filter for segment files: segment_*.dat
  const segmentFiles = files
    .filter(f => f.startsWith('segment_') && f.endsWith('.dat'))
    .sort(); // Lexicographic sort works because of zero-padded IDs

  const segments: string[] = [];

  for (const filename of segmentFiles) {
    const filePath = path.join(dataDir, filename);
    segments.push(filePath);

    // Scan this segment and update the index
    await scanSegmentIntoIndex(filePath, index);
  }

  return { index, segments };
}

/**
 * Scan a single segment file and update the index with all records found.
 * Later records overwrite earlier ones (latest write wins).
 */
async function scanSegmentIntoIndex(filePath: string, index: MemIndex): Promise<void> {
  const segment = new Segment(filePath);

  // Open for reading (scanRecords doesn't require write access)
  // We'll use the file system directly for read-only scanning
  await segment.scanRecords((key, timestamp, valuePos, valueSize) => {
    const entry: IndexEntry = {
      fileId: path.basename(filePath),
      valuePos,
      valueSize,
      timestamp
    };

    // Update index: latest timestamp wins (or just last-seen in file order)
    const existing = index.get(key);
    if (!existing || timestamp >= existing.timestamp) {
      index.set(key, entry);
    }
  });
}

/**
 * Get the next segment ID by scanning existing segments.
 * Returns 1 if no segments exist yet.
 */
export async function getNextSegmentId(dataDir: string): Promise<number> {
  let files: string[];
  try {
    files = await fs.readdir(dataDir);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return 1; // No directory yet
    }
    throw error;
  }

  // Find highest segment ID
  const segmentFiles = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat') && f !== 'segment_active.dat');

  if (segmentFiles.length === 0) {
    return 1;
  }

  // Extract IDs: segment_000001.dat → 1
  const ids = segmentFiles.map(f => {
    const match = f.match(/segment_(\d+)\.dat/);
    return match ? parseInt(match[1], 10) : 0;
  });

  return Math.max(...ids) + 1;
}
