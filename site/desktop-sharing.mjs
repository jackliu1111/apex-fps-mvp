import {createRoomForSelection} from './desktop-room-create.mjs';
import {dismissOnBackdrop} from './ui-feedback.mjs';
import {parseRoomInvitation, resolveReviewRoomOrigin} from './review-room-links.mjs';
import {activeDelivery, observeDeliveries, sameDestination, uploadSelections} from './recording-delivery.mjs';
import {ensureRecordingWatch} from './recording-client.mjs';

const nicknameKey = 'apex-local-cut.helper-nickname';
const destination = ({origin, basePath = '', roomId}) => ({origin, basePath, roomId});
const SINGLE_ORIGIN_REVIEW = 'https://112.126.89.38';

function buildSafeRoomUrl(origin, basePath = '') {
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return null;
  }
  if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
      parsedOrigin.username || parsedOrigin.password) {
    return null;
  }
  if (basePath && (typeof basePath !== 'string' || !basePath.startsWith('/') || basePath.startsWith('//'))) {
    return null;
  }
  const cleanBase = basePath ? basePath.replace(/\/+$/, '') : '';
  try {
    const url = new URL((cleanBase || '') + '/', parsedOrigin.origin);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username || url.password || url.origin !== parsedOrigin.origin) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

// A second manual send may have a different room while the first is still
// transferring. Keep only the destination, never an invitation or a token.
export function createDesktopDestinations() {
  const manual = new Map(), pending = new Map();
  const key = (id, revision) => revision + ':' + id;
  let automatic = null;
  function target(id, revision) {
    const source = key(id, revision);
    return pending.get(source) || manual.get(source) || automatic;
  }
  return {
    target,
    accept(job) {
      manual.set(key(job.recordingId, job.watchRevision), destination(job));
    },
    collect(jobs, binding) {
      automatic = binding?.active ? destination(binding) : null;
      pending.clear();
      for (const job of jobs) {
        if (!activeDelivery(job)) continue;
        const source = key(job.recordingId, job.watchRevision);
        if (!pending.has(source) || sameDestination(job, manual.get(source))) {
          pending.set(source, destination(job));
        }
      }
      // After a new binding only still-active transfers keep the old address.
      if (automatic) {
        for (const source of manual.keys()) {
          if (!sameDestination(manual.get(source), pending.get(source))) manual.delete(source);
        }
      }
      return jobs.filter(job => sameDestination(job, target(job.recordingId, job.watchRevision)));
    },
  };
}

export function invitationTarget(text, name, expectedOrigin) {
  const raw = text.trim();
  const nickname = name.trim();
  if (!nickname || Array.from(nickname).length > 32) throw new Error('请输入昵称');
  if (/^#[\w-]{8,32}$/.test(raw)) throw new Error('请在房号后加一个空格，再输入房间口令');
  const pair = raw.match(/^#?([\w-]{8,32})[\s，,]+(?:房间)?(?:口令[：:\s]*)?([2-9A-HJ-NP-Za-km-z]{4,32})$/);
  const parsed = parseRoomInvitation(pair?.[1] || raw, expectedOrigin);
  const links = raw.match(/https?:\/\/\S+/gi) || [];
  if (!parsed || links.length > 1) throw new Error('请检查复盘房邀请或房号');
  const url = links.length ? new URL(links[0]) : null;
  if (url && (url.username || url.password || !['/', '/review', '/review/'].includes(url.pathname) ||
      url.searchParams.getAll('room').length !== 1 || url.origin !== parsed.origin)) {
    throw new Error('请检查复盘房邀请或房号');
  }
  const pass = pair?.[2] || parsed.pass;
  if (!pass) throw new Error('请一并粘贴房间口令');
  const basePath = url?.pathname.startsWith('/review') || parsed.origin === SINGLE_ORIGIN_REVIEW ? '/review' : '';
  return {origin: parsed.origin, basePath, roomId: parsed.room, pass, name: nickname};
}

export function resolveTargetPrefill(bound, prefillRoomId = null) {
  if (bound?.active && (!prefillRoomId || bound.roomId === prefillRoomId)) {
    return {
      value: '#' + bound.roomId,
      hint: prefillRoomId ? `已绑定当前房间 #${bound.roomId}，可直接免口令发送` : '',
      usingBound: true,
      roomId: bound.roomId,
    };
  }
  if (prefillRoomId) {
    return {
      value: '#' + prefillRoomId + ' ',
      hint: `目标房间：#${prefillRoomId}，请输入一次房间口令（或粘贴完整邀请）`,
      usingBound: false,
      roomId: prefillRoomId,
    };
  }
  return { value: '', hint: '', usingBound: false, roomId: null };
}

export function autoToggleView(binding, roomId = null) {
  if (!binding?.active && binding?.stage === 'connecting') {
    const text = '自动上传连接中';
    return {active:false, connecting:true, text, title:text, ariaLabel:text};
  }
  if (binding?.active) {
    const connecting = binding.stage === 'connecting';
    const text = connecting ? '自动上传连接中' : '自动上传中';
    const suffix = binding.roomId ? `（#${binding.roomId}）` : '';
    const title = `${text}${suffix}，点击停止`;
    return { active: true, connecting, text, title, ariaLabel: title };
  }
  const title = roomId ? `开启自动上传到房间 #${roomId}` : '绑定复盘房并开启自动上传';
  return { active: false, connecting: false, text: '自动上传', title, ariaLabel: title };
}

export function viewerFor(state, address, member) {
  const matches = (state?.viewers || []).filter(viewer =>
    (!address || sameDestination(viewer, address)) && (!member || viewer.member === member));
  return matches.length === 1 ? matches[0] : null;
}

export function roomChoices(state, source) {
  const viewers = state?.viewers || [];
  const recent = (state?.recentRooms || []).filter(r =>
    !viewers.some(v => sameDestination(v,r) && v.member === r.member));
  return [...viewers, ...recent].filter(v => !source || sameDestination(v,source));
}

// A page owns its selected member. An auto-upload binding belongs to the
// helper and can never change that choice, even inside the same room.
export function desktopIdentity(state, source, member) {
  const choices = (state?.viewers || []).filter(v => !source || sameDestination(v, source));
  const viewer = viewerFor(state, source, member);
  const binding = state?.active ? state : null;
  const matchesBinding = binding && sameDestination(binding, viewer) && binding.member === viewer.member;
  const inviteOnly = binding && !binding.member && !member && !source && !choices.length;
  const foreign = Boolean(binding && !matchesBinding && !inviteOnly);
  return {viewer, choices, inviteOnly, foreign};
}

// Resolve whether top-level upload can proceed directly without opening the room
// dialog: either a single verified live seat or an active invite-only binding.
export function resolveDirectUploadTarget(state, {source = null, member = null, proof, secure = false} = {}) {
  if (!state) return null;
  const getProof = typeof proof === 'function' ? proof : () => undefined;
  const needsProof = v => Boolean(secure && v?.member && (!v.viewerId || !getProof(v)));
  const identity = desktopIdentity(state, source, member);
  if (identity.viewer && identity.viewer.viewerId && !needsProof(identity.viewer)) {
    const viewer = identity.viewer;
    if (!buildSafeRoomUrl(viewer.origin, viewer.basePath)) return null;
    return {
      ...destination(viewer),
      name: viewer.name,
      viewerId: viewer.viewerId,
      member: viewer.member,
      control: getProof(viewer),
    };
  }
  if (identity.inviteOnly && state.active && state.generation != null && (!secure || getProof(state))) {
    if (!buildSafeRoomUrl(state.origin, state.basePath)) return null;
    return {
      ...destination(state),
      name: state.name,
      bindingGeneration: state.generation,
      control: getProof(state),
    };
  }
  return null;
}

function displayMember(person, state) {
  const duplicate = roomChoices(state, person).some(v => v.name === person.name &&
    sameDestination(v, person) && v.member !== person.member);
  return duplicate && person.member ? person.name + ' · ' + person.member.slice(-6) : person.name;
}

function identityOptions(select, state, choices, viewer, placeholder) {
  const options = choices.map(item => displayMember(item, state) + ' · 房间号：' + item.roomId + (item.viewerId ? '' : ' · 待恢复'));
  const labels = [placeholder, ...options];
  if (select.options.length !== labels.length || labels.some((label, i) => select.options[i].text !== label)) {
    select.replaceChildren(...labels.map((label, index) => new Option(label, String(index))));
    select.options[0].disabled = true;
  }
  select.selectedIndex = choices.indexOf(viewer) + 1;
}

function requestTarget({dialog, client, selectViewer, source, member, proof}, automatic, signal, bound, replacing = false, chooseOther = false) {
  const prefillRoomId = chooseOther ? null : source?.roomId;
  const identity = desktopIdentity(bound, source, member);
  const binding = identity.inviteOnly ? bound : null;
  const choices = roomChoices(bound, source);
  let known = replacing || chooseOther ? null : identity.viewer || binding || choices.find(v => v.member === member)
    || (!member && choices.length === 1 ? choices[0] : null);
  const secure = client.getState().capabilities.includes('room-identity');
  const needsProof = v => secure && v?.member && (!v.viewerId || !proof(v));
  if (dialog.open) throw new Error('请先完成当前房间选择');
  signal.throwIfAborted();
  const form = dialog.querySelector('form');
  const invite = form.querySelector('textarea');
  const nickname = form.querySelector('input');
  const hint = form.querySelector('.desktop-target-hint');
  const error = form.querySelector('[role=alert]');
  const scope = new AbortController();
  dialog.querySelector('strong').textContent = replacing ? '切换自动上传房间' : automatic ? '绑定复盘房' : '上传到房间';
  const submit = form.querySelector('[type=submit]');
  const create = form.querySelector('#desktop-create-room');
  create.textContent = automatic ? '创建复盘房并开启自动上传' : '创建复盘房并上传';
  submit.textContent = automatic ? '开启自动上传' : '上传选片';
  error.textContent = '';
  const prefill = resolveTargetPrefill(replacing || chooseOther ? null : binding, prefillRoomId);
  const picker = form.querySelector('#desktop-target-identity');
  const needsChoice = !member && choices.length > (replacing ? 0 : 1);
  picker.parentElement.hidden = !needsChoice;
  if (needsChoice) identityOptions(picker, bound, choices, known, '请选择房间和成员，或粘贴邀请');
  let suggestion = known ? '#' + known.roomId : '';
  invite.value = suggestion || prefill.value;
  let remembered = '';
  if (!member && !choices.length) {
    try { remembered = localStorage.getItem(nicknameKey) || ''; } catch {}
  }
  const useKnown = () => Boolean(known && invite.value.trim() === suggestion);
  const showIdentity = () => {
    const selected = useKnown();
    if (selected) nickname.value = known.name;
    else if (nickname.readOnly) nickname.value = remembered;
    nickname.readOnly = selected;
    error.textContent = '';
    hint.textContent = selected ? '将以「' + displayMember(known, bound) + '」的身份' + (automatic ? '开启自动上传' : '上传选片') +
      '。粘贴其他邀请可更换房间。' : prefill.hint || '粘贴完整邀请，或输入房号、空格和房间口令。';
    submit.textContent = selected && needsProof(known) ? '前往复盘房确认身份' : automatic ? '开启自动上传' : '上传选片';
    if (replacing) {
      hint.textContent = '当前为「' + bound.name + '」上传至 ' + bound.roomId + '。新房间确认成功后才切换，未完成的自动上传会停止。';
      if (!selected || !needsProof(known)) submit.textContent = '确认切换到新房间';
    }
    if (automatic) hint.textContent += '开启后新录制或新复制进监听目录的录像会自动上传，已有录像需手动上传。';
    hint.hidden = false;
  };
  nickname.value = remembered;
  showIdentity();
  function setCreating(creating) {
    for (const element of [nickname, invite, picker, submit, create]) element.disabled = creating;
  }
  return new Promise((resolve, reject) => {
    const close = target => {
      setCreating(false);
      scope.abort();
      invite.value = '';
      if (hint) { hint.textContent = ''; hint.hidden = true; }
      dialog.close();
      if (target) resolve(target);
      else reject(new DOMException('已取消', 'AbortError'));
    };
    const opts = {signal: scope.signal};
    async function confirmRoom(existing) {
      if (create.disabled) return;
      setCreating(true);
      error.textContent = '';
      hint.textContent = (existing ? '请在复盘房确认身份' : '请在新标签页创建房间') + '，完成后将自动' + (automatic ? '开启自动上传。' : '上传选片。');
      try {
        const viewer = await createRoomForSelection({client, signal:scope.signal, existing});
        if (scope.signal.aborted) return;
        if (!replacing) selectViewer(viewer);
        close({...destination(viewer), name:viewer.name, member:viewer.member, viewerId:viewer.viewerId, control:viewer.control});
      } catch (e) {
        if (scope.signal.aborted) return;
        setCreating(false);
        showIdentity();
        error.textContent = e.message;
      }
    }
    create.addEventListener('click', () => confirmRoom(), opts);
    picker.addEventListener('change', () => {
      known = choices[picker.selectedIndex - 1];
      if (!known) return;
      suggestion = '#' + known.roomId;
      invite.value = suggestion;
      showIdentity();
    }, opts);
    invite.addEventListener('input', () => {
      if (needsChoice && !useKnown()) picker.selectedIndex = 0;
      showIdentity();
    }, opts);
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); }, opts);
    dismissOnBackdrop(dialog, () => close(), opts);
    dialog.querySelector('[type=button]').addEventListener('click', () => close(), opts);
    signal.addEventListener('abort', () => close(), opts);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (create.disabled) return;
      try {
        let target;
        if (useKnown()) {
          if (needsProof(known)) return void confirmRoom(known);
          if (!known.viewerId) {
            if (binding?.generation != null && known === binding) {
              target = {...destination(known), name: known.name, bindingGeneration: binding.generation, control: proof(known)};
            } else if (known.origin && known.roomId && known.member) {
              return void confirmRoom(known);
            } else {
              throw new Error('当前房间绑定已失效，请粘贴完整邀请或重新创建房间');
            }
          } else {
            if (!replacing) selectViewer(known);
            target = {...destination(known), name: known.name, viewerId: known.viewerId, member: known.member, control: proof(known)};
          }
        } else {
          target = invitationTarget(invite.value, nickname.value, resolveReviewRoomOrigin(location.hostname, location.search));
          if (source && source.origin === target.origin && target.roomId === source.roomId && !invite.value.includes('://')) {
            target.basePath = source.basePath;
          }
        }
        if (target.pass) {
          if (secure) target.control = crypto.randomUUID();
          try { localStorage.setItem(nicknameKey, target.name); } catch {}
        }
        close(target);
      } catch (e) { error.textContent = e.message; }
    }, opts);
    dialog.showModal();
    invite.focus();
    if (known) invite.select();
    else if (prefill.value) invite.setSelectionRange(prefill.value.length, prefill.value.length);
  });
}

export function connectDesktopSharing({client, MB, notice, update, helperOrigin, roomId = null, launchControl, onConnectionError}) {
  const dialog = document.getElementById('desktop-target-dialog');
  const toggle = document.getElementById('desktop-room-toggle');
  const status = document.getElementById('desktop-room-status');
  const detail = document.getElementById('desktop-binding-detail');
  const automatic = document.getElementById('desktop-auto');
  const change = document.getElementById('desktop-switch');
  const uploadOther = document.getElementById('desktop-upload-other');
  const link = document.getElementById('desktop-room');
  const copy = document.getElementById('desktop-room-copy');
  const controller = new AbortController();
  const {signal} = controller;
  const auto = client.recordings.autoUpload;
  const params = new URLSearchParams(location.search);
  const origin = resolveReviewRoomOrigin(location.hostname, location.search);
  const source = roomId ? {roomId, origin, basePath:
    origin === SINGLE_ORIGIN_REVIEW || params.get('roomPath') === '/review' ? '/review' : ''} : null;
  const seat = source && params.get('seat');
  const secure = client.getState().capabilities.includes('room-identity');
  let permission = launchControl && seat ? {...source, member:seat, control:launchControl} : null;
  let started;
  function ownsBinding(person) {
    if (!person?.active || !started?.control || started.generation !== person.generation) return false;
    if (!pageMember()) return !started.operator;
    const operator = started.operator || person;
    return pageMember() === operator.member && sameDestination(pageAddress(), operator);
  }
  function proof(person) {
    if (ownsBinding(person)) return started.control;
    if (!sameDestination(permission, person) || permission.member !== person.member) return;
    if (person.viewerId && permission.viewerId && person.viewerId !== permission.viewerId) return;
    return permission.control;
  }
  const picker = document.getElementById('desktop-identity');
  const badge = document.getElementById('desktop-member');
  let selected, choices = [], busy = false;
  function selectViewer(viewer) {
    if (viewer.control) permission = {...destination(viewer), member:viewer.member, viewerId:viewer.viewerId, control:viewer.control};
    selected = {...destination(viewer), member: viewer.member};
  }
  function pageAddress() { return selected || source; }
  function pageMember() { return selected?.member || seat; }
  function page() {
    return {dialog, client, selectViewer, source: pageAddress(), member: pageMember(), proof};
  }
  function identityFor(state) {
    return desktopIdentity(state, pageAddress(), pageMember());
  }
  copy.addEventListener('click', async () => {
    if (link.hidden) return;
    try {
      await navigator.clipboard.writeText(new URL(link.href).searchParams.get('room'));
      if (!signal.aborted) notice('已复制房间号');
    } catch {
      if (!signal.aborted) notice('无法复制，请手动选择房间号');
    }
  }, {signal});
  picker.addEventListener('change', () => {
    const choice = choices[picker.selectedIndex - 1];
    if (!choice) return;
    selectViewer(choice);
    refreshRoomLink();
    renderAutoButton();
  }, {signal});
  let binding, last, activeId, revision;
  const routes = createDesktopDestinations();
  const accepted = new Set();
  function renderAutoButton() {
    const view = autoToggleView(binding, pageAddress()?.roomId);
    const own = secure && ownsBinding(binding);
    const {viewer, inviteOnly, foreign: separate} = identityFor(binding);
    const foreign = !own && (separate || (secure && binding?.active && !proof(binding)));
    const failed = binding?.stage === 'failed';
    const connected = viewer || inviteOnly;
    toggle.hidden = false;
    toggle.textContent = failed ? '上传异常' : view.connecting ? '连接中…' :
      view.active ? view.text : connected ? '已连接复盘房' : '复盘房';
    toggle.dataset.state = failed ? 'error' : view.active ? 'active' : connected ? 'connected' : 'idle';
    status.textContent = failed ? '上传异常' : view.connecting ? '正在连接' :
      view.active ? '自动上传中' : connected ? '已连接' : '未连接';
    const lines = [];
    if (separate || (view.active && link.hidden)) {
      lines.push('自动上传至 ' + binding.roomId + ' · ' + displayMember(binding, binding));
    } else if (inviteOnly) lines.push('上传昵称 · ' + binding.name);
    if (foreign) lines.push('请在对应房间或桌面助手中管理自动上传');
    if (failed) lines.push(binding.error || '请检查上传任务');
    detail.hidden = !lines.length;
    detail.textContent = lines.join('\n');
    change.hidden = !own || foreign;
    change.disabled = busy;
    if (uploadOther) {
      uploadOther.hidden = !resolveDirectUploadTarget(binding, {source: pageAddress(), member: pageMember(), proof, secure});
    }
    automatic.hidden = false;
    automatic.textContent = view.connecting ? '正在连接…' : view.active ? '停止自动上传' : '开启自动上传';
    automatic.disabled = busy || foreign || view.connecting;
    automatic.dataset.foreign = String(foreign);
    automatic.title = foreign ? '请在对应房间或桌面助手中管理自动上传' : view.title;
    automatic.setAttribute('aria-pressed', String(view.active));
    automatic.dataset.active = String(view.active);
  }
  function refreshRoomLink() {
    const {viewer, inviteOnly} = identityFor(binding);
    if (viewer && permission && !permission.viewerId && proof(viewer)) permission.viewerId = viewer.viewerId;
    choices = roomChoices(binding, source);
    const candidate = viewer || choices.find(v => v.member === pageMember() && sameDestination(v, pageAddress()))
      || (!pageMember() && choices.length === 1 && !inviteOnly ? choices[0] : null);
    // A recovery suggestion has no live seat. Pinning it here would override
    // a subsequent invitation even after the helper bound the new room.
    if (candidate?.viewerId && !pageMember() && !dialog.open) selectViewer(candidate);
    picker.hidden = Boolean(seat) || !choices.length || (choices.length === 1 && !!candidate);
    if (!picker.hidden) identityOptions(picker, binding, choices, candidate, selected ? '原成员已离线，请选择身份' : '选择房间和身份');
    badge.hidden = !picker.hidden || !candidate;
    badge.textContent = badge.hidden ? '' : '当前成员 · ' + displayMember(candidate, binding) + (viewer ? '' : ' · 待恢复');
    const target = inviteOnly ? binding : pageAddress() || (!choices.length && !binding?.active && routes.target(activeId, revision));
    const room = target || candidate;
    const url = room ? buildSafeRoomUrl(room.origin, room.basePath) : null;
    link.hidden = copy.hidden = !url;
    if (!url) {
      link.removeAttribute('href');
      return;
    }
    url.searchParams.set('room', room.roomId);
    if (helperOrigin) url.searchParams.set('helper', new URL(helperOrigin).host);
    const member = pageMember() || candidate?.member;
    if (member) url.searchParams.set('seat', member);
    if (viewer) url.hash = 'viewer=' + encodeURIComponent(viewer.viewerId);
    else if (inviteOnly && client.getState().capabilities.includes('room-viewer')) {
      url.hash = 'bound=' + binding.generation;
      if (secure && proof(binding)) url.hash += '&control=' + encodeURIComponent(proof(binding));
    }
    link.href = url.href;
    link.textContent = '房间号：' + room.roomId;
    link.title = viewer ? '以「' + viewer.name + '」返回复盘房' : '打开复盘房';
  }
  function deliveryView(state) {
    last = state;
    binding = state.binding;
    refreshRoomLink();
    const jobs = routes.collect(state.jobs.filter(job => !job.member || !pageMember() ||
      (job.member === pageMember() && sameDestination(job,pageAddress()))), binding);
    renderAutoButton();
    for (const job of state.jobs) {
      if (!accepted.has(job.id)) continue;
      if (job.state === 'failed') notice(job.error || '上传失败，请重试');
      if (!activeDelivery(job)) accepted.delete(job.id);
    }
    update({jobs, saved: state.saved, binding});
  }
  refreshRoomLink();
  renderAutoButton();
  const observer = observeDeliveries({client, onChange: deliveryView, onError(error) {
    automatic.hidden = change.hidden = link.hidden = copy.hidden = badge.hidden = picker.hidden = detail.hidden = true;
    if (uploadOther) uploadOther.hidden = true;
    toggle.dataset.state = 'error';
    toggle.textContent = '上传异常';
    status.textContent = '助手已断开';
    notice('桌面助手已断开');
    onConnectionError?.(error);
  }});
  const handle = async operation => {
    try { await operation(); }
    catch (error) { if (!signal.aborted && error.name !== 'AbortError') notice(error.message); }
    finally { if (!signal.aborted) void observer.refresh(); }
  };
  async function startBinding(replace) {
    const state = await auto.status(signal);
    if (replace && (!state.active || state.generation !== replace.generation)) throw Error('自动上传状态已变化，请核对后重试');
    if (state.active && !replace) {
      if (last) deliveryView({...last, binding: state});
      return;
    }
    await ensureRecordingWatch(client, signal, {automatic:true});
    const live = await auto.status(signal);
    if (live.active !== state.active || live.generation !== state.generation) throw new Error('自动上传状态已变化，请核对后重试');
    const context = replace ? {...page(), source:null, member:null} : page();
    const target = await requestTarget(context, true, signal, live, !!replace);
    if (replace && sameDestination(target, state)) throw Error('已绑定此房间，无需切换');
    const next = await auto.start({...target, generation: state.generation, replaceControl:replace?.control}, signal);
    if (!next.active || !sameDestination(next, target)) throw new Error('自动上传未开启');
    const operator = pageMember() ? {...pageAddress(), member:pageMember()} : null;
    started = {generation:next.generation, control:target.control, operator};
    if (last) deliveryView({...last, binding: next});
  }
  function manage(operation) {
    if (busy) return;
    busy = true;
    renderAutoButton();
    void handle(operation).finally(() => {
      busy = false;
      if (!signal.aborted) renderAutoButton();
    });
  }
  change.addEventListener('click', () => {
    if (!change.hidden) manage(() => startBinding(started));
  }, {signal});
  automatic.addEventListener('click', () => {
    if (automatic.disabled) return;
    if (!binding?.active) return manage(startBinding);
    const generation = binding.generation;
    manage(async () => {
      const stopped = await auto.stop(generation, signal, {control:proof(binding)});
      if (last && !signal.aborted) deliveryView({...last, binding: stopped});
      notice('已停止自动上传');
    });
  }, {signal});

  const current = new URL(location.href);
  if (current.searchParams.get('bind') === '1') {
    current.searchParams.delete('bind');
    history.replaceState(history.state, '', current);
    manage(startBinding);
  }
  return {
    setActiveRecording(id, watchRevision) {
      if (activeId === id && revision === watchRevision) return;
      activeId = id;
      revision = watchRevision;
      refreshRoomLink();
    },
    async upload(selection) {
      notice('');
      const state = await auto.status(selection.signal);
      if (state.active && (!binding?.active || binding.generation !== state.generation)) {
        void observer.refresh();
        throw new Error('上传房间已变化，请核对后重试');
      }
      let target = selection.forceDialog
        ? null
        : resolveDirectUploadTarget(state, {source: pageAddress(), member: pageMember(), proof, secure});
      const direct = Boolean(target);
      if (target) {
        if (target.viewerId) {
          const matched = viewerFor(state, target, target.member);
          if (matched) selectViewer(matched);
        }
        notice('正在上传到房间 #' + target.roomId);
      } else {
        const context = selection.forceDialog ? {...page(), source: null, member: null} : page();
        target = await requestTarget(context, false, selection.signal, state, false, Boolean(selection.forceDialog));
      }
      refreshRoomLink();
      renderAutoButton();
      if (!target.pass) {
        const current = direct ? state : await auto.status(selection.signal);
        const identity = identityFor(current);
        const valid = target.viewerId ? identity.viewer?.viewerId === target.viewerId :
          identity.inviteOnly && target.bindingGeneration === current.generation;
        if (!valid) throw new Error('房间或成员已变化，请重新选择');
      }
      await uploadSelections({MB, client, target, selection, onAccepted(job) {
        accepted.add(job.id);
        routes.accept(job);
        if (last) deliveryView({...last, jobs: [job, ...last.jobs.filter(old => old.id !== job.id)]});
        void observer.refresh();
      }});
    },
    dispose() {
      observer.dispose();
      controller.abort();
      toggle.hidden = automatic.hidden = change.hidden = link.hidden = copy.hidden = badge.hidden = picker.hidden = detail.hidden = true;
      if (uploadOther) uploadOther.hidden = true;
    },
  };
}
