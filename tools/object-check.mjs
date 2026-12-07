/**
 * 验收：showroom 场景物件的删除与复制。
 *
 * 断言：
 *   · 选中后按 Del/Backspace、或点卡片右上「删除」，物件从 spec 与 IR 一起消失，卡片收起
 *   · 在输入框里按 Backspace 不删物件；固定壳体也不能删
 *   · 卡片右上「复制」直接生成在相机正前方与地面的交点（z=0）
 *   · 拷贝保留未落盘的拖动/缩放/旋转、槽位材质、整件覆盖；具名槽材质不与原件共用
 *
 * 纯页面内验证，不写仓库文件。用法：node tools/object-check.mjs [url]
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

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* 先制造一批"还没保存"的编辑：拖动/缩放/旋转 + 槽材质 + 整件覆盖 */
  await page.evaluate(() => window.__dbg.select('rug'));
  assert.equal(await page.evaluate(() => document.querySelectorAll('#posRow [data-lock-axis]').length), 3,
    '物件平移三轴旁边要有锁定勾选框');
  await page.click('#posRow [data-lock-axis="0"]');
  assert.equal(await page.evaluate(() => document.querySelector('#posRow input[data-axis="x"]').disabled), true,
    '锁住 X 后输入框应该禁用');
  await page.click('#posRow [data-lock-axis="0"]');

  await page.evaluate(() => {
    const d = window.__dbg;
    const set = (sel, value) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`找不到控件 ${sel}`);
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('#posRow input[data-axis="x"]', '1.5');
    set('#scaleRow input[data-axis="x"]', '1.4');   // 默认等比，三轴一起变
    set('#rotRow input[data-axis="z"]', '25');
    const slot = document.querySelector('.slot select');
    slot.value = 'base:boucle';
    slot.dispatchEvent(new Event('change', { bubbles: true }));
    const color = document.querySelector('#wholeParams input[type="color"]');
    color.value = '#ff0000';
    color.dispatchEvent(new Event('input', { bubbles: true }));
  });

  const expected = await page.evaluate(() => {
    const d = window.__dbg;
    d.syncSpec();
    const it = d.spec.items.find((i) => i.id === 'rug');
    /* 与页面 cameraGroundPoint() 同一口径：相机前向与地面（z=0）的交点。
       库的世界与场景同为 Z-up，相机坐标就是场景坐标，不用再换轴。 */
    const dir = d.camera.getWorldDirection(new d.THREE.Vector3());
    const hit = d.camera.position.clone().addScaledVector(dir, -d.camera.position.z / dir.z);
    return {
      item: JSON.parse(JSON.stringify(it)),
      mat: JSON.parse(JSON.stringify(d.spec.materials[`rug-s0`] ?? null)),
      ground: [Math.round(hit.x * 1e4) / 1e4, Math.round(hit.y * 1e4) / 1e4],
      count: d.spec.items.length,
    };
  });
  assert.ok(expected.mat, '槽位材质编辑应写成具名条目 rug-s0');
  assert.deepEqual(expected.item.overrides, { color: '#ff0000' }, '整件覆盖应已落到 spec');
  assert.deepEqual(expected.item.scale, [1.4, 1.4, 1.4], '等比缩放应已落到 spec');

  /* 卡片右上：复制在上、删除在下 */
  const order = await page.evaluate(() => [...document.querySelectorAll('#card .hd .abtn')]
    .map((b) => [b.id, b.textContent.trim()]));
  assert.deepEqual(order, [['objCopy', '复制'], ['objDelete', '删除']], '复制按钮应在删除按钮上面');

  await page.click('#objCopy');
  await page.waitForFunction((n) => window.__dbg.spec.items.length === n + 1,
    { timeout: 90000 }, expected.count);
  const copyId = await page.evaluate(() => window.__dbg.spec.items
    .map((i) => i.id).filter((id) => id.startsWith('rug-copy')).at(-1));
  await page.waitForFunction((id) => window.__dbg.objects.some((i) => i.id === id),
    { timeout: 90000 }, copyId);
  await page.waitForFunction((id) => window.__dbg.selected() === id,
    { timeout: 90000 }, copyId);

  const r = await page.evaluate((id) => {
    const d = window.__dbg;
    const copy = d.spec.items.find((i) => i.id === id);
    const lib = d.objects.find((i) => i.id === id).matrix.slice(12, 15);
    return {
      copy: JSON.parse(JSON.stringify(copy)),
      mat: JSON.parse(JSON.stringify(d.spec.materials[`${id}-s0`] ?? null)),
      lib,
      ui: {
        name: document.querySelector('#card .nm')?.textContent,
        slot: document.querySelector('.slot select')?.value,
        whole: document.querySelector('#wholeTag')?.textContent,
        color: document.querySelector('#wholeParams input[type="color"]')?.value,
      },
    };
  }, copyId);

  assert.deepEqual(r.copy.pos.slice(0, 2), expected.ground,
    `拷贝应落在相机正前方地面：${r.copy.pos} vs ${expected.ground}`);
  assert.ok(Math.abs(r.copy.pos[2]) < 0.02, `拷贝最低点应贴地：${r.copy.pos}`);
  assert.deepEqual(r.copy.scale, expected.item.scale, '拷贝应保留缩放');
  assert.deepEqual(r.copy.rot, expected.item.rot, '拷贝应保留旋转');
  assert.deepEqual(r.copy.overrides, expected.item.overrides, '拷贝应保留整件覆盖');
  assert.deepEqual(r.copy.materials, expected.item.materials.map((m) => m === 'rug-s0' ? `${copyId}-s0` : m),
    '拷贝的槽位材质应改挂到新 id 名下');
  assert.deepEqual(r.mat, expected.mat, '拷贝的具名槽材质内容应与原件一致');
  assert.deepEqual(r.lib, r.copy.pos, '库矩阵与场景同坐标（Z-up），不该再换算');
  assert.ok(r.ui.name.includes('副本'), `拷贝应自动选中：${r.ui.name}`);
  assert.equal(r.ui.slot, 'base:boucle', '拷贝的槽位材质应显示在面板里');
  assert.equal(r.ui.whole, '已覆盖', '拷贝的整件覆盖应显示在面板里');
  assert.equal(r.ui.color, '#ff0000', '拷贝的覆盖颜色应保留');

  /* 删除：选中后按 Del */
  const beforeDel = await page.evaluate((id) => window.__dbg.spec.items.length, copyId);
  await page.evaluate(() => document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
  await page.waitForFunction(([id, n]) => !window.__dbg.spec.items.some((i) => i.id === id)
    && window.__dbg.spec.items.length === n - 1 && window.__dbg.selected() === null,
  { timeout: 90000 }, [copyId, beforeDel]);
  /* spec 是先改的，IR 要等整场重装配结束才同步 */
  await page.waitForFunction((id) => !window.__dbg.objects.some((i) => i.id === id),
    { timeout: 90000 }, copyId);
  const hidden = await page.evaluate(() => document.querySelector('#card').classList.contains('hide'));
  assert.ok(hidden, '删除后卡片应收起、库物件也应消失');

  /* 删除：卡片右上按钮 */
  await page.evaluate(() => window.__dbg.select('rug'));
  await page.click('#objDelete');
  await page.waitForFunction(() => !window.__dbg.spec.items.some((i) => i.id === 'rug')
    && !window.__dbg.objects.some((i) => i.id === 'rug'), { timeout: 90000 });

  /* 输入框里按 Backspace 是编辑文本，不该删物件；没有选中时按键也不该动固定壳体 */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.select('sofa');
    const inp = document.querySelector('#posRow input[data-axis="x"]');
    inp.focus();
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    d.select(null);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
  });
  const survived = await page.evaluate(() => ({
    sofa: window.__dbg.spec.items.some((i) => i.id === 'sofa'),
    floor: window.__dbg.spec.items.some((i) => i.id === 'floor'),
  }));
  assert.ok(survived.sofa && survived.floor, '输入中或没有选中时都不应误删物件');

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[object] ok  删除（Del/按钮）· 复制落地面 · 变换/材质/覆盖原样保留');
} finally {
  await browser.close();
}
