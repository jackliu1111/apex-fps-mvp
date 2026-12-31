import {renderRecordingRows} from './recording-list.mjs';
import {renderRecordingPhase} from './ui-feedback.mjs';
import {formatTime, rangeLabel} from './media-time.mjs';
import {createRecordingDurations} from './recording-duration.mjs';
import {createReviewWorkspace} from './review-workspace.mjs';
import {bindSourceControls} from './player-controls.mjs';
import {createSourcePlayer} from './source-player.mjs';
import {prepareRecordingClip} from './recording-output.mjs';
import {activeDelivery, deliveryAction, deliveryPercent, deliverySpeed} from './recording-delivery.mjs';
import {mountRecordingAxis} from './recording-axis.mjs';

const analyzed = job => job?.status === 'ready' || job?.status === 'empty';
const key = range => range.start + ':' + range.end;
const plainStatus = {
  unanalyzed: '未分析', queued: '排队中', pending: '等待停录',
  unavailable: '原录像不可用', empty: '无候选片段',
};

export function createRecordingReview(job, analysis, mode) {
  const review = createReviewWorkspace();
  const {id} = job;
  review.addSource({...job, duration: analysis.duration, lastModified: job.modTimeMs});
  review.publishCandidates(id, mode === 'room' ? analysis.roomCandidates : analysis.rawCandidates);
  const first = review.getSource(id).clips[0];
  return {review, analysis, id, currentId: first?.id, position: first?.start ?? 0, view: {start: 0, end: analysis.duration}};
}

export function recordingResults({id, watchRevision}, {jobs, saved} = {}) {
  const matches = item => item.recordingId === id && item.watchRevision === watchRevision && item.requestedRange;
  const deliveries = new Map(), savedRanges = new Map();
  for (const job of jobs ?? []) {
    if (!matches(job) || (!activeDelivery(job) && job.state !== 'complete')) continue;
    const range = key(job.requestedRange), previous = deliveries.get(range);
    // An old success remains in the index when its cloud copy needs a
    // restore. Pick the latest operation, including when receipts arrive out of order.
    const age = (job.createdAt ?? 0) - (previous?.createdAt ?? 0);
    if (!previous || age > 0 || (age === 0 && (job.restoring || (job.state === 'complete' && !previous.restoring)))) {
      deliveries.set(range, job);
    }
  }
  for (const file of saved ?? []) if (matches(file) && file.saved) savedRanges.set(key(file.requestedRange), file);
  return {deliveries, savedRanges};
}

// Snapshot immutable ranges before the first await. A subsequent edit belongs to the next submission.
export function selectedRanges(clips, completed) {
  return clips.flatMap(({selected, excluded, start, end}, index) =>
    selected && !excluded && !completed.has(key({start, end})) ? [{start, end, index}] : []);
}

export function recordingPhase(job, clips, deliveries = new Map(), mode = 'local', binding) {
  const phase = (kind, short, label = short, percent = 0) => ({kind, short, label, percent});
  if (job.status === 'analyzing') return phase('scan', '分析 ' + job.percent + '%', '分析中 ' + job.percent + '%', job.percent);
  if (job.status === 'failed') {
    const code = job.errorCode ?? '';
    const short = code === 'recording_invalid' ? '录像不可读' :
      code.startsWith('browser_') || code === 'analysis_start_failed' ? '启动失败' : '分析失败';
    return phase('failed', short);
  }
  if (job.status !== 'ready') return phase(job.status, plainStatus[job.status] || '等待中');
  const uploads = [...deliveries.values()];
  const active = uploads.find(activeDelivery);
  const done = uploads.filter(d => d.state === 'complete').length;
  if (active) {
    const percent = deliveryPercent(active);
    const speed = deliverySpeed(active.bytesPerSec);
    const action = deliveryAction(active);
    return phase('up', action + ' ' + percent + '%',
      action + ' ' + (done + 1) + '/' + uploads.length + ' · ' + percent + '%' + speed,
      uploads.reduce((sum, item) => sum + deliveryPercent(item), 0) / uploads.length);
  }
  if (binding?.active && binding.recordingId === job.id && binding.stage === 'cutting') {
    const {index, count, percent = 0} = binding;
    return phase('up', '准备上传 ' + percent + '%', '准备上传 ' + index + '/' + count + ' · ' + percent + '%', percent);
  }
  if (binding?.active && binding.recordingId === job.id && binding.stage === 'failed') {
    return phase('failed', '自动上传失败', '自动上传失败 · ' + (binding.error || '请手动重试'));
  }
  const automatic = uploads.filter(d => d.automatic && d.state === 'complete').length;
  if (automatic && automatic === job.roomCount && automatic === done) {
    return phase('done', '已自动上传 ' + automatic + ' 段', undefined, 100);
  }
  const count = mode === 'room' ? job.roomCount ?? job.count : job.count;
  // A receipt can be from another page's cut, including a merged or trimmed range.
  if (!clips && done) return phase('ready', '已上传 ' + done + ' 段');
  const pending = clips ? clips.filter(c => !c.excluded && !deliveries.has(key(c))).length : count;
  if (done && !pending) return phase('done', '已上传 ' + done + '/' + done, undefined, 100);
  const short = pending + ' 段待选';
  if (!done && binding?.active && pending) return phase('ready', short, short + ' · 需手动上传');
  return phase('ready', short, done ? '已上传 ' + done + ' · ' + pending + ' 待选' : short);
}

export function resolveWorkspaceMessage(snapshot = {}, activeJob = null, options = {}) {
  const {phase, disconnected = false, loading = false, loadError = '', retrying = false} = options;
  if (disconnected) {
    return {
      kind: 'disconnected',
      title: '桌面助手已断开',
      desc: '与桌面助手的连接已中断，可切换回普通浏览器模式继续剪辑。',
      actionLabel: '返回浏览器模式',
      actionType: 'disconnect',
    };
  }
  if (!snapshot.enabled || !snapshot.folder) {
    return {
      kind: 'no-folder',
      title: snapshot.error ? '录像监听目录不可用' : '选择录像监听目录',
      desc: snapshot.error || '选择 OBS、NVIDIA 等录屏保存目录，桌面助手会自动发现新录像并提取精彩片段。',
      actionLabel: '选择录像监听目录',
      actionPrimary: true,
      actionType: 'pick-folder',
    };
  }
  if (snapshot.available === false) {
    return {
      kind: 'unavailable',
      title: '需要 Chrome 或 Edge 分析录像',
      desc: '请安装 Chrome 或 Edge 以便桌面助手自动分析录像。',
    };
  }
  if (loadError) {
    return {
      kind: 'failed',
      jobId: activeJob?.id,
      title: activeJob?.name || '无法打开原录像',
      desc: loadError,
      actionLabel: '重新分析',
      actionPrimary: true,
      actionType: 'reopen',
    };
  }
  if (loading) {
    return {
      kind: 'loading',
      jobId: activeJob?.id,
      title: '正在打开原录像',
      desc: activeJob?.name || '',
    };
  }
  if (activeJob) {
    if (activeJob.status === 'analyzing') {
      const progress = Math.max(0, Math.min(100, Math.round(Number(activeJob.percent) || 0)));
      return {
        kind: 'analyzing',
        jobId: activeJob.id,
        title: activeJob.name || '正在分析录像',
        progress,
        progressLabel: '分析中 ' + progress + '%',
        hint: '分析在后台进行，你可以随时在左侧切换查看其他录像。',
      };
    }
    if (activeJob.status === 'failed') {
      return {
        kind: 'failed',
        jobId: activeJob.id,
        title: activeJob.name || phase?.label || '分析失败',
        desc: activeJob.error || phase?.label || '分析失败',
        actionLabel: '重新分析',
        actionPrimary: true,
        actionDisabled: Boolean(retrying),
        actionType: 'retry',
      };
    }
    const hints = {
      queued: '正在排队等待后台分析，完成后可立即开始选片。',
      pending: '检测到录像仍在写入中，停止录制后将自动开始分析。',
    };
    return {
      kind: activeJob.status || 'waiting',
      jobId: activeJob.id,
      title: activeJob.name || '等待中',
      desc: activeJob.error || phase?.label || '等待中',
      hint: hints[activeJob.status] || '',
      actionLabel: activeJob.status === 'unanalyzed' ? '开始分析' : undefined,
      actionPrimary: activeJob.status === 'unanalyzed',
      actionDisabled: Boolean(retrying),
      actionType: activeJob.status === 'unanalyzed' ? 'analyze' : undefined,
    };
  }
  if (snapshot.jobs?.length) {
    return {
      kind: 'pick-recording',
      title: '请选择原录像',
      desc: '从左侧任务栏点击任意录像，即可预览精彩片段或开始分析。',
    };
  }
  return {
    kind: 'empty-folder',
    title: '等待新录像',
    desc: snapshot.paused
      ? '监听已暂停，恢复监听后新录制的对局会自动出现在左侧列表。'
      : '当前目录「' + snapshot.folder + '」暂无录像，结束本局录制后会自动出现在左侧列表。',
    actionLabel: '更换监听目录',
    actionType: 'pick-folder',
  };
}

const playerMarkup = `
  <div class="rw-stage" data-playing="false">
    <canvas class="rw-video"></canvas>
    <div class="rw-overlay"><span class="rw-tag"></span><span class="rw-badge" hidden></span></div>
    <button type="button" class="rw-play" aria-label="播放" disabled>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M6 3L17 10L6 17Z"/><path d="M5 3H8.5V17H5ZM12 3H15.5V17H12Z"/>
      </svg>
    </button>
    <div class="rw-clock">
      <span class="rw-now"></span>
      <button type="button" class="rw-mute" aria-label="静音" aria-pressed="false">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7H6L11 3V17L6 13H3Z"/><path d="M14 7Q17 10 14 13M16 4Q22 10 16 16"/><path d="M14 8L18 12M14 12L18 8"/></svg>
      </button>
      <input class="rw-volume" type="range" min="0" max="1" step="0.01" value="0.5" aria-label="音量">
      <span class="rw-end"></span>
      <button type="button" class="rw-full" aria-label="全屏">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 8V3H8M12 3H17V8M17 12V17H12M8 17H3V12"/></svg>
      </button>
    </div>
  </div>
  <div class="rw-axis"></div>`;

export function mountRecordingWorkspace({root, actions, client, MB, mode = 'local', recordingId, resume, onConnectionError,
  onSnapshot = () => {}, onNotice = () => {}, onUpload, onPhase, onActiveRecording,
  onPickFolder = () => client.pickDirectory?.('watch'),
  onDisconnect = () => client.disconnect?.()}) {
  const {recordings} = client;
  const save = actions.querySelector('[data-action="save"]');
  const upload = actions.querySelector('[data-action="upload"]');
  const uploadOther = actions.querySelector('#desktop-upload-other');
  save.hidden = mode === 'room';
  upload.hidden = !onUpload;
  if (uploadOther && !onUpload) uploadOther.hidden = true;
  function resetActions() {
    save.disabled = upload.disabled = true;
    save.onclick = upload.onclick = null;
    save.textContent = '保存到本机';
    upload.textContent = '上传到房间';
    if (uploadOther) {
      uploadOther.disabled = true;
      uploadOther.onclick = null;
    }
  }
  resetActions();
  const shell = document.createElement('div');
  shell.className = 'recording-workspace';
  shell.dataset.mode = mode;
  shell.innerHTML = `
    <div class="rw-sidebar">
      <div class="rw-sidebar-head"><strong>任务栏</strong><span>0</span></div>
      <div class="rw-list"></div>
      <div class="rw-cleanup" role="alert" hidden>
        <p></p>
        <button type="button" aria-label="关闭任务提示">关闭</button>
      </div>
    </div>
    <div class="rw-panel">
      <div class="rw-head" hidden>
        <strong></strong><span class="rw-phase"></span><span class="rw-duration"></span>
      </div>
      <div class="rw-content" hidden></div>
      <div class="rw-message" role="status">正在读取录像</div>
    </div>`;
  root.replaceChildren(shell);
  const find = selector => shell.querySelector(selector);
  const list = find('.rw-list'), content = find('.rw-content'), message = find('.rw-message');
  const rows = new Map(), sessions = new Map(resume?.sessions), transfers = new Map(), requests = new Set();
  function warnBeforeExit(event) {
    event.preventDefault();
    event.returnValue = '';
  }
  function syncExitGuard() {
    const pending = [...transfers.values()].some(transfer => transfer.pending && !transfer.scope.signal.aborted);
    if (pending && !disposed) window.addEventListener('beforeunload', warnBeforeExit);
    else window.removeEventListener('beforeunload', warnBeforeExit);
  }
  function cancelPending() {
    for (const transfer of transfers.values()) transfer.scope.abort();
    syncExitGuard();
  }
  let snapshot = {jobs: [], watchRevision: resume?.watchRevision};
  let activeId = resume?.activeId, current, link = recordingId, disposed = false, disconnected = false;
  let results = {jobs: [], saved: []};
  const durations = createRecordingDurations({MB, recordings, onChange: renderTasks});
  const byId = id => snapshot.jobs.find(job => job.id === id);
  const cleanup = find('.rw-cleanup');
  const cleanupWarnings = new Set(resume?.cleanupWarnings);
  const uploadWarnings = new Map(resume?.uploadWarnings);
  function renderWarnings() {
    cleanup.hidden = !cleanupWarnings.size && !uploadWarnings.size;
    cleanup.querySelector('p').textContent = [...cleanupWarnings, ...uploadWarnings.values()].reverse().join('\n\n');
  }
  cleanup.querySelector('button').onclick = () => {
    cleanupWarnings.clear();
    uploadWarnings.clear();
    renderWarnings();
  };
  renderWarnings();
  function report(error) {
    if (disposed || error.name === 'AbortError') return;
    if (error.code !== 'cleanup_failed' && !error.cleanupError) return onNotice(error.message);
    cleanupWarnings.add(error.message);
    renderWarnings();
  }
  const resultsFor = id => recordingResults({id, watchRevision: snapshot.watchRevision}, results);

  function phaseFor(job) {
    const session = sessions.get(job.id);
    return recordingPhase(job, session?.clips, resultsFor(job.id).deliveries, mode, results.binding);
  }

  function createRow(job) {
    const row = document.createElement('div');
    row.className = 'rw-task';
    row.dataset.recordingId = job.id;
    row.innerHTML = `
      <button type="button" class="rw-open">
        <strong></strong><span class="rw-length"></span><span class="rw-status"></span>
      </button>
      <button type="button" class="rw-retry" hidden>重试</button>
      <div class="rw-progress"></div>`;
    row.querySelector('strong').textContent = job.name;
    row.querySelector('.rw-open').onclick = () => open(job.id);
    row.querySelector('.rw-retry').onclick = () => open(job.id, true);
    return row;
  }

  function renderTasks() {
    durations.update(snapshot);
    find('.rw-sidebar-head span').textContent = snapshot.jobs.length;
    const active = byId(activeId);
    find('.rw-head').hidden = !active;
    let status;
    renderRecordingRows(list, rows, snapshot.jobs, createRow, (row, job) => {
      const phase = phaseFor(job);
      const seconds = durations.get(job, snapshot.watchRevision);
      const length = seconds ? formatTime(seconds) : '–:–';
      row.classList.toggle('active', job.id === activeId);
      row.title = job.error || job.name;
      row.dataset.stage = phase.kind;
      row.querySelector('.rw-open').setAttribute('aria-current', job.id === activeId);
      row.querySelector('.rw-length').textContent = length;
      row.querySelector('.rw-status').textContent = phase.short;
      const retry = row.querySelector('.rw-retry');
      retry.hidden = job.status !== 'failed';
      retry.disabled = requests.has(job.id) || !snapshot.enabled || !snapshot.available;
      retry.title = job.error || '';
      row.querySelector('.rw-progress').style.width = phase.percent + '%';
      if (phase.kind === 'scan' || phase.kind === 'up') status ??= phase;
      if (job.id === activeId) {
        find('.rw-head strong').textContent = find('.rw-head strong').title = job.name;
        renderRecordingPhase(find('.rw-phase'), phase);
        find('.rw-duration').textContent = length;
      }
    });
    onPhase?.(status ?? null);
  }

  function closePlayer() {
    resetActions();
    const previous = current;
    current = null;
    shell.onkeydown = null;
    if (previous) {
      previous.scope.abort();
      previous.player?.dispose().catch(() => {});
    }
    content.replaceChildren();
    content.hidden = true;
  }

  async function open(id, retry = false) {
    const job = byId(id);
    if (!job || disposed) return;
    const revision = snapshot.watchRevision;
    if (activeId !== id || current?.failed) closePlayer();
    activeId = id;
    showCurrent();
    if (!snapshot.enabled || !snapshot.available) return;
    if (requests.has(id) || !(retry ? job.status === 'failed' : job.status === 'unanalyzed')) return;
    requests.add(id);
    renderTasks();
    if (!current && activeId === id) showCurrent();
    try {
      await (retry ? recordings.retry(id, revision) : recordings.analyze(id, revision));
    } catch (error) {
      report(error);
    } finally {
      requests.delete(id);
      if (!disposed) {
        renderTasks();
        if (!current && activeId === id) showCurrent();
      }
    }
  }

  function renderMessage(descriptor) {
    const existing = message.firstElementChild;
    if (
      descriptor.kind === 'analyzing' &&
      existing?.classList?.contains('rw-card') &&
      existing.dataset.kind === 'analyzing' &&
      existing.dataset.jobId === (descriptor.jobId || '')
    ) {
      const bar = existing.querySelector('.rw-card-progress');
      const fill = existing.querySelector('.rw-card-progress-fill');
      const label = existing.querySelector('.rw-card-progress-label');
      if (bar) bar.setAttribute('aria-valuenow', String(descriptor.progress));
      if (fill) fill.style.width = descriptor.progress + '%';
      if (label) label.textContent = descriptor.progressLabel;
      return;
    }
    const card = document.createElement('div');
    card.className = 'rw-card';
    card.dataset.kind = descriptor.kind;
    if (descriptor.jobId) card.dataset.jobId = descriptor.jobId;
    const title = document.createElement('strong');
    title.className = 'rw-card-title';
    title.textContent = descriptor.title;
    card.append(title);
    if (descriptor.desc) {
      const desc = document.createElement('p');
      desc.className = 'rw-card-desc';
      desc.textContent = descriptor.desc;
      card.append(desc);
    }
    if (descriptor.progress != null) {
      const bar = document.createElement('div');
      bar.className = 'rw-card-progress';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(descriptor.progress));
      const fill = document.createElement('div');
      fill.className = 'rw-card-progress-fill';
      fill.style.width = descriptor.progress + '%';
      bar.append(fill);
      const label = document.createElement('div');
      label.className = 'rw-card-progress-label';
      label.textContent = descriptor.progressLabel;
      card.append(bar, label);
    }
    if (descriptor.hint) {
      const hint = document.createElement('p');
      hint.className = 'rw-card-hint';
      hint.textContent = descriptor.hint;
      card.append(hint);
    }
    if (descriptor.actionLabel) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = descriptor.actionPrimary ? 'rw-card-action rw-card-action-primary' : 'rw-card-action';
      btn.textContent = descriptor.actionLabel;
      btn.disabled = Boolean(descriptor.actionDisabled);
      btn.onclick = async () => {
        if (btn.disabled) return;
        if (descriptor.actionType === 'pick-folder') {
          btn.disabled = true;
          try {
            await onPickFolder?.();
          } catch (error) {
            if (error?.name !== 'AbortError') report(error);
          } finally {
            if (!disposed) btn.disabled = false;
          }
        } else if (descriptor.actionType === 'retry' && descriptor.jobId) {
          void open(descriptor.jobId, true);
        } else if ((descriptor.actionType === 'analyze' || descriptor.actionType === 'reopen') && descriptor.jobId) {
          void open(descriptor.jobId);
        } else if (descriptor.actionType === 'disconnect') {
          onDisconnect?.();
        }
      };
      card.append(btn);
    }
    message.replaceChildren(card);
  }

  function showCurrent() {
    onActiveRecording?.(activeId, snapshot.watchRevision);
    renderTasks();
    const job = byId(activeId);
    if (disconnected || !analyzed(job) || !snapshot.enabled) {
      if (current) closePlayer();
      content.hidden = true;
      message.hidden = false;
      renderMessage(resolveWorkspaceMessage(snapshot, job, {
        phase: job ? phaseFor(job) : null,
        disconnected,
        retrying: Boolean(job && requests.has(job.id)),
      }));
      return;
    }
    if (current?.id === activeId) return;
    closePlayer();
    message.hidden = false;
    renderMessage(resolveWorkspaceMessage(snapshot, job, {loading: true}));
    const page = current = {scope: new AbortController(), id: activeId};
    load(page, job, snapshot.watchRevision).catch(error => {
      if (current !== page) return;
      page.failed = true;
      resetActions();
      shell.onkeydown = null;
      renderMessage(resolveWorkspaceMessage(snapshot, job, {loadError: error.message}));
      message.hidden = false;
      content.hidden = true;
    });
  }

  function receive(next) {
    if (disposed) return;
    disconnected = false;
    if (next.watchRevision !== snapshot.watchRevision) {
      closePlayer();
      sessions.clear();
      uploadWarnings.clear();
      renderWarnings();
      activeId = null;
    }
    snapshot = next;
    onSnapshot(next);
    for (const [id, transfer] of transfers) {
      if (!analyzed(byId(id)) || !next.enabled || transfer.watchRevision !== next.watchRevision) transfer.scope.abort();
    }
    for (const id of sessions.keys()) if (!analyzed(byId(id))) sessions.delete(id);
    if (link && byId(link)) {
      const id = link;
      link = null;
      void open(id);
      rows.get(id)?.scrollIntoView({block: 'nearest'});
      return;
    }
    if (!byId(activeId)) {
      activeId = next.jobs.find(job => job.status === 'ready')?.id
        ?? next.jobs.find(analyzed)?.id
        ?? next.jobs.find(job => ['analyzing', 'queued'].includes(job.status))?.id;
    }
    showCurrent();
  }

  function setDeliveries(value) {
    if (disposed) return;
    results = {jobs: value?.jobs ?? [], saved: value?.saved ?? results.saved, binding: value?.binding};
    renderTasks();
    current?.refresh?.();
  }

  async function submit(page, scope, clips, options = {}) {
    const {job, watchRevision, session} = page;
    const {id, analysis} = session;
    if (!clips.length || transfers.has(id)) return;
    const transfer = {scope: new AbortController(), watchRevision, action: scope, total: clips.length, done: 0};
    transfers.set(id, transfer);
    const {signal} = transfer.scope;
    const onPrepare = () => {
      signal.throwIfAborted();
      if (scope === 'upload' && uploadWarnings.delete(id)) renderWarnings();
      transfer.pending = true;
      syncExitGuard();
    };
    signal.addEventListener('abort', syncExitGuard, {once:true});
    const update = () => { if (current?.id === id) current.refreshActions?.(); };
    update();
    try {
      if (scope === 'upload') {
        await onUpload({
          job, watchRevision, analysis, clips, signal,
          forceDialog: Boolean(options.forceDialog),
          onPrepare,
          onProgress({index, percent}) {
            transfer.done = Math.max(0, clips.findIndex(item => item.index === index));
            transfer.percent = percent;
            update();
          },
        });
        return;
      }
      if (!client.getState().scopes?.export?.configured) await client.pickDirectory('export');
      onPrepare();
      for (const clip of clips) {
        const save = () => prepareRecordingClip({MB, recordings, job, watchRevision, analysis,
          clip, index: clip.index, scope: 'saved', signal, onProgress(ratio) {
            transfer.percent = Math.floor(100 * Math.max(0, Math.min(ratio, 0.99)));
            update();
          }});
        let file;
        for (;;) {
          signal.throwIfAborted();
          try {
            file = await save();
            break;
          } catch (error) {
            signal.throwIfAborted();
            const conflict = error.code === 'file_exists';
            if (error.saved || error.cleanupError || !(error.needsDestination || conflict || error.code === 'invalid_directory')) throw error;
            const prompt = conflict ? '同名成片已存在，请重新选择输出目录' : '';
            await client.pickDirectory('export', prompt);
          }
        }
        if (!file.saved) throw new Error('成片未成功保存');
        results.saved = [...results.saved, file];
        transfer.done++;
        transfer.percent = 0;
        update();
      }
      if (!disposed) onNotice('已保存 ' + transfer.done + ' 段到本机');
    } catch (error) {
      if (scope === 'upload' && transfer.pending && !disposed && !signal.aborted && error.name !== 'AbortError' &&
          error.code !== 'cleanup_failed' && !error.cleanupError) {
        const number = error.clipNumber ?? transfer.done + 1;
        const stage = error.uploadStage || '准备片段';
        uploadWarnings.set(id, job.name + ' · 第 ' + number + ' 段' + stage + '失败。' + error.message);
        renderWarnings();
      } else report(error);
    } finally {
      transfers.delete(id);
      syncExitGuard();
      update();
    }
  }

  async function load(page, job, watchRevision) {
    const {signal} = page.scope;
    const {id} = job;
    let session = sessions.get(id);
    if (!session) {
      const analysis = await recordings.analysis(id, watchRevision, {signal});
      signal.throwIfAborted();
      session = createRecordingReview(job, analysis, mode);
      sessions.set(id, session);
    }
    const {analysis, review} = session;
    Object.assign(page, {job, session, watchRevision});
    const file = recordings.file(job, watchRevision, {signal});
    content.innerHTML = playerMarkup;
    content.hidden = false;
    message.hidden = true;
    const video = find('.rw-video');
    const tag = find('.rw-tag'), badge = find('.rw-badge'), clock = find('.rw-now');
    const selected = () => session.clips.find(clip => clip.id === session.currentId);
    const index = () => session.clips.findIndex(clip => clip.id === session.currentId);
    find('.rw-end').textContent = formatTime(analysis.duration);
    let axis;
    const player = page.player = createSourcePlayer({MB, canvas: video, onState(state) {
      if (signal.aborted) return;
      const {playing, position, status} = state;
      controls.render(state, !['paused', 'playing', 'ended'].includes(status));
      if (state.actual === null && !state.duration) return;
      session.position = position;
      clock.textContent = formatTime(position, playing ? 0 : 2);
      axis.updatePosition(position);
      if (status === 'error') onNotice(state.error);
    }});
    const run = promise => promise.catch(error => { if (!signal.aborted) report(error); });
    function seek(time) {
      if (!player.state.duration) return;
      if (player.state.playing) player.pause();
      run(player.seek(time));
      axis.reveal(time);
    }
    function focusClip(next) {
      const {clips} = session;
      if (!clips.length) return;
      const clip = clips[(next + clips.length) % clips.length];
      session.currentId = clip.id;
      seek(clip.start);
      refresh();
    }
    function edit(method, ...args) {
      session.currentId = review[method](id, session.currentId, ...args);
      refresh();
      renderTasks();
    }
    axis = mountRecordingAxis({
      host: find('.rw-axis'), MB, file, analysis, view: session.view, signal,
      focusClip, seek, notice: onNotice, trim(range, edge) {
        edit('trim', range);
        seek(range[edge]);
      },
    });
    const controls = bindSourceControls({
      player, frame: find('.rw-stage'), canvas: video, play: find('.rw-play'),
      mute: find('.rw-mute'), volume: find('.rw-volume'), fullscreen: find('.rw-full'), report, signal,
    });
    axis.action('prev').onclick = () => focusClip(index() - 1);
    axis.action('next').onclick = () => focusClip(index() + 1);
    axis.action('select').onclick = () => edit('choose', !selected().selected);
    axis.action('ignore').onclick = () => edit(selected().excluded ? 'restoreExcluded' : 'exclude');
    function refreshActions() {
      if (current !== page || page.failed) return;
      const {savedRanges, deliveries} = resultsFor(id);
      const range = selected(), active = range && deliveries.get(key(range));
      const saved = range && savedRanges.get(key(range));
      const keep = selectedRanges(session.clips, savedRanges);
      // A local click can target a different room. The room page already
      // knows which of its own selections were received.
      const blocked = mode === 'room' ? deliveries : new Map([...deliveries].filter(([, job]) => activeDelivery(job)));
      const send = selectedRanges(session.clips, blocked);
      const transfer = transfers.get(id);
      save.disabled = !!transfer || !keep.length;
      upload.disabled = !!transfer || !send.length;
      save.textContent = '保存到本机 (' + keep.length + ')';
      upload.textContent = !send.length && [...deliveries.values()].some(activeDelivery)
        ? '上传中…' : '上传到房间 (' + send.length + ')';
      save.onclick = () => submit(page, 'save', keep);
      upload.onclick = () => submit(page, 'upload', send);
      if (uploadOther) {
        uploadOther.disabled = !!transfer || !send.length;
        uploadOther.onclick = () => submit(page, 'upload', send, {forceDialog: true});
      }
      if (transfer) {
        const target = transfer.action === 'save' ? save : upload;
        const progress = transfer.percent > 0 ? ' · ' + transfer.percent + '%' : '';
        target.textContent = (target === save ? '保存中 ' : '准备上传 ') + Math.min(transfer.done + 1, transfer.total) + '/' + transfer.total + progress;
      }
      badge.hidden = !active && !saved;
      badge.textContent = active ? active.state === 'complete' ? '已上传' : '上传 ' + deliveryPercent(active) + '%' : saved ? '已保存' : '';
      const output = active || saved;
      badge.title = output?.actualRange ? '成片 ' + rangeLabel(output.actualRange) : '';
    }
    function refresh() {
      session.clips = review.getSource(id).clips;
      tag.hidden = !selected();
      tag.textContent = selected() ? rangeLabel(selected()) : '';
      const {deliveries} = resultsFor(id);
      axis.render({clips: session.clips, index: index(), deliveries: [...deliveries.values()]});
      refreshActions();
    }
    Object.assign(page, {refreshActions, refresh});
    refresh();
    renderTasks();
    if (mode === 'local' && !onUpload) {
      const refreshSaved = async () => {
        const previous = results.saved;
        try {
          const {saved} = await recordings.staging.deliveries(id, signal);
          if (signal.aborted || previous !== results.saved) return;
          results.saved = [...previous.filter(item => item.recordingId !== id), ...(saved ?? [])];
          refreshActions();
        } catch (error) {
          if (!signal.aborted) report(error);
        }
      };
      page.refreshSaved = refreshSaved;
      void refreshSaved();
    }
    shell.onkeydown = event => {
      if (event.target.matches('input, textarea') || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === ' ' && !event.target.closest('button')) {
        if (event.shiftKey && selected()) run(player.playRange(selected()));
        else controls.toggle();
      } else if (event.key === '[') axis.action('prev').click();
      else if (event.key === ']') axis.action('next').click();
      else if (event.key.toLowerCase() === 'k' && selected()) axis.action('select').click();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    await player.load({file, origin: analysis.origin, duration: analysis.duration, position: session.position});
  }

  const onWindowFocus = () => {
    if (!disposed) current?.refreshSaved?.();
  };
  if (mode === 'local' && !onUpload) window.addEventListener('focus', onWindowFocus);
  const unsubscribe = recordings.subscribe(receive, error => {
    if (disposed) return;
    disconnected = true;
    closePlayer();
    message.hidden = false;
    renderMessage(resolveWorkspaceMessage(snapshot, null, {disconnected: true}));
    report(error);
    onConnectionError?.(error);
  });
  return {
    currentReview: () => ({activeId, watchRevision: snapshot.watchRevision, sessions: new Map(sessions), cleanupWarnings: [...cleanupWarnings], uploadWarnings: [...uploadWarnings]}),
    pause: () => current?.player?.pause(),
    open, setDeliveries, cancelPending,
    dispose() {
      disposed = true;
      window.removeEventListener('focus', onWindowFocus);
      durations.dispose();
      unsubscribe();
      closePlayer();
      cancelPending();
      sessions.clear();
      shell.remove();
    },
  };
}
