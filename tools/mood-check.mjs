/**
 * 验收：环境时间滑轨（set the mood）。
 *
 * 断言分三层，缺一层就只是"数字对了画面没变"：
 *   1. 曲线：24 小时扫一遍，白天/黑夜的强度与环境单调、相邻时刻不跳变
 *   2. 通道：拖滑轨真的把 setLights / setRender 落下去了（读回 renderer.imaging、零告警、
 *      rebuilds 不涨 —— 证明没重建场景）
 *   3. 画面：白天与深夜的像素真的不一样（地板亮度、窗光色温、整图差异）
 *
 * 用法：node tools/mood-check.mjs [url]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const OUT = '.cache/mood';
await fs.mkdir(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});

/** 区域平均色（0~1）。截图与画布同尺寸，直接按像素坐标取 */
const avg = (png, x0, y0, x1, y1) => {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * png.width + x) * 4;
      r += png.data[i]; g += png.data[i + 1]; b += png.data[i + 2];
      n++;
    }
  }
  return { r: r / n / 255, g: g / n / 255, b: b / n / 255 };
};
const luma = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.mood?.hour() != null, { timeout: 90000 });

  /** 定死机位：像素断言必须同一构图 */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.camera.position.set(5.4, -9.6, 5);
    d.controls.target.set(-1, -0.3, 0.85);
    d.controls.update();
    d.setRender({ dofOn: false });
    /* 钉死像素比：自适应会在截图密集时降档，像素断言就不能比了 */
    d.setRender({ dprCap: 1 });
  });

  const shot = async (name) => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    /* 新版 puppeteer 返回 Uint8Array，pngjs 只认 Buffer */
    const buf = await page.screenshot({ path: `${OUT}/${name}.png` });
    return PNG.sync.read(Buffer.from(buf));
  };
  const setHour = (h) => page.evaluate((h) => window.__dbg.mood.set(h), h);
  const snap = () => page.evaluate(() => {
    const s = window.__dbg.mood.snapshot();
    return {
      hour: s.hour, phase: s.phase, key: s.key, dir: s.dir, intensity: s.intensity,
      color: `#${s.color.getHexString()}`, env: s.env, exposure: s.exposure,
      sunAlt: s.sunAlt, envLive: window.__dbg.renderer.imaging,
      /* 灯不归 mood 了：每盏灯自己一条时刻曲线（见 tools/lamp-check.mjs）。
         这里只留"天光那一路"的快照，画面亮度差异仍由下面的像素断言兜底。 */
    };
  });

  /* ── 1. UI 摆位：在顶部中央，不压两侧面板 ── */
  /* 先选中一件，让右侧物件卡真的显示出来 —— 隐藏的卡片 rect 是 0，测不出重叠 */
  await page.evaluate(() => window.__dbg.select('sofa'));
  const box = await page.evaluate(() => {
    const r = (id) => {
      const el = typeof id === 'string' ? document.querySelector(id) : id;
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom };
    };
    const range = r('#mood input');
    const knob = r('#mood .mknob');
    const head = document.querySelector('#moodHead') ?? document.querySelector('#mood');
    /* 拖动中的光标不能带 transition：每个 input 事件都会重启过渡，圆点会永远
       落后指针（看起来发涩/发飘）。这里量两件事：计算样式里没有过渡、且拖到最右
       时光标中心立刻就是轨道右端（有过渡的话此刻还停在半路）。 */
    const knobEl = document.querySelector('#mood .mknob');
    const cs = getComputedStyle(knobEl);
    const rangeEl = document.querySelector('#mood input');
    const keep = rangeEl.value;
    rangeEl.value = '1440';
    rangeEl.dispatchEvent(new Event('input', { bubbles: true }));
    const kNow = knobEl.getBoundingClientRect(), rNow = rangeEl.getBoundingClientRect();
    const trackGap = (kNow.left + kNow.width / 2) - rNow.right;
    rangeEl.value = keep;
    rangeEl.dispatchEvent(new Event('input', { bubbles: true }));
    return { mood: r('#mood'), panel: r('#panel'), card: r('#card'), range, knob,
      knobTransition: `${cs.transitionProperty} ${cs.transitionDuration}`,
      knobTrackGap: +trackGap.toFixed(1),
      onTop: document.elementFromPoint(head.getBoundingClientRect().x + 40, head.getBoundingClientRect().y + 14)
        ?.closest('#mood') != null };
  });
  assert.ok(box.mood, '找不到 #mood 环境时间控件');
  assert.ok(box.card && box.card.w > 100, '右侧物件卡没显示，无法判断是否重叠');
  assert.ok(box.mood.y < 40, `应该贴在顶部，实际 y=${box.mood.y}`);
  assert.ok(Math.abs((box.mood.x + box.mood.w / 2) - 640) < 6, '应该水平居中');
  assert.ok(box.mood.right <= box.card.x - 8, '不能压住右侧物件卡');
  assert.ok(box.mood.x >= box.panel.right + 8, '不能压住左侧渲染参数面板');
  assert.ok(box.range.w > 200 && box.range.h >= 18, `滑轨尺寸异常 ${box.range.w}×${box.range.h}`);
  assert.ok(box.knob.x >= box.mood.x - 0.5 && box.knob.right <= box.mood.right + 0.5, '光标跑到控件外面了');
  assert.ok(box.knobTransition.endsWith('0s'),
    `环境时间光标带过渡（${box.knobTransition}）：拖动时它会一直落后指针，看起来发涩`);
  assert.ok(Math.abs(box.knobTrackGap) <= 1.5,
    `拖到最右时光标中心离轨道右端还差 ${box.knobTrackGap}px（有过渡/定位没跟上）`);

  /* ── 2. 曲线：24 小时扫一遍 ── */
  const curve = await page.evaluate(() => {
    const out = [];
    for (let m = 0; m <= 24 * 60; m += 10) {
      const h = m / 60;
      /* moodAt 不是全局变量：从已经应用过的 snapshot 拿不到历史，所以用滑轨采一遍 */
      window.__dbg.mood.set(h);
      const s = window.__dbg.mood.snapshot();
      out.push({ h, key: s.key, I: s.intensity, env: s.env,
        dir: s.dir, color: s.color.getHex() });
    }
    return out;
  });
  const at = (h) => curve.find((s) => Math.abs(s.h - h) < 0.09);
  assert.equal(at(12).key, 'sun', '正午应该是太阳');
  assert.equal(at(23).key, 'moon', '深夜应该是月亮');
  assert.ok(at(12).I > at(7).I && at(7).I > 0, '太阳强度应随高度角升高（7 点 < 12 点）');
  assert.ok(at(12).env > 0.9, `白天环境强度应接近 1，实际 ${at(12).env}`);
  assert.ok(at(23).env < 0.2, `夜里环境强度应压下去，实际 ${at(23).env}`);
  assert.ok(at(23).I < at(12).I * 0.5, '月光应该比日光暗得多');

  /* 相邻 10 分钟的跳变：位置连续（方位角会推进，但不该跳 180°），强度不跳变 */
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    /* 日出的照度本来就爬得快（10 分钟能从"刚露头"到"半亮"），所以看的是
       "没有断崖"而不是"变化很小"；真正的断崖由下面的换人断言兜底 */
    assert.ok(Math.abs(b.I - a.I) < 0.7,
      `${a.h}→${b.h} 点主光强度跳变 ${a.I}→${b.I}`);
    if (a.key === b.key) {
      const d = Math.abs(((b.dir[0] - a.dir[0] + 540) % 360) - 180);
      assert.ok(d < 6, `${a.h}→${b.h} 点方位角跳变 ${a.dir[0]}→${b.dir[0]}`);
    }
  }
  /* 主光换人（日↔月）只发生在强度接近 0 的时候，画面上看不出来 */
  for (let i = 1; i < curve.length; i++) {
    if (curve[i].key === curve[i - 1].key) continue;
    const I = Math.max(curve[i].I, curve[i - 1].I);
    assert.ok(I < 0.35, `${curve[i].h} 点主光从 ${curve[i - 1].key} 换成 ${curve[i].key} 时强度还有 ${I}`);
  }

  /* ── 3. 通道：拖滑轨 → 灯/环境真的变了，且没有重建 ── */
  const before = await page.evaluate(() => window.__dbg.stats().rebuilds);
  await page.evaluate(() => {
    const i = document.querySelector('#mood input');
    i.value = String(Math.round(20.5 * 60));
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const night = await snap();
  assert.equal(night.hour, 20.5, '滑轨输入没有落到 hour 上');
  assert.equal(await page.evaluate(() => window.__dbg.stats().rebuilds), before,
    '拖时间不应该重建场景');
  assert.ok(Math.abs(night.envLive.environmentIntensity - night.env) < 1e-6,
    `setRender 的环境强度没落地：state=${night.env} 库=${night.envLive.environmentIntensity}`);
  assert.ok(Math.abs(night.envLive.exposure - night.exposure) < 1e-6, '曝光没落地');

  /* ── 3.5 阴影不脱落：拖过滑轨（placeSun 重摆太阳）后，灯必须还在
     阴影相机的视锥内。placeSun 曾按固定距离 60 重摆，把灯甩到 far 之外，
     表现是"画面正常、灯亮着、就是没有影子"。 ── */
  await page.evaluate(() => {
    const i = document.querySelector('#mood input');
    i.value = String(Math.round(8 * 60));
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const shadowOk = await page.evaluate(() => {
    const sun = window.__dbg.renderer.lightsDebug.find((l) => l.type === 'sun');
    /* 视锥口径拿不到（shadow.camera 是库私有），用"灯到 shadowFocus 的距离
       没被 placeSun 改变"兜底：距离不变 = 没有跑出 fitShadowToScene 配好的 far。 */
    const dist = Math.hypot(
      sun.position[0] - 0, sun.position[1] - 0.5, sun.position[2] - 0.9);
    return { dist, cast: sun.castShadow, on: sun.intensity > 0 };
  });
  assert.ok(shadowOk.cast && shadowOk.on, '白天太阳必须开着投影');
  assert.ok(shadowOk.dist < 40,
    `太阳被重摆到了 ${shadowOk.dist.toFixed(1)}（fitShadowToScene 后应在 ~13 附近）—— 影子会整体消失`);

  await page.evaluate(() => {
    const i = document.querySelector('#mood input');
    i.value = String(12 * 60);
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const day = await snap();
  assert.equal(day.key, 'sun');
  assert.ok(day.envLive.environmentIntensity > 0.9, '白天的环境强度应该回到 1 附近');

  /* 灯槽告警：字段写错（比如给 sun 发 pos）会在这里冒出来 */
  const warns = await page.evaluate(() => ({
    mood: window.__dbg.mood.warnings(),
    render: window.__dbg.warnings,
  }));
  assert.deepEqual(warns.mood, [], `时间曲线产生了告警：${JSON.stringify(warns.mood)}`);
  assert.deepEqual(warns.render, [], `库产生了告警：${JSON.stringify(warns.render)}`);

  /* ── 4. 预设按钮 ── */
  await page.click('#mood .mbtns button[data-h="22"]');
  const presets = await page.evaluate(() => ({
    hour: window.__dbg.mood.hour(),
    time: document.querySelector('#mood .mtime').textContent,
    phase: document.querySelector('#mood .mname').textContent,
    on: [...document.querySelectorAll('#mood .mbtns button.on')].map((b) => b.textContent),
    glyph: document.querySelector('#mood .mknob i').textContent,
  }));
  assert.equal(presets.hour, 22);
  assert.equal(presets.time, '22:00');
  assert.equal(presets.phase, '深夜');
  assert.deepEqual(presets.on, ['深夜'], '预设按钮的高亮没跟上');
  assert.equal(presets.glyph, '☾', '夜里光标应该是月亮');
  await page.click('#mood .mbtns button[data-h="12"]');
  assert.equal(await page.evaluate(() => document.querySelector('#mood .mknob i').textContent), '☀');

  /* ── 5. 画面：白天 / 黄昏 / 深夜三张，亮度与色温都要有差别 ── */
  await setHour(12);
  const dayPng = await shot('noon');
  await setHour(17.6);
  const duskPng = await shot('dusk');
  await setHour(22.5);
  const nightPng = await shot('night');

  const FLOOR = [560, 360, 700, 420];
  const WIN = [500, 140, 620, 205];
  /* 房间没有天花板：抬头就是天。窗变成真洞之后，"现在几点"最直接的信号在这里 ——
     白天是一片亮蓝，深夜是近黑。以前这个信号来自那块发光窗板，板没了就该改看天。 */
  const SKY = [300, 20, 900, 80];
  const daySky = luma(avg(dayPng, ...SKY));
  const nightSky = luma(avg(nightPng, ...SKY));
  assert.ok(daySky > nightSky + 0.10,
    `白天与深夜的天空亮度差太小：day=${daySky.toFixed(3)} night=${nightSky.toFixed(3)}`);

  /* 地板：白天仍然更亮。差得比"发光窗板"时代小 —— 窗外不再是一块被调亮的自发光板，
     而深夜的室内灯本来就照着地板（这正是真实的样子）。 */
  const dayFloor = luma(avg(dayPng, ...FLOOR));
  const nightFloor = luma(avg(nightPng, ...FLOOR));
  assert.ok(dayFloor > nightFloor + 0.09,
    `白天与深夜的地板亮度差太小：day=${dayFloor.toFixed(3)} night=${nightFloor.toFixed(3)}`);

  /* 窗光色温：黄昏偏暖（R−B 大），正午偏冷 */
  const dayWin = avg(dayPng, ...WIN);
  const duskWin = avg(duskPng, ...WIN);
  const warmth = (c) => c.r - c.b;
  assert.ok(warmth(duskWin) > warmth(dayWin) + 0.08,
    `黄昏的窗光应该更暖：dusk R−B=${warmth(duskWin).toFixed(3)} day=${warmth(dayWin).toFixed(3)}`);

  /* 整图差异：三张两两都得不一样（防止"数字变了画面没变"） */
  const diff = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      s += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1])
        + Math.abs(a.data[i + 2] - b.data[i + 2]);
    }
    return s / (a.data.length / 4) / 3 / 255;
  };
  assert.ok(diff(dayPng, nightPng) > 0.06, `白天与深夜的画面差太小：${diff(dayPng, nightPng).toFixed(3)}`);
  assert.ok(diff(dayPng, duskPng) > 0.02, `正午与黄昏的画面差太小：${diff(dayPng, duskPng).toFixed(3)}`);

  /* ── 6. 复制相机视角带上时刻，能原样摆回去 ── */
  await setHour(9.5);
  const v = await page.evaluate(() => window.__dbg.view());
  assert.ok(v.mood && Math.abs(v.mood.hour - 9.5) < 1e-3, `view() 里没有时刻：${JSON.stringify(v.mood)}`);
  await setHour(21);
  await page.evaluate((v) => window.__dbg.setView(v), v);
  const back = await page.evaluate(() => window.__dbg.mood.hour());
  assert.ok(Math.abs(back - 9.5) < 1e-3, `setView 没把时刻摆回去：${back}`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[mood] ok  曲线连续 · 滑轨/预设/按钮 · setLights+setRender 落地且不重建 · 三时段像素可分 · 视角往返');
} finally {
  await browser.close();
}
