/**
 * 验收：纹样层（§8.8 `overlayTexture*`）在**每一种**材质上都真的画得出来。
 *
 * 两个回归点（都出现过，症状都是"看着像面板坏了"）：
 *   1. 自带 `pattern` 的地板在面板上显示"纹样：无"，而画面上明明有板缝 ——
 *      面板只读产品级 `overlay`，没按老字段反推，于是"关不掉"看起来像 bug。
 *   2. 原本没有纹样的料（墙 / 石 / 涂料…）选纹样**什么都不发生** ——
 *      patch 只写了 kind 与格子，缝宽/缝深/缝色还是"空纹样"的 1mm 缝 + 深度 0。
 *      只有自带 pattern 的地板是好的，这就是它最迷惑的地方。
 *
 * 顺带钉住"无基底材质不露纹样"：库对它不注入任何程序化层，控件露出来也点不动。
 *
 * 用法：node tools/overlay-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import fs from 'node:fs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 两张图的平均通道差（0~255）：>0.2 就是肉眼可辨的改动，噪声在 0.1 以内 */
const meanDiff = (a, b) => {
  const A = PNG.sync.read(fs.readFileSync(a));
  const B = PNG.sync.read(fs.readFileSync(b));
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    for (let c = 0; c < 3; c++) { sum += Math.abs(A.data[i + c] - B.data[i + c]); n++; }
  }
  return sum / n;
};

/** 只在**缝**上比（两张图里任一像素明显暗于中位数的那些点）：
 *  板长变了缝会整体挪位 → 每个缝像素都差很多；只是花纹放大/缩小时缝纹丝不动 → 差很小。
 *  全图平均会被"缝只占百分之几"稀释，所以这条单独算。 */
const seamMaskDiff = (a, b, cut = 12) => {
  const A = PNG.sync.read(fs.readFileSync(a));
  const B = PNG.sync.read(fs.readFileSync(b));
  const lum = (P, i) => 0.2126 * P.data[i] + 0.7152 * P.data[i + 1] + 0.0722 * P.data[i + 2];
  const all = [];
  for (let i = 0; i < A.data.length; i += 4) all.push(lum(A, i));
  all.sort((x, y) => x - y);
  const med = all[Math.floor(all.length / 2)];
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    if (lum(A, i) > med - cut && lum(B, i) > med - cut) continue;
    for (let c = 0; c < 3; c++) { sum += Math.abs(A.data[i + c] - B.data[i + c]); n++; }
  }
  return sum / Math.max(n, 1);
};

/** 选中某件、选中它的 0 号槽，返回卡片里的控件 */
const openSlot = async (page, id) => {
  await page.evaluate((itemId) => window.__dbg.select(itemId), id);
  await sleep(250);
  await page.evaluate(() => {
    document.querySelectorAll('#card .slot')[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await sleep(250);
};

/** 纹样下拉（选项里有 plank 的那个 select） */
const overlaySelect = (page) => page.evaluateHandle(() =>
  [...document.querySelectorAll('#card #slotParams select')]
    .find((s) => [...s.options].some((o) => o.value === 'plank')) ?? null);

/** evaluateHandle 永远返回句柄，空节点要再问一次才知道 */
const hasNode = (handle) => handle.evaluate((el) => el !== null);

const readOverlay = (page, selectHandle) => page.evaluate((sel) => (sel ? sel.value : null), selectHandle);

/** 一行勾选项（没有这一行时返回 null） */
const checkRow = (page, label) => page.evaluate((t) => {
  const row = [...document.querySelectorAll('#card #slotParams .prow')]
    .find((r) => r.querySelector('span')?.textContent === t);
  if (!row) return null;
  return {
    checked: row.querySelector('input[type=checkbox]')?.checked ?? null,
    isRange: !!row.querySelector('input[type=range]'),
  };
}, label);

/** 每格姿态下拉：按行标签每次重新查（卡片会重建，句柄会失效） */
const poseRowSel = `[...document.querySelectorAll('#card #slotParams .prow')]
  .find((r) => r.querySelector('span')?.textContent === '每格姿态')?.querySelector('select') ?? null`;

/** 有没有「每格姿态」这一行 */
const hasPose = (page) => page.evaluate(`!!(${poseRowSel})`);

/** 当前姿态下拉的选项值与显示名（没有这一行返回 null） */
const poseOptions = (page) => page.evaluate(`(() => {
  const sel = ${poseRowSel};
  return sel ? [...sel.options].map((o) => ({ value: o.value, label: o.textContent })) : null;
})()`);

/** 读当前姿态（没有就是 null） */
const readPose = (page) => page.evaluate(`(() => {
  const sel = ${poseRowSel};
  return sel ? sel.value : null;
})()`);

const setPose = async (page, value) => {
  await page.evaluate(`(() => {
    const sel = ${poseRowSel};
    if (!sel) throw new Error('没有「每格姿态」下拉');
    sel.value = ${JSON.stringify(value)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(600);
};

const setCheck = async (page, label, on) => {
  await page.evaluate(([t, v]) => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === t);
    const inp = row.querySelector('input[type=checkbox]');
    inp.checked = v;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }, [label, on]);
  await sleep(600);
};

const handleOf = (page, meshName) => page.evaluate((name) => {
  const meshes = [];
  window.__dbg.actors.parent.traverse((o) => { if (o.isMesh) meshes.push(o); });
  const h = meshes.find((m) => m.name === name)?.material?.userData?.h3d;
  if (!h) return null;
  const u = h.uniforms;
  return {
    amt: u.uPatAmt.value,
    kind: u.uPatKind.value,
    cell: [u.uPatCell.value.x, u.uPatCell.value.y],
    seam: u.uPatP.value.z,
    depth: u.uPatP.value.w,
    offset: u.uPatP.value.x,
    jitter: u.uPatP.value.y,
    rows: u.uPatRows.value,
    tint: u.uPatTint.value,
    color: u.uPatColor.value.getHexString(),
    rot: u.uPatRot.value,
    pose: u.uPatPose.value,
    overlay: h.overlay,
    patternReady: h.patternReady,
  };
}, meshName);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await page.evaluate(() => window.__dbg.setRender({ dprCap: 1 }));
  await sleep(800);

  /* ── 1. 刚加载：地板（场景里只写了 pattern）在面板上就该显示"板条" ── */
  await openSlot(page, 'floor');
  const floorSel = await overlaySelect(page);
  assert.ok(await hasNode(floorSel), '地板的参数面里没有纹样下拉');
  const initial = await readOverlay(page, floorSel);
  assert.equal(initial, 'plank', `面板显示「${initial}」，但画面上的地板是有板缝的（应为 plank）`);
  const strength = await page.evaluate(() => {
    const label = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '纹样强度');
    return label?.querySelector('.val')?.textContent ?? null;
  });
  assert.equal(strength, '100%', `刚加载时纹样强度显示 ${strength}`);

  const before = await handleOf(page, 'floor');
  assert.equal(before.amt, 1, '地板加载后纹样强度应该是 100%');
  assert.equal(before.kind, 0);

  /* 近景地板：关掉纹样必须**看得出来** */
  await page.evaluate(() => window.__dbg.setView({ cam: { pos: [0.6, 1.0, 1.4], target: [-1.2, 0.1, -0.6], fov: 40 } }));
  await sleep(900);
  await page.screenshot({ path: '.cache/overlay-floor-on.png' });
  await page.evaluate((sel) => {
    sel.value = 'none';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, floorSel);
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-floor-off.png' });
  const off = await handleOf(page, 'floor');
  assert.equal(off.amt, 0, '选了"无"但纹样强度没归零');
  const floorDiff = meanDiff('.cache/overlay-floor-on.png', '.cache/overlay-floor-off.png');
  assert.ok(floorDiff > 0.3, `关掉地板的板缝画面几乎没变（${floorDiff.toFixed(3)}）`);

  /* 存盘描述符只能留一个真相：overlay 写了、pattern 摘掉 */
  const saved = await page.evaluate(() => {
    window.__dbg.syncSpec();
    const item = window.__dbg.spec.items.find((it) => it.id === 'floor');
    return window.__dbg.spec.materials[item.materials[0]] ?? null;
  });
  assert.equal(saved?.overlay?.texture, 'none', `存盘后的 overlay 不对：${JSON.stringify(saved?.overlay)}`);
  assert.equal(saved?.pattern, undefined, '存盘后还留着老的 pattern 字段（会和新字段打架）');

  /* ── 2. 换一种内建材质（墙：plaster）选板条：必须写全套工艺参数 ── */
  await openSlot(page, 'wall-back-l');
  const wallSel = await overlaySelect(page);
  assert.ok(await hasNode(wallSel), '墙的参数面里没有纹样下拉');
  assert.equal(await readOverlay(page, wallSel), 'none', '墙本来没有纹样，应该显示"无"');
  await page.evaluate(() => window.__dbg.setView({ cam: { pos: [-0.2, 1.5, 0.2], target: [-2.2, 1.2, -2.4], fov: 45 } }));
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-wall-off.png' });
  await page.evaluate((sel) => {
    sel.value = 'plank';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-wall-on.png' });
  const wall = await handleOf(page, 'wall-back-l');
  assert.equal(wall.amt, 1, '选了板条但强度没抬起来');
  assert.equal(wall.kind, 0);
  assert.deepEqual(wall.cell, [1.9, 0.4], '格子不是板条的出厂格子');
  assert.equal(wall.seam, 0.0055, `缝宽是 ${wall.seam}（空纹样的 1mm 会让缝完全消失）`);
  assert.equal(wall.depth, 0.58, '缝深是 0 → 缝色混不进去 → 画面没有变化');
  assert.equal(wall.color, '2a1a0e', '缝色没写');
  const wallDiff = meanDiff('.cache/overlay-wall-off.png', '.cache/overlay-wall-on.png');
  assert.ok(wallDiff > 0.2, `墙上加了板条画面几乎没变（${wallDiff.toFixed(3)}）`);

  /* 换一种纹样：格子回到该种类的出厂值；姿态开关必须默认全关 */
  await page.evaluate((sel) => {
    sel.value = 'tile';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(500);
  const tile = await handleOf(page, 'wall-back-l');
  assert.equal(tile.kind, 1);
  assert.deepEqual(tile.cell, [0.6, 0.6]);
  assert.deepEqual([tile.rot, tile.pose], [0, 0], '整层旋转关着、每格姿态为「无」');

  /* 「纹样缩放」已删除（格子按米直接给）；原位换成「旋转 90°」勾选 */
  const hasScaleRow = await page.evaluate(() =>
    [...document.querySelectorAll('#card #slotParams .prow')]
      .some((r) => r.querySelector('span')?.textContent === '纹样缩放'));
  assert.equal(hasScaleRow, false, '纹样缩放应该已经删掉（固定 1.0）');
  const rotateRow = await checkRow(page, '旋转 90°');
  assert.ok(rotateRow, '纹样面板里没有「旋转 90°」勾选项');
  assert.equal(rotateRow.isRange, false, '旋转 90° 应该是勾选，不是滑杆');
  assert.equal(rotateRow.checked, false, '旋转 90° 默认不该勾上');

  await setCheck(page, '旋转 90°', true);
  const rotated = await handleOf(page, 'wall-back-l');
  assert.equal(rotated.rot, 1, '勾了旋转 90° 但 uniform 没变');
  assert.deepEqual(rotated.cell, [0.6, 0.6], '旋转不该改格子');

  /* 每格姿态是**一个下拉、三选一**（互斥）：方砖有三个值 + 无，板条只有「无 / 随机镜像」 */
  assert.ok(await hasPose(page), '方砖的参数面里没有「每格姿态」下拉');
  const tilePoses = await poseOptions(page);
  assert.deepEqual(
    tilePoses.map((o) => o.value),
    ['none', 'mirror', 'rotate4', 'tileRotate'],
    `方砖的姿态选项不对：${JSON.stringify(tilePoses)}`,
  );
  assert.equal(await readPose(page), 'none', '姿态缺省应该是「无」');
  /* 三个值互斥：选一个，uniform 只会是它那一个码 */
  await setPose(page, 'mirror');
  assert.equal((await handleOf(page, 'wall-back-l')).pose, 1, '随机镜像没落到 uniform');
  await setPose(page, 'rotate4');
  assert.equal((await handleOf(page, 'wall-back-l')).pose, 2, '随机旋转没落到 uniform');
  await setPose(page, 'tileRotate');
  assert.equal((await handleOf(page, 'wall-back-l')).pose, 3, '棋盘格错位旋转没落到 uniform');
  await setPose(page, 'none');
  const posed = await handleOf(page, 'wall-back-l');
  assert.deepEqual([posed.rot, posed.pose], [1, 0], '选「无」要能把姿态关掉');
  await setCheck(page, '旋转 90°', false);

  /* ── 2.5 逐项参数（legacy 面板的「纹 · xx」）：每一项都能单独改、都真的落到画面上 ── */
  const rowOf = (label) => page.evaluate((t) => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === t);
    if (!row) return null;
    return {
      label: row.querySelector('span')?.textContent,
      value: row.querySelector('input[type=range]')?.value ?? row.querySelector('select')?.value,
      text: row.querySelector('.val')?.textContent ?? null,
      dim: row.style.opacity === '0.35',
    };
  }, label);
  const drag = async (label, v) => {
    await page.evaluate(([t, val]) => {
      const row = [...document.querySelectorAll('#card #slotParams .prow')]
        .find((r) => r.querySelector('span')?.textContent === t);
      const inp = row.querySelector('input[type=range]');
      inp.value = String(val);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }, [label, v]);
    await sleep(600);
  };

  /* 换回板条（换种类 = 回到该种类的出厂参数） */
  await page.evaluate((sel) => {
    sel.value = 'plank';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(600);
  for (const label of ['板长', '板宽', '缝宽', '缝深', '缝色', '每块色差', '错位方式']) {
    assert.ok(await rowOf(label), `板条的参数面缺少「${label}」这一行`);
  }
  assert.equal((await rowOf('缝宽')).text, '5.5 mm', '缝宽读数没按毫米显示（0.01 m 会被读成 10mm）');
  assert.equal((await rowOf('板宽')).text, '40 cm', '板宽读数没按厘米显示');
  /* 随机错缝时"行数/距离"不起作用，要置灰 —— 能拖但没反应比灰掉更像坏了 */
  assert.equal((await rowOf('错位行数')).dim, true, '随机错缝下"错位行数"应该置灰');

  await page.screenshot({ path: '.cache/overlay-param-before.png' });
  await drag('缝宽', 0.02);
  const wide = await handleOf(page, 'wall-back-l');
  assert.equal(Number(wide.seam.toFixed(3)), 0.02, '拖"缝宽"没写进 uniform');
  assert.deepEqual(wide.cell, [1.9, 0.4], '只拖缝宽，板长/板宽被重置了');
  await page.screenshot({ path: '.cache/overlay-param-seam.png' });
  const seamDiff = meanDiff('.cache/overlay-param-before.png', '.cache/overlay-param-seam.png');
  /* 缝宽是**几何**改动（只改缝和缝边倒角），不像换颜色那样整片变；
     这个机位下 5.5mm→20mm 的均值差约 0.15~0.2，噪声在 0.05 以内。 */
  assert.ok(seamDiff > 0.1, `把缝从 5.5mm 拖到 20mm，画面几乎没变（${seamDiff.toFixed(3)}）`);

  await drag('板宽', 0.12);
  const narrow = await handleOf(page, 'wall-back-l');
  assert.deepEqual(narrow.cell, [1.9, 0.12], '板宽没写进格子');
  assert.equal(Number(narrow.seam.toFixed(3)), 0.02, '只拖板宽，缝宽被重置了');
  await page.screenshot({ path: '.cache/overlay-param-width.png' });
  const widthDiff = meanDiff('.cache/overlay-param-seam.png', '.cache/overlay-param-width.png');
  assert.ok(widthDiff > 0.1, `板宽从 40cm 拖到 12cm，画面几乎没变（${widthDiff.toFixed(3)}）`);

  /* 换成"规则"错缝：行数/距离解禁，$rows 落到 uniform */
  await page.evaluate(async () => {
    const sel = [...document.querySelectorAll('#card #slotParams select')]
      .find((s) => [...s.options].some((o) => o.value === 'rows'));
    sel.value = 'rows';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
  });
  await sleep(400);
  assert.equal((await rowOf('错位行数')).dim, false, '切到规则错缝后"错位行数"应该可以拖');
  await drag('错位行数', 4);
  await drag('错位距离', 1);
  const rowsMode = await handleOf(page, 'wall-back-l');
  assert.equal(rowsMode.rows, 4, '错位行数没写进 uniform');
  assert.equal(rowsMode.jitter, 0, '规则错缝不该留随机幅度');
  assert.equal(rowsMode.offset, 1, '错位距离没写进 uniform');

  /* 换到方砖：参数面换成"砖边"，错缝那三行消失 */
  await page.evaluate((sel) => {
    sel.value = 'tile';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(600);
  assert.ok(await rowOf('砖边'), '方砖的参数面缺少「砖边」');
  assert.equal(await rowOf('板长'), null, '方砖不该出现「板长」');
  assert.equal(await rowOf('错位方式'), null, '方砖不该出现错缝参数（齐缝铺）');
  assert.deepEqual((await handleOf(page, 'wall-back-l')).cell, [0.6, 0.6], '换方砖后格子没回到砖边');

  /* ── 2.7 随机镜像真的动了基底纹理 ──────────────────────────────────
     墙面是素色涂料，镜像了也看不出来；地板是橡木，木纹有方向 ——
     开镜像前后必须看得出（这条才是"镜像只不过是个勾选框"的反证）。 */
  await openSlot(page, 'floor');
  const floorSel2 = await overlaySelect(page);
  await page.evaluate((sel) => {
    sel.value = 'plank';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, floorSel2);
  await page.evaluate(() => window.__dbg.setView({ cam: { pos: [0.6, 1.0, 1.4], target: [-1.2, 0.1, -0.6], fov: 40 } }));
  await sleep(900);
  assert.ok(await hasPose(page), '板条应该有「每格姿态」下拉（目前只有随机镜像）');
  const plankPoses = await poseOptions(page);
  assert.deepEqual(plankPoses.map((o) => o.value), ['none', 'mirror'],
    `板条的姿态选项不对（窄条转 90° 会变形）：${JSON.stringify(plankPoses)}`);
  const floorMir0 = await handleOf(page, 'floor');
  assert.equal(floorMir0.pose, 0, '刚换成板条时姿态应该为「无」');
  await page.screenshot({ path: '.cache/overlay-mirror-off.png' });
  await setPose(page, 'mirror');
  const floorMir1 = await handleOf(page, 'floor');
  assert.equal(floorMir1.pose, 1, '地板选随机镜像没落到 uniform');
  await page.screenshot({ path: '.cache/overlay-mirror-on.png' });
  const mirrorDiff = meanDiff('.cache/overlay-mirror-off.png', '.cache/overlay-mirror-on.png');
  assert.ok(mirrorDiff > 0.2, `开了随机镜像，木纹几乎没变（${mirrorDiff.toFixed(3)}）—— 镜像只写了 uniform？`);

  /* ── 3. 无基底材质（窗框 metal-dark）：不露纹样，写了也给告警 ── */
  await openSlot(page, 'win-frame-l');
  const genericSel = await overlaySelect(page);
  assert.equal(await hasNode(genericSel), false, '无基底材质不该出现纹样控件（库不给它注入纹样层）');
  const genericWarn = await page.evaluate(() => window.__dbg.renderer.patch([
    { op: 'materialParams', id: 'win-frame-l', slot: 0, params: { overlayTexture: 'plank' } },
  ]));
  assert.ok(genericWarn.some((w) => /overlayTexture/.test(w.message)),
    `无基底材质上写纹样应该告警，实际 ${JSON.stringify(genericWarn)}`);

  /* ── 4. 「贴图缩放」只放大花纹，不动拼缝 ──────────────────────────
     以前基底与纹样共用一条 uv：拖缩放时板缝跟着一起放大/缩小（1.9m 的板变成 3.8m），
     看着像换了一种铺法。现在纹样走不含缩放的 vUvP（顶点里两条 uv）。
     用平色涂料做基底 —— 画面里唯一的空间结构就是缝，"缝有没有跟着动"最干净：
     缩放前后只该有细微的颗粒变化；对照组把板长 1.9→1.0，缝必须整体挪位。 */
  await page.evaluate(() => window.__dbg.renderer.patch([{
    op: 'materials', id: 'floor', slots: [{
      base: 'paint',
      surface: { size: [1.4, 1.4], colors: ['#d8d2c8', '#d8d2c8', '#d8d2c8'], params: [0.35, 1, 0.3, 0.94], seed: 7 },
      bump: { amount: 0 },
      overlay: { texture: 'plank', strength: 100 },
      pbr: { color: '#ffffff', roughness: 1 },
    }],
  }]));
  const setTex = (params) => page.evaluate((p) => window.__dbg.renderer.patch([
    { op: 'materialParams', id: 'floor', slot: 0, params: p }]), params);
  await setTex({ textureScale: 1, overlaySeam: 0.02, overlayDepth: 1 });
  await sleep(900);
  await page.screenshot({ path: '.cache/overlay-ts-1.png' });
  await setTex({ textureScale: 2 });
  await sleep(900);
  await page.screenshot({ path: '.cache/overlay-ts-2.png' });
  await setTex({ textureScale: 1, overlayLength: 1.0 });
  await sleep(900);
  await page.screenshot({ path: '.cache/overlay-ts-len.png' });
  const tsDiff = seamMaskDiff('.cache/overlay-ts-1.png', '.cache/overlay-ts-2.png');
  const lenDiff = seamMaskDiff('.cache/overlay-ts-1.png', '.cache/overlay-ts-len.png');
  assert.ok(lenDiff > 1.2, `对照组（板长 1.9→1.0）缝几乎没动（${lenDiff.toFixed(2)}）—— 这条验收失去意义`);
  assert.ok(tsDiff < lenDiff * 0.3,
    `贴图缩放把板缝一起放大了（缝上差 ${tsDiff.toFixed(2)}，对照组 ${lenDiff.toFixed(2)}）`);

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  console.log(`[overlay] ok  地板 ${floorDiff.toFixed(2)} · 墙 ${wallDiff.toFixed(2)} · `
    + `初始 ${initial}/100% · 姿态 转${posed.rot}/每格${posed.pose} · `
    + `镜像 ${mirrorDiff.toFixed(2)} · 逐项 缝 ${seamDiff.toFixed(2)}/板宽 ${widthDiff.toFixed(2)} · `
    + `贴图缩放 ${tsDiff.toFixed(2)}（板长对照 ${lenDiff.toFixed(2)}）`);
} finally {
  await browser.close();
}
