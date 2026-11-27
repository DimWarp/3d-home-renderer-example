/**
 * MSAA 档位有效性验收（回归）。
 *
 * 历史 bug：topologyKey 漏了 msaa，setPipeline({msaa}) 走进「uniform 即时生效」
 * 分支只改参数对象，composer 主缓冲的 samples 永远是建管线那一刻的值（默认 0）——
 * 调 2/4 完全没效果。
 *
 * 判据（定量，不靠肉眼）：对固定机位 + 选中描边（纯几何高对比边缘）截图，
 * 统计强对比过渡点中「中间灰」像素的数量。硬边没有中间值，AA 会把边缘摊成
 * 1~2 个中间像素 —— msaa=4 的中间像素必须显著多于 msaa=0（≥ 2%）。
 * 注意不能用「单像素毛刺」当指标：毛刺大头来自纹理 minification 走样，
 * MSAA 本来就只管几何边缘，那个指标测不出差异。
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
    d.controls.enableDamping = false;
    d.camera.position.set(-1.0, 1.4, 0.3);
    d.controls.target.set(-3.2, 0.6, -1.5);
    d.controls.update();
    d.setStats({ enabled: false });
    d.select('sofa');          // 蓝色描边 = 纯几何高对比边缘，是 MSAA 的主场
  });
  await new Promise((r) => setTimeout(r, 600));

  const shot = async (msaa) => {
    await page.evaluate((m) => window.__dbg.setPipeline({ msaa: m }), msaa);
    await new Promise((r) => setTimeout(r, 500));   // 管线重建 + 稳定
    const b64 = await page.screenshot({ encoding: 'base64' });
    return PNG.sync.read(Buffer.from(b64, 'base64'));
  };

  /** 强对比过渡点中「两边都沾」的中间像素数（硬边为 0，AA 边 1~2 个） */
  const intermediate = (img) => {
    const { width: W, height: H, data } = img;
    const lum = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let n = 0;
    for (let y = 0; y < H; y++) for (let x = 1; x < W - 1; x++) {
      const i = (y * W + x) * 4;
      const a = lum(i - 4), b = lum(i), c = lum(i + 4);
      if (Math.abs(a - c) > 60 && Math.abs(b - a) > 25 && Math.abs(c - b) > 25) n++;
    }
    return n;
  };

  const img0 = await shot(0);
  const img4 = await shot(4);
  const i0 = intermediate(img0);
  const i4 = intermediate(img4);
  console.log(`[msaa] 中间灰过渡像素  0: ${i0}  4: ${i4}（+${((i4 / i0 - 1) * 100).toFixed(1)}%）`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  assert.ok(i4 > i0 * 1.02, `msaa=4 的中间过渡像素（${i4}）没有多于 msaa=0（${i0}）—— samples 没生效`);

  /* 恢复默认档，顺便确认面板 describe 的 def 跟着走（面板重开时显示当前值） */
  await page.evaluate(() => window.__dbg.setPipeline({ msaa: 0 }));
  const def = await page.evaluate(() => {
    const desc = window.__dbg.describe();
    const p = desc.params.find((x) => x.key === 'pipeline.msaa');
    return p ? p.def : null;
  });
  assert.equal(def, 0, `describe 的 msaa def 应反映当前值，实际 ${def}`);

  console.log('[msaa] ok  msaa 0→4 中间过渡像素显著增加（samples 真的进了主缓冲）');
} finally {
  await browser.close();
}
