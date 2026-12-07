/**
 * Адрес базы для интеграционных тестов.
 *
 * TEST_DATABASE_URL, а без неё — DATABASE_URL из .env с заменой имени базы
 * на tutor_dash_test. Тесты очищают базу целиком, поэтому имя базы обязано
 * заканчиваться на _test или _ci: рабочую базу так не задеть.
 */
export function testDatabaseUrl(): string {
  const source = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

  if (!source) {
    throw new Error('Set TEST_DATABASE_URL or DATABASE_URL');
  }

  const url = new URL(source);

  if (!process.env.TEST_DATABASE_URL) {
    url.pathname = '/tutor_dash_test';
  }

  const database = url.pathname.slice(1);

  if (!/_(test|ci)$/.test(database)) {
    throw new Error(
      `Integration tests wipe the database; "${database}" does not end with _test or _ci`,
    );
  }

  return url.toString();
}
