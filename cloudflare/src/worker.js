// A small personal relay on SQLite Durable Objects (Workers Free compatible).
// Screen/input bytes stay inside the existing end-to-end TLS tunnel. The relay
// remains the trusted device directory. Never log messages or credentials.
const json = (ws, data) => { if (ws?.readyState === 1) ws.send(JSON.stringify(data)); };
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const hash = async text => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function deviceId() {
  // Rejection sampling avoids modulo bias while reserving leading zero IDs.
  const ceiling = Math.floor(0x100000000 / 90000000) * 90000000;
  let n; do { n = crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= ceiling);
  return String(10000000 + n % 90000000);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('ok\n');
    if (!['/control', '/tunnel'].includes(url.pathname)) return new Response('Not found', {status:404});
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket required', {status:426});
    return env.RELAY.get(env.RELAY.idFromName('personal-relay-v1')).fetch(request);
  }
};

export class Relay {
  constructor(ctx) {
    this.ctx = ctx; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, secretHash TEXT NOT NULL, fingerprint TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    this.sessions = new Map([...this.sql.exec('SELECT id,data FROM sessions')].map(row => [row.id, JSON.parse(row.data)]));
    this.rates = new Map();
  }
  sockets() { return this.ctx.getWebSockets().filter(ws => ws.readyState === 1); }
  byCid(cid) { return this.sockets().find(ws => ws.deserializeAttachment()?.cid === cid); }
  online(id) { return this.sockets().find(ws => ws.deserializeAttachment()?.device === id); }
  save(s) { this.sessions.set(s.id, s); this.sql.exec('INSERT OR REPLACE INTO sessions (id,data) VALUES (?,?)', s.id, JSON.stringify(s)); }
  async schedule() {
    let next = Infinity;
    for (const ws of this.sockets()) { const a = ws.deserializeAttachment(); if (a.deadline) next = Math.min(next, a.deadline); }
    for (const s of this.sessions.values()) next = Math.min(next, s.expires);
    if (next < Infinity) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
    else await this.ctx.storage.deleteAlarm();
  }
  finish(s, reason = 'Session ended') {
    if (!this.sessions.delete(s.id)) return;
    this.sql.exec('DELETE FROM sessions WHERE id=?', s.id);
    json(this.byCid(s.hostCid), {type:'ended', session:s.id, message:reason});
    json(this.byCid(s.viewerCid), {type:'ended', session:s.id, message:reason});
    for (const cid of [s.hostTunnel, s.viewerTunnel]) this.byCid(cid)?.close(1000, 'Session ended');
  }
  async fetch(request) {
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    const sockets = this.sockets();
    if (sockets.length >= 32 || sockets.filter(ws => ws.deserializeAttachment()?.ip === ip).length >= 12)
      return new Response('Connection limit', {status:429});
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({cid:random(), ip, path:new URL(request.url).pathname, deadline:Date.now()+10000, count:0, window:Date.now()});
    await this.schedule();
    return new Response(null, {status:101, webSocket:client});
  }
  async webSocketMessage(ws, message) {
    try {
      const a = ws.deserializeAttachment();
      if (a.session) {
        const s = this.sessions.get(a.session);
        if (!s || !s.ready || typeof message === 'string' || message.byteLength > 256*1024) { ws.close(1008, 'Invalid tunnel data'); return; }
        if (s.expires <= Date.now()) { this.finish(s, 'Session time limit reached'); await this.schedule(); return; }
        const peer = this.byCid(a.role === 'host' ? s.viewerTunnel : s.hostTunnel);
        if (!peer) { this.finish(s, 'Peer disconnected'); return; }
        // Bound throughput rather than allowing an unbounded opaque relay.
        let rate = this.rates.get(a.cid);
        if (!rate || Date.now() - rate.window > 1000) { rate = {window:Date.now(), bytes:0}; this.rates.set(a.cid, rate); }
        rate.bytes += message.byteLength;
        if (rate.bytes > 5*1024*1024) { this.finish(s, 'Session bandwidth limit reached'); return; }
        peer.send(message); return;
      }
      if (typeof message !== 'string' || new TextEncoder().encode(message).length > 4096) { ws.close(1008, 'Invalid control message'); return; }
      if (a.deadline && Date.now() > a.deadline) { ws.close(1008, 'Authentication timeout'); return; }
      if (Date.now() - a.window > 60000) { a.count=0; a.window=Date.now(); }
      if (++a.count > 60) { ws.close(1008, 'Rate limit'); return; }
      ws.serializeAttachment(a);
      const m = JSON.parse(message);
      if (a.path === '/tunnel') {
        if (m.type !== 'join' || !/^[a-f0-9]{64}$/.test(m.token ?? '')) { ws.close(1008, 'Invalid ticket'); return; }
        const digest = await hash(m.token);
        const s = [...this.sessions.values()].find(s => equal(s.hostToken, digest) || equal(s.viewerToken, digest));
        if (!s || s.expires <= Date.now()) { ws.close(1008, 'Invalid ticket'); return; }
        const role = equal(s.hostToken, digest) ? 'host' : 'viewer';
        if (s[role+'Tunnel']) { ws.close(1008, 'Ticket already used'); return; }
        s[role+'Token'] = null; s[role+'Tunnel'] = a.cid;
        ws.serializeAttachment({...a, session:s.id, role, deadline:null});
        if (s.hostTunnel && s.viewerTunnel) {
          s.ready = true; s.expires = Date.now()+2*60*60*1000; // Attended sessions are bounded to two hours.
          json(this.byCid(s.hostTunnel), {type:'ready'}); json(this.byCid(s.viewerTunnel), {type:'ready'});
        }
        this.save(s); await this.schedule(); return;
      }
      if (!a.device) {
        if (m.type !== 'register' || !/^[a-f0-9]{64}$/.test(m.secret ?? '') || !/^[A-F0-9]{64}$/.test(m.fingerprint ?? '')) { ws.close(1008, 'Invalid registration'); return; }
        const secretHash = await hash(m.secret);
        let id = m.id;
        if (id) {
          if (typeof id !== 'string' || !/^[0-9]{8}$/.test(id)) { ws.close(1008, 'Invalid ID'); return; }
          const saved = [...this.sql.exec('SELECT * FROM devices WHERE id=?', id)][0];
          if (!saved || !equal(saved.secretHash, secretHash) || saved.fingerprint !== m.fingerprint) { ws.close(1008, 'Device identity mismatch'); return; }
        } else {
          if ([...this.sql.exec('SELECT COUNT(*) AS n FROM devices')][0].n >= 256) { ws.close(1008, 'Personal device limit reached'); return; }
          do { id = deviceId(); } while ([...this.sql.exec('SELECT id FROM devices WHERE id=?', id)].length);
          this.sql.exec('INSERT INTO devices (id,secretHash,fingerprint) VALUES (?,?,?)', id, secretHash, m.fingerprint);
        }
        if (this.online(id)) { ws.close(1008, 'Device already online'); return; }
        ws.serializeAttachment({...a, device:id, deadline:null, lastRequest:0});
        json(ws, {type:'registered', id}); await this.schedule(); return;
      }
      if (m.type === 'connect') {
        if (Date.now() - (a.lastRequest ?? 0) < 5000) { json(ws,{type:'error',message:'Please wait before requesting again'}); return; }
        a.lastRequest = Date.now(); ws.serializeAttachment(a);
        const host = this.online(m.target);
        const busy = [...this.sessions.values()].some(s => [s.host,s.viewer].some(id => id === a.device || id === m.target));
        if (!host || host === ws || busy) { json(ws,{type:'error',message:'Device unavailable or busy'}); return; }
        const s = {id:random(), host:m.target, viewer:a.device, hostCid:host.deserializeAttachment().cid, viewerCid:a.cid, expires:Date.now()+60000};
        this.save(s);
        json(host,{type:'incoming',session:s.id,from:a.device}); json(ws,{type:'waiting',session:s.id});
        await this.schedule(); return;
      }
      const s = this.sessions.get(m.session);
      if (!s) return;
      if (s.expires <= Date.now()) { this.finish(s, 'Approval timed out'); await this.schedule(); return; }
      if (m.type === 'decision' && s.hostCid === a.cid && !s.accepted) {
        if (m.accept !== true) { this.finish(s,'Host declined'); await this.schedule(); return; }
        const hostTicket = random(), viewerTicket = random();
        const [hostHash,viewerHash] = await Promise.all([hash(hostTicket),hash(viewerTicket)]);
        // Hashing yielded: cancellation/disconnect may already have removed it.
        if (!this.sessions.has(s.id)) return;
        s.accepted=true; s.hostToken=hostHash; s.viewerToken=viewerHash; s.expires=Date.now()+25000;
        this.save(s);
        const saved = [...this.sql.exec('SELECT fingerprint FROM devices WHERE id=?',s.host)][0];
        json(this.byCid(s.hostCid),{type:'accepted',session:s.id,role:'host',token:hostTicket});
        json(this.byCid(s.viewerCid),{type:'accepted',session:s.id,role:'viewer',token:viewerTicket,fingerprint:saved.fingerprint});
        await this.schedule();
      } else if (m.type === 'cancel' && [s.hostCid,s.viewerCid].includes(a.cid)) {
        this.finish(s); await this.schedule();
      }
    } catch { try { ws.close(1008,'Invalid message'); } catch {} }
  }
  async webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    this.rates.delete(a.cid);
    for (const s of this.sessions.values()) if ([s.hostCid,s.viewerCid,s.hostTunnel,s.viewerTunnel].includes(a.cid)) this.finish(s, 'Device disconnected');
    try { ws.close(); } catch {}
    await this.schedule();
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }
  async alarm() {
    const now = Date.now();
    for (const ws of this.sockets()) if ((ws.deserializeAttachment()?.deadline ?? Infinity) <= now) ws.close(1008,'Authentication timeout');
    for (const s of this.sessions.values()) if (s.expires <= now) this.finish(s, s.ready ? 'Session time limit reached' : s.accepted ? 'Secure connection timed out' : 'Approval timed out');
    await this.schedule();
  }
}
