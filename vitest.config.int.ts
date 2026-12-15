import 'dotenv/config';

import { defineConfig } from 'vitest/config';

import { testDatabaseUrl } from './test/integration/db-url.js';

// Интеграционные тесты: сервисы + настоящий Postgres (см. test/integration/db-url.ts)
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/integration/**/*.int-spec.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    env: { DATABASE_URL: testDatabaseUrl() },
    // Все файлы работают с одной базой и очищают её перед каждым тестом
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
