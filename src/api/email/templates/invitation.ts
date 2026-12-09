import type { OutgoingEmail } from '../postbox-client.js';

const ROLE_LABELS: Record<string, string> = {
  owner: 'владелец',
  admin: 'администратор',
  manager: 'менеджер',
  accountant: 'бухгалтер',
  teacher: 'преподаватель',
};

export type InvitationEmailData = {
  to: string;
  schoolName: string;
  inviterName: string;
  role: string;
  // Приглашение в личный кабинет преподавателя
  teacherName: string | null;
  url: string;
  expiresAt: Date;
  timezone: string;
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function roleLabel(role: string): string {
  return role
    .split(',')
    .map((item) => ROLE_LABELS[item.trim()] ?? item.trim())
    .filter(Boolean)
    .join(', ');
}

function formatExpiresAt(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function renderInvitationEmail(
  data: InvitationEmailData,
): OutgoingEmail {
  const isTeacher = data.teacherName !== null;
  const subject = isTeacher
    ? `Доступ к кабинету преподавателя в «${data.schoolName}»`
    : `Приглашение в «${data.schoolName}» на EduDash`;
  const lead = isTeacher
    ? `${data.inviterName} открыл(а) вам личный кабинет преподавателя в школе «${data.schoolName}». В нём можно отмечать свои занятия и видеть заработок.`
    : `${data.inviterName} приглашает вас в школу «${data.schoolName}» на EduDash. Роль: ${roleLabel(data.role)}.`;
  const expires = formatExpiresAt(data.expiresAt, data.timezone);
  const action = isTeacher ? 'Открыть кабинет' : 'Принять приглашение';

  const text = [
    'Здравствуйте!',
    '',
    lead,
    '',
    `${action}: ${data.url}`,
    '',
    `Ссылка действует до ${expires}.`,
    'Если вы не ждали этого письма, просто проигнорируйте его.',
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
<tr><td style="font-size:20px;font-weight:600;padding-bottom:16px;">Здравствуйте!</td></tr>
<tr><td style="font-size:15px;line-height:22px;padding-bottom:24px;">${escapeHtml(lead)}</td></tr>
<tr><td style="padding-bottom:24px;">
<a href="${escapeHtml(data.url)}" style="display:inline-block;background:#1F241F;color:#FFFFFF;text-decoration:none;font-size:15px;font-weight:600;padding:12px 20px;border-radius:8px;">${action}</a>
</td></tr>
<tr><td style="font-size:13px;line-height:20px;color:#5C635C;padding-bottom:8px;">Ссылка действует до ${escapeHtml(expires)}. Если кнопка не работает, откройте адрес:<br><a href="${escapeHtml(data.url)}" style="color:#3D453D;word-break:break-all;">${escapeHtml(data.url)}</a></td></tr>
<tr><td style="font-size:13px;line-height:20px;color:#5C635C;">Если вы не ждали этого письма, просто проигнорируйте его.</td></tr>
</table>
<p style="font-size:12px;color:#8A918A;margin:16px 0 0;">EduDash</p>
</td></tr>
</table>
</body>
</html>`;

  return { to: data.to, subject, html, text };
}
