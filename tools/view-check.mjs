/**
 * 验收：右下角「复制相机视角」。
 *
 * 断言：
 *   · 按钮在右下角、可点，点完剪贴板里是「一行摘要 + 一行 JSON」
 *   · JSON 里有 cam / size / render / scene，和 __dbg.view() 一致
 *   · render 是库的 `getRenderState()` 快照（不缓存，键就是 setRender 的键）
 *   · __dbg.setView(json) 能把机位、后期参数、选中态、门的开合原样摆回去
 *   · 场景有未保存改动时 dirty=true（贴给别人的机位才对得上）
 *
 * 用法：node tools/view-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720 },
});

/* headless 静置时 rAF 不推进：连续截图把帧推起来，直到门转到目标角度。
   第一张截图可能要等着色器编译（几秒），所以总时限给宽一点 —— 时限到了再算失败。 */
const settleDoor = async (page, target) => {
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    const d = await page.evaluate(() => window.__dbg.door());
    if (Math.abs(d.angle - target) < 0.5) return;
    await page.screenshot({ path: '.cache/view-check.png' });
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`门没有在 25s 内转到 ${target}°`);
};

try {
  const ctx = browser.defaultBrowserContext();
  await ctx.overridePermissions(new URL(url).origin, ['clipboard-read', 'clipboard-write']);

  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 1. 按钮在右下角，且没被画布盖住 ── */
  const box = await page.evaluate(() => {
    const b = document.getElementById('copyView');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return {
      right: innerWidth - r.right, bottom: innerHeight - r.bottom,
      w: r.width, h: r.height,
      onTop: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id,
    };
  });
  assert.ok(box, '找不到「复制相机视角」按钮');
  assert.ok(box.right < 40 && box.bottom < 40, `按钮应贴右下角，实际 right=${box.right} bottom=${box.bottom}`);
  assert.ok(box.w > 60 && box.h > 18, '按钮尺寸异常');
  assert.equal(box.onTop, 'copyView', '按钮被别的元素盖住了');

  /* ── 2. 改机位 / 后期参数 / 选中 / 门，再取 view ── */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.camera.position.set(3.21, 2.34, 5.67);
    d.controls.target.set(-0.5, 0.75, 0.25);
    d.controls.update();
    d.setRender({ aoRadius: 0.8 });
    d.select('sofa');
    d.renderer.setAnimations([{ id: 'door', clip: '0', on: true }]);
  });
  await settleDoor(page, -90);

  const saved = await page.evaluate(() => window.__dbg.view());
  assert.equal(saved.page, 'showroom');
  assert.deepEqual(saved.size, [1280, 720], `视口尺寸应进 JSON，实际 ${JSON.stringify(saved.size)}`);
  assert.ok(Math.abs(saved.cam.pos[0] - 3.21) < 1e-3 && Math.abs(saved.cam.pos[1] - 2.34) < 1e-3,
    `机位应进 JSON，实际 ${JSON.stringify(saved.cam.pos)}`);
  assert.equal(saved.scene.selected, 'sofa', '选中态应进 JSON');
  assert.equal(saved.scene.door, -90, '门的开合应进 JSON');
  assert.ok(Math.abs(saved.render.params.aoRadius - 0.8) < 1e-6,
    `后期参数应进 JSON，实际 aoRadius=${saved.render.params?.aoRadius}`);
  /* 快照要覆盖成像那一整块 —— 以前只收 pipeline/quality，环境与天色整块被静默丢掉 */
  for (const k of ['exposure', 'background', 'environment', 'gradeContrast', 'dprCap']) {
    assert.ok(k in saved.render.params, `快照缺 ${k}`);
  }
  assert.equal(saved.scene.dirty, false, '没改场景就不该标 dirty');

  /* ── 3. 点按钮 → 剪贴板里两行（摘要 + JSON） ── */
  await page.click('#copyView');
  /* 断言的是**剪贴板里真的有了**，不是按钮上的文字：文字 1.4s 后自己复位，
     而 headless 里计时器与轮询的先后顺序不稳定。文字只是"复制成功"的提示。 */
  let text = '';
  try {
    for (let i = 0; i < 40; i++) {
      text = await page.evaluate(() => navigator.clipboard.readText());
      if (text.includes('"page":"showroom"')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (e) {
    throw new Error(`读剪贴板失败：${e.message}`);
  }
  assert.ok(text.includes('"page":"showroom"'), `剪贴板里没有视角 JSON（前 80 字：${text.slice(0, 80)}）`);

  const lines = text.split('\n');
  assert.equal(lines.length, 2, `复制的应是「摘要 + JSON」两行，实际 ${lines.length} 行`);
  assert.ok(/^showroom 1280×720 dpr[\d.]+ · cam\[/.test(lines[0]), `摘要行格式不对：${lines[0]}`);
  const pasted = JSON.parse(lines[1]);
  assert.deepEqual(pasted.cam.pos, saved.cam.pos, '剪贴板里的机位和 view() 不一致');
  assert.equal(pasted.scene.selected, 'sofa');
  assert.equal(pasted.scene.door, -90);

  /* ── 4. setView 把画面摆回去 ── */
  await page.evaluate((v) => {
    const d = window.__dbg;
    d.camera.position.set(0, 0, 0);
    d.controls.target.set(0, 0, 0);
    d.controls.update();
    d.setRender({ aoRadius: 0.4 });
    d.select(null);
    d.setView(v);
  }, pasted);
  const back = await page.evaluate(() => ({
    view: window.__dbg.view(),
    sel: window.__dbg.selected(),
    door: window.__dbg.door().angle,
  }));
  assert.deepEqual(back.view.cam.pos, pasted.cam.pos, 'setView 没把机位摆回去');
  assert.deepEqual(back.view.cam.target, pasted.cam.target, 'setView 没把朝向摆回去');
  assert.ok(Math.abs(back.view.render.params.aoRadius - 0.8) < 1e-6,
    `setView 没把后期参数摆回去：aoRadius=${back.view.render.params.aoRadius}`);
  assert.equal(back.sel, 'sofa', 'setView 没把选中态摆回去');
  assert.equal(back.door, -90, 'setView 没把门的开合摆回去');

  /* ── 5. 场景改了要标 dirty ── */
  const dirty = await page.evaluate(() => {
    const d = window.__dbg;
    const it = d.spec.items.find((i) => i.id === 'sofa');
    const before = [...it.pos];
    it.pos = [before[0] + 0.1, before[1], before[2]];
    const flag = d.view().scene.dirty;
    it.pos = before;
    return { flag, after: d.view().scene.dirty };
  });
  assert.equal(dirty.flag, true, '改了场景却没标 dirty');
  assert.equal(dirty.after, false, '改回去后 dirty 应复位');

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[view] ok  右下角按钮 · 复制机位/渲染参数/选中/门的 JSON · setView 可复现 · dirty 标记');
} finally {
  await browser.close();
}
