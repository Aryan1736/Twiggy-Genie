import {
  GROUP_TTL_SECONDS,
  INVITATION_TTL_SECONDS,
  MAX_ACTIVE_GROUPS_PER_HOST,
  MAX_GROUP_MEMBERS,
  createGroupInput,
  emptyGroupActionInput,
  groupId as groupIdSchema,
  issueInvitationInput,
  joinGroupInput,
  listGroupsQuery,
  memberId as memberIdSchema,
  revokeInvitationInput,
  type GroupInvitationIssued,
  type GroupMemberSummary,
  type GroupSnapshot,
  type GroupStatus,
  type GroupSummary
} from '../../shared/group.ts';
import { systemClock, type Clock } from '../commerce/lifecycle.ts';
import { withUserWrite } from '../commerce/user-transaction.ts';
import { createCredential, digest } from '../credentials.ts';
import { ApiError } from '../errors.ts';
import type { Prisma, PrismaClient } from '../generated/prisma/client.ts';
import { notifyGroupChanged, withGroupWrite } from './transaction.ts';

export type GroupLimits = {
  maxMembers: number;
  maxActiveGroupsPerHost: number;
  groupTtlSeconds: number;
  invitationTtlSeconds: number;
};

export const defaultGroupLimits: GroupLimits = {
  maxMembers: MAX_GROUP_MEMBERS,
  maxActiveGroupsPerHost: MAX_ACTIVE_GROUPS_PER_HOST,
  groupTtlSeconds: GROUP_TTL_SECONDS,
  invitationTtlSeconds: INVITATION_TTL_SECONDS
};

const groupRestaurantSelect = {
  id: true,
  name: true,
  city: true,
  cuisine: true,
  rating: true,
  price_band: true,
  is_open: true
} as const;

const groupDetailsInclude = {
  restaurant: { select: groupRestaurantSelect },
  members: {
    where: { status: 'ACTIVE' as const },
    orderBy: [{ role: 'asc' }, { joined_at: 'asc' }, { user_id: 'asc' }]
  }
} satisfies Prisma.GroupOrderSessionInclude;

type GroupWithDetails = Prisma.GroupOrderSessionGetPayload<{ include: typeof groupDetailsInclude }>;

function safeDisplayName(userId: string, role: 'HOST' | 'PARTICIPANT') {
  if (role === 'HOST') return 'Host';
  return 'Member ' + userId.replaceAll('-', '').slice(0, 6).toUpperCase();
}

function effectiveStatus(status: GroupStatus, expiresAt: Date, now: Date): GroupStatus {
  if (status === 'OPEN' && expiresAt <= now) return 'EXPIRED';
  return status;
}

function toMemberSummary(member: { user_id: string; role: 'HOST' | 'PARTICIPANT'; status: 'ACTIVE' | 'LEFT' | 'REMOVED'; joined_at: Date }): GroupMemberSummary {
  return {
    user_id: member.user_id,
    display_name: safeDisplayName(member.user_id, member.role),
    role: member.role,
    status: member.status,
    joined_at: member.joined_at.toISOString()
  };
}

function toGroupSnapshot(group: GroupWithDetails, callerUserId: string, maxMembers: number, now: Date): GroupSnapshot {
  const caller = group.members.find(m => m.user_id === callerUserId);
  if (!caller) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
  const status = effectiveStatus(group.status, group.expires_at, now);
  return {
    id: group.id,
    name: group.name,
    status,
    revision: group.revision,
    budget: group.budget,
    max_members: maxMembers,
    member_count: group.members.length,
    my_role: caller.role,
    restaurant: { ...group.restaurant },
    created_at: group.created_at.toISOString(),
    updated_at: group.updated_at.toISOString(),
    expires_at: group.expires_at.toISOString(),
    members: group.members.map(toMemberSummary)
  };
}

function toGroupSummary(group: GroupWithDetails, callerUserId: string, maxMembers: number, now: Date): GroupSummary {
  const caller = group.members.find(m => m.user_id === callerUserId);
  if (!caller) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
  const status = effectiveStatus(group.status, group.expires_at, now);
  return {
    id: group.id,
    name: group.name,
    status,
    revision: group.revision,
    budget: group.budget,
    member_count: group.members.length,
    max_members: maxMembers,
    my_role: caller.role,
    restaurant: { ...group.restaurant },
    created_at: group.created_at.toISOString(),
    updated_at: group.updated_at.toISOString(),
    expires_at: group.expires_at.toISOString()
  };
}

function invalidInvitation() {
  return new ApiError(404, 'NOT_FOUND', 'Invitation is invalid or expired.');
}

async function materializeExpiryIfNeeded(
  tx: Prisma.TransactionClient,
  group: { id: string; status: GroupStatus; expires_at: Date },
  now: Date
): Promise<boolean> {
  if (group.status === 'OPEN' && group.expires_at <= now) {
    await tx.groupOrderSession.update({
      where: { id: group.id },
      data: { status: 'EXPIRED', revision: { increment: 1 } }
    });
    return true;
  }
  return false;
}

export function createGroupService(db: PrismaClient, clock: Clock = systemClock, limits: GroupLimits = defaultGroupLimits) {
  async function loadActiveMemberGroup(tx: Prisma.TransactionClient, id: string, userId: string) {
    const group = await tx.groupOrderSession.findUnique({
      where: { id },
      include: groupDetailsInclude
    });
    if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
    const caller = group.members.find(m => m.user_id === userId);
    if (!caller) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
    return { group, caller };
  }

  return {
    async createGroup(userId: string, body: unknown): Promise<GroupSnapshot> {
      const input = createGroupInput.parse(body);
      return withUserWrite(db, userId, async tx => {
        const now = clock();
        const activeCount = await tx.groupOrderSession.count({
          where: { host_id: userId, status: 'OPEN', expires_at: { gt: now } }
        });
        if (activeCount >= limits.maxActiveGroupsPerHost) {
          throw new ApiError(409, 'GROUP_LIMIT_REACHED', `You can have at most ${limits.maxActiveGroupsPerHost} active groups.`);
        }
        const restaurant = await tx.restaurant.findUnique({
          where: { id: input.restaurant_id },
          select: groupRestaurantSelect
        });
        if (!restaurant) throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found.');
        if (!restaurant.is_open) throw new ApiError(409, 'CLOSED', 'Restaurant is closed.');

        const expires_at = new Date(now.getTime() + limits.groupTtlSeconds * 1000);
        const created = await tx.groupOrderSession.create({
          data: {
            host_id: userId,
            restaurant_id: restaurant.id,
            name: input.name ?? null,
            status: 'OPEN',
            revision: 1,
            budget: input.budget ?? null,
            created_at: now,
            updated_at: now,
            expires_at,
            members: {
              create: {
                user_id: userId,
                role: 'HOST',
                status: 'ACTIVE',
                joined_at: now
              }
            }
          },
          include: groupDetailsInclude
        });
        return toGroupSnapshot(created, userId, limits.maxMembers, now);
      });
    },

    async listGroups(userId: string, rawQuery: unknown): Promise<{ groups: GroupSummary[] }> {
      const { limit } = listGroupsQuery.parse(rawQuery);
      const now = clock();
      const rows = await db.groupOrderSession.findMany({
        where: { members: { some: { user_id: userId, status: 'ACTIVE' } } },
        include: groupDetailsInclude,
        orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        take: limit
      });
      return { groups: rows.map(row => toGroupSummary(row, userId, limits.maxMembers, now)) };
    },

    async getGroup(userId: string, rawGroupId: unknown): Promise<GroupSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const now = clock();
      const group = await db.groupOrderSession.findUnique({
        where: { id },
        include: groupDetailsInclude
      });
      if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
      return toGroupSnapshot(group, userId, limits.maxMembers, now);
    },

    async issueInvitation(userId: string, rawGroupId: unknown, body: unknown): Promise<GroupInvitationIssued> {
      const id = groupIdSchema.parse(rawGroupId);
      issueInvitationInput.parse(body);
      return withGroupWrite(db, id, async tx => {
        const now = clock();
        const { group, caller } = await loadActiveMemberGroup(tx, id, userId);
        if (caller.role !== 'HOST' || group.host_id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Only the host can issue invitations.');
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Invitations can only be issued for open groups.');
        }

        // Rotate: revoke any previously active invitations atomically.
        await tx.groupInvitation.updateMany({
          where: { group_id: id, revoked_at: null, expires_at: { gt: now } },
          data: { revoked_at: now }
        });

        const ttlMs = Math.min(limits.invitationTtlSeconds * 1000, group.expires_at.getTime() - now.getTime());
        if (ttlMs <= 0) {
          await materializeExpiryIfNeeded(tx, group, now);
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }

        const credential = createCredential(Math.ceil(ttlMs / 1000), now);
        const expiresAt = new Date(Math.min(credential.data.expires_at.getTime(), group.expires_at.getTime()));
        const invitation = await tx.groupInvitation.create({
          data: {
            group_id: id,
            token_digest: credential.data.digest,
            created_at: now,
            expires_at: expiresAt
          }
        });
        await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } }
        });

        return {
          invitation: {
            id: invitation.id,
            group_id: id,
            created_at: invitation.created_at.toISOString(),
            expires_at: invitation.expires_at.toISOString(),
            share_path: `/groups/join#${credential.raw}`
          },
          token: credential.raw
        };
      });
    },

    async revokeInvitations(userId: string, rawGroupId: unknown, body: unknown): Promise<{ group_id: string; revision: number; revoked_count: number }> {
      const id = groupIdSchema.parse(rawGroupId);
      const input = revokeInvitationInput.parse(body);
      return withGroupWrite(db, id, async tx => {
        const now = clock();
        const { group, caller } = await loadActiveMemberGroup(tx, id, userId);
        if (caller.role !== 'HOST' || group.host_id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Only the host can revoke invitations.');
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }

        const result = await tx.groupInvitation.updateMany({
          where: {
            group_id: id,
            ...(input.invitation_id ? { id: input.invitation_id } : {}),
            revoked_at: null,
            expires_at: { gt: now }
          },
          data: { revoked_at: now }
        });

        let revision = group.revision;
        if (result.count > 0) {
          const updated = await tx.groupOrderSession.update({
            where: { id },
            data: { revision: { increment: 1 } },
            select: { revision: true }
          });
          revision = updated.revision;
        }
        return { group_id: id, revision, revoked_count: result.count };
      });
    },

    async joinGroup(userId: string, body: unknown): Promise<GroupSnapshot> {
      const { token } = joinGroupInput.parse(body);
      const tokenDigest = digest(token);

      // Unlocked lookup only resolves the group_id; all validation repeats under the group lock.
      const candidate = await db.groupInvitation.findUnique({
        where: { token_digest: tokenDigest },
        select: { group_id: true }
      });
      if (!candidate) throw invalidInvitation();

      const result = await withGroupWrite(db, candidate.group_id, async tx => {
        const now = clock();
        const invitation = await tx.groupInvitation.findUnique({
          where: { token_digest: tokenDigest },
          select: { id: true, group_id: true, expires_at: true, revoked_at: true }
        });
        if (!invitation || invitation.revoked_at !== null || invitation.expires_at <= now) {
          throw invalidInvitation();
        }

        const group = await tx.groupOrderSession.findUnique({
          where: { id: invitation.group_id },
          include: groupDetailsInclude
        });
        if (!group) throw invalidInvitation();
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw invalidInvitation();
        }
        if (group.status !== 'OPEN') throw invalidInvitation();

        const existing = await tx.groupMembership.findUnique({
          where: { group_id_user_id: { group_id: group.id, user_id: userId } }
        });

        if (existing?.status === 'ACTIVE') {
          return { snapshot: toGroupSnapshot(group, userId, limits.maxMembers, now), changed: false };
        }
        if (existing?.status === 'REMOVED') {
          throw new ApiError(403, 'FORBIDDEN', 'You were removed from this group.');
        }

        if (group.members.length >= limits.maxMembers) {
          throw new ApiError(409, 'GROUP_FULL', `This group has reached the maximum of ${limits.maxMembers} members.`);
        }

        if (existing?.status === 'LEFT') {
          await tx.groupMembership.update({
            where: { group_id_user_id: { group_id: group.id, user_id: userId } },
            data: { status: 'ACTIVE', joined_at: now, left_at: null }
          });
        } else {
          await tx.groupMembership.create({
            data: { group_id: group.id, user_id: userId, role: 'PARTICIPANT', status: 'ACTIVE', joined_at: now }
          });
        }

        const updated = await tx.groupOrderSession.update({
          where: { id: group.id },
          data: { revision: { increment: 1 } },
          include: groupDetailsInclude
        });
        return { snapshot: toGroupSnapshot(updated, userId, limits.maxMembers, now), changed: true };
      });
      if (result.changed) notifyGroupChanged(candidate.group_id);
      return result.snapshot;
    },

    async leaveGroup(userId: string, rawGroupId: unknown, body: unknown): Promise<{ group_id: string; status: 'LEFT'; revision: number }> {
      const id = groupIdSchema.parse(rawGroupId);
      emptyGroupActionInput.parse(body);
      const result = await withGroupWrite(db, id, async tx => {
        const now = clock();
        const { group, caller } = await loadActiveMemberGroup(tx, id, userId);
        if (caller.role === 'HOST') {
          throw new ApiError(409, 'HOST_CANNOT_LEAVE', 'The host cannot leave the group. Cancel the group instead.');
        }
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }

        await tx.groupCartItem.deleteMany({
          where: { group_id: id, user_id: userId }
        });
        await tx.groupMembership.update({
          where: { group_id_user_id: { group_id: id, user_id: userId } },
          data: { status: 'LEFT', left_at: now }
        });
        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          select: { revision: true }
        });
        return { group_id: id, status: 'LEFT' as const, revision: updated.revision };
      });
      notifyGroupChanged(id);
      return result;
    },

    async removeMember(userId: string, rawGroupId: unknown, rawMemberId: unknown, body: unknown): Promise<GroupSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const targetUserId = memberIdSchema.parse(rawMemberId);
      emptyGroupActionInput.parse(body);
      const result = await withGroupWrite(db, id, async tx => {
        const now = clock();
        const { group, caller } = await loadActiveMemberGroup(tx, id, userId);
        if (caller.role !== 'HOST' || group.host_id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Only the host can remove participants.');
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }
        if (targetUserId === userId) {
          throw new ApiError(409, 'INVALID_INPUT', 'The host cannot be removed from the group.');
        }

        const target = group.members.find(m => m.user_id === targetUserId);
        if (!target) throw new ApiError(404, 'NOT_FOUND', 'Member not found.');

        await tx.groupCartItem.deleteMany({
          where: { group_id: id, user_id: targetUserId }
        });
        await tx.groupMembership.update({
          where: { group_id_user_id: { group_id: id, user_id: targetUserId } },
          data: { status: 'REMOVED', left_at: now }
        });
        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          include: groupDetailsInclude
        });
        return toGroupSnapshot(updated, userId, limits.maxMembers, now);
      });
      notifyGroupChanged(id);
      return result;
    },

    async cancelGroup(userId: string, rawGroupId: unknown, body: unknown): Promise<GroupSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      emptyGroupActionInput.parse(body);
      const result = await withGroupWrite(db, id, async tx => {
        const now = clock();
        const { group, caller } = await loadActiveMemberGroup(tx, id, userId);
        if (caller.role !== 'HOST' || group.host_id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Only the host can cancel the group.');
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has already expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is already closed.');
        }

        await tx.groupInvitation.updateMany({
          where: { group_id: id, revoked_at: null, expires_at: { gt: now } },
          data: { revoked_at: now }
        });
        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { status: 'CANCELLED', revision: { increment: 1 } },
          include: groupDetailsInclude
        });
        return toGroupSnapshot(updated, userId, limits.maxMembers, now);
      });
      notifyGroupChanged(id);
      return result;
    }
  };
}
