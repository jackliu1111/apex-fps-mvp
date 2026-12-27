import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

export async function exerciseReuse(page, dir) {
  const sources = ['B', 'C'].map(name =>
    fileURLToPath(new URL(`../../tests/fixtures/recordings-v1/${name}.mp4`, import.meta.url)));
  const path = dir + '/recordings-bc.mp4';
  execFileSync('ffmpeg', ['-nostdin','-loglevel','error','-i',sources[0],'-i',sources[1],
    '-t','3','-map','0:v:0','-map','0:a:0','-map','1:a:0','-c','copy',path]);
  await page.evaluate(()=>{
    const input=document.createElement('input');
    input.type='file';
    input.multiple=true;
    input.id='reuse-test-source';
    input.hidden=true;
    document.body.append(input);
  });
  await page.locator('#reuse-test-source').setInputFiles([path,...sources]);
  const result=await page.evaluate(async()=>{
    const MB=await import('/assets/vendor/mediabunny.mjs');
    const {createBrowserConverter}=await import('./browser-export.mjs');
    const {createExportQueue}=await import('./export-queue.mjs');
    const {createUploadStager}=await import('./room-upload-staging.mjs');
    const convert=createBrowserConverter({MB});
    const queue=createExportQueue({convert});
    const input=document.querySelector('#reuse-test-source');
    const [file,first,second]=input.files;
    input.remove();
    const clip={id:'gameplay',start:0,end:1.5};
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
    async function crossings(file){
      const buf=await ctx.decodeAudioData(await file.arrayBuffer());
      // Compare the same interior second, away from AAC priming and padding.
      const start=Math.floor(buf.sampleRate/4);
      const samples=buf.getChannelData(0).subarray(start,start+buf.sampleRate);
      let cycles=0;
      for(let i=1;i<samples.length;i++) if(samples[i-1]<0 && samples[i]>=0) cycles++;
      return Math.round(cycles*buf.sampleRate/samples.length);
    }
    const reference=[await crossings(second),await crossings(first)];
    const actual=[await crossings(saved.file),await crossings(encoded.file)];
    await ctx.close();
    encoded.release();
    reused.release();
    await stager.dispose();
    const intact=(await (await directoryHandle.getFileHandle(saved.file.name)).getFile()).size===saved.file.size;
    await queue.dispose();
    await root.removeEntry('saved',{recursive:true});
    return {reference, actual, intact, sources:[saved.reused,encoded.reused,reused.reused],same:encoded.fingerprint===reused.fingerprint};
  });
  assert.deepEqual(result.sources,['disk',false,'opfs']);
  assert.ok(result.intact && result.same);
  const margin=Math.abs(result.reference[0]-result.reference[1])/2;
  assert.ok(result.actual.every((v,i)=>v>0 && Math.abs(v-result.reference[i])<margin),JSON.stringify(result));
  console.log('PASS saved file reuse, changed audio track, OPFS reuse',result);
}
