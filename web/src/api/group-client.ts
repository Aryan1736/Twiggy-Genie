import {
  groupBasketSnapshot,
  groupConfirmationRequired,
  groupInvitationIssued,
  groupOrderSnapshot,
  groupPreviewSnapshot,
  groupSnapshot,
  type GroupBasketSnapshot,
  type GroupConfirmationRequired,
  type GroupInvitationIssued,
  type GroupOrderSnapshot,
  type GroupPreviewSnapshot,
  type GroupSnapshot,
  type GroupSummary,
} from '../../../shared/group.ts';
import { CSRF_HEADER, CSRF_VALUE, parseApiError } from './client.ts';

export interface GroupMenuDishDto {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
  spice_level: number;
}

export interface GroupMenuResponseDto {
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    price_band: number;
    is_open: boolean;
  };
  dishes: GroupMenuDishDto[];
}

async function groupRequest<T>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers[CSRF_HEADER] = CSRF_VALUE;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (!response.ok) throw await parseApiError(response);
  return (await response.json()) as T;
}

const inFlightGroupLists = new Map<string, Promise<{ groups: GroupSummary[] }>>();

export const groupApi = {
  list(limit = 20, signal?: AbortSignal) {
    // Coalesce concurrent identical list requests (e.g. bootstrap + GroupOrdersView/OrdersView mount).
    // If a caller supplies an AbortSignal, only share when not already aborted.
    const key = `limit=${limit}`;
    if (!signal) {
      const existing = inFlightGroupLists.get(key);
      if (existing) return existing;
      const promise = groupRequest<{ groups: GroupSummary[] }>(`/api/groups?limit=${encodeURIComponent(String(limit))}`)
        .finally(() => {
          if (inFlightGroupLists.get(key) === promise) inFlightGroupLists.delete(key);
        });
      inFlightGroupLists.set(key, promise);
      return promise;
    }
    return groupRequest<{ groups: GroupSummary[] }>(`/api/groups?limit=${encodeURIComponent(String(limit))}`, { signal });
  },
  async create(
    input: { restaurant_id: string; name?: string; budget?: number },
    signal?: AbortSignal
  ): Promise<GroupSnapshot> {
    return groupSnapshot.parse(await groupRequest('/api/groups', { method: 'POST', body: input, signal }));
  },
  async get(groupId: string, signal?: AbortSignal): Promise<GroupSnapshot> {
    return groupSnapshot.parse(await groupRequest(`/api/groups/${encodeURIComponent(groupId)}`, { signal }));
  },
  async issueInvitation(groupId: string, signal?: AbortSignal): Promise<GroupInvitationIssued> {
    return groupInvitationIssued.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/invitations`, {
        method: 'POST',
        body: {},
        signal,
      })
    );
  },
  revokeInvitations(groupId: string, signal?: AbortSignal) {
    return groupRequest<{ group_id: string; revision: number; revoked_count: number }>(
      `/api/groups/${encodeURIComponent(groupId)}/invitations/revoke`,
      { method: 'POST', body: {}, signal }
    );
  },
  async join(token: string, signal?: AbortSignal): Promise<GroupSnapshot> {
    return groupSnapshot.parse(
      await groupRequest('/api/groups/join', { method: 'POST', body: { token }, signal })
    );
  },
  leave(groupId: string, signal?: AbortSignal) {
    return groupRequest<{ group_id: string; status: 'LEFT'; revision: number }>(
      `/api/groups/${encodeURIComponent(groupId)}/leave`,
      { method: 'POST', body: {}, signal }
    );
  },
  async removeMember(groupId: string, memberId: string, signal?: AbortSignal): Promise<GroupSnapshot> {
    return groupSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/remove`, {
        method: 'POST',
        body: {},
        signal,
      })
    );
  },
  async cancel(groupId: string, signal?: AbortSignal): Promise<GroupSnapshot> {
    return groupSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/cancel`, {
        method: 'POST',
        body: {},
        signal,
      })
    );
  },
  getMenu(groupId: string, signal?: AbortSignal) {
    return groupRequest<GroupMenuResponseDto>(`/api/groups/${encodeURIComponent(groupId)}/menu`, { signal });
  },
  async getBasket(groupId: string, signal?: AbortSignal): Promise<GroupBasketSnapshot> {
    return groupBasketSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/basket`, { signal })
    );
  },
  async addItem(
    groupId: string,
    input: { dish_id: string; quantity: number; expected_revision?: number },
    signal?: AbortSignal
  ): Promise<GroupBasketSnapshot> {
    return groupBasketSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/basket/items`, {
        method: 'POST',
        body: input,
        signal,
      })
    );
  },
  async setItemQuantity(
    groupId: string,
    dishId: string,
    input: { quantity: number; expected_revision?: number },
    signal?: AbortSignal
  ): Promise<GroupBasketSnapshot> {
    return groupBasketSnapshot.parse(
      await groupRequest(
        `/api/groups/${encodeURIComponent(groupId)}/basket/items/${encodeURIComponent(dishId)}`,
        { method: 'PATCH', body: input, signal }
      )
    );
  },
  async removeItem(
    groupId: string,
    dishId: string,
    expectedRevision?: number,
    signal?: AbortSignal
  ): Promise<GroupBasketSnapshot> {
    const qs = expectedRevision !== undefined ? `?expected_revision=${encodeURIComponent(String(expectedRevision))}` : '';
    return groupBasketSnapshot.parse(
      await groupRequest(
        `/api/groups/${encodeURIComponent(groupId)}/basket/items/${encodeURIComponent(dishId)}${qs}`,
        { method: 'DELETE', signal }
      )
    );
  },
  async clearOwnItems(
    groupId: string,
    expectedRevision?: number,
    signal?: AbortSignal
  ): Promise<GroupBasketSnapshot> {
    return groupBasketSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/basket/clear`, {
        method: 'POST',
        body: expectedRevision !== undefined ? { expected_revision: expectedRevision } : {},
        signal,
      })
    );
  },
  async preview(groupId: string, signal?: AbortSignal): Promise<GroupPreviewSnapshot> {
    return groupPreviewSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/preview`, {
        method: 'POST',
        body: {},
        signal,
      })
    );
  },
  async checkout(
    groupId: string,
    confirmationId: string,
    signal?: AbortSignal
  ): Promise<
    | { kind: 'placed'; order: GroupOrderSnapshot }
    | { kind: 'challenge'; challenge: GroupConfirmationRequired }
  > {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/checkout`, {
      method: 'POST',
      headers: { [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ confirmation_id: confirmationId }),
      signal,
    });
    if (!response.ok) throw await parseApiError(response);
    const data = (await response.json()) as unknown;
    if (response.status === 202) {
      return { kind: 'challenge', challenge: groupConfirmationRequired.parse(data) };
    }
    return { kind: 'placed', order: groupOrderSnapshot.parse(data) };
  },
  async getOrder(groupId: string, signal?: AbortSignal): Promise<GroupOrderSnapshot> {
    return groupOrderSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/order`, { signal })
    );
  },
  async cancelOrder(groupId: string, signal?: AbortSignal): Promise<GroupOrderSnapshot> {
    return groupOrderSnapshot.parse(
      await groupRequest(`/api/groups/${encodeURIComponent(groupId)}/order/cancel`, {
        method: 'POST',
        signal,
      })
    );
  },
};
