import {createCutStaging, stageSelection} from "./manual-cut-staging.mjs";
import {formatBytes} from "./clip-status.mjs";

const byId = id => document.getElementById(id);
const percent = value => Math.floor(100 * value) + "%";
const labels = {
  picking: "选取中", dropped: "待选择", analyzing: "分析中",
  selecting: "待确认", cutting: "剪辑中", registering: "登记中", retry: "待重试",
  canceling: "撤回中", cancelRetry: "待撤回",
};

function clock(seconds) {
  const cs = Math.round(seconds * 100);
  const pad = n => String(n).padStart(2, "0");
  return pad(Math.floor(cs / 6000)) + ":" + pad(Math.floor(cs / 100) % 60) + "." + pad(cs % 100);
}

const interval = clip => clock(clip.start) + " – " + clock(clip.end);
const rangeLabel = clip => interval(clip) + " · " + (clip.end - clip.start).toFixed(2) + " 秒";

function failure(error) {
  if (error.name === "QuotaExceededError") return "浏览器暂存空间不足，请腾出空间后重试。";
  if (error.name === "NotAllowedError") return "无法读取录像或写入临时文件，请重新选择";
  return error.message || "请重试";
}

export function mountManualCut({session, share, shareWhole, cancelShare, onChange}) {
  const dialog = byId("cutDialog"), drop = byId("cutFileDrop");
  const input = byId("cutFileInput"), pick = byId("cutFilePick"), whole = byId("cutShareWhole");
  const name = byId("cutFileName"), intro = byId("cutFileIntro"), status = byId("cutFileStatus");
  const choices = byId("cutFileChoices"), preview = byId("cutFilePreview");
  const editor = byId("cutFileEditor"), focus = byId("cutFileFocus");
  const earlier = byId("cutFileEarlier"), later = byId("cutFileLater"), restore = byId("cutFileRestore");
  const summary = byId("cutFileSummary"), overlap = byId("cutFileOverlap");
  const confirm = byId("cutFileConfirm"), cancel = byId("cutFileCancel");
  const stage = createCutStaging(session);
  let job;

  function message(text, tone = "") {
    status.hidden = !text;
    status.dataset.tone = tone;
    status.textContent = text;
  }

  function setJob(next) {
    job = next;
    const selecting = job?.phase === "selecting";
    const retry = job?.phase === "retry";
    const cancelRetry = job?.phase === "cancelRetry";
    const dropped = job?.phase === "dropped";
    name.textContent = dropped ? job.files.map(file => file.name).join("、") : job?.file?.name || "";
    name.hidden = !name.textContent;
    intro.hidden = !!job;
    pick.hidden = dropped ? job.files.length !== 1 : !!job;
    whole.hidden = !!job && !dropped;
    cancel.hidden = !job;
    cancel.disabled = job?.phase === "registering" || job?.phase === "canceling";
    cancel.textContent = cancelRetry ? "仅删除临时文件" : retry ? "撤回分享" : "取消";
    choices.hidden = !selecting;
    if (!selecting) summary.hidden = overlap.hidden = true;
    confirm.hidden = !selecting && !retry && !cancelRetry;
    if (retry) confirm.textContent = "重试分享";
    if (cancelRetry) confirm.textContent = "重试撤回";
    onChange();
  }

  function closePreview() {
    editor.hidden = true;
    earlier.onclick = later.onclick = restore.onclick = null;
    choices.querySelector("[aria-current]")?.removeAttribute("aria-current");
    preview.ontimeupdate = null;
    if (preview.src) {
      preview.pause();
      URL.revokeObjectURL(preview.src);
      preview.removeAttribute("src");
      preview.load();
    }
    preview.hidden = true;
  }

  function reset(text, tone) {
    job?.controller?.abort();
    if (job?.pending) void discard(job.pending);
    closePreview();
    choices.replaceChildren();
    input.value = "";
    setJob(null);
    message(text, tone);
  }

  function play(clip) {
    if (!preview.src) preview.src = URL.createObjectURL(job.file);
    preview.hidden = false;
    preview.currentTime = clip.start;
    preview.ontimeupdate = () => {
      if (!preview.paused && preview.currentTime >= clip.end) {
        preview.pause();
        preview.currentTime = clip.end;
      }
    };
    preview.play().catch(error => {
      if (error.name !== "AbortError" && !preview.hidden) message("浏览器无法预览原录像，可按下方范围选片。");
    });
  }

  function selected() {
    return Array.from(choices.querySelectorAll("input:checked"), cb => {
      const index = Number(cb.value);
      return {index, clip: job.ranges[index]};
    });
  }

  function updateConfirm() {
    const batch = selected(), count = batch.length;
    confirm.disabled = !count;
    confirm.textContent = count ? "确认分享 " + count + " 段至本房间" : "请先勾选片段";
    summary.hidden = !count;
    const total = batch.reduce((seconds, {clip}) => seconds + (clip.end - clip.start), 0);
    summary.textContent = count === 1 ? "将分享 " + interval(batch[0].clip) : "已勾选 " + count + " 段，共 " + total.toFixed(2) + " 秒";
    if (batch.some(({clip}) => clip.start === 0 && clip.end === job.record.duration)) summary.textContent += " · 包含整份原录像";
    const next = job.ranges.findIndex((clip, i, ranges) => i > 0 && clip.start < ranges[i-1].end);
    overlap.hidden = next < 0;
    if (next >= 0) overlap.textContent = "第 " + next + "、" + (next + 1) + " 段有重叠，同时分享会有重复画面。";
  }

  function edit(index, action) {
    const row = choices.children[index];
    if (job?.phase !== "selecting" || row.querySelector("input").disabled) return;
    const {ranges, record} = job;
    const previous = ranges[index], original = record.candidates[index];
    let part = "预览选片", clip = previous, playback = clip;
    if (action === "earlier") {
      clip = {...previous, start: Math.max(0, previous.start - 5)};
      playback = {start: clip.start, end: previous.start};
      part = "新增开头";
    } else if (action === "later") {
      clip = {...previous, end: Math.min(record.duration, previous.end + 5)};
      playback = {start: previous.end, end: clip.end};
      part = "新增结尾";
    } else if (action === "restore") {
      playback = clip = original;
    }
    ranges[index] = clip;
    row.querySelector("span").textContent = rangeLabel(clip);
    choices.querySelector("[aria-current]")?.removeAttribute("aria-current");
    row.setAttribute("aria-current", "true");
    editor.hidden = false;
    focus.textContent = "第 " + (index + 1) + " 段 · " + part + " " + interval(playback);
    earlier.disabled = clip.start === 0;
    later.disabled = clip.end === record.duration;
    restore.disabled = clip === original;
    earlier.onclick = () => edit(index, "earlier");
    later.onclick = () => edit(index, "later");
    restore.onclick = () => edit(index, "restore");
    updateConfirm();
    play(playback);
  }

  function choose(record) {
    for (const [index, clip] of record.candidates.entries()) {
      const row = document.createElement("div"), label = document.createElement("label");
      const cb = document.createElement("input"), view = document.createElement("button");
      cb.type = "checkbox";
      cb.value = String(index);
      cb.onchange = updateConfirm;
      const details = document.createElement("span");
      details.textContent = rangeLabel(clip);
      label.append(cb, details);
      view.type = "button";
      view.textContent = "预览与调整";
      view.onclick = () => edit(index);
      row.append(label, view);
      choices.append(row);
    }
    setJob({...job, phase: "selecting", record, ranges: record.candidates.slice()});
    message("本机预览。确认后只分享勾选范围，不另存成片。");
    updateConfirm();
  }

  async function analyze(file) {
    const controller = new AbortController(), {signal} = controller;
    setJob({phase: "analyzing", file, controller});
    message("正在本机读取录像…");
    try {
      const {analyzeRecording} = await import("./manual-cut-engine.mjs");
      const record = await analyzeRecording(file, signal, value => message("本机分析中 · " + percent(value)));
      signal.throwIfAborted();
      if (!record.candidates.length) return reset("没有发现候选片段，未分享原录像。");
      choose(record);
    } catch (error) {
      if (!signal.aborted) reset("分析失败，未分享原录像。" + failure(error), "error");
    }
  }

  async function discard({directory, artifact}) {
    await directory.removeEntry(artifact.fileHandle.name).catch(() => {});
  }

  function resumeSelection(completed) {
    for (const {index} of completed) {
      const row = choices.children[index], box = row.querySelector("input");
      box.checked = false;
      box.disabled = row.querySelector("button").disabled = true;
      box.labels[0].append(" · 已加入");
    }
    const {file, record, ranges, controller} = job;
    setJob({phase: "selecting", file, record, ranges, controller, shared: job.shared || completed.length > 0});
    updateConfirm();
  }

  async function submit() {
    if (job?.phase !== "selecting" && job?.phase !== "retry") return;
    const batch = job.batch || selected();
    if (!batch.length) return;
    const {record, controller} = job, {signal} = controller;
    let pending = job.pending;
    let bytes = job.bytes || 0;
    closePreview();
    try {
      for (let i = job.added || 0; i < batch.length; i++) {
        signal.throwIfAborted();
        const position = (i + 1) + "/" + batch.length;
        if (!pending) {
          setJob({...job, phase: "cutting", added: i});
          const progress = value => {
            if (!signal.aborted) message("本机剪辑 " + position + " · " + percent(value));
          };
          progress(0);
          const {trimSelection} = await import("./manual-cut-engine.mjs");
          const directory = await stage.directory();
          const artifact = await trimSelection(record, batch[i], directory, signal, progress);
          pending = await stageSelection(directory, artifact);
        }
        try {
          signal.throwIfAborted();
          setJob({...job, phase: "registering", pending: null});
          message("正在加入复盘清单 " + position);
          const id = await share(pending.artifact, {operationId: pending.operationId}, signal);
          stage.keep(id, pending.artifact.fileHandle);
          bytes += pending.artifact.size;
          pending = null;
        } catch (error) {
          const registrationRejected = [400, 401, 403, 404, 413, 507].includes(error.status);
          if (!signal.aborted && !registrationRejected) {
            setJob({...job, phase: "retry", batch, pending, bytes});
            return message("尚未确认分享结果 " + position + "。重试会沿用这段选片。撤回将停止后续分享。", "error");
          }
          await discard(pending);
          throw error;
        }
      }
      if (!signal.aborted) reset(batch.length + " 段已加入复盘清单（" + formatBytes(bytes) + "）。传完再关页面。", "success");
    } catch (error) {
      if (signal.aborted) return;
      const added = job.added ? job.added + " 段已加入复盘清单。" : "";
      if (job.phase === "cutting" && error.code === "clip_too_large") {
        const number = batch[job.added].index + 1;
        resumeSelection(batch.slice(0, job.added));
        return message(added + "第 " + number + " 段超过 2 GB。请恢复原范围或取消勾选后再分享。", "error");
      }
      if (job.phase === "cutting" && error.name === "QuotaExceededError") {
        resumeSelection(batch.slice(0, job.added));
        return message(added + "浏览器暂存空间不足。已保留勾选，腾出空间后再点「确认分享」。", "error");
      }
      reset(added + "分享失败，未发送原录像。" + failure(error), "error");
    }
  }

  async function withdraw() {
    const {pending, controller} = job, {signal} = controller;
    setJob({...job, phase: "canceling"});
    message("正在撤回未传输的选片…");
    try {
      await cancelShare(pending.operationId, signal);
      await discard(pending);
      if (signal.aborted) return;
      job.pending = null;
      reset("已撤回本段，后续选片已停止分享。");
    } catch (error) {
      if (signal.aborted) return;
      setJob({...job, phase: "cancelRetry"});
      message("未确认撤回，临时文件已保留。" + (error.status ? error.message + "。" : "请重连后重试撤回。") +
        "仅删除临时文件后，清单中可能仍有未传输的片段。", "error");
    }
  }

  function offer(files) {
    if (!dialog.open) byId("autoCut").click();
    if (job) return message("请先完成或取消当前剪辑，再拖入新的录像。", "error");
    setJob({phase: "dropped", files});
    message(files.length === 1 ? "先在本机剪辑，或把整个文件分享给本房间。" : "将整段分享这 " + files.length + " 份文件。要先剪辑，请每次拖入一份。");
  }

  function takeFile(file) {
    if (!job) void analyze(file);
  }

  input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (file) void analyze(file);
    else reset("");
  };
  input.oncancel = () => reset("");
  pick.onclick = () => {
    if (job?.phase === "dropped") return analyze(job.files[0]);
    setJob({phase: "picking"});
    message("请选择一份原录像");
    input.click();
  };
  byId("chooseCut").onclick = () => {
    byId("autoCut").click();
    if (!job) pick.click();
  };
  whole.onclick = () => {
    const files = job?.files;
    reset("");
    dialog.close();
    if (files) shareWhole(files);
    else byId("addClips").click();
  };
  confirm.onclick = () => job?.phase === "cancelRetry" ? withdraw() : submit();
  cancel.onclick = () => {
    if (job?.phase === "retry") return withdraw();
    if (job?.phase === "cancelRetry") return reset("若清单里仍有未传输的片段，请手动移除。");
    reset(job?.added || job?.shared ? "已停止，已加入清单的片段继续传输。" : "已取消，未分享原录像。");
  };
  dialog.onclose = () => {
    closePreview();
    if (job?.phase === "dropped") reset("");
  };
  dialog.ondragover = event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = job ? "none" : "copy";
    drop.classList.toggle("dragging", !job);
  };
  dialog.ondragleave = () => drop.classList.remove("dragging");
  dialog.ondrop = event => {
    event.preventDefault();
    drop.classList.remove("dragging");
    if (job) return;
    const files = event.dataTransfer.files;
    if (files.length !== 1 || !files[0].size) return message("请拖入一份原录像。", "error");
    takeFile(files[0]);
  };

  return {
    get busy() { return !!job; },
    get label() { return labels[job?.phase]; },
    offer, takeFile,
    stop() { reset(""); },
    removeClip: stage.removeClip,
    dispose(remove) {
      reset("");
      input.onchange = input.oncancel = pick.onclick = whole.onclick = confirm.onclick = cancel.onclick = null;
      byId("chooseCut").onclick = dialog.onclose = dialog.ondragover = dialog.ondragleave = dialog.ondrop = null;
      return stage.dispose(remove);
    },
  };
}
