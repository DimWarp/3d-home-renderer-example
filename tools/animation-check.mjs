/**
 * 验收：B 方案动画（保留 GLB 节点树，动画件退出实例组）。
 *
 * 断言：
 *   · GLB 的 animations[] 解析成信息卡里的「动画片段」列表（稳定 key + 显示名）
 *   · 默认不播放，节点矩阵静止；勾选后节点矩阵变化，循环开关写回运行时状态
 *   · 动画状态落进 spec.items[].animation；复制件保留，删除件连 actor 一起消失
 *   · 静态 IR 条目 visible:false（只做拾取代理，不重复画一份）
 *
 * 只在页面内存里改 spec，不写仓库文件。用法：node tools/animation-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const ID = 'fan-test-item';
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

  /* headless 静置时 rAF 不推进，连续截图强制出帧 */
  const pump = async (n = 8) => {
    for (let i = 0; i < n; i++) {
      await page.screenshot({ path: '.cache/animation-frame.png' });
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  /* 在内存里往场景加一件带动画的 GLB（不落盘） */
  await page.evaluate((id) => {
    const d = window.__dbg;
    d.spec.glb['fan-test'] = {
      file: 'lighting/ceiling_fan_free.glb', up: 'y', uvMeters: [1, 1], center: 'xz-floor-y',
    };
    d.spec.items.push({
      id, asset: 'fan-test', pos: [0, -1.5, 2.1], materials: ['file'], label: '测试风扇',
    });
    return d.reload();
  }, ID);
  await page.waitForFunction((id) => window.__dbg.animationMeta(id).length > 0,
    { timeout: 90000 }, ID);
  await pump(3);

  const meta = await page.evaluate((id) => window.__dbg.animationMeta(id), ID);
  assert.ok(meta.length >= 1, 'GLB 里的动画片段没有被解析出来');
  assert.ok(meta.every((c) => c.key === String(Number(c.key)) && c.duration > 0 && c.tracks > 0),
    `片段元数据不完整：${JSON.stringify(meta)}`);

  const wired = await page.evaluate((id) => ({
    actor: window.__dbg.actors.children.some((c) => c.name === `actor:${id}`),
    visible: window.__dbg.ir.items.find((i) => i.id === id)?.renderState?.visible,
    rawVisible: window.__dbg.spec.items.find((i) => i.id === id)?.renderState?.visible,
  }), ID);
  assert.equal(wired.actor, true, '带动画的物件没有挂到 actors');
  assert.equal(wired.visible, false, '静态 IR 条目应隐藏，避免和层级重复画一份');
  assert.equal(wired.rawVisible, undefined, '不该把运行时的 visible:false 写进场景文件');

  /* 选中后看列表；默认全关 */
  await page.evaluate((id) => window.__dbg.select(id), ID);
  const rows = await page.evaluate(() => document.querySelectorAll('#animList .animrow').length);
  assert.equal(rows, meta.length, `信息卡片段数不对：${rows} vs ${meta.length}`);
  const names = await page.evaluate(() => [...document.querySelectorAll('#animList .anm')]
    .map((s) => s.textContent));
  assert.deepEqual(names, meta.map((c) => c.name), '片段显示名应与 GLB 一致');
  const initial = await page.evaluate((id) => window.__dbg.animState(id), ID);
  assert.ok(initial && Object.values(initial.clips).every((c) => !c.on),
    '不该默认播放任何片段');

  await pump();
  const still = await page.evaluate((id) => window.__dbg.actorMatrices(id), ID);
  await pump();
  const still2 = await page.evaluate((id) => window.__dbg.actorMatrices(id), ID);
  assert.deepEqual(still2, still, '没有播放时节点不该动');

  /* 勾选第一段 → mixer 真正推进节点 */
  await page.click('#animList .animrow button[data-play]');
  await pump();
  const played = await page.evaluate((id) => ({
    state: window.__dbg.animState(id),
    matrices: window.__dbg.actorMatrices(id),
  }), ID);
  assert.equal(played.state.clips[meta[0].key]?.on, true, '勾选后运行时状态没打开');
  assert.notDeepEqual(played.matrices, still, '播放后节点矩阵没有变化（动画没真的动）');

  /* 循环开关（家装场景不暴露权重，只留播放与循环） */
  await page.click('#animList .animrow button[data-loop]');
  assert.equal(await page.evaluate(([id, key]) => window.__dbg.animState(id).clips[key].loop,
    [ID, meta[0].key]), false, '循环开关没有写进运行时状态');
  const stateAfterToggle = await page.evaluate((id) => window.__dbg.animState(id), ID);

  /* 一次性片段（loop 已关）：推到末尾停在末帧，再「取消勾选 → 勾选」必须能重播。
     这是用户报过的坑：LoopOnce 播完后 three 会把 action 停用，老实现只 play() 而不 reset，
     结果再勾也推不动，只能刷新页面。 */
  await page.evaluate(([id, key, dur]) => {
    window.__dbg.renderer.setAnimations([{ id, clip: key, time: dur + 0.05 }]);
  }, [ID, meta[0].key, meta[0].duration]);
  const endPose = await page.evaluate((id) => window.__dbg.actorMatrices(id), ID);

  await page.click('#animList .animrow button[data-stop]');   // 停止
  await page.click('#animList .animrow button[data-play]');   // 再播 = 从头
  await pump(4);
  const replay1 = await page.evaluate((id) => window.__dbg.actorMatrices(id), ID);
  await pump(4);
  const replay2 = await page.evaluate((id) => window.__dbg.actorMatrices(id), ID);
  assert.notDeepEqual(replay1, endPose, '取消勾选再勾选后仍停在末帧，没有从头重播');
  assert.notDeepEqual(replay2, replay1, '重播后节点矩阵不再变化（时间轴没推进）');
  assert.equal(await page.evaluate(([id, key]) => window.__dbg.animState(id).clips[key].on,
    [ID, meta[0].key]), true, '重播后状态应仍是开启');

  /* 落盘状态：只存引用，不存采样矩阵 */
  const saved = await page.evaluate((id) => {
    window.__dbg.syncSpec();
    const p = window.__dbg.spec.items.find((i) => i.id === id);
    return JSON.parse(JSON.stringify(p.animation));
  }, ID);
  assert.deepEqual(saved.clips[0], { clip: meta[0].key, on: true, loop: false },
    `动画状态没落进 spec：${JSON.stringify(saved)}`);

  /* 复制：片段元数据与播放状态都跟过去，且新 actor 独立 */
  await page.click('#objCopy');
  await page.waitForFunction((id) => window.__dbg.spec.items.some((i) => i.id === `${id}-copy`)
    && window.__dbg.actorMatrices(`${id}-copy`) !== null, { timeout: 90000 }, ID);
  const cloned = await page.evaluate((key) => ({
    meta: window.__dbg.animationMeta(key),
    state: window.__dbg.animState(key),
    spec: window.__dbg.spec.items.find((i) => i.id === key).animation,
    actor: window.__dbg.actors.children.some((c) => c.name === `actor:${key}`),
  }), `${ID}-copy`);
  assert.deepEqual(cloned.meta, meta, '复制件的片段列表不一致');
  /* 只比"意图"（on/loop）：playing 是这一帧有没有在推进，刚建好的 actor 还没跑过帧，
     拿它比会把"刚播完停在末帧"误判成不一致 */
  const intent = (clips) => Object.fromEntries(
    Object.entries(clips).map(([k, v]) => [k, { on: v.on, loop: v.loop }]),
  );
  assert.deepEqual(intent(cloned.state.clips), intent(stateAfterToggle.clips), '复制件的片段开关/循环不一致');
  assert.equal(cloned.state.speed, stateAfterToggle.speed, '复制件的速度不一致');
  assert.deepEqual(cloned.spec.clips, saved.clips, '复制件的 spec.animation 不一致');
  assert.equal(cloned.actor, true, '复制件没有自己的 actor');

  /* 删除：spec 与 actors 一起清掉 */
  await page.evaluate((id) => window.__dbg.select(`${id}-copy`), ID);
  await page.evaluate(() => document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
  await page.waitForFunction((key) => !window.__dbg.spec.items.some((i) => i.id === key)
    && !window.__dbg.actors.children.some((c) => c.name === `actor:${key}`),
  { timeout: 90000 }, `${ID}-copy`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log(`[animation] ok  ${meta.length} 段片段 · 默认静止 · 播放驱动节点 · 状态落 spec · 复制/删除同步`);
} finally {
  await browser.close();
}
