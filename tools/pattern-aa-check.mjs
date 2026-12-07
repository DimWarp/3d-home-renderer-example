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
 * 另有第二项：**跟随旋转**（人字拼）近景下缝边不能出锯齿。整体凹凸是"绕板心转"的，
 * 板心在缝两侧不同 → 噪声采样在缝上不连续，dFdx 出尖峰，法线被掰出一排锯齿；
 * 它只改光照、不改覆盖率，上面那组指标抓不到，所以单独用近景机位量。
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
/** 近景机位（俯看地板，整体凹凸在这一档是满强度）：用来看"跟随旋转"在缝边的表现 */
const FAR_CAM = { pos: [-0.6, 1.15, 2.6], target: [-2.6, 0, -0.6] };
const CLOSE_CAM = { pos: [0.873, -3.097, 2.747], target: [0.333, -1.184, -0.754] };
const CLOSE_RECT = [420, 330, 900, 700];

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

const errorStats = (a, b, rect = RECT) => {
  const [x0, y0, x1, y1] = rect;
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

const shoot = async (page, scale, path, cam) => {
  await page.setViewport({ width: 1280 * scale, height: 720 * scale, deviceScaleFactor: 1 });
  /* 视角文件是异步落的，早先只在开头 set 一次机位时，偶尔会被后来的 applyView
     覆盖，1x/2x 比的就不是同一幅画面（p99 会飙到 100+）。
     所以先等视口/异步状态稳定，再在截图前一刻把机位摆回去。 */
  await sleep(800);
  await page.evaluate((c) => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.camera.position.set(...c.pos);
    d.controls.target.set(...c.target);
    d.controls.update();
    /* 视角/时刻的异步回调可能把灯状态改回去；截图前一刻再关一次投影 */
    if (d.__shadowBackup?.length) {
      d.setLights({ slots: d.__shadowBackup.map((s) => ({ slot: s.slot, shadow: false })) });
    }
    d.setRender({ dprCap: 1 });
  }, cam);
  await sleep(350);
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
  /* 场景装配完成后视角文件还会异步落一次（相机/渲染状态）。等它落完再摆机位，
     否则第一次截图用的是默认机位、后面才切到近景，1x/2x 比的不是同一幅画面。 */
  await sleep(1800);

  await page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    /* 低机位看地板：掠射角是缝最容易走样的地方 */
    d.camera.position.set(-0.6, 1.15, 2.6);
    d.controls.target.set(-2.6, 0, -0.6);
    d.controls.update();
    d.setRender({ aoStrength: 0, fogOn: false, bloomOn: false });
    document.querySelectorAll('#ui,#panel,#card,#mood,#hud,#copyView')
      .forEach((e) => { e.style.display = 'none'; });
    /* 地毯盖住大半地板，而且它自己的贴图也在走样，干扰判断 */
    /* 地毯盖住大半地板，而且它自己的贴图也在走样 —— 不藏掉，基线的 p99 会被它抬到 4 */
    d.renderer.patch([{ op: 'visible', id: 'rug', visible: false }]);
    /* 浮尘是随时间飘的点，1x/2x 两次截图必然不在同一位置；这一项只看纹样缝的
       抗锯齿，把尘也摘掉，免得它把 p99 抬上去。 */
    const dust = d.renderer.actors.children.find((o) => o.name === 'h3d-dust');
    if (dust) dust.visible = false;
    /* 阴影边缘的像素差远大于缝边；这一项只看缝边，整场测量期间把投影灯全关掉。
       投影是逐灯开关了，逐盏关，测完再按备份恢复。 */
    d.__shadowBackup = d.describe().lights
      .filter((l) => l.castShadow).map((l) => ({ slot: l.slot, shadow: true }));
    d.setLights({ slots: d.__shadowBackup.map((s) => ({ slot: s.slot, shadow: false })) });
    d.setRender({ dprCap: 1 });
  });
  await sleep(900);

  const measure = async (label, kind) => {
    await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
    await page.evaluate((k) => window.__dbg.renderer.patch([
      { op: 'materialParams', id: 'floor', slot: 0, params: { overlayTexture: k } },
    ]), kind);
    await sleep(600);
    const a = await shoot(page, 1, `.cache/aa-${label}-1x.png`, FAR_CAM);
    const b = downsample2x(await shoot(page, 2, `.cache/aa-${label}-2x.png`, FAR_CAM));
    return errorStats(a, b);
  };

  const none = await measure('none', 'none');
  const plank = await measure('plank', 'plank');
  const tile = await measure('tile', 'tile');
  /* 人字拼的缝全是 45° 斜线，是这套带限逻辑最吃紧的一种（斜缝的 fwidth 各向异性最明显） */
  const herring = await measure('herringbone', 'herringbone');

  /* ── 跟随旋转：整体凹凸在缝边不能出锯齿 ─────────────────────────────
     跟随旋转是"绕每块板的板心转"，板心在缝两侧不同 → 噪声采样位置在缝上不连续，
     dFdx(噪声) 是尖峰，法线会被掰出一排锯齿（只改光照、不改覆盖率，上面那组
     指标抓不到）。近景机位下分别测"跟随旋转"和"跟随旋转 + 关掉整体凹凸"：
     两者之差就是这一层的代价，正常应 ≈0；退回老写法会到 0.1 以上。 */
  const closeMeasure = async (label, params) => {
    await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
    await page.evaluate((p) => {
      const d = window.__dbg;
      /* 阴影在整场测量开始前已经关掉了，这里只摆机位 */
      d.camera.position.set(...p.cam.pos);
      d.controls.target.set(...p.cam.target);
      d.camera.fov = 34; d.camera.updateProjectionMatrix(); d.controls.update();
      d.renderer.patch([{ op: 'materialParams', id: 'floor', slot: 0, params: p.params }]);
    }, { cam: CLOSE_CAM, params });
    await sleep(700);
    const a = await shoot(page, 1, `.cache/aa-close-${label}-1x.png`, CLOSE_CAM);
    const b = downsample2x(await shoot(page, 2, `.cache/aa-close-${label}-2x.png`, CLOSE_CAM));
    return errorStats(a, b, CLOSE_RECT);
  };
  const HB = { overlayTexture: 'herringbone', overlayLength: 0.6, overlayWidth: 0.12, overlaySeam: 0.003 };
  const closeFollow = await closeMeasure('follow', { ...HB, overlayPose: 'followRotate' });
  const closeFlat = await closeMeasure('follow-flat', { ...HB, overlayPose: 'followRotate', unevennessAmount: 0 });
  const grainCost = +(closeFollow.mean - closeFlat.mean).toFixed(2);
  await page.evaluate(() => {
    const d = window.__dbg;
    if (d.__shadowBackup?.length) d.setLights({ slots: d.__shadowBackup });
  });
  assert.ok(grainCost <= 0.06,
    `跟随旋转让缝边多出 ${grainCost} 的像素差（≤0.06）：整体凹凸绕板心转，`
    + `噪声采样在缝上不连续 → 法线出锯齿（h3dPatFade 没生效？）`);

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
  assert.ok(shader.frag.includes('h3dPatFade'), '整体凹凸没有"缝边收手"（缝边会出锯齿）');
  assert.ok(/h3dDslope \*= h3dPatFade/.test(shader.frag), '缝边收手没接在整体凹凸的法线上');
  assert.ok(/min\(h3dD, 0\.7\) \* h3dPatFade/.test(shader.frag), '缝边收手没接在整体凹凸的颜色调制上');

  console.log(`[aa] ok  基线 p99 ${none.p99} · 板条 ${plank.p99} · 方砖 ${tile.p99}`
    + ` · 人字拼 ${herring.p99}（均值 ${none.mean}/${plank.mean}/${tile.mean}/${herring.mean}）`
    + ` · 跟随旋转缝边代价 ${grainCost}`);
} finally {
  await browser.close();
}
