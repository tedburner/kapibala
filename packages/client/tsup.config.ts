import { defineConfig } from 'tsup';

/**
 * 跨端共享客户端运行时：平台中立产物，供桌面渲染层与移动端（Metro/Hermes）共同消费，
 * 严禁依赖 Node 内置模块、Buffer 或 Electron。
 */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  platform: 'neutral',
  target: 'es2022',
  dts: true,
  clean: true,
  splitting: false,
  sourcemap: true,
});
