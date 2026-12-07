/**
 * MSAA 档位有效性验收（回归）。
 *
 * 历史 bug：topologyKey 漏了 msaa，setRender({msaa}) 走进「uniform 即时生效」
 * 分支只改参数对象，composer 主缓冲的 samples 永远是建管线那一刻的值（默认 0）——
 * 调 2/4 完全没效果。
 *
 * 判据（定量，不靠肉眼）：对固定机位 + 选中描边（纯几何高对比边缘）截图，
 * 统计强对比过渡点里「中间灰」像素的**占比**。硬边没有中间值，AA 会把边缘摊成
 * 1~2 个中间像素 —— msaa=4 的占比必须显著高于 msaa=0。
 *
 * 为什么用占比而不是绝对数：绝对数会被"画面里有多少条硬边"带偏。场景一改灯光
 * （比如把时间拨到正午、墙和沙发的对比变弱），够得上 |Δ|>60 的边就少一批，
 * 绝对数两边一起掉，2% 的门槛时灵时不灵。占比只看"够强的边里有多少被摊开了"，
 * 与画面里有多少边无关。
 *
 * 为什么先隐藏 UI：面板/卡片是 DOM，文字抗锯齿不归 MSAA 管，却会在同一张截图里
 * 贡献几千个"中间灰"像素，把信号稀释掉（实测隐藏前 6808 vs 6836，隐藏后 19 vs 82）。
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import { resolveBrowser, argsFor } from './browser.mjs';

const URL = process.env.SHOWROOM_URL ?? 'http://localhost:5178/pages/showroom.html';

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
  await page.goto(URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await page.evaluate(() => {
    const d = window.__dbg;
    /* 只留画布：UI 的文字边缘会淹没 MSAA 的信号 */
    for (const sel of ['#ui', '#hint', '#hud', '#card', '#panel', '#copyView', '#mood']) {
      for (const el of document.querySelectorAll(sel)) el.style.display = 'none';
    }
    d.controls.enableDamping = false;
    d.camera.position.set(-0.1, 1.4, 0.4);
    d.controls.target.set(-2.3, 0.6, -1.4);
    d.controls.update();
    d.setStats({ enabled: false });
    d.setRender({ dprCap: 1 });   // 钉死像素比：自适应会按负载改分辨率，MSAA 的像素统计就飘了
    d.select('sofa');          // 蓝色描边 = 纯几何高对比边缘，是 MSAA 的主场
  });
  await new Promise((r) => setTimeout(r, 600));

  const shot = async (msaa) => {
    await page.evaluate((m) => window.__dbg.setRender({ msaa: m }), msaa);
    await new Promise((r) => setTimeout(r, 500));   // 管线重建 + 稳定
    const b64 = await page.screenshot({ encoding: 'base64' });
    return PNG.sync.read(Buffer.from(b64, 'base64'));
  };

  /** 够强的横向边缘里，有多少被"摊"出了一个中间像素 */
  const edges = (img) => {
    const { width: W, height: H, data } = img;
    const lum = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let strong = 0, mid = 0;
    for (let y = 0; y < H; y++) for (let x = 1; x < W - 1; x++) {
      const i = (y * W + x) * 4;
      const a = lum(i - 4), b = lum(i), c = lum(i + 4);
      if (Math.abs(a - c) <= 60) continue;
      strong++;
      if (Math.abs(b - a) > 25 && Math.abs(c - b) > 25) mid++;
    }
    return { strong, mid, ratio: mid / Math.max(1, strong) };
  };

  const e0 = edges(await shot(0));
  const e4 = edges(await shot(4));
  console.log(`[msaa] 中间灰占比  0: ${(e0.ratio * 100).toFixed(2)}%（${e0.mid}/${e0.strong}）`
    + `  4: ${(e4.ratio * 100).toFixed(2)}%（${e4.mid}/${e4.strong}）`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  assert.ok(e4.ratio > e0.ratio * 3,
    `msaa=4 的中间灰占比（${(e4.ratio * 100).toFixed(2)}%）没有显著高于 msaa=0（${(e0.ratio * 100).toFixed(2)}%）—— samples 没生效`);
  assert.ok(e4.mid > e0.mid * 2, `msaa=4 的中间像素数（${e4.mid}）应远多于 msaa=0（${e0.mid}）`);

  /* 恢复默认档，顺便确认面板 describe 的 value 跟着走（面板重开时显示当前值）。
     def 是出厂默认、value 才是活值 —— 两者混成一个字段就再也做不了"恢复默认"。 */
  await page.evaluate(() => window.__dbg.setRender({ msaa: 0 }));
  const mm = await page.evaluate(() => {
    const p = window.__dbg.describe().params.find((x) => x.key === 'msaa');
    return p ? { value: p.value, def: p.def } : null;
  });
  assert.equal(mm?.value, 0, `describe 的 msaa value 应反映当前值，实际 ${mm?.value}`);
  assert.notEqual(mm.def, undefined, 'describe 的 def 应是出厂默认值');

  console.log('[msaa] ok  msaa 0→4 中间过渡像素显著增加（samples 真的进了主缓冲）');
} finally {
  await browser.close();
}
