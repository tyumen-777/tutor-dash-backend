import { execSync } from 'node:child_process';

import { testDatabaseUrl } from './db-url.js';

// Перед прогоном применяем те же миграции, что и в проде: вместе с ними
// в базе появляются ограничения, которых нет в schema.prisma
// (например, запрет пересечения занятий одного преподавателя)
export default function setup(): void {
  try {
    execSync('npx prisma migrate deploy --config prisma7.config.ts', {
      stdio: 'pipe',
      env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer };

    console.error(stdout?.toString(), stderr?.toString());
    throw error;
  }
}
