import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';

// A short video with two distinguishable tones. Generated in memory only.
export async function exerciseReuse(page, dir) {
  const path = dir + '/tones.mp4';
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30',
    '-f','lavfi','-i','sine=frequency=440', '-f','lavfi','-i','sine=frequency=880',
    '-t','2','-map','0:v','-map','1:a','-map','2:a','-c:v','libx264','-c:a','aac',path]);
  await page.evaluate(()=>{
    const input=document.createElement('input');
    input.type='file';
    input.id='reuse-test-source';
    input.hidden=true;
    document.body.append(input);
  });
  await page.locator('#reuse-test-source').setInputFiles(path);
  const result=await page.evaluate(async()=>{
    const MB=await import('/assets/vendor/mediabunny.mjs');
    const {createBrowserConverter}=await import('./browser-export.mjs');
    const {createExportQueue}=await import('./export-queue.mjs');
    const {createUploadStager}=await import('./room-upload-staging.mjs');
    const convert=createBrowserConverter({MB});
    const queue=createExportQueue({convert});
    const input=document.querySelector('#reuse-test-source');
    const [file]=input.files;
    input.remove();
    const clip={id:'tone',start:0,end:1.5};
    const source={file};
    const batch={id:'saved',sourceId:'test',clips:[clip],audio:{trackIndex:1},output:{format:'mp4'}};
    const root=await navigator.storage.getDirectory();
    const directoryHandle=await root.getDirectoryHandle('saved',{create:true});
    queue.enqueue(batch,{file,directoryHandle});
    await queue.whenIdle();
    if(queue.getBatch('saved').status!=='completed')throw Error(queue.getBatch('saved').error);
    const stager=createUploadStager({convert,findSavedClip:opts=>queue.findReusableFile(opts)});
    const saved=await stager.stage({source,batch,clip});
    const other={...batch,audio:{trackIndex:0}};
    const encoded=await stager.stage({source,batch:other,clip});
    const reused=await stager.stage({source,batch:other,clip});
    const ctx=new AudioContext();
    async function tone(file){
      const buf=await ctx.decodeAudioData(await file.arrayBuffer());
      // Exclude AAC priming and tail padding from the frequency measurement.
      const start=Math.floor(buf.sampleRate/4);
      const samples=buf.getChannelData(0).subarray(start,start+buf.sampleRate);
      let cycles=0;
      for(let i=1;i<samples.length;i++) if(samples[i-1]<0 && samples[i]>=0) cycles++;
      return Math.round(cycles*buf.sampleRate/samples.length);
    }
    const hz=[await tone(saved.file),await tone(encoded.file)];
    await ctx.close();
    encoded.release();
    reused.release();
    await stager.dispose();
    const intact=(await (await directoryHandle.getFileHandle(saved.file.name)).getFile()).size===saved.file.size;
    await queue.dispose();
    await root.removeEntry('saved',{recursive:true});
    return {hz, intact, sources:[saved.reused,encoded.reused,reused.reused],same:encoded.fingerprint===reused.fingerprint};
  });
  assert.deepEqual(result.sources,['disk',false,'opfs']);
  assert.ok(result.intact && result.same);
  assert.ok(Math.abs(result.hz[0]-880)<25 && Math.abs(result.hz[1]-440)<25,JSON.stringify(result));
  console.log('PASS saved file reuse, changed audio track, OPFS reuse',result);
}
