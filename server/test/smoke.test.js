import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { createRelay } from '../src/index.js';

// Queue immediately on socket creation so immediate server messages are retained.
async function socket(url) {
  const ws = new WebSocket(url), queue = [], waiters = [];
  ws.on('message', (b, binary) => { const m = binary ? b : JSON.parse(b); const next = waiters.shift(); next ? next(m) : queue.push(m); });
  ws.next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Message timeout')), 3000);
    waiters.push(m => { clearTimeout(timer); resolve(m); });
  });
  ws.sendJson = m => ws.send(JSON.stringify(m));
  await once(ws, 'open'); return ws;
}
async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'az-relay-'));
  const database = join(dir, 'devices.json');
  const relay = createRelay({ database, approvalMs: 250, attachMs: 500, ...options });
  relay.http.listen(0, '127.0.0.1'); await once(relay.http, 'listening');
  const base = `ws://127.0.0.1:${relay.http.address().port}`;
  t.after(async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }); });
  async function device(saved) {
    const ws = await socket(base + '/control');
    const secret = saved?.secret ?? randomBytes(32).toString('hex');
    ws.sendJson({ type: 'register', id: saved?.id ?? '', secret, fingerprint: 'A'.repeat(64) });
    const reply = await ws.next(); assert.equal(reply.type, 'registered'); assert.match(reply.id, /^\d{8}$/);
    return Object.assign(ws, { id: reply.id, secret });
  }
  return { relay, base, database, device };
}

test('unique stable IDs, hashed credentials, and stolen ID rejected', async t => {
  const f = await fixture(t), a = await f.device(), b = await f.device();
  assert.notEqual(a.id, b.id);
  assert.ok(!readFileSync(f.database, 'utf8').includes(a.secret));
  const bad = await socket(f.base + '/control');
  bad.sendJson({ type: 'register', id: a.id, secret: '0'.repeat(64), fingerprint: 'A'.repeat(64) });
  assert.equal((await once(bad, 'close'))[0], 1008);
  const saved = { id: a.id, secret: a.secret };
  a.close(); await once(a, 'close');
  const again = await f.device(saved); assert.equal(again.id, saved.id);
});

test('no ticket before approval, binary duplex, single-use tickets, and stop closes both sides', async t => {
  const f = await fixture(t, { approvalMs: 3000 }), host = await f.device(), viewer = await f.device(), stranger = await f.device();
  viewer.sendJson({ type: 'connect', target: host.id });
  const incoming = await host.next(), waiting = await viewer.next();
  assert.equal(incoming.type, 'incoming'); assert.equal(incoming.from, viewer.id);
  assert.equal(waiting.type, 'waiting'); assert.equal(waiting.token, undefined);
  stranger.sendJson({ type: 'decision', session: incoming.session, accept: true });
  host.sendJson({ type: 'decision', session: incoming.session, accept: true });
  const h = await host.next(), v = await viewer.next();
  assert.equal(h.type, 'accepted'); assert.equal(v.fingerprint, 'A'.repeat(64));
  const hs = await socket(f.base + '/tunnel'), vs = await socket(f.base + '/tunnel');
  hs.sendJson({ type: 'join', token: h.token }); vs.sendJson({ type: 'join', token: v.token });
  assert.equal((await hs.next()).type, 'ready'); assert.equal((await vs.next()).type, 'ready');
  hs.send(Buffer.from([0, 1, 2, 255])); assert.deepEqual(await vs.next(), Buffer.from([0, 1, 2, 255]));
  vs.send(Buffer.from('return')); assert.equal((await hs.next()).toString(), 'return');
  const replay = await socket(f.base + '/tunnel'); replay.sendJson({ type: 'join', token: v.token });
  assert.equal((await once(replay, 'close'))[0], 1008);
  const hc = once(hs, 'close'), vc = once(vs, 'close');
  host.sendJson({ type: 'cancel', session: incoming.session });
  assert.equal((await host.next()).type, 'ended'); await Promise.all([hc, vc]);
});

test('decline, timeout, offline ID and request rate limit', async t => {
  const f = await fixture(t), h = await f.device(), v = await f.device();
  v.sendJson({ type: 'connect', target: h.id }); const request = await h.next(); await v.next();
  h.sendJson({ type: 'decision', session: request.session, accept: false });
  assert.equal((await v.next()).message, 'Host declined'); await h.next();
  v.sendJson({ type: 'connect', target: h.id }); assert.match((await v.next()).message, /wait/);
  const v2 = await f.device(); v2.sendJson({ type: 'connect', target: h.id }); await h.next(); await v2.next();
  assert.equal((await v2.next()).message, 'Approval timed out'); await h.next();
  const v3 = await f.device(); v3.sendJson({ type: 'connect', target: '00000000' });
  assert.equal((await v3.next()).type, 'error');
});

test('control disconnect tears down pending authorization', async t => {
  const f = await fixture(t), h = await f.device(), v = await f.device();
  v.sendJson({ type: 'connect', target: h.id }); await h.next(); await v.next();
  h.close(); assert.equal((await v.next()).message, 'Device disconnected');
});
