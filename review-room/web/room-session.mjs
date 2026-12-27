export const sessionKey = room => "review-room.session." + room;

export function readSession(room) {
  if (!room) return null;
  try { return JSON.parse(sessionStorage.getItem(sessionKey(room))); }
  catch { return null; }
}

let refresh;
export function endRefresh() {
  refresh?.abort();
}

// A browser refresh is distinguishable from closing the tab only in the new
// document. Notify the room before the player loads, without claiming a seat.
async function notifyRefresh(room, token) {
  refresh = new AbortController();
  const deadline = setTimeout(endRefresh, 3000);
  try {
    const endpoint = "/api/rooms/" + encodeURIComponent(room) + "/refresh";
    for (const wait of [0, 100, 300, 700]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      if (refresh.signal.aborted) return;
      const result = await fetch(endpoint, {
        method: "POST", headers: {Authorization: "Bearer " + token}, signal: refresh.signal,
        mode: "same-origin", redirect: "error",
      });
      if (result.status !== 409) return; // Only retry a race with the previous socket closing.
    }
  } catch {
    // An older server or a lost network still permits the normal socket reconnect.
  } finally {
    clearTimeout(deadline);
  }
}

if (performance.getEntriesByType("navigation")[0]?.type === "reload") {
  const room = new URLSearchParams(location.search).get("room");
  const session = readSession(room);
  if (session?.room === room && session?.token) {
    window.addEventListener("pagehide", endRefresh, {once: true});
    void notifyRefresh(room, session.token);
  }
}
