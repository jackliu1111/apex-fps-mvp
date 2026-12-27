import assert from 'node:assert/strict';
import fs from 'node:fs';

export async function exerciseTransfers(site, browser, origin, fixture) {
  // Real 3-chunk requests. MP4 readers ignore the trailing padding.
  const size = 9 * 1024 * 1024;
  const uploader = await browser.newPage();
  const committed=Promise.withResolvers();
  uploader.on('websocket', socket=>socket.on('framereceived',({payload})=>{
    const clip=JSON.parse(payload).clips?.[0];
    if(clip?.ready.length===3 && clip.ready.every(Boolean)) committed.resolve(clip.size);
  }));
  await uploader.goto(origin);
  await uploader.uncheck('#directEnabled');
  await uploader.fill('#name','Rate');
  await uploader.click('#submit');
  await uploader.waitForSelector('#room:not([hidden])');
  await uploader.click('#network');
  await uploader.getByText('设置限速', {exact: true}).click();
  await uploader.selectOption('#uploadRatePreset','custom');
  await uploader.fill('#uploadRateCustom','0.5');
  await uploader.locator('#uploadRateCustom').blur();
  await uploader.getByText('设置限速', {exact: true}).click();
  assert.match(await uploader.locator('#uploadStatus').innerText(), /0\.5 MB\/s/);
  await uploader.click('#networkDialog [data-close]');
  const buffer = Buffer.alloc(size);
  fs.readFileSync(fixture).copy(buffer);
  function measure(page) {
    const times=[];
    page.on('request',req=>{
      if(req.method()==='PUT') times.push(Date.now());
    });
    return () => {
      const gaps = times.slice(1).map((time,i)=>time-times[i]);
      assert.equal(times.length,3);
      assert.ok(gaps.every(ms=>ms>=7600 && ms<13000), JSON.stringify(gaps));
      return gaps;
    };
  }
  const roomGaps=measure(uploader);
  const done = uploader.waitForResponse(r=>r.request().method()==='PUT' && r.url().includes('/chunks/2') && r.ok());
  await uploader.locator('#clipPicker').setInputFiles({name:'rate.mp4',mimeType:'video/mp4',buffer});
  await done;
  assert.equal(await Promise.race([committed.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error("no complete bitmap")),5000).unref())]),size);
  console.log('Room 9 MiB upload gaps (ms)', roomGaps());
  await uploader.close();

  const siteGaps=measure(site);
  await site.evaluate(async ({origin,size})=>{
    const {createRoomUploadQueue}=await import('./room-upload-queue.mjs');
    const {computeFileFingerprint}=await import('./room-upload-staging.mjs');
    const file=new Blob([await (await fetch('demo-apex-clip.mp4')).blob()]);
    const media=new Blob([file,new Uint8Array(size-file.size)]);
    const fingerprint=await computeFileFingerprint(media);
    window.transferTest=createRoomUploadQueue({stager:{stage:async()=>({
      file:media, fingerprint, metadata:{name:'rate.mp4',size,width:960,height:540,duration:14.13}
    })}});
    const queue=window.transferTest;
    queue.setRateMBps(0.5);
    await queue.bindRoom({mode:'create',origin,nickname:'source'});
    queue.enqueue({batch:{},clips:[{id:'test',start:0,end:14}]});
  },{origin,size});
  await site.waitForFunction(()=>window.transferTest.snapshot().tasks[0].status==='completed');
  console.log('Workspace 9 MiB upload gaps (ms)',siteGaps());
  await site.evaluate(()=>window.transferTest.dispose());
}

export async function exerciseFaults(site, origin) {
  let failures=0;
  await site.route('**/chunks/*',route=>{
    if(route.request().method()==='PUT' && failures<5) {
      failures++;
      return route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':new URL(site.url()).origin}});
    }
    return route.continue();
  });
  const result = await site.evaluate(async origin=>{
    const {createRoomUploadQueue}=await import('./room-upload-queue.mjs');
    const {createWorkspaceRoom}=await import('./room-upload-client.mjs');
    const {computeFileFingerprint}=await import('./room-upload-staging.mjs');
    const sockets=[];
    async function room(count) {
      const a=await createWorkspaceRoom(origin,{name:'host'});
      for(let i=0;i<count;i++){
        const res=await fetch(origin+'/api/rooms/'+a.room+'/join',{method:'POST',body:JSON.stringify({pass:a.pass,name:'guest'+i})});
        if(!res.ok) throw Error('join '+res.status);
        const {token}=await res.json();
        const socket=new WebSocket(origin.replace('http','ws')+'/api/rooms/'+a.room+'/socket');
        sockets.push(socket);
        await new Promise(resolve=>{
          socket.onopen=()=>socket.send(JSON.stringify({token,p2p:false}));
          socket.onmessage=e=>{const msg=JSON.parse(e.data);if(msg.members){a.state=msg;resolve();}};
        });
      }
      return a;
    }
    async function until(check) {
      const deadline=performance.now()+16000;
      while(!check()){
        if(performance.now()>deadline) throw Error('Timed out waiting for '+check.toString());
        await new Promise(r=>setTimeout(r,25));
      }
    }
    const a=await room(6), b=await room(1);
    const queue=createRoomUploadQueue({stager:{async stage({clip}){
      const file=await (await fetch(clip.id)).blob();
      return {file,fingerprint:await computeFileFingerprint(file),metadata:{name:clip.id,size:file.size,width:960,height:540,duration:clip.end}};
    }}});
    const bind=r=>queue.bindRoom({mode:'join',origin,nickname:'sender',pass:r.pass,room:r.room});
    try {
      queue.setRateMBps(0);
      await bind(a);
      queue.setPaused(true);
      const clips=[{id:'demo-apex-clip.mp4',start:0,end:14.13},{id:'demo-walkthrough.mp4',start:0,end:5}];
      const [first]=queue.enqueue({batch:{},clips});
      await bind(b);
      queue.setPaused(false);
      const status=()=>queue.snapshot().tasks.map(t=>t.status).join(',');
      await until(()=>status()==='failed,completed');
      const id=a.state.clips[0].id;
      queue.retry(first);
      queue.retry(first);
      await until(()=>status()==='completed,completed' && a.state.clips.every(c=>c.ready.every(Boolean)));
      const rows=a.state.clips;
      return {members:a.state.members.length,same:rows[0].id===id,names:rows.map(c=>c.name),other:b.state.clips.length};
    } finally {
      await queue.dispose();
      sockets.forEach(socket=>socket.close());
    }
  },origin);
  assert.equal(failures,5);
  assert.deepEqual(result,{members:6,same:true,names:['demo-apex-clip.mp4','demo-walkthrough.mp4'],other:0});
  console.log('PASS full room, cross-origin switch, exhausted 503, next task and replay',result);
}
