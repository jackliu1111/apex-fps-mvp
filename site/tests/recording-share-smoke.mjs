// Chrome sends through a real helper. Slow only this test sender's connection
// to the loopback room, so progress and a mid-upload browser exit are observable.
import {chromium} from 'playwright-core';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {readdir, readFile, copyFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {openRoomMenu, helperLab, until} from './desktop-helper-harness.mjs';

const [site, executable, room] = process.argv.slice(2);
assert.match(room, /^http:\/\/127\.0\.0\.1:\d+$/);
const lab = await helperLab(executable, site);
const media = '实战演示.mp4';
await copyFile(new URL('../demo-apex-clip.mp4',import.meta.url),join(lab.watch,media));
const slow = createServer(async (req,res) => {
  const upstream = request(room + req.url, {method:req.method,headers:{...req.headers,host:new URL(room).host}}, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error',e=>res.destroy(e));
  res.on('close',()=>upstream.destroy());
  if (req.method !== 'PUT') return void req.pipe(upstream);
  try {
    for await (const bytes of req) {
      await delay(100);
      if (upstream.destroyed) return;
      upstream.write(bytes);
    }
    upstream.end();
  } catch {upstream.destroy();}
});
slow.listen(0,'127.0.0.1');
await once(slow,'listening');
const origin='http://127.0.0.1:'+slow.address().port;
const base=room+'/api/rooms';
const host=await fetch(base,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'观察员'})}).then(r=>r.json());
const socket=new WebSocket(base.replace('http','ws')+'/'+host.room+'/socket');
const headers={Authorization:'Bearer '+host.token};
let state, browser;
socket.onmessage=e=>{const v=JSON.parse(e.data); if(v.members) state=v;};
const launch=()=>chromium.launch({channel:'chrome',timeout:120000});
try{
  await once(socket,'open');
  socket.send(JSON.stringify({token:host.token,p2p:false}));
  await until(()=>state?.members[0].online);
  const {addr}=await lab.start();
  const {jobs:[job]}=await lab.request('recordings');
  const url=site+'/?helper='+addr+'&recording='+job.id;
  const invitation=origin+'/?room='+host.room+'\n房间口令：'+host.pass;
  const errors=[];
  const open=async bind=>{
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(75000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname);});
    await page.goto(url+(bind?'&bind=1':''),{waitUntil:'domcontentloaded'});
    return page;
  };
  browser=await launch();
  console.log('Chrome',browser.version(),'lab',lab.dir);
  let page=await open(true);
  const dialog=()=>page.locator('#desktop-target-dialog');
  await dialog().waitFor();
  await page.screenshot({path:join(lab.dir,'bind.png')});
  await dialog().locator('textarea').fill(invitation);
  await dialog().locator('input').fill('小林');
  await dialog().locator('[type=submit]').click();
  const banner=()=>page.locator('#desktop-auto');
  await openRoomMenu(page);
  await page.locator('#desktop-auto[aria-pressed=true]').waitFor();
  assert.equal(await page.innerText('#desktop-room'), '房间号：' + host.room);
  assert(!(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).includes(host.pass));
  assert(await page.evaluate(() => [localStorage, sessionStorage].every(store =>
    !JSON.parse(store.getItem('apex-local-cut.local-helper.v1'))?.token)));
  assert(!page.url().includes('bind='));
  await page.locator('.rw-play:enabled').waitFor({timeout:240000});
  assert.equal((await lab.request('staging/deliveries')).jobs.length,0);
  await page.screenshot({path:join(lab.dir,'bound.png')});
  const firstBinding = await lab.request('auto-upload');
  await banner().click();
  await openRoomMenu(page);
  await page.locator('#desktop-auto[aria-pressed=false]').waitFor();
  assert.equal((await lab.request('auto-upload')).active,false);
  console.log('binding via invitation, inactive history and header stop PASS');
  const choose=async()=>{
    await openRoomMenu(page);
    await page.locator('[data-action=upload]').click();
    await dialog().waitFor();
    await dialog().locator('textarea').fill(invitation);
    assert.equal(await dialog().locator('input').inputValue(),'小林');
    await dialog().locator('[type=submit]').click();
  };
  const cuts=[];
  page.on('request',r=>{if(new URL(r.url()).pathname==='/local-api/staging/writes') cuts.push(r.postDataJSON().scope);});
  await choose();
  const phase=page.locator('.rw-head .rw-phase');
  const active=await until(async()=>{
    const [j]=(await lab.request('staging/deliveries')).jobs;
    if (j?.state==='failed') throw Error(j.error);
    if (j?.state==='complete') throw Error('missed visible progress');
    if (!j && await page.locator('#desktop-notice').isVisible()) {
      const notice=await page.locator('#desktop-notice').innerText();
      if(!notice.includes('已停止')) throw Error(notice);
    }
    const label=await phase.innerText();
    if (j?.state==='uploading' && j.sent>0 && /\b[1-9]\d?% · [\d.]+ MB\/s/.test(label)) return j;
  },90000,100);
  console.log('visible progress',await phase.innerText(),active.sent,'/',active.size,active.requestedRange,active.actualRange);
  await page.screenshot({path:join(lab.dir,'progress.png')});
  const greenPixels=await page.locator('[data-wave-canvas]').evaluate(canvas=>{
    const a=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
    let n=0;
    for(let i=0;i<a.length;i+=4)if(a[i+1]-a[i]>45&&a[i+1]-a[i+2]>25)n++;
    return n;
  });
  assert(greenPixels>30);
  const keepOpen=process.argv.includes('--switch');
  if (!keepOpen) {
    await browser.close();
    browser=null;
  }
  const [after]=(await lab.request('staging/deliveries')).jobs;
  console.log(keepOpen?'browser open':'browser fully exited',after.sent,after.state,'green pixels',greenPixels);
  assert.notEqual(after.state,'complete');
  const done=await until(async()=>(await lab.request('staging/deliveries')).jobs.find(j=>j.state==='complete'));
  await until(()=>state.clips.length===1&&state.clips[0].ready.every(Boolean));
  assert.equal(state.members.length,1);
  const served=[];
  for (const index of state.clips[0].ready.keys()){
    const res=await fetch(base+'/'+host.room+'/clips/'+done.clipId+'/chunks/'+index,{headers});
    assert.equal(res.status,200);
    served.push(Buffer.from(await res.arrayBuffer()));
  }
  assert.equal(Buffer.concat(served).length,done.size);
  assert.deepEqual(await readdir(lab.output),[]);
  assert.deepEqual(cuts,['staging']);
  if (keepOpen) {
    const roomLink = () => page.locator('#desktop-room').getAttribute('href');
    assert.equal(new URL(await roomLink()).searchParams.get('room'), host.room);
    const control = crypto.randomUUID();
    async function bindRoom(r) {
      const {generation} = await lab.request('auto-upload');
      return lab.request('auto-upload', {data: {action:'start', control, replaceControl:control, generation, origin, roomId:r.room, pass:r.pass, name:'新昵称'}});
    }
    const again = await bindRoom(host);
    assert(again.active && again.generation !== firstBinding.generation);
    for (const bindingGeneration of [undefined,firstBinding.generation]) {
      await lab.request('staging/deliveries',{status:410,data:{origin, roomId:host.room, name:'小林',
        control, bindingGeneration, artifactId:done.artifactId, operationId:crypto.randomUUID()}});
    }
    assert.equal((await lab.request('staging/deliveries')).jobs.length,1);
    console.log('stale and unspecified binding generations rejected');
    await lab.request('auto-upload',{data:{action:'stop',control,generation:again.generation}});
    const second=await fetch(base,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'另一位房主'})}).then(r=>r.json());
    try {
      const next = await bindRoom(second);
      await openRoomMenu(page);
      await page.locator('#desktop-room').filter({hasText:second.room}).waitFor();
      assert.equal(new URL(await roomLink()).searchParams.get('room'), second.room);
      assert.equal((await lab.request('staging/deliveries')).jobs.length,1);
      await lab.request('auto-upload',{data:{action:'stop',control,generation:next.generation}});
      console.log('completed manual delivery superseded by active new room without sending again');
    } finally {
      await fetch(base+'/'+second.room+'/leave',{method:'POST',headers:{Authorization:'Bearer '+second.token}});
    }
    await browser.close();
  }
  browser=await launch();
  page=await open(false);
  await page.locator('.rw-play:enabled').waitFor();
  page.on('request',r=>{if(new URL(r.url()).pathname==='/local-api/staging/writes') cuts.push(r.postDataJSON().scope);});
  await page.locator('[data-action=save]').click();
  await page.locator('.rw-badge').filter({hasText:'已保存'}).waitFor();
  const [name]=await readdir(lab.output);
  assert.deepEqual(cuts,['staging']);
  assert.deepEqual(await readFile(join(lab.output,name)),Buffer.concat(served));
  console.log('received all bytes, no extra viewer, saved after upload with no recut',done.size);
  assert.deepEqual(errors,[]);
  console.log('PASS');
}finally{
  await browser?.close();
  await lab.stop();
  await fetch(base+'/'+host.room+'/leave',{method:'POST',headers});
  socket.close();
  slow.close();
  slow.closeAllConnections();
}
