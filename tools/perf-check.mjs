/**
 * 帧时间验收（M4）：量 raf 间隔的 p95，而不是库自己的 render() 耗时。
 *
 * 为什么必须分开：
 * - `renderer.stats.frame` 只量库那一段（JS 提交），GPU 是异步的，它永远很小；
 * - 真正的"卡不卡"是两次 raf 的间隔 —— 掉一帧就会冒出 33ms，而库内耗时看不出。
 *
 * 判据：p95 ≤ 20ms（vsync 是 16.7，留出计时抖动），且 max < 33ms（一帧都不掉）。
 * 这台机器本来就满帧，所以低档不会更快 —— 它省的是 draw call 与显存。
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const URL = process.env.SHOWROOM_URL ?? 'http://localhost:5178/pages/showroom.html';

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720 },
});

const measure = async (q) => {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(q ? `${URL}?q=${q}` : URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.camera.position.set(-1.0, 1.4, 0.3);
    d.controls.target.set(-3.2, 0.6, -1.5);
    d.controls.update();
  });
  /* 先跑 1 秒让材质编译、贴图上传都过去，否则 p95 里混着"首帧贵" */
  await new Promise((r) => setTimeout(r, 1000));
  await page.evaluate(() => window.__dbg.resetFrameTimes());
  await new Promise((r) => setTimeout(r, 3000));
  const ft = await page.evaluate(() => window.__dbg.frameTimes());
  const draws = await page.evaluate(async () => {
    const out = [];
    for (let i = 0; i < 12; i++) {
      out.push(window.__dbg.stats().drawCalls);
      await new Promise((r) => setTimeout(r, 60));
    }
    return { max: Math.max(...out), min: Math.min(...out) };
  });
  await page.close();
  return { ft, draws, errors };
};

try {
  const base = await measure('');
  const low = await measure('low');

  for (const [name, r] of [['默认', base], ['?q=low', low]]) {
    assert.deepEqual(r.errors, [], `${name} 有页面错误：${r.errors.join('; ')}`);
    assert.ok(r.ft.samples >= 100, `${name} 采样太少：${r.ft.samples}`);
    assert.ok(r.ft.p95 <= 20, `${name} raf p95 ${r.ft.p95.toFixed(1)}ms 超过 20ms`);
    assert.ok(r.ft.max < 33, `${name} 掉了帧：max ${r.ft.max.toFixed(1)}ms（vsync 周期是 16.7）`);
  }
  /* 比 min 不比 max：开了 shadowUpdateHz 之后，有 shadow pass 的那一帧 draw call 会跳回去，
     低档省的是"多数帧"。拿 max 比会得出"一点没省"的错觉。 */
  assert.ok(low.draws.min < base.draws.min,
    `低档没有更省：draw min ${low.draws.min} vs ${base.draws.min}`);

  console.log(`[perf] ok  raf p50 ${base.ft.p50.toFixed(1)} / p95 ${base.ft.p95.toFixed(1)} / max ${base.ft.max.toFixed(1)} ms`
    + ` · 库内 p95 ${base.ft.lib.p95.toFixed(2)}ms`);
  console.log(`[perf] low raf p95 ${low.ft.p95.toFixed(1)}ms`
    + ` · draw ${base.draws.min}~${base.draws.max} → ${low.draws.min}~${low.draws.max}`
    + ` · 库内 p95 ${base.ft.lib.p95.toFixed(2)} → ${low.ft.lib.p95.toFixed(2)}ms`);
} finally {
  await browser.close();
}
