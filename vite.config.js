import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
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
