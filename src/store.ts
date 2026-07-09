/**
 * BitcaskStore: Public API for the log-structured key-value store.
 *
 * Core Bitcask design (DDIA §3.1):
 * - Append-only log with in-memory hash index
 * - Sequential writes for performance
 * - O(1) point lookups
 * - Background compaction to reclaim space
 *
 * Known limitations:
 * - All keys must fit in RAM (hash index limitation)
 * - No range queries (hash index is unordered)
 * - Single writer: writes are serialized IN-PROCESS via a mutex (see
 *   `writeLock` below). There is NO cross-process lockfile, so two separate
 *   processes opening the same directory is unsupported and undefined
 *   (documented limitation; see docs/RESEARCH.md §2.7).
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { Segment, StaleReadError } from './segment.js';
import { MemIndex, IndexEntry } from './mem-index.js';
import { encodeRecord, encodeTombstone, HEADER_SIZE, TOMBSTONE_VALUE_SIZE } from './record.js';
import { rebuildIndex, getNextSegmentId } from './recovery.js';
import { compactSegments, updateIndexAfterCompaction, deleteOldSegments } from './compactor.js';

const DEFAULT_MAX_SEGMENT_SIZE = 64 * 1024 * 1024; // 64 MB (DDIA recommendation)
const ACTIVE_SEGMENT_NAME = 'segment_active.dat';

// A lock-free read can lose at most one race per in-flight write. Writes are
// serialized, so after waiting out the current write the location is stable;
// a small retry budget covers a write landing again during the wait.
const MAX_READ_RETRIES = 3;

export interface BitcaskOptions {
  maxSegmentSize?: number; // Max segment size in bytes (default: 64 MB)
}

/**
 * BitcaskStore: A minimal log-structured key-value store.
 */
export class BitcaskStore {
  private dataDir: string;
  private index: MemIndex;
  private activeSegment: Segment | null = null;
  private closedSegments: Segment[] = [];
  private nextSegmentId: number = 1;
  private maxSegmentSize: number;
  private closed: boolean = false;

  /**
   * Write-serialization mutex.
   *
   * Bitcask's model is "single writer, multiple readers" (DDIA §3.1). Each
   * put/delete is a multi-step async sequence (size-check → append → update
   * index); if two ran concurrently their appends would interleave and corrupt
   * the log. We enforce the single-writer invariant in-process by chaining
   * every write onto this promise, so writes run strictly one-at-a-time.
   * Reads (get/keys) are NOT serialized and run concurrently with writes.
   * keys() is a pure in-memory lookup. get() reads from a file a concurrent
   * rollover/compaction may rename, delete, or overwrite mid-flight, so it uses
   * a checked read that detects a raced location and retries from the index
   * (see get / Segment.readValueChecked) rather than assuming files are stable.
   */
  private writeLock: Promise<void> = Promise.resolve();

  /**
   * Run `fn` with exclusive write access. Later callers queue behind earlier
   * ones. A rejection in one write does not poison the chain for the next.
   */
  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeLock.then(fn, fn);
    // Keep the chain alive regardless of success/failure of `run`.
    this.writeLock = run.then(() => undefined, () => undefined);
    return run;
  }

  private constructor(dataDir: string, options: BitcaskOptions = {}) {
    this.dataDir = dataDir;
    this.index = new MemIndex();
    this.maxSegmentSize = options.maxSegmentSize || DEFAULT_MAX_SEGMENT_SIZE;
  }

  /**
   * Open a BitcaskStore at the given directory path.
   * Creates the directory if it doesn't exist.
   * Rebuilds the in-memory index from existing segments (crash recovery).
   */
  static async open(dataDir: string, options: BitcaskOptions = {}): Promise<BitcaskStore> {
    const store = new BitcaskStore(dataDir, options);

    // Create data directory if it doesn't exist
    await fs.mkdir(dataDir, { recursive: true });

    // Rebuild index from existing segments (crash recovery)
    const { index, segments } = await rebuildIndex({ dataDir });
    store.index = index;

    // Determine next segment ID
    store.nextSegmentId = await getNextSegmentId(dataDir);

    // Open active segment (create if doesn't exist)
    const activeSegmentPath = path.join(dataDir, ACTIVE_SEGMENT_NAME);
    store.activeSegment = new Segment(activeSegmentPath);
    await store.activeSegment.open();

    // Load closed segments (for reading during compaction)
    for (const segmentPath of segments) {
      if (!segmentPath.endsWith(ACTIVE_SEGMENT_NAME)) {
        const segment = new Segment(segmentPath);
        store.closedSegments.push(segment);
      }
    }

    return store;
  }

  /**
   * Insert or update a key-value pair.
   * Appends to the active segment (sequential write).
   */
  async put(key: string, value: string): Promise<void> {
    this.ensureOpen();

    // Serialize writes: overlapping put/delete would interleave their appends
    // and corrupt the append-only log (single-writer invariant, DDIA §3.1).
    return this.withWriteLock(async () => {
      const timestamp = Date.now();
      const keySize = Buffer.byteLength(key, 'utf-8');
      const valueSize = Buffer.byteLength(value, 'utf-8');
      const recordBuffer = encodeRecord(key, value, timestamp);

      // Check if we need to roll over to a new segment
      const currentSize = await this.activeSegment!.size();
      if (currentSize + recordBuffer.length > this.maxSegmentSize) {
        await this.rolloverSegment();
      }

      // Append the record and get its offset
      const offset = await this.activeSegment!.append(recordBuffer);

      // Update the in-memory index. Value bytes start after the fixed header
      // and the key bytes (mirrors the layout in record.ts).
      const valuePos = offset + HEADER_SIZE + keySize;
      const entry: IndexEntry = {
        fileId: this.activeSegment!.fileId,
        valuePos,
        valueSize,
        timestamp
      };
      this.index.set(key, entry);
    });
  }

  /**
   * Retrieve the latest value for a key.
   * Returns null if the key doesn't exist or was deleted.
   */
  async get(key: string): Promise<string | null> {
    this.ensureOpen();

    // Reads are lock-free and run concurrently with the single serialized
    // writer (DDIA §3.1 "single writer, multiple readers"). A concurrent
    // rollover/compaction can rename, delete, or overwrite the file this read
    // is aimed at during its await window. readValueChecked detects such a race
    // (StaleReadError); we then wait for the in-flight write to settle and
    // re-consult the index, which by then reflects the record's new home. A
    // couple of retries suffice because writes are serialized: only one can be
    // mid-flight per read attempt.
    for (let attempt = 0; ; attempt++) {
      const entry = this.index.get(key);
      if (!entry) {
        return null; // Key not found
      }

      if (entry.valueSize === TOMBSTONE_VALUE_SIZE) {
        return null; // Key was deleted
      }

      // Snapshot the location so a concurrent in-place index mutation (rollover
      // rewrites entry.fileId) cannot change the segment out from under us
      // after we pick it.
      const { fileId, valuePos, valueSize, timestamp } = entry;
      const segment = this.findSegment(fileId);
      if (segment) {
        try {
          const valueBuffer = await segment.readValueChecked(key, valuePos, valueSize, timestamp);
          return valueBuffer.toString('utf-8');
        } catch (error) {
          if (!(error instanceof StaleReadError) || attempt >= MAX_READ_RETRIES) {
            throw error;
          }
        }
      } else if (attempt >= MAX_READ_RETRIES) {
        throw new Error(`Segment not found: ${fileId}`);
      }

      // A write moved/removed our target (or the segment we resolved lags the
      // index). Wait for the current write chain to settle so the index and
      // files agree, then retry from a fresh index lookup.
      await this.writeLock;
    }
  }

  /**
   * Delete a key by writing a tombstone.
   * Subsequent get(key) returns null.
   */
  async delete(key: string): Promise<void> {
    this.ensureOpen();

    // Serialize with all other writes (see put / withWriteLock).
    return this.withWriteLock(async () => {
      const timestamp = Date.now();
      const tombstoneBuffer = encodeTombstone(key, timestamp);

      // Check for rollover
      const currentSize = await this.activeSegment!.size();
      if (currentSize + tombstoneBuffer.length > this.maxSegmentSize) {
        await this.rolloverSegment();
      }

      // Append the tombstone
      await this.activeSegment!.append(tombstoneBuffer);

      // Update the index with a tombstone entry
      const entry: IndexEntry = {
        fileId: this.activeSegment!.fileId,
        valuePos: 0, // Not used for tombstones
        valueSize: TOMBSTONE_VALUE_SIZE,
        timestamp
      };
      this.index.set(key, entry);
    });
  }

  /**
   * Return all active keys currently in the store.
   * Order is unspecified (hash map iteration order).
   * Excludes deleted keys (tombstones).
   */
  keys(): string[] {
    this.ensureOpen();
    return this.index.keys();
  }

  /**
   * Trigger compaction and merging of old segments.
   * Reclaims disk space by discarding stale values and tombstones.
   */
  async compact(): Promise<void> {
    this.ensureOpen();

    // Serialize compaction with all other writes. Compaction is a write on the
    // segment set: it allocates a new segment id (shared with rolloverSegment),
    // mutates closedSegments, and rewrites index entries. If it ran concurrently
    // with a put/delete whose rollover reads-then-increments the same
    // nextSegmentId, both would mint the same segment_<id>.dat filename and
    // clobber each other's file — silent data loss. The single-writer invariant
    // (DDIA §3.1) covers compaction, so we run it under the same write lock.
    return this.withWriteLock(async () => {
      // Only compact if we have at least 2 closed segments
      if (this.closedSegments.length < 2) {
        return; // Nothing to compact
      }

      // Select the two oldest segments for compaction
      const segmentsToCompact = this.closedSegments.slice(0, 2);
      const segmentPaths = segmentsToCompact.map(s => s.filePath);

      // Close these segments (they're immutable anyway)
      for (const segment of segmentsToCompact) {
        if (segment.isOpen()) {
          await segment.close();
        }
      }

      // Compact into a new merged segment. We pass the in-memory index so
      // compaction carries forward only globally-live records (the index is
      // stable here because we hold the write lock).
      const mergedPath = await compactSegments(segmentPaths, this.dataDir, this.nextSegmentId, this.index);
      this.nextSegmentId++;

      // Update the index to point to the new segment
      await updateIndexAfterCompaction(mergedPath, segmentPaths, this.index);

      // Delete the old segments
      await deleteOldSegments(segmentPaths);

      // Update our closed segments list
      this.closedSegments = this.closedSegments.filter(s => !segmentsToCompact.includes(s));
      this.closedSegments.push(new Segment(mergedPath));
    });
  }

  /**
   * Close the store gracefully.
   * Flushes any buffered writes and releases file handles.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    if (this.activeSegment) {
      await this.activeSegment.close();
    }

    for (const segment of this.closedSegments) {
      if (segment.isOpen()) {
        await segment.close();
      }
    }

    this.closed = true;
  }

  /**
   * Roll over the active segment to a new file.
   * Called when the active segment reaches the max size threshold.
   */
  private async rolloverSegment(): Promise<void> {
    if (!this.activeSegment) {
      throw new Error('No active segment to roll over');
    }

    // Close and sync the current active segment
    await this.activeSegment.close();

    // Rename segment_active.dat → segment_NNNNNN.dat
    const oldPath = this.activeSegment.filePath;
    const newPath = path.join(this.dataDir, `segment_${String(this.nextSegmentId).padStart(6, '0')}.dat`);
    await fs.rename(oldPath, newPath);

    // Add to closed segments
    const closedSegment = new Segment(newPath);
    this.closedSegments.push(closedSegment);
    this.nextSegmentId++;

    // Update index entries to point to the new filename
    for (const [, entry] of this.index.entries()) {
      if (entry.fileId === ACTIVE_SEGMENT_NAME) {
        entry.fileId = path.basename(newPath);
      }
    }

    // Create a new active segment
    this.activeSegment = new Segment(path.join(this.dataDir, ACTIVE_SEGMENT_NAME));
    await this.activeSegment.open();
  }

  /**
   * Find a segment by file ID.
   */
  private findSegment(fileId: string): Segment | null {
    if (this.activeSegment && this.activeSegment.fileId === fileId) {
      return this.activeSegment;
    }

    for (const segment of this.closedSegments) {
      if (segment.fileId === fileId) {
        return segment;
      }
    }

    return null;
  }

  /**
   * Ensure the store is open.
   */
  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('Store is closed');
    }
  }
}
