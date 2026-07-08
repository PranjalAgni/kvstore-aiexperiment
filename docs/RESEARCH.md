# Bitcask-Style Key-Value Store: Research & Design Specification

## Executive Summary

This document specifies a minimal, educational implementation of a **Bitcask-style log-structured hash-indexed key-value store** in Node.js + TypeScript. The design is directly inspired by concepts from Chapter 3 ("Storage and Retrieval") of Martin Kleppmann's "Designing Data-Intensive Applications" (DDIA).

**Core architectural choice**: Append-only log with in-memory hash index, segmented files, background compaction, and crash recovery.

**Primary learning goals**: Internalize log-structured storage, hash indexes, compaction, tombstones, and crash-recovery mechanics through hands-on implementation.

---

## 1. Conceptual Background (The "Why")

### 1.1 Log-Structured Storage

**Core principle**: All writes are **append-only** to a sequential log file on disk.

**Performance advantage**: Sequential I/O is dramatically faster than random I/O on rotational disks (HDDs) and still beneficial on SSDs due to reduced write amplification. Appending avoids seek time and allows the OS page cache and disk controller to batch writes efficiently.

**Trade-off**: Reading the latest value for a key requires an index structure to avoid scanning the entire log.

---

### 1.2 Hash Indexes (The Bitcask Model)

**Bitcask** (used in Riak) maintains an **in-memory hash map** from each key to a file location (segment file ID + byte offset + value size). 

**On write** (`put(key, value)`):
1. Append the key-value pair to the active log segment.
2. Update the in-memory hash map: `hashMap[key] = { fileId, offset, valueSize, timestamp }`.

**On read** (`get(key)`):
1. Look up the key in the hash map.
2. Seek to `offset` in `fileId` and read `valueSize` bytes.
3. Return the value.

**Strengths**:
- **O(1) point lookups** for keys (memory lookup + single disk seek).
- **Fast writes** (sequential append).
- Simple and predictable.

**Famous limitations**:
- **All keys must fit in RAM**: The entire key space is held in memory. If you have billions of keys, this doesn't scale.
- **No range queries**: The hash map is unordered; you cannot efficiently scan `key_start..key_end`.
- **No sorted scans**: Cannot iterate keys in lexicographic order without loading all keys and sorting them.

---

### 1.3 Segments

**Why split the log?** An unbounded single log file would grow indefinitely. Instead, the log is split into **segment files** of a fixed maximum size (e.g., 64 MB).

**Active segment**: The current segment being written to.  
**Inactive segments**: Older, immutable segments that are read-only.

When the active segment reaches the size threshold, it is **closed** (made immutable) and a new active segment is opened.

**Benefit**: Smaller files are easier to manage, merge, and compact.

---

### 1.4 Compaction & Merging

**Problem**: Over time, old segments accumulate stale data (overwritten or deleted keys). Disk space is wasted.

**Compaction**: Scan through one or more old segments and discard all but the **latest value** for each key. Tombstones (deleted keys) allow the key to be removed entirely if no newer `put` exists in more recent segments.

**Merging**: Combine multiple compacted segments into a single new segment. This reduces the number of files and the total disk footprint.

**Process**:
1. Choose a set of old segments (e.g., the two oldest).
2. Iterate through each record in segment order (oldest to newest within the set).
3. Keep only the latest value per key; discard stale values and tombstones with no subsequent `put`.
4. Write the surviving records into a new merged segment.
5. Atomically replace the old segments with the new merged segment (by renaming files and updating index pointers).
6. Delete the old segment files.

**Concurrency**: Compaction runs in the background (async) while reads and writes continue. Readers use the old segments until the merge completes; then they switch to the new segment atomically.

---

### 1.5 Tombstones (Delete Semantics)

**Challenge**: In an append-only log, how do you delete a key?

**Solution**: Append a **tombstone** record for the key (a special marker with no value, or a sentinel like `valueSize = -1`). 

**On `get(key)` after a delete**: The in-memory index points to the tombstone record, and the read returns `null` or `undefined`.

**On compaction**: If the tombstone is the latest record for that key, the key is removed from the merged segment and the index entirely.

---

### 1.6 Crash Recovery

**Problem**: The in-memory hash index is lost on crash. Rebuilding it by scanning all segments can be slow for large datasets.

**Basic recovery** (always safe):
1. On startup, iterate through all segment files (oldest to newest).
2. For each record, decode the key, offset, value size, and timestamp.
3. Insert/update the in-memory hash map: `hashMap[key] = { fileId, offset, valueSize, timestamp }`.
4. If a record is corrupt (CRC mismatch or truncated), skip it and stop scanning that segment (assume crash left a partial write at the end).

**Optimization: Hint files** (Bitcask pattern):
- After closing a segment (or during compaction), write a **hint file** (e.g., `segment.hint`) that contains just the key and metadata (offset, size, timestamp) for each record in the segment — no values.
- On recovery, read hint files instead of scanning full segments. This is much faster (disk I/O is dominated by reading the large values; hint files are tiny).
- If a hint file is missing or corrupt, fall back to scanning the segment file.

---

### 1.7 Concurrency Model

**Single writer, multiple readers**: Only one thread/process writes to the active segment at a time. This simplifies locking and guarantees sequential writes.

**Reads are concurrent**: Multiple readers can query the index and read from segments simultaneously (read-only operations on immutable segments are naturally thread-safe; the active segment can be read with a lock or by ensuring writes are atomic at the record level).

**One active segment**: Only one segment is writable at any time. This avoids write coordination across files.

---

### 1.8 Checksums (CRC)

**Purpose**: Detect corruption from crashes mid-write or disk errors.

**Implementation**: Each record begins with a **CRC32 checksum** computed over the rest of the record (timestamp, key size, value size, key bytes, value bytes).

**On read/recovery**: Recompute the CRC from the record data and compare to the stored CRC. If they don't match, the record is corrupt — skip it (or return an error if reading; halt recovery and treat remaining records as invalid).

**Crash scenario**: If a write crashes partway through, the partial record will have a CRC mismatch and be ignored on recovery.

---

### 1.9 Contrast with Other Storage Engines

**LSM-Trees + SSTables** (LevelDB, RocksDB, Cassandra):
- **SSTables**: Sorted String Tables — segment files where keys are sorted. This enables efficient range queries and merging (merge-sort).
- **Memtable**: Write buffer in memory (often a red-black tree or skip list). Writes go to the memtable first, then are flushed to disk as a new SSTable when full.
- **Compaction**: Multi-level merge (LSM = Log-Structured Merge-tree). More complex than Bitcask but scales to billions of keys (only the bloom filters and sparse index are in memory).
- **Trade-off vs Bitcask**: Slower writes (memtable sorting overhead), but supports range queries and scales to larger keyspaces.

**B-Trees** (MySQL InnoDB, PostgreSQL, SQLite):
- **Structure**: Balanced tree stored on disk in fixed-size pages (typically 4 KB). Keys are sorted.
- **Writes**: Update in place (or via copy-on-write for MVCC). Requires random I/O to navigate to the leaf page.
- **Strengths**: Efficient range queries, well-understood, mature tooling.
- **Trade-off vs log-structured**: Random writes are slower; write amplification from page rewrites; but simpler crash recovery (transactional with WAL).

**Teaching takeaway**: Bitcask is the simplest log-structured design. LSM-trees add sorting and multi-level merging for scale. B-trees are the traditional RDBMS approach. Each trades off write performance, read performance, and memory overhead differently.

---

## 2. Concrete Design Specification (The "What to Build")

### 2.1 Public API

Exposed as a TypeScript class `BitcaskStore`:

```typescript
export class BitcaskStore {
  /**
   * Open the store at the given directory path.
   * Creates the directory if it doesn't exist.
   * Rebuilds the in-memory index from existing segments.
   * Throws if the directory is corrupt beyond recovery.
   */
  static async open(dirPath: string): Promise<BitcaskStore>;

  /**
   * Close the store gracefully.
   * Flushes any buffered writes, releases file handles.
   * After close, further operations throw an error.
   */
  async close(): Promise<void>;

  /**
   * Insert or update a key-value pair.
   * @param key - string (UTF-8), max length 65535 bytes
   * @param value - string (UTF-8), max length 2^32 - 1 bytes
   * @returns void or Promise<void> (async I/O)
   */
  async put(key: string, value: string): Promise<void>;

  /**
   * Retrieve the latest value for a key.
   * @returns the value string if present, null if deleted or never existed
   */
  async get(key: string): Promise<string | null>;

  /**
   * Delete a key by writing a tombstone.
   * Subsequent get(key) returns null until a new put(key, ...).
   */
  async delete(key: string): Promise<void>;

  /**
   * Return all active keys currently in the store.
   * Order is unspecified (hash map iteration order).
   * Excludes deleted keys (tombstones).
   */
  keys(): string[];

  /**
   * Trigger compaction and merging of old segments.
   * Runs in the background; returns immediately.
   * Optional: await the completion promise if you want to block.
   */
  async compact(): Promise<void>;
}
```

**Key and value types**: String keys and string values (UTF-8 encoded to bytes). This keeps the implementation simple and pedagogically clear. For production, you'd support `Buffer` or `Uint8Array` to store arbitrary binary data; for teaching, strings suffice.

---

### 2.2 On-Disk Binary Record Format

Each record in a segment file has the following fixed layout:

```
+------------+-------------+----------+------------+-----------+-----------+
| CRC32      | Timestamp   | KeySize  | ValueSize  | Key bytes | Value     |
| (4 bytes)  | (8 bytes)   | (2 bytes)| (4 bytes)  | (variable)| (variable)|
+------------+-------------+----------+------------+-----------+-----------+
```

**Field details**:

1. **CRC32** (4 bytes, unsigned 32-bit integer, **little-endian**):
   - Checksum of all subsequent fields (timestamp through value bytes).
   - Use Node's `crypto` or a fast CRC32 library (e.g., `crc-32` npm package).
   - On read, recompute and compare. Mismatch → corrupt record.

2. **Timestamp** (8 bytes, unsigned 64-bit integer, **little-endian**):
   - Unix timestamp in milliseconds: `Date.now()`.
   - Used for conflict resolution during compaction (latest timestamp wins) and debugging.

3. **KeySize** (2 bytes, unsigned 16-bit integer, **little-endian**):
   - Byte length of the key (UTF-8 encoded).
   - Max key length: 65,535 bytes (64 KB). Sufficient for most practical keys.

4. **ValueSize** (4 bytes, **signed** 32-bit integer, **little-endian**):
   - Byte length of the value (UTF-8 encoded).
   - **Tombstone encoding**: `valueSize = -1` (or `0xFFFFFFFF` interpreted as signed -1). This indicates a deleted key. No value bytes follow.
   - Max value length: 2,147,483,647 bytes (~2 GB). Practically, large values should be avoided, but this is a reasonable upper bound for a teaching project.

5. **Key bytes** (KeySize bytes):
   - UTF-8 encoded key string.

6. **Value bytes** (ValueSize bytes, omitted if tombstone):
   - UTF-8 encoded value string.

**Endianness**: Little-endian for all integer fields (standard in x86/ARM, Node's `Buffer` read/write methods default to this).

**Total record size**: 18 bytes (header) + KeySize + ValueSize (or 18 + KeySize for tombstones).

---

### 2.3 In-Memory Index Entry

The in-memory hash map (`Map<string, IndexEntry>` in TypeScript) stores:

```typescript
interface IndexEntry {
  fileId: string;        // Segment filename (e.g., "segment_000001.dat")
  valuePos: number;      // Byte offset in the file where the *value* bytes start
                         // (i.e., after CRC + timestamp + keySz + valSz + key bytes)
  valueSize: number;     // Byte length of the value; -1 for tombstones
  timestamp: number;     // Unix timestamp (ms) of this record (for conflict resolution)
}
```

**Why store `valuePos` instead of record start?**  
This allows a direct seek to the value bytes, avoiding the need to re-parse the header on every read. You can compute `recordStart = valuePos - (18 + keySize)` if needed.

**Alternative**: Store `recordStart` and re-parse the header on read. This saves 4 bytes per index entry (no separate `valueSize` field in index) but costs CPU time on reads. For teaching clarity, storing `valueSize` is simpler.

**Memory overhead**: ~60-80 bytes per key (string key + IndexEntry struct). For 1 million keys, ~60-80 MB of RAM. Acceptable for a teaching project.

---

### 2.4 Segment File Naming & Rollover

**Naming convention**:
- Active segment: `segment_active.dat`
- Closed segments: `segment_000001.dat`, `segment_000002.dat`, etc. (zero-padded sequential IDs).
- Hint files (optional): `segment_000001.hint`.

**Rollover threshold**: 64 MB (configurable). When the active segment reaches this size, close it and open a new active segment.

**Atomic rollover**:
1. Flush and `fsync()` the active segment.
2. Rename `segment_active.dat` → `segment_{nextId}.dat`.
3. Create a new `segment_active.dat`.
4. Update internal state (current segment file handle and ID).

---

### 2.5 Compaction & Merge Algorithm

**Trigger**: Manual (`store.compact()`) or periodic background task (out of scope for MVP; document as future work).

**Candidate selection**: Pick the **two oldest closed segments** (lowest IDs). If only one segment exists, no-op (or wait until more segments accumulate).

**Step-by-step**:

1. **Read phase**:
   - Open `segment_000001.dat` and `segment_000002.dat` for reading.
   - Iterate through all records in segment order (oldest to newest). Parse each record into `{ key, value, timestamp, isDeleted }`.
   - Collect into a temporary in-memory map: `mergeMap: Map<key, { value, timestamp, isDeleted }>`.
   - For duplicate keys, keep only the record with the **latest timestamp** (or latest by order if timestamps tie).

2. **Write phase**:
   - Create a new temporary segment file: `segment_merged_tmp.dat`.
   - Iterate through `mergeMap` and write each `{ key, value, timestamp }` (skip entries with `isDeleted = true` if they're the final state).
   - Close and `fsync()` the merged segment.

3. **Atomic swap**:
   - Rename `segment_merged_tmp.dat` → `segment_merged.dat`.
   - Atomically update the in-memory index: remove entries for keys in the old segments, add entries for keys in the merged segment.
   - Delete `segment_000001.dat` and `segment_000002.dat`.
   - Rename `segment_merged.dat` → `segment_000001.dat` (reuse lowest ID for simplicity, or assign a new ID and update segment list).

4. **Concurrency**: Readers continue to use old segments until the swap completes. Use a **read-write lock** or **atomic pointer swap** to switch segment references.

**Memory considerations**: If segments are large (e.g., 64 MB each × 2 = 128 MB of data), reading all records into memory may be expensive. For a teaching project, this is acceptable. A production system would use external merge-sort or streaming compaction.

---

### 2.6 Crash Recovery Algorithm

**On `BitcaskStore.open(dirPath)`**:

1. **Scan directory** for segment files: `segment_*.dat` (sorted by ID).
2. **Check for active segment**: If `segment_active.dat` exists, include it in the scan.
3. **For each segment file** (oldest to newest):
   - Check if a corresponding `.hint` file exists.
   - **If hint file exists and is valid**:
     - Read hint file line-by-line (or in a compact binary format): each line is `key, timestamp, fileId, valuePos, valueSize`.
     - Insert/update the in-memory hash map: `index[key] = { fileId, valuePos, valueSize, timestamp }`.
   - **Else (no hint or hint corrupt)**:
     - Open the segment file and scan all records:
       - Read 18-byte header.
       - Verify CRC32. If mismatch, **stop scanning this segment** (assume trailing corruption from crash). Log a warning.
       - Decode `timestamp`, `keySize`, `valueSize`, and read key bytes.
       - Compute `valuePos = currentOffset + 18 + keySize`.
       - Update index: `index[key] = { fileId, valuePos, valueSize, timestamp }`.
       - Skip value bytes and move to next record.
4. **Handle active segment specially**:
   - If `segment_active.dat` was being written when the crash occurred, its last record may be incomplete.
   - Scan it and stop at the first CRC error or EOF.
   - Truncate the file to the last valid record boundary (optional; alternatively, leave it and just ignore the trailing junk on reads).
5. **Return the store instance** with the rebuilt index.

**Hint file format** (optional optimization):

Binary format (per key):
```
+----------+----------+-------------+----------+------------+----------+
| KeySize  | Key bytes| Timestamp   | ValuePos | ValueSize  | (repeat) |
| (2 bytes)| (var)    | (8 bytes)   | (8 bytes)| (4 bytes)  |          |
+----------+----------+-------------+----------+------------+----------+
```

Each entry is `18 + keySize` bytes. No CRC needed (if the hint file is corrupt, fall back to scanning the segment).

---

### 2.7 Directory Layout

```
<dirPath>/
  segment_active.dat        # Current writable segment
  segment_000001.dat        # Closed segment 1
  segment_000001.hint       # Hint file for segment 1 (optional)
  segment_000002.dat        # Closed segment 2
  segment_000002.hint       # Hint file for segment 2 (optional)
  ...
  .lock                     # Lockfile to prevent concurrent writes (optional)
```

**Lockfile** (recommended for safety): On `open()`, create or acquire `.lock` (using `fs.open()` with exclusive flags or a library like `proper-lockfile`). Release on `close()`. Prevents multiple processes from writing simultaneously.

---

## 3. Recommended Module/File Breakdown

Organize the TypeScript codebase into clear modules:

```
src/
  index.ts                  // Re-exports BitcaskStore, main entry point
  store.ts                  // BitcaskStore class (facade, public API)
  segment.ts                // Segment file abstraction (read/write records)
  record.ts                 // Record encoding/decoding (binary format)
  index.ts                  // In-memory index (hash map wrapper)
  compactor.ts              // Compaction & merge logic
  recovery.ts               // Crash recovery and hint file generation
  utils.ts                  // CRC32, file locking, helpers
  
cli.ts or repl.ts           // Demo CLI or REPL for interactive testing

tests/
  store.test.ts             // Integration tests for public API
  record.test.ts            // Unit tests for record encoding/decoding
  segment.test.ts           // Unit tests for segment read/write
  compaction.test.ts        // Tests for merge/compaction correctness
  recovery.test.ts          // Tests for crash recovery and hint files
```

**Module responsibilities**:

- **`record.ts`**: 
  - `encodeRecord(key, value, timestamp): Buffer` — returns binary record bytes.
  - `encodeTombstone(key, timestamp): Buffer`.
  - `decodeRecordHeader(buf: Buffer): { crc, timestamp, keySize, valueSize }`.
  - `decodeKey(buf: Buffer, offset, keySize): string`.
  - CRC validation.

- **`segment.ts`**: 
  - `Segment` class: wraps a file descriptor + path.
  - `append(recordBytes: Buffer): offset` — appends to active segment, returns byte offset.
  - `readValue(offset: number, size: number): Buffer` — seeks and reads value bytes.
  - `scanRecords(callback: (key, timestamp, valuePos, valueSize) => void)` — iterate all records for recovery/compaction.
  - `close()`, `sync()`.

- **`index.ts`**: 
  - `Index` class: wraps `Map<string, IndexEntry>`.
  - `get(key)`, `set(key, entry)`, `delete(key)`, `keys()`.
  - Maybe serialize/deserialize for hint files.

- **`compactor.ts`**: 
  - `compact(segments: Segment[], index: Index): MergedSegment` — implements merge algorithm.
  - Background task scheduling (future work).

- **`recovery.ts`**: 
  - `rebuildIndex(dirPath: string): Index` — scans segments and hint files.
  - `writeHintFile(segment: Segment, index: Index)` — generates hint file after closing a segment.

- **`store.ts`**: 
  - Orchestrates all modules.
  - Manages active segment, segment list, index, and file handles.
  - Implements `put`, `get`, `delete`, `keys`, `compact`, `open`, `close`.

---

## 4. Test Plan

**Test categories**:

### 4.1 Basic Operations
- **Round-trip**: `put("foo", "bar")` → `get("foo")` returns `"bar"`.
- **Overwrite**: `put("foo", "v1")`, `put("foo", "v2")` → `get("foo")` returns `"v2"`.
- **Delete**: `put("foo", "bar")`, `delete("foo")` → `get("foo")` returns `null`.
- **Non-existent key**: `get("missing")` returns `null`.

### 4.2 Persistence & Reopen
- Put some keys, close the store, reopen → all keys are still present and correct.
- Write, crash-simulate (kill process or corrupt the last byte of active segment), reopen → index rebuilds correctly, ignoring the corrupt trailing record.

### 4.3 Tombstones
- Delete a key, reopen → key is still deleted (tombstone persists).
- Delete a key, compact → tombstone is discarded (if no subsequent `put`), key disappears from index.

### 4.4 Compaction
- Put many key-value pairs (enough to span multiple segments).
- Overwrite some keys multiple times.
- Compact → disk usage decreases, `get` still returns latest values.
- Deleted keys disappear from compacted segments.

### 4.5 Crash Recovery
- Write records to active segment, simulate a crash (partial record at end).
- Reopen → index rebuilt, partial record ignored (CRC mismatch).
- Store remains usable, new writes succeed.

### 4.6 `keys()` Correctness
- Insert keys `["a", "b", "c"]`, delete `"b"` → `keys()` returns `["a", "c"]` (order unspecified).
- After compaction, `keys()` is still correct.

### 4.7 Hint Files (if implemented)
- Write segment, generate hint file.
- Reopen → recovery via hint file is faster than scanning segment.
- Corrupt hint file → fallback to segment scan works.

### 4.8 Edge Cases
- **Large values**: Put a 1 MB string, retrieve it correctly.
- **Large keys**: Put a 10 KB key (within 64 KB limit), retrieve correctly.
- **Empty value**: `put("key", "")` → `get("key")` returns `""` (not `null`).
- **Unicode keys/values**: `put("こんにちは", "世界")` → round-trip correctly.
- **Segment rollover**: Fill active segment past 64 MB threshold → new segment created, old segment closed, reads still work.

### 4.9 Concurrency (basic)
- Concurrent reads (`get` from multiple promises) should not corrupt data.
- (Optional) Test that only one writer can open the store (lockfile prevents concurrent opens).

---

## 5. Known Limitations & Teaching Talking Points

### Limitations (by design for this MVP)

1. **Memory-bound keyspace**: All keys must fit in RAM. If you have 10 million keys × ~80 bytes each = ~800 MB of RAM just for the index. Not suitable for datasets with billions of keys.

2. **No range queries**: The hash index is unordered. You cannot efficiently query `get_range("a", "z")` or iterate keys in sorted order. For this, you'd need an LSM-tree with SSTables (sorted segments) and bloom filters.

3. **No transactions**: Each `put` is independent. No multi-key atomic writes (no `putBatch([{key, value}, ...]))` that succeeds or fails atomically). ACID semantics require a WAL (write-ahead log) and two-phase commit, which are beyond this MVP.

4. **No replication**: This is a single-node store. Replication (multi-node, consensus, leader election, conflict resolution) is a separate distributed systems problem (DDIA Chapters 5-9).

5. **Single writer**: Only one process can open the store at a time (enforced by lockfile). Multi-writer requires coordination (e.g., a server process with client connections, or a distributed consensus protocol).

6. **No versioning/snapshots**: Each key has only one value (the latest). No support for "get value at timestamp T" or "snapshot isolation". This requires MVCC (multi-version concurrency control), which is more complex.

7. **No compression**: Segment files store raw UTF-8 strings. Production systems (RocksDB, Cassandra) compress values (e.g., with Snappy or LZ4) to save disk space. Compression is orthogonal to the core Bitcask algorithm and omitted here for simplicity.

8. **No background compaction scheduling**: Compaction must be triggered manually. A real system would run a background thread that periodically merges old segments when idle or when disk usage exceeds a threshold.

9. **No bloom filters**: On `get(key)` for a missing key, we must check the index (O(1) but still a hash lookup). Bloom filters (probabilistic data structure) can quickly rule out missing keys without a lookup. LSM-trees use them; Bitcask does not (since all keys are in memory anyway, bloom filters provide less benefit).

### Where DDIA Says to Go Next

- **LSM-trees & SSTables (DDIA §3.3)**: For ordered keys, range queries, and scaling beyond memory. Examples: LevelDB, RocksDB, Cassandra, HBase.
- **B-trees (DDIA §3.2)**: For update-in-place databases with transactional guarantees. Examples: PostgreSQL, MySQL InnoDB.
- **Full-text search engines (DDIA §3.4)**: Inverted indexes for fuzzy/prefix/substring queries. Examples: Elasticsearch, Solr.
- **Distributed storage (DDIA Chapters 5-9)**: Replication (leader-follower, multi-leader, leaderless), partitioning/sharding, consensus (Raft, Paxos), eventual consistency vs strong consistency.

### Teaching Talking Points (for Presentation Deck)

1. **Why append-only?** Sequential I/O is king. Show benchmarks: HDD sequential write ~100 MB/s, random write ~1 MB/s. SSDs are better but still benefit.
2. **The in-memory bottleneck**: Hash indexes are simple but RAM-limited. Show the math: 1M keys = ~80 MB, 100M keys = ~8 GB. LSM-trees solve this with sparse indexes + bloom filters.
3. **Compaction is garbage collection for logs**: Just like GC in programming languages, compaction reclaims space from "dead" (overwritten/deleted) objects.
4. **Crash recovery: the price of durability**: Rebuilding the index on startup takes time. Hint files trade disk space (redundant metadata) for faster recovery. Alternative: periodic index snapshots (not in Bitcask, but common in other systems).
5. **Bitcask in the wild**: Used in Riak (a distributed key-value store). Chosen for its simplicity, predictability, and low latency for small-to-medium keyspaces.
6. **From Bitcask to LSM**: If you need range queries or billions of keys, move to LSM-trees. The core ideas (append-only logs, background merging) carry over; the main addition is sorting and sparse indexes.

---

## 6. Implementation Checklist (For the Implementer Agent)

- [ ] Set up TypeScript project (`tsconfig.json`, `package.json`, `vitest` or `jest` for tests).
- [ ] Implement `record.ts`: encoding, decoding, CRC validation.
  - [ ] Unit tests for `encodeRecord`, `encodeTombstone`, `decodeRecordHeader`.
  - [ ] Test CRC validation (correct record passes, corrupted record fails).
- [ ] Implement `segment.ts`: file append, read, scan.
  - [ ] Unit tests for appending and reading records.
- [ ] Implement `index.ts`: hash map wrapper.
  - [ ] Unit tests for get/set/delete/keys.
- [ ] Implement `store.ts`: public API (`put`, `get`, `delete`, `keys`, `open`, `close`).
  - [ ] Integration test: basic put/get/delete.
  - [ ] Integration test: reopen and persistence.
- [ ] Implement segment rollover (64 MB threshold).
  - [ ] Test: write enough data to trigger rollover, verify new segment created.
- [ ] Implement `recovery.ts`: scan segments, rebuild index.
  - [ ] Test: write data, close, reopen → data intact.
  - [ ] Test: simulate crash (truncate active segment mid-record), reopen → index rebuilt up to last valid record.
- [ ] Implement tombstones in `put`/`get`/`delete`.
  - [ ] Test: delete key, reopen, key is null.
- [ ] Implement `compactor.ts`: merge two segments.
  - [ ] Test: write to multiple segments with overwrites, compact, verify disk usage reduced and latest values correct.
  - [ ] Test: delete key, compact → tombstone disappears.
- [ ] (Optional) Implement hint files.
  - [ ] Write hint file on segment close.
  - [ ] Read hint file on recovery (faster than segment scan).
  - [ ] Test: verify hint file correctness.
- [ ] (Optional) Implement lockfile for exclusive store access.
  - [ ] Test: second open attempt fails while store is open.
- [ ] Write CLI/REPL for manual testing:
  - Commands: `put <key> <value>`, `get <key>`, `delete <key>`, `keys`, `compact`, `exit`.
- [ ] Run full test suite, ensure all tests pass.
- [ ] Measure and document performance (optional but fun):
  - Inserts/sec, reads/sec, disk footprint before/after compaction.

---

## 7. Appendix: Example Record Hex Dump

**Example**: `put("hello", "world")` at timestamp `1672531200000` (2023-01-01 00:00:00 UTC).

Binary layout (little-endian):

```
Offset | Bytes (hex)          | Field
-------|----------------------|---------------------------
0x00   | 3A 2B 1C 0D          | CRC32 (example: 0x0D1C2B3A)
0x04   | 00 70 8D 5F 85 01 00 00 | Timestamp: 1672531200000 (0x000001858F5D7000 in LE)
0x0C   | 05 00                | KeySize: 5 (0x0005)
0x0E   | 05 00 00 00          | ValueSize: 5 (0x00000005)
0x12   | 68 65 6C 6C 6F       | Key bytes: "hello" (UTF-8)
0x17   | 77 6F 72 6C 64       | Value bytes: "world" (UTF-8)
```

Total size: 28 bytes (18-byte header + 5 + 5).

**Tombstone example**: `delete("hello")` at timestamp `1672531200001`.

```
Offset | Bytes (hex)          | Field
-------|----------------------|---------------------------
0x00   | 4B 3C 2D 1E          | CRC32 (example)
0x04   | 01 70 8D 5F 85 01 00 00 | Timestamp: 1672531200001
0x0C   | 05 00                | KeySize: 5
0x0E   | FF FF FF FF          | ValueSize: -1 (tombstone)
0x12   | 68 65 6C 6C 6F       | Key bytes: "hello"
```

Total size: 23 bytes (no value bytes).

---

## 8. References & Further Reading

- **"Designing Data-Intensive Applications" (DDIA) by Martin Kleppmann**:
  - Chapter 3: "Storage and Retrieval" (log-structured storage, hash indexes, SSTables, LSM-trees, B-trees).
  - Chapter 2: "Data Models and Query Languages" (key-value vs document vs relational).
  - Chapters 5-9: Replication, partitioning, transactions, distributed consistency.

- **Bitcask paper** (Basho, 2010): "Bitcask: A Log-Structured Hash Table for Fast Key/Value Data"  
  [https://riak.com/assets/bitcask-intro.pdf](https://riak.com/assets/bitcask-intro.pdf)

- **RocksDB documentation** (Meta/Facebook): [https://rocksdb.org/](https://rocksdb.org/)  
  Modern production LSM-tree implementation. Study its compaction strategies, bloom filters, and write-ahead log.

- **LevelDB** (Google): [https://github.com/google/leveldb](https://github.com/google/leveldb)  
  Original LSM-tree implementation (predecessor to RocksDB). Simpler codebase, good for learning.

- **Log-structured file systems**: "The Design and Implementation of a Log-Structured File System" (Rosenblum & Ousterhout, 1991).  
  Academic paper on LFS — the inspiration for log-structured storage in databases.

---

## Conclusion

This specification defines a minimal but fully functional Bitcask-style key-value store. The implementation will require ~500-1000 lines of TypeScript (excluding tests and CLI). The design prioritizes **pedagogical clarity** over production-grade performance or features.

**Key design decisions locked in**:
1. Append-only log with hash-indexed in-memory map (Bitcask model).
2. String keys (max 64 KB), string values (max 2 GB).
3. Fixed 18-byte record header: CRC32 + timestamp + keySz + valSz (little-endian).
4. Tombstones via `valueSize = -1`.
5. Segment files: 64 MB rollover threshold, numbered sequentially.
6. Crash recovery via segment scanning + optional hint files.
7. Manual compaction (merge two oldest segments, discard stale data).
8. Single-writer concurrency (lockfile).
9. No range queries, no transactions, no replication (documented limitations).

The IMPLEMENTER can proceed directly from this spec to write code. The PRESENTER can extract the conceptual sections (1.1-1.9) and limitations (5) for the teaching deck.
