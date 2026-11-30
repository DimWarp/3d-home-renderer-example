#!/usr/bin/env node
/* 截图工具：把页面在「完全固定的条件」下截成 PNG。支持单张与多机位。

   固定的东西（少一条，基线就不可比）：
     1. 视口尺寸与 DPR          --w / --h，DPR 固定 1
     2. 内部时间                冻结 performance.now / Date.now（否则浮尘与体积雾会漂）
     3. 相机                    每个 view 的 position/target/fov，并关掉控制器惯性
     4. 覆盖层                  隐藏 #ui 与 #hint（UI 不属于画面）
     5. 帧数                    等 N 帧再截（不是等毫秒，避免动画中途）
     6. WebGL 后端              默认真 GPU；--swiftshader 切软件光栅（逐字节可复现，慢 3~4 倍）

   用法（多机位，出基线）：
     node tools/capture.mjs --url legacy/scene.html --views baseline/views.json --outdir baseline/legacy

   用法（单张，临时看效果 / 记录机位）：
     node tools/capture.mjs --url legacy/scene.html --cam .cache/pick.json --out .cache/x.png
     node tools/capture.mjs --url legacy/scene.html --cam .cache/pick.json --out .cache/x.png --record-cam
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
/* 截图只留渲染结果：HUD 里是统计数字，统计一变基线就假性失败 */
const HIDE = ['#ui', '#hint', '#hud', '#card', '#panel', '#mood', '#copyView'];

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const W = Number(args.w ?? 1280);
const H = Number(args.h ?? 720);
const FRAMES = Number(args.frames ?? 12);
const SETTLE = Number(args.settle ?? 300);
const hideUi = args['hide-ui'] !== 'false';
const freeze = args.freeze !== 'false';
const readyExpr = String(args.ready ?? 'window.__dbg && window.__dbg.objects && window.__dbg.objects.length > 0');

const toUrl = u => (/^(https?|file):/.test(u) ? u : pathToFileURL(path.resolve(ROOT, u)).href);
const url = toUrl(String(args.url ?? 'legacy/scene.html'));

let jobs = [];
if (args.views) {
  const spec = JSON.parse(await fs.readFile(path.resolve(ROOT, String(args.views)), 'utf8'));
  const outdir = path.resolve(ROOT, String(args.outdir ?? 'baseline/legacy'));
  jobs = spec.views.map(v => ({ ...v, out: path.join(outdir, `${v.name}.png`) }));
} else {
  const cam = args.cam
    ? JSON.parse(await fs.readFile(path.resolve(ROOT, String(args.cam)), 'utf8').catch(() => 'null'))
    : null;
  jobs = [{ name: 'single', ...(cam ?? {}), out: path.resolve(ROOT, String(args.out ?? 'baseline/shot.png')) }];
}

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: Boolean(args.swiftshader) }),
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});

const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

if (freeze) {
  await page.evaluateOnNewDocument(() => {
    const T = 0;
    performance.now = () => T;
    Date.now = () => 1600000000000;
  });
}

const t0 = Date.now();
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
try {
  await page.waitForFunction(readyExpr, { timeout: 90000, polling: 250 });
} catch (e) {
  errors.push(`ready-timeout: ${e.message}`);
}

/* 钉死像素比：页面自己的自适应（quality.dprCap）会在连续截图时降档，
   截出来的基线就不是"全分辨率"了。legacy 页面没有这个接口，跳过。 */
await page.evaluate(() => { window.__dbg?.setQuality?.({ dprCap: 1 }); });

if (args['record-cam']) {
  const dest = path.resolve(ROOT, String(args.cam ?? '.cache/picked-camera.json'));
  const recorded = await page.evaluate(() => ({
    position: window.__dbg.camera.position.toArray(),
    target: window.__dbg.controls ? window.__dbg.controls.target.toArray() : [0, 0, 0],
    fov: window.__dbg.camera.isPerspectiveCamera ? window.__dbg.camera.fov : null,
  }));
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, JSON.stringify(recorded, null, 2) + '\n');
  console.log(`[cam] 已记录 -> ${path.relative(ROOT, dest)}`);
}

const box = await page.evaluate(selectors => {
  if (selectors) {
    // 只隐藏画面之外的覆盖层；不漏 canvas
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) el.style.display = 'none';
    }
  }
  const c = document.querySelector('canvas');
  if (!c) return null;
  const r = c.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}, hideUi ? HIDE : null);

for (const job of jobs) {
  await page.evaluate((v, cam) => {
    const d = window.__dbg;
    if (!d) return 'no __dbg';
    if (d.controls) { d.controls.enableDamping = false; d.controls.enabled = false; }
    if (cam) {
      d.camera.position.fromArray(cam.position);
      if (d.camera.isPerspectiveCamera && cam.fov) { d.camera.fov = cam.fov; d.camera.updateProjectionMatrix(); }
      if (d.controls && cam.target) { d.controls.target.fromArray(cam.target); d.controls.update(); }
    }
    // 每个机位先复位到"全开"，再按 off 列表关掉；否则上一个机位的开关会漏到下一个
    const ALL = ['ao', 'bloom', 'grade', 'dof', 'fog', 'dust', 'detail', 'env'];
    const set = (id, on) => {
      /* 新页面用 __dbg.setToggle（库的 setPipeline），legacy 用 DOM 按钮。
         两条路必须等价：基线里 `off` 写了什么，画面就得真的关掉什么。 */
      if (d.setToggle && d.setToggle(id, on)) return;
      const b = document.getElementById(id);
      if (b && b.classList.contains('on') !== on) b.click();
    };
    for (const id of ALL) set(id, true);
    for (const id of (v.off || [])) set(id, false);
    return 'ok';
  }, job, job.position ? job : null);

  await page.evaluate(n => new Promise(res => {
    let i = 0;
    const step = () => (++i >= n ? res() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  }), FRAMES);
  await new Promise(r => setTimeout(r, SETTLE));

  await fs.mkdir(path.dirname(job.out), { recursive: true });
  const buf = await page.screenshot({ clip: box ?? { x: 0, y: 0, width: W, height: H } });
  await fs.writeFile(job.out, buf);
  console.log(`[shot] ${path.relative(ROOT, job.out).padEnd(34)} ${(buf.length / 1024).toFixed(0)}KB  ${job.name}`);
}

await browser.close();

console.log(`[shot] ${W}x${H}  frames=${FRAMES}  freeze=${freeze}  hideUi=${hideUi}  ${args.swiftshader ? 'SwiftShader' : 'GPU'}  用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (errors.length) {
  console.log(`[shot] 页面错误 ${errors.length} 条：`);
  for (const e of errors.slice(0, 6)) console.log('   - ' + e);
  process.exitCode = 1;
}
