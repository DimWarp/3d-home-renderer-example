/**
 * 验收：整体凹凸（世界空间噪声层）**按类别**取预设，且织物没有这一层。
 *
 * 三个回归点：
 *   1. 示例以前给每个槽位材质都补 `{ scale: 28, amount: 1 }`（最重的一档）——
 *      换什么料都是同一套等向噪声，强度一拉就"脏"。现在缺省由库按类别给：
 *      木 = scene 那套拉长的丝状噪声（30/m、.16、aspect [0.2,1,1]），
 *      石 / 金属 / 涂料 = 同一套等向砂粒（24/m、.12）。
 *   2. IR 里写了 `bump` 就逐项覆盖，**没写的项继续吃预设**（只改 scale 不该把
 *      木的拉长一起抹掉）。
 *   3. 织物 / 透明没有这一层：不建 uniform、不注入片元、参数面里也不出现；
 *      真写了参数要给 warning，不能静默。
 *
 * 用法：node tools/detail-check.mjs [url]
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

  /* ── 1. 参数面：织物 / 透明不露这三项，木露 ── */
  const schema = await page.evaluate(() => {
    const mp = window.__dbg.describe().materialParams;
    const pick = (b) => (mp[b] ?? []).map((p) => p.ir);
    return {
      boucle: pick('boucle'), linen: pick('linen'), rug: pick('rug'), glass: pick('glass'), oak: pick('oak'),
    };
  });
  const has = (list, k) => list.includes(k);
  for (const [name, list] of [['boucle', schema.boucle], ['linen', schema.linen], ['rug', schema.rug], ['glass', schema.glass]]) {
    for (const k of ['unevennessScale', 'unevennessRotate90', 'unevennessAmount']) {
      assert.equal(has(list, k), false, `${name} 的参数面不该有 ${k}（这一层不存在）`);
    }
  }
  for (const k of ['unevennessScale', 'unevennessRotate90', 'unevennessAmount']) {
    assert.ok(has(schema.oak, k), `木的参数面缺 ${k}`);
  }

  /* ── 1.5 面板：织物槽位里不该出现这三行；木槽位里有 ── */
  const rowsOf = async (id) => {
    await page.evaluate((itemId) => window.__dbg.select(itemId), id);
    await sleep(250);
    await page.evaluate(() => {
      document.querySelectorAll('#card .slot')[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await sleep(300);
    return page.evaluate(() => [...document.querySelectorAll('#card #slotParams .prow')]
      .map((r) => r.querySelector('span')?.textContent ?? ''));
  };
  const uneven = (rows) => rows.filter((t) => t.startsWith('整体凹凸'));
  const pickBase = async (value) => {
    await page.evaluate((v) => {
      /* 材质下拉在槽位行里（`#card .slot select`），参数区 `#slotParams` 只放 schema 行 */
      const sel = [...document.querySelectorAll('#card .slot select')]
        .find((s) => [...s.options].some((o) => o.value.startsWith('base:')));
      if (!sel) throw new Error('槽位里找不到材质下拉');
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await sleep(800);
  };
  /* 地板（橡木）→ 三行；把它换成圈绒 → 三行整段消失；换回来 → 又出现 */
  const floorRows = await rowsOf('floor');
  assert.equal(uneven(floorRows).length, 3, `地板（橡木）该有三根整体凹凸滑杆，实际 ${uneven(floorRows).join('/')}`);
  await pickBase('base:boucle');
  const fabricRows = await rowsOf('floor');
  assert.equal(uneven(fabricRows).length, 0, `换成圈绒后面板还挂着整体凹凸：${uneven(fabricRows).join('/')}`);
  await pickBase('base:oak');
  assert.equal(uneven(await rowsOf('floor')).length, 3, '换回木之后整体凹凸该回来');
  /* 旋转是勾选项，不是滑杆 */
  const rot = await page.evaluate(() => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '整体凹凸旋转 90°');
    if (!row) return null;
    return {
      checkbox: !!row.querySelector('input[type=checkbox]'),
      range: !!row.querySelector('input[type=range]'),
      checked: row.querySelector('input[type=checkbox]')?.checked ?? null,
    };
  });
  assert.ok(rot, '参数面缺「整体凹凸旋转 90°」');
  assert.equal(rot.checkbox, true, '整体凹凸旋转应该是勾选项');
  assert.equal(rot.range, false, '整体凹凸旋转不该还是拖动条');
  assert.equal(rot.checked, false, '出厂不勾');
  /* 勾上要落到 π/2，取消回 0 */
  const u = () => page.evaluate(() => {
    let mat = null;
    window.__dbg.actors.parent.traverse((o) => { if (!mat && o.isMesh && o.name === 'floor') mat = o.material; });
    return mat.userData.h3d.uniforms.uDetRot.value;
  });
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '整体凹凸旋转 90°');
    const inp = row.querySelector('input[type=checkbox]');
    inp.checked = true;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(500);
  assert.ok(Math.abs(await u() - Math.PI / 2) < 1e-6, '勾上后 uDetRot 不是 π/2');
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '整体凹凸旋转 90°');
    const inp = row.querySelector('input[type=checkbox]');
    inp.checked = false;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(500);
  assert.equal(await u(), 0, '取消后 uDetRot 应回到 0');

  /* ── 2. 实际材质：木 = 拉长；石 = 通用；织物 = 没有 ── */
  const readDetail = () => page.evaluate(() => {
    const scene = window.__dbg.actors.parent;
    let mat = null;
    scene.traverse((o) => { if (!mat && o.isMesh && o.name === 'floor') mat = o.material; });
    const h = mat?.userData?.h3d;
    if (!h) return null;
    const u = h.uniforms;
    return h.detail
      ? {
        scale: u.uDetScale.value,
        amount: u.uDetAmount.value,
        aspect: [u.uDetAspect.value.x, u.uDetAspect.value.y, u.uDetAspect.value.z],
      }
      : null;
  });
  const swap = async (desc) => {
    const warns = await page.evaluate((d) => window.__dbg.renderer.patch([
      { op: 'materials', id: 'floor', slots: [d] },
    ]), desc);
    await sleep(700);
    return warns;
  };

  const sceneFloor = await readDetail();
  assert.ok(sceneFloor, '地板（橡木，JSON 里写了 bump）应该有整体凹凸');
  assert.equal(sceneFloor.scale, 30, `地板凹凸频率 ${sceneFloor.scale}，应为 30`);
  assert.equal(sceneFloor.amount, 0.16, `地板凹凸强度 ${sceneFloor.amount}，应为 0.16`);
  assert.deepEqual(sceneFloor.aspect, [0.2, 1, 1], '木纹必须沿板长拉长（scene 的 WOOD_PATCH）');

  /* 换一个**没写 bump** 的木基底（胡桃）：走库的类别预设，还是拉长那套 */
  await swap({
    base: 'walnut',
    surface: { size: [1.6, 0.4], colors: ['#7c5238', '#4c2e1d', '#2e1b10'], params: [14, 0.9, 0.12, 0.46], seed: 17 },
    pbr: { color: '#ffffff', roughness: 1 },
  });
  const walnut = await readDetail();
  assert.ok(walnut, '没写 bump 的木也应该有整体凹凸（类别预设）');
  assert.equal(walnut.scale, 30, `木的预设频率是 30，实际 ${walnut.scale}`);
  assert.equal(walnut.amount, 0.16, `木的预设强度是 .16，实际 ${walnut.amount}`);
  assert.deepEqual(walnut.aspect, [0.2, 1, 1], '木的预设必须是拉长的');

  /* 石：同一套通用等向砂粒 */
  await swap({
    base: 'marble',
    surface: { size: [1.6, 1.6], colors: ['#e8e4dc', '#b9b4aa', '#7d786f'], params: [12, 0.5, 0.4, 0.4], seed: 9 },
    pbr: { color: '#ffffff', roughness: 1 },
  });
  const marble = await readDetail();
  assert.ok(marble, '石应该有整体凹凸');
  assert.equal(marble.scale, 24, `通用预设频率 24，实际 ${marble.scale}`);
  assert.equal(marble.amount, 0.12, `通用预设强度 .12，实际 ${marble.amount}`);
  assert.deepEqual(marble.aspect, [1, 1, 1], '通用那套是等向的，不该被拉长');

  /* 织物：连 uniform 都不该有这一层的值（不注入片元） */
  const fabricWarns = await swap({
    base: 'boucle',
    surface: { size: [0.2, 0.2], colors: ['#b9ab96', '#93856f'], params: [96, 14, 460, 0.97], seed: 7 },
    pbr: { color: '#ffffff', roughness: 1 },
  });
  assert.equal(await readDetail(), null, '织物不该有整体凹凸');
  assert.ok(fabricWarns.every((w) => w.code !== 'MAT_BUMP_IGNORED'), '没写 bump 的织物不该被告警');
  /* 写了也不生效，但要说一句 */
  const fabricBump = await swap({
    base: 'boucle',
    surface: { size: [0.2, 0.2], colors: ['#b9ab96', '#93856f'], params: [96, 14, 460, 0.97], seed: 7 },
    bump: { scale: 85, amount: 0.12 },
    pbr: { color: '#ffffff', roughness: 1 },
  });
  assert.equal(await readDetail(), null, '织物写了 bump 也不该建这一层');
  assert.ok(fabricBump.some((w) => w.code === 'MAT_BUMP_IGNORED'),
    `织物上的 bump 该给 MAT_BUMP_IGNORED，实际 ${JSON.stringify(fabricBump.map((w) => w.code))}`);

  /* 织物上调「整体凹凸」三根滑杆：一条明确 warning，不是静默 */
  const paramWarns = await page.evaluate(() => window.__dbg.renderer.patch([
    { op: 'materialParams', id: 'floor', slot: 0, params: { unevennessAmount: 2, unevennessScale: 2 } },
  ]));
  assert.equal(paramWarns.length, 1, `织物上写整体凹凸参数该只报一条，实际 ${paramWarns.length}`);
  assert.equal(paramWarns[0].code, 'PATCH_PARAM_UNSUPPORTED');
  assert.match(paramWarns[0].message, /整体凹凸/);

  /* ── 3. 强度是倍率：拖 2× 就是预设 ×2，不是绝对值 ── */
  await swap({
    base: 'oak',
    surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
    pbr: { color: '#ffffff', roughness: 1 },
  });
  await page.evaluate(() => window.__dbg.renderer.patch([
    { op: 'materialParams', id: 'floor', slot: 0, params: { unevennessAmount: 2 } },
  ]));
  await sleep(300);
  const doubled = await readDetail();
  assert.ok(Math.abs(doubled.amount - 0.32) < 1e-6, `强度 2× 应是 .16×2=.32，实际 ${doubled.amount}`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[detail] ok  木 30/.16/拉长 · 石 24/.12/等向 · 织物无此层（写了告警）· 强度是倍率');
} finally {
  await browser.close();
}
