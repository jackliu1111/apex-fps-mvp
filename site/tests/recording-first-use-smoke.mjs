// Invoked by TestDesktopFirstUse with a new helper for each entry point.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {readdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {openRoomMenu, until} from './desktop-helper-harness.mjs';

const [site, room, base, mainAddr, trayAddr, roomAddr] = process.argv.slice(2);
const browser = await chromium.launch({channel:'chrome',timeout:120000});
const errors = [];
function check(name, result) {
  console.log(result ? 'PASS' : 'FAIL', name);
  if (!result) errors.push(name);
}
const enter = async (host, addr, tail='') => {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(70000);
  const picks = [], presence = [], actions = [];
  page.on('pageerror', e=>errors.push(e.message));
  page.on('request', r=>{
    const {pathname} = new URL(r.url());
    if (pathname.endsWith('/pick-dir')) picks.push(r.postDataJSON().scope);
    if (pathname.includes('/presence/')) presence.push(r.method());
    if (pathname==='/local-api/recordings' && r.method()==='POST') actions.push(r.postDataJSON().action);
  });
  await page.goto(host+'/?helper='+addr+tail,{waitUntil:'domcontentloaded'});
  return {page,picks,presence,actions};
};
try {
  console.log('Chrome', browser.version(),'dir',base);
  const launch=await enter(site,trayAddr,'&bind=1');
  await launch.page.waitForSelector('#desktop-target-dialog[open]');
  check('tray chooses watch before asking for invitation',launch.picks.join()==='watch');
  await launch.page.keyboard.press('Escape');
  await launch.page.close();

  const guest=await enter(room,roomAddr);
  const r=guest.page;
  await r.locator('#directEnabled').uncheck();
  await r.fill('#name','首次选片');
  await r.click('#submit');
  await r.waitForSelector('#openMainWorkspace[href*="helper="]');
  await r.click('#localHelperToggle');
  await r.click('#localHelperPickWatch');
  await until(() => guest.picks.includes('watch'));
  check('room opens native watch selection',guest.picks.join()==='watch');
  check('OPFS fallback protects staged clips',guest.presence.includes('GET'));
  check('disk cache cleanup disabled until configured', await r.isDisabled('#localHelperClearCache'));
  await r.click('#localHelperPickCache');
  await r.locator('#localHelperCacheDir').filter({hasText:'Received'}).waitFor();
  await r.click('#localHelperClearCache');
  await r.locator('#localHelperCacheResult').filter({hasText:'暂无可清理的缓存'}).waitFor();
  await r.click('#localHelperDialog [data-close]');
  await r.click('#leave');

  const local=await enter(site,mainAddr);
  const p=local.page;
  const blank=p.locator('#desktop-local .rw-message').filter({hasNotText:'正在读取'});
  await blank.waitFor();
  check('empty watch distinct from empty list',(await blank.innerText()).includes('选择录像监听目录'));
  const actions = p.getByRole('group', {name:'保存与上传'});
  const save = actions.locator('[data-action=save]'), upload = actions.locator('[data-action=upload]');
  check('save and manual upload wait for a selection', await save.isDisabled() && await upload.isDisabled());
  await openRoomMenu(p);
  check('auto-upload remains available without a selection', await actions.locator('#desktop-auto').isVisible());
  check('no extra cache or room shortcut before binding', !(await p.locator('#desktop-local').getByRole('button', {name:'缓存'}).count()) &&
    !(await p.locator('#desktop-room').isVisible()));
  await p.click('#desktop-folder');
  await p.click('#desktop-folder-change');
  await p.locator('.rw-open').filter({hasText:'B.mp4'}).click();
  await p.locator('.rw-play:enabled').waitFor({timeout:180000});
  await rename(join(base,'First'),join(base,'First-moved'));
  check('selection enables manual actions', await save.isEnabled() && await upload.isEnabled());
  await save.click();
  await until(async()=>local.picks.includes('export') || await p.locator('#desktop-notice').isVisible(),60000);
  check('lost output invokes destination picker once',local.picks.join()==='watch,export');
  if(local.picks.includes('export')){
    await p.locator('.rw-badge').filter({hasText:'已保存'}).waitFor();
    const files=await readdir(join(base,'Second'));
    check('one completed output in reselected folder',files.length===1 && files[0].endsWith('.mp4'));
  }
  assert.deepEqual(await readdir(join(base,'First-moved')),[]);
  assert.deepEqual(local.actions,['analyze']);
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
