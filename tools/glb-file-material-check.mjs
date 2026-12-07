/**
 * 验收：GLB 的材质真的画得出来，而且**面板能改它**。
 *
 * 三个坑，症状都是"这柜子换什么材质都是一块纯色"：
 *   1. 几何**没有 UV**（Blender 里没展 UV 就导出，只有 POSITION/NORMAL）。
 *      以前缺 UV 就填 0 —— 程序化基底全按 `uv × uvMeters` 取样，全 0 就是整面
 *      取同一个点，于是换什么材质都是纯色、贴图永远采样同一个 texel。
 *      现在的口径：按位置补一套米制盒式投影（见 loadGlb 的 boxUv）。
 *   2. 老资产用已归档的 `KHR_materials_pbrSpecularGlossiness`：three r155 起不再
 *      解析，会静默产出"纯白 + metalness 1 + 无贴图"。示例侧自己补（recoverSpecGloss）。
 *      注意它只在用这个扩展的资产上才会被触发 —— 当前场景没有这种资产了，
 *      所以这里不断言它（换回老资产时那段代码照旧生效）。
 *   3. 有些 GLB 带一段**单关键帧的空动画**：有 clip 就走 actors 节点树渲染，
 *      而节点树用 GLB 原始材质 —— 面板里的槽位材质永远不生效。
 *
 * 断言分三层：
 *   · 几何：每个可见网格的 UV 都不能退化（否则任何材质都是纯色）
 *   · 渲染路径：目标物件不是通过 actors 节点树画的（否则材质面板够不着它）
 *   · 像素：把它的槽位换成醒目材质，它占的那块像素必须变
 *
 * 用法：node tools/glb-file-material-check.mjs [url] [物件 id]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const ID = process.argv[3] ?? 'wardrobe-100';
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
  const noUv = [];
  page.on('console', (m) => {
    if (/\[glb\] .* 个网格没有 UV/.test(m.text())) noUv.push(m.text());
  });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(1500);

  /* ── 1. 几何：可见网格的 UV 不能退化 ── */
  const geo = await page.evaluate(() => {
    let scene = window.__dbg.renderer.actors.parent;
    while (scene && !scene.isScene) scene = scene.parent;
    const bad = [];
    let checked = 0;
    scene.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      const uv = o.geometry.getAttribute('uv');
      if (!uv) { bad.push({ mesh: o.name, why: '没有 uv 属性' }); return; }
      let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
      for (let i = 0; i < uv.count; i++) {
        u0 = Math.min(u0, uv.getX(i)); u1 = Math.max(u1, uv.getX(i));
        v0 = Math.min(v0, uv.getY(i)); v1 = Math.max(v1, uv.getY(i));
      }
      checked += 1;
      if (Math.max(u1 - u0, v1 - v0) < 1e-3) {
        bad.push({ mesh: o.name, why: `UV 退化成一点 (u ${(u1 - u0).toFixed(4)}, v ${(v1 - v0).toFixed(4)})` });
      }
    });
    return { bad, checked };
  });
  assert.deepEqual(geo.bad, [],
    `这些网格的 UV 退化了，换什么材质都只会是纯色：${JSON.stringify(geo.bad)}`);
  assert.ok(geo.checked >= 10, `只检查到 ${geo.checked} 个网格，场景没装配完？`);

  /* ── 1.5 带贴图的 GLB：文件材质的贴图必须还在资产 uv（channel 0） ──
     这条钉的是上一版的真实事故：`uv:'box'` 是**资产级**声明，被判成"整个资产换坐标系"，
     连文件材质的贴图也被挪到 uv1 —— 沙发的 atlas 布料图当场散架（投影坐标去采摊平图）。 */
  const fileUv = await page.evaluate(() => {
    let scene = window.__dbg.renderer.actors.parent;
    while (scene && !scene.isScene) scene = scene.parent;
    const out = [];
    scene.traverse((o) => {
      if (!o.isMesh || o.name !== 'sofa') return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        out.push({
          colored: Boolean(m?.map),
          box: m?.defines?.H3D_UV_BOX === '',
          channel: m?.map?.channel ?? null,
        });
      }
    });
    return out;
  });
  assert.ok(fileUv.length > 0, '场景里找不到沙发（带 GLB 贴图的样本）');
  const textured = fileUv.filter((m) => m.colored);
  assert.ok(textured.length > 0, '沙发的文件材质没有贴图，这条验收失去意义');
  assert.deepEqual(textured.map((m) => m.channel), textured.map(() => 0),
    `文件材质的贴图被挂到了第二套 uv（channel ≠ 0），文件 uv 失效：${JSON.stringify(textured)}`);
  assert.deepEqual(fileUv.filter((m) => m.box), [],
    '文件材质不该走盒式投影（它必须用资产自己的 uv）');

  /* ── 2. 目标物件：不能走 actors 节点树（走了材质面板就够不着） ── */
  const tgt = await page.evaluate((id) => {
    const d = window.__dbg;
    const item = d.ir.items.find((i) => i.id === id);
    if (!item) return null;
    const asset = d.assets[item.asset];
    return {
      slots: item.materials?.length ?? 0,
      irVisible: item.renderState?.visible !== false,
      inActors: d.renderer.actors.children.some((c) => c.name === `actor:${id}`),
      center: d.proxyCenter(id),
      /* GLB 的 uv 是美术摊的图：内建材质必须绕开它走米制盒式投影 */
      uvMode: asset?.uv ?? 'authored',
      hasUv1: Boolean(asset?.geometry?.getAttribute('uv1')),
    };
  }, ID);
  assert.ok(tgt, `场景里没有物件「${ID}」（换资产后记得改本脚本的默认 id 或传第二个参数）`);
  assert.equal(tgt.inActors, false, `「${ID}」走的是 actors 节点树渲染，槽位材质面板够不着它`);
  assert.equal(tgt.irVisible, true, 'IR 条目被标成不可见，说明它走了节点树那条路');
  assert.equal(tgt.uvMode, 'box', `「${ID}」没声明 asset.uv:'box' —— 内建材质会用资产的摊平图 UV 铺料`);
  assert.equal(tgt.hasUv1, true, `「${ID}」的几何上没有 uv1 —— 盒式投影没生成，内建材质会整面纯色`);

  /* ── 3. 像素：换成醒目的库内材质，它占的那块必须变 ── */
  await page.evaluate((c) => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.controls.enabled = false;
    /* 世界是 Z-up（与场景同坐标）：相机退到物件 -Y 一侧、高度 1.5m */
    d.camera.position.set(c[0] - 0.9, c[1] - 2.4, 1.5);
    d.controls.target.set(c[0], c[1], 1.0);
    d.controls.update();
    d.camera.updateMatrixWorld(true);
  }, tgt.center);
  await sleep(400);

  /* 用拾取代理的矩阵 + 资产包围盒投出屏幕框，取中间 40%：不依赖固定机位 */
  const box = await page.evaluate((id) => {
    const d = window.__dbg;
    const item = d.ir.items.find((i) => i.id === id);
    const bounds = d.assets[item.asset].bounds;
    /* 代理的 matrix 是世界矩阵（Z-up，列主序），和 item.matrix 同一套；
       资产 bounds 是**资产坐标**（GLB 是 glTF 的 Y-up），要先乘库对 up:'y' 做的
       同一个换轴（绕 X +90°）才是世界里的包围盒 —— 漏了它屏幕框会差 90°，
       取样框落到别的东西上，纯色基准反而更高。 */
    const m = new d.THREE.Matrix4().fromArray(d.proxyMatrix(id));
    if (d.assets[item.asset].up === 'y') {
      m.multiply(new d.THREE.Matrix4().makeRotationX(Math.PI / 2));
    }
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const cx of [bounds[0][0], bounds[1][0]]) {
      for (const cy of [bounds[0][1], bounds[1][1]]) {
        for (const cz of [bounds[0][2], bounds[1][2]]) {
          const v = new d.THREE.Vector3(cx, cy, cz).applyMatrix4(m).project(d.camera);
          const px = (v.x * 0.5 + 0.5) * 1280;
          const py = (-v.y * 0.5 + 0.5) * 720;
          x0 = Math.min(x0, px); y0 = Math.min(y0, py);
          x1 = Math.max(x1, px); y1 = Math.max(y1, py);
        }
      }
    }
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
    const w = x1 - x0, h = y1 - y0;
    return { x0: clamp(x0 + w * 0.3, 0, 1279), y0: clamp(y0 + h * 0.3, 0, 719),
      x1: clamp(x1 - w * 0.3, 0, 1279), y1: clamp(y1 - h * 0.3, 0, 719) };
  }, ID);
  assert.ok(box.x1 - box.x0 > 20 && box.y1 - box.y0 > 20,
    `「${ID}」在屏幕上太小，无法验收：${JSON.stringify(box)}`);

  /* 区域内亮度的标准差：纯色 ≈ 0（只剩 AO/光照噪声），铺开的木纹几十 */
  const sdOf = (png) => {
    let sum = 0; let sum2 = 0; let cnt = 0;
    for (let y = box.y0; y < box.y1; y++) {
      for (let x = box.x0; x < box.x1; x++) {
        const i = (y * png.width + x) * 4;
        const l = 0.2126 * png.data[i] + 0.7152 * png.data[i + 1] + 0.0722 * png.data[i + 2];
        sum += l; sum2 += l * l; cnt++;
      }
    }
    const lum = sum / cnt;
    return Math.sqrt(Math.max(0, sum2 / cnt - lum * lum));
  };
  const mean = (png) => {
    let s = [0, 0, 0], n = 0;
    for (let y = box.y0; y < box.y1; y++) {
      for (let x = box.x0; x < box.x1; x++) {
        const i = (y * png.width + x) * 4;
        s[0] += png.data[i]; s[1] += png.data[i + 1]; s[2] += png.data[i + 2]; n++;
      }
    }
    return s.map((v) => v / n);
  };
  /* 先钉住"逐槽"这件事：只换 1 号槽，0 号槽必须还是文件材质、还吃 GLB 自己的 uv。
     两个槽同在一件上，一套 UV 一种来源，不能因为某件有一槽改成内建材质就整体换坐标系。 */
  const mixed = await page.evaluate((id) => {
    window.__dbg.renderer.patch([{ op: 'materials', id,
      slots: [undefined, { base: 'oak' }] }]);
    let scene = window.__dbg.renderer.actors.parent;
    while (scene && !scene.isScene) scene = scene.parent;
    let mesh = null;
    scene.traverse((o) => { if (!mesh && o.isMesh && o.name === id) mesh = o; });
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    return mats.map((m) => m?.defines?.H3D_UV_BOX === '');
  }, ID);
  assert.equal(mixed.length, tgt.slots, `槽位数对不上：${mixed.length} vs ${tgt.slots}`);
  assert.deepEqual(mixed, [false, true],
    `逐槽的 UV 来源不对（false = 文件材质吃 GLB uv，true = 内建材质吃盒式投影）：${JSON.stringify(mixed)}`);

  const before = mean(PNG.sync.read(Buffer.from(await page.screenshot())));

  const warned = await page.evaluate((id) => {
    const slots = window.__dbg.ir.items.find((i) => i.id === id).materials ?? [];
    const red = { base: 'generic',
      pbr: { color: '#ff0000', roughness: 0.9, metalness: 0, opacity: 1, alpha: 'opaque' } };
    return window.__dbg.renderer.patch([{ op: 'materials', id, slots: slots.map(() => red) }]);
  }, ID);
  assert.deepEqual(warned, [], `换槽位材质报了警告：${JSON.stringify(warned)}`);
  await sleep(1200);
  const redFrame = PNG.sync.read(Buffer.from(await page.screenshot()));
  const after = mean(redFrame);
  const delta = after.map((v, i) => Math.abs(v - before[i]));
  assert.ok(Math.max(...delta) > 6,
    `换成库内材质后画面没变（${ID} 的槽位材质打不到它）：前 ${before.map(Math.round)} 后 ${after.map(Math.round)}`);

  /* 纯红只证明"材质挂上了"。内建材质在 GLB 上还得**铺得开**：uv 用不上时整面取到
     同一个点，那也是一块颜色，ΔRGB 照样很大，但木纹/板缝全没了。换一块有图案的料钉住。 */
  await page.evaluate((id) => {
    const slots = window.__dbg.ir.items.find((i) => i.id === id).materials ?? [];
    const oak = {
      base: 'oak',
      surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
      pattern: { kind: 'plank', cell: [1.9, 0.4], offset: 0, jitter: 1, seam: 0.0055, depth: 0.58, tint: 0.17, color: '#2a1a0e' },
    };
    return window.__dbg.renderer.patch([{ op: 'materials', id, slots: slots.map(() => oak) }]);
  }, ID);
  await sleep(1500);
  const sd = sdOf(PNG.sync.read(Buffer.from(await page.screenshot())));
  /* 和"纯色那一张"比：阈值自己跟着光照/AO 噪声走，不写死一个数 */
  const sdFlat = sdOf(redFrame);
  assert.ok(sd > Math.max(6, sdFlat * 3),
    `内建材质在「${ID}」上是纯色（亮度标准差 ${sd.toFixed(1)}，纯色基准 ${sdFlat.toFixed(1)}）`
    + '：uv 没铺开，检查 asset.uv / uv1');

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);

  console.log(`glb 材质 ✓ ${geo.checked} 个可见网格 UV 都正常`
    + `（${noUv.length} 个 GLB 没有 UV，已补）· ${ID} uv=${tgt.uvMode}`
    + ` 换材质 ΔRGB=${delta.map((v) => v.toFixed(1)).join('/')} 橡木亮度标准差=${sd.toFixed(1)}`);
} finally {
  await browser.close();
}
