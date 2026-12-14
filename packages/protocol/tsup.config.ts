import { defineConfig } from 'tsup';

/**
 * 远程契约是平台中立子路径：同一份产物在 Node、Electron、Workers 与 Hermes 里运行，
 * 所以不绑定 Node 内置模块、不打包依赖，目标固定 es2022。
 */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'noise/index': 'src/noise/index.ts',
    'remote/index': 'src/remote/index.ts',
    'relay/index': 'src/relay/index.ts',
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
