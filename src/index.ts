/**
 * Public API barrel for the Bitcask-style key-value store.
 *
 * Re-exports the main BitcaskStore class and types.
 * Note: The in-memory index lives in mem-index.ts to avoid naming collision
 * with this barrel file.
 */

export { BitcaskStore, BitcaskOptions } from './store.js';
export { IndexEntry } from './mem-index.js';
