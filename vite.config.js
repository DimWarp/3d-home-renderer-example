import { defineConfig } from 'vite';
import { editorFs } from './tools/vite-editor-fs.mjs';

export default defineConfig({
  root: '.',
  // 开发期的"保存到本地"接口：写 scenes/*.json 与 assets/ 下的文件（只在 dev 生效）
  plugins: [editorFs()],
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
  build: { outDir: '.cache/dist', emptyOutDir: true },
});
