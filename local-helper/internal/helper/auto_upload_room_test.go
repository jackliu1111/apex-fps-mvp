package helper

import (
	"context"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Run with APEX_AUTO_HELPER pointing to the compiled helper and
// APEX_AUTO_TEST_ROOM to an isolated loopback room server. All ordinary Chrome
// processes are closed before the new recordings arrive. A Node socket watches
// the actual room, then a fresh Chrome process claims and plays the delivery.
func TestAutoUploadRealRoom(t *testing.T) {
	room, helper := os.Getenv("APEX_AUTO_TEST_ROOM"), os.Getenv("APEX_AUTO_HELPER")
	if room == "" || helper == "" {
		t.Skip("set APEX_AUTO_TEST_ROOM and APEX_AUTO_HELPER for real browser acceptance")
	}
	u, err := url.Parse(room)
	if err != nil || !validUploadOrigin(room, nil) || u.Hostname() != "127.0.0.1" || !filepath.IsAbs(helper) {
		t.Fatal("use an isolated loopback room server and absolute helper path")
	}
	for _, matrix := range []string{"0", "1"} {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
		cmd := exec.CommandContext(ctx, "node", "--input-type=module")
		cmd.Dir = "../../.."
		cmd.Stdin = strings.NewReader(autoRoomProbe)
		tmp := t.TempDir()
		cmd.Env = append(os.Environ(), "APEX_AUTO_MATRIX="+matrix, "TMPDIR="+tmp, "TEMP="+tmp, "TMP="+tmp)
		log, err := cmd.CombinedOutput()
		cancel()
		t.Logf("%s", log)
		if err != nil {
			t.Fatal(err)
		}
	}
}

const autoRoomProbe = `
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,mkdir,readFile,writeFile,readdir,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {sample,until} from "./site/tests/desktop-helper-harness.mjs";

const origin=process.env.APEX_AUTO_TEST_ROOM;
assert.equal(new URL(origin).hostname,"127.0.0.1");
const dir=await mkdtemp(join(tmpdir(),"auto-"));
const watch=join(dir,"Recordings"),config=join(dir,"helper.json");
await mkdir(watch);
const add=async (name,file)=>writeFile(join(watch,name),await readFile(sample(file+".mp4")));
const options={executablePath:process.env.CHROME_EXECUTABLE||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",headless:true};
const rooms=[];
let helper,api,chrome,controlKey;
async function stop() {
  if(!helper||helper.exitCode!==null||helper.signalCode)return;
  const exit=once(helper,"exit");
  helper.kill("SIGTERM");
  await exit;
}
async function start(){
  await stop();
  helper=spawn(process.env.APEX_AUTO_HELPER,["--no-tray","--workspace-url",origin,"--room-url",origin,"--config",config,"--watch-dir",watch,"--addr","127.0.0.1:"+(process.env.APEX_AUTO_TEST_PORT||"0"),"--strict-addr","--print-json"],{stdio:["ignore","pipe","inherit"]});
  const lines=createInterface({input:helper.stdout});
  const [line]=await Promise.race([once(lines,"line"),once(helper,"exit").then(()=>{throw Error("helper unavailable")})]);
  lines.close();
  const {addr,token}=JSON.parse(line);
  api={base:"http://"+addr+"/local-api/",token};
}
async function request(path,body){
  const r=await fetch(api.base+path,{method:body?"POST":"GET",headers:{Origin:origin,"X-Helper-Token":api.token,"Content-Type":"application/json"},body:JSON.stringify(body)});
  if(!r.ok)throw Error(path+" status "+r.status);
  return r.json();
}
async function createRoom(name) {
  const r=await fetch(origin+"/api/rooms",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name})});
  assert.equal(r.status,201);
  const admin=await r.json();
  admin.seen=new Set();
  const ws=admin.ws=new WebSocket(origin.replace("http","ws")+"/api/rooms/"+admin.room+"/socket");
  ws.onopen=()=>ws.send(JSON.stringify({token:admin.token,p2p:false}));
  ws.onmessage=({data})=>{
    const packet=JSON.parse(data);
    if(packet.members) {
      admin.snapshot=packet;
      for(const clip of packet.clips)admin.seen.add(clip.id);
    }
  };
  rooms.push(admin);
  await until(()=>admin.snapshot?.members.some(m=>m.online&&m.id===admin.member));
  return admin;
}
const binding=()=>request("auto-upload");
async function control(room){
  const generation=(await binding()).generation;
  const replaceControl=controlKey;
  if(room)controlKey=crypto.randomUUID();
  return request("auto-upload",room?{action:"start",generation,roomId:room.room,origin,name:"阿夏",pass:room.pass,control:controlKey,replaceControl}:{action:"stop",generation,control:controlKey});
}
const jobs=async()=> (await request("staging/deliveries")).jobs;
async function waitJob(name,status="ready"){
  return until(async()=>{
    const job=(await request("recordings")).jobs.find(j=>j.name===name);
    if(job?.status==="failed")throw Error("analysis failed "+name);
    return job?.status===status && job;
  },150000,120);
}
const clips=async()=> (await readdir(config+".staging")).filter(x=>x.endsWith(".mp4"));
async function noSend(label){
  await delay(500);
  assert.equal((await jobs()).length,0,label+" submitted");
  for(const room of rooms)assert.equal(room.seen.size,0,label+" entered room");
  assert.equal((await clips()).length,0,label+" produced MP4");
  console.log(label,"recording available, 0 MP4, 0 deliveries, 0 room entries");
}
async function browserMember(admin,name,storageState,returning,guest){
  chrome=await chromium.launch(options);
  const page=await chrome.newPage({storageState});
  await page.goto(origin+"/api/config");
  const member=await page.evaluate(async({pass,room,name,returning,guest})=>{
    const headers={"Content-Type":"application/json","X-Room-Recover":"1"};
    const base="/api/rooms/"+room;
    const known=returning&&(await (await fetch(base+"/recover",{headers})).json()).members.find(m=>m.member===returning);
    let admission=guest;
    if(!admission){
      const r=await fetch(base+(returning?"/recover":"/join"),{method:"POST",headers,body:JSON.stringify(returning?{member:returning,epoch:known.epoch,attempt:crypto.randomUUID()}:{name,pass})});
      if(!r.ok)throw Error("join "+r.status);
      admission=await r.json();
    }
    const me=globalThis.me=admission;
    const ws=globalThis.ws=new WebSocket(location.origin.replace("http","ws")+"/api/rooms/"+room+"/socket");
    await new Promise((resolve,reject)=>{
      ws.onopen=()=>ws.send(JSON.stringify({token:me.token,p2p:false}));
      ws.onerror=()=>reject(Error("socket"));
      ws.onmessage=e=>{const data=JSON.parse(e.data);if(data.members?.some(m=>m.online&&m.id===me.member))resolve()};
    });
    return me.member;
  },{room:admin.room,pass:admin.pass,name,returning,guest});
  return {page,member};
}
try{
  await add("history.mp4","A");
  await start();
  const room=await createRoom("房主");
  const {page,member}=await browserMember(room,"阿夏");
  const storageState=await page.context().storageState();
  const before=await binding();
  assert.equal(before.active,false);
  console.log("helper", api.base,"Chrome",chrome.version(),"watch",watch);
  await add("before.mp4","B");
  const grant=await page.evaluate(async()=> (await (await fetch("/api/rooms/"+me.room+"/viewer-grant",{method:"POST",headers:{Authorization:"Bearer "+me.token}})).json()).grant);
  const viewer=await request("room-viewer",{action:"announce",origin,roomId:room.room,member,memberToken:grant,instance:crypto.randomUUID(),name:"阿夏"});
  controlKey=viewer.control;
  const beforeClose=await request("auto-upload",{action:"start",generation:before.generation,origin,roomId:room.room,name:"阿夏",viewerId:viewer.viewerId,control:controlKey});
  assert.equal(beforeClose.member,member);
  assert.equal(beforeClose.active,true);
  await chrome.close();
  chrome=null;
  const closed=Date.now();
  console.log("sender Chrome exited before recording stop; no ordinary browser open");
  const history=await waitJob("history.mp4","unanalyzed");
  const {watchRevision}=await request("recordings");
  await request("recordings",{action:"analyze",id:history.id,watchRevision});
  await waitJob("history.mp4");
  await waitJob("before.mp4");
  await noSend("pre-bind final write and history");
  await add("empty.mp4","C");
  await waitJob("empty.mp4","empty");
  await noSend("no candidates");
  if(process.env.APEX_AUTO_MATRIX==="1") {
    const other=await createRoom("房主乙");
    for(const [label,act] of [
      ["disable",async()=>control()],
      ["switch",async()=>control(other)],
      ["same-room",async()=>{await control();await control(room)}],
    ]) {
      await control(room);
      const name=label+".mp4";
      await add(name,"B");
      await waitJob(name,"analyzing");
      await act();
      await waitJob(name);
      await noSend(label);
    }
    await stop();
    await add("downtime.mp4","B");
    await start();
    assert.equal((await binding()).active,false);
    await control(room);
    const downtime=await until(async()=>{const job=(await request("recordings")).jobs.find(j=>j.name==="downtime.mp4");return job&&["ready","unanalyzed"].includes(job.status)&&job},120000);
    console.log("downtime recording",downtime.status);
    await noSend("restart");
  }
  await add("positive.mp4","B");
  const ready=await waitJob("positive.mp4");
  console.log("analysis published",ready.status,ready.count,ready.duration);
  const info=await request("recordings/"+ready.id+"/analysis?watchRevision="+watchRevision);
  const delivery=await until(async()=>{
    const state=await binding();
    const d=(await jobs()).find(x=>x.recordingId===ready.id);
    if(state.error||d?.error||!state.active)throw Error("transfer "+JSON.stringify({state,jobState:d?.state,error:d?.error}));
    return d?.state==="complete"&&d;
  },120000);
  assert.equal(delivery.automatic,true);
  assert.equal(delivery.sent,delivery.size);
  assert.equal(delivery.roomId,room.room);
  assert.equal((await jobs()).length,1);
  assert.equal((await clips()).length,1);
  const data=await readFile(join(config+".staging",(await clips())[0]));
  const savedHash=createHash("sha256").update(data).digest("hex");
  const clip=await until(()=>room.snapshot.clips.find(c=>c.id===delivery.clipId&&c.ready.every(Boolean)));
  assert.equal(room.seen.size,1);
  for (const other of rooms.slice(1))assert.equal(other.seen.size,0);
  if(process.env.APEX_AUTO_MATRIX!=="1")assert.equal(clip.uploader,member);
  assert.equal(clip.uploaderName,"阿夏");
  assert.equal(info.strategy,"room-cut-v3");
  assert.deepEqual(info.roomCandidates,[delivery.requestedRange]);
  assert.equal(info.outputAudioTrackIndex,delivery.trackIndex);
  console.log("after close ms",Date.now()-closed,"bytes",delivery.sent,"range",delivery.requestedRange,delivery.actualRange,"room entries",room.seen.size,info.strategy);
  const claims=(await request("staging/claims?roomId="+room.room)).claimTokens;
  assert.equal(claims.length,0);
  const credentials=[room.pass,grant,controlKey,api.token];
  async function checkCredentials(running){
    for(const file of await readdir(dir,{recursive:true,withFileTypes:true})){
      if(!file.isFile()||file.name.endsWith(".mp4"))continue;
      const path=join(file.parentPath,file.name);
      // Windows holds the empty process lock and the one-byte watch permit exclusively.
      if(running && process.platform==="win32" && (await stat(path)).size<=1)continue;
      const body=await readFile(path);
      for(const secret of credentials)assert(!body.includes(secret),"credential persisted in "+file.name);
    }
  }
  await checkCredentials(true);
  console.log("no pass or claim credentials persisted");
  await delay(Math.max(0,33000-(Date.now()-closed)));
  const invited=process.env.APEX_AUTO_MATRIX==="1";
  const guest=invited?await request("bound-room",{origin,roomId:room.room,control:controlKey,generation:(await binding()).generation}):undefined;
  const receiver=await browserMember(room,"重连",invited?undefined:storageState,invited?undefined:member,guest);
  assert.equal(receiver.member,invited?guest.member:member);
  const result=await receiver.page.evaluate(async({id})=>{
    const headers={Authorization:"Bearer "+me.token,"Content-Type":"application/json"};
    const base="/api/rooms/"+me.room;
    const r=await fetch(base+"/clips/"+id+"/chunks/0",{headers});
    if(!r.ok)throw Error("chunk "+r.status);
    const data=await r.arrayBuffer();
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),v=>v.toString(16).padStart(2,"0")).join("");
    const audio=new AudioContext();
    const decoded=await audio.decodeAudioData(data.slice(0));
    const video=document.createElement("video");
    video.muted=true;
    document.body.append(video);
    video.src=URL.createObjectURL(new Blob([data],{type:"video/mp4"}));
    await video.play();
    await new Promise(resolve=>video.requestVideoFrameCallback(resolve));
    await new Promise(resolve=>setTimeout(resolve,500));
    const result={hash,audio:decoded.duration,video:video.duration,width:video.videoWidth,height:video.videoHeight,played:video.currentTime};
    video.pause(); URL.revokeObjectURL(video.src); await audio.close();
    return result;
  },{id:clip.id});
  assert.equal(result.hash,savedHash);
  assert(result.played>.25&&result.width>0&&Math.abs(result.video-result.audio)<.25);
  await until(()=>room.snapshot.clips.some(c=>c.id===clip.id&&c.uploader===receiver.member&&c.uploaderName==="阿夏"));
  assert.equal(room.snapshot.host,room.member);
  assert.equal(room.snapshot.members.length,2);
  console.log("rejoin after",Date.now()-closed,"ms, host unchanged, viewers 2, author restored",JSON.stringify(result));
  await receiver.page.evaluate(id=>ws.send(JSON.stringify({type:"delete_clip",clipId:id})),clip.id);
  await until(()=>room.snapshot.clips.length===0);
  console.log("authorized deletion OK");
  await control();
  await receiver.page.evaluate(()=>fetch("/api/rooms/"+me.room+"/leave",{method:"POST",headers:{Authorization:"Bearer "+me.token}}).then(()=>true));
  await stop();
  await checkCredentials(false);
  console.log("all non-media files including released locks clean after shutdown");
  await start();
  assert.equal((await binding()).active,false);
  assert.equal((await waitJob("positive.mp4")).id,ready.id);
  assert.equal((await request("staging/claims?roomId="+room.room)).claimTokens.length,0);
  console.log("restart kept analysis, no auto binding, no claim credentials");
} finally {
  await chrome?.close();
  await stop();
  for(const room of rooms){
    await fetch(origin+"/api/rooms/"+room.room+"/leave",{method:"POST",headers:{Authorization:"Bearer "+room.token}}).catch(()=>{});
    room.ws.close();
  }
}
`
