import pg from 'pg';

/** Получает замеры пула. Без наблюдателя пул ведёт себя как обычный pg.Pool. */
export interface PoolObserver {
  /** Запрос к базе завершён: только выполнение, без ожидания соединения */
  onQuery(sql: string, seconds: number, error?: unknown): void;
  /** Соединение получено из пула или не получено (error) */
  onAcquire(seconds: number, error?: unknown): void;
}

type Call = (...args: unknown[]) => unknown;
type Callback = (error: unknown, ...rest: unknown[]) => unknown;

/**
 * pg.Pool с замерами. Обёртка стоит на уровне драйвера, а не расширения
 * Prisma: так видны и запросы внутри транзакций, и $queryRaw, а сам
 * PrismaClient не меняется.
 */
export class InstrumentedPool extends pg.Pool {
  observer: PoolObserver | undefined;

  constructor(config: pg.PoolConfig) {
    super({
      ...config,
      Client: class extends pg.Client {
        constructor(clientConfig?: pg.ClientConfig) {
          super(clientConfig);

          const query = this.query.bind(this) as Call;

          this.query = ((...args: unknown[]) =>
            observeQuery(query, args, getObserver())) as pg.Client['query'];
        }
      },
    });

    const getObserver = () => this.observer;
    const connect = this.connect.bind(this) as Call;

    // pool.query() внутри тоже вызывает this.connect, поэтому ожидание
    // соединения замеряется для всех запросов
    this.connect = ((...args: unknown[]) => {
      const observer = this.observer;

      return observer
        ? observe(connect, args, (seconds, error) =>
            observer.onAcquire(seconds, error),
          )
        : connect(...args);
    }) as pg.Pool['connect'];
  }
}

function observeQuery(
  run: Call,
  args: unknown[],
  observer: PoolObserver | undefined,
): unknown {
  const sql = queryText(args[0]);

  // sql нет у потоковых запросов (Submittable): пропускаем без замера
  if (!observer || sql === undefined) {
    return run(...args);
  }

  return observe(run, args, (seconds, error) =>
    observer.onQuery(sql, seconds, error),
  );
}

/** Замеряет вызов в стиле pg: с callback последним аргументом или с Promise. */
function observe(
  run: Call,
  args: unknown[],
  done: (seconds: number, error?: unknown) => void,
): unknown {
  const startedAt = performance.now();
  const finish = (error?: unknown) =>
    done((performance.now() - startedAt) / 1000, error ?? undefined);
  const callback = args.at(-1);

  if (typeof callback === 'function') {
    return run(...args.slice(0, -1), (error: unknown, ...rest: unknown[]) => {
      finish(error);
      return (callback as Callback)(error, ...rest);
    });
  }

  const result = run(...args) as Promise<unknown>;

  // Вызывающий получает исходный Promise и сам обрабатывает ошибку
  result.then(() => finish(), finish);
  return result;
}

function queryText(query: unknown): string | undefined {
  if (typeof query === 'string') {
    return query;
  }

  if (typeof query === 'object' && query !== null && !('submit' in query)) {
    const { text } = query as { text?: unknown };

    return typeof text === 'string' ? text : undefined;
  }

  return undefined;
}
