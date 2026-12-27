export const supportsUploads = helper => helper?.status === "connected" && helper.capabilities.includes("room-upload");
export const ongoing = job => ["preparing", "uploading", "paused", "retrying"].includes(job.state);

function incomplete(clip, members = []) {
  if (clip.cloudPurged || clip.interrupted || !clip.ready?.includes(false)) return false;
  if (!clip.preferDirect) return true;
  const peers = members.filter(member => member.online && member.id !== clip.sender);
  return !peers.length || peers.some(member => clip.progress?.[member.id] !== 1);
}

export function availableUploads({state, session, helper, sources}) {
  if (!state?.assistantUpload || !supportsUploads(helper)) return [];
  const offers = [];
  for (const clip of state.clips) {
    if (!clip.autoCut || clip.recoverable || !incomplete(clip, state.members) || clip.uploader !== session.member || clip.assistantUploading ||
        clip.sender !== session.member || !clip.hasSource) continue;
    const {handle, fingerprint} = sources.get(clip.id) || {};
    if (!fingerprint || !handle?.roomUploadReady || handle.kind !== "local-helper" || handle.origin !== helper.origin ||
        handle.scope !== "room-auto-cut" || !handle.token || handle.size !== clip.size) continue;
    const remaining = clip.ready.reduce((sum, ready, i) => ready ? sum :
      sum + Math.min(clip.chunkSize, clip.size - i * clip.chunkSize), 0);
    offers.push({
      clip: clip.id, fileToken: handle.token, name: handle.name, size: handle.size, remaining,
      fingerprint, origin: handle.origin,
    });
  }
  return offers;
}

function handoffPath(session, clip) {
  return `/api/rooms/${encodeURIComponent(session.room)}/clips/${encodeURIComponent(clip)}/handoff`;
}

export async function startUpload({client, request, session, offer, paused, bytesPerSec, operationId = crypto.randomUUID()}) {
  const {fingerprint, clip, origin, fileToken, size, name} = offer;
  const {ticket, expiresAt} = await request(handoffPath(session, clip), {
    method: "POST", signal: AbortSignal.timeout(12000), redirect: "error",
    headers: {Authorization: "Bearer " + session.token, "Content-Type": "application/json"},
    body: JSON.stringify({operationId, fingerprint}),
  });
  const matches = job => job?.operationId === operationId && job.clip === clip && job.room === session.room;
  if (client.getState().origin !== origin) throw Error("已更换助手，请重新选择成片。");
  let failure;
  try {
    const job = await client.startRoomUpload({
      room: session.room, clip, basePath: "", operationId, ticket, expiresAt,
      fileToken, name, size, fingerprint, paused, bytesPerSec,
    });
    if (matches(job)) return job;
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    failure = error;
  }
  // A lost response may hide a persisted job. Never issue another ticket to retry it.
  if (client.getState().origin === origin) {
    const recovered = (await client.getRoomUploads().catch(() => [])).find(matches);
    if (recovered) return recovered;
  }
  if (failure?.status === 507) throw failure;
  throw Error("尚未确认助手已接手，请查看后台上传。");
}

export function transfersOnLeave({state, session, jobs}) {
  const active = new Map();
  for (const task of jobs) {
    if (task.room === session.room && ongoing(task)) active.set(task.clip, {clip: task.clip, id: task.id});
  }
  for (const clip of state?.clips || []) {
    if (clip.uploader === session.member && clip.assistantUploading) {
      active.set(clip.id, {...active.get(clip.id), clip: clip.id, canRevoke: true});
    }
  }
  return [...active.values()];
}

export async function cancelTransfer({client, request, session}, {id, clip, canRevoke}) {
  if (id) {
    try {
      await client.controlRoomUpload(id, "cancel");
      if (!canRevoke) return;
    } catch (error) {
      if (!canRevoke) throw error;
    }
  }
  // The helper queues its cancellation. Confirm revocation in the room too,
  // before leaving invalidates the author's session.
  await request(handoffPath(session, clip), {
    method: "DELETE", signal: AbortSignal.timeout(12000), redirect: "error",
    headers: {Authorization: "Bearer " + session.token},
  });
}

export function uploadSummary({jobs, state, session, busy, paused, connected = true}) {
  const active = jobs.filter(job => job.room === session?.room && ongoing(job));
  const needsPage = state?.clips.some(clip => !clip.assistantUploading && clip.sender === session?.member &&
    incomplete(clip, state.members));
  const webHint = paused ? "网页上传已暂停。请在「传片设置」恢复，传完前保持复盘页打开。" :
    "还有片段在网页上传，请保持复盘页打开。";
  if (!active.length) return needsPage ? webHint : "";
  if (!connected || !state) return "正在重新连接房间，暂时无法确认上传状态。";
  const owned = new Set(state.clips.filter(clip => clip.assistantUploading).map(clip => clip.id));
  if (active.some(job => job.state === "preparing" || !owned.has(job.clip))) {
    return "正在交接，请保持网页打开。";
  }
  if (busy) return "助手已接手，网页还有剪辑或选片未完成。";
  if (needsPage) return "助手已接手。" + webHint;
  const message = active.some(job => job.state === "paused") ? "有任务已暂停" :
    active.some(job => job.state === "retrying") ? "助手正在重试" : "助手正在上传";
  return message + "，可以关闭复盘页。请保持助手运行。";
}
