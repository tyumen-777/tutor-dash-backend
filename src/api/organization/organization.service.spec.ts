import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { OrganizationService } from './organization.service.js';

const session = { session: { activeOrganizationId: 'org-1' } };

const settings = {
  id: 'org-1',
  name: 'School',
  slug: 'school',
  timezone: 'Europe/Moscow',
  currency: 'RUB',
  lowBalanceNotifyAt: 1,
  notifyLessonCompleted: true,
  lessonReminderMinutes: [],
  lessonDurations: [45, 60],
  defaultLessonDuration: 60,
  missedLessonPayNumerator: 2,
  missedLessonPayDenominator: 3,
};

function createPrisma() {
  const tx = {
    organization: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        lessonDurations: [45, 60],
        defaultLessonDuration: 60,
      }),
      update: vi.fn().mockResolvedValue(settings),
    },
  };

  return {
    tx,
    organization: {
      findUniqueOrThrow: vi.fn().mockResolvedValue(settings),
    },
    $transaction: vi.fn((callback: (client: typeof tx) => unknown) =>
      callback(tx),
    ),
  };
}

describe('OrganizationService lesson durations', () => {
  let prisma: ReturnType<typeof createPrisma>;
  let service: OrganizationService;

  beforeEach(() => {
    prisma = createPrisma();
    service = new OrganizationService(prisma as unknown as PrismaService);
  });

  it('returns the supported durations with the settings', async () => {
    await expect(service.getOrganization(session)).resolves.toMatchObject({
      lessonDurations: [45, 60],
      supportedLessonDurations: [30, 45, 60, 90],
    });
  });

  it('rejects a list without the current default', async () => {
    await expect(
      service.updateOrganization(session, { lessonDurations: [30, 45] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tx.organization.update).not.toHaveBeenCalled();
  });

  it('rejects a default outside the current list', async () => {
    await expect(
      service.updateOrganization(session, { defaultLessonDuration: 30 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('saves a new list together with a new default', async () => {
    await service.updateOrganization(session, {
      lessonDurations: [30, 45],
      defaultLessonDuration: 30,
    });

    expect(prisma.tx.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lessonDurations: [30, 45],
          defaultLessonDuration: 30,
        }),
      }),
    );
  });

  it('skips the duration check when durations are not changed', async () => {
    await service.updateOrganization(session, { name: 'New name' });

    expect(prisma.tx.organization.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe('OrganizationService missed lesson pay share', () => {
  let prisma: ReturnType<typeof createPrisma>;
  let service: OrganizationService;

  beforeEach(() => {
    prisma = createPrisma();
    service = new OrganizationService(prisma as unknown as PrismaService);
  });

  it('returns the share as a fraction', async () => {
    const response = await service.getOrganization(session);

    expect(response.missedLessonPayShare).toEqual({
      numerator: 2,
      denominator: 3,
    });
    expect(response).not.toHaveProperty('missedLessonPayNumerator');
  });

  it('saves the share into both columns', async () => {
    await service.updateOrganization(session, {
      missedLessonPayShare: { numerator: 1, denominator: 2 },
    });

    expect(prisma.tx.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          missedLessonPayNumerator: 1,
          missedLessonPayDenominator: 2,
        }),
      }),
    );
  });
});
