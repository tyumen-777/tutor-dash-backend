import { z } from 'zod';

import { emailDeliverySchema } from '../../email/dto/email-delivery.dto.js';

export const staffMemberResponseSchema = z
  .object({
    id: z.string().meta({ description: 'Member ID.' }),
    userId: z.string().meta({ description: 'User ID.' }),
    name: z.string().meta({
      description: 'User display name.',
      examples: ['Анна Смирнова'],
    }),
    email: z.email().meta({
      description: 'User email address.',
      examples: ['admin@example.com'],
    }),
    role: z.string().meta({
      description:
        'Member role; several roles are stored comma-separated (owner, admin, manager, accountant, teacher).',
      examples: ['admin'],
    }),
    createdAt: z.iso.datetime().meta({
      description: 'When the user joined the organization.',
    }),
    teacher: z
      .object({
        id: z.string().meta({ description: 'Teacher ID.' }),
        fullName: z.string().meta({ description: 'Teacher full name.' }),
      })
      .nullable()
      .meta({ description: 'Teacher profile linked to this member.' }),
    isCurrentUser: z.boolean().meta({
      description: 'Whether this member is the requesting user.',
    }),
  })
  .meta({
    id: 'StaffMemberResponse',
    description: 'Member of the active organization.',
  });

export const staffMemberListResponseSchema = z
  .array(staffMemberResponseSchema)
  .meta({
    id: 'StaffMemberListResponse',
    description: 'Members of the active organization.',
  });

export const staffInvitationResponseSchema = z
  .object({
    id: z.string().meta({ description: 'Invitation ID.' }),
    email: z.email().meta({
      description: 'Email address of the invited user.',
      examples: ['admin@example.com'],
    }),
    role: z.string().meta({
      description: 'Role granted on acceptance.',
      examples: ['admin'],
    }),
    createdAt: z.iso.datetime().meta({
      description: 'When the invitation was created.',
    }),
    expiresAt: z.iso.datetime().meta({
      description: 'Invitation expiration date.',
    }),
    expired: z.boolean().meta({
      description: 'The link no longer works: invite again to get a new one.',
    }),
    inviter: z
      .object({
        id: z.string(),
        name: z.string(),
      })
      .meta({ description: 'Who created the invitation.' }),
    delivery: emailDeliverySchema,
  })
  .meta({
    id: 'StaffInvitationResponse',
    description:
      'Pending staff invitation (teacher cabinet invitations are managed from the teacher profile).',
  });

export const staffInvitationListResponseSchema = z
  .array(staffInvitationResponseSchema)
  .meta({
    id: 'StaffInvitationListResponse',
    description: 'Pending staff invitations of the active organization.',
  });

export type StaffMemberResponseDto = z.infer<typeof staffMemberResponseSchema>;
export type StaffInvitationResponseDto = z.infer<
  typeof staffInvitationResponseSchema
>;
