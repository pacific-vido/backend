import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolves the path aliases declared in tsconfig.json, including the ones
  // added by `nest g library`. Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.git/**',
      '**/*.ffmpeg.spec.ts',
    ],
    env: {
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
      FRONTEND_URL: 'http://localhost:3001',
      EMAIL_FROM: 'noreply@example.com',
      EMAIL_PROVIDER: 'log',
      JWT_SECRET: 'test-jwt-signing-key-9f3c2a7b1e8d4c6f',
    },
  },
});
