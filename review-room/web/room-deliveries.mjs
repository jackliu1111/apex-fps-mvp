// Each room page owns its selection and authenticated seat. Only successful
// server snapshots can grant permissions or change the displayed author.
export function createIngestClaims({session, basePath, staging, request, onError, control}) {
  const seen = new Set();
  const controller = new AbortController();
  const {signal} = controller;
  let busy = false, pending = false, timer;
  async function refresh() {
    if (signal.aborted) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    clearTimeout(timer);
    try {
      const {claimTokens} = await staging.claims(session.room, basePath, session.member, control);
      for (const claimToken of claimTokens.slice().reverse()) {
        if (signal.aborted) return;
        if (!claimToken || seen.has(claimToken)) continue;
        try {
          const claim = await request("/api/rooms/" + encodeURIComponent(session.room) + "/ingest/claim", {
            method: "POST", signal, cache: "no-store",
            headers: {Authorization: "Bearer " + session.token, "Content-Type": "application/json"},
            body: JSON.stringify({claimToken}),
          });
          if (claim.room !== session.room || claim.member !== session.member) throw Error("无法核对分享身份");
        } catch (error) {
          // A rejected receipt or another active seat must not trigger a
          // fallback login, host handoff, or a later takeover on this page.
          if (![403, 409].includes(error.status)) throw error;
        }
        seen.add(claimToken);
      }
    } catch (error) {
      if (!signal.aborted && ![401, 404].includes(error.status)) {
        onError(error);
        timer = setTimeout(refresh, 5000);
      }
    } finally {
      busy = false;
      if (pending && !signal.aborted) {
        pending = false;
        void refresh();
      }
    }
  }
  return {refresh, dispose() {
    controller.abort();
    clearTimeout(timer);
    seen.clear();
  }};
}

export function roomDeliveryJobs(jobs, clipIds) {
  return jobs.filter(job => job.state !== "complete" || clipIds.has(job.clipId));
}

// Recheck the exact bytes when the user requests a restore. A receipt by
// itself says nothing about whether the private copy has already expired.
export async function restoreDelivery({staging, target, job, signal}) {
  const {recordingId, watchRevision, requestedRange, trackIndex, exportMode} = job;
  const artifact = await staging.lookup({recordingId, watchRevision, requestedRange, trackIndex, exportMode}, signal);
  if (!artifact || artifact.fingerprint !== job.fingerprint) return false;
  const delivery = await staging.deliver({...target, artifactId: artifact.id, restoreClipId: job.clipId,
    operationId: crypto.randomUUID()}, signal);
  if (delivery.state === "failed" || delivery.state === "cancelled") throw Error(delivery.error || "补传已停止");
  return true;
}
