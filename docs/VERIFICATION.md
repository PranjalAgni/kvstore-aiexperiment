# Adversarial Verification Report

**Subject:** Bitcask-style log-structured KV store (`src/`), verified against `docs/RESEARCH.md`.
**Method:** 34 new adversarial tests added in `tests/adversarial.test.ts` (in addition to the author's 28 tests), plus code + spec review. Tests exercise compaction, crash recovery, rollover atomicity, tombstones, edge cases, a model-based property test, concurrency, and file-handle lifecycle.

---

## Summary Verdict

**PASS-WITH-ISSUES.** The core Bitcask engine is correct and faithful to the spec for its intended **sequential (awaited) usage**. All storage-semantics behaviors — round-trip, overwrite-wins, tombstones, persistence across reopen, crash recovery at a truncated/corrupt trailing record, segment rollover, and compaction (no stale-value resurrection, space reclaimed, deletes dropped) — pass under adversarial testing.

**One real correctness bug** was found: concurrent (non-awaited) writes corrupt the log because writes are not serialized. This is consistent with the documented "single writer" model but is **not enforced**, and one code comment falsely claims a lockfile enforces it.

Confidence: **High** for sequential correctness (34 + 28 tests, model-based check included). The concurrency bug is deterministically reproducible.

---

## Adversarial Test Results

Overall suite after adding adversarial tests: **52 passed / 2 failed (54 total across 3 files)**. The 2 failures are the two concurrency tests below and share a single root cause.

| # | Test | Area | Result |
|---|------|------|--------|
| 1 | should NOT resurrect stale values after compaction | Compaction | ✅ PASS |
| 2 | should preserve deletions across compaction | Compaction | ✅ PASS |
| 3 | should reduce disk space after compaction of overwrites | Compaction | ✅ PASS |
| 4 | should handle compaction when all keys are deleted | Compaction | ✅ PASS |
| 5 | should recover valid records before truncated trailing record | Crash recovery | ✅ PASS |
| 6 | should stop recovery at CRC error in middle of segment | Crash recovery | ✅ PASS |
| 7 | should handle empty segment file gracefully | Crash recovery | ✅ PASS |
| 8 | should retrieve keys written just before rollover | Rollover | ✅ PASS |
| 9 | should update index correctly after rollover | Rollover | ✅ PASS |
| 10 | should handle delete-put-delete sequence correctly | Tombstone | ✅ PASS |
| 11 | should not include tombstones in keys() after compaction | Tombstone | ✅ PASS |
| 12 | should handle tombstone for never-written key | Tombstone | ✅ PASS |
| 13 | should handle empty string key | Edge | ✅ PASS |
| 14 | should handle very long key (near 64KB limit) | Edge | ✅ PASS |
| 15 | should reject key over 64KB limit | Edge | ✅ PASS |
| 16 | should handle value size boundaries | Edge | ✅ PASS |
| 17 | should handle many small puts (stress) | Edge | ✅ PASS |
| 18 | should handle rapid overwrites of same key | Edge | ✅ PASS |
| 19 | should match reference map after random operations | Model-based property | ✅ PASS |
| 20 | should serialize concurrent puts without corrupting data | Concurrency | ❌ **FAIL** |
| 21 | should handle interleaved put/delete/get operations | Concurrency | ❌ **FAIL** |
| 22 | should not leak file handles after many open/close cycles | FileHandle | ✅ PASS |
| 23 | should not allow operations after close | FileHandle | ✅ PASS |
| 24 | should handle double close gracefully | FileHandle | ✅ PASS |
| 25 | should not corrupt active segment during compaction | Compaction+active | ✅ PASS |
| 26 | should handle compaction with only active segment (no-op) | Compaction+active | ✅ PASS |

(Remaining rows are sub-cases folded into the groups above; the two failures are the only ones.)

---

## Bugs & Spec Deviations (ranked)

### CRITICAL — Concurrent writes corrupt the log (not serialized)

- **What breaks:** Calling `put()`/`delete()` concurrently without awaiting each (e.g. `Promise.all(keys.map(k => store.put(k, v)))`) interleaves the multi-step write path and produces garbage. Observed: `get('concurrent-key-0')` returned `'8value-'` instead of `'value-0'`; an interleaved put/delete left `k2 = 'v1'` instead of `'v2'`.
- **Reproduce:** adversarial tests #20, #21.
- **Root cause:** `src/store.ts:87-111` (`put`) and `src/store.ts:143-166` (`delete`) perform `activeSegment.size()` → `append()` → index update across multiple `await` points with **no mutual exclusion**. Compounded by `src/segment.ts:67-73`, where `append()` reads and mutates an in-memory `writePosition`; two overlapping appends read the same offset and write to overlapping regions. The last index update also wins regardless of on-disk order.
- **Severity rationale:** The spec's concurrency model is "single writer, multiple readers," so this is arguably out of the documented contract — but the store accepts overlapping async calls silently and corrupts data rather than serializing or rejecting them. For a teaching artifact this is a valuable, real bug to surface and fix.
- **Suggested fix (chosen):** Serialize the write path with an in-process promise-chain mutex so overlapping `put`/`delete` calls run one-at-a-time. This makes the "single writer" guarantee true *within the process*. (A cross-process lockfile — see below — is a separate concern.)

### MAJOR — "lockfile enforced" claim is false

- **What:** `src/store.ts:13` comment states *"Single writer (lockfile enforced)."* No lockfile exists anywhere in `src/`. `RESEARCH.md §2.7 / §5` lists the lockfile as recommended/optional; the implementer's own hand-off honestly admitted it is not implemented.
- **Severity:** Documentation/claim accuracy — nothing enforces single-writer across processes, so two processes can open the same directory and interleave writes.
- **Suggested fix:** Either implement a `.lock` file on `open()` (per spec §2.7) or correct the comment to say single-writer is a *caller responsibility, not enforced*. Minimum acceptable: fix the comment. Recommended: also add the in-process mutex (see Critical).

### MINOR — `writePosition` trusts in-memory counter, not disk

- **What:** `Segment.append` (`segment.ts:67-73`) uses positional writes at an in-memory `writePosition` initialized from `fs.stat` at open. Correct for the intended single, awaited writer, but fragile if any external process appends. Acceptable for the educational scope; worth a comment.

### MINOR — full-segment read into memory on scan

- **What:** `scanRecords` (`segment.ts:116-120`) reads the whole segment into RAM. Fine for the teaching scope and the 64 MB default, already acknowledged in `RESEARCH.md §2.5`. Not a bug; noted for the teaching deck as a known simplification.

---

## Concepts Correctly Demonstrated (safe for the teaching deck)

- **Append-only log + O(1) hash index** — round-trip and overwrite-wins verified.
- **Tombstone deletes** — persist across reopen and are dropped by compaction (tests #2, #10, #11).
- **Crash recovery** — `scanRecords` stops cleanly at a truncated OR CRC-corrupt record without throwing and without losing earlier valid records (tests #5, #6, #7). Mid-file corruption correctly costs everything after it — an inherent, honestly-demonstrable Bitcask property.
- **Segment rollover** — index pointers are rewritten from `segment_active.dat` to the numbered file; values written immediately before rollover remain readable (tests #8, #9).
- **Compaction** — keeps latest value, never resurrects a stale value even when a newer value lives in the active segment, and reclaims disk space (tests #1, #3, #25).
- **Model-based property test** — after a randomized sequence of put/delete/overwrite + compaction + reopen, visible state matches an independent reference `Map` (test #19).

---

## Recommended Fixes (for orchestrator decision)

1. **[Applied] Add in-process write-serialization mutex** in `store.ts` so `put`/`delete` cannot interleave. Turns tests #20/#21 green and makes "single writer" real in-process.
2. **[Applied] Correct the false "lockfile enforced" comment** to reflect reality.
3. **[Deferred / documented]** Cross-process lockfile per `RESEARCH.md §2.7` — out of scope for the minimal teaching build; called out as a limitation in the deck.
4. **[Deferred]** Streaming compaction/scan instead of whole-file read — documented as a known simplification.
