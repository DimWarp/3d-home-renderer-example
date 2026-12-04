/**
 * 验收：纹样层（板条 / 方砖…）的缝在掠射角下**不能断成一串虚线点**。
 *
 * 为什么单独量这一项：缝是解析式 shader 画的细线（板条 5.5mm），它的抗锯齿宽度
 * 取自屏幕空间导数。缝只有一两个像素宽时，导数逐像素乱跳 → 覆盖率一跳一跳 →
 * 缝被画成断续的点，动起来就是"闪"。肉眼看是"纹样层有锯齿感"，但和基底烘焙
 * 那次是两回事：基底有 mipmap，纹样层没有。
 *
 * 量法：同一机位渲两次（1280×720 与 2560×1440），把 2× 的降采样当"真值"，
 * 统计两者在纯地板区域的逐像素差。**只比同一套 shader 的两种采样密度**，
 * 所以它衡量的是走样，不是画风。
 *
 * 用法：node tools/pattern-aa-check.mjs [url]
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
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 纯地板区域（1280×720 坐标）：避开沙发、墙、地毯 */
const RECT = [140, 360, 700, 660];

const downsample2x = (img) => {
  const w = Math.floor(img.width / 2), h = Math.floor(img.height / 2);
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      const s = img.data[((y * 2) * img.width + x * 2) * 4 + c]
        + img.data[((y * 2) * img.width + x * 2 + 1) * 4 + c]
        + img.data[((y * 2 + 1) * img.width + x * 2) * 4 + c]
        + img.data[((y * 2 + 1) * img.width + x * 2 + 1) * 4 + c];
      out.data[(y * w + x) * 4 + c] = Math.round(s / 4);
    }
    out.data[(y * w + x) * 4 + 3] = 255;
  }
  return out;
};

const errorStats = (a, b) => {
  const [x0, y0, x1, y1] = RECT;
  const ds = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * a.width + x) * 4;
    let d = 0;
    for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(a.data[i + c] - b.data[i + c]));
    ds.push(d);
  }
  ds.sort((p, q) => p - q);
  return {
    p99: ds[Math.floor(ds.length * 0.99)],
    mean: +(ds.reduce((s, v) => s + v, 0) / ds.length).toFixed(2),
  };
};

const shoot = async (page, scale, path) => {
  await page.setViewport({ width: 1280 * scale, height: 720 * scale, deviceScaleFactor: 1 });
  await page.evaluate(() => window.__dbg.setQuality({ dpr: 1, dprCap: 1 }));
  await sleep(1100);
  await page.screenshot({ path });
  return PNG.sync.read(fs.readFileSync(path));
};

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  await page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    /* 低机位看地板：掠射角是缝最容易走样的地方 */
    d.camera.position.set(-0.6, 1.15, 2.6);
    d.controls.target.set(-2.6, 0, -0.6);
    d.controls.update();
    d.setPipeline({ aoOn: false, fogOn: false, bloomOn: false });
    document.querySelectorAll('#ui,#panel,#card,#mood,#hud,#copyView')
      .forEach((e) => { e.style.display = 'none'; });
    /* 地毯盖住大半地板，而且它自己的贴图也在走样，干扰判断 */
    /* 地毯盖住大半地板，而且它自己的贴图也在走样 —— 不藏掉，基线的 p99 会被它抬到 4 */
    d.renderer.patch([{ op: 'visible', id: 'rug', visible: false }]);
    d.setQuality({ dpr: 1, dprCap: 1 });
  });
  await sleep(900);

  const measure = async (label, kind) => {
    await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
    await page.evaluate((k) => window.__dbg.renderer.patch([
      { op: 'materialParams', id: 'floor', slot: 0, params: { overlayTexture: k } },
    ]), kind);
    await sleep(600);
    const a = await shoot(page, 1, `.cache/aa-${label}-1x.png`);
    const b = downsample2x(await shoot(page, 2, `.cache/aa-${label}-2x.png`));
    return errorStats(a, b);
  };

  const none = await measure('none', 'none');
  const plank = await measure('plank', 'plank');
  const tile = await measure('tile', 'tile');
  /* 人字拼的缝全是 45° 斜线，是这套带限逻辑最吃紧的一种（斜缝的 fwidth 各向异性最明显） */
  const herring = await measure('herringbone', 'herringbone');

  /* 整层关掉是基线（基底本身已经烘焙过，只剩几何边缘的一点差） */
  assert.ok(none.p99 <= 4, `基线（无纹样）就有 p99=${none.p99}，先查基底烘焙`);
  /* 缝的过渡带必须和缝同量级，否则断成虚线点：这条线是 p99≈6~7，
     11 以上说明又退回"靠 fwidth 单打独斗"的老写法 */
  for (const [name, st] of [['板条', plank], ['方砖', tile], ['人字拼', herring]]) {
    assert.ok(st.p99 <= 9, `${name}的缝走样 p99=${st.p99}（>9 就是断成虚线点了）`);
    assert.ok(st.p99 <= none.p99 + 6, `${name}的缝比基底本身糙太多：p99 ${st.p99} vs 基线 ${none.p99}`);
  }
  assert.deepEqual(errors, [], `页面报错：${errors.join('; ')}`);

  /* 结构性守护：法线必须走解析梯度（gradQ → 切基 → 世界方向），
     不能退回逐像素 dFdx(height)。后者在缝边有一排 2px 周期的"拉链"齿，
     而且不会随颜色一起被上面的指标抓到（它只改光照，不改覆盖率）。 */
  const shader = await page.evaluate(async () => {
    const meshes = [];
    window.__dbg.actors.parent.traverse((o) => { if (o.isMesh) meshes.push(o); });
    const mat = meshes.find((m) => m.name === 'floor').material;
    const orig = mat.onBeforeCompile;
    let frag = '';
    let vert = '';
    mat.onBeforeCompile = (s, r) => { orig(s, r); frag = s.fragmentShader; vert = s.vertexShader; };
    mat.customProgramCacheKey = () => 'aa-probe-' + Math.random();
    mat.needsUpdate = true;
    await new Promise((res) => setTimeout(res, 900));
    return { frag, vert };
  });
  assert.ok(shader.frag.includes('h3dPatGrad'), '片元着色器里没有 gradQ 输出（纹样法线退回 dFdx 了？）');
  assert.ok(shader.frag.includes('h3dGw'), '没有把解析梯度换算成世界方向（切基那段丢了）');
  assert.ok(!shader.frag.includes('h3dPatHeight'), '还在对纹样高度做 dFdx —— 缝边会有 2px 拉链齿');
  assert.ok(shader.vert.includes('instanceMatrix * h3dWp4'), 'vH3dWPos 漏了 instanceMatrix（合批实例的切基会歪）');
  assert.ok(shader.frag.includes('gLod'), '解析梯度没有按距离收掉，远景地板会闪');

  console.log(`[aa] ok  基线 p99 ${none.p99} · 板条 ${plank.p99} · 方砖 ${tile.p99}`
    + ` · 人字拼 ${herring.p99}（均值 ${none.mean}/${plank.mean}/${tile.mean}/${herring.mean}）`);
} finally {
  await browser.close();
}
