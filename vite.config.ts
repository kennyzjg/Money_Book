import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tsconfigPaths from 'vite-tsconfig-paths';

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [
    react(
      command === 'serve'
        ? {
            babel: {
              plugins: ['react-dev-locator'],
            },
          }
        : undefined,
    ),
    tsconfigPaths(),
  ],
  server: {
    host: true, // 允许局域网设备访问（移动端真机测试）
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
      '/templates': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
    },
  },
}));
