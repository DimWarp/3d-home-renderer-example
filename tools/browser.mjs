/* 解析本机可用的 Chromium 内核浏览器。
   不下载 Chromium（太大、太慢），直接用系统里的 Edge / Chrome。
   需要覆盖时设环境变量 BROWSER_PATH。 */
import fs from 'node:fs';

const CANDIDATES = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function resolveBrowser() {
  for (const p of CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  throw new Error(
    '找不到 Chrome / Edge。请安装其一，或设置环境变量 BROWSER_PATH 指向浏览器可执行文件。'
  );
}

const BASE = [
  '--headless=new',
  '--no-sandbox',
  '--hide-scrollbars',
  '--force-color-profile=srgb',
  '--font-render-hinting=none',
];

/* 软件光栅：跨机器、跨次运行逐字节一致。
   只在需要"两张截图必须完全相同"时才用，代价是慢 3~4 倍。 */
const SOFTWARE = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--disable-gpu-vsync',
];

/** 默认真 GPU（快）；software=true 切 SwiftShader（严格可比）。 */
export const argsFor = ({ software = false } = {}) =>
  software ? [...BASE, ...SOFTWARE] : [...BASE];

export const LAUNCH_ARGS = argsFor();
