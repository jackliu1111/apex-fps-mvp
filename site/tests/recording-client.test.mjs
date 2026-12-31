import test from 'node:test';
import {readFile} from 'node:fs/promises';
import * as MB from '../assets/vendor/mediabunny.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createLocalHelperClient} from '../local-helper-client.mjs';
import {createDesktopEntry, desktopLink} from '../desktop-entry.mjs';
import {prepareRecordingClip} from '../recording-output.mjs';

const job = {id:'0123456789abcdef0123456789abcdef',name:'训练 B.mp4',size:128};
const bytes = Buffer.from('0123456789abcdef'.repeat(8));

async function serverClient(t, respond) {
  const storage = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const body = data.length ? Buffer.concat(data) : undefined;
    requests.push({url:req.url, token:req.headers['x-helper-token'], method:req.method, body});
    if (req.url === '/local-api/health') {
      res.end(JSON.stringify({ok:true,authenticated:true,capabilities:['recording-watch','staging','auto-upload']}));
    } else respond(req, res, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const client = createLocalHelperClient({storage:{
    getItem:key => storage.get(key), setItem:(key,value) => storage.set(key,value), removeItem:key => storage.delete(key),
  }});
  const addr = '127.0.0.1:' + server.address().port;
  assert.equal((await client.connect({addr,token:'secret-pairing'})).status, 'connected');
  return {client, storage, requests, addr, recordings:client.recordings};
}

test('desktop opens only local helper origins, opaque recording identities, and valid room ids', () => {
  assert.deepEqual(desktopLink({search:'?helper=127.0.0.1:18795&recording=' + job.id + '&room=MZ8-7WAF_8devgRE'}),
    {origin:'http://127.0.0.1:18795',recordingId:job.id,roomId:'MZ8-7WAF_8devgRE'});
  assert.deepEqual(desktopLink({search:'?helper=https://example.org:18795&recording=/private/movie.mp4&room=../bad'}),
    {origin:null, recordingId:null, roomId:null});
});

test('desktop entry shows mount errors with retry and fallback, and toggles watch pause', async t => {
  const previousDocument = globalThis.document;
  const makeEl = (id) => {
    const handlers = new Map();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      attrs: {},
      children: [],
      addEventListener(type, fn) {
        if (!handlers.has(type)) handlers.set(type, []);
        handlers.get(type).push(fn);
      },
      async click() {
        for (const fn of handlers.get('click') || []) await fn({target: el});
      },
      getAttribute(name) { return el.attrs[name] ?? null; },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      replaceChildren(...nodes) { el.children = nodes; },
      showModal() { el.open = true; },
      close() { el.open = false; },
      getBoundingClientRect: () => ({left: 0, right: 100, top: 0, bottom: 100}),
    };
    return el;
  };
  const ids = [
    'desktop-folder-name', 'desktop-folder-status', 'desktop-folder-menu', 'desktop-room-toggle', 'desktop-room-menu',
    'desktop-local', 'desktop-folder', 'desktop-folder-toggle', 'desktop-folder-change',
    'desktop-manage', 'desktop-actions', 'desktop-notice', 'desktop-workspace', 'desktop-error', 'desktop-error-text',
    'desktop-error-retry', 'desktop-error-fallback', 'local-helper-dialog', 'local-helper-toggle',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, makeEl(id)]));
  elements['desktop-folder'].setAttribute('aria-controls', 'desktop-folder-menu');
  elements['desktop-room-toggle'].setAttribute('aria-controls', 'desktop-room-menu');
  elements['desktop-local'].hidden = true;
  elements['desktop-error'].hidden = true;
  elements['desktop-folder-toggle'].hidden = true;
  elements['desktop-folder-change'].hidden = true;
  const body = {dataset: {}};
  globalThis.document = {
    body,
    getElementById: id => elements[id] || null,
  };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const subscribers = new Set();
  const actions = [];
  let state = {status: 'disconnected', origin: 'http://127.0.0.1:18794', token: '', capabilities: []};
  const emit = next => { state = next; for (const fn of subscribers) fn(state); };
  const client = {
    getState: () => state,
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
    isConnected: () => state.status === 'connected',
    hasPreviousConnection: () => false,
    autoConnect: async () => state,
    connect: async () => state,
    disconnect: () => { actions.push('disconnect'); emit({...state, status: 'disconnected', token: '', capabilities: []}); },
    pickDirectory: async scope => { actions.push('pick:' + scope); return {name: 'Picked'}; },
    recordings: {
      pause: async rev => { actions.push('pause:' + rev); },
      resume: async rev => { actions.push('resume:' + rev); },
    },
  };

  let mountAttempts = 0;
  let capturedSnapshot;
  let openedCount = 0;
  let closedCount = 0;
  createDesktopEntry({
    client,
    MB: {},
    locationObj: {search: '?room=MZ8-7WAF_8devgRE'},
    onOpen: () => { openedCount += 1; },
    onClose: () => { closedCount += 1; },
    loadSharing: async () => null,
    loadWorkspace: async () => ({
      mountRecordingWorkspace(opts) {
        mountAttempts += 1;
        if (mountAttempts === 1) throw new Error('挂载失败测试');
        capturedSnapshot = opts.onSnapshot;
        return {dispose() {}, currentReview: () => null, setDeliveries() {}};
      },
    }),
  });

  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  emit({status: 'connected', origin: 'http://127.0.0.1:18794', token: 't1', capabilities: ['recording-watch']});
  await flush();
  assert.equal(elements['desktop-local'].hidden, false);
  assert.equal(body.dataset.desktop, 'active');
  assert.equal(elements['desktop-error'].hidden, false);
  assert.match(elements['desktop-error-text'].textContent, /挂载失败测试/);

  await elements['desktop-error-retry'].click();
  await flush();
  assert.equal(mountAttempts, 2);
  assert.equal(elements['desktop-error'].hidden, true);
  assert.equal(openedCount, 1);

  capturedSnapshot({enabled: true, folder: 'Captures', watchRevision: 7, paused: false});
  assert.equal(elements['desktop-folder-toggle'].hidden, false);
  assert.equal(elements['desktop-folder-toggle'].textContent, '暂停监听');
  await elements['desktop-folder-toggle'].click();
  capturedSnapshot({enabled: true, folder: 'Captures', watchRevision: 7, paused: true});
  assert.equal(elements['desktop-folder-toggle'].textContent, '继续监听');
  await elements['desktop-folder-toggle'].click();
  assert.deepEqual(actions.slice(0, 2), ['pause:7', 'resume:7']);

  await elements['desktop-error-fallback'].click();
  await flush();
  assert.equal(actions.at(-1), 'disconnect');
  assert.equal(elements['desktop-local'].hidden, true);
  assert.equal(body.dataset.desktop, undefined);
  assert.equal(closedCount, 1);
});

test('range reads check versions, returned offsets and pairing changes', async t => {
  const {client,recordings,requests,addr} = await serverClient(t,(req,res) => {
    res.writeHead(206, {'Content-Range':'bytes 16-23/128','Content-Length':'8'});
    res.end(bytes.subarray(16,24));
  });
  const file = recordings.file(job,4);
  assert.deepEqual(Buffer.from(await file.slice(16,24).arrayBuffer()), bytes.subarray(16,24));
  assert.equal(requests.at(-1).url,'/local-api/recordings/' + job.id + '/source?watchRevision=4');
  await assert.rejects(file.slice(17,25).arrayBuffer(), /无法核对/);
  await client.connect({addr,token:'new-token'});
  await assert.rejects(file.slice(16,24).arrayBuffer(), {name:'AbortError'});
  assert.throws(() => recordings.file(job,0));
  assert.throws(() => recordings.file({...job,id:'../another'},4));
  assert.equal(requests.length,4);
});

test('split UTF-8 snapshots and back-to-back changes use authenticated SSE without query tokens', {timeout:6000}, async t => {
  const {recordings,requests} = await serverClient(t,(req,res) => {
    const frame = data => 'event: snapshot\ndata: ' + JSON.stringify(data) + '\n\n';
    const payload = Buffer.from(frame({folder:'录像'}) + frame({folder:'片段'}));
    const position = payload.indexOf('录') + 1;
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.write(payload.subarray(0,position));
    setImmediate(() => res.write(payload.subarray(position)));
  });
  const snapshots = [];
  await new Promise((resolve,reject) => {
    const stop = recordings.subscribe(s => {
      snapshots.push(s.folder);
      if (snapshots.length === 2) {stop();resolve();}
    },reject);
  });
  assert.deepEqual(snapshots,['录像','片段']);
  assert.equal(requests.at(-1).url,'/local-api/recordings/events');
  assert.equal(requests.at(-1).token,'secret-pairing');
});

test('binding, claim and delivery credentials are not saved or exposed in request URLs',async t=>{
  const {recordings,storage,requests} = await serverClient(t,(req,res) => {
    if (req.url.includes('/claims')) return res.end(JSON.stringify({claimTokens:['private-claim']}));
    res.end(JSON.stringify({active:false,generation:55}));
  });
  const {autoUpload,staging} = recordings;
  const {generation} = await autoUpload.status();
  await autoUpload.start({generation,origin:'http://127.0.0.1:8799',roomId:'room1',name:'成员',pass:'private-pass'});
  await staging.deliver({memberToken:'private-seat'});
  assert.deepEqual((await staging.claims('room1')).claimTokens,['private-claim']);
  await autoUpload.stop(generation);
  assert.deepEqual(JSON.parse(requests.at(-1).body),{action:'stop',generation:55});
  assert(![...storage.values(),...requests.map(r=>r.url)].some(v=>v.includes('private-')));
});

test('saving from staging retries names only on file collisions and never reads raw media',async t=>{
  const sample = await readFile(new URL('../../tests/fixtures/recordings-v1/B.mp4',import.meta.url));
  const {recordings, requests} = await serverClient(t,(req,res,body) => {
    if (req.url.endsWith('/lookup')) return res.end(JSON.stringify({artifact:{id:'known',name:'clip.mp4',saved:false,
      size:sample.length,requestedRange:{start:20,end:28},actualRange:{start:0,end:60}}}));
    if (req.url.endsWith('/files/known')) {
      const [start,end] = req.headers.range.slice(6).split('-').map(Number);
      res.writeHead(206, {'Content-Length':end-start+1, 'Content-Range': `bytes ${start}-${end}/${sample.length}`});
      return res.end(sample.subarray(start,end+1));
    }
    const {name} = JSON.parse(body);
    if(name==='clip.mp4') {res.writeHead(409);res.end('{"code":"file_exists"}');return;}
    res.end(JSON.stringify({id:'saved',name,saved:true}));
  });
  const saved = await prepareRecordingClip({MB,recordings,job,watchRevision:1,analysis:{duration:60,outputAudioTrackIndex:0},
    clip:{start:20,end:28},scope:'saved'});
  assert.equal(saved.name,'clip__v02.mp4');
  assert(saved.reused && saved.saved);
  assert.equal(saved.measuredDuration,60);
  assert(requests.some(r=>r.url.endsWith('/files/known')));
  assert.deepEqual(requests.slice(1).filter(r=>!r.url.endsWith('/files/known')).map(r=>r.url),['/local-api/staging/lookup','/local-api/staging/files/known/save','/local-api/staging/files/known/save']);
});

test('control of an upload requires a separate proof in the request body',async t=>{
  const {recordings,storage,requests} = await serverClient(t,(req,res) => res.end('{}'));
  const proof = {control:'private-control'};
  await recordings.autoUpload.start({generation:4, ...proof});
  await recordings.autoUpload.stop(5,undefined,proof);
  await recordings.staging.control('job','cancel',proof.control);
  await recordings.staging.claims('room','/review','member',proof.control);
  for (const req of requests.slice(-4)) assert.equal(JSON.parse(req.body).control,proof.control);
  assert(![...storage.values(),...requests.map(r=>r.url)].some(v=>v.includes('private-control')));
});
