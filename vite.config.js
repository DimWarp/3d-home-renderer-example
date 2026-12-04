import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { editorFs } from './tools/vite-editor-fs.mjs';

/**
 * 部署到 GitHub Pages 时站点挂在 `<user>.github.io/<repo>/` 子路径下，
 * 资源前缀必须跟着变，否则 JS/CSS/场景一律 404。CI 里用环境变量传进来；
 * 本地 `npm run build` 保持 `/`，出产物直接 `npx serve .cache/dist` 就能看。
 */
const BASE = process.env.SITE_BASE || '/';

/**
 * 把仓库里的 `scenes/` 与 `assets/` 原样搬进产物。
 *
 * 运行时页面是这么找东西的（pages/showroom.js）：
 *   await fetch('../scenes/showroom.json')      → 相对 HTML，向上一级
 *   const ASSET_ROOT = '../assets/'
 * 也就是产物里必须存在与 `pages/` 同级的这两棵树。Vite 只处理 `publicDir`
 * 与 JS 里 import 过的资源，`fetch('...json')` 这种运行时字符串它看不见。
 *
 * 不用 publicDir 是因为 publicDir 会把内容摊到产物根、且**跳过**了
 * 「哪些资产真被场景引用」的判断；这里按引用关系挑，77MB 的 assets
 * 只会搬走场景真用到的那些（部署产物越小，Pages 越快）。
 */
function copyRuntimeAssets() {
  // 用 configResolved 拿真实的 root / outDir，别用 process.cwd()：
  // `vite build` 不带参数时两者相同，但 CI 与 `--config` 场景下未必。
  let rootDir = '.';
  let outDir = '.cache/dist';
  return {
    name: 'copy-runtime-assets',
    apply: 'build',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      const scenesDir = path.join(rootDir, 'scenes');
      const assetsDir = path.join(rootDir, 'assets');
      if (!fs.existsSync(scenesDir)) {
        console.warn('[runtime-assets] 找不到 scenes/，产物将无法加载场景');
        return;
      }
      // 场景 JSON 全量搬：它们就是站点内容本身，一共才 1.4MB
      fs.cpSync(scenesDir, path.join(outDir, 'scenes'), { recursive: true });
      // 资产按引用搬：扫场景里出现的 "*.glb"，只复制命中的
      const refs = new Set();
      for (const f of fs.readdirSync(scenesDir)) {
        if (!f.endsWith('.json')) continue;
        const txt = fs.readFileSync(path.join(scenesDir, f), 'utf8');
        for (const m of txt.matchAll(/"([^"]+\.(?:glb|gltf|bin|ktx2|hdr|exr|png|jpg|webp))"/g)) {
          refs.add(m[1].replace(/^\.?\/?(assets\/)?/, ''));
        }
      }
      let n = 0;
      const missing = [];
      for (const rel of refs) {
        const src = path.join(assetsDir, rel);
        if (!fs.existsSync(src)) { missing.push(rel); continue; }
        const dst = path.join(outDir, 'assets', rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        n++;
      }
      // manifest 与说明页照抄，资产清单页要用
      for (const f of ['manifest.json', 'README.md']) {
        const src = path.join(assetsDir, f);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, 'assets', f));
      }
      // 场景引用了但仓库里没有的（多半是 .gitignore 挡掉的贴图），必须喊出来，
      // 不然线上就是无声的 404
      if (missing.length) {
        console.warn(`[runtime-assets] ${missing.length} 个被引用文件在 assets/ 下不存在：`);
        for (const m of missing) console.warn(`  - ${m}`);
      }
      console.log(`[runtime-assets] scenes 全量 + assets ${n}/${refs.size} 个被引用文件 → ${path.relative(rootDir, outDir) || '.'}`);
    },
  };
}

export default defineConfig({
  root: '.',
  base: BASE,
  // 开发期的"保存到本地"接口：写 scenes/*.json 与 assets/ 下的文件（只在 dev 生效）
  plugins: [editorFs(), copyRuntimeAssets()],
  server: {
    port: 5178,
    strictPort: true,
    // 库以 file: 依赖链接进来，源码在仓库外
    fs: { allow: ['..'] },
  },
  resolve: {
    // 库与示例各自装了 three，必须去重，否则 instanceof 会跨副本失效
    dedupe: ['three'],
  },
  // 库是 file: 链接进来的本地包，**不要**预打包：预打包会把 dist 缓存成
  // node_modules/.vite/deps 里的一份，改了库、重建了 dist，页面还是旧的。
  // 这坑很阴——画面没变化会被误判成"改动无效"。
  optimizeDeps: { exclude: ['3d-home-renderer'] },
  build: {
    outDir: '.cache/dist',
    emptyOutDir: true,
    // 页面里有顶层 `await fetch(...)`（场景 JSON 是启动前必须拿到的），
    // 默认的 es2020 构建目标会直接报 "Top-level await is not available"。
    target: 'esnext',
    // 仓库根目录没有 index.html，`pages/` 也不会被自动当成入口，必须显式列。
    rollupOptions: {
      input: {
        index: 'index.html',
        showroom: 'pages/showroom.html',
        interior: 'pages/interior.html',
      },
    },
  },
});
