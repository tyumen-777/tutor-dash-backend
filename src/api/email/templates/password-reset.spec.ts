import { describe, expect, it } from 'vitest';

import { renderPasswordResetEmail } from './password-reset.js';

describe('renderPasswordResetEmail', () => {
  it('содержит ссылку, срок действия и экранирует имя', () => {
    const email = renderPasswordResetEmail({
      to: 'anna@example.com',
      name: '<b>Анна</b>',
      url: 'https://edudash.org/reset-password#token',
      validMinutes: 60,
    });

    expect(email.subject).toBe('Восстановление пароля в EduDash');
    expect(email.text).toContain(
      'Задать новый пароль: https://edudash.org/reset-password#token',
    );
    expect(email.text).toContain('Ссылка действует 60 минут');
    expect(email.html).toContain('&lt;b&gt;Анна&lt;/b&gt;');
    expect(email.html).not.toContain('<b>Анна</b>');
  });
});
