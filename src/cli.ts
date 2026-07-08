/**
 * Interactive CLI/REPL for testing the BitcaskStore.
 *
 * Commands:
 * - put <key> <value>: Insert or update a key-value pair
 * - get <key>: Retrieve the value for a key
 * - delete <key>: Delete a key
 * - keys: List all active keys
 * - compact: Trigger compaction
 * - stats: Show store statistics
 * - help: Show this help message
 * - exit: Close the store and exit
 */

import * as readline from 'readline';
import * as fs from 'fs/promises';
import * as path from 'path';
import { BitcaskStore } from './store.js';

const DATA_DIR = './bitcask-data';

async function main() {
  console.log('🔑 Bitcask KV Store REPL');
  console.log('========================\n');
  console.log('Opening store at:', DATA_DIR);

  // Open the store (configurable for demo: 1 MB segments for easy rollover testing)
  const store = await BitcaskStore.open(DATA_DIR, { maxSegmentSize: 1024 * 1024 }); // 1 MB for demo
  console.log('Store opened successfully!\n');
  console.log('Type "help" for available commands.\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'bitcask> '
  });

  rl.prompt();

  rl.on('line', async (line: string) => {
    const input = line.trim();

    if (!input) {
      rl.prompt();
      return;
    }

    const parts = input.split(/\s+/);
    const command = parts[0].toLowerCase();
    const args = parts.slice(1);

    try {
      switch (command) {
        case 'put':
          if (args.length < 2) {
            console.log('Usage: put <key> <value>');
          } else {
            const key = args[0];
            const value = args.slice(1).join(' ');
            await store.put(key, value);
            console.log(`✓ Put: ${key} = ${value}`);
          }
          break;

        case 'get':
          if (args.length < 1) {
            console.log('Usage: get <key>');
          } else {
            const key = args[0];
            const value = await store.get(key);
            if (value === null) {
              console.log(`✗ Key not found: ${key}`);
            } else {
              console.log(`✓ Get: ${key} = ${value}`);
            }
          }
          break;

        case 'delete':
          if (args.length < 1) {
            console.log('Usage: delete <key>');
          } else {
            const key = args[0];
            await store.delete(key);
            console.log(`✓ Deleted: ${key}`);
          }
          break;

        case 'keys':
          {
            const keys = store.keys();
            if (keys.length === 0) {
              console.log('(no keys)');
            } else {
              console.log(`Keys (${keys.length}):`);
              keys.forEach(k => console.log(`  - ${k}`));
            }
          }
          break;

        case 'compact':
          await store.compact();
          console.log('✓ Compaction complete');
          break;

        case 'stats':
          {
            // Show basic stats about the store
            const keys = store.keys();
            const files = await fs.readdir(DATA_DIR);
            const segments = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat'));

            let totalSize = 0;
            for (const segment of segments) {
              const stats = await fs.stat(path.join(DATA_DIR, segment));
              totalSize += stats.size;
            }

            console.log('Store Statistics:');
            console.log(`  Keys: ${keys.length}`);
            console.log(`  Segments: ${segments.length}`);
            console.log(`  Total size: ${(totalSize / 1024).toFixed(2)} KB`);
          }
          break;

        case 'help':
          console.log('Available commands:');
          console.log('  put <key> <value>  - Insert or update a key-value pair');
          console.log('  get <key>          - Retrieve the value for a key');
          console.log('  delete <key>       - Delete a key');
          console.log('  keys               - List all active keys');
          console.log('  compact            - Trigger compaction');
          console.log('  stats              - Show store statistics');
          console.log('  help               - Show this help message');
          console.log('  exit               - Close the store and exit');
          break;

        case 'exit':
        case 'quit':
          console.log('Closing store...');
          await store.close();
          console.log('Goodbye!');
          rl.close();
          process.exit(0);
          break;

        default:
          console.log(`Unknown command: ${command}`);
          console.log('Type "help" for available commands.');
      }
    } catch (error: any) {
      console.error('Error:', error.message);
    }

    rl.prompt();
  });

  rl.on('close', async () => {
    try {
      await store.close();
    } catch (error) {
      // Ignore close errors on exit
    }
    process.exit(0);
  });
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
