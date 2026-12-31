// Run with an isolated local room server. A transparent loopback proxy counts
// every request the real helper makes, even registrations that are withdrawn.
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {appendFile, readdir, readFile, writeFile, utimes, rename} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {helperLab, sample, until} from './desktop-helper-harness.mjs';

const [site, executable, room] = process.argv.slice(2);
assert.match(room, /^http:\/\/127\.0\.0\.1:\d+$/);
const lab = await helperLab(executable, site, ['B.mp4']);
const source = await readFile(sample('B.mp4'));
const seen = [], secrets = new Set(), admissions = new Map();
let holdNextPut;
const observer = createServer(async (req, res) => {
  if (holdNextPut && req.method === 'PUT') {
    const hold = holdNextPut;
    holdNextPut = null;
    await hold(req.url);
  }
  assert(req.url.startsWith('/api/rooms/'));
  const upstream = request(room + req.url, {
    method: req.method, headers: {...req.headers, host: new URL(room).host},
  }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    if (req.url.endsWith('/ingest') && reply.statusCode === 201) {
      const parts = [];
      reply.on('data', b => parts.push(b));
      reply.on('end', () => {
        const {room: id, token, pass, claimToken} = JSON.parse(Buffer.concat(parts));
        admissions.set(id,token);
        for (const value of [pass, token, claimToken]) if (value) secrets.add(value);
      });
    }
    reply.pipe(res);
  });
  seen.push({method: req.method, path: req.url});
  upstream.on('error', err => res.destroy(err));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});
observer.listen(0, '127.0.0.1');
await once(observer, 'listening');
const origin = 'http://127.0.0.1:' + observer.address().port;
const rooms = [];
async function testRoom(name) {
  const url = room + '/api/rooms';
  const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name})});
  assert.equal(r.status, 201);
  const {room: id, token, pass, member} = await r.json();
  secrets.add(pass);
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/' + id + '/socket');
  const state = {id, pass, token, ws, clips: [], max: 0};
  rooms.push(state);
  ws.addEventListener('message', e => {
    const v = JSON.parse(e.data);
    if (!v.members) return;
    state.online = v.members.some(m => m.id === member && m.online);
    state.clips = v.clips ?? [];
    state.max = Math.max(state.max, state.clips.length);
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({token, p2p:false}));
  await until(() => state.online);
  return state;
}
async function leave(r) {
  if (r.closed) return;
  await fetch(room + '/api/rooms/' + r.id + '/leave', {method:'POST', headers:{Authorization:'Bearer ' + r.token}});
  r.closed = true;
  r.ws.close();
}
const control = crypto.randomUUID();
secrets.add(control);
const status = () => lab.request('auto-upload');
const bind = async r => {
  const {generation} = await status();
  const current = await lab.request('auto-upload', {data:{action:'start', control, replaceControl:control, generation, origin, roomId:r.id, pass:r.pass, name:'本机测试'}});
  assert(current.active && current.roomId === r.id && current.generation !== generation);
};
const disable = async () => {
  const {generation} = await status();
  const current = await lab.request('auto-upload', {data:{action:'stop',control,generation}});
  assert(!current.active && current.generation !== generation);
};
const stopRecording = async name => {
  await wait(30);
  await writeFile(join(lab.watch, name), source, {flag:'wx'});
};
const snapshot = () => lab.request('recordings');
const job = async (name, phase) => until(async () => {
  const task = (await snapshot()).jobs.find(j => j.name === name);
  if (task?.status === 'failed') throw Error(task.error);
  if (task?.status === phase) return task;
  if (phase === 'analyzing' && task?.status === 'ready') throw Error('missed analysis interval');
}, 300000);
const deliveries = async () => (await lab.request('staging/deliveries')).jobs;
const clipWrites = () => seen.filter(r => r.path.includes('/clips'));
async function negative(reason, ...names) {
  for (const name of names) assert.equal((await job(name, 'ready')).count,1);
  await wait(600);
  assert.deepEqual(clipWrites(), []);
  assert.equal((await deliveries()).length, 0);
  assert(rooms.every(r => r.max === 0));
  const all = await readdir(lab.dir,{recursive:true});
  assert.deepEqual(all.filter(f => f.endsWith('.mp4') && !f.startsWith('Recordings')), []);
  console.log(new Date().toISOString(), reason, 'ready with candidates, registrations=0 PUTs=0 deliveries=0 room clips=0');
}
// Exercise actual 404s from deleting one in-flight clip, and a metadata
// change to a historical recording outside the ten visible history rows.
async function edgeCases() {
  for (let i = 0; i < 12; i++) {
    const name = join(lab.watch, 'old-' + i + '.mp4');
    await writeFile(name, source, {flag:'wx'});
    const time = new Date(Date.now() - (20-i)*60_000);
    await utimes(name, time, time);
  }
  const r = await testRoom('边界复验');
  await lab.start();
  const {jobs} = await snapshot();
  assert.equal(jobs.length, 10);
  assert(!jobs.some(j => ['old-0.mp4','old-1.mp4'].includes(j.name)));
  await bind(r);
  const original = (await status()).generation;
  await wait(60);
  await rename(join(lab.watch,'old-1.mp4'), join(lab.watch,'renamed.mp4'));
  for (const name of ['old-0.mp4','renamed.mp4']) {
    await utimes(join(lab.watch,name), new Date(), new Date());
    await job(name, 'ready');
  }
  await wait(1200);
  const history = {post:clipWrites().filter(r=>r.method==='POST').length,
    put:clipWrites().filter(r=>r.method==='PUT').length, entries:r.clips.length};
  console.log('retimed unseen history with and without rename',history);
  await until(async()=>(await deliveries()).every(j=>j.state==='complete'));
  const deleted = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    holdNextPut = async path => {
      deleted.resolve(path.split('/clips/')[1].split('/')[0]);
      await release.promise;
    };
    await stopRecording('first-new.mp4');
    await job('first-new.mp4','ready');
    const id = await Promise.race([deleted.promise, wait(60000, null, {ref:false})]);
    assert(id, 'new recording did not start an upload');
    await until(()=>r.clips.some(c=>c.id===id));
    r.ws.send(JSON.stringify({type:'delete_clip',clipId:id}));
    await until(()=>!r.clips.some(c=>c.id===id));
    release.resolve();
    const removed = await until(async()=>(await deliveries()).find(d=>d.clipId===id && ['failed','cancelled'].includes(d.state)));
    const binding = await status();
    console.log('host removed a live clip',removed.state,'binding active',binding.active,'same generation',binding.generation===original);
    await stopRecording('next-new.mp4');
    const next = await job('next-new.mp4','ready');
    const delivered = await until(async()=>(await deliveries()).find(j=>j.recordingId===next.id && j.state==='complete') ||
      (!(await status()).active && {state:'binding lost'}));
    console.log('next match', delivered.state, 'room size', r.clips.length);
    assert.deepEqual(history, {post:0, put:0, entries:0});
    assert(binding.active && binding.generation===original);
    assert.equal(delivered.state,'complete');
    await until(()=>r.clips.length===1 && r.clips[0].id===delivered.clipId && r.clips[0].ready.every(Boolean));
    assert.equal(clipWrites().filter(q=>q.method==='PUT').length, 2);
    await disable();
  } finally {
    release.resolve();
  }
}

async function copiedCases() {
  const r = await testRoom('复制录像');
  await lab.start();
  const old = new Date(Date.now() - 84 * 86400000);
  const before = join(lab.watch, 'before-copy.mp4');
  await writeFile(before, source, {flag:'wx'});
  await utimes(before, old, old);
  await bind(r);
  await negative('old timestamp, copied before activation', 'before-copy.mp4');
  const {watchRevision} = await snapshot();
  await lab.request('recordings', {data:{action:'pause', watchRevision}});
  const paused = join(lab.watch, 'paused-copy.mp4');
  await writeFile(paused, source, {flag:'wx'});
  await utimes(paused, old, old);
  await lab.request('recordings', {data:{action:'resume', watchRevision}});
  await negative('copied while paused', 'paused-copy.mp4');
  for (const name of ['slow-copy.mp4', 'copy.mp4']) {
    const file = join(lab.watch, name);
    if (name === 'slow-copy.mp4') {
      const split = Math.floor(source.length / 3);
      await writeFile(file, source.subarray(0, split), {flag:'wx'});
      await until(async () => (await snapshot()).jobs.some(j => j.name === name));
      await appendFile(file, source.subarray(split));
    } else await writeFile(file, source, {flag:'wx'});
    await utimes(file, old, old);
    const task = await until(async () => (await snapshot()).jobs.find(j =>
      j.name === name && j.size === source.length && j.status === 'ready'), 90000);
    console.log(name, task.status, task.count, 'candidates, active', (await status()).active);
    await until(async () => (await deliveries()).find(j => j.recordingId === task.id && j.state === 'complete'), 15000);
    assert.equal((await snapshot()).jobs.filter(j => j.name === name).length, 1);
    await utimes(file, new Date(), new Date());
  }
  await wait(6000);
  assert.equal(r.clips.length, 2);
  assert.equal(clipWrites().filter(q => q.method === 'POST').length, 2);
  await disable();
}

async function normalCases() {
  console.log('lab', lab.dir);
  const a = await testRoom('一号房'), b = await testRoom('二号房');
  await lab.start();
  const {watchRevision, jobs:[history]} = await snapshot();
  assert.equal(history.status, 'unanalyzed');
  await stopRecording('before.mp4');
  await job('before.mp4','analyzing');
  await bind(a);
  await negative('enabled after analysis started','before.mp4');
  await lab.request('recordings',{data:{action:'analyze', id:history.id, watchRevision}});
  await negative('manually analyzed history',history.name);
  await disable();
  await stopRecording('settling.mp4');
  await wait(160);
  assert(!(await snapshot()).jobs.some(j => j.name === 'settling.mp4' && j.status === 'analyzing'));
  await bind(a);
  await negative('enabled during stable-file detection','settling.mp4');
  for (const [reason, name, action] of [
    ['stopped during analysis','disabled.mp4',disable],
    ['new destination A to B','switched.mp4',() => bind(b)],
    ['same room new binding','rebound.mp4',async () => {await disable(); await bind(a);}],
  ]) {
    if (!(await status()).active || (await status()).roomId !== a.id) await bind(a);
    await stopRecording(name);
    await job(name,'analyzing');
    await action();
    await negative(reason,name);
  }
  await stopRecording('shutdown.mp4');
  await job('shutdown.mp4','analyzing');
  await lab.start();
  assert.equal((await status()).active,false);
  const rebooted = await snapshot();
  const interrupted = rebooted.jobs.find(j => j.name === 'shutdown.mp4');
  assert.equal(interrupted.status,'failed');
  assert.equal((await deliveries()).length,0);
  await bind(b);
  await lab.request('recordings',{data:{action:'retry',id:interrupted.id,watchRevision:rebooted.watchRevision}});
  await negative('helper restart, explicit retry in new binding','shutdown.mp4');
  await leave(b);
  // The final deliberate departure closes admissions even with a live ingest.
  const revoke = await fetch(room + '/api/rooms/' + b.id + '/leave', {
    method:'POST',headers:{Authorization:'Bearer ' + admissions.get(b.id)},
  });
  assert.equal(revoke.status,404);
  await until(async () => !(await status()).active, 26000);
  const after = seen.length;
  await stopRecording('gone.mp4');
  await negative('room destroyed','gone.mp4');
  assert(!seen.slice(after).some(r => r.path.includes('/' + b.id + '/') && !r.path.endsWith('/leave')));

  await bind(a);
  await stopRecording('eligible.mp4');
  await job('eligible.mp4','ready');
  await until(() => a.clips.length === 1 && a.clips[0].ready.every(Boolean), 90000);
  const d = await until(async () => (await deliveries()).find(job => job.state === 'complete'));
  assert.equal(d.roomId, a.id);
  assert.equal(d.clipId, a.clips[0].id);
  assert.equal(d.state,'complete');
  assert.equal(clipWrites().filter(r => r.method === 'PUT').length,1);
  assert.equal(clipWrites().filter(r => r.method === 'POST' && r.path.endsWith('/clips')).length,1);
  assert.equal(b.max,0);
  const res = await fetch(room+'/api/rooms/'+a.id+'/clips/'+d.clipId+'/chunks/0',{headers:{Authorization:'Bearer '+a.token}});
  assert.equal(res.status,200);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, d.size);
  assert.equal(bytes.readUInt32BE(4),0x66747970);
  console.log('eligible new stop', d.size, 'bytes', d.requestedRange, d.actualRange, 'one post and one chunk; other room empty');
  await disable();
  await lab.stop();
  for (const entry of await readdir(lab.dir,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile() || entry.name.endsWith('.mp4')) continue;
    const bytes = await readFile(join(entry.parentPath,entry.name));
    for (const secret of secrets) assert(!bytes.includes(secret),'room credential persisted in '+entry.name);
  }
  console.log('PASS auto-upload authorization, credentials checked',secrets.size);
}
try {
  if (process.argv.includes('--copied')) await copiedCases();
  else if (process.argv.includes('--edges')) await edgeCases();
  else await normalCases();
  console.log('PASS');
} finally {
  await lab.stop();
  await Promise.all(rooms.map(leave));
  observer.close();
  observer.closeAllConnections();
}
