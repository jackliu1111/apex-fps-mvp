import {clipName, savedClipProblem} from './auto-cut-files.mjs';
import {createBrowserConverter} from './browser-export.mjs';
import {createMediaReadSource} from './media-read-source.mjs';

async function withAvailableName(proposed, create) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const name = attempt ? proposed.replace(/\.mp4$/, `__v${String(attempt + 1).padStart(2, '0')}.mp4`) : proposed;
    try {
      return await create(name);
    } catch (error) {
      if (error.code !== 'file_exists') throw error;
    }
  }
  throw Object.assign(new Error('请更换输出目录后重试'), {code: 'file_exists', needsDestination: true});
}

function clipDestination(staging, key, scope, signal) {
  let active, artifact, cleanup;
  function rejected(error) {
    if (error.writeClosed || ['file_exists', 'write_not_found', 'write_closed'].includes(error.code)) active = null;
    if (error instanceof TypeError) throw new Error('未能确认写入结果，请检查桌面助手连接后重试', {cause: error});
    throw error;
  }
  function abort() {
    if (!active) return;
    return cleanup ??= staging.abort(active).catch(error => {
      if (error.code !== 'write_not_found') throw error;
    });
  }
  return {
    get artifact() { return artifact; },
    removeEntry: abort,
    async createClip({name, exportMode, ...media}) {
      return withAvailableName(name, async chosen => {
        const {id} = await staging.begin({...key, name: chosen, scope, exportMode}, signal);
        active = id;
        let size = 0;
        return {
          name: chosen,
          handle: {
            getFile: () => staging.file(artifact, signal),
            createWritable: () => ({
              async write({position, data}) {
                const limit = 4 * 1024 * 1024;
                for (let i = 0; i < data.byteLength; i += limit) {
                  await staging.write(id, position + i, data.subarray(i, i + limit), signal).catch(rejected);
                }
                size = Math.max(size, position + data.byteLength);
              },
              async close() {
                signal.throwIfAborted();
                artifact = await staging.commit(id, {size, ...media}).catch(rejected);
                active = null;
              },
              abort,
            }),
          },
        };
      });
    },
  };
}

// The helper verifies file identity and bytes. A previously interrupted browser
// may have closed the file before it could check the actual media duration.
async function verifyExisting(MB, file, hit, signal) {
  const input = new MB.Input({formats: MB.ALL_FORMATS, source: createMediaReadSource({MB, file, priority: 'export'})});
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, {once: true});
  try {
    signal.throwIfAborted();
    const measuredDuration = await input.computeDuration();
    signal.throwIfAborted();
    const problem = savedClipProblem({saved: true, artifact: hit, ...hit.requestedRange,
      actualStart: hit.actualRange.start, actualEnd: hit.actualRange.end, measuredDuration});
    if (problem) throw new Error(problem);
    return measuredDuration;
  } finally {
    signal.removeEventListener('abort', dispose);
    if (!signal.aborted) dispose();
  }
}

export async function prepareRecordingClip({MB, recordings, job, watchRevision, analysis, clip, index = 0,
  scope, signal = new AbortController().signal, onProgress = () => {}}) {
  signal.throwIfAborted();
  if (scope !== 'saved' && scope !== 'staging') throw new Error('请选择保存或上传');
  const {start, end} = clip;
  if (!(Number.isFinite(start) && start >= 0 && end > start && end <= analysis.duration + 0.001)) {
    throw new Error('选片范围超出原录像');
  }
  const {staging} = recordings;
  const key = {recordingId: job.id, watchRevision, requestedRange: {start, end},
    trackIndex: analysis.outputAudioTrackIndex, exportMode: 'auto'};
  const hit = await staging.lookup(key, signal);
  signal.throwIfAborted();
  if (hit) {
    const measuredDuration = await verifyExisting(MB, staging.file(hit, signal), hit, signal);
    const artifact = scope === 'saved' && !hit.saved
      ? await withAvailableName(hit.name, name => staging.save(hit.id, name, signal)) : hit;
    return {...artifact, reused: true, measuredDuration};
  }
  const file = recordings.file(job, watchRevision, {signal});
  const directoryHandle = clipDestination(staging, key, scope, signal);
  const convert = createBrowserConverter({MB, preferPacketCopy: true,
    outputName: ({clip}) => clipName(file.name, index, clip)});
  const output = await convert({batch: {audio: {trackIndex: key.trackIndex}},
    source: {file, origin: analysis.origin, directoryHandle}, clip: key.requestedRange, index, signal, onProgress});
  const problem = savedClipProblem(output);
  const artifact = directoryHandle.artifact;
  if (problem || !artifact || artifact.scope !== scope) {
    throw Object.assign(new Error(problem || '助手未确认写入'), {saved: Boolean(artifact?.saved), artifact});
  }
  return {...artifact, reused: false, measuredDuration: output.measuredDuration, fallbackReason: output.fallbackReason};
}
