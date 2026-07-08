/**
 * In-memory hash index for Bitcask-style storage.
 *
 * Maps each key to its location in the segment files (DDIA §3.1).
 * This is the "hash index" from the Bitcask paper: O(1) lookups,
 * but all keys must fit in RAM (known limitation).
 *
 * For billions of keys, you'd need an LSM-tree with sparse indexes
 * and bloom filters (DDIA §3.3).
 */

export interface IndexEntry {
  fileId: string;        // Segment filename (e.g., "segment_000001.dat")
  valuePos: number;      // Byte offset where value bytes start
  valueSize: number;     // Byte length of value; -1 for tombstones
  timestamp: number;     // Unix timestamp in milliseconds
}

/**
 * In-memory index: wraps a Map for key lookups.
 * Simple hash map — unordered, so no range queries (hash index limitation).
 */
export class MemIndex {
  private index: Map<string, IndexEntry>;

  constructor() {
    this.index = new Map();
  }

  /**
   * Get the index entry for a key.
   * Returns undefined if key doesn't exist.
   */
  get(key: string): IndexEntry | undefined {
    return this.index.get(key);
  }

  /**
   * Set or update the index entry for a key.
   * Overwrites any existing entry (latest write wins).
   */
  set(key: string, entry: IndexEntry): void {
    this.index.set(key, entry);
  }

  /**
   * Delete a key from the index.
   * Used during compaction to remove tombstones.
   */
  delete(key: string): void {
    this.index.delete(key);
  }

  /**
   * Return all keys currently in the index.
   * Order is unspecified (hash map iteration order).
   * Excludes deleted keys (tombstones are represented as entries with valueSize = -1).
   */
  keys(): string[] {
    const result: string[] = [];
    for (const [key, entry] of this.index.entries()) {
      // Only include keys that are not tombstones
      if (entry.valueSize !== -1) {
        result.push(key);
      }
    }
    return result;
  }

  /**
   * Return all entries (for compaction and recovery).
   */
  entries(): Array<[string, IndexEntry]> {
    return Array.from(this.index.entries());
  }

  /**
   * Get the number of keys in the index (including tombstones).
   */
  size(): number {
    return this.index.size;
  }

  /**
   * Clear the entire index.
   */
  clear(): void {
    this.index.clear();
  }
}
