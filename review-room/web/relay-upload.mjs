// XHR exposes progress for outgoing request bodies. Counting successful
// requests alone would make a slow 4 MiB upload look idle for many seconds.
export function uploadChunk(url, {headers, body, signal, onBytes}) {
  signal.throwIfAborted();
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  return new Promise((resolve, reject) => {
    xhr.open("PUT", url);
    xhr.responseType = "json";
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    let sent = 0;
    xhr.upload.onprogress = event => {
      if (event.loaded > sent) onBytes(event.loaded - sent);
      sent = event.loaded;
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(xhr.response?.error || "中转上传失败 (" + xhr.status + ")"));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error("中转传输中断，正在重试"));
    xhr.onabort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once: true});
    xhr.send(body);
  }).finally(() => signal.removeEventListener("abort", abort));
}
