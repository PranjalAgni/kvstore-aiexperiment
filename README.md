# Bitcask-Style Key-Value Store

An educational implementation of a **Bitcask-style log-structured key-value store** in Node.js + TypeScript, inspired by Chapter 3 ("Storage and Retrieval") of Martin Kleppmann's [Designing Data-Intensive Applications (DDIA)](https://dataintensive.net/).

**Purpose**: This is a learning project to internalize concepts like log-structured storage, hash indexes, compaction, tombstones, and crash recovery. It prioritizes clarity and correctness over production-grade performance.

## Core Concepts (from DDIA)

### Log-Structured Storage

All writes are **append-only** to a sequential log file. This makes writes very fast (sequential I/O) but requires an index for efficient reads.

### Hash Index (Bitcask Model)

An **in-memory hash map** maps each key to its location in the log (segment file + byte offset + value size). This enables:
- **O(1) point lookups** (memory lookup + single disk seek)
- **Fast writes** (sequential append)

**Known limitation**: All keys must fit in RAM. For billions of keys, you'd need an LSM-tree with sparse indexes and bloom filters (DDIA §3.3).

### Segments

The log is split into fixed-size **segment files** (default: 64 MB). When the active segment reaches the threshold, it's closed (made immutable) and a new active segment is opened.

### Compaction & Merging

Over time, old segments accumulate stale data (overwritten keys). **Compaction** scans old segments and keeps only the latest value for each key, discarding stale values and tombstones. This reclaims disk space.

### Tombstones

In an append-only log, **deletion** is implemented by appending a **tombstone** record (a special marker with `valueSize = -1`). Compaction removes tombstones that are the final state for a key.

### Crash Recovery

On startup, the in-memory index is rebuilt by scanning all segment files (oldest to newest). The scanner stops cleanly at the first CRC error or truncated record, handling partial writes from crashes gracefully.

## On-Disk Binary Format

Each record in a segment file has this fixed layout (18-byte header + variable key/value):

```
+------------+-------------+----------+------------+-----------+-----------+
| CRC32      | Timestamp   | KeySize  | ValueSize  | Key bytes | Value     |
| (4 bytes)  | (8 bytes)   | (2 bytes)| (4 bytes)  | (variable)| (variable)|
+------------+-------------+----------+------------+-----------+-----------+
```

- **CRC32**: Checksum for corruption detection (little-endian)
- **Timestamp**: Unix timestamp in milliseconds (8 bytes, LE)
- **KeySize**: Byte length of key (2 bytes, LE, max 65535)
- **ValueSize**: Byte length of value (4 bytes, signed LE); -1 for tombstones
- **Key/Value**: UTF-8 encoded strings

## Public API

```typescript
import { BitcaskStore } from './src/index.js';

// Open store (creates directory if needed, rebuilds index from disk)
const store = await BitcaskStore.open('./data', { maxSegmentSize: 64 * 1024 * 1024 });

// Insert or update
await store.put('key', 'value');

// Retrieve
const value = await store.get('key'); // Returns string or null

// Delete
await store.delete('key');

// List all active keys (excluding deleted)
const keys = store.keys();

// Trigger compaction (merge old segments, discard stale data)
await store.compact();

// Close gracefully
await store.close();
```

## Build & Test

### Install dependencies

```bash
npm install
```

### Build (TypeScript compilation)

```bash
npm run build
```

### Run tests

```bash
npm test
```

### Run interactive CLI demo

```bash
npm run demo
```

The CLI starts a REPL with commands:
- `put <key> <value>` — Insert or update
- `get <key>` — Retrieve value
- `delete <key>` — Delete key
- `keys` — List all active keys
- `compact` — Trigger compaction
- `stats` — Show store statistics
- `help` — Show available commands
- `exit` — Close and exit

## Known Limitations

This is an educational project, not a production database. Known limitations:

1. **Memory-bound keyspace**: All keys must fit in RAM. For 1 million keys, expect ~60-80 MB of RAM for the index.

2. **No range queries**: The hash index is unordered. You cannot efficiently query `get_range("a", "z")` or iterate keys in sorted order. For this, you'd need an LSM-tree with SSTables (DDIA §3.3).

3. **No transactions**: Each operation is independent. No multi-key atomic writes or ACID guarantees.

4. **Single writer**: Only one process can open the store at a time. No multi-writer coordination.

5. **No replication**: Single-node only. Replication, consensus, and distributed consistency are separate topics (DDIA Chapters 5-9).

6. **No compression**: Values are stored as raw UTF-8. Production systems compress values (Snappy, LZ4) to save disk space.

7. **Manual compaction**: Compaction must be triggered manually. A real system would run background compaction automatically.

## Where DDIA Says to Go Next

- **LSM-trees & SSTables (DDIA §3.3)**: For ordered keys, range queries, and scaling beyond memory. Examples: LevelDB, RocksDB, Cassandra.
- **B-trees (DDIA §3.2)**: For update-in-place databases with transactional guarantees. Examples: PostgreSQL, MySQL InnoDB.
- **Distributed storage (DDIA Chapters 5-9)**: Replication, partitioning, consensus (Raft, Paxos), eventual consistency vs strong consistency.

## Presentation

Two self-contained educational decks teaching the concepts behind this implementation are available:

- **`presentation/index.html`** — a reveal.js slide deck (arrow-key navigation, speaker notes).
- **`.lavish/kvstore-deck.html`** — a single-scroll deck produced with the LAVISH skill.

**View the reveal.js deck:**
- **Option 1 (file):** Open `presentation/index.html` directly in your browser
- **Option 2 (served):** Run `npm run present` and navigate to `http://localhost:8080`

**View the LAVISH deck:** Open `.lavish/kvstore-deck.html` directly in your browser.

The presentations cover:
- Log-structured storage fundamentals
- The Bitcask model (append-only log + hash index)
- Binary record format
- Read/write paths
- Tombstones, compaction, crash recovery
- The concurrency bug we found and fixed
- Comparison with LSM-trees and B-trees

**Speaker notes:** In the reveal.js deck, press `S` during the presentation to see teaching narration for each slide.

## Project Structure

```
src/
  index.ts          - Public API barrel (re-exports BitcaskStore)
  store.ts          - BitcaskStore class (main facade)
  segment.ts        - Segment file abstraction (append, read, scan)
  record.ts         - Binary record encoding/decoding + CRC validation
  mem-index.ts      - In-memory hash index (Map wrapper)
  recovery.ts       - Crash recovery (rebuild index from segments)
  compactor.ts      - Compaction/merge logic
  cli.ts            - Interactive REPL demo

tests/
  store.test.ts       - Integration tests for BitcaskStore
  record.test.ts      - Unit tests for record encoding/decoding
  segment.test.ts     - Unit tests for segment scan/recovery
  adversarial.test.ts - Adversarial tests (compaction, concurrency, crash recovery)

presentation/
  index.html        - Self-contained reveal.js teaching deck

.lavish/
  kvstore-deck.html - Self-contained LAVISH teaching deck (single-scroll)
```

## References

- **"Designing Data-Intensive Applications"** by Martin Kleppmann — [dataintensive.net](https://dataintensive.net/)
- **Bitcask paper** (Basho, 2010) — [PDF link](https://riak.com/assets/bitcask-intro.pdf)
- **RocksDB** (Meta/Facebook) — [rocksdb.org](https://rocksdb.org/)
- **LevelDB** (Google) — [github.com/google/leveldb](https://github.com/google/leveldb)

## License

MIT
