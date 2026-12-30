export async function ensureRecordingWatch(client, signal, {automatic = false} = {}) {
  const read = () => client.recordings.list({signal});
  let watch = await read();
  signal?.throwIfAborted();
  if (automatic && !watch.available) throw new Error('请先安装 Chrome 或 Edge 以便在后台分析录像');
  if (!watch.enabled || !watch.folder) {
    await client.pickDirectory('watch');
    signal?.throwIfAborted();
    watch = await read();
    if (!watch.enabled || !watch.folder) throw new Error(watch.error || '请选择录像监听目录');
  }
  return watch;
}

function segment(value) {
  if (typeof value !== 'string' || !/^[\w-]+$/.test(value)) throw new Error('录像或片段标识无效');
  return value;
}

function recordingPath(id, revision, resource) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('请重新选择录像监听目录');
  return `recordings/${segment(id)}/${resource}?watchRevision=${revision}`;
}

async function readSnapshots(response, onSnapshot, signal, roomChanged) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (!signal.aborted) {
      const {done, value} = await reader.read();
      if (done) throw new Error('助手连接已断开');
      pending += value;
      let end;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (event.startsWith('event: room-change\n')) {
          signal.throwIfAborted();
          roomChanged();
        }
        if (event.startsWith('event: snapshot\ndata: ')) {
          signal.throwIfAborted();
          onSnapshot(JSON.parse(event.slice(event.indexOf('data: ') + 6)));
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createRecordingClient({getState, fetchImpl, makeApiError, makeRangeFile}) {
  function session() {
    const {origin, token, status} = getState();
    if (status !== 'connected' || !token) throw new Error('请先连接桌面助手');
    return async (path, {method = 'GET', data, signal, headers} = {}) => {
      function check() {
        const current = getState();
        if (current.origin !== origin || current.token !== token || current.status !== 'connected') {
          throw new DOMException('助手连接已更改', 'AbortError');
        }
      }
      check();
      const binary = ArrayBuffer.isView(data);
      const res = await fetchImpl(`${origin}/local-api/${path}`, {
        keepalive: path === 'room-viewer' && data?.action === 'forget',
        method, mode: 'cors', cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
        headers: {'X-Helper-Token': token, ...headers,
          ...(data === undefined ? {} : {'Content-Type': binary ? 'application/octet-stream' : 'application/json'})},
        body: binary ? data : JSON.stringify(data),
      });
      check();
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        const error = makeApiError(res.status, body, '录像操作失败，请检查助手和原录像');
        if (body?.writeClosed === true) error.writeClosed = true;
        throw error;
      }
      return res;
    };
  }

  async function json(path, data, signal) {
    const res = await session()(path, {method: data === undefined ? 'GET' : 'POST', data, signal});
    return res.status === 204 ? null : res.json();
  }

  function rangeFile(entry, path, signal) {
    const request = session();
    return makeRangeFile(entry, 'watch', (_, init) => request(path, {headers: {Range: init.headers.Range}, signal}), {signal});
  }

  const roomListeners = new Set();
  const roomChanged = () => {
    for (const listener of roomListeners) listener();
  };
  function subscribe(onSnapshot, onError) {
    const controller = new AbortController();
    const {signal} = controller;
    const request = session();
    let timer;
    async function listen() {
      try {
        const response = await request('recordings/events', {signal});
        roomChanged();
        await readSnapshots(response, onSnapshot, signal, roomChanged);
      } catch (error) {
        if (signal.aborted) return;
        onError?.(error);
        if (error.name !== 'AbortError' && ![401, 403].includes(error.status) && !signal.aborted) {
          timer = setTimeout(listen, 1500);
        }
      }
    }
    // Room presence streams share Chrome's per-host HTTP/1.1 connection
    // limit. Reserve capacity for actions when several tabs use one helper.
    async function poll() {
      if (signal.aborted) return;
      try {
        const response = await request('recordings', {signal});
        const snapshot = await response.json();
        if (signal.aborted) return;
        onSnapshot(snapshot);
        roomChanged();
      } catch (error) {
        if (signal.aborted) return;
        onError?.(error);
        if ([401, 403].includes(error.status)) return;
      }
      if (!signal.aborted) timer = setTimeout(poll, 1000);
    }
    const locks = globalThis.navigator?.locks;
    if (locks && globalThis.document) {
      void locks.request('apex-recordings:' + getState().origin, {ifAvailable:true}, async lock => {
        if (signal.aborted) return;
        if (!lock) return poll();
        const released = new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
        void listen();
        await released;
      }).catch(() => { if (!signal.aborted) void poll(); });
    } else {
      void listen();
    }
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }

  return {
    list: ({signal} = {}) => json('recordings', undefined, signal),
    subscribe,
    onRoomChange(listener) {
      roomListeners.add(listener);
      return () => roomListeners.delete(listener);
    },
    analyze: (id, watchRevision) => json('recordings', {action: 'analyze', id, watchRevision}),
    retry: (id, watchRevision) => json('recordings', {action: 'retry', id, watchRevision}),
    pause: watchRevision => json('recordings', {action: 'pause', watchRevision}),
    resume: watchRevision => json('recordings', {action: 'resume', watchRevision}),
    file: (job, revision, {signal} = {}) => rangeFile(job, recordingPath(job.id, revision, 'source'), signal),
    analysis: (id, revision, {signal} = {}) => json(recordingPath(id, revision, 'analysis'), undefined, signal),
    viewer: data => json('room-viewer', data),
    enterBoundRoom: data => json('bound-room', data),
    autoUpload: {
      status: signal => json('auto-upload', undefined, signal),
      start: ({generation, origin, basePath = '', roomId, name, pass, memberToken, viewerId, control, replaceControl}, signal) =>
        json('auto-upload', {action: 'start', generation, origin, basePath, roomId, name, pass, memberToken, viewerId, control, replaceControl}, signal),
      stop: (generation, signal, {control, memberToken, origin, basePath, roomId, name} = {}) =>
        json('auto-upload', {action: 'stop', generation, control, memberToken, origin, basePath, roomId, name}, signal),
    },
    staging: {
      lookup: async (key, signal) => (await json('staging/lookup', key, signal)).artifact,
      begin: (input, signal) => json('staging/writes', input, signal),
      write: (id, offset, data, signal) => session()(`staging/writes/${segment(id)}?offset=${offset}`, {method: 'PUT', data, signal}),
      commit: (id, input, signal) => json(`staging/writes/${segment(id)}/commit`, input, signal),
      abort: id => session()(`staging/writes/${segment(id)}`, {method: 'DELETE'}),
      file: (artifact, signal) => rangeFile(artifact, 'staging/files/' + segment(artifact.id), signal),
      save: (id, name, signal) => json(`staging/files/${segment(id)}/save`, {name}, signal),
      deliver: (input, signal) => json('staging/deliveries', input, signal),
      deliveries: (id, signal) => json('staging/deliveries' + (id ? '?recordingId=' + segment(id) : ''), undefined, signal),
      control: (id, action, control) => json('staging/deliveries/' + segment(id), {action, control}),
      claims: (roomId, basePath = '', member = '', control) => control
        ? json('staging/claims', {roomId, basePath, member, control})
        : json('staging/claims?' + new URLSearchParams({roomId, basePath, ...(member ? {member} : {})})),
      roomClosed: (roomId, basePath = '') => json(`staging/rooms/${segment(roomId)}/closed`, {basePath}),
    },
  };
}
