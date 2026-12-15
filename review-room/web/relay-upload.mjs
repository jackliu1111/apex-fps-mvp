function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, {once: true});
  });
}

// Reserve at dispatch, before XHR. Replanning and aborting jobs cannot
// refund time for a body already handed to the browser.
export function createUploadBudget() {
  let available = 0;
  return async (bytes, getRate, signal) => {
    while (getRate() > 0) {
      signal.throwIfAborted();
      const delay = available - performance.now();
      if (delay <= 0) {
        available = performance.now() + bytes * 1000 / getRate();
        return;
      }
      await sleep(Math.min(delay, 150), signal);
    }
  };
}

export async function uploadChunk(url, {headers, body, signal, onBytes, rateBytesPerSec = 0}) {
  signal.throwIfAborted();
  if (rateBytesPerSec > 0) url += "?rate=" + rateBytesPerSec;
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  await new Promise((resolve, reject) => {
    xhr.open("PUT", url);
    xhr.responseType = "json";
    xhr.timeout = 120000;
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    let sent = 0;
    xhr.upload.onprogress = event => {
      if (event.loaded > sent) onBytes(event.loaded - sent);
      sent = event.loaded;
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(Object.assign(new Error(xhr.response?.error || "中转上传失败 (" + xhr.status + ")"), {status: xhr.status}));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error("中转传输中断，正在重试"));
    xhr.onabort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once: true});
    xhr.send(body);
  }).finally(() => signal.removeEventListener("abort", abort));
}
