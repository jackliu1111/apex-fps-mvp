import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {autoToggleView, connectDesktopSharing, invitationTarget, resolveTargetPrefill} from '../desktop-sharing.mjs';
import {createRoomForSelection} from '../desktop-room-create.mjs';
import {sameDestination} from '../recording-delivery.mjs';

const site = 'https://review.fpslocalcut.top';
const local = 'http://127.0.0.1:18811';
const roomId = 'MZ8-7WAF_8devgRE';
const pass = 'X9kP2mQ7';
const name = '小林';
const invite = url => '队友的复盘邀请\n' + url + '?room=' + roomId + '\n房间口令：' + pass;

test('助手只从已知复盘房或隔离的本机服务接收邀请，保留部署路径', () => {
  assert.deepEqual(invitationTarget(invite(site + '/'), ' 小林 ', site),
    {origin: site, basePath: '', roomId, name, pass});
  assert.deepEqual(invitationTarget(invite('https://112.126.89.38/review/'), name, site),
    {origin: 'https://112.126.89.38', basePath: '/review', roomId, name, pass});
  assert.deepEqual(invitationTarget(invite(local + '/review/'), name, local),
    {origin: local, basePath: '/review', roomId, name, pass});
  assert.deepEqual(invitationTarget('#' + roomId + ' ' + pass, name, local),
    {origin: local, basePath: '', roomId, name, pass});
  for (const url of [local + '/', 'https://example.org/', 'ftp://example.org/',
    'http://review.fpslocalcut.top/', site + '/another/', 'https://name@review.fpslocalcut.top/']) {
    assert.throws(() => invitationTarget(invite(url), name, site), /检查复盘房/);
  }
  assert.throws(() => invitationTarget(invite(site + '/'), name, local), /检查复盘房/);
  assert.throws(() => invitationTarget(invite(site + '/') + '\n' + invite(site + '/'), name, site), /检查复盘房/);
  assert.throws(() => invitationTarget(roomId, name, local), /口令/);
  assert.throws(() => invitationTarget(invite(site + '/'), ' ', site), /昵称/);
});

test('同名房号在不同服务或部署路径之间不能复用进度', () => {
  const room = {origin: local, roomId};
  assert(sameDestination({...room, name}, {...room, basePath: ''}));
  assert(!sameDestination(room, {...room, origin: site}));
  assert(!sameDestination(room, {...room, basePath: '/review'}));
  assert(!sameDestination(room, {...room, roomId: roomId.toLowerCase()}));
  assert(!sameDestination(undefined, undefined));
});

test('手动上传按录像版本保留各自去向，切换自动绑定不会挪动在途的手选', async () => {
  const {createDesktopDestinations} = await import('../desktop-sharing.mjs');
  const routing = createDesktopDestinations();
  const first = {id:'d1', recordingId:'a', watchRevision:8, origin:local, basePath:'', roomId:'first', state:'uploading'};
  const second = {...first, id:'d2', recordingId:'b', roomId:'second', state:'queued'};
  const completed = {...first, id:'old', roomId:'unrelated', state:'complete'};
  routing.accept(first);
  routing.accept(second);
  const input = [first, second, completed];
  assert.deepEqual(routing.collect(input, null), [first, second]);
  assert.equal(routing.target('a',8).roomId, 'first');
  assert.equal(routing.target('b',8).roomId, 'second');
  assert.equal(routing.target('a',9), null);
  const binding = {active:true, origin:local, roomId:'third'};
  const received = {...second, state:'complete'};
  assert.deepEqual(routing.collect([first,received],binding),[first]);
  assert.equal(routing.target('a',8).roomId, 'first');
  assert.equal(routing.target('b',8).roomId, 'third');
  assert.deepEqual(routing.collect([{...first,state:'complete'},received],binding),[]);
  assert.equal(routing.target('a',8).roomId, 'third');
  routing.collect([first,received],null);
  assert.equal(routing.target('a',8).roomId, 'first');
  assert.equal(routing.target('b',8), null);
});

test('常驻自动上传开关文案区分未开启、连接中与运行中，并注明点击停止语义', () => {
  assert.deepEqual(autoToggleView(null), {
    active: false,
    connecting: false,
    text: '自动上传',
    title: '绑定复盘房并开启自动上传',
    ariaLabel: '绑定复盘房并开启自动上传',
  });
  assert.equal(autoToggleView({active: false}, roomId).title, '开启自动上传到房间 #' + roomId);
  assert.deepEqual(autoToggleView({active: true, roomId, stage: 'connecting'}), {
    active: true,
    connecting: true,
    text: '自动上传连接中',
    title: `自动上传连接中（#${roomId}），点击停止`,
    ariaLabel: `自动上传连接中（#${roomId}），点击停止`,
  });
  assert.deepEqual(autoToggleView({active: true, roomId}), {
    active: true,
    connecting: false,
    text: '自动上传中',
    title: `自动上传中（#${roomId}），点击停止`,
    ariaLabel: `自动上传中（#${roomId}），点击停止`,
  });
});

test('带 ?room= 跳主站时仅在已绑定同一房间免口令，未绑定时预填房号并提示输入一次口令', () => {
  assert.deepEqual(resolveTargetPrefill(null, null), {value: '', hint: '', usingBound: false, roomId: null});
  const unbound = resolveTargetPrefill(null, roomId);
  assert.equal(unbound.usingBound, false);
  assert.equal(unbound.value, '#' + roomId + ' ');
  assert.match(unbound.hint, /口令/);
  const matched = resolveTargetPrefill({active: true, roomId}, roomId);
  assert.equal(matched.usingBound, true);
  assert.equal(matched.value, '#' + roomId);
  const different = resolveTargetPrefill({active: true, roomId: 'OTHER_ROOM_12345'}, roomId);
  assert.equal(different.usingBound, false);
  assert.equal(different.value, '#' + roomId + ' ');
  assert.match(different.hint, /口令/);
});

test('投递身份按来源、房号和观看席位匹配，多个同名成员时不猜测', async () => {
  const {viewerFor} = await import('../desktop-sharing.mjs');
  const a = {origin:local, roomId, member:'a',viewerId:'first',name};
  const b = {...a, member:'b',viewerId:'second'};
  const state = {viewers:[a,b]};
  assert.equal(viewerFor(state,a,'b'), b);
  assert.equal(viewerFor(state,a), null);
  assert.equal(viewerFor(state,{...a,origin:site},'a'), null);
  assert.equal(viewerFor(state,{...a,basePath:'/review'},'a'), null);
  assert.equal(viewerFor(state,{...a,roomId:'other'},'a'), null);
  assert.equal(viewerFor({viewers:[a]},a,'b'), null);
  assert.equal(viewerFor({viewers:[a]}), a);
  const active = {...a, active:true, viewers:[a,b]};
  assert.equal(viewerFor(active, a), null);
  assert.equal(viewerFor(active, a, 'b'), b);
  assert.equal(viewerFor({...active, viewers:[b]}, a, 'a'), null);
  assert.equal(viewerFor({...active, member:undefined, viewers:[b]}, a, 'b'), b);
});

test('手动上传与回房使用本页成员，自动上传只由原成员控制', async () => {
  const {desktopIdentity} = await import('../desktop-sharing.mjs');
  const a = {origin:local, roomId, member:'a', viewerId:'one', name};
  const b = {...a, member:'b', viewerId:'two'};
  const c = {...b, roomId:'second', viewerId:'other-room'};
  const state = {...a, active:true, viewers:[a,b,c]};
  const own = desktopIdentity(state,a,'a');
  assert.equal(own.viewer, a);
  assert.equal(own.foreign, false);
  for (const person of [b,c]) {
    const identity = desktopIdentity(state, person, person.member);
    assert.equal(identity.viewer, person);
    assert.equal(identity.foreign, true);
    assert.equal(identity.inviteOnly, false);
  }
  const direct = desktopIdentity(state);
  assert.equal(direct.viewer, null);
  assert.equal(direct.foreign, true);
  assert.deepEqual(direct.choices, [a,b,c]);
  const offline = desktopIdentity({...state,viewers:[a]}, b, b.member);
  assert.equal(offline.viewer, null);
  assert.equal(offline.foreign, true);
});

test('纯邀请绑定用于原入口，不能接管带明确身份的选片页', async () => {
  const {desktopIdentity} = await import('../desktop-sharing.mjs');
  const state = {origin:local, roomId, name, active:true, viewers:[]};
  assert.equal(desktopIdentity(state).inviteOnly, true);
  assert.equal(desktopIdentity(state,state,'member-a').inviteOnly, false);
  const page = {origin:local, roomId, member:'a', viewerId:'one', name};
  state.viewers.push(page);
  const current = desktopIdentity(state, page, 'a');
  assert.equal(current.viewer, page);
  assert.equal(current.foreign, true);
  assert.equal(current.inviteOnly, false);
});

test('历史身份只供回房，不能作为在线授权或覆盖其他房间的同名成员', async () => {
  const {roomChoices, desktopIdentity} = await import('../desktop-sharing.mjs');
  const person = {origin:local, roomId, name, member:'first'};
  const live = {...person, viewerId:'current'};
  const other = {...person, member:'second'};
  const remote = {...person, origin:site};
  const state = {viewers:[live],recentRooms:[person,other,remote]};
  assert.deepEqual(roomChoices(state,person),[live,other]);
  assert.deepEqual(roomChoices(state),[live,other,remote]);
  assert.equal(desktopIdentity(state,other,'second').viewer,null);
  assert.equal(desktopIdentity(state,person,'first').viewer,live);
  assert.equal(desktopIdentity({recentRooms:[person]}).viewer,null);
});

test('助手正在申请授权时，界面不能再启动其他绑定', () => {
  const view = autoToggleView({stage:'connecting',active:false});
  assert.equal(view.connecting,true);
  assert.equal(view.active,false);
  assert.match(view.text,/连接中/);
});

function makeDomNode(extra = {}) {
  const listeners = new Map();
  return {
    hidden: false,
    disabled: false,
    readOnly: false,
    value: '',
    textContent: '',
    title: '',
    dataset: {},
    attributes: new Map(),
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    removeAttribute(k) { this.attributes.delete(k); if (k === 'href') delete this.href; },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      opts?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(fn), {once: true});
    },
    dispatch(type, event = {}) {
      event.preventDefault ??= () => {};
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    focus() {},
    select() {},
    setSelectionRange() {},
    ...extra,
  };
}

function setupDesktopSharingHarness(context, {capabilities, statusResponse}) {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevWin = globalThis.window;
  const prevOpt = globalThis.Option;

  const invite = makeDomNode();
  const nickname = makeDomNode();
  const hint = makeDomNode();
  const errorBox = makeDomNode();
  const submitBtn = makeDomNode();
  const createBtn = makeDomNode();
  const picker = makeDomNode({
    parentElement: {hidden: false},
    options: [],
    selectedIndex: 0,
    replaceChildren(...items) { this.options = items; },
  });
  const form = makeDomNode({
    querySelector(sel) {
      return {
        textarea: invite,
        input: nickname,
        '.desktop-target-hint': hint,
        '[role=alert]': errorBox,
        '[type=submit]': submitBtn,
        '#desktop-create-room': createBtn,
        '#desktop-target-identity': picker,
      }[sel];
    },
  });
  const heading = makeDomNode();
  const cancelBtn = makeDomNode();
  const dialog = makeDomNode({
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector(sel) {
      return {form, strong: heading, '[type=button]': cancelBtn}[sel];
    },
  });
  const elements = {
    'desktop-target-dialog': dialog,
    'desktop-room-toggle': makeDomNode(),
    'desktop-room-status': makeDomNode(),
    'desktop-binding-detail': makeDomNode(),
    'desktop-auto': makeDomNode(),
    'desktop-switch': makeDomNode(),
    'desktop-room': makeDomNode(),
    'desktop-room-copy': makeDomNode(),
    'desktop-identity': makeDomNode({options: [], selectedIndex: 0, replaceChildren(...items) { this.options = items; }}),
    'desktop-member': makeDomNode(),
  };

  const openedUrls = [];
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  globalThis.document = {getElementById: id => elements[id]};
  globalThis.location = new URL('http://127.0.0.1:8793/');
  globalThis.window = {
    open() {
      return {
        opener: {},
        location: { replace(href) { openedUrls.push(href); } },
      };
    },
  };
  context.after(() => {
    if (prevDoc !== undefined) globalThis.document = prevDoc; else delete globalThis.document;
    if (prevLoc !== undefined) globalThis.location = prevLoc; else delete globalThis.location;
    if (prevWin !== undefined) globalThis.window = prevWin; else delete globalThis.window;
    if (prevOpt !== undefined) globalThis.Option = prevOpt; else delete globalThis.Option;
  });

  const client = {
    getState: () => ({origin: 'http://127.0.0.1:18793', token: 'tok', addr: '127.0.0.1:18793', capabilities}),
    recordings: {
      staging: {deliveries: async () => ({jobs: [], saved: []})},
      autoUpload: {status: async () => statusResponse()},
    },
  };
  return {elements, dialog, form, errorBox, openedUrls, client};
}

test('desktop-sharing reuses roomBasePath instead of duplicating hardcoded single-origin IP', async () => {
  const source = await readFile(new URL('../desktop-sharing.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /112\.126\.89\.38/);
});

test('requestTarget handles null binding without crashing when submitting a known room without viewerId', async (context) => {
  let state = {
    active: false,
    viewers: [],
    recentRooms: [{origin: site, basePath: '', roomId, member: 'm1', name}],
  };
  const {form, errorBox, openedUrls, client} = setupDesktopSharingHarness(context, {
    capabilities: ['auto-upload', 'room-events'],
    statusResponse: () => state,
  });
  const sharing = connectDesktopSharing({client, MB: {}, notice() {}, update() {}});
  context.after(() => sharing.dispose());

  const controller = new AbortController();
  const uploadPromise = sharing.upload({signal: controller.signal, clips: []});
  await new Promise(r => setImmediate(r));

  // Submitting known recent room (no viewerId, binding is null) must route to confirmRoom instead of throwing TypeError
  form.dispatch('submit');
  await new Promise(r => setImmediate(r));
  assert.equal(errorBox.textContent, '');
  assert.equal(openedUrls.length, 1);
  assert.match(openedUrls[0], /^https:\/\/review\.fpslocalcut\.top\/\?room=MZ8-7WAF_8devgRE&seat=m1&authorizeFor=/);

  controller.abort();
  await assert.rejects(() => uploadPromise, err => err?.name === 'AbortError');

  // Non-confirmable known room (missing member, binding is null) shows user-facing error instead of TypeError
  state = {
    active: false,
    viewers: [],
    recentRooms: [{origin: site, basePath: '', roomId, name}],
  };
  const controller2 = new AbortController();
  const uploadPromise2 = sharing.upload({signal: controller2.signal, clips: []});
  await new Promise(r => setImmediate(r));
  form.dispatch('submit');
  await new Promise(r => setImmediate(r));
  assert.doesNotMatch(errorBox.textContent, /Cannot read properties of null|generation/i);
  assert.ok(errorBox.textContent.length > 0, 'expected a clear user-facing error message');
  controller2.abort();
  await assert.rejects(() => uploadPromise2, err => err?.name === 'AbortError');
});

test('desktop-sharing and desktop-room-create reject javascript:, data:, and credentialed room origins', async (context) => {
  const maliciousOrigins = [
    'javascript:alert(1)//',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@review.fpslocalcut.top',
  ];

  for (const badOrigin of maliciousOrigins) {
    const {elements, openedUrls, client} = setupDesktopSharingHarness(context, {
      capabilities: ['auto-upload', 'room-events'],
      statusResponse: () => ({
        active: true,
        generation: 1,
        origin: badOrigin,
        basePath: '',
        roomId,
        name,
        viewers: [],
      }),
    });
    const sharing = connectDesktopSharing({client, MB: {}, notice() {}, update() {}});
    context.after(() => sharing.dispose());
    await new Promise(r => setImmediate(r));
    assert.equal(elements['desktop-room'].hidden, true, `link must stay hidden for ${badOrigin}`);
    assert.equal(elements['desktop-room'].href, undefined, `href must not be set for ${badOrigin}`);
    sharing.dispose();

    await assert.rejects(
      () => createRoomForSelection({
        client,
        signal: AbortSignal.timeout(200),
        existing: {origin: badOrigin, basePath: '', roomId, member: 'm1'},
      }),
      /地址无效|检查/,
    );
    assert.equal(openedUrls.length, 0, `must not open tab for ${badOrigin}`);
  }
});
