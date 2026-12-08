/**
 * 验收：物件缩放（输入框内左右拖动实时调 + 等比缩放）。
 *
 * 断言：
 *   · 等比缩放默认勾选；拖 X 输入框，Y/Z 跟着一起变
 *   · 取消等比后，拖 Y 只变 Y，X/Z 不动
 *   · 缩放走 `setTransforms`：重建计数不变（只写矩阵，不重编译不拆场景）
 *   · 实例化物件（chair-living 在 4 件的实例组里）缩放同样只写那一行矩阵
 *   · syncSpec 回写：scale 落进场景数据，而手工写的 rot（[0,-35,0]）原样保留
 *     —— 四元数分解的等价欧拉角（-180/10/-180）不许把没动过的旋转洗掉
 *
 * 纯页面内验证（syncSpec 只写内存里的 spec，不落盘），仓库文件零改动。
 * 用法：node tools/scale-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});

/** 在输入框中心按下、水平拖 dx 像素、松开 —— 模拟"框内左右拖" */
async function dragInput(page, selector, dx) {
  const el = await page.$(selector);
  assert.ok(el, `找不到 ${selector}`);
  const box = await el.boundingBox();
  const x0 = box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + (dx * i) / steps, y0);
  }
  await page.mouse.up();
}

const readCard = (page) => page.evaluate(() => ({
  /* 只认数字框：行里还有别的 input（等比勾选、位置锁），`Number('on')` 会是 NaN */
  vals: [...document.querySelectorAll('#scaleRow input[data-axis]')].map((i) => Number(i.value)),
  uniform: document.getElementById('uniScale').checked,
}));

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 1. 独立 Mesh（sofa）：等比拖 X ── */
  await page.evaluate(() => window.__dbg.select('sofa'));
  await page.waitForSelector('#scaleRow input', { timeout: 10000 });
  let card = await readCard(page);
  assert.equal(card.uniform, true, '等比缩放应该默认勾选');
  const rebuilds0 = await page.evaluate(() => window.__dbg.stats().rebuilds);

  await dragInput(page, '#scaleRow input[data-axis="x"]', 60);   // 60px × 0.01 ≈ +0.6
  card = await readCard(page);
  assert.ok(card.vals[0] > 1.2, `拖 60px 后 X 应明显大于 1，实际 ${card.vals[0]}`);
  assert.equal(card.vals[1], card.vals[0], '等比模式下 Y 应该跟着 X 走');
  assert.equal(card.vals[2], card.vals[0], '等比模式下 Z 应该跟着 X 走');

  /* 库那边只收到 setTransforms：重建计数不能动 */
  assert.equal(await page.evaluate(() => window.__dbg.stats().rebuilds), rebuilds0,
    '缩放不该重建场景');

  /* 直接输入也行 */
  await page.evaluate(() => {
    const inp = document.querySelector('#scaleRow input[data-axis="x"]');
    inp.value = '1.25';
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  card = await readCard(page);
  assert.deepEqual(card.vals, [1.25, 1.25, 1.25], '输入 1.25 后三轴都应是 1.25');

  /* ── 2. 取消等比：只动 Y ── */
  await page.evaluate(() => document.getElementById('uniScale').click());
  card = await readCard(page);
  assert.equal(card.uniform, false, '取消勾选后等比应关闭');

  await dragInput(page, '#scaleRow input[data-axis="y"]', 40);
  card = await readCard(page);
  assert.equal(card.vals[0], 1.25, `非等比下 X 不该被 Y 带动，实际 ${card.vals[0]}`);
  assert.ok(card.vals[1] > 1.4, `非等比下 Y 应该自己变大，实际 ${card.vals}`);
  assert.notEqual(card.vals[1], card.vals[0], '非等比下 Y 不该再跟 X 相等');

  /* ── 3. 实例化物件：chair-living 在 4 件的实例组里 ── */
  await page.evaluate(() => window.__dbg.select('chair-living'));
  await page.waitForSelector('#scaleRow input', { timeout: 10000 });
  await dragInput(page, '#scaleRow input[data-axis="x"]', 50);
  assert.equal(await page.evaluate(() => window.__dbg.stats().rebuilds), rebuilds0,
    '实例组内的物件缩放也不该重建场景');

  /* ── 4. syncSpec 回写：scale 进 spec，手工 rot 原样保留 ── */
  const saved = await page.evaluate(() => {
    window.__dbg.syncSpec();
    const sp = window.__dbg.spec;
    return {
      sofa: sp.items.find((i) => i.id === 'sofa'),
      chair: sp.items.find((i) => i.id === 'chair-living'),
    };
  });
  assert.ok(Array.isArray(saved.sofa.scale) && saved.sofa.scale[0] === 1.25,
    `sofa 的 scale 应落进 spec，实际 ${JSON.stringify(saved.sofa.scale)}`);
  assert.deepEqual(saved.chair.rot, [0, 0, -35],
    `chair 手工写的 rot 被洗掉了：${JSON.stringify(saved.chair.rot)}`);
  assert.ok(Array.isArray(saved.chair.scale) && saved.chair.scale[0] > 1,
    `chair 的 scale 应落进 spec，实际 ${JSON.stringify(saved.chair.scale)}`);

  /* ── 5. 还原按钮（等比勾选框左边）：回到场景文件记的缩放 ── */
  await page.evaluate(() => window.__dbg.select('chair-den'));
  let resetDisabled = await page.evaluate(() => document.getElementById('scaleReset')?.disabled);
  assert.equal(resetDisabled, true, '没动过缩放的物件，还原应该禁用');

  await page.evaluate(() => window.__dbg.select('sofa'));
  resetDisabled = await page.evaluate(() => document.getElementById('scaleReset')?.disabled);
  assert.equal(resetDisabled, false, '缩放过的物件，还原应该可用');

  await page.evaluate(() => document.getElementById('scaleReset').click());
  card = await readCard(page);
  assert.deepEqual(card.vals, [1, 1, 1], `还原后三轴应回 1，实际 ${card.vals}`);
  resetDisabled = await page.evaluate(() => document.getElementById('scaleReset')?.disabled);
  assert.equal(resetDisabled, true, '还原后按钮应回到禁用');

  const afterReset = await page.evaluate(() => {
    window.__dbg.syncSpec();
    return window.__dbg.spec.items.find((i) => i.id === 'sofa').scale;
  });
  assert.equal(afterReset, undefined, `还原后 spec 里不该再有 scale：${JSON.stringify(afterReset)}`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[scale] ok  等比默认开 · 拖动实时 · 实例组内缩放不重建 · rot 保留 · 还原');
} finally {
  await browser.close();
}
