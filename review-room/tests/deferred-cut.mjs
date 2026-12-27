import assert from "node:assert/strict";

export async function assertDeferredCut(page, recording, release, expectDownload) {
  const roomOrigin = new URL(page.url()).origin;
  const paths = new Set();
  const downloads = [];
  function capture(request) {
    const {origin, pathname} = new URL(request.url());
    if (pathname.endsWith(".onnx")) downloads.push(pathname);
    if (origin === roomOrigin && (/\.m?js$/.test(pathname) || pathname.includes("/assets/"))) {
      paths.add(pathname);
    }
  }
  page.context().on("request", capture);
  try {
    await page.click("#autoCut");
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.click("#cutFilePick")]);
    await picker.setFiles(recording);
    await page.locator("#cutFileChoices input").first().waitFor({timeout: 45000});
    await page.click("#cutFileCancel");
    await page.click("#cutDialog [data-close]");
  } finally {
    page.context().off("request", capture);
  }
  const prefix = "/_web/" + release + "/";
  for (const path of paths) assert(path.startsWith(prefix), `deferred page fetched ${path}`);
  for (const path of [
    "manual-cut-engine.mjs", "cut/inference-worker.js", "assets/efficientsed/model.json", "assets/vendor/ort.wasm.min.mjs",
  ]) {
    assert(paths.has(prefix + path), `missing release asset ${path}`);
  }
  assert.equal(downloads.length, expectDownload ? 1 : 0, JSON.stringify(downloads));
  console.log("PASS analyzed recording on", release, "ONNX requests", downloads.length);
}
