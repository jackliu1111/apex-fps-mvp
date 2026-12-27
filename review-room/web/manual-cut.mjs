import {createCutStaging} from "./manual-cut-staging.mjs";

const byId = id => document.getElementById(id);
const percent = value => Math.floor(100 * value) + "%";
const labels = {
  picking: "选取中", dropped: "待选择", analyzing: "分析中",
  selecting: "待确认", cutting: "剪辑中", registering: "登记中",
};

function clock(seconds) {
  const cs = Math.round(seconds * 100);
  const pad = n => String(n).padStart(2, "0");
  return pad(Math.floor(cs / 6000)) + ":" + pad(Math.floor(cs / 100) % 60) + "." + pad(cs % 100);
}

function failure(error) {
  if (error.name === "QuotaExceededError") return "浏览器缓存空间不足，请清理后重试";
  if (error.name === "NotAllowedError") return "无法读取录像或写入临时文件，请重新选择";
  return error.message || "请重试";
}

export function mountManualCut({session, share, shareWhole, onChange}) {
  const dialog = byId("cutDialog"), drop = byId("cutFileDrop");
  const input = byId("cutFileInput"), pick = byId("cutFilePick"), whole = byId("cutShareWhole");
  const name = byId("cutFileName"), intro = byId("cutFileIntro"), status = byId("cutFileStatus");
  const choices = byId("cutFileChoices"), preview = byId("cutFilePreview");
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
    const dropped = job?.phase === "dropped";
    name.textContent = dropped ? job.files.map(file => file.name).join("、") : job?.file?.name || "";
    name.hidden = !name.textContent;
    intro.hidden = !!job;
    pick.hidden = dropped ? job.files.length !== 1 : !!job;
    whole.hidden = !!job && !dropped;
    cancel.hidden = !job;
    cancel.disabled = job?.phase === "registering";
    choices.hidden = confirm.hidden = !selecting;
    onChange();
  }

  function closePreview() {
    if (preview.src) {
      URL.revokeObjectURL(preview.src);
      preview.removeAttribute("src");
      preview.load();
    }
    preview.hidden = true;
  }

  function reset(text, tone) {
    job?.controller?.abort();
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
      if (preview.currentTime >= clip.end) preview.pause();
    };
    preview.play().catch(error => {
      if (error.name !== "AbortError" && !preview.hidden) message("浏览器无法预览原录像，可按下方范围选片。");
    });
  }

  function selected() {
    return Array.from(choices.querySelectorAll("input:checked"), cb => Number(cb.value));
  }

  function updateConfirm() {
    const count = selected().length;
    confirm.disabled = !count;
    confirm.textContent = count ? "确认分享 " + count + " 段至本房间" : "请先勾选片段";
  }

  function choose(record) {
    for (const [index, clip] of record.candidates.entries()) {
      const row = document.createElement("div"), label = document.createElement("label");
      const cb = document.createElement("input"), view = document.createElement("button");
      cb.type = "checkbox";
      cb.value = String(index);
      cb.onchange = updateConfirm;
      label.append(cb, clock(clip.start) + " – " + clock(clip.end) + " · " + (clip.end - clip.start).toFixed(2) + " 秒");
      view.type = "button";
      view.textContent = "预览";
      view.onclick = () => play(clip);
      row.append(label, view);
      choices.append(row);
    }
    setJob({...job, phase: "selecting", record});
    message("仅在本机预览。确认后按勾选范围精确裁切并分享给队友，不另存成片。");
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

  async function submit() {
    if (job?.phase !== "selecting") return;
    const indices = selected();
    if (!indices.length) return;
    const {record, controller} = job, {signal} = controller;
    closePreview();
    setJob({...job, phase: "cutting", added: 0});
    try {
      const {trimSelection} = await import("./manual-cut-engine.mjs");
      for (const [i, index] of indices.entries()) {
        signal.throwIfAborted();
        if (i > 0) setJob({...job, phase: "cutting", added: i});
        const progress = value => {
          if (!signal.aborted) message("本机剪辑 " + (i + 1) + "/" + indices.length + " · " + percent(value));
        };
        progress(0);
        const directory = await stage.directory();
        const artifact = await trimSelection(record, index, directory, signal, progress);
        try {
          signal.throwIfAborted();
          setJob({...job, phase: "registering"});
          message("正在加入复盘清单 " + (i + 1) + "/" + indices.length);
          const id = await share(artifact, {}, signal);
          stage.keep(id, artifact.fileHandle);
        } catch (error) {
          await directory.removeEntry(artifact.fileHandle.name).catch(() => {});
          throw error;
        }
      }
      if (!signal.aborted) reset(indices.length + " 段已加入复盘清单，可在清单查看传输进度。", "success");
    } catch (error) {
      if (!signal.aborted) reset((job.added ? job.added + " 段已加入复盘清单。" : "") +
        "分享失败，未发送原录像。" + failure(error), "error");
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
  confirm.onclick = submit;
  cancel.onclick = () => reset(job?.added ? "已停止，已加入清单的片段继续传输。" : "已取消，未分享原录像。");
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
