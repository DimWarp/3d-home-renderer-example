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
  build: { outDir: '.cache/dist', emptyOutDir: true },
});
