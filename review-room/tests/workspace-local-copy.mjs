import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

// Model the single-origin deployment. Use real room APIs, worker, OPFS and
// separate browser storage for the teammate. Only serve the site assets here.
export async function exerciseLocalCopy(browser, origin) {
  const owner = await browser.newContext();
  const peer = await browser.newContext();
  const site = await owner.newPage();
  const room = await owner.newPage();
  const guest = await peer.newPage();
  const chunks = {put: 0, self: 0, peer: 0};
  for (const [context, key] of [[owner, 'self'], [peer, 'peer']]) {
    context.on('request', r => {
      if (!/\/chunks\/\d+/.test(r.url())) return;
      if (r.method() === 'PUT') chunks.put++;
      if (r.method() === 'GET') chunks[key]++;
    });
  }
  try {
    await site.route(origin + '/workspace/*', route => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({path: fileURLToPath(new URL('../../site/' + name, import.meta.url))});
    });
    await site.goto(origin + '/api/config');
    await room.goto(origin);
    await room.fill('#name', 'Host');
    await room.click('#submit');
    await room.waitForSelector('#room:not([hidden])');
    await room.click('#inviteButton');
    const inviteUrl = await room.inputValue('#invite');
    const pass = await room.inputValue('#sharePass');
    await room.click('#inviteDialog [data-close]');
    const fingerprint = await site.evaluate(async ({room, pass}) => {
      const {createRoomUploadQueue} = await import('/workspace/room-upload-queue.mjs');
      const {computeFileFingerprint, probeVideoMetadata} = await import('/workspace/room-upload-staging.mjs');
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle('demo.mp4', {create: true});
      await (await fetch('/workspace/demo-apex-clip.mp4')).body.pipeTo(await handle.createWritable());
      const file = await handle.getFile();
      const metadata = await probeVideoMetadata(file);
      const fingerprint = await computeFileFingerprint(file);
      window.queue = createRoomUploadQueue({stager: {stage: async () => ({file, metadata, fingerprint})}});
      await queue.bindRoom({mode: 'join', origin: location.origin, room, pass, nickname: 'Source'});
      return fingerprint;
    }, {room: new URL(inviteUrl).searchParams.get('room'), pass});
    await guest.goto(inviteUrl);
    await guest.fill('#name', 'Peer');
    await guest.fill('#pass', pass);
    await guest.click('#submit');
    await guest.waitForSelector('#room:not([hidden])');
    await site.unrouteAll();
    await site.evaluate(() => queue.enqueue({batch: {}, clips: [{id:'one', start:0, end:14}]}));
    await site.waitForFunction(() => ['completed','failed'].includes(queue.snapshot().tasks[0].status));
    assert.equal(await site.evaluate(() => queue.snapshot().tasks[0].error), null);
    for (const page of [room, guest]) {
      await page.waitForFunction(() => document.querySelector('#player').videoWidth > 0);
      const digest = await page.evaluate(async () => {
        const {fingerprintVideo} = await import('/file-fingerprint.mjs');
        return fingerprintVideo(await (await fetch(document.querySelector('#player').src)).blob());
      });
      assert.equal(digest, fingerprint);
      assert.equal(await page.textContent('#activeOwner'), 'Source');
    }
    console.log('Workspace upload, owner reads, guest reads', chunks);
    await site.close();
    await room.reload();
    await room.waitForFunction(() => document.querySelector('#player').videoWidth > 0);
    assert.equal(await room.textContent('#activeOwner'), 'Source');
    assert.deepEqual(chunks, {put: 2, self: 0, peer: 2});
  } finally {
    if (!site.isClosed()) await site.evaluate(() => window.queue?.dispose()).catch(() => {});
    await Promise.all([owner.close(), peer.close()]);
  }
}
