package helper

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"testing"
	"time"
)

// Opt-in integration against a disposable loopback review-room. Two separate
// Chrome processes exercise the authenticated helper and the actual room. The
// room author exits Chrome before the receiver gets the rest of B.mp4.
func TestStagingRealRoom(t *testing.T) {
	room := os.Getenv("APEX_STAGING_TEST_ROOM")
	if room == "" {
		t.Skip("set APEX_STAGING_TEST_ROOM to an isolated loopback room server")
	}
	u, err := url.Parse(room)
	if err != nil || !validUploadOrigin(room, nil) || u.Hostname() != "127.0.0.1" {
		t.Fatal("integration requires a loopback room server")
	}
	f := newStageTest(t)
	f.cfg.Addr = "127.0.0.1:0"
	f.cfg.Pages, _ = NewLaunchPages(f.origin, room)
	f.cfg.Token, err = GenerateToken()
	if err != nil {
		t.Fatal(err)
	}
	f.start()
	f.s.staging.taskInfo = func(string, uint64) offlineJob {
		now := time.Now().UnixMilli()
		return offlineJob{Name: "B.mp4", ModTimeMs: now - 1000, Duration: 60, CompletedAt: now - 500}
	}
	listener, addr, err := f.s.Listen()
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: f.h}
	go server.Serve(listener)
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", roomProbe)
	cmd.Env = append(os.Environ(), "TEST_HELPER=http://"+addr, "TEST_TOKEN="+f.cfg.Token)
	cmd.Dir = "../../.."
	log, err := cmd.CombinedOutput()
	t.Logf("%s", log)
	if err != nil {
		t.Fatal(err)
	}
}

const roomProbe = `
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const origin=process.env.APEX_STAGING_TEST_ROOM;
const api={helper:process.env.TEST_HELPER+'/local-api/staging',token:process.env.TEST_TOKEN};
const options={executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true};
const b=await readFile('tests/fixtures/recordings-v1/B.mp4');
const hash=createHash('sha256').update(b).digest('hex');
const host=await chromium.launch(options);
let sender;
try{
  console.log('Chrome',host.version(),'B.mp4',b.length,hash);
  const open=async (browser,storageState)=>{
    const page=await browser.newPage({storageState});
    await page.goto(origin+'/api/config');
    return page;
  };
  const connect=async (page,args)=>page.evaluate(async ({room,name,pass,member})=>{
    const headers={'Content-Type':'application/json','X-Room-Recover':'1'};
    const base='/api/rooms/'+room+'/recover';
    const known=member&&(await (await fetch(base,{headers})).json()).members.find(m=>m.member===member);
    const res=member?await fetch(base,{method:'POST',headers,body:JSON.stringify({member,epoch:known.epoch,attempt:crypto.randomUUID()})}):await fetch('/api/rooms'+(room?'/'+room+'/join':''),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,pass})});
    if(res.status!==201)throw Error('room admission '+res.status);
    const a=await res.json();
    globalThis.admission=a;
    const ws=globalThis.roomSocket=new WebSocket(location.origin.replace('http','ws')+'/api/rooms/'+a.room+'/socket');
    await new Promise((resolve,reject)=>{
      ws.onopen=()=>ws.send(JSON.stringify({token:a.token,p2p:false}));
      ws.onerror=()=>reject(Error('socket error'));
      ws.onmessage=evt=>{
        const v=JSON.parse(evt.data);
        if(v.members) {
          globalThis.snapshot=v;
          if(v.members.some(m=>m.id===a.member && m.online))resolve();
        }
      };
    });
    return {room:a.room,pass:a.pass,member:a.member};
  },args);
  const receiver=await open(host);
  const admin=await connect(receiver,{name:'房主'});
  sender=await chromium.launch(options);
  const author=await open(sender);
  const before=await connect(author,{room:admin.room,pass:admin.pass,name:'小林'});
  const state=await author.context().storageState();
  const started=await author.evaluate(async({api,encoded})=>{
    const request=async(path,method,body,status)=>{
      const binary=body instanceof Uint8Array;
      const res=await fetch(api.helper+path,{method,headers:{'X-Helper-Token':api.token,'Content-Type':binary?'application/octet-stream':'application/json'},body:binary?body:JSON.stringify(body)});
      if(res.status!==status)throw Error(path+' '+res.status+' '+await res.text());
      return res.json();
    };
    const bytes=Uint8Array.from(atob(encoded),v=>v.charCodeAt(0));
    const key={recordingId:'recording_1',watchRevision:3,trackIndex:0,exportMode:'copy',requestedRange:{start:1,end:59}};
    const {id}=await request('/writes','POST',{...key,scope:'staging',name:'B.mp4'},201);
    await request('/writes/'+id+'?offset=0','PUT',bytes,200);
    const artifact=await request('/writes/'+id+'/commit','POST',{size:bytes.length,width:320,height:180,frameRate:30,actualRange:{start:0,end:60}},200);
    const transferSeconds=16;
    const {grant}=await (await fetch('/api/rooms/'+admission.room+'/viewer-grant',{method:'POST',headers:{Authorization:'Bearer '+admission.token}})).json();
    return request('/deliveries','POST',{artifactId:artifact.id,operationId:'manual_test',origin:location.origin,roomId:admission.room,name:'小林',memberToken:grant,bytesPerSec:Math.ceil(bytes.length/transferSeconds)},202);
  },{api,encoded:b.toString('base64')});
  await sender.close();
  const closed=Date.now();
  const getJob=()=>receiver.evaluate(async({api,id})=>{
    const r=await fetch(api.helper+'/deliveries',{headers:{'X-Helper-Token':api.token}});
    const {jobs}=await r.json();
    return jobs.find(j=>j.id===id);
  },{api,id:started.id});
  let job=await getJob();
  console.log('sender Chrome exited',job.state,job.sent,'of',job.size);
  assert(job.sent<job.size);
  const samples=[];
  do{
    if(Date.now()-closed>45000||job.state==='failed'||job.state==='cancelled')throw Error('upload '+job.state+' '+job.error);
    await wait(300);
    job=await getJob();
    samples.push(job.sent);
  }while(job.state!=='complete');
  console.log('post-exit bytes',samples.join(','));
  assert(job.sent===b.length && samples.some(n=>n>0&&n<b.length));
  await receiver.waitForFunction(id=>snapshot.clips.some(c=>c.id===id&&c.ready.every(Boolean)),job.clipId);
  const result=await receiver.evaluate(async id=>{
    const c=snapshot.clips.find(c=>c.id===id);
    const res=await fetch('/api/rooms/'+admission.room+'/clips/'+id+'/chunks/0',{headers:{Authorization:'Bearer '+admission.token}});
    if(!res.ok)throw Error('room chunk '+res.status);
    const data=await res.arrayBuffer();
    const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),n=>n.toString(16).padStart(2,'0')).join('');
    const audio=new AudioContext();
    const buffer=await audio.decodeAudioData(data.slice(0));
    const video=document.createElement('video');
    video.muted=true;
    document.body.append(video);
    video.src=URL.createObjectURL(new Blob([data],{type:'video/mp4'}));
    await video.play();
    await new Promise(resolve=>video.requestVideoFrameCallback(resolve));
    await new Promise(resolve=>setTimeout(resolve,500));
    const result={sha,author:c.uploader,name:c.uploaderName,cut:c.autoCut,videoSeconds:video.duration,audioSeconds:buffer.duration,played:video.currentTime,width:video.videoWidth,height:video.videoHeight};
    video.pause();URL.revokeObjectURL(video.src);await audio.close();
    return result;
  },job.clipId);
  console.log('receiver playback',JSON.stringify(result));
  assert.equal(result.sha,hash);
  assert.equal(result.author,before.member);
  assert.equal(result.name,'小林');
  assert(result.played>0.25 && result.width===320 && result.height===180 && Math.abs(result.videoSeconds-result.audioSeconds)<0.25);
  assert(result.cut.requestedStartMs===1000&&result.cut.startMs===0&&result.cut.endMs===60000);
  await wait(Math.max(0,33000-(Date.now()-closed)));
  sender=await chromium.launch(options);
  const back=await open(sender,state);
  const fresh=await connect(back,before);
  assert.equal(before.member,fresh.member);
  await receiver.waitForFunction(({id,member,admin})=>snapshot.members.length===2&&snapshot.host===admin&&snapshot.clips.some(c=>c.id===id&&c.uploader===member&&c.uploaderName==='小林'),{id:job.clipId,member:fresh.member,admin:admin.member});
  console.log('identity restored after',Date.now()-closed,'ms; nickname restored; seats=2; host unchanged');
  await back.evaluate(clipId=>roomSocket.send(JSON.stringify({type:'delete_clip',clipId})),job.clipId);
  await receiver.waitForFunction(()=>snapshot.clips.length===0);
  console.log('member deletion verified');
  const resent=await back.evaluate(async ({api,artifactId})=>{
    const res=await fetch(api.helper+'/deliveries',{method:'POST',headers:{'X-Helper-Token':api.token,'Content-Type':'application/json'},
      body:JSON.stringify({artifactId,operationId:'manual_resend',origin:location.origin,roomId:admission.room,name:'小林',memberToken:grant})});
    if(res.status!==202)throw Error('resend '+res.status);
    return res.json();
  },{api,artifactId:job.artifactId});
  assert.notEqual(resent.id,job.id,'deleted room clip was reported as an existing delivery');
  await receiver.waitForFunction(id=>snapshot.clips.length===1&&snapshot.clips[0].id!==id&&snapshot.clips[0].ready.every(Boolean),job.clipId);
  console.log('deleted clip resubmitted as one new playable source');
  for(const page of [back,receiver])await page.evaluate(async()=>{
    await fetch('/api/rooms/'+admission.room+'/leave',{method:'POST',headers:{Authorization:'Bearer '+admission.token}});
  });
}finally{
  await sender?.close();
  await host.close();
}
`
