import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Relay } from '../src/worker.js';

class Socket {
  readyState=1; messages=[];
  constructor(a) { this.serializeAttachment(a); }
  deserializeAttachment() { return structuredClone(this.a); }
  serializeAttachment(a) { this.a=structuredClone(a); }
  send(m) { this.messages.push(typeof m === 'string' ? JSON.parse(m) : Buffer.from(m)); }
  close(code) { this.readyState=3; this.code=code; }
  next() { return this.messages.shift(); }
}
function fixture(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const sockets=[];
  const ctx={getWebSockets:()=>sockets.filter(s=>s.readyState===1), storage:{sql:{exec:(query,...args)=>{
    const statement=db.prepare(query);
    if (/^SELECT/i.test(query)) return statement.all(...args);
    statement.run(...args); return [];
  }}, setAlarm:async n=>{ctx.alarm=n;},deleteAlarm:async()=>{ctx.alarm=null;}}};
  let relay=new Relay(ctx), serial=0;
  const message=(ws,m)=>relay.webSocketMessage(ws,JSON.stringify(m));
  function socket(path='/control') {
    const ws=new Socket({cid:String(++serial),path,ip:'local',window:Date.now(),count:0,deadline:Date.now()+10000});
    sockets.push(ws); return ws;
  }
  async function device(secret='a'.repeat(64),id='') {
    const ws=socket(); await message(ws,{type:'register',secret,id,fingerprint:'F'.repeat(64)});
    const reply=ws.next(); if(reply) ws.id=reply.id; return ws;
  }
  return {ctx,db,socket,device,message,get relay(){return relay;},evict:()=>{relay=new Relay(ctx);}};
}

test('SQLite device identity persists after object eviction; bad credentials fail',async t=>{
 const f=fixture(t), a=await f.device(); assert.match(a.id,/^\d{8}$/);
 const saved=[...f.db.prepare('SELECT * FROM devices').all()][0];
 assert.notEqual(saved.secretHash,'a'.repeat(64));
 a.close(); await f.relay.webSocketClose(a); f.evict();
 const again=await f.device('a'.repeat(64),a.id); assert.equal(again.id,a.id);
 const bad=await f.device('b'.repeat(64),a.id); assert.equal(bad.code,1008);
});

test('approval, hibernation restoration, opaque duplex tunnel and one-use tickets',async t=>{
 const f=fixture(t), host=await f.device(), viewer=await f.device('b'.repeat(64));
 await f.message(viewer,{type:'connect',target:host.id}); const incoming=host.next(),waiting=viewer.next();
 assert.equal(incoming.type,'incoming'); assert.equal(waiting.type,'waiting'); assert.equal(waiting.token,undefined);
 f.evict();
 await f.message(host,{type:'decision',session:incoming.session,accept:true});
 const h=host.next(),v=viewer.next(); assert.equal(h.type,'accepted'); assert.equal(v.fingerprint,'F'.repeat(64));
 assert.ok(![...f.db.prepare('SELECT data FROM sessions').all()][0].data.includes(h.token));
 const hs=f.socket('/tunnel'),vs=f.socket('/tunnel');
 await f.message(hs,{type:'join',token:h.token}); f.evict(); await f.message(vs,{type:'join',token:v.token});
 assert.equal(hs.next().type,'ready'); assert.equal(vs.next().type,'ready');
 f.evict(); await f.relay.webSocketMessage(hs,new Uint8Array([0,1,255]).buffer); assert.deepEqual(vs.next(),Buffer.from([0,1,255]));
 await f.relay.webSocketMessage(vs,new Uint8Array([7,8]).buffer); assert.deepEqual(hs.next(),Buffer.from([7,8]));
 const replay=f.socket('/tunnel'); await f.message(replay,{type:'join',token:v.token}); assert.equal(replay.code,1008);
 await f.message(viewer,{type:'cancel',session:incoming.session}); assert.equal(hs.readyState,3); assert.equal(vs.readyState,3);
 assert.equal(f.db.prepare('SELECT count(*) n FROM sessions').get().n,0);
});

test('unapproved third party cannot decide, cancel or join another session',async t=>{
 const f=fixture(t),h=await f.device(),v=await f.device('b'.repeat(64)),x=await f.device('c'.repeat(64));
 await f.message(v,{type:'connect',target:h.id}); const s=h.next();v.next();
 await f.message(x,{type:'decision',session:s.session,accept:true}); await f.message(x,{type:'cancel',session:s.session});
 assert.equal(h.messages.length,0);assert.equal(v.messages.length,0);assert.equal(f.relay.sessions.size,1);
 const tunnel=f.socket('/tunnel');await f.message(tunnel,{type:'join',token:'0'.repeat(64)});assert.equal(tunnel.code,1008);
 await f.message(h,{type:'decision',session:s.session,accept:false});assert.equal(v.next().message,'Host declined');
});

test('timeout, offline ID, busy device and request throttle',async t=>{
 const f=fixture(t),h=await f.device(),v=await f.device('b'.repeat(64)),x=await f.device('c'.repeat(64));
 await f.message(v,{type:'connect',target:h.id}); const s=h.next();v.next();
 await f.message(x,{type:'connect',target:h.id});assert.equal(x.next().message,'Device unavailable or busy');
 await f.message(v,{type:'connect',target:h.id});assert.match(v.next().message,/wait/);
 const saved=f.relay.sessions.get(s.session);saved.expires=Date.now()-1;f.relay.save(saved);f.evict();await f.relay.alarm();
 assert.equal(v.next().message,'Approval timed out');assert.equal(f.relay.sessions.size,0);
 const y=await f.device('d'.repeat(64));await f.message(y,{type:'connect',target:'00000000'});assert.equal(y.next().type,'error');
});

test('closed control socket revokes authorization; pending tickets expire',async t=>{
 const f=fixture(t),h=await f.device(),v=await f.device('b'.repeat(64));
 await f.message(v,{type:'connect',target:h.id});const s=h.next();v.next();
 await f.message(h,{type:'decision',session:s.session,accept:true});const ticket=h.next();v.next();
 h.close();await f.relay.webSocketClose(h);assert.equal(v.next().message,'Device disconnected');
 const tunnel=f.socket('/tunnel');await f.message(tunnel,{type:'join',token:ticket.token});assert.equal(tunnel.code,1008);
});
