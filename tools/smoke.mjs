/**
 * 烟测（L0）：10 秒内回答一个问题 —— 页面还能不能打开、装配有没有炸、关键口子还在不在。
 *
 * 它不是验收：不点按钮、不拖滑杆、不比像素。那些是 L1~L3（见 docs/coverage.md 的「验收分级」）。
 * 为什么需要它：这套页面打开一次要装配 24 个 GLB（26.8MB），跑一条真正的验收要 4~5 分钟。
 * "改完先看看有没有炸"如果借真验收来做，代价就是每次五分钟。
 *
 * 用法：node tools/smoke.mjs [url]
 * 退出码 0 = 页面活着；1 = 打不开 / 有报错 / 关键口子丢了。
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const T0 = Date.now();
let tLaunch = 0;
fs.mkdirSync('.cache', { recursive: true });

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});

const tAfterLaunch = Date.now();
tLaunch = tAfterLaunch - T0;

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  const gotoMs = Date.now() - T0;
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 30000 });
  const readyMs = Date.now() - T0;

  const tEval = Date.now();
  const shape = await page.evaluate(() => {
    const d = window.__dbg;
    const desc = d.renderer.describe();
    return {
      items: d.objects.length,
      lights: Array.isArray(desc.lights) ? desc.lights.length : -1,
      params: desc.params.length,
      imgLights: d.lightsGizmos().slots.length,
      hud: document.getElementById('hud')?.textContent?.trim().slice(0, 24) ?? '',
      hasMood: typeof d.mood?.set === 'function',
      hasLamp: typeof d.lamp?.select === 'function',
      fps: d.stats?.()?.fps ?? null,
    };
  });

  const evalMs = Date.now() - tEval;
  /* 断言只挑"炸了就一定看得见"的：页面上有没有东西、口子在不在、
     有没有报错。数值是否正确交给 L1~L3，别在烟测里重复。 */
  const bad = [];
  if (!(shape.items > 0)) bad.push(`物件数 ${shape.items}`);
  if (!(shape.lights > 0)) bad.push(`灯槽数 ${shape.lights}`);
  if (!(shape.params > 20)) bad.push(`渲染参数数 ${shape.params}`);
  if (!shape.hasMood || !shape.hasLamp) bad.push('mood / lamp 钩子丢了');
  if (errors.length) bad.push(`${errors.length} 条报错：${errors[0].slice(0, 120)}`);

  /* 截图在这台机器上一次要 8~10 秒（无头软件光栅），默认不拍。
     要人眼看一下加 `SMOKE_SHOT=1`。 */
  let shotMs = 0;
  if (process.env.SMOKE_SHOT) {
    const tShot = Date.now();
    await page.screenshot({ path: '.cache/smoke.png' });
    shotMs = Date.now() - tShot;
  }

  if (bad.length) {
    console.error(`smoke ✗ ${bad.join(' · ')}`);
    process.exit(1);
  }
  const ms = Date.now() - T0;
  console.log(`smoke ✓ ${shape.items} 件 / ${shape.lights} 盏灯 / ${shape.params} 个参数`
    + ` · 装配 ${(readyMs / 1000).toFixed(1)}s · 总 ${(ms / 1000).toFixed(1)}s`
    + `（launch ${tLaunch}ms / 导航 ${gotoMs - tLaunch}ms / 取数 ${evalMs}ms`
    + (shotMs ? ` / 截图 ${shotMs}ms` : '') + '）');
} finally {
  const tClose = Date.now();
  await browser.close();
  if (process.env.SMOKE_DEBUG) console.error(`close ${Date.now() - tClose}ms`);
}
