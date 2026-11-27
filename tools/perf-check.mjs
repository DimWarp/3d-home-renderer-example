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
    /* 库内统计默认关（M4-5）：本脚本就是要读它的，先打开（分段数据用） */
    d.setStats({ enabled: true, gpu: true });
  });
  /* 先跑 1 秒让材质编译、贴图上传都过去，否则 p95 里混着"首帧贵" */
  await new Promise((r) => setTimeout(r, 1000));
  await page.evaluate(() => window.__dbg.resetFrameTimes());
  await new Promise((r) => setTimeout(r, 3000));
  const ft = await page.evaluate(() => window.__dbg.frameTimes());
  const seg = await page.evaluate(() => window.__dbg.frameSeg());
  const draws = await page.evaluate(async () => {
    const out = [];
    for (let i = 0; i < 12; i++) {
      out.push(window.__dbg.stats().drawCalls);
      await new Promise((r) => setTimeout(r, 60));
    }
    return { max: Math.max(...out), min: Math.min(...out) };
  });
  await page.close();
  return { ft, draws, seg, errors };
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

  /* ── 分段守恒（M4-4）：同一帧里，各段之和必须 ≈ 包住 composer.render 的外框 ──
     只在 last 上验：各段的 p50 来自不同的帧子集（shadow 节流帧根本不进窗口），
     p50 相加 ≠ 总提交的 p50 —— 那不是漏记，是口径。 */
  for (const [name, r] of [['默认', base], ['?q=low', low]]) {
    assert.ok(r.seg, `${name} stats.segments 为空`);
    const segs = r.seg.last.segments;
    const sum = Object.values(segs).reduce((acc, v) => acc + v, 0);
    const tol = Math.max(0.3, r.seg.last.submit * 0.15);
    assert.ok(Math.abs(sum - r.seg.last.submit) <= tol,
      `${name} 分段之和 ${sum.toFixed(2)}ms ≠ 外框 ${r.seg.last.submit.toFixed(2)}ms（分段漏记）`);
    const cols = Object.entries(r.seg.passes)
      .map(([k, p]) => `${k} ${p.cpu.p50.toFixed(2)}${p.gpu ? `/${p.gpu.p50.toFixed(2)}` : ''}`)
      .join(' · ');
    console.log(`[perf] ${name} 分段 p50 提交/GPU(ms): ${cols}`
      + ` · GPU 整帧 ${r.seg.frame ? r.seg.frame.p50.toFixed(2) : '—'}`
      + ` · 同帧之和/外框 ${sum.toFixed(2)}/${r.seg.last.submit.toFixed(2)}`
      + ` · 扩展 ${r.seg.gpu ? '有' : '无'}`);
  }

  console.log(`[perf] ok  raf p50 ${base.ft.p50.toFixed(1)} / p95 ${base.ft.p95.toFixed(1)} / max ${base.ft.max.toFixed(1)} ms`
    + ` · 库内 p95 ${base.ft.lib.p95.toFixed(2)}ms`);
  console.log(`[perf] low raf p95 ${low.ft.p95.toFixed(1)}ms`
    + ` · draw ${base.draws.min}~${base.draws.max} → ${low.draws.min}~${low.draws.max}`
    + ` · 库内 p95 ${base.ft.lib.p95.toFixed(2)} → ${low.ft.lib.p95.toFixed(2)}ms`);

  /* ── 统计开关（M4-5）：enabled=false → segments null + frame 归零 + 窗口清空；重开恢复 ── */
  {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
    await new Promise((r) => setTimeout(r, 1000));   // 先跑起来

    /* 默认关闭（M4-5）：不碰开关，统计就是空的 */
    const def = await page.evaluate(() => ({
      seg: window.__dbg.frameSeg(),
      frame: window.__dbg.stats().frame,
    }));
    assert.equal(def.seg, null, '统计必须默认关闭（segments 为 null）');
    assert.equal(def.frame.samples, 0, '统计必须默认关闭（frame 归零）');

    const off = await page.evaluate(async () => {
      const d = window.__dbg;
      d.setStats({ enabled: false });
      await new Promise((r) => setTimeout(r, 300));   // 跑几帧确认没有新样本
      return {
        seg: d.frameSeg(),
        frame: d.stats().frame,
        statsStillAlive: typeof d.stats().rebuilds === 'number',
      };
    });
    assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
    assert.equal(off.seg, null, '关掉统计后 stats.segments 必须是 null');
    assert.equal(off.frame.samples, 0, '关掉统计后 stats.frame 必须归零');
    assert.ok(off.statsStillAlive, '统计关掉不影响 stats 其余字段');

    const back = await page.evaluate(async () => {
      const d = window.__dbg;
      d.setStats({ enabled: true, gpu: true });
      await new Promise((r) => setTimeout(r, 500));
      return { seg: d.frameSeg(), frameSamples: d.stats().frame.samples };
    });
    assert.ok(back.seg, '重新打开后 segments 要恢复');
    assert.ok(back.frameSamples > 0, '重新打开后 frame 从零开始积累');
    assert.ok(Object.values(back.seg.passes).some((p) => p.cpu.samples > 0), '重开后各段开始进样本');

    const gpuOff = await page.evaluate(async () => {
      const d = window.__dbg;
      d.setStats({ gpu: false });
      await new Promise((r) => setTimeout(r, 300));
      const seg = d.frameSeg();
      return {
        gpuBit: seg?.gpu,
        gpuNull: seg ? Object.values(seg.passes).every((p) => p.gpu === null) : false,
        cpuAlive: seg ? Object.values(seg.passes).some((p) => p.cpu.samples > 0) : false,
      };
    });
    assert.equal(gpuOff.gpuBit, false, 'gpu=false 后快照 gpu 位翻 false');
    assert.ok(gpuOff.gpuNull, 'gpu=false 后所有 GPU 列为 null');
    assert.ok(gpuOff.cpuAlive, 'gpu=false 不影响 CPU 分段');
    await page.close();
    console.log('[perf] ok  统计默认关 · 开关：开→积累，关→null/归零，gpu=false 只停查询');
  }
} finally {
  await browser.close();
}
