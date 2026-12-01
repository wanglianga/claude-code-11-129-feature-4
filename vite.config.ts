import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    // 部分容器/挂载环境 inotify 不可用，启用轮询保证 HMR 与模块刷新
    watch: { usePolling: true, interval: 300 },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
} as any);
