import * as MB from "/assets/vendor/mediabunny.mjs";
import {analyzeRecording} from "/cut/recording-analysis.mjs";
import {createLocalHelperClient} from "/cut/local-helper-client.mjs";
import {probeRecordingFile} from "/cut/recording-probe.mjs";

async function run() {
  const key = location.hash.slice(1);
  history.replaceState(null, "", "/");
  const boot = await fetch("/begin", {method: "POST", headers: {"X-Offline-Key": key}});
  if (!boot.ok) return;
  const {token, job, watchRevision} = await boot.json();
  async function send(path, body) {
    const response = await fetch(path, {method: "POST", headers: {
      "Content-Type": "application/json", "X-Helper-Token": token,
    }, body: JSON.stringify(body)});
    if (!response.ok) throw Error("Local job closed");
    return response;
  }
  const controller = new AbortController();
  try {
    const client = createLocalHelperClient({storage: null, locationObj: {protocol: location.protocol}});
    await client.connect({addr: location.host, token});
    const file = client.recordings.file(job, watchRevision, {signal: controller.signal});
    const probe = await probeRecordingFile(file, MB).catch(() => null);
    if (!probe || probe.pendingFinalization) {
      await send("/progress", {stage: probe ? "pending" : "recording_invalid"});
      return;
    }
    let last = -1, progress = Promise.resolve();
    const result = await analyzeRecording({
      MB, file, signal: controller.signal,
      onProgress({stage, percent}) {
        const step = Math.min(99, Math.floor(percent));
        if (last >= step) return;
        last = step;
        progress = progress.then(() => send("/progress", {stage, percent: step})).catch(() => controller.abort());
      },
    });
    await progress;
    controller.signal.throwIfAborted();
    const response = await send("/result", result);
    if (response.status !== 200 || !(await response.json()).automatic) return;
    // Pure analysis never loads the export path. The helper keeps the room
    // session and checks every reported artifact against the committed summary.
    let index = 0;
    try {
      const {prepareRecordingClip} = await import("/cut/recording-output.mjs");
      for (const clip of result.roomCandidates) {
        last = -1;
        const artifact = await prepareRecordingClip({
          MB, recordings: client.recordings, job, watchRevision, analysis: result,
          clip, index, scope: "staging", signal: controller.signal,
          onProgress(fraction) {
            const percent = Math.min(99, Math.floor(fraction * 100));
            if (!(percent > last)) return;
            last = percent;
            progress = progress.then(() => send("/clip", {index, percent})).catch(() => controller.abort());
          },
        });
        await progress;
        controller.signal.throwIfAborted();
        await send("/clip", {index, artifactId: artifact.id});
        index++;
      }
    } catch {
      await send("/clip", {index, failed: true}).catch(() => window.close());
    }
  } catch {
    await send("/progress", {stage: "failed"}).catch(() => window.close());
  }
}

void run();
