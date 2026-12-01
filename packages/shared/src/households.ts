import { z } from 'zod';

export const HOUSEHOLD_NAME_MAX = 30;
export const NICKNAME_MAX = 20;

export const loginBodySchema = z.object({ code: z.string().trim().min(1).max(128) });
/** PUT /me updates the supplied profile fields; a null avatarImageId removes the avatar. */
export const updateProfileBodySchema = z.object({
  nickname: z.string().trim().min(1).max(NICKNAME_MAX).optional(),
  avatarImageId: z.uuid().nullable().optional(),
}).refine(({ nickname, avatarImageId }) => nickname !== undefined || avatarImageId !== undefined);
export const createHouseholdBodySchema = z.object({ name: z.string().trim().min(1).max(HOUSEHOLD_NAME_MAX) });
export const setCookBodySchema = z.object({ isCook: z.boolean() });

export interface UserProfile {
  id: string;
  /** null until the user has set one (the client prompts for it after first login). */
  nickname: string | null;
  /** null means display the default avatar. */
  avatarUrl: string | null;
}

/** POST /auth/login → 200 */
export interface LoginResponse {
  token: string;
  user: UserProfile;
}

/** GET /households → `{households: HouseholdSummary[]}`; POST /households → 201 and POST /invites/:token/join → 200 return one. */
export interface HouseholdSummary {
  id: string;
  name: string;
  timezone: string;
  isCook: boolean;
  isOwner: boolean;
  /** ISO 8601; the home page counts days together from it. */
  createdAt: string;
}

export interface HouseholdMember {
  userId: string;
  nickname: string | null;
  /** null means display the default avatar. */
  avatarUrl: string | null;
  isCook: boolean;
  isOwner: boolean;
  /** ISO 8601 */
  joinedAt: string;
}

/** POST /households/:id/invites → 201 */
export interface InviteCreated {
  token: string;
  /** ISO 8601 */
  expiresAt: string;
}

/** GET /invites/:token → 200; unknown, expired and closed-household invites are 404. */
export interface InvitePreview {
  household: { id: string; name: string; memberCount: number };
  inviter: UserProfile;
  isMember: boolean;
}
