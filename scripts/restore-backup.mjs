#!/usr/bin/env node
// Copies a backup snapshot to an empty folder on this computer, checking every file. It never writes to Backblaze.
//
//   node scripts/restore-backup.mjs --from secondary --out ./restored [--snapshot <id>]
//
// Needs the same B2_* (or B2_SECONDARY_*) variables as the server. The folder will contain private user data.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createBackupClient } from '../b2.js';
import { errorCode, readSnapshot } from '../backup.js';

export async function restore(client, outDir, snapshot = 'latest') {
  const root = path.resolve(outDir);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(root)).length) throw Object.assign(new Error('The output folder must be empty.'), { code: 'output_not_empty' });
  return readSnapshot(client, snapshot, async (file, body) => {
    const target = path.resolve(root, file.key);
    if (!target.startsWith(root + path.sep)) throw Object.assign(new Error('unsafe key'), { code: 'unsafe_file_name' });
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, body, { flag: 'wx', mode: 0o600 });
  });
}

if (process.argv[1] && import.meta.url === new URL('file://' + path.resolve(process.argv[1])).href) {
  const option = name => { const at = process.argv.indexOf('--' + name); return at > -1 ? process.argv[at + 1] : ''; };
  const from = option('from'), out = option('out');
  if (!['primary', 'secondary'].includes(from) || !out) {
    console.error('Usage: node scripts/restore-backup.mjs --from primary|secondary --out <empty folder> [--snapshot <id>]');
    process.exit(2);
  }
  const client = createBackupClient(from === 'primary' ? 'B2_' : 'B2_SECONDARY_');
  if (client.missing.length) { console.error('Missing: ' + client.missing.join(', ')); process.exit(2); }
  try {
    const result = await restore(client, out, option('snapshot') || 'latest');
    console.log(`Snapshot ${result.snapshot}: ${result.checked} of ${result.files} files restored and verified, ${result.damaged} damaged or missing.`);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error('Restore failed: ' + errorCode(error));
    process.exit(1);
  }
}
