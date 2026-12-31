import {clipTitle} from "./clip-status.mjs";

export function recoveryOrder(clips, active, next) {
  const rank = id => id === active ? 0 : id === next ? 1 : 2;
  return [...clips].sort((a, b) => rank(a.id) - rank(b.id));
}

export function needsCopy(clip, online) {
  return (clip.cloudPurged || clip.interrupted) &&
    online.some(member => clip.progress[member.id] !== 1);
}

export function confirmRecovery(clips, {add = false, relay = true} = {}) {
  const dialog = document.getElementById("recoverDialog");
  if (dialog.open) return Promise.resolve("cancel");
  dialog.returnValue = "cancel";
  document.getElementById("recoverTitle").textContent = add ? "清单里已有这段录像" : "用本机副本帮队友补齐片段";
  document.getElementById("recoverHint").textContent = relay ?
    "确认后会校验文件，再通过服务器中转发给本房队友。保留原顺序和标注。" :
    "只有你缺少这段录像。找回后可以直接继续看，无须上传。";
  document.getElementById("recoverNames").replaceChildren(...clips.map(clip => {
    const li = document.createElement("li");
    li.textContent = [clipTitle(clip), clip.sourceFileName].filter(Boolean).join(" · ");
    return li;
  }));
  document.getElementById("recoverAdd").hidden = !add;
  document.getElementById("recoverConfirm").textContent = relay ? "补传 " + clips.length + " 段" : "找回这段";
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue), {once: true}));
}

export function localChecks(priority) {
  let running = 0;
  const pending = [];
  function run() {
    if (running >= 2 || !pending.length) return;
    const next = pending.findIndex(item => item.id === priority());
    const [item] = pending.splice(Math.max(0, next), 1);
    running++;
    item.task().then(item.resolve, item.reject).finally(() => {
      running--;
      run();
    });
  }
  return (id, task) => new Promise((resolve, reject) => {
    pending.push({id, task, resolve, reject});
    run();
  });
}
