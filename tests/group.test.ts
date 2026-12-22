import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GROUP_NAME_MAX_LENGTH,
  MAX_GROUPS_LIST_LIMIT,
  addGroupBasketItemInput,
  clearGroupBasketInput,
  createGroupInput,
  deleteGroupBasketItemQuery,
  groupBasketSnapshot,
  groupCheckoutInput,
  groupInvitationIssued,
  groupPreviewInput,
  groupSnapshot,
  groupStreamFrame,
  invitationToken,
  joinGroupInput,
  listGroupsQuery,
  revokeInvitationInput,
  setGroupBasketItemInput
} from '../shared/group.ts';

test('createGroupInput accepts valid inputs and rejects extra/invalid fields', () => {
  const valid = createGroupInput.parse({ restaurant_id: 'R001', name: ' Friday Lunch ', budget: 1500 });
  assert.equal(valid.name, 'Friday Lunch');
  assert.equal(valid.budget, 1500);

  const minimal = createGroupInput.parse({ restaurant_id: 'R012' });
  assert.equal(minimal.name, undefined);
  assert.equal(minimal.budget, undefined);

  assert.throws(() => createGroupInput.parse({ restaurant_id: 'INVALID' }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', budget: -1 }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', budget: 10.5 }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', name: 'a'.repeat(GROUP_NAME_MAX_LENGTH + 1) }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', name: '   ' }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', host_id: '00000000-0000-4000-8000-000000000001' }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', user_id: '00000000-0000-4000-8000-000000000001' }));
  assert.throws(() => createGroupInput.parse({ restaurant_id: 'R001', role: 'HOST' }));
});

test('invitationToken enforces exact 43-char URL-safe 256-bit format', () => {
  const valid = 'A'.repeat(43);
  assert.equal(invitationToken.parse(valid), valid);
  assert.equal(joinGroupInput.parse({ token: valid }).token, valid);

  assert.throws(() => invitationToken.parse(''));
  assert.throws(() => invitationToken.parse('short'));
  assert.throws(() => invitationToken.parse('A'.repeat(42)));
  assert.throws(() => invitationToken.parse('A'.repeat(44)));
  assert.throws(() => invitationToken.parse('A'.repeat(200)));
  assert.throws(() => invitationToken.parse('A'.repeat(42) + '+'));
  assert.throws(() => invitationToken.parse('A'.repeat(42) + '/'));
  assert.throws(() => joinGroupInput.parse({ token: valid, user_id: '00000000-0000-4000-8000-000000000001' }));
});

test('listGroupsQuery and revokeInvitationInput enforce bounds and strictness', () => {
  assert.equal(listGroupsQuery.parse({}).limit, 20);
  assert.equal(listGroupsQuery.parse({ limit: '5' }).limit, 5);
  assert.throws(() => listGroupsQuery.parse({ limit: '0' }));
  assert.throws(() => listGroupsQuery.parse({ limit: String(MAX_GROUPS_LIST_LIMIT + 1) }));
  assert.throws(() => listGroupsQuery.parse({ host_id: 'abc' }));

  assert.deepEqual(revokeInvitationInput.parse({}), {});
  assert.throws(() => revokeInvitationInput.parse({ invitation_id: 'not-a-uuid' }));
  assert.throws(() => revokeInvitationInput.parse({ extra: true }));
});

test('groupSnapshot and groupInvitationIssued allowlists reject private fields', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Team Lunch',
    status: 'OPEN',
    revision: 1,
    budget: 2000,
    max_members: 10,
    member_count: 1,
    my_role: 'HOST',
    restaurant: {
      id: 'R001',
      name: 'Sample Kitchen',
      city: 'Bengaluru',
      cuisine: 'South Indian',
      rating: 4.5,
      price_band: 2,
      is_open: true
    },
    created_at: '2026-12-22T12:00:00.000Z',
    updated_at: '2026-12-22T12:00:00.000Z',
    expires_at: '2026-12-23T12:00:00.000Z',
    members: [{
      user_id: '22222222-2222-4222-8222-222222222222',
      display_name: 'Host',
      role: 'HOST',
      status: 'ACTIVE',
      joined_at: '2026-12-22T12:00:00.000Z'
    }]
  };

  assert.doesNotThrow(() => groupSnapshot.parse(base));
  assert.throws(() => groupSnapshot.parse({ ...base, token: 'A'.repeat(43) }));
  assert.throws(() => groupSnapshot.parse({ ...base, members: [{ ...base.members[0], email: 'a@b.test' }] }));
  assert.throws(() => groupSnapshot.parse({ ...base, members: [{ ...base.members[0], address: '123 St' }] }));

  assert.doesNotThrow(() => groupInvitationIssued.parse({
    invitation: {
      id: '33333333-3333-4333-8333-333333333333',
      group_id: base.id,
      created_at: base.created_at,
      expires_at: base.expires_at,
      share_path: '/groups/join#' + 'B'.repeat(43)
    },
    token: 'B'.repeat(43)
  }));
});

test('group basket input schemas reject spoofed ownership, prices and bad quantities', () => {
  assert.deepEqual(addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 2 }), { dish_id: 'D0001', quantity: 2 });
  assert.deepEqual(addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 1, expected_revision: 3 }), { dish_id: 'D0001', quantity: 1, expected_revision: 3 });

  assert.throws(() => addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 0 }));
  assert.throws(() => addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 100 }));
  assert.throws(() => addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 1, user_id: '00000000-0000-4000-8000-000000000001' }));
  assert.throws(() => addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 1, unit_price: 1 }));
  assert.throws(() => addGroupBasketItemInput.parse({ dish_id: 'D0001', quantity: 1, restaurant_id: 'R001' }));

  assert.deepEqual(setGroupBasketItemInput.parse({ quantity: 0 }), { quantity: 0 });
  assert.throws(() => setGroupBasketItemInput.parse({ quantity: -1 }));
  assert.throws(() => setGroupBasketItemInput.parse({ quantity: 100 }));
  assert.throws(() => setGroupBasketItemInput.parse({ quantity: 1, user_id: '00000000-0000-4000-8000-000000000001' }));

  assert.deepEqual(clearGroupBasketInput.parse({}), {});
  assert.throws(() => clearGroupBasketInput.parse({ all: true }));
  assert.equal(deleteGroupBasketItemQuery.parse({ expected_revision: '4' }).expected_revision, 4);
  assert.throws(() => deleteGroupBasketItemQuery.parse({ expected_revision: '0' }));
});

test('groupBasketSnapshot allowlist rejects leaked private profile fields', () => {
  const snap = {
    group_id: '11111111-1111-4111-8111-111111111111',
    status: 'OPEN',
    revision: 2,
    restaurant: {
      id: 'R001',
      name: 'Sample Kitchen',
      city: 'Bengaluru',
      cuisine: 'South Indian',
      rating: 4.5,
      price_band: 2,
      is_open: true
    },
    group_budget: 1000,
    remaining_group_budget: 700,
    total: 300,
    item_count: 1,
    checkout_ready: true,
    requires_attention: false,
    my_summary: {
      item_count: 1,
      subtotal: 300,
      budget: 500,
      remaining_budget: 200,
      eligible: true,
      warnings: []
    },
    member_totals: [{
      user_id: '22222222-2222-4222-8222-222222222222',
      display_name: 'Host',
      role: 'HOST',
      item_count: 1,
      subtotal: 300,
      eligible: true,
      is_me: true
    }],
    aggregated_items: [{
      dish_id: 'D0001',
      dish_name: 'Masala Dosa',
      unit_price: 150,
      total_quantity: 2,
      total_price: 300
    }],
    items: [{
      user_id: '22222222-2222-4222-8222-222222222222',
      display_name: 'Host',
      role: 'HOST',
      dish_id: 'D0001',
      dish_name: 'Masala Dosa',
      quantity: 2,
      unit_price: 150,
      line_total: 300,
      can_edit: true,
      eligible: true,
      issue_code: null,
      issue_message: null
    }],
    warnings: []
  };

  assert.doesNotThrow(() => groupBasketSnapshot.parse(snap));
  assert.throws(() => groupBasketSnapshot.parse({
    ...snap,
    member_totals: [{ ...snap.member_totals[0], budget: 500 }]
  }));
  assert.throws(() => groupBasketSnapshot.parse({
    ...snap,
    items: [{ ...snap.items[0], allergens: ['peanut'] }]
  }));
});

test('group checkout and SSE stream schemas reject invalid credentials and extra fields', () => {
  assert.deepEqual(groupPreviewInput.parse({}), {});
  assert.throws(() => groupPreviewInput.parse({ total: 1 }));
  assert.throws(() => groupPreviewInput.parse({ host_id: '00000000-0000-4000-8000-000000000001' }));

  const validCred = 'C'.repeat(43);
  assert.equal(groupCheckoutInput.parse({ confirmation_id: validCred }).confirmation_id, validCred);
  assert.throws(() => groupCheckoutInput.parse({ confirmation_id: 'short' }));
  assert.throws(() => groupCheckoutInput.parse({ confirmation_id: validCred, approval_step: 2 }));

  const frame = {
    id: '11111111-1111-4111-8111-111111111111:3:OPEN',
    group_id: '11111111-1111-4111-8111-111111111111',
    revision: 3,
    status: 'OPEN',
    event: { type: 'updated', at: '2026-12-22T12:00:00.000Z' }
  };
  assert.doesNotThrow(() => groupStreamFrame.parse(frame));
  assert.throws(() => groupStreamFrame.parse({ ...frame, address: 'secret' }));
  assert.throws(() => groupStreamFrame.parse({ ...frame, confirmation_id: validCred }));
});
