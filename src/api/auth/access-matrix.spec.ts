import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';

import { AdminController } from '../admin/admin.controller.js';
import { BackendAuthController } from './auth.controller.js';
import { DashboardController } from '../dashboard/dashboard.controller.js';
import { ExpensesController } from '../expense/expenses.controller.js';
import { FinanceLogsController } from '../finance-log/finance-logs.controller.js';
import { HealthController } from '../health/health.controller.js';
import { LessonsController } from '../lesson/lessons.controller.js';
import { MeController } from '../me/me.controller.js';
import { OrganizationInvitationsController } from '../organization/organization-invitations.controller.js';
import { OrganizationController } from '../organization/organization.controller.js';
import { PasswordResetController } from '../password-reset/password-reset.controller.js';
import { PaymentsController } from '../payment/payments.controller.js';
import { PayoutsController } from '../payout/payouts.controller.js';
import { PeriodLocksController } from '../period-lock/period-locks.controller.js';
import { ProfileController } from '../profile/profile.controller.js';
import { ScheduleRulesController } from '../schedule/schedule-rules.controller.js';
import { StudentsController } from '../student/students.controller.js';
import { StudyLevelsController } from '../study-level/study-levels.controller.js';
import { TeacherAccessController } from '../teacher/teacher-access.controller.js';
import { TeacherRatesController } from '../teacher/teacher-rates.controller.js';
import { TeachersController } from '../teacher/teachers.controller.js';
import { StudentTelegramController } from '../telegram/student-telegram.controller.js';
import { TelegramWebhookController } from '../telegram/telegram-webhook.controller.js';
import { VacationsController } from '../vacation/vacations.controller.js';
import { ORG_ACCESS_ROLES } from './org-access.guard.js';

/**
 * Матрица доступа по ролям, собранная из метаданных @OrgAccess. Тест ловит
 * новый эндпоинт без проверки роли и случайно выданный доступ к деньгам —
 * то, что при ревью кода легко пропустить.
 */

type Controller = abstract new (...args: any[]) => unknown;

const CONTROLLERS: Controller[] = [
  AdminController,
  BackendAuthController,
  DashboardController,
  ExpensesController,
  FinanceLogsController,
  HealthController,
  LessonsController,
  MeController,
  OrganizationController,
  OrganizationInvitationsController,
  PasswordResetController,
  PaymentsController,
  PayoutsController,
  PeriodLocksController,
  ProfileController,
  ScheduleRulesController,
  StudentsController,
  StudyLevelsController,
  TeacherAccessController,
  TeacherRatesController,
  TeachersController,
  StudentTelegramController,
  TelegramWebhookController,
  VacationsController,
];

type Endpoint = {
  name: string;
  controller: string;
  method: string;
  roles: string[] | undefined;
};

function endpoints(): Endpoint[] {
  return CONTROLLERS.flatMap((controller) => {
    const prototype = controller.prototype as Record<string, unknown>;

    return Object.getOwnPropertyNames(prototype)
      .filter((key) => key !== 'constructor')
      .map((key) => ({ key, handler: prototype[key] }))
      .filter(
        ({ handler }) =>
          typeof handler === 'function' &&
          Reflect.getMetadata(PATH_METADATA, handler) !== undefined,
      )
      .map(({ key, handler }) => {
        const method = Reflect.getMetadata(
          METHOD_METADATA,
          handler as object,
        ) as RequestMethod;

        return {
          name: `${controller.name}.${key}`,
          controller: controller.name,
          method: RequestMethod[method],
          roles:
            (Reflect.getMetadata(ORG_ACCESS_ROLES, handler as object) as
              string[] | undefined) ??
            (Reflect.getMetadata(ORG_ACCESS_ROLES, controller) as
              string[] | undefined),
        };
      });
  });
}

/**
 * Эндпоинты без @OrgAccess. Они не работают с данными школы: вход,
 * собственный профиль, создание школы, приём вебхука, служебные проверки.
 * Новый эндпоинт без проверки роли сначала нужно осознанно добавить сюда.
 */
const WITHOUT_ORG_ROLES: string[] = [
  // SaasAdminGuard: только администратор сервиса
  'AdminController.createOrganizationOwner',
  // Вход и сессия; смена школы сама проверяет членство
  'BackendAuthController.login',
  'BackendAuthController.logout',
  'BackendAuthController.me',
  'BackendAuthController.setActiveOrganization',
  'HealthController.check',
  // Доступ по токену из письма
  'OrganizationInvitationsController.acceptInvitation',
  'OrganizationInvitationsController.getInvitation',
  'PasswordResetController.confirm',
  'PasswordResetController.request',
  // Только собственная учётная запись
  'ProfileController.changePassword',
  'ProfileController.getProfile',
  'ProfileController.listSessions',
  'ProfileController.revokeOtherSessions',
  'ProfileController.revokeSession',
  'ProfileController.updateProfile',
  // Проверяет секрет Telegram в заголовке
  'TelegramWebhookController.handle',
];

// Деньги школы: преподавателю здесь ничего не доступно
const FINANCE_CONTROLLERS = [
  'DashboardController',
  'ExpensesController',
  'FinanceLogsController',
  'PaymentsController',
  'PayoutsController',
  'PeriodLocksController',
  'TeacherRatesController',
  'TeachersController',
];

describe('Матрица доступа по ролям', () => {
  const all = endpoints();

  it('эндпоинты найдены во всех контроллерах', () => {
    const found = new Set(all.map(({ controller }) => controller));

    expect([...found].sort()).toEqual(
      CONTROLLERS.map(({ name }) => name).sort(),
    );
  });

  it('каждый эндпоинт без проверки роли внесён в список осознанно', () => {
    const withoutRoles = all
      .filter(({ roles }) => !roles?.length)
      .map(({ name }) => name)
      .sort();

    expect(withoutRoles).toEqual([...WITHOUT_ORG_ROLES].sort());
  });

  it('в роли — только известные значения', () => {
    const known = ['owner', 'admin', 'manager', 'accountant', 'teacher'];

    for (const { name, roles } of all) {
      for (const role of roles ?? []) {
        expect(known, `${name}: ${role}`).toContain(role);
      }
    }
  });

  it('преподавателю закрыты деньги, ставки и карточки преподавателей', () => {
    const open = all
      .filter(({ controller }) => FINANCE_CONTROLLERS.includes(controller))
      .filter(({ roles }) => roles?.includes('teacher'))
      .map(({ name }) => name);

    expect(open).toEqual([]);
  });

  it('преподаватель не меняет оплаты, учеников и чужое расписание', () => {
    // Из записи преподаватель может только вносить и отмечать свои занятия
    const allowedTeacherWrites = [
      'LessonsController.completeLesson',
      'LessonsController.createLesson',
      'LessonsController.updateLesson',
    ];
    const teacherWrites = all
      .filter(({ method }) => method !== 'GET')
      .filter(({ roles }) => roles?.includes('teacher'))
      .map(({ name }) => name)
      .filter((name) => !name.startsWith('MeController.'))
      .sort();

    expect(teacherWrites).toEqual(allowedTeacherWrites);
  });

  it('бухгалтер не меняет занятия, учеников и расписание', () => {
    // В auth.permissions у бухгалтера students и lessons — только read
    const writes = all
      .filter(({ controller }) =>
        [
          'LessonsController',
          'ScheduleRulesController',
          'StudentsController',
          'StudentTelegramController',
          'VacationsController',
        ].includes(controller),
      )
      .filter(({ method }) => method !== 'GET')
      .filter(({ roles }) => roles?.includes('accountant'))
      .map(({ name }) => name);

    expect(writes).toEqual([]);
  });

  it('удаление данных — только у владельца и админа', () => {
    // Отвязка Telegram-чата не удаляет данные ученика: её делает и менеджер
    // Каникулы ученика менеджер тоже убирает: занятия вернёт расписание
    const managerDeletes = [
      'StudentTelegramController.deleteLink',
      'VacationsController.deleteVacation',
    ];
    const destructive = all
      .filter(({ method }) => method === 'DELETE')
      .filter(({ name }) => !managerDeletes.includes(name))
      .filter(({ roles }) =>
        roles?.some((role) => !['owner', 'admin'].includes(role)),
      )
      .map(({ name, roles }) => `${name}: ${roles?.join(',')}`);

    expect(destructive).toEqual([]);
  });
});
