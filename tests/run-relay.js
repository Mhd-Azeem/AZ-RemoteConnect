import { createRelay } from '../server/src/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'az-windows-test-'));
const relay = createRelay({ database: join(dir, 'devices.json') });
relay.http.listen(18787, '127.0.0.1', () => console.log('Test relay ws://127.0.0.1:18787'));
process.on('SIGINT', async () => { await relay.close(); rmSync(dir, { recursive:true, force:true }); process.exit(0); });
