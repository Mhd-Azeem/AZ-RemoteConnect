import { createServer } from 'node:http';
import { randomInt, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const hash = value => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('hex');
const send = (ws, value) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value)); };

// The reverse proxy supplies WSS. Inner TLS keeps desktop/input bytes opaque to
// this relay. A device ID is an address, never authorization to control a PC.
export function createRelay({ database = './data/devices.json', maxDevices = 10000,
  approvalMs = 60000, attachMs = 20000, maxConnectionsPerIp = 12 } = {}) {
  let devices = {};
  try { devices = JSON.parse(readFileSync(database, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const online = new Map(), sessions = new Map(), joins = new Map(), ips = new Map();
  const http = createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404, { 'Content-Type': 'text/plain' });
    res.end(req.url === '/healthz' ? 'ok\n' : 'Not found\n');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
  function persist() {
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database + '.tmp', JSON.stringify(devices), { mode: 0o600 });
    renameSync(database + '.tmp', database);
  }
  function finish(s, reason = 'Session ended') {
    if (!sessions.delete(s.id)) return;
    clearTimeout(s.timer); joins.delete(s.hostToken); joins.delete(s.viewerToken);
    send(s.host.control, { type: 'ended', session: s.id, message: reason });
    send(s.viewer.control, { type: 'ended', session: s.id, message: reason });
    for (const ws of [s.hostSocket, s.viewerSocket]) ws?.close(1000, 'Session ended');
  }
  http.on('upgrade', (req, socket, head) => {
    const ip = req.socket.remoteAddress;
    if (!['/control', '/tunnel'].includes(req.url) || (ips.get(ip) ?? 0) >= maxConnectionsPerIp) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); return;
    }
    ips.set(ip, (ips.get(ip) ?? 0) + 1);
    socket.once('close', () => { const n = (ips.get(ip) ?? 1) - 1; if (n) ips.set(ip, n); else ips.delete(ip); });
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    let device, joined, alive = true, messages = 0, windowStart = Date.now();
    ws.on('pong', () => { alive = true; });
    const authenticationTimer = setTimeout(() => { if (!device && !joined) ws.close(1008, 'Authentication timeout'); }, 10000);
    const heartbeat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 30000);
    ws.on('error', () => {});
    ws.on('close', () => {
      clearTimeout(authenticationTimer); clearInterval(heartbeat);
      if (device && online.get(device.id) === device) {
        online.delete(device.id);
        for (const s of sessions.values()) if (s.host === device || s.viewer === device) finish(s, 'Device disconnected');
      }
      if (joined) finish(joined.session);
    });
    ws.on('message', (bytes, binary) => {
      try {
        if (joined) {
          if (!binary || !joined.session.ready) return ws.close(1008, 'Binary session data required');
          const peer = joined.role === 'host' ? joined.session.viewerSocket : joined.session.hostSocket;
          if (!peer || peer.readyState !== WebSocket.OPEN || peer.bufferedAmount > 4 * 1024 * 1024) {
            finish(joined.session, 'Slow or disconnected peer'); return;
          }
          peer.send(bytes, { binary: true }); return;
        }
        if (binary || bytes.length > 4096) return ws.close(1008, 'Invalid control message');
        if (Date.now() - windowStart > 60000) { messages = 0; windowStart = Date.now(); }
        if (++messages > 60) return ws.close(1008, 'Rate limit');
        const m = JSON.parse(bytes.toString());
        if (req.url === '/tunnel') {
          const ticket = typeof m.token === 'string' ? joins.get(m.token) : null;
          if (m.type !== 'join' || !ticket) return ws.close(1008, 'Invalid ticket');
          joins.delete(m.token); joined = ticket; clearTimeout(authenticationTimer);
          const s = ticket.session;
          s[ticket.role + 'Socket'] = ws;
          if (s.hostSocket && s.viewerSocket) {
            s.ready = true; clearTimeout(s.timer);
            send(s.hostSocket, { type: 'ready' }); send(s.viewerSocket, { type: 'ready' });
          }
          return;
        }
        if (!device) {
          if (m.type !== 'register' || !/^[a-f0-9]{64}$/.test(m.secret ?? '') || !/^[A-F0-9]{64}$/.test(m.fingerprint ?? ''))
            return ws.close(1008, 'Invalid registration');
          let id = m.id;
          if (id) {
            const saved = devices[id];
            if (!saved || !timingSafeEqual(Buffer.from(saved.secretHash, 'hex'), Buffer.from(hash(m.secret), 'hex')) || saved.fingerprint !== m.fingerprint)
              return ws.close(1008, 'Device identity mismatch');
          } else {
            if (Object.keys(devices).length >= maxDevices) return ws.close(1008, 'Registration capacity reached');
            do { id = String(randomInt(10000000, 100000000)); } while (devices[id]);
            devices[id] = { secretHash: hash(m.secret), fingerprint: m.fingerprint }; persist();
          }
          if (online.has(id)) return ws.close(1008, 'Device already online');
          device = { id, control: ws, lastRequest: 0 };
          online.set(id, device); clearTimeout(authenticationTimer);
          send(ws, { type: 'registered', id }); return;
        }
        if (m.type === 'connect') {
          if (Date.now() - device.lastRequest < 5000) { send(ws, { type: 'error', message: 'Please wait before requesting again' }); return; }
          device.lastRequest = Date.now();
          const host = online.get(m.target);
          const busy = [...sessions.values()].some(s => s.host === device || s.viewer === device || s.host === host || s.viewer === host);
          if (!host || host === device || busy) { send(ws, { type: 'error', message: 'Device unavailable or busy' }); return; }
          const s = { id: token(), host, viewer: device };
          sessions.set(s.id, s);
          s.timer = setTimeout(() => finish(s, 'Approval timed out'), approvalMs);
          send(host.control, { type: 'incoming', session: s.id, from: device.id });
          send(ws, { type: 'waiting', session: s.id }); return;
        }
        const s = sessions.get(m.session);
        if (m.type === 'decision' && s?.host === device && !s.hostToken) {
          if (m.accept !== true) { finish(s, 'Host declined'); return; }
          clearTimeout(s.timer);
          s.hostToken = token(); s.viewerToken = token();
          joins.set(s.hostToken, { session: s, role: 'host' });
          joins.set(s.viewerToken, { session: s, role: 'viewer' });
          s.timer = setTimeout(() => finish(s, 'Secure connection timed out'), attachMs);
          send(s.host.control, { type: 'accepted', session: s.id, role: 'host', token: s.hostToken });
          send(s.viewer.control, { type: 'accepted', session: s.id, role: 'viewer', token: s.viewerToken, fingerprint: devices[s.host.id].fingerprint });
        } else if (m.type === 'cancel' && (s?.host === device || s?.viewer === device)) finish(s);
      } catch { ws.close(1008, 'Invalid message'); }
    });
  });
  return { http, async close() {
    for (const s of sessions.values()) finish(s);
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => http.close(resolve));
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const relay = createRelay({ database: process.env.DATABASE ?? './data/devices.json' });
  relay.http.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1', () => console.log('AZ relay listening'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await relay.close(); process.exit(0); });
}
