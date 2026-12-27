export async function dropRecording(page, selector, file) {
  const cdp = await page.context().newCDPSession(page);
  const target = page.locator(selector);
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    await cdp.send("Input.dispatchDragEvent", {
      type, x: box.x + box.width / 2, y: box.y + box.height / 2,
      data: {items: [], files: [file], dragOperationsMask: 1},
    });
  }
  await cdp.detach();
}
