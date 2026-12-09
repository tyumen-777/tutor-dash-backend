import type { OutgoingEmail } from '../postbox-client.js';
import { escapeHtml } from './invitation.js';

export type PasswordResetEmailData = {
  to: string;
  name: string;
  url: string;
  // Сколько минут действует ссылка
  validMinutes: number;
};

export function renderPasswordResetEmail(
  data: PasswordResetEmailData,
): OutgoingEmail {
  const subject = 'Восстановление пароля в EduDash';
  const greeting = data.name.trim()
    ? `Здравствуйте, ${data.name.trim()}!`
    : 'Здравствуйте!';
  const lead =
    'Кто-то, возможно вы, запросил сброс пароля для входа в EduDash. Чтобы задать новый пароль, перейдите по ссылке.';
  const validity = `Ссылка действует ${data.validMinutes} минут и сработает один раз.`;
  const ignore =
    'Если вы не запрашивали сброс, просто проигнорируйте письмо: пароль останется прежним.';

  const text = [
    greeting,
    '',
    lead,
    '',
    `Задать новый пароль: ${data.url}`,
    '',
    validity,
    ignore,
    '',
    'EduDash',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#F4F5F2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1F241F;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F5F2;padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border-radius:12px;padding:32px;">
<tr><td style="font-size:20px;font-weight:600;padding-bottom:16px;">${escapeHtml(greeting)}</td></tr>
<tr><td style="font-size:15px;line-height:22px;padding-bottom:24px;">${escapeHtml(lead)}</td></tr>
<tr><td style="padding-bottom:24px;">
<a href="${escapeHtml(data.url)}" style="display:inline-block;background:#1F241F;color:#FFFFFF;text-decoration:none;font-size:15px;font-weight:600;padding:12px 20px;border-radius:8px;">Задать новый пароль</a>
</td></tr>
<tr><td style="font-size:13px;line-height:20px;color:#5C635C;padding-bottom:8px;">${escapeHtml(validity)} Если кнопка не работает, откройте адрес:<br><a href="${escapeHtml(data.url)}" style="color:#3D453D;word-break:break-all;">${escapeHtml(data.url)}</a></td></tr>
<tr><td style="font-size:13px;line-height:20px;color:#5C635C;">${escapeHtml(ignore)}</td></tr>
</table>
<p style="font-size:12px;color:#8A918A;margin:16px 0 0;">EduDash</p>
</td></tr>
</table>
</body>
</html>`;

  return { to: data.to, subject, html, text };
}
