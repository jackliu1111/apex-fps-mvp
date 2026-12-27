import * as MB from "/assets/vendor/mediabunny.mjs";
import {saveLocalRecording} from "/cut/recording-cut.mjs";
import {createLocalHelperClient} from "/cut/local-helper-client.mjs";
import {probeRecordingFile} from "/cut/recording-probe.mjs";

async function run() {
  const key = location.hash.slice(1);
  history.replaceState(null, "", "/");
  const boot = await fetch("/begin", {method: "POST", headers: {"X-Offline-Key": key}});
  if (!boot.ok) return;
  const {token, id, completedAt} = await boot.json();
  const send = async body => {
    const response = await fetch("/progress", {method: "POST", headers: {
      "Content-Type": "application/json", "X-Helper-Token": token,
    }, body: JSON.stringify(body)});
    if (!response.ok) throw Error("Local job closed");
  };
  const controller = new AbortController();
  try {
    const client = createLocalHelperClient({storage: null, locationObj: {protocol: location.protocol}});
    await client.connect({addr: location.host, token});
    const root = client.createRoomAutoCutDirectoryHandle({localOnly: true});
    const item = await root.entries().next();
    const handle = item.value[1];
    const file = await handle.getFile();
    if ((await probeRecordingFile(file, MB)).pendingFinalization) {
      await send({stage: "pending"});
      return;
    }
    let last = "", progress = Promise.resolve();
    const result = await saveLocalRecording({
      MB, root, handle, file, time: {id, completedAt}, signal: controller.signal,
      onProgress({stage, percent}) {
        const step = Math.floor(percent / 5) * 5;
        if (last === stage + step) return;
        last = stage + step;
        progress = progress.then(() => send({stage, percent: step})).catch(() => controller.abort());
      },
    });
    await progress;
    await send({stage: result.status, count: result.manifest.clips.length});
  } catch {
    await send({stage: "failed"}).catch(() => window.close());
  }
}

void run();
