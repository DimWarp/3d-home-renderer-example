import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { editorFs } from './tools/vite-editor-fs.mjs';

/**
 * 资源前缀。默认 **相对路径** `./`，不是 `/`。
 *
 * 这个站可能落在三种位置，而 `./` 在三种下都正确：
 *   · 自定义域名根路径        https://3dhome.dimwarp.com/
 *   · GitHub 项目页子路径     https://<user>.github.io/<repo>/
 *   · 本地 `npx serve` 根路径
 * 绝对前缀（`/` 或 `/<repo>/`）只能命中其中一种 —— 之前用仓库名推 `/<repo>/`，
 * 站点换到自定义域名后 JS 全 404，页面白屏，就是栽在这。
 *
 * 相对路径对 `pages/xxx.html` 生成 `../assets/…`，向上正确；根上的 index.html
 * 生成 `./assets/…`，也正确。唯一代价是 SPA 深层路由不能用（本工程没有）。
 * 需要显式指定时仍可用 `SITE_BASE` 覆盖。
 */
const BASE = process.env.SITE_BASE || './';

/**
 * 对照页 `pages/interior.html` **不进部署产物**。
 *
 * 它照 `describe()` 全量铺参数、并与 legacy 做像素对比，是开发期的验收页；
 * 线上放着只会让人多点进一个"看起来很乱"的页面。而且它锁着
 * `scenes/room.json`（1.28 MB，几何全内联、不引用任何 GLB）——
 * 入口不打包，这份 JSON 也就不会进产物。
 *
 * 注意这是**构建期**开关，不影响 `npm run dev`：本地两个页面都还在，
 * `interior:check` / `verify:vs-legacy` / `capture --url pages/interior.html`
 * 全部照常。要临时出全量包用 `WITH_INTERIOR=1 npm run build`。
 */
const WITH_INTERIOR = process.env.WITH_INTERIOR === '1';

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
      /* 场景 JSON：只搬**有页面在用**的。
         showroom.js fetch 的是 scenes/showroom.json；room.json 只属于对照页，
         对照页不进产物时它也不该进（1.28 MB，几何全内联）。
         视角是与场景并列的另一份（showroom.view.json）：机位 / 渲染参数 / 时刻，
         页面启动时 fetch 它，所以也必须进产物。
         scenes 里其余文件（如 showroom-views.json）是截图工具的机位表，
         没有页面 fetch 它，纯属死重量。 */
      const scenesForPage = ['showroom.json', 'showroom.view.json']
        .concat(WITH_INTERIOR ? ['room.json'] : []);
      const noScenes = [];
      for (const f of scenesForPage) {
        const src = path.join(scenesDir, f);
        if (!fs.existsSync(src)) { noScenes.push(f); continue; }
        // emptyOutDir 清过产物，scenes/ 目录本身不在了，得先建
        fs.mkdirSync(path.join(outDir, 'scenes'), { recursive: true });
        fs.copyFileSync(src, path.join(outDir, 'scenes', f));
      }
      if (noScenes.length) {
        console.warn(`[runtime-assets] 产物需要的场景文件不存在：${noScenes.join(', ')}`);
      }
      // 资产按引用搬：扫**会被部署的**场景里出现的 "*.glb" 等，只复制命中的。
      // 只扫 showroom.json —— 不部署的页面的引用不该把文件拖进产物。
      const refs = new Set();
      for (const f of scenesForPage) {
        const p = path.join(scenesDir, f);
        if (!fs.existsSync(p)) continue;
        const txt = fs.readFileSync(p, 'utf8');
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
      /* 这里原先还照抄 assets/manifest.json 与 assets/README.md，
         但产物里没有任何页面引用它们 —— 是写代码时顺手带的，不是需要。 */
      // 场景引用了但仓库里没有的（多半是 .gitignore 挡掉的贴图），必须喊出来，
      // 不然线上就是无声的 404
      if (missing.length) {
        console.warn(`[runtime-assets] ${missing.length} 个被引用文件在 assets/ 下不存在：`);
        for (const m of missing) console.warn(`  - ${m}`);
      }
      /* 参考场景 `legacy/scene.html` 是**自包含**的一页（three 走 importmap 的 CDN，
         没有本地资源），所以原样搬，不交给 rollup：它里面的裸模块名 `three`
         是给浏览器的 importmap 用的，rollup 会当成依赖去解析然后报错。 */
      const legacyPage = path.join(rootDir, 'legacy', 'scene.html');
      if (fs.existsSync(legacyPage)) {
        fs.mkdirSync(path.join(outDir, 'legacy'), { recursive: true });
        fs.copyFileSync(legacyPage, path.join(outDir, 'legacy', 'scene.html'));
      } else {
        console.warn('[runtime-assets] 找不到 legacy/scene.html，首页的「参考场景」卡片会 404');
      }
      const mode = WITH_INTERIOR ? '含对照页' : '不含对照页';
      console.log(`[runtime-assets] ${mode} · scenes ${scenesForPage.length - noScenes.length} 个 + assets ${n}/${refs.size} 个被引用文件 → ${path.relative(rootDir, outDir) || '.'}`);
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
        // 对照页默认不进部署产物（见文件头的 WITH_INTERIOR）
        ...(WITH_INTERIOR ? { interior: 'pages/interior.html' } : {}),
      },
    },
  },
});
