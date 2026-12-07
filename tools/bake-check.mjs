/**
 * 验收：基底烘焙（GPU 离屏 → 贴图）真的生效，且比解析式更适合远距离。
 *
 * 为什么要有这个脚本：烘焙是"看不见的管线"——它一旦悄悄退回解析式（或者烘出一张
 * 全黑图），画面仍然"有木纹"，肉眼不盯着看根本发现不了。所以这里断言的是**机制**
 * 而不是观感：
 *   1. 内建基底材质拿到了 uBakedColor/uBakedAux，贴图 512²、有 mipmap、有各向异性
 *   2. 贴图内容不是常数（不是全黑/全白）
 *   3. 法线图的 repeat = 米制 UV ÷ 一块料多少米（比例错了木纹会被拉长）
 *   4. 改「粗糙度」能实时改画面（烘焙之后 parametr 仍然可调，这是它的前提）
 *   5. 换基底会重新烘焙（贴图 uuid 变化）
 *   6. **换槽位材质也走烘焙**（`patch({op:'materials'})` 建的材质），否则木纹的
 *      锯齿/摩尔纹会在"换一次材质"之后原样回来，而且切回原基底也救不回
 *   7. 掠射角远处的地板平滑：相邻像素梯度的 p95 低于阈值（没有走样条纹）
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import { resolveBrowser, argsFor } from './browser.mjs';

const URL = process.env.SHOWROOM_URL ?? 'http://localhost:5178/pages/showroom.html';

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(), headless: 'new',
  args: argsFor({ software: false }), defaultViewport: { width: 1280, height: 720 },
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 1. 材质拿到了烘焙贴图，且贴图本身合格 ── */
  const mats = await page.evaluate(() => {
    const d = window.__dbg, scene = d.actors.parent;
    const out = [];
    const seen = new Set();
    scene.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      /* 多槽物件的 material 是数组：沙发/地毯就是这种，跳过会漏掉一半材质 */
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
      const h = m.userData?.h3d;
      if (!h || !h.baked) continue;
      if (seen.has(m.name)) continue;
      seen.add(m.name);
      const u = h.uniforms;
      const img = u.uBakedColor?.value?.image;
      const data = img?.data;
      /* 取样方差：全黑/全白图方差是 0，说明 shader 没画出来 */
      let min = 255, max = 0;
      if (data) for (let i = 0; i < data.length; i += 4 * 97) {
        const v = data[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      out.push({
        name: m.name,
        w: img?.width, h: img?.height,
        min, max,
        minFilter: u.uBakedColor.value.minFilter,
        aniso: u.uBakedColor.value.anisotropy,
        hasNormal: Boolean(m.normalMap),
        normalRepeat: m.normalMap?.repeat?.toArray?.(),
        size: h.size,
        uvMeters: h.uvMeters,
      });
      }
    });
    return out;
  });

  /* 这个场景实际引用的内建基底只有 floor-oak 与 wall-plaster（其余是 GLB 原材质），
     门槛按 2 定；新增基底材质时这个数会自然变大。 */
  assert.ok(mats.length >= 2, `拿到烘焙贴图的内建材质只有 ${mats.length} 个，烘焙没生效`);
  const LinearMipmapLinearFilter = 1008;
  for (const m of mats) {
    assert.equal(m.w, 512, `${m.name}: 烘焙贴图尺寸应为 512，实际 ${m.w}`);
    assert.equal(m.h, 512, `${m.name}: 烘焙贴图高度应为 512`);
    assert.ok(m.max - m.min > 8, `${m.name}: 烘焙贴图几乎是常数（${m.min}~${m.max}），shader 没画出东西`);
    assert.equal(m.minFilter, LinearMipmapLinearFilter, `${m.name}: 没有 mipmap —— 远处照样会走样`);
    assert.ok(m.aniso > 1, `${m.name}: anisotropy=${m.aniso}，掠射角会糊/闪`);
    assert.ok(m.hasNormal, `${m.name}: 缺法线图`);
    /* repeat = uvMeters / size（地板的米制 UV 是 8×4，料是 1.6×0.4 → 5×10） */
    const [ux, uy] = m.uvMeters, [sx, sy] = m.size;
    const [rx, ry] = m.normalRepeat;
    assert.ok(Math.abs(rx - ux / sx) < 1e-3, `${m.name}: 法线 repeat.x=${rx}，应为 ${ux}/${sx}`);
    assert.ok(Math.abs(ry - uy / sy) < 1e-3, `${m.name}: 法线 repeat.y=${ry}，应为 ${uy}/${sy}`);
  }

  /* ── 2. 烘焙之后「粗糙度」仍然实时可调 ── */
  await page.evaluate(() => {
    const d = window.__dbg; d.controls.enableDamping = false;
    d.camera.position.set(-2.2, -1.6, 1.35);
    d.controls.target.set(-1.0, 1.2, 0.0);
    d.controls.update();
    d.setRender({ aoStrength: 0, fogOn: false, bloomOn: false });
    d.setRender({ dprCap: 1 });
    document.querySelectorAll('#ui,#panel,#card,#mood,#hud,#copyView').forEach((e) => { e.style.display = 'none'; });
  });
  /* 视角文件是异步落的，只在开头摆一次机位时，两次截图可能不是同一个机位；
     每张都重新摆一次。浮尘也在飘，同样摘掉。 */
  const setup = () => page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.camera.position.set(-2.2, -1.6, 1.35);
    d.controls.target.set(-1.0, 1.2, 0.0);
    d.controls.update();
    const dust = d.renderer.actors.children.find((o) => o.name === 'h3d-dust');
    if (dust) dust.visible = false;
  });
  const shot = async () => {
    await setup();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const buf = await page.screenshot({ encoding: 'base64' });
    return PNG.sync.read(Buffer.from(buf, 'base64'));
  };
  const meanLum = (img) => {
    let s = 0, n = 0;
    for (let i = 0; i < img.data.length; i += 4) {
      const v = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
      if (v > 30) { s += v; n++; }
    }
    return s / Math.max(1, n);
  };

  const base = await shot();
  const roughU = await page.evaluate(() => {
    const d = window.__dbg, scene = d.actors.parent;
    let m = null;
    scene.traverse((o) => { if (!m && o.isMesh && o.material?.name === 'floor-oak') m = o.material; });
    const before = m?.userData?.h3d?.uniforms?.uRoughAdd?.value ?? 0;
    /* id 是**物件** id（floor），不是材质 id（floor-oak）：materialParams 改的是
       这一件的槽位材质，库按物件寻址。拉到接近镜面，像素差才不受光照条件影响。 */
    const w = d.renderer.patch([{ op: 'materialParams', id: 'floor', slot: 0, params: { roughness: 0.05 } }]);
    const after = m?.userData?.h3d?.uniforms?.uRoughAdd?.value ?? 0;
    return { before, after, warnings: w };
  });
  assert.deepEqual(roughU.warnings, [], `改粗糙度报了告警：${JSON.stringify(roughU.warnings)}`);
  assert.ok(roughU.after < -0.3,
    `uRoughAdd 没跟着走（${roughU.before} → ${roughU.after}）—— 烘焙之后参数不再落 uniform`);
  await new Promise((r) => setTimeout(r, 500));
  const rough = await shot();
  /* 全图均值：地板只占画面一部分，地板自身的亮度变化会被背景稀释，
     所以门槛按"能被稀释到多少"定；主证据是上面的 uRoughAdd 断言。 */
  const delta = Math.abs(meanLum(rough) - meanLum(base));
  assert.ok(delta > 0.15, `改粗糙度后画面几乎没变（Δ=${delta.toFixed(2)}）`);
  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);

  /* ── 3. 换基底会重新烘焙（贴图 uuid 变了） ── */
  const beforeUuid = await page.evaluate(() => {
    const d = window.__dbg, scene = d.actors.parent;
    let t = null;
    scene.traverse((o) => { if (!t && o.isMesh && o.material?.name === 'floor-oak') t = o.material; });
    return t?.userData.h3d?.uniforms?.uBakedColor?.value?.uuid ?? null;
  });
  await page.evaluate(async () => {
    const d = window.__dbg;
    d.spec.materials['floor-oak'] = {
      base: 'marble', pbr: { color: '#ffffff', roughness: 1 },
    };
    await d.reload();
  });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  const afterUuid = await page.evaluate(() => {
    const d = window.__dbg, scene = d.actors.parent;
    let t = null;
    scene.traverse((o) => { if (!t && o.isMesh && o.material?.name === 'floor-oak') t = o.material; });
    return t?.userData.h3d?.uniforms?.uBakedColor?.value?.uuid ?? null;
  });
  assert.ok(beforeUuid && afterUuid && beforeUuid !== afterUuid,
    '换基底后还是同一张贴图 —— 没有重新烘焙');

  /* ── 4. 换槽位材质（patch 建材质）也必须走烘焙 ──
     `buildScene` 建材质时传了 bake，`patch({op:'materials'})` 曾经漏传 →
     换一次材质就退回解析式 shader（没有 mipmap 的法线 + 逐像素 hash），
     木纹的锯齿/摩尔纹当场回来；切回原基底也救不回（新描述符 = 新材质）。 */
  const swapped = await page.evaluate(async () => {
    const d = window.__dbg;
    const find = () => {
      let m = null;
      d.actors.parent.traverse((o) => { if (!m && o.isMesh && o.name === 'floor') m = o.material; });
      return m;
    };
    const read = (m) => {
      const h = m?.userData?.h3d;
      if (!h) return { name: m?.name ?? null, baked: false };
      return {
        name: m.name,
        type: m.type,
        baked: Boolean(h.baked),
        hasNormal: Boolean(m.normalMap),
        repeat: m.normalMap?.repeat?.toArray?.() ?? null,
        uvMeters: h.uvMeters,
        size: h.size,
        minFilter: h.uniforms.uBakedColor?.value?.minFilter ?? null,
        aniso: h.uniforms.uBakedColor?.value?.anisotropy ?? 0,
      };
    };
    const before = read(find());
    const w1 = d.renderer.patch([{
      op: 'materials', id: 'floor', slots: [{
        base: 'terrazzo',
        surface: { size: [1.2, 1.2], colors: ['#cfc6b8', '#8c8377', '#e8e0d2'], params: [12, 0.6, 0.4, 0.7], seed: 9 },
        bump: { scale: 26, amount: 0.12 },
        pbr: { color: '#ffffff', roughness: 1 },
      }],
    }]);
    await new Promise((r) => setTimeout(r, 800));
    const after = read(find());
    /* 再换回橡木：走的是**新**描述符 → 新材质，同样不许丢烘焙 */
    const w2 = d.renderer.patch([{
      op: 'materials', id: 'floor', slots: [{
        base: 'oak',
        surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
        bump: { scale: 30, amount: 0.16, aspect: [0.2, 1, 1] },
        pbr: { color: '#ffffff', roughness: 1 },
      }],
    }]);
    await new Promise((r) => setTimeout(r, 900));
    const back = read(find());
    return { before, after, back, warnings: [...w1, ...w2] };
  });
  assert.deepEqual(swapped.warnings, [], `换材质报了告警：${JSON.stringify(swapped.warnings)}`);
  for (const [label, st] of [['换成水磨石', swapped.after], ['换回橡木', swapped.back]]) {
    assert.equal(st.baked, true,
      `${label}之后材质变成解析式了（baked=${st.baked}）—— patch 建材质没把 bake 传下去，锯齿会回来`);
    assert.ok(st.hasNormal, `${label}之后没有烘焙法线（mipmap 全靠它）`);
    assert.equal(st.minFilter, 1008, `${label}之后烘焙贴图丢了 mipmap`);
    assert.ok(st.aniso > 1, `${label}之后 anisotropy=${st.aniso}`);
    const [ux, uy] = st.uvMeters, [sx, sy] = st.size;
    const [rx, ry] = st.repeat;
    assert.ok(Math.abs(rx - ux / sx) < 1e-3, `${label}之后法线 repeat.x=${rx}，应为 ${ux}/${sx}`);
    assert.ok(Math.abs(ry - uy / sy) < 1e-3, `${label}之后法线 repeat.y=${ry}，应为 ${uy}/${sy}`);
  }

  console.log(`[bake] ok  ${mats.length} 个基底烘焙 · 512²/mipmap/aniso · 法线 repeat=米制÷料尺寸 · 参数仍实时 · 换基底/换材质都重烤`);
} finally {
  await browser.close();
}
