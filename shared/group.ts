import { z } from 'zod';
import { maxCartQuantity } from './commerce.ts';
import { budget, dishId, restaurantId } from './http.ts';

export const MAX_GROUP_MEMBERS = 10;
export const MAX_ACTIVE_GROUPS_PER_HOST = 3;
export const GROUP_TTL_SECONDS = 86_400;
export const INVITATION_TTL_SECONDS = 86_400;
export const GROUP_NAME_MAX_LENGTH = 80;
export const DEFAULT_GROUPS_LIST_LIMIT = 20;
export const MAX_GROUPS_LIST_LIMIT = 50;
export const MAX_GROUP_BASKET_ITEMS = 50;
export const MAX_MEMBER_BASKET_ITEMS = 20;

export const groupId = z.uuid();
export const memberId = z.uuid();
export const invitationId = z.uuid();
export const invitationToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const groupName = z.string().trim().min(1).max(GROUP_NAME_MAX_LENGTH);

export const groupStatus = z.enum(['OPEN', 'PLACED', 'CANCELLED', 'EXPIRED']);
export const groupMemberRole = z.enum(['HOST', 'PARTICIPANT']);
export const groupMemberStatus = z.enum(['ACTIVE', 'LEFT', 'REMOVED']);

export const createGroupInput = z.strictObject({
  restaurant_id: restaurantId,
  name: groupName.optional(),
  budget: budget.optional()
});

export const listGroupsQuery = z.strictObject({
  limit: z.union([z.number(), z.string().regex(/^\d{1,2}$/).transform(Number)])
    .pipe(z.number().int().min(1).max(MAX_GROUPS_LIST_LIMIT))
    .default(DEFAULT_GROUPS_LIST_LIMIT)
});

export const issueInvitationInput = z.strictObject({});

export const revokeInvitationInput = z.strictObject({
  invitation_id: invitationId.optional()
});

export const joinGroupInput = z.strictObject({
  token: invitationToken
});

export const emptyGroupActionInput = z.strictObject({});

export const groupRestaurantSummary = z.strictObject({
  id: restaurantId,
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  price_band: z.number().int(),
  is_open: z.boolean()
});

export const groupMemberSummary = z.strictObject({
  user_id: z.uuid(),
  display_name: z.string(),
  role: groupMemberRole,
  status: groupMemberStatus,
  joined_at: z.string()
});

export const groupSnapshot = z.strictObject({
  id: groupId,
  name: z.string().nullable(),
  status: groupStatus,
  revision: z.number().int().min(1),
  budget: z.number().int().min(0).nullable(),
  max_members: z.number().int().min(1),
  member_count: z.number().int().min(0),
  my_role: groupMemberRole,
  restaurant: groupRestaurantSummary,
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string(),
  members: z.array(groupMemberSummary)
});

export const groupSummary = z.strictObject({
  id: groupId,
  name: z.string().nullable(),
  status: groupStatus,
  revision: z.number().int().min(1),
  budget: z.number().int().min(0).nullable(),
  member_count: z.number().int().min(0),
  max_members: z.number().int().min(1),
  my_role: groupMemberRole,
  restaurant: groupRestaurantSummary,
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string()
});

export const groupInvitationIssued = z.strictObject({
  invitation: z.strictObject({
    id: invitationId,
    group_id: groupId,
    created_at: z.string(),
    expires_at: z.string(),
    share_path: z.string()
  }),
  token: invitationToken
});

export type CreateGroupInput = z.output<typeof createGroupInput>;
export type GroupStatus = z.output<typeof groupStatus>;
export type GroupMemberRole = z.output<typeof groupMemberRole>;
export type GroupMemberStatus = z.output<typeof groupMemberStatus>;
export type GroupRestaurantSummary = z.output<typeof groupRestaurantSummary>;
export type GroupMemberSummary = z.output<typeof groupMemberSummary>;
export type GroupSnapshot = z.output<typeof groupSnapshot>;
export type GroupSummary = z.output<typeof groupSummary>;
export type GroupInvitationIssued = z.output<typeof groupInvitationIssued>;

export const expectedRevision = z.number().int().min(1).max(2_147_483_647);

export const addGroupBasketItemInput = z.strictObject({
  dish_id: dishId,
  quantity: z.number().int().min(1).max(maxCartQuantity),
  expected_revision: expectedRevision.optional()
});

export const setGroupBasketItemInput = z.strictObject({
  quantity: z.number().int().min(0).max(maxCartQuantity),
  expected_revision: expectedRevision.optional()
});

export const clearGroupBasketInput = z.strictObject({
  expected_revision: expectedRevision.optional()
});

export const deleteGroupBasketItemQuery = z.strictObject({
  expected_revision: z.union([z.number(), z.string().regex(/^\d{1,10}$/).transform(Number)])
    .pipe(expectedRevision)
    .optional()
});

export const groupBasketIssueCode = z.enum([
  'CLOSED',
  'MENU_MISMATCH',
  'DIET_CONFLICT',
  'ALLERGEN_UNKNOWN',
  'ALLERGEN_CONFLICT',
  'BUDGET_EXCEEDED',
  'NEEDS_ATTENTION'
]);

export const groupBasketWarning = z.strictObject({
  code: groupBasketIssueCode,
  message: z.string(),
  dish_id: dishId.optional()
});

export const groupBasketContribution = z.strictObject({
  user_id: z.uuid(),
  display_name: z.string(),
  role: groupMemberRole,
  dish_id: dishId,
  dish_name: z.string(),
  quantity: z.number().int().min(1).max(maxCartQuantity),
  unit_price: z.number().int().min(0),
  line_total: z.number().int().min(0),
  can_edit: z.boolean(),
  eligible: z.boolean(),
  issue_code: groupBasketIssueCode.nullable(),
  issue_message: z.string().nullable()
});

export const groupBasketAggregateItem = z.strictObject({
  dish_id: dishId,
  dish_name: z.string(),
  unit_price: z.number().int().min(0),
  total_quantity: z.number().int().min(1),
  total_price: z.number().int().min(0)
});

export const groupBasketMemberTotal = z.strictObject({
  user_id: z.uuid(),
  display_name: z.string(),
  role: groupMemberRole,
  item_count: z.number().int().min(0),
  subtotal: z.number().int().min(0),
  eligible: z.boolean(),
  is_me: z.boolean()
});

export const groupBasketMySummary = z.strictObject({
  item_count: z.number().int().min(0),
  subtotal: z.number().int().min(0),
  budget: z.number().int().min(0).nullable(),
  remaining_budget: z.number().int().nullable(),
  eligible: z.boolean(),
  warnings: z.array(groupBasketWarning)
});

export const groupBasketSnapshot = z.strictObject({
  group_id: groupId,
  status: groupStatus,
  revision: z.number().int().min(1),
  restaurant: groupRestaurantSummary,
  group_budget: z.number().int().min(0).nullable(),
  remaining_group_budget: z.number().int().nullable(),
  total: z.number().int().min(0),
  item_count: z.number().int().min(0),
  checkout_ready: z.boolean(),
  requires_attention: z.boolean(),
  my_summary: groupBasketMySummary,
  member_totals: z.array(groupBasketMemberTotal),
  aggregated_items: z.array(groupBasketAggregateItem),
  items: z.array(groupBasketContribution),
  warnings: z.array(groupBasketWarning)
});

export type GroupBasketIssueCode = z.output<typeof groupBasketIssueCode>;
export type GroupBasketWarning = z.output<typeof groupBasketWarning>;
export type GroupBasketContribution = z.output<typeof groupBasketContribution>;
export type GroupBasketSnapshot = z.output<typeof groupBasketSnapshot>;

export const groupPreviewInput = z.strictObject({});

export const groupCheckoutInput = z.strictObject({
  confirmation_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});

export const groupOrderContributionDto = z.strictObject({
  user_id: z.uuid(),
  display_label: z.string(),
  dish_id: dishId,
  dish_name: z.string(),
  quantity: z.number().int().min(1).max(maxCartQuantity),
  unit_price: z.number().int().min(0),
  line_total: z.number().int().min(0)
});

export const groupPreviewSnapshot = z.strictObject({
  group_id: groupId,
  group_revision: z.number().int().min(1),
  restaurant: groupRestaurantSummary,
  address: z.string(),
  simulated: z.literal(true),
  total: z.number().int().min(0),
  group_budget: z.number().int().min(0).nullable(),
  eta_minutes: z.number().int().min(1),
  confirmation_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expires_at: z.string(),
  confirmations_required: z.union([z.literal(1), z.literal(2)]),
  approval_step: z.literal(1),
  contributions: z.array(groupOrderContributionDto)
});

export const groupConfirmationRequired = z.strictObject({
  status: z.literal('CONFIRMATION_REQUIRED'),
  group_id: groupId,
  confirmation_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  approval_step: z.literal(2),
  confirmations_required: z.literal(2),
  expires_at: z.string(),
  total: z.number().int().min(0)
});

export const groupOrderSnapshot = z.strictObject({
  id: z.uuid(),
  group_id: groupId,
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  simulated: z.literal(true),
  restaurant_id: restaurantId,
  restaurant_name: z.string(),
  city: z.string(),
  address: z.string().optional(),
  total: z.number().int().min(0),
  budget: z.number().int().min(0).nullable(),
  eta_minutes: z.number().int().min(1),
  created_at: z.string(),
  estimated_delivery_at: z.string(),
  cancelled_at: z.string().optional(),
  items: z.array(z.strictObject({
    dish_id: dishId,
    name: z.string(),
    quantity: z.number().int().min(1),
    unit_price: z.number().int().min(0),
    line_total: z.number().int().min(0)
  })),
  contributions: z.array(groupOrderContributionDto),
  events: z.array(z.strictObject({
    status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
    occurred_at: z.string()
  }))
});

export const groupStreamFrame = z.strictObject({
  id: z.string(),
  group_id: groupId,
  revision: z.number().int().min(1),
  status: groupStatus,
  order_status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']).optional(),
  event: z.strictObject({
    type: z.enum(['snapshot', 'updated']),
    at: z.string()
  })
});

export type GroupOrderContributionDto = z.output<typeof groupOrderContributionDto>;
export type GroupPreviewSnapshot = z.output<typeof groupPreviewSnapshot>;
export type GroupConfirmationRequired = z.output<typeof groupConfirmationRequired>;
export type GroupOrderSnapshot = z.output<typeof groupOrderSnapshot>;
export type GroupStreamFrame = z.output<typeof groupStreamFrame>;
