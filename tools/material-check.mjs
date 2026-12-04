/**
 * 验收：左侧渲染参数面板 + 右侧槽位材质编辑。
 *
 * 断言的是"该动的东西动了、不该动的没动"：
 *   · 面板项数 = describe() 里 scope:'render' 的参数数（页面不写死滑杆表）
 *   · 槽位数 = 资产材质槽数，选项里必须有"文件"/"无"
 *   · 换槽位材质 / 拖参数 都不增加 rebuilds（走 patch，不重建场景）
 *   · 换材质后材质数 +1（patch 新建了一个实例）
 *   · 取消选中后卡片隐藏
 *
 * 用法：node tools/material-check.mjs [url]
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 左面板：由 describe() 生成，页面不写死 ── */
  const panel = await page.evaluate(() => {
    const d = window.__dbg.describe();
    const render = d.params.filter((p) => p.scope === 'render' && p.type !== 'enum');
    /* 布尔型的总开关在标题行上，不在 .secbody 里 —— 它是参数，但不是一行 */
    const boolToggles = new Set(d.sections.filter((s) => s.toggle).map((s) => s.toggle.key));
    return {
      rows: document.querySelectorAll('#panelBody .row').length,
      /* 每一节报：标题 + 是否有总开关 + 子项数。面板结构必须能由 schema 推出来 */
      secs: [...document.querySelectorAll('#panelBody .sec')].map((s) => ({
        label: s.querySelector('.seclab')?.textContent,
        hasTog: !!s.querySelector('.sectog input'),
        rows: s.querySelectorAll('.secbody .row').length,
      })),
      schemaSecs: d.sections.map((s) => ({
        label: s.label,
        hasTog: !!s.toggle,
        rows: render.filter((p) => p.section === s.key
          && !(p.type === 'bool' && boolToggles.has(p.key))).length,
      })),
      expected: render.length - [...boolToggles].filter(
        (k) => render.some((p) => p.key === k && p.type === 'bool'),
      ).length,
      caps: d.capabilities,
      baseCount: Object.keys(d.baseParams).length,
    };
  });
  assert.equal(panel.rows, panel.expected, `面板项数 ${panel.rows} ≠ describe 的 ${panel.expected}`);
  /* 大项一一对应：顺序、标题、有没有总开关、子项数，全都要和 describe() 对得上 */
  assert.deepEqual(panel.secs, panel.schemaSecs, '面板的大项结构与 describe().sections 不一致');
  assert.equal(panel.caps.patch, 1, 'describe() 没上报 patch 能力');
  assert.ok(panel.baseCount >= 6, `baseParams 太少：${panel.baseCount}`);

  /* 整卡折叠 */
  await page.click('#panelHead');
  assert.equal(await page.evaluate(() => document.getElementById('panel').classList.contains('collapsed')), true);
  await page.click('#panelHead');

  /* ── 选中沙发 ── */
  const pt = await page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.controls.enabled = false;
    d.camera.position.set(-0.1, 1.4, 0.4);
    d.controls.target.set(-2.3, 0.6, -1.4);
    d.controls.update();
    d.camera.updateMatrixWorld(true);
    d.camera.matrixWorldInverse.copy(d.camera.matrixWorld).invert();
    const it = d.objects.find((o) => o.id === 'sofa');
    const m = new d.THREE.Matrix4().fromArray(it.matrix);
    const c = new d.THREE.Vector3().setFromMatrixPosition(m).add(new d.THREE.Vector3(0, 0.45, 0));
    c.project(d.camera);
    return { x: Math.round((c.x + 1) * 640), y: Math.round((1 - c.y) * 360) };
  });
  await sleep(300);
  await page.mouse.click(pt.x, pt.y);
  await sleep(350);
  assert.equal(await page.evaluate(() => window.__dbg.selected()), 'sofa');

  /* 刚选中物件：一个槽都没选（不默认落在 0 号），也没有黄框、没有参数行 */
  const initial = await page.evaluate(() => ({
    slot: window.__dbg.slotFrame(),
    params: document.querySelectorAll('#card #slotParams .prow').length,
    title: document.querySelector('#card #slotHead')?.textContent,
  }));
  assert.equal(initial.slot.slot, -1, `选中物件后默认选中了 ${initial.slot.slot} 号槽`);
  assert.equal(initial.slot.visible, false, '没选槽位时就出现了黄框');
  assert.equal(initial.params, 0, '没选槽位时就展开了参数行');
  assert.equal(initial.title, '未选槽位', `卡片标题不对：${initial.title}`);

  /* 点第一个槽位行：槽位被选中、黄框出现、参数展开 */
  await page.evaluate(() => {
    document.querySelectorAll('#card .slot')[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await sleep(250);
  const picked = await page.evaluate(() => window.__dbg.slotFrame());
  assert.equal(picked.slot, 0, '点槽位行没有选中该槽');
  assert.equal(picked.visible, true, '选中槽位后没有出现黄框');

  const card = await page.evaluate(() => {
    const sels = [...document.querySelectorAll('#card .slot select')];
    return {
      slots: sels.length,
      options: sels[0] ? [...sels[0].options].map((o) => o.textContent) : [],
      params: document.querySelectorAll('#card #slotParams .prow').length,
      tag: document.querySelectorAll('#sel-tag').length,
      note: document.querySelector('#card #slotParams .empty')?.textContent ?? '',
    };
  });
  assert.equal(card.slots, 6, `沙发应该有 6 个材质槽，实际 ${card.slots}`);
  assert.ok(card.options.includes('文件'), '下拉里没有"文件"');
  assert.ok(card.options.includes('无'), '下拉里没有"无"');
  assert.ok(card.options.includes('木-蜜色橡木'), '下拉里的内建材质没带大分类前缀（应为「木-蜜色橡木」）');
  /* 每一项内建材质都得有前缀：分类来自 describe().baseCategory，页面不自己判 */
  const bare = card.options
    .filter((t) => t !== '文件' && t !== '无')
    .filter((t) => !/^(木|石|金属|织物|涂料|透明)-/.test(t));
  assert.deepEqual(bare, [], `这些内建材质没带分类前缀：${bare.join(' / ')}`);
  assert.ok(card.params >= 2, `槽位参数太少：${card.params}`);
  /* 沙发的 0 号槽默认是「文件」材质（GLB 原贴图），现在不是"只有颜色/粗糙度"了 */
  assert.ok(/贴图取自 GLB/.test(card.note), `文件材质说明不对：${card.note}`);
  assert.equal(card.tag, 0, '选框上方的名称标签应该已经去掉');

  /* ── 整件覆盖（setOverrides）：颜色/粗糙度/金属度，不重建 ── */
  const whole = await page.evaluate(() => {
    const host = document.querySelector('#wholeParams');
    return {
      rows: host.querySelectorAll('.prow').length,
      hasColor: !!host.querySelector('input[type=color]'),
      ranges: host.querySelectorAll('input[type=range]').length,
      tag: document.querySelector('#wholeTag').textContent,
      resetDisabled: host.querySelector('.reset').disabled,
      stats: window.__dbg.stats(),
    };
  });
  assert.equal(whole.rows, 3, `整件区应有 3 行（颜色/粗糙度/金属度），实际 ${whole.rows}`);
  assert.ok(whole.hasColor, '整件区缺颜色');
  assert.equal(whole.ranges, 2, '整件区应有粗糙度与金属度两个滑杆');
  assert.equal(whole.tag, '跟随材质', `刚选中时不该是已覆盖：${whole.tag}`);
  assert.equal(whole.resetDisabled, true, '没覆盖过时「还原」应该禁用');

  await page.evaluate(() => {
    const inp = document.querySelector('#wholeParams input[type=color]');
    inp.value = '#10b981';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(350);
  const afterWhole = await page.evaluate(() => ({
    tag: document.querySelector('#wholeTag').textContent,
    resetDisabled: document.querySelector('#wholeParams .reset').disabled,
    color: document.querySelector('#wholeParams input[type=color]').value,
    stats: window.__dbg.stats(),
  }));
  assert.equal(afterWhole.tag, '已覆盖', '改颜色后标题没有变成已覆盖');
  assert.equal(afterWhole.resetDisabled, false, '覆盖后「还原」应该可用');
  assert.equal(afterWhole.color, '#10b981');
  assert.equal(afterWhole.stats.rebuilds, whole.stats.rebuilds, '整件覆盖触发了场景重建');
  assert.equal(afterWhole.stats.groups, whole.stats.groups, `整件覆盖把实例组拆了：${whole.stats.groups}→${afterWhole.stats.groups}`);
  assert.equal(afterWhole.stats.meshes, whole.stats.meshes, '整件覆盖改了 mesh 数');

  await page.click('#wholeParams .reset');
  await sleep(300);
  const afterReset = await page.evaluate(() => ({
    tag: document.querySelector('#wholeTag').textContent,
    disabled: document.querySelector('#wholeParams .reset').disabled,
  }));
  assert.equal(afterReset.tag, '跟随材质', '还原后标题没有回到跟随材质');
  assert.equal(afterReset.disabled, true, '还原后「还原」应该重新禁用');

  /* ── 换槽位材质：不重建 ── */
  const before = await page.evaluate(() => window.__dbg.stats());
  await page.evaluate(() => {
    const sel = document.querySelector('#card .slot select');
    sel.value = 'base:oak';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(500);
  const afterMat = await page.evaluate(() => ({
    stats: window.__dbg.stats(),
    value: document.querySelector('#card .slot select').value,
    params: document.querySelectorAll('#card #slotParams .prow').length,
  }));
  assert.equal(afterMat.value, 'base:oak', '下拉没有切到橡木');
  assert.equal(afterMat.stats.rebuilds, before.rebuilds, '换材质触发了场景重建');
  assert.ok(afterMat.stats.materials > before.materials, '材质数没有增加（patch 应该新建一个实例）');
  assert.ok(afterMat.params > card.params - 1, '换基底后参数行没有刷新');

  /* ── 拖参数：不重建、不改材质数 ── */
  const beforeParam = afterMat.stats;
  const slid = await page.evaluate(() => {
    const ranges = [...document.querySelectorAll('#card #slotParams input[type=range]')];
    const r = ranges[ranges.length - 2] ?? ranges[ranges.length - 1];
    const was = Number(r.value);
    r.value = String(was * 1.5);
    r.dispatchEvent(new Event('input', { bubbles: true }));
    return { was, now: Number(r.value), count: ranges.length };
  });
  await sleep(400);
  const afterParam = await page.evaluate(() => window.__dbg.stats());
  assert.notEqual(slid.now, slid.was, '滑杆没动');
  assert.equal(afterParam.rebuilds, beforeParam.rebuilds, '拖参数触发了场景重建');
  assert.equal(afterParam.materials, beforeParam.materials, '拖参数不该新建材质');
  await page.screenshot({ path: '.cache/material-check-after.png' });

  /* ── 换成"文件"材质 ── */
  const fileOk = await page.evaluate(async () => {
    const sel = document.querySelector('#card .slot select');
    sel.value = 'file';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    return document.querySelector('#card .slot select').value;
  });
  assert.equal(fileOk, 'file', '"文件"材质没切上');
  await page.screenshot({ path: '.cache/material-check-file.png' });

  /* ── 点开下拉即选中该槽（且不重建下拉节点，否则展开的下拉会被关掉） ── */
  const bySelect = await page.evaluate(() => {
    const sel = document.querySelectorAll('#card .slot select')[4];
    sel.dataset.mark = 'keep';
    sel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    return {
      slot: window.__dbg.slotFrame().slot,
      head: document.querySelector('#slotHead').textContent,
      on: [...document.querySelectorAll('#card .slot.on')].map((r) => Number(r.dataset.slot)),
      same: !!document.querySelector('#card .slot select[data-mark=keep]'),
      params: document.querySelectorAll('#card #slotParams .prow').length,
    };
  });
  assert.equal(bySelect.slot, 4, `点开下拉没有选中该槽：${bySelect.slot}`);
  /* 槽标题现在带 GLB 材质名（`4 · 1006`），没有名字的资产才是 `4 号槽` */
  assert.match(bySelect.head, /^4(\s·\s\S+)?$/, `槽位标题没跟着变：${bySelect.head}`);
  assert.deepEqual(bySelect.on, [4], `行高亮不对：${bySelect.on}`);
  assert.equal(bySelect.same, true, '切槽时重建了下拉节点（会把正在展开的下拉关掉）');
  assert.ok(bySelect.params > 0, '选中槽后参数区没有展开');

  /* ── 取消选中：卡片收起 ──
     空白点不能写死右下角：卡片多了平移/旋转控件后可能盖住那里。
     壳体（墙/地板）现在也能拾取，注意先把机位拉远到能看见背景。 */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.camera.position.set(5.4, 5, 9.6);
    d.controls.target.set(-1, 0.85, 0.3);
    d.controls.update();
    d.camera.updateMatrixWorld(true);
  });
  await sleep(150);
  const blank = await page.evaluate(() => {
    const d = window.__dbg;
    for (let y = 20; y < 700; y += 12) {
      for (let x = 280; x < 1270; x += 12) {
        if (document.elementFromPoint(x, y) !== document.getElementById('view')) continue;
        if (d.hitAt(x, y) === null) return { x, y };
      }
    }
    return null;
  });
  assert.ok(blank, '画面里找不到空白处（拾取代理过大？）');
  await page.mouse.click(blank.x, blank.y);
  await sleep(200);
  const cleared = await page.evaluate(() => ({
    sel: window.__dbg.selected(),
    card: !document.getElementById('card').classList.contains('hide'),
    overlay: window.__dbg.overlay(),
  }));
  assert.equal(cleared.sel, null, '点空白没有取消选中');
  assert.equal(cleared.card, false, '取消选中后卡片没隐藏');
  assert.equal(cleared.overlay.visible, false, '取消选中后高亮没隐藏');

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  console.log(`[panel] ok  ${panel.secs.length} 节 / ${panel.rows} 项 · `
    + `开关 ${panel.secs.filter((s) => s.hasTog).length} 个 · 基底 ${panel.baseCount}`);
  console.log(`[mat] ok  槽位 ${card.slots} · rebuilds ${before.rebuilds}→${afterParam.rebuilds} · 材质 ${before.materials}→${afterMat.stats.materials}`);
} finally {
  await browser.close();
}
