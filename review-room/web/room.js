import {parseInvitation} from "./invitation.mjs";
import {mountClips} from "./clips.mjs";
import {mountPlayback} from "./playback-controls.mjs";
import {mountBrush} from "./brush.mjs";

const byId = id => document.getElementById(id);
const entry = byId("entry"), room = byId("room"), status = byId("status"), notice = byId("notice");
let roomId = new URLSearchParams(location.search).get("room");
const joining = () => !!roomId || new URLSearchParams(location.search).get("join") === "1";
const supportsDirect = typeof RTCPeerConnection === "function";
const directChoice = byId("directEnabled");
directChoice.disabled = byId("useDirect").disabled = !supportsDirect;
directChoice.checked = supportsDirect;
if (!supportsDirect) document.querySelector(".direct-info").textContent = "浏览器不支持直连，将使用腾讯云中转。";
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
function setMode(value) {
  session.p2p = value && supportsDirect;
  writeStorage(sessionStorage, storageKey(), JSON.stringify(session));
  send({type: "p2p_mode", p2p: session.p2p});
}

function showNotice(message) {
  clearTimeout(noticeTimer);
  const target = byId("arrangeDialog").open ? byId("arrangeNotice") : notice;
  for (const item of [notice, byId("arrangeNotice")]) {
    item.hidden = item !== target || !message;
    item.textContent = item === target ? message : "";
  }
  if (message) {
    noticeTimer = setTimeout(() => { target.hidden = true; target.textContent = ""; }, 3500);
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

function entryError(message) {
  byId("entryError").textContent = message;
  byId("entryError").hidden = !message;
}

function resetRoomUI() {
  room.hidden = byId("crew").hidden = true;
  byId("back").hidden = false;
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  byId("invite").value = byId("sharePass").value = "";
  byId("pass").value = byId("key").value = "";
  byId("members").replaceChildren();
  byId("avatars").replaceChildren();
  lastRoster = "";
  memberRows.clear();
  setQueue(false);
}

function showEntry(message = "") {
  resetRoomUI();
  entry.hidden = false;
  const join = joining();
  byId("title").textContent = join ? "加入复盘房" : "创建复盘房";
  byId("submit").textContent = join ? "进入房间" : "创建房间";
  byId(join ? "createTab" : "joinTab").removeAttribute("aria-current");
  byId(join ? "joinTab" : "createTab").setAttribute("aria-current", "page");
  byId("keyField").hidden = !keyRequired || join;
  byId("key").required = !byId("keyField").hidden;
  if (byId("key").required) byId("key").value = readStorage(localStorage, keyName) || "";
  byId("inviteField").hidden = !join || !!roomId;
  byId("roomLink").required = !byId("inviteField").hidden;
  byId("passField").hidden = !join;
  byId("pass").required = join;
  status.textContent = "";
  entryError(message);
}

function showExpired(message) {
  resetRoomUI();
  entry.hidden = true;
  byId("home").hidden = false;
  status.textContent = message;
}

let lastRoster;
const memberRows = new Map();
function setQueue(open) {
  byId("queue").hidden = !open;
  byId("queueToggle").setAttribute("aria-expanded", String(open));
  byId("queueToggle").title = open ? "收起复盘清单" : "展开复盘清单";
}
function renderMembers({members, host}) {
  const signature = JSON.stringify([host, members]);
  if (signature === lastRoster) return;
  lastRoster = signature;
  const avatars = [];
  memberRows.clear();
  byId("members").replaceChildren(...members.map(member => {
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.style.setProperty("--member-color", member.color);
    avatar.textContent = Array.from(member.name)[0];
    avatar.setAttribute("aria-hidden", "true");
    if (member.online) avatars.push(avatar.cloneNode(true));
    const li = document.createElement("li");
    li.classList.toggle("offline", !member.online);
    const identity = document.createElement("div");
    identity.className = "identity";
    identity.textContent = member.name +
      (member.id === session.member ? "（我）" : "") +
      (member.id === host ? " · 房主" : "") +
      (member.online ? "" : member.pending ? "（进房中）" : "（重连中）");
    const media = document.createElement("small");
    const route = document.createElement("span");
    const retry = document.createElement("button");
    route.className = "member-route";
    retry.className = "retry-direct";
    retry.hidden = true;
    retry.textContent = "重试直连";
    retry.setAttribute("aria-label", "重试与 " + member.name + " 的直连");
    identity.append(media);
    li.append(avatar, identity, route, retry);
    memberRows.set(member.id, {media, route, retry});
    return li;
  }));
  byId("avatars").replaceChildren(...avatars);
  byId("count").textContent = avatars.length + " / 6";
  byId("roster").title = avatars.length + " 人在线，共占用 " + members.length + " 个席位";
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
    ws.send(JSON.stringify({token: session.token, mediaDeltas: true, retryP2P: true, p2p: supportsDirect && !!session.p2p, sourceClipIds: clips?.sourceClipIds || []}));
    playback.startClock();
  };
  ws.onmessage = ({data}) => {
    if (socket !== ws || leaving) return;
    const state = JSON.parse(data);
    if (!Array.isArray(state.members)) {
      if (state.type === "rtc_signal") {
        clips?.signal(state);
        return;
      }
      if (state.type === "error") showNotice(state.error);
      clips?.onMessage(state);
      playback.onMessage(state);
      brush.onMessage(state);
      return;
    }
    retryDelay = 400;
    entry.hidden = byId("home").hidden = true;
    byId("crew").hidden = room.hidden = false;
    byId("back").hidden = true;
    room.classList.remove("disconnected");
    byId("connection").textContent = "已连接";
    if (!leaving) status.textContent = "";
    renderMembers(state);
    clips ??= mountClips({session, memberRows, player: byId("player"), request, send, showNotice, setMode});
    playback.updateSnapshot(state);
    clips.update(state);
    brush.updateSnapshot(state);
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
    room.classList.add("disconnected");
    byId("connection").textContent = "正在重连";
    status.textContent = "连接中断，正在重连…";
    timer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 3000);
  };
}

byId("roomLink").onpaste = event => {
  const invitation = parseInvitation(event.clipboardData.getData("text"), location.origin);
  if (!invitation) return;
  event.preventDefault();
  byId("roomLink").value = invitation.link;
  byId("pass").value = invitation.pass || "";
  entryError("");
};

byId("entryForm").onsubmit = async event => {
  event.preventDefault();
  const join = joining();
  const target = roomId || parseInvitation(byId("roomLink").value, location.origin)?.room;
  if (join && !target) {
    entryError("请粘贴有效的复盘房邀请链接");
    byId("roomLink").focus();
    return;
  }
  entryError("");
  // Start actual unmuted playback on the persistent player inside the gesture.
  const audio = byId("player").play().then(() => true, () => false);
  byId("submit").disabled = true;
  try {
    const path = join ? `/api/rooms/${encodeURIComponent(target)}/join` : "/api/rooms";
    session = await request(path, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({name: byId("name").value, [join ? "pass" : "key"]: byId(join ? "pass" : "key").value})
    });
    if (!join && keyRequired) writeStorage(localStorage, keyName, byId("key").value);
    byId("pass").value = byId("key").value = byId("roomLink").value = "";
    session.p2p = directChoice.checked && supportsDirect;
    roomId = session.room;
    writeStorage(sessionStorage, storageKey(), JSON.stringify(session));
    history.replaceState(null, "", session.invite);
    entry.hidden = byId("home").hidden = true;
    status.textContent = "正在进房…";
    connect();
    byId("audioWarning").hidden = await audio;
  } catch (error) {
    entryError(error.message);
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

byId("dismissMessage").onclick = () => { byId("clipMessages").hidden = true; };
byId("chooseVideo").onclick = () => byId("addClips").click();
byId("queueClose").onclick = () => {
  setQueue(false);
  byId("queueToggle").focus();
};
byId("queueToggle").onclick = () => {
  const open = byId("queue").hidden;
  setQueue(open);
  if (open && matchMedia("(max-width:800px)").matches) byId("queue").scrollIntoView({block: "nearest"});
};
byId("readyButton").onclick = () => byId("roster").click();
byId("memberNetwork").onclick = () => {
  byId("memberDialog").close();
  byId("network").click();
};
byId("roster").onclick = () => byId("memberDialog").showModal();
byId("shortcuts").onclick = () => byId("shortcutDialog").showModal();
byId("inviteButton").onclick = () => {
  byId("invite").value = new URL(session.invite, location.origin).href;
  byId("sharePass").value = session.pass;
  byId("copyResult").textContent = "";
  byId("inviteDialog").showModal();
};
byId("inviteDialog").onclose = () => {
  byId("invite").value = byId("sharePass").value = "";
};
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right ||
        event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  };
}

for (const id of ["invite", "sharePass"]) {
  byId(id).onfocus = event => event.target.select();
}

byId("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId("invite").value + "\n房间口令：" + session.pass);
    byId("copyResult").textContent = "已复制邀请信息";
  } catch {
    byId("copyResult").textContent = "请分别选中邀请链接和口令后复制";
  }
};

byId("leave").onclick = async () => {
  const button = byId("leave");
  button.disabled = true;
  leaving = true;
  // Stop file sharing before waiting for the leave request to reach the server.
  clips?.stop();
  status.textContent = "正在离开房间…";
  clearTimeout(timer);
  try {
    await request(`/api/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST", headers: {Authorization: "Bearer " + session.token},
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    if (error.status !== 401 && error.status !== 404) {
      leaving = false;
      status.textContent = error.message;
      button.disabled = false;
      // Resume from a fresh snapshot since messages were ignored during leave.
      socket?.close();
      connect();
      return;
    }
  }
  const old = socket;
  socket = null;
  old?.close();
  brush.disconnect();
  playback.clearRoom();
  status.textContent = "正在清理本地缓存…";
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
} else if (joining()) {
  showEntry();
} else {
  try {
    keyRequired = (await request("/api/config")).keyRequired;
    showEntry();
  } catch {
    status.textContent = "无法连接复盘房服务，请刷新重试";
  }
}
