import {buildSafeRoomUrl, reviewRoomUrl} from './review-room-links.mjs';

// The room signs in its own host. Only the matching, authorized registration
// can resume this selection, even if another room opens in the meantime.
export async function createRoomForSelection({client, signal, existing}) {
  signal.throwIfAborted();
  const helper = client.getState();
  if (!helper.capabilities.includes('room-events')) throw Error('请先更新桌面助手，再创建复盘房');
  let url;
  if (existing) {
    url = buildSafeRoomUrl(existing.origin, existing.basePath);
  } else {
    const candidate = new URL(reviewRoomUrl(location.hostname, 'create', location.search));
    if (new URLSearchParams(location.search).get('roomPath') === '/review') candidate.pathname = '/review/';
    url = (candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
      !candidate.username && !candidate.password ? candidate : null;
  }
  if (!url) throw Error('复盘房地址无效，请检查房间链接后重试');
  const creationId = crypto.randomUUID();
  if (existing) {
    url.searchParams.set('room', existing.roomId);
    url.searchParams.set('seat', existing.member);
  }
  const control = helper.capabilities.includes('room-identity') ? crypto.randomUUID() : undefined;
  if (control) url.hash = 'createControl=' + control;
  url.searchParams.set(existing ? 'authorizeFor' : 'createFor', creationId);
  url.searchParams.set('helper', helper.addr);
  const tab = window.open('about:blank', '_blank');
  if (!tab) throw Error('请允许在新标签页打开复盘房后重试');
  tab.opener = null;
  tab.location.replace(url.href);
  const timeout = AbortSignal.timeout(5 * 60 * 1000);
  const wait = AbortSignal.any([signal, timeout]);
  for (;;) {
    signal.throwIfAborted();
    if (timeout.aborted) throw Error('等待房间确认超时，请重新选择房间');
    const state = client.getState();
    if (helper.origin !== state.origin || helper.token !== state.token) throw Error('助手连接已变化，请重新选择房间');
    const status = await client.recordings.autoUpload.status(wait);
    const found = status.viewers?.find(v => v.creationId === creationId && v.origin === url.origin &&
      (v.basePath || '') === (url.pathname === '/review/' ? '/review' : ''));
    if (found && (!existing || (found.member === existing.member && found.roomId === existing.roomId))) {
      return {...found, control};
    }
    await new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        unsubscribe?.();
        wait.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, 1500);
      const unsubscribe = client.recordings.onRoomChange?.(wake);
      wait.addEventListener('abort', wake, {once:true});
    });
  }
}
