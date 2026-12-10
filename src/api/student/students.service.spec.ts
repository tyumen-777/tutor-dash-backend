import { BadRequestException, ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { LessonStatus, StudentStatus } from '../../generated/prisma/enums.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { PaymentsService } from '../payment/payments.service.js';
import { StudentsService } from './students.service.js';

const session = {
  user: { id: 'user-1' },
  session: { activeOrganizationId: 'org-1' },
};

function setup(status: StudentStatus, updated = 1) {
  const student = {
    id: 'st-1',
    organizationId: 'org-1',
    status,
    organization: { timezone: 'Europe/Moscow' },
  };
  const tx = {
    student: { updateMany: vi.fn().mockResolvedValue({ count: updated }) },
    lesson: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    scheduleRule: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    student: {
      findFirst: vi.fn().mockResolvedValue(student),
      updateMany: vi.fn().mockResolvedValue({ count: updated }),
    },
    $transaction: vi.fn((callback: (client: typeof tx) => unknown) =>
      callback(tx),
    ),
  };
  const service = new StudentsService(prisma as unknown as PrismaService);
  const getStudent = vi
    .spyOn(service, 'getStudent')
    .mockResolvedValue({ id: 'st-1' } as never);

  return { service, prisma, tx, getStudent };
}

describe('StudentsService.archiveStudent', () => {
  it('archives the student and cancels only future scheduled lessons', async () => {
    const { service, tx } = setup(StudentStatus.PAUSED);

    await service.archiveStudent(session, 'st-1');

    expect(tx.student.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'st-1',
        organizationId: 'org-1',
        status: { not: StudentStatus.ARCHIVED },
      },
      data: { status: StudentStatus.ARCHIVED },
    });
    expect(tx.lesson.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: LessonStatus.SCHEDULED,
          participants: { some: { studentId: 'st-1' } },
        }),
      }),
    );
  });

  it('rejects an already archived student', async () => {
    const { service, tx } = setup(StudentStatus.ARCHIVED);

    await expect(service.archiveStudent(session, 'st-1')).rejects.toThrow(
      ConflictException,
    );
    expect(tx.student.updateMany).not.toHaveBeenCalled();
  });

  it('fails when the student was archived concurrently', async () => {
    const { service, tx } = setup(StudentStatus.ACTIVE, 0);

    await expect(service.archiveStudent(session, 'st-1')).rejects.toThrow(
      ConflictException,
    );
    expect(tx.lesson.updateMany).not.toHaveBeenCalled();
  });
});

describe('StudentsService.restoreStudent', () => {
  it('returns an archived student to active', async () => {
    const { service, prisma } = setup(StudentStatus.ARCHIVED);

    await service.restoreStudent(session, 'st-1');

    expect(prisma.student.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'st-1',
        organizationId: 'org-1',
        status: StudentStatus.ARCHIVED,
      },
      data: { status: StudentStatus.ACTIVE },
    });
  });

  it('rejects a student who is not archived', async () => {
    const { service } = setup(StudentStatus.ACTIVE, 0);

    await expect(service.restoreStudent(session, 'st-1')).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('StudentsService.updateStudent status', () => {
  it('does not take a student out of the archive', async () => {
    const { service } = setup(StudentStatus.ARCHIVED);

    await expect(
      service.updateStudent(session, 'st-1', { status: 'ACTIVE' }),
    ).rejects.toThrow(ConflictException);
  });
});

describe('PaymentsService with an archived student', () => {
  it('rejects a payment', async () => {
    const prisma = {
      organization: {
        findUniqueOrThrow: vi
          .fn()
          .mockResolvedValue({ currency: 'RUB', timezone: 'Europe/Moscow' }),
      },
      student: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: 'st-1', status: StudentStatus.ARCHIVED }),
      },
      $transaction: vi.fn(),
    };
    const service = new PaymentsService(prisma as unknown as PrismaService);

    await expect(
      service.createPayment(session, {
        studentId: 'st-1',
        amount: 8000,
        lessonsCount: 8,
        paidOn: '2026-11-01',
        method: 'CASH',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('StudentsService.deleteStudent', () => {
  function setupDelete(
    counts: Partial<
      Record<'lessons' | 'subscriptions' | 'usages' | 'payments', number>
    >,
    deleteError?: unknown,
  ) {
    const prisma = {
      student: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'st-1',
          _count: {
            lessons: 0,
            subscriptions: 0,
            usages: 0,
            payments: 0,
            ...counts,
          },
        }),
        delete: deleteError
          ? vi.fn().mockRejectedValue(deleteError)
          : vi.fn().mockResolvedValue({ id: 'st-1' }),
      },
    };
    const service = new StudentsService(prisma as unknown as PrismaService);

    return { service, prisma };
  }

  it('deletes a student without any records', async () => {
    const { service, prisma } = setupDelete({});

    await service.deleteStudent(session, 'st-1');

    expect(prisma.student.delete).toHaveBeenCalledWith({
      where: { id: 'st-1' },
    });
  });

  it.each(['lessons', 'subscriptions', 'usages', 'payments'] as const)(
    'refuses when the student has %s',
    async (relation) => {
      const { service, prisma } = setupDelete({ [relation]: 1 });

      await expect(service.deleteStudent(session, 'st-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.student.delete).not.toHaveBeenCalled();
    },
  );

  it('refuses when a record appeared right before the delete', async () => {
    const { service } = setupDelete(
      {},
      new Prisma.PrismaClientKnownRequestError('FK violation', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(service.deleteStudent(session, 'st-1')).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('StudentsService.listStudents', () => {
  const base = {
    limit: 2,
    offset: 0,
    sort: 'name' as const,
    order: 'asc' as const,
  };

  // ids в порядке ФИО: a, b, c, d, e; остатки: b=3, d=1, остальные 0
  function setupList() {
    const ordered = ['a', 'b', 'c', 'd', 'e'];
    const balances: Record<string, number> = { b: 3, d: 1 };
    const prisma = {
      member: { findFirst: vi.fn().mockResolvedValue({ role: 'owner' }) },
      teacher: { findFirst: vi.fn().mockResolvedValue(null) },
      student: {
        findMany: vi.fn(
          (args: { where: { id?: { in: string[] } }; select?: unknown }) => {
            if (args.select) {
              return Promise.resolve(ordered.map((id) => ({ id })));
            }
            // Порядок из базы не гарантирован — отдаём перевёрнутым
            return Promise.resolve(
              [...(args.where.id?.in ?? [])].reverse().map((id) => ({
                id,
                firstName: id,
                lastName: null,
                teacher: null,
                level: null,
              })),
            );
          },
        ),
        count: vi.fn(),
      },
      studentSubscription: {
        groupBy: vi.fn((args: { where: { studentId: { in: string[] } } }) =>
          Promise.resolve(
            args.where.studentId.in
              .filter((id) => balances[id] !== undefined)
              .map((studentId) => ({
                studentId,
                _sum: { lessonsLeft: balances[studentId] },
              })),
          ),
        ),
      },
      lessonDebt: { groupBy: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn((queries: Promise<unknown>[]) =>
        Promise.all(queries),
      ),
    };
    const service = new StudentsService(prisma as unknown as PrismaService);
    vi.spyOn(
      service as unknown as { getScope: () => Promise<null> },
      'getScope',
    ).mockResolvedValue(null);
    vi.spyOn(
      service as unknown as {
        toStudentResponse: (s: { id: string }, n: number) => unknown;
      },
      'toStudentResponse',
    ).mockImplementation((student, lessonsLeft) => ({
      id: student.id,
      lessonsLeft,
    }));

    return { service, prisma };
  }

  it('sorts by remaining lessons, ties by name', async () => {
    const { service, prisma } = setupList();

    const result = await service.listStudents(session, {
      ...base,
      limit: 5,
      sort: 'lessonsLeft',
      order: 'desc',
    });

    expect(result.items.map((item) => item.id)).toEqual([
      'b',
      'd',
      'a',
      'c',
      'e',
    ]);
    expect(result.total).toBe(5);
    // Равные остатки — по ФИО по возрастанию, даже при order=desc
    expect(prisma.student.findMany.mock.calls[0][0]).toMatchObject({
      orderBy: [
        { lastName: { sort: 'asc' } },
        { firstName: 'asc' },
        { id: 'asc' },
      ],
    });
  });

  it('returns the page that contains the focused student', async () => {
    const { service } = setupList();

    const result = await service.listStudents(session, {
      ...base,
      focusId: 'd',
    });

    expect(result.offset).toBe(2);
    expect(result.items.map((item) => item.id)).toEqual(['c', 'd']);
  });

  it('keeps the requested offset when the focused student is filtered out', async () => {
    const { service } = setupList();

    const result = await service.listStudents(session, {
      ...base,
      offset: 4,
      focusId: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
    });

    expect(result.offset).toBe(4);
    expect(result.items.map((item) => item.id)).toEqual(['e']);
  });

  it('matches every search word in any field', async () => {
    const { service, prisma } = setupList();

    await service.listStudents(session, { ...base, search: 'Анна  Смирнова' });

    const where = prisma.student.findMany.mock.calls[0][0].where as {
      AND: { OR: { firstName: { contains: string } }[] }[];
    };
    expect(where.AND.map((item) => item.OR[0].firstName.contains)).toEqual([
      'Анна',
      'Смирнова',
    ]);
  });
});
