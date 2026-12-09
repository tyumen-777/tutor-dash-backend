/**
 * Повтор отправки с растущей паузой: 1, 2, 4, 8 минут.
 */
export function retryDelayMs(attempts: number): number {
  return 60_000 * 2 ** Math.max(0, attempts - 1);
}
