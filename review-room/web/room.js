import {returnPlan, recoverMember, profileMembers, newAdmission, rememberSeat, pendingLeave, leaveSeat} from "./room-recovery.mjs";
import {returnFromInvitation, returnToViewer, shareInvitationSeat} from "./viewer-access.mjs";
import {createNotice, dismissOnBackdrop} from "/cut/ui-feedback.mjs";
import {parseInvitation} from "./invitation.mjs";
import {endRefresh, readSession, sessionKey, reconnectState} from "./room-session.mjs";
import {mountClips} from "./clips.mjs";
import {mountPlayback} from "./playback-controls.mjs";
import {mountBrush} from "./brush.mjs";
import {mountLaser} from "./laser.mjs";
import {mountPreview} from "./preview.mjs";
import {motionEnabled} from "./flow.js";
import {mountRasterTheme} from "./raster-theme.mjs";
import {mountRoomLocalHelperUI} from "./room-local-helper-ui.mjs";
import {mountRoomRecordings} from "./room-recordings.mjs";
import {mountRoomUpdates, updateWindowMs} from "./room-updates.mjs";

const byId = id => document.getElementById(id);
const entry = byId("entry"), room = byId("room"), status = byId("status"), notice = byId("notice");
const inviteSeat = byId("inviteSeat");
const preview = mountPreview();
const rasterTheme = mountRasterTheme({
  isInRoom: () => !room.hidden,
  isPlaying: () => !byId("player").paused,
  isOverlayActive: () => byId("brushCanvas").dataset.active === "true" || byId("laserCanvas").dataset.active === "true",
});
let brushActive = false, laserActive = false;
function syncStageBanner() {
  rasterTheme.updateStageBanner({laserActive, brushActive});
  if (laserActive || brushActive) rasterTheme.clearTrail();
}
byId("player").addEventListener("play", () => rasterTheme.clearTrail());
let roomId = new URLSearchParams(location.search).get("room");
const joining = () => !!roomId || new URLSearchParams(location.search).get("join") === "1";
const supportsDirect = typeof RTCPeerConnection === "function";
const directChoice = byId("directEnabled");
directChoice.disabled = byId("useDirect").disabled = !supportsDirect;
directChoice.checked = supportsDirect;
if (!supportsDirect) document.querySelector(".direct-info").textContent = "浏览器不支持直连，将使用服务器中转。";
const storageKey = () => sessionKey(roomId);
const keyName = "review-room.create-key";
const CLOSE_REPLACED = 4000, CLOSE_ENDED = 4001, CLOSE_UPDATE = 4002, CLOSE_FULL = 4003, CLOSE_EXPIRED = 4004;
let socket, clips, recordings, timer, retryDelay = 400, keyRequired = false, leaving = false;
let pendingSocket;

function readStorage(store, key) {
  try { return store.getItem(key); } catch { return null; }
}

function writeStorage(store, key, value) {
  try { store.setItem(key, value); } catch {}
}

function removeStorage(store, key) {
  try { store.removeItem(key); } catch {}
}

const loadSession = () => readSession(roomId);

let session = loadSession();
function saveSession() {
  writeStorage(sessionStorage, storageKey(), JSON.stringify(reconnectState(session)));
}

function invitationURL() {
  const path = location.pathname.startsWith("/review/") ? "/review/" : "/";
  return path + "?room=" + encodeURIComponent(session.room);
}

function setMode(value) {
  session.p2p = value && supportsDirect;
  saveSession();
  send({type: "p2p_mode", p2p: session.p2p});
}

const showNotice = createNotice(notice);
const admit = newAdmission(request);
const params = new URLSearchParams(location.search);
const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
const createControl = hashParams.get("createControl");
const validID = value => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value || "");
const creation = validID(params.get("createFor")) && validID(createControl);
const authorization = params.has("authorizeFor");
if (["handoff", "viewer", "bound", "createControl", "control"].some(key => hashParams.has(key))) {
  history.replaceState(null, "", location.pathname + location.search);
}

async function request(path, options) {
  const response = await fetch(path, options);
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch {
      if (response.status === 201) throw new TypeError("服务器响应中断，请重试");
    }
  }
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败 (${response.status})`);
    error.status = response.status;
    error.api = !!data?.error;
    throw error;
  }
  return data;
}

function entryError(message) {
  byId("entryError").textContent = message;
  byId("entryError").hidden = !message;
}

function resetRoomUI() {
  document.body.classList.add("lobby");
  entry.classList.remove("outgoing");
  entry.getAnimations().forEach(animation => animation.cancel());
  if (!room.hidden) {
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  }
  room.hidden = byId("crew").hidden = true;
  byId("portal").hidden = byId("back").hidden = false;
  byId("invite").value = byId("sharePass").value = "";
  byId("pass").value = byId("key").value = "";
  byId("members").replaceChildren();
  byId("avatars").replaceChildren();
  clearTimeout(presenceTimer);
  for (const timer of pendingDepartures.values()) clearTimeout(timer);
  pendingDepartures.clear();
  byId("presenceEvent").textContent = "";
  byId("team").replaceChildren(inviteSeat);
  byId("entryForm").inert = false;
  byId("submit").disabled = false;
  lastRoster = "";
  memberRows.clear();
  setQueue(false);
  brushActive = laserActive = false;
  syncStageBanner();
  rasterTheme.syncSurface(false);
}

function showEntry(message = "") {
  resetRoomUI();
  byId("recoverSeat").hidden = true;
  byId("recoverSeat").replaceChildren();
  entry.hidden = false;
  const join = joining();
  byId("entryHint").textContent = !join ? "最多 6 人，建房后可邀请队友一起复盘。"
    : roomId ? "输入昵称和队友发来的房间口令。" : "粘贴整条邀请信息，可自动填入房间口令。";
  byId("title").textContent = join ? "加入复盘房" : "创建复盘房";
  byId("submit").textContent = join ? "进入房间" : "创建房间";
  if (!join && creation && params.get("createFor") === new URLSearchParams(location.search).get("createFor")) {
    byId("entryHint").textContent = "建房后，发起请求的本地选片页将使用你的房主身份上传。";
    byId("submit").textContent = "创建房间并授权选片";
  }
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
  preview.show();
  rasterTheme.syncSurface(false);
}

function showExpired(message) {
  resetRoomUI();
  preview.hide();
  entry.hidden = true;
  byId("home").hidden = false;
  status.textContent = message;
}

function enterRoom() {
  const animate = !entry.hidden && motionEnabled();
  preview.hide();
  if (animate && rasterTheme.isRaster()) {
    rasterTheme.wipe(() => {
      entry.hidden = true;
      entry.classList.remove("outgoing");
      document.body.classList.remove("lobby");
      byId("home").hidden = byId("portal").hidden = byId("back").hidden = true;
      byId("crew").hidden = room.hidden = false;
      rasterTheme.syncSurface(true);
      window.scrollTo(0, 0);
    });
    return;
  }
  if (animate) {
    entry.style.setProperty("--start-top", entry.getBoundingClientRect().top + "px");
    entry.classList.add("outgoing");
    const out = entry.animate([{opacity:1}, {opacity:0, transform:"translateY(-14px)"}],
      {duration:280, easing:"ease-in", fill:"forwards"});
    out.onfinish = () => {
      if (!room.hidden) entry.hidden = true;
      entry.classList.remove("outgoing");
      out.cancel();
    };
  } else entry.hidden = true;
  document.body.classList.remove("lobby");
  byId("home").hidden = byId("portal").hidden = byId("back").hidden = true;
  byId("crew").hidden = room.hidden = false;
  rasterTheme.syncSurface(true);
  window.scrollTo(0, 0);
  if (animate) {
    room.animate([{opacity:0}, {opacity:1}],
      {duration:360, delay:120, fill:"backwards", easing:"ease-out"});
    byId("crew").animate([{opacity:0, transform:"translateY(-8px)"}, {opacity:1, transform:"none"}],
      {duration:400, easing:"ease-out"});
  }
}

let lastRoster, presenceTimer;
let refreshingMembers = [];
const memberRows = new Map();
const pendingDepartures = new Map();
const departureNoticeDelay = 4000; // Suppress brief disconnects. Seats update immediately.

function announcePresence(member, action) {
  const event = byId("presenceEvent");
  clearTimeout(presenceTimer);
  const name = document.createElement("bdi");
  name.textContent = member;
  event.replaceChildren(name, " " + action);
  event.getAnimations().forEach(animation => animation.cancel());
  if (motionEnabled()) event.animate([
    {opacity:0, transform:"translateY(5px)"},
    {opacity:1, transform:"none", offset:.1},
    {opacity:1, offset:.9},
    {opacity:0},
  ], 2600);
  presenceTimer = setTimeout(() => { event.textContent = ""; }, 2600);
}

function setQueue(open) {
  byId("queue").hidden = !open;
  byId("queueToggle").setAttribute("aria-expanded", String(open));
  byId("queueToggle").title = open ? "收起复盘清单" : "展开复盘清单";
}
// Keep existing nodes, including focused per-member controls. Measure before
// removal to let the rest of the stack move from its previous screen position.
function reconcile(parent, next) {
  const animate = motionEnabled() && parent.offsetWidth;
  const before = new Map();
  for (const child of Array.from(parent.children)) {
    if (child.hasAttribute("data-exit")) continue;
    const rect = animate && child.getBoundingClientRect();
    if (next.includes(child)) {
      if (rect?.width) before.set(child, {rect, opacity:getComputedStyle(child).opacity});
      continue;
    }
    if (rect?.width && (parent.id === "avatars" || parent.id === "team") && child !== inviteSeat) {
      const bounds = parent.getBoundingClientRect();
      const ghost = child.cloneNode(true);
      ghost.dataset.exit = "";
      ghost.setAttribute("aria-hidden", "true");
      Object.assign(ghost.style, {position:"absolute", left:rect.left - bounds.left + "px", top:rect.top - bounds.top + "px",
        width:rect.width + "px", margin:"0", pointerEvents:"none"});
      parent.append(ghost);
      const out = ghost.animate([{opacity:getComputedStyle(child).opacity}, {opacity:0, transform:"translateY(-12px) scale(.72)"}],
        {duration:360, easing:"ease-out", fill:"forwards"});
      out.onfinish = out.oncancel = () => ghost.remove();
    }
    child.remove();
  }
  next.forEach((node, i) => {
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
  });
  if (!animate) return;
  for (const node of next) {
    const old = before.get(node);
    for (const anim of node.getAnimations()) anim.cancel();
    const rect = node.getBoundingClientRect();
    if (!rect.width) continue;
    const from = old ? {transform:`translate(${old.rect.left - rect.left}px,${old.rect.top - rect.top}px)`, opacity:old.opacity}
      : {transform:"translateY(12px) scale(.78)", opacity:0};
    node.animate([from, {transform:"none", opacity:getComputedStyle(node).opacity}],
      {duration:510, easing:"cubic-bezier(.22,.72,.24,1)"});
  }
}

function renderMembers({members, host, updating = []}) {
  refreshingMembers = updating;
  const signature = JSON.stringify([host, members]);
  if (signature === lastRoster) return;
  const existing = !!lastRoster;
  lastRoster = signature;
  const avatars = [], rows = [], seats = [];
  let message;
  for (const [id, item] of memberRows) {
    if (members.some(m => m.id === id)) continue;
    memberRows.delete(id);
    if (!item.joined) continue;
    const {name} = item;
    const announce = () => {
      pendingDepartures.delete(id);
      if (!memberRows.get(id)?.online) announcePresence(name, "离开了房间");
    };
    pendingDepartures.set(id, setTimeout(() => {
      // A refresh can be confirmed after the first disconnected snapshot.
      if (refreshingMembers.includes(id)) {
        pendingDepartures.set(id, setTimeout(announce, updateWindowMs - departureNoticeDelay));
      } else announce();
    }, departureNoticeDelay));
  }
  for (const member of members) {
    let row = memberRows.get(member.id);
    if (!row || row.color !== member.color) {
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.style.setProperty("--member-color", member.color);
      avatar.textContent = Array.from(member.name)[0];
      avatar.setAttribute("aria-hidden", "true");
      const li = document.createElement("li");
      const identity = document.createElement("div");
      identity.className = "identity";
      const label = document.createTextNode("");
      const media = document.createElement("small");
      const route = document.createElement("span");
      const retry = document.createElement("button");
      route.className = "member-route";
      retry.className = "retry-direct";
      retry.hidden = true;
      retry.textContent = "重试直连";
      retry.setAttribute("aria-label", "重试与 " + member.name + " 的直连");
      identity.append(label, media);
      li.append(avatar, identity, route, retry);
      const seat = document.createElement("div");
      const name = document.createElement("span");
      name.textContent = member.name;
      const role = document.createElement("small");
      seat.append(avatar.cloneNode(true), name, role);
      row = {li, label, media, route, retry, name:member.name, color:member.color, avatar:avatar.cloneNode(true), seat, role};
      memberRows.set(member.id, row);
    } else if (row.name !== member.name) {
      // A successful claim restores the name on the same online seat.
      row.name = member.name;
      row.retry.setAttribute("aria-label", "重试与 " + member.name + " 的直连");
      row.seat.children[1].textContent = member.name;
      for (const avatar of [row.avatar, row.li.firstElementChild, row.seat.firstElementChild]) {
        avatar.textContent = Array.from(member.name)[0];
      }
    }
    if (member.online) {
      avatars.push(row.avatar);
      if (pendingDepartures.has(member.id)) {
        clearTimeout(pendingDepartures.get(member.id));
        pendingDepartures.delete(member.id);
      } else if (existing && !row.online) {
        message = [member.name, row.joined ? "已重新连接" : "加入了房间"];
      }
      row.joined = true;
    } else if (row.online) message = [member.name, "正在重连"];
    row.online = member.online;
    row.li.classList.toggle("offline", !member.online);
    row.seat.classList.toggle("offline", !member.online);
    row.role.textContent = !member.online ? (member.pending ? "进房中" : "重连中")
      : [member.id === session.member && "我", member.id === host && "房主"].filter(Boolean).join(" · ");
    seats.push(row.seat);
    row.label.data = member.name +
      (member.id === session.member ? "（我）" : "") +
      (member.id === host ? " · 房主" : "") +
      (member.online ? "" : member.pending ? "（进房中）" : "（重连中）");
    rows.push(row.li);
  }
  reconcile(byId("members"), rows);
  reconcile(byId("avatars"), avatars);
  if (seats.length < 6) seats.push(inviteSeat);
  reconcile(byId("team"), seats);
  if (message) announcePresence(...message);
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
  onEnable: () => laser.disable(),
  onActiveChange: active => { brushActive = active; syncStageBanner(); },
  pausePending: () => playback.pausePending,
});
const laser = mountLaser({
  player: byId("player"), send, localClip: () => clips?.readyClip, memberId: () => session?.member,
  onEnable: () => brush.disable(),
  onActiveChange: active => { laserActive = active; syncStageBanner(); },
});

let releaseSeat;
function stopOfferingSeat() {
  releaseSeat?.();
  releaseSeat = null;
}

function disconnect() {
  stopOfferingSeat();
  clips?.stop();
  recordings?.disconnect();
  playback.disconnect();
  brush.disconnect();
  laser.disconnect();
}

// Closing a page releases its socket, while a refresh keeps the tab's token.
// Switching tabs only changes visibility and must leave the socket alone.
window.addEventListener("pagehide", event => {
  clearTimeout(timer);
  stopOfferingSeat();
  if (event.persisted) disconnect();
  else recordings?.disconnect();
  const old = socket;
  socket = null;
  if (updates.reloading) old?.close(CLOSE_UPDATE);
  else old?.close();
});
window.addEventListener("pageshow", event => {
  if (event.persisted && session && !leaving && !socket) connect();
});

function connect() {
  clearTimeout(timer);
  const url = new URL(`/api/rooms/${encodeURIComponent(roomId)}/socket`, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  let firstSnapshot = true;
  let currentSeat;
  socket = ws;
  ws.onopen = () => {
    if (socket !== ws) return;
    // Only retry a lost first snapshot from this page. Cloned tabs and other
    // credentials start independent attempts and must match the current epoch.
    if (pendingSocket?.session !== session) pendingSocket = {session, attempt:crypto.randomUUID()};
    ws.send(JSON.stringify({token:session.token, epoch:session.epoch, attempt:pendingSocket.attempt,
      mediaDeltas:true, retryP2P:true, p2p:supportsDirect && !!session.p2p, sourceClipIds:clips?.sourceClipIds || []}));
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
      laser.onMessage(state);
      return;
    }
    endRefresh();
    retryDelay = 400;
    currentSeat = state.members.some(m => m.id === session.member && m.online)
      ? {host: state.host === session.member} : null;
    if (session.epoch == null && currentSeat && !releaseSeat) {
      releaseSeat = shareInvitationSeat(session, () =>
        socket === ws && ws.readyState === WebSocket.OPEN && !leaving && currentSeat);
    }
    if (room.hidden) enterRoom();
    room.classList.remove("disconnected");
    byId("connection").textContent = "已连接";
    if (!leaving) status.textContent = "";
    renderMembers(state);
    if (!clips) setQueue(true);
    recordings ??= mountRoomRecordings({
      session, helper: roomLocalHelper, request, showNotice, getClips: () => clips,
    });
    clips ??= mountClips({session, memberRows, player: byId("player"), request, send, showNotice, setMode, saveSession,
      localHelper: roomLocalHelper.client, recordings});
    recordings.update(state);
    playback.updateSnapshot(state);
    clips.update(state);
    if (firstSnapshot) {
      firstSnapshot = false;
      pendingSocket = null;
      // Each authenticated socket advances the epoch once. Keep the version
      // even if we go offline before the server's /remember reply arrives.
      if (Number.isSafeInteger(session.epoch)) {
        session.epoch++;
        saveSession();
      }
      void rememberSeat(session).then(epoch => {
        if (epoch && ws === socket && !leaving && session.epoch == null) {
          session.epoch = epoch;
          saveSession();
        }
      }).catch(() => {});
      updates.connected();
    }
    brush.updateSnapshot(state);
    laser.updateSnapshot(state);
  };
  ws.onclose = async ({code}) => {
    // While leaving, the server ends this socket with 4001; don't flash the re-entry form.
    if (socket !== ws || leaving) return;
    disconnect();
    if (code === CLOSE_ENDED && session.epoch && !pendingLeave(session)) {
      room.classList.add("disconnected");
      status.textContent = "正在恢复原房间身份…";
      try {
        const next = await recoverMember(request, roomId, session);
        if (socket !== ws || leaving) return;
        // Workers use the token from initialization. Recreate them without clearing this profile's files.
        recordings?.dispose(false);
        recordings = null;
        await clips?.dispose(false);
        clips = null;
        if (socket !== ws || leaving) return;
        session = {...reconnectState(session), ...next};
        saveSession();
        connect();
        return;
      } catch (error) {
        if (socket !== ws || leaving) return;
        if (error.status === 404) code = CLOSE_EXPIRED;
        else if (error.status === 410) code = CLOSE_REPLACED;
        else if (!error.status || error.status >= 500 || error.status === 429) {
          timer = setTimeout(connect, 3000);
          return;
        }
      }
    }
    if ([CLOSE_REPLACED, CLOSE_ENDED, CLOSE_EXPIRED].includes(code)) {
      removeStorage(sessionStorage, storageKey());
      pendingSocket = null;
      // Reloading a displaced page must not silently take the new owner's socket back.
      if (code !== CLOSE_EXPIRED) history.replaceState(null, "", invitationURL() + "&join=1");
      recordings?.dispose(code === CLOSE_EXPIRED);
      recordings = null;
      clips?.dispose(code === CLOSE_EXPIRED);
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
    byId("connection").textContent = code === CLOSE_FULL ? "等待空位" : "正在重连";
    status.textContent = code === CLOSE_FULL ? "房间已满，等待空位后自动重连…" : "连接中断，正在重连…";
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
  void roomLocalHelper.reconnect();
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
    session = await admit(path, {name: byId("name").value,
      [join ? "pass" : "key"]: byId(join ? "pass" : "key").value});
    if (!join) {
      const creationId = new URLSearchParams(location.search).get("createFor");
      if (validID(creationId)) session.creationId = creationId;
      if (creationId && creation) session.createControl = createControl;
    }
    if (!join && keyRequired) writeStorage(localStorage, keyName, byId("key").value);
    byId("pass").value = byId("key").value = byId("roomLink").value = "";
    session.p2p = directChoice.checked && supportsDirect;
    roomId = session.room;
    saveSession();
    history.replaceState(null, "", invitationURL());
    // Leave the form in place until the first authenticated snapshot arrives.
    byId("entryForm").inert = true;
    byId("submit").textContent = "正在进房…";
    connect();
    byId("audioWarning").hidden = await audio;
  } catch (error) {
    entryError(error.message);
  } finally {
    if (!byId("entryForm").inert) byId("submit").disabled = false;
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
byId("queueToggle").onclick = () => setQueue(byId("queue").hidden);
byId("readyButton").onclick = () => byId("roster").click();
byId("memberNetwork").onclick = () => {
  byId("memberDialog").close();
  byId("network").click();
};
byId("roster").onclick = () => byId("memberDialog").showModal();
inviteSeat.onclick = () => byId("inviteButton").click();
byId("shortcuts").onclick = () => byId("shortcutDialog").showModal();
byId("inviteButton").onclick = async () => {
  const current = session;
  if (!current || leaving) return;
  if (!current.pass) {
    byId("inviteButton").disabled = true;
    try {
      const info = await request("/api/rooms/" + encodeURIComponent(current.room) + "/invitation", {
        cache: "no-store", headers: {Authorization: "Bearer " + current.token}, signal: AbortSignal.timeout(8000),
      });
      if (session !== current || leaving) return;
      current.pass = info.pass;
    } catch (error) {
      if (session === current) showNotice(error.message);
      return;
    } finally {
      byId("inviteButton").disabled = false;
    }
  }
  byId("invite").value = new URL(invitationURL(), location.origin).href;
  byId("sharePass").value = session.pass;
  byId("copyResult").textContent = "";
  byId("inviteDialog").showModal();
};
byId("inviteDialog").onclose = () => {
  byId("invite").value = byId("sharePass").value = "";
};
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dismissOnBackdrop(dialog);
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

window.addEventListener("online", () => {
  if (leaving && !byId("leave").disabled) byId("leave").click();
});
byId("leave").onclick = async () => {
  const button = byId("leave");
  button.disabled = true;
  leaving = true;
  stopOfferingSeat();
  // Stop file sharing before waiting for the leave request to reach the server.
  clips?.stop();
  status.textContent = "正在离开房间…";
  clearTimeout(timer);
  room.classList.add("disconnected");
  room.inert = true;
  for (const control of byId("crew").children) if (control !== button) control.inert = true;
  try {
    await leaveSeat(request, session);
  } catch {
    status.textContent = "退出待确认，请检查网络后重试。";
    button.querySelector("span").textContent = "重试退出";
    button.disabled = false;
    return;
  }
  await Promise.race([recordings?.leave(), new Promise(resolve => setTimeout(resolve, 1200))]);
  const old = socket;
  socket = null;
  old?.close();
  if (motionEnabled()) {
    // Keep the last frame on screen until it fades. Resetting the source
    // first would briefly expose the empty upload state during departure.
    document.body.classList.add("departing");
    const transitions = room.getAnimations().map(anim => anim.finished);
    await Promise.race([Promise.allSettled(transitions), new Promise(resolve => setTimeout(resolve, 320))]);
  }
  brush.disconnect();
  laser.disconnect();
  recordings?.dispose();
  playback.clearRoom();
  status.textContent = "正在清理本地缓存…";
  await clips?.dispose();
  removeStorage(sessionStorage, storageKey());
  location.replace(byId("home").href);
};

for (const tab of [byId("createTab"), byId("joinTab")]) {
  tab.onclick = async event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (tab.hasAttribute("aria-current") || byId("submit").disabled) return;
    const form = byId("entryForm");
    byId("submit").disabled = true;
    try {
      if (tab.id === "createTab") keyRequired = (await request("/api/config")).keyRequired;
      // Commit the new URL and form together, including when config is slow or fails.
      const top = form.getBoundingClientRect().top;
      roomId = null;
      history.replaceState(null, "", tab.href);
      showEntry();
      if (motionEnabled()) {
        const dy = top - form.getBoundingClientRect().top;
        form.animate([{opacity:.48, transform:`translateY(${dy}px)`},
          {opacity:1, transform:"none"}], {duration:310, easing:"ease-out"});
      }
    } catch {
      entryError("无法连接复盘房服务，请刷新重试");
    } finally {
      byId("submit").disabled = false;
    }
  };
}

const roomLocalHelper = mountRoomLocalHelperUI();
const updates = mountRoomUpdates({
  getSession: () => leaving ? null : session,
  getClips: () => clips,
  loadSession, playback, request, setQueue, showNotice, helper: roomLocalHelper.client,
});

if (location.pathname.startsWith("/review/") || location.hostname === "112.126.89.38") {
  byId("createTab").href = byId("home").href = "/review/";
  byId("joinTab").href = "/review/?join=1";
  for (const el of [document.querySelector(".brand"), byId("portal")]) {
    if (el) el.href = "/landing.html";
  }
  if (byId("back")) byId("back").href = "/";
}

const handoffCode = hashParams.get("handoff") || "";
const viewer = hashParams.get("viewer");
const bound = hashParams.get("bound");
const member = params.get("seat");
const separate = params.get("join") === "1";
const inherited = !!window.opener && performance.getEntriesByType("navigation")[0]?.type === "navigate";
if (viewer || bound || handoffCode || separate || authorization || inherited || member && session?.member !== member) {
  session = null;
  if (roomId) removeStorage(sessionStorage, storageKey());
}

function resumeRoom(next) {
  session = next;
  saveSession();
  history.replaceState(null, "", invitationURL());
  void roomLocalHelper.reconnect();
  document.body.classList.remove("lobby");
  connect();
  byId("player").play().then(
    () => { byId("audioWarning").hidden = true; },
    () => { byId("audioWarning").hidden = false; }
  );
}

async function restore(seat) {
  const next = await recoverMember(request, roomId, seat);
  if (authorization && next.member === member) {
    next.creationId = params.get("authorizeFor");
    next.createControl = createControl;
  }
  return {...next, p2p:supportsDirect && directChoice.checked};
}

function offerReturn(choices) {
  const list = byId("recoverSeat");
  list.hidden = false;
  byId("entryHint").textContent = authorization
    ? "确认后，本地选片页可使用此身份上传。若该身份正在观看，本页将接替原页面。"
    : "选择要恢复的成员，或填写下方表单以新成员身份加入。";
  for (const seat of choices) {
    const button = document.createElement("button");
    button.type = "button";
    const action = authorization ? "确认并授权选片" : "返回房间";
    button.textContent = action + " · " + seat.name + " · " + seat.member.slice(-6);
    button.onclick = async () => {
      const form = byId("entryForm");
      if (form.inert || byId("submit").disabled) return;
      form.inert = true;
      try {
        resumeRoom(await restore(seat));
      } catch (error) {
        form.inert = false;
        entryError(error.message);
      }
    };
    list.append(button);
  }
}

async function returnToRoom() {
  if (authorization && (!member || !validID(params.get("authorizeFor")) || !validID(createControl) || viewer || bound)) {
    throw Error("请从本地选片重新选择要授权的成员。");
  }
  if (bound) {
    await roomLocalHelper.reconnect();
    const joined = await roomLocalHelper.client.recordings.enterBoundRoom({
      origin: location.origin, basePath: location.pathname.startsWith("/review/") ? "/review" : "",
      roomId, generation: Number(bound), control:hashParams.get("control") || undefined,
    });
    if (joined.room !== roomId || !joined.token || !joined.member) throw Error("请重新进房");
    return {session:{...joined, p2p:supportsDirect}};
  }
  let members;
  try {
    members = await profileMembers(request, roomId);
  } catch (error) {
    if (error.status !== 404 || error.api || authorization) throw error;
    return {session:viewer ? await returnToViewer(roomId, viewer, member) : await returnFromInvitation(roomId, member)};
  }
  let requested = member;
  if (viewer) requested = (await returnToViewer(roomId, viewer, member, true)).member;
  const {selected,choices} = returnPlan(members, requested);
  if (!selected) {
    if (requested) throw Error("无法验证指定的房间身份，请从原浏览器返回。");
    return {choices};
  }
  if (authorization) return {choices:[selected]};
  return {session:await restore(selected)};
}

let returnError = "", choices;
if (session && pendingLeave(session)) {
  const pending = session;
  session = null;
  removeStorage(sessionStorage, storageKey());
  try {
    await leaveSeat(request,pending);
    returnError = "已退出原身份。";
  } catch {
    returnError = "退出待确认，请检查网络后刷新重试。";
  }
} else if (!session && roomId && !handoffCode && (!separate || viewer || bound)) {
  byId("entry").hidden = true;
  status.textContent = "正在返回复盘房…";
  try {
    ({session, choices} = await returnToRoom());
  } catch (error) {
    returnError = error.message;
    if (viewer || bound || authorization) {
      params.set("join", "1");
      history.replaceState(null, "", location.pathname + "?" + params);
    }
  }
}
if (session) {
  resumeRoom(session);
} else if (roomId && handoffCode) {
  void roomLocalHelper.reconnect();
  status.textContent = "正在进入复盘房…";
  try {
    session = await request(`/api/rooms/${encodeURIComponent(roomId)}/handoff`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: handoffCode, attempt: hashParams.get("attempt")}),
    });
    session.p2p = supportsDirect;
    roomId = session.room;
    resumeRoom(session);
  } catch (error) {
    showEntry(error.message);
  }
} else {
  try {
    if (!joining()) keyRequired = (await request("/api/config")).keyRequired;
    showEntry(returnError);
    if (choices) offerReturn(choices);
  } catch {
    status.textContent = "无法连接复盘房服务，请刷新重试";
  }
}
