import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';

import type { Env } from '../../config/index.js';
import {
  MetricsService,
  networkErrorResult,
} from '../../infra/metrics/metrics.service.js';

// Регион Yandex Cloud для SES-совместимого API Postbox
const POSTBOX_REGION = 'ru-central1';

export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
};

export class EmailSendError extends Error {
  constructor(
    message: string,
    // Повтор не поможет: адрес отклонён, письмо некорректно
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

/**
 * Отправка писем через Yandex Cloud Postbox (API Amazon SES v2).
 * Без ключа отправка выключена: isEnabled = false.
 */
@Injectable()
export class PostboxClient {
  private readonly client: SESv2Client | undefined;
  private readonly from: string;

  constructor(
    config: ConfigService<Env, true>,
    private readonly metrics: MetricsService,
  ) {
    const accessKeyId = config.get('POSTBOX_ACCESS_KEY_ID', { infer: true });
    const secretAccessKey = config.get('POSTBOX_SECRET_ACCESS_KEY', {
      infer: true,
    });

    this.from = config.get('EMAIL_FROM', { infer: true });

    if (accessKeyId && secretAccessKey) {
      this.client = new SESv2Client({
        region: POSTBOX_REGION,
        endpoint: config.get('POSTBOX_ENDPOINT', { infer: true }),
        credentials: { accessKeyId, secretAccessKey },
        maxAttempts: 1,
      });
    }
  }

  get isEnabled(): boolean {
    return this.client !== undefined;
  }

  /**
   * Возвращает MessageId Postbox.
   */
  async send(email: OutgoingEmail): Promise<string | undefined> {
    if (!this.client) {
      throw new EmailSendError('Postbox is not configured', false);
    }

    const client = this.client;

    try {
      const result = await this.metrics.trackExternal(
        'postbox',
        'SendEmail',
        () =>
          client.send(
            new SendEmailCommand({
              FromEmailAddress: this.from,
              Destination: { ToAddresses: [email.to] },
              Content: {
                Simple: {
                  Subject: { Data: email.subject, Charset: 'UTF-8' },
                  Body: {
                    Html: { Data: email.html, Charset: 'UTF-8' },
                    Text: { Data: email.text, Charset: 'UTF-8' },
                  },
                },
              },
            }),
            { abortSignal: AbortSignal.timeout(15_000) },
          ),
        postboxErrorResult,
      );

      return result.MessageId;
    } catch (error) {
      throw toEmailSendError(error);
    }
  }
}

/**
 * Метка result для external_api_requests_total: HTTP-статус ответа Postbox
 * или timeout / network.
 */
export function postboxErrorResult(error: unknown): string {
  const status = (error as { $metadata?: { httpStatusCode?: number } })
    ?.$metadata?.httpStatusCode;

  if (status) {
    return String(status);
  }

  return networkErrorResult(error) ?? 'error';
}

export function toEmailSendError(error: unknown): EmailSendError {
  if (error instanceof EmailSendError) {
    return error;
  }

  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { $metadata?: { httpStatusCode?: number } })
    ?.$metadata?.httpStatusCode;

  // 400: адрес или письмо отклонены. 401/403 (ключ, права, неподтверждённый
  // домен) и 429/5xx исправимы — повторяем до лимита попыток
  const permanent =
    status === 400 && !/Throttl|TooManyRequests|LimitExceeded/i.test(name);

  return new EmailSendError(
    `${name}${status ? ` (${status})` : ''}: ${message}`,
    permanent,
  );
}
