import {mountClips} from "./clips.mjs";
import {mountPlayback} from "./playback-controls.mjs";
import {mountBrush} from "./brush.mjs";

const byId = id => document.getElementById(id);
const entry = byId("entry"), room = byId("room"), status = byId("status"), notice = byId("notice");
let roomId = new URLSearchParams(location.search).get("room");
const storageKey = () => "review-room.session." + roomId;
const keyName = "review-room.create-key";
const CLOSE_REPLACED = 4000, CLOSE_ENDED = 4001, CLOSE_EXPIRED = 4004;
let socket, clips, timer, noticeTimer, retryDelay = 400, keyRequired = false, leaving = false;

function readStorage(store, key) {
  try { return store.getItem(key); } catch { return null; }
}

function writeStorage(store, key, value) {
  try { store.setItem(key, value); } catch {}
}

function removeStorage(store, key) {
  try { store.removeItem(key); } catch {}
}

function loadSession() {
  if (!roomId) return null;
  try { return JSON.parse(readStorage(sessionStorage, storageKey()) || "null"); } catch { return null; }
}

let session = loadSession();

function showNotice(message) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.hidden = !message;
  if (message) {
    noticeTimer = setTimeout(() => { notice.hidden = true; notice.textContent = ""; }, 2500);
  }
}

async function request(path, options) {
  const response = await fetch(path, options);
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch {}
  }
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showEntry(message = "") {
  room.hidden = true;
  entry.hidden = false;
  byId("title").textContent = roomId ? "加入复盘房" : "创建复盘房";
  byId("submit").textContent = roomId ? "进入房间" : "创建房间";
  byId("keyField").hidden = !keyRequired || !!roomId;
  byId("key").required = !byId("keyField").hidden;
  byId("passField").hidden = !roomId;
  byId("pass").required = !!roomId;
  byId("home").hidden = !roomId;
  status.textContent = message;
}

function showExpired(message) {
  room.hidden = true;
  entry.hidden = true;
  byId("home").hidden = false;
  status.textContent = message;
}

function send(command) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(command));
}

const playback = mountPlayback({
  player: byId("player"), send, localClip: () => clips?.readyClip, showNotice,
});
const brush = mountBrush({
  player: byId("player"), send, localClip: () => clips?.readyClip, memberId: () => session?.member,
});

function connect() {
  clearTimeout(timer);
  const url = new URL(`/api/rooms/${encodeURIComponent(roomId)}/socket`, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  socket = ws;
  ws.onopen = () => {
    if (socket !== ws) return;
    ws.send(JSON.stringify({token: session.token, sourceClipIds: clips?.sourceClipIds || []}));
    playback.startClock();
  };
  ws.onmessage = ({data}) => {
    if (socket !== ws) return;
    const state = JSON.parse(data);
    if (!Array.isArray(state.members)) {
      if (state.type === "error") showNotice(state.error);
      playback.onMessage(state);
      brush.onMessage(state);
      return;
    }
    retryDelay = 400;
    entry.hidden = byId("home").hidden = true;
    room.hidden = false;
    status.textContent = "";
    clips ??= mountClips({session, player: byId("player"), request, send, showNotice});
    playback.updateSnapshot(state);
    clips.update(state);
    brush.updateSnapshot(state);
    byId("invite").value = new URL(session.invite, location.origin).href;
    byId("sharePass").value = session.pass;
    let online = 0;
    byId("members").replaceChildren(...state.members.map(member => {
      if (member.online) online++;
      const li = document.createElement("li");
      li.style.setProperty("--member-color", member.color);
      li.classList.toggle("offline", !member.online);
      li.textContent = member.name +
        (member.id === session.member ? "（我）" : "") +
        (member.id === state.host ? " · 房主" : "") +
        (member.online ? "" : member.pending ? "（进房中）" : "（重连中）");
      return li;
    }));
    byId("count").textContent = online === state.members.length
      ? `${state.members.length} / 6`
      : `${online} 在线 · ${state.members.length} / 6 席位`;
  };
  ws.onclose = ({code}) => {
    // While leaving, the server ends this socket with 4001; don't flash the re-entry form.
    if (socket !== ws || leaving) return;
    clips?.stop();
    playback.disconnect();
    brush.disconnect();
    if ([CLOSE_REPLACED, CLOSE_ENDED, CLOSE_EXPIRED].includes(code)) {
      removeStorage(sessionStorage, storageKey());
      clips?.dispose(code !== CLOSE_REPLACED);
      clips = null;
      playback.clearRoom();
      session = null;
      if (code === CLOSE_EXPIRED) {
        showExpired("房间已销毁或不存在");
      } else if (code === CLOSE_REPLACED) {
        showEntry("已在其他标签页打开，当前连接已断开");
      } else {
        showEntry("会话已失效，请重新进房");
      }
      return;
    }
    status.textContent = "连接中断，正在重连…";
    timer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 3000);
  };
}

document.querySelector("form").onsubmit = async event => {
  event.preventDefault();
  // Start actual unmuted playback on the persistent player inside the gesture.
  const audio = byId("player").play().then(() => true, () => false);
  byId("submit").disabled = true;
  try {
    const path = roomId ? `/api/rooms/${encodeURIComponent(roomId)}/join` : "/api/rooms";
    session = await request(path, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({name: byId("name").value, key: byId("key").value, pass: byId("pass").value})
    });
    if (!roomId && keyRequired) writeStorage(localStorage, keyName, byId("key").value);
    roomId = session.room;
    writeStorage(sessionStorage, storageKey(), JSON.stringify(session));
    history.replaceState(null, "", session.invite);
    entry.hidden = byId("home").hidden = true;
    status.textContent = "正在进房…";
    connect();
    byId("audioWarning").hidden = await audio;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    byId("submit").disabled = false;
  }
};

byId("unlockAudio").onclick = async () => {
  try {
    await byId("player").play();
    playback.afterAudioGesture();
    byId("audioWarning").hidden = true;
    showNotice("已解锁有声播放");
  } catch {
    showNotice("浏览器仍阻止有声播放，请检查站点音频权限");
  }
};

for (const id of ["invite", "sharePass"]) {
  byId(id).onfocus = event => event.target.select();
}

byId("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId("invite").value + "\n房间口令：" + session.pass);
    showNotice("已复制邀请信息");
  } catch {
    showNotice("请选中邀请链接和口令后复制");
  }
};

byId("leave").onclick = async () => {
  const button = byId("leave");
  button.disabled = true;
  leaving = true;
  clearTimeout(timer);
  try {
    await request(`/api/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST", headers: {Authorization: "Bearer " + session.token}
    });
  } catch (error) {
    if (error.status !== 401 && error.status !== 404) {
      leaving = false;
      status.textContent = error.message;
      button.disabled = false;
      // A close suppressed during the failed attempt would otherwise never reconnect.
      if (socket?.readyState === WebSocket.CLOSED) connect();
      return;
    }
  }
  const old = socket;
  socket = null;
  old?.close();
  brush.disconnect();
  playback.clearRoom();
  await clips?.dispose();
  removeStorage(sessionStorage, storageKey());
  location.replace("/");
};

if (session) {
  connect();
  byId("player").play().then(
    () => { byId("audioWarning").hidden = true; },
    () => { byId("audioWarning").hidden = false; }
  );
} else if (roomId) {
  showEntry();
} else {
  try {
    keyRequired = (await request("/api/config")).keyRequired;
    if (keyRequired) byId("key").value = readStorage(localStorage, keyName) || "";
    showEntry();
  } catch {
    status.textContent = "无法连接复盘房服务，请刷新重试";
  }
}
