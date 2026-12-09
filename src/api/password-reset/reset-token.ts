import { createHash, randomBytes } from 'node:crypto';

// Ссылка из письма действует час
export const RESET_TOKEN_TTL_MINUTES = 60;
// Запросы сброса на один адрес: не чаще раза в минуту и 5 раз в сутки
export const RESET_REQUEST_INTERVAL_MS = 60_000;
export const RESET_REQUEST_DAILY_LIMIT = 5;

export const INVALID_RESET_LINK = 'Invalid or expired reset link';

export function generateResetToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
