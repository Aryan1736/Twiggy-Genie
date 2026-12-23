import type {
  ApiErrorEnvelope,
  CartDto,
  ChatTurnDto,
  ConversationCreatedDto,
  ConversationHistoryDto,
  ConversationListDto,
  DiscoveryFiltersDto,
  MeResponseDto,
  OrderDto,
  ProfileDto,
  ProfileInputDto,
  ProfilePatchDto,
  RestaurantMenuResponseDto,
  RestaurantSearchResponseDto,
} from '../types/contracts.ts';
import { chatTurn, conversationHistory } from '../../../shared/chat.ts';
import { genieContextResponse } from '../../../shared/context.ts';
import type { GenieContextDto } from '../types/contracts.ts';

export const CSRF_HEADER = 'X-Twiggy-CSRF';
export const CSRF_VALUE = '1';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function parseRetryAfter(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const parsed = Number.parseInt(headerValue, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export async function parseApiError(response: Response): Promise<ApiClientError> {
  const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
  try {
    const body = (await response.json()) as Partial<ApiErrorEnvelope>;
    if (body?.error && typeof body.error.code === 'string' && typeof body.error.message === 'string') {
      return new ApiClientError(
        response.status,
        body.error.code,
        body.error.message,
        body.error.details,
        retryAfter
      );
    }
  } catch {
    // Non-JSON error body
  }
  return new ApiClientError(
    response.status,
    response.status === 401 ? 'UNAUTHENTICATED' : 'REQUEST_FAILED',
    `Request failed with status ${response.status}.`,
    undefined,
    retryAfter
  );
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};

  if (method !== 'GET') {
    headers[CSRF_HEADER] = CSRF_VALUE;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  if (!response.ok) {
    throw await parseApiError(response);
  }

  if (response.status === 204 || response.status === 201 && response.headers.get('content-length') === '0') {
    return undefined as T;
  }

  const text = await response.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

export const authApi = {
  signup(input: { email: string; password: string; profile: ProfileInputDto }) {
    return request<void>('/api/auth/signup', { method: 'POST', body: input });
  },
  login(input: { email: string; password: string }) {
    return request<void>('/api/auth/login', { method: 'POST', body: input });
  },
  demo() {
    return request<void>('/api/auth/demo', { method: 'POST', body: {} });
  },
  logout(signal?: AbortSignal) {
    return request<void>('/api/auth/logout', { method: 'POST', signal });
  },
};

export const meApi = {
  get(signal?: AbortSignal) {
    return request<MeResponseDto>('/api/me', { signal });
  },
  updateProfile(patch: ProfilePatchDto, signal?: AbortSignal) {
    return request<{ profile: ProfileDto }>('/api/me/profile', {
      method: 'PATCH',
      body: patch,
      signal,
    });
  },
};

export const cartApi = {
  get(signal?: AbortSignal) {
    return request<CartDto>('/api/cart', { signal });
  },
};

export const genieApi = {
  async getContext(signal?: AbortSignal): Promise<GenieContextDto> {
    return genieContextResponse.parse(await request<unknown>('/api/genie/context', { signal }));
  },
  createConversation(signal?: AbortSignal) {
    return request<ConversationCreatedDto>('/api/genie/conversations', {
      method: 'POST',
      body: {},
      signal,
    });
  },
  listConversations(params?: { limit?: number; cursor?: string }, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.cursor) query.set('cursor', params.cursor);
    const qs = query.toString();
    return request<ConversationListDto>(`/api/genie/conversations${qs ? `?${qs}` : ''}`, {
      signal,
    });
  },
  async getConversation(
    id: string,
    params?: { limit?: number; before?: number },
    signal?: AbortSignal
  ): Promise<ConversationHistoryDto> {
    const query = new URLSearchParams();
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.before) query.set('before', String(params.before));
    const qs = query.toString();
    const history = conversationHistory.parse(await request<unknown>(
      `/api/genie/conversations/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`,
      { signal }
    ));
    if (history.id !== id) throw new Error('Unexpected conversation in history response.');
    return history;
  },
  async getTurn(
    conversationId: string,
    messageId: string,
    signal?: AbortSignal
  ): Promise<{ turn: ChatTurnDto; retryAfterSeconds?: number }> {
    const response = await fetch(
      `/api/genie/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'GET',
        credentials: 'same-origin',
        signal,
      }
    );
    if (!response.ok) {
      throw await parseApiError(response);
    }
    const turn = chatTurn.parse(await response.json());
    if (turn.conversation_id !== conversationId || turn.message_id !== messageId) {
      throw new Error('Unexpected turn in receipt response.');
    }
    return {
      turn,
      retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
    };
  },
};

export const exploreApi = {
  searchRestaurants(filters: DiscoveryFiltersDto = {}, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (filters.query?.trim()) query.set('query', filters.query.trim());
    if (filters.cuisine?.trim()) query.set('cuisine', filters.cuisine.trim());
    if (filters.max_price !== undefined) query.set('max_price', String(filters.max_price));
    if (filters.min_rating !== undefined) query.set('min_rating', String(filters.min_rating));
    if (filters.max_eta_minutes !== undefined) {
      query.set('max_eta_minutes', String(filters.max_eta_minutes));
    }
    if (filters.min_spice !== undefined) query.set('min_spice', String(filters.min_spice));
    if (filters.page !== undefined) query.set('page', String(filters.page));
    if (filters.limit !== undefined) query.set('limit', String(filters.limit));
    const qs = query.toString();
    return request<RestaurantSearchResponseDto>(`/api/restaurants${qs ? `?${qs}` : ''}`, {
      signal,
    });
  },
  getMenu(restaurantId: string, filters: Omit<DiscoveryFiltersDto, 'page' | 'limit'> = {}, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (filters.query?.trim()) query.set('query', filters.query.trim());
    if (filters.cuisine?.trim()) query.set('cuisine', filters.cuisine.trim());
    if (filters.max_price !== undefined) query.set('max_price', String(filters.max_price));
    if (filters.min_rating !== undefined) query.set('min_rating', String(filters.min_rating));
    if (filters.max_eta_minutes !== undefined) {
      query.set('max_eta_minutes', String(filters.max_eta_minutes));
    }
    if (filters.min_spice !== undefined) query.set('min_spice', String(filters.min_spice));
    const qs = query.toString();
    return request<RestaurantMenuResponseDto>(
      `/api/restaurants/${encodeURIComponent(restaurantId)}/menu${qs ? `?${qs}` : ''}`,
      { signal }
    );
  },
};

export const ordersApi = {
  get(orderId: string, signal?: AbortSignal) {
    return request<OrderDto>(`/api/orders/${encodeURIComponent(orderId)}`, { signal });
  },
};
