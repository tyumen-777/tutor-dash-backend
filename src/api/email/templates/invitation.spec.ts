import { describe, expect, it } from 'vitest';

import { renderInvitationEmail, roleLabel } from './invitation.js';

const base = {
  to: 'anna@example.com',
  schoolName: 'Школа <Альфа>',
  inviterName: 'Иван',
  url: 'https://edudash.org/invite/abc',
  expiresAt: new Date('2026-12-16T09:00:00.000Z'),
  timezone: 'Europe/Moscow',
};

describe('renderInvitationEmail', () => {
  it('приглашает сотрудника с ролью и сроком в часовом поясе школы', () => {
    const email = renderInvitationEmail({
      ...base,
      role: 'admin',
      teacherName: null,
    });

    expect(email.to).toBe('anna@example.com');
    expect(email.subject).toBe('Приглашение в «Школа <Альфа>» на EduDash');
    expect(email.text).toContain('Роль: администратор.');
    expect(email.text).toContain(
      'Принять приглашение: https://edudash.org/invite/abc',
    );
    expect(email.text).toContain('16 декабря в 12:00');
    expect(email.html).toContain('href="https://edudash.org/invite/abc"');
  });

  it('открывает кабинет преподавателю', () => {
    const email = renderInvitationEmail({
      ...base,
      role: 'teacher',
      teacherName: 'Анна Петровна',
    });

    expect(email.subject).toBe(
      'Доступ к кабинету преподавателя в «Школа <Альфа>»',
    );
    expect(email.text).toContain('личный кабинет преподавателя');
    expect(email.html).toContain('Открыть кабинет');
  });

  it('экранирует пользовательские строки в HTML', () => {
    const email = renderInvitationEmail({
      ...base,
      inviterName: '<script>alert(1)</script>',
      role: 'manager',
      teacherName: null,
    });

    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
    expect(email.html).toContain('Школа &lt;Альфа&gt;');
  });
});

describe('roleLabel', () => {
  it('переводит несколько ролей и оставляет неизвестные как есть', () => {
    expect(roleLabel('owner,teacher')).toBe('владелец, преподаватель');
    expect(roleLabel('custom')).toBe('custom');
  });
});
