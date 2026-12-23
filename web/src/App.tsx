import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Info, RefreshCw, Sparkles } from 'lucide-react';
import { chatId } from '../../shared/chat.ts';
import { genieMessage } from '../../shared/genie.ts';
import { ApiClientError, authApi, cartApi, genieApi, meApi, ordersApi } from './api/client';
import {
  isOrderUpdateNewer,
  OrderStreamManager,
  type OrderStreamState,
} from './api/order-stream';
import { groupApi } from './api/group-client';
import { GroupStreamManager } from './api/group-stream';
import type { GroupOrderSnapshot, GroupSummary } from '../../shared/group.ts';
import { mergeFrames, streamGenieMessage } from './api/sse';
import { AuthView } from './components/auth/AuthView';
import { GroupOrdersView } from './components/groups/GroupOrdersView';
import { PreferencesView } from './components/profile/PreferencesView';
import { ExploreView } from './components/explore/ExploreView';
import { OrdersView, type GroupOrderEntry } from './components/orders/OrdersView';
import {
  DeliveryCelebrationModal,
  OrderStatusToast,
  type CelebrationOrder,
  type OrderToastItem,
} from './components/orders/DeliveryCelebration';
import { BasketPanel } from './components/basket/BasketPanel';
import { ActiveChatView } from './components/chat/ActiveChatView';
import { ChatComposer } from './components/chat/ChatComposer';
import { WelcomeView } from './components/chat/WelcomeView';
import { AppHeader } from './components/layout/AppHeader';
import { MobileDrawer } from './components/layout/MobileDrawer';
import { Sidebar, type NavSection } from './components/layout/Sidebar';
import { BrandMark, Button, Card } from './components/ui';
import type {
  CartDto,
  ChatTurnDto,
  CheckoutPhase,
  ConversationSummaryDto,
  DishSuggestionDto,
  GenieContextDto,
  GenieMessageRequestDto,
  MeResponseDto,
  OrderDto,
  PreviewDisplayDto,
  ShoppingConstraintsDto,
} from './types/contracts';
import {
  accountInitialFromEmail,
  createEmptyCart,
  defaultDemoAddress,
  deriveConversationLabel,
  formatFriendlyError,
} from './utils/format';
import { buildTurnSpeechText } from './voice/speech';
import { useVoiceControls } from './voice/useVoiceControls';
import { parseInvitationFragment } from './utils/group-invite';

interface PendingSubmission {
  conversationId: string;
  payload: GenieMessageRequestDto;
}

function approvalReference(preview: PreviewDisplayDto | null, phase: CheckoutPhase, cart: CartDto) {
  if (!preview || cart.id !== preview.cart.id || cart.version !== preview.cart.version ||
      !(Date.parse(preview.expires_at) > Date.now()) ||
      phase !== (preview.approval_step === 2 ? 'AWAITING_SECOND' : 'AWAITING_FIRST')) return;
  return { preview_id: preview.preview_id, prompt_id: preview.prompt_id, stage: preview.approval_step };
}

const RECOVERY_MAX_ATTEMPTS = 5;

function pendingStorageKey(userId: string) {
  return `twiggy-pending-turn:${userId}`;
}

function readPendingSubmission(userId: string): PendingSubmission | null {
  try {
    const raw = sessionStorage.getItem(pendingStorageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingSubmission>;
    const conversation = chatId.safeParse(parsed?.conversationId);
    const payload = genieMessage.safeParse(parsed?.payload);
    if (conversation.success && payload.success) {
      return { conversationId: conversation.data, payload: payload.data };
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function writePendingSubmission(userId: string | null, value: PendingSubmission | null) {
  if (!userId) return;
  try {
    if (value) {
      sessionStorage.setItem(pendingStorageKey(userId), JSON.stringify(value));
    } else {
      sessionStorage.removeItem(pendingStorageKey(userId));
    }
  } catch {
    // Ignore storage write errors
  }
}

function readAckDeliveries(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`twiggy-ack-deliveries:${userId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeAckDeliveries(userId: string, ids: Set<string>) {
  try {
    localStorage.setItem(`twiggy-ack-deliveries:${userId}`, JSON.stringify([...ids].slice(-100)));
  } catch {
    // Storage may be unavailable.
  }
}

export function App() {
  const [authState, setAuthState] = useState<'loading' | 'signed_out' | 'signed_in'>('loading');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [me, setMe] = useState<MeResponseDto | null>(null);

  const [activeSection, setActiveSection] = useState<NavSection>('chat');
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(() => {
    const token = parseInvitationFragment(window.location.pathname, window.location.hash);
    if (window.location.pathname === '/groups/join' || window.location.pathname === '/groups/join/') {
      window.history.replaceState(null, '', '/');
    }
    return token;
  });
  const pendingInviteRef = useRef<string | null>(pendingInviteToken);
  pendingInviteRef.current = pendingInviteToken;
  const [menuOpen, setMenuOpen] = useState(false);
  const [basketOpen, setBasketOpen] = useState(false);

  const [conversations, setConversations] = useState<ConversationSummaryDto[]>([]);
  const [conversationLabels, setConversationLabels] = useState<Record<string, string>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [conversationsLoading, setConversationsLoading] = useState(false);

  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurnDto[]>([]);
  const [constraints, setConstraints] = useState<ShoppingConstraintsDto>({});
  const [checkoutPhase, setCheckoutPhase] = useState<CheckoutPhase>('NONE');
  const [activePreview, setActivePreview] = useState<PreviewDisplayDto | null>(null);
  const [recoveryPreviewId, setRecoveryPreviewId] = useState<string | undefined>(undefined);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [cart, setCart] = useState<CartDto>(createEmptyCart());
  const [cartReady, setCartReady] = useState(false);
  const [genieContext, setGenieContext] = useState<GenieContextDto | null>(null);
  const [profileBusy, setProfileBusy] = useState(false);
  const [restaurantNames, setRestaurantNames] = useState<Record<string, string>>({});
  const [knownOrdersById, setKnownOrdersById] = useState<Record<string, OrderDto>>({});
  const [groupOrders, setGroupOrders] = useState<GroupOrderEntry[]>([]);
  const [groupOrdersLoading, setGroupOrdersLoading] = useState(false);
  const [groupOrdersError, setGroupOrdersError] = useState<string | null>(null);
  const [initialGroupId, setInitialGroupId] = useState<string | null>(null);
  const [orderStreamStates, setOrderStreamStates] = useState<Record<string, OrderStreamState>>({});
  const [activeToast, setActiveToast] = useState<OrderToastItem | null>(null);
  const [deliveryQueue, setDeliveryQueue] = useState<CelebrationOrder[]>([]);
  const [ordersUnread, setOrdersUnread] = useState(false);
  const ackDeliveriesRef = useRef<Set<string>>(new Set());
  const shownOrderToastsRef = useRef<Set<string>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const prevOrderStatusRef = useRef<Map<string, OrderDto['status']>>(new Map());
  const groupStreamsRef = useRef<Map<string, GroupStreamManager>>(new Map());
  const groupOrdersSeqRef = useRef(0);
  const [refreshingOrderId, setRefreshingOrderId] = useState<string | null>(null);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(null);

  const [composerText, setComposerText] = useState('');
  const voice = useVoiceControls({
    onTranscriptChange: setComposerText,
  });
  const stopVoiceRef = useRef(voice.stopAll);
  stopVoiceRef.current = voice.stopAll;
  const resetSpokenRef = useRef(voice.resetSpokenHistory);
  resetSpokenRef.current = voice.resetSpokenHistory;
  const markTurnSeenRef = useRef(voice.markTurnSeen);
  markTurnSeenRef.current = voice.markTurnSeen;
  const [sending, setSending] = useState(false);
  const [pendingSubmission, setPendingSubmission] = useState<PendingSubmission | null>(null);
  const [canRetryPending, setCanRetryPending] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'warn' | 'error' | 'info'; message: string } | null>(null);

  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  const lastScrolledMessage = useRef<string | undefined>(undefined);
  const sessionRef = useRef<AbortController>(new AbortController());
  const activeConvRef = useRef<string | null>(null);
  const userIdRef = useRef<string | null>(null);
  const pendingRef = useRef<PendingSubmission | null>(null);
  const sendingRef = useRef(false);
  const profileBusyRef = useRef(false);
  const restoredPending = useRef<PendingSubmission | null>(null);
  const authChannel = useRef<BroadcastChannel | null>(null);
  const orderStreamRef = useRef<OrderStreamManager | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const cartRequest = useRef<AbortController | null>(null);
  const cartSeqRef = useRef(0);
  const cartVersionRef = useRef(0);
  const cartIdRef = useRef<string | null>(null);
  const contextRequest = useRef<AbortController | null>(null);
  const contextSeqRef = useRef(0);
  const contextFetchedAt = useRef(0);
  const contextCityRef = useRef<string | null>(null);
  const retryAfter = useRef(0);

  const setPendingPersisted = useCallback((value: PendingSubmission | null) => {
    pendingRef.current = value;
    setPendingSubmission(value);
    setCanRetryPending(false);
    if (!value) retryAfter.current = 0;
    writePendingSubmission(userIdRef.current, value);
  }, []);

  const resetUserScopedState = useCallback((expiredMessage?: string, clearPending = false) => {
    sessionRef.current.abort();
    orderStreamRef.current?.reset();
    stopVoiceRef.current();
    resetSpokenRef.current();
    if (clearPending) writePendingSubmission(userIdRef.current, null);
    pendingRef.current = null;
    restoredPending.current = null;
    activeConvRef.current = null;
    sendingRef.current = false;
    profileBusyRef.current = false;
    cartSeqRef.current++;
    cartVersionRef.current = 0;
    cartIdRef.current = null;
    ackDeliveriesRef.current = new Set();
    shownOrderToastsRef.current = new Set();
    prevOrderStatusRef.current = new Map();
    groupOrdersSeqRef.current++;
    for (const mgr of groupStreamsRef.current.values()) mgr.reset();
    groupStreamsRef.current.clear();
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setActiveToast(null);
    setDeliveryQueue([]);
    setOrdersUnread(false);
    setGroupOrders([]);
    setGroupOrdersLoading(false);
    setGroupOrdersError(null);
    setInitialGroupId(null);
    retryAfter.current = 0;
    setHistoryLoading(false);
    setConversationsLoading(false);
    setCartReady(false);
    setProfileBusy(false);
    setCanRetryPending(false);
    userIdRef.current = null;
    setMe(null);
    setAuthState('signed_out');
    setAuthNotice(expiredMessage ?? null);
    setConversations([]);
    setConversationLabels({});
    setNextCursor(null);
    setActiveConversationId(null);
    setTurns([]);
    setConstraints({});
    setCheckoutPhase('NONE');
    setActivePreview(null);
    setRecoveryPreviewId(undefined);
    setNextBefore(null);
    setCart(createEmptyCart());
    setGenieContext(null);
    contextSeqRef.current++;
    contextRequest.current?.abort();
    contextFetchedAt.current = 0;
    contextCityRef.current = null;
    setRestaurantNames({});
    setKnownOrdersById({});
    setOrderStreamStates({});
    setRefreshingOrderId(null);
    setCancellingOrderId(null);
    setComposerText('');
    setSending(false);
    setPendingSubmission(null);
    if (clearPending || expiredMessage !== undefined) {
      pendingInviteRef.current = null;
      setPendingInviteToken(null);
    }
    setNotice(null);
    setActiveSection('chat');
    setMenuOpen(false);
    setBasketOpen(false);
  }, []);

  const handleAuthExpired = useCallback(() => {
    resetUserScopedState('Your session has expired. Please sign in again.');
  }, [resetUserScopedState]);

  useEffect(() => {
    const channel = new BroadcastChannel('twiggy-session-change');
    authChannel.current = channel;
    channel.onmessage = () => {
      if (userIdRef.current) resetUserScopedState('Your session changed in another tab. Please sign in again.');
    };
    return () => {
      channel.close();
      authChannel.current = null;
    };
  }, [resetUserScopedState]);

  const processOrderLifecycle = useCallback((order: {
    id: string;
    status: OrderDto['status'];
    restaurant_name: string;
    total: number;
    items: { name: string; quantity: number }[];
    isGroupOrder?: boolean;
    groupId?: string;
  }) => {
    const uid = userIdRef.current;
    const prevStatus = prevOrderStatusRef.current.get(order.id);
    prevOrderStatusRef.current.set(order.id, order.status);

    if (prevStatus && prevStatus !== order.status) {
      if (order.status === 'PREPARING' || order.status === 'OUT_FOR_DELIVERY') {
        const toastKey = `${order.id}:${order.status}`;
        if (!shownOrderToastsRef.current.has(toastKey)) {
          shownOrderToastsRef.current.add(toastKey);
          setActiveToast({
            id: toastKey,
            orderId: order.id,
            groupId: order.groupId,
            isGroupOrder: order.isGroupOrder,
            status: order.status,
            restaurantName: order.restaurant_name,
          });
          if (order.status === 'OUT_FOR_DELIVERY') setOrdersUnread(true);
          if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
          toastTimerRef.current = window.setTimeout(() => {
            setActiveToast((curr) => (curr?.id === toastKey ? null : curr));
            toastTimerRef.current = null;
          }, 6000);
        }
      } else if (order.status === 'DELIVERED') {
        if (!ackDeliveriesRef.current.has(order.id)) {
          const entry: CelebrationOrder = {
            id: order.id,
            restaurant_name: order.restaurant_name,
            total: order.total,
            items: order.items,
            isGroupOrder: order.isGroupOrder,
            groupId: order.groupId,
          };
          setDeliveryQueue((q) => (q.some((o) => o.id === order.id) ? q : [...q, entry]));
          setOrdersUnread(true);
        }
      }
    } else if (!prevStatus && order.status === 'DELIVERED' && uid) {
      if (!ackDeliveriesRef.current.has(order.id)) {
        ackDeliveriesRef.current.add(order.id);
        writeAckDeliveries(uid, ackDeliveriesRef.current);
      }
    }
  }, []);

  const rememberOrders = useCallback((orders: OrderDto[]) => {
    if (orders.length === 0) return;
    for (const order of orders) {
      orderStreamRef.current?.notifyOrder(order);
      processOrderLifecycle({
        id: order.id,
        status: order.status,
        restaurant_name: order.restaurant_name,
        total: order.total,
        items: order.items,
      });
    }
    setKnownOrdersById((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const order of orders) {
        if (isOrderUpdateNewer(order, next[order.id])) {
          next[order.id] = order;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [processOrderLifecycle]);

  const refreshGroupOrders = useCallback(async () => {
    const session = sessionRef.current;
    const uid = userIdRef.current;
    if (!uid || session.signal.aborted) return;
    const seq = ++groupOrdersSeqRef.current;
    setGroupOrdersLoading(true);
    setGroupOrdersError(null);
    try {
      const { groups } = await groupApi.list(20, AbortSignal.any([session.signal, AbortSignal.timeout(10_000)]));
      if (session.signal.aborted || userIdRef.current !== uid || seq !== groupOrdersSeqRef.current) return;
      const placed: GroupSummary[] = groups.filter((g) => g.status === 'PLACED');
      const loaded = await Promise.all(
        placed.map(async (group): Promise<GroupOrderEntry | null> => {
          try {
            const order: GroupOrderSnapshot = await groupApi.getOrder(
              group.id,
              AbortSignal.any([session.signal, AbortSignal.timeout(10_000)])
            );
            return { group, order };
          } catch {
            return null;
          }
        })
      );
      if (session.signal.aborted || userIdRef.current !== uid || seq !== groupOrdersSeqRef.current) return;
      const entries = loaded.filter((x): x is GroupOrderEntry => x !== null);
      for (const { group, order } of entries) {
        processOrderLifecycle({
          id: order.id,
          status: order.status,
          restaurant_name: order.restaurant_name,
          total: order.total,
          items: order.items,
          isGroupOrder: true,
          groupId: group.id,
        });
      }
      setGroupOrders(entries);
    } catch (err) {
      if (session.signal.aborted || seq !== groupOrdersSeqRef.current) return;
      if (err instanceof ApiClientError && err.status === 401) {
        handleAuthExpired();
        return;
      }
      setGroupOrdersError('Could not load group orders right now.');
    } finally {
      if (!session.signal.aborted && seq === groupOrdersSeqRef.current) {
        setGroupOrdersLoading(false);
      }
    }
  }, [handleAuthExpired, processOrderLifecycle]);

  useEffect(() => {
    if (authState !== 'signed_in') {
      for (const mgr of groupStreamsRef.current.values()) mgr.reset();
      groupStreamsRef.current.clear();
      return;
    }
    // Bounded global SSE tracking for active non-terminal placed group orders (max 4 concurrent streams).
    const activePlaced = groupOrders
      .filter((entry) => entry.order.status !== 'DELIVERED' && entry.order.status !== 'CANCELLED')
      .slice(0, 4);
    const desiredIds = new Set(activePlaced.map((e) => e.group.id));
    for (const [gid, mgr] of groupStreamsRef.current.entries()) {
      if (!desiredIds.has(gid)) {
        mgr.reset();
        groupStreamsRef.current.delete(gid);
      }
    }
    for (const { group } of activePlaced) {
      if (groupStreamsRef.current.has(group.id)) continue;
      const mgr = new GroupStreamManager({
        onFrame: () => {
          const session = sessionRef.current;
          const uid = userIdRef.current;
          if (!uid || session.signal.aborted) return;
          void groupApi.getOrder(group.id, AbortSignal.any([session.signal, AbortSignal.timeout(10_000)]))
            .then((order) => {
              if (session.signal.aborted || userIdRef.current !== uid) return;
              processOrderLifecycle({
                id: order.id,
                status: order.status,
                restaurant_name: order.restaurant_name,
                total: order.total,
                items: order.items,
                isGroupOrder: true,
                groupId: group.id,
              });
              setGroupOrders((prev) =>
                prev.map((e) => (e.group.id === group.id ? { ...e, order } : e))
              );
            })
            .catch(() => undefined);
        },
        onStateChange: () => undefined,
        onAuthExpired: () => {
          if (!sessionRef.current.signal.aborted) handleAuthExpired();
        },
        onAccessRevoked: () => {
          const target = groupStreamsRef.current.get(group.id);
          target?.reset();
          groupStreamsRef.current.delete(group.id);
          setGroupOrders((prev) => prev.filter((e) => e.group.id !== group.id));
        },
      });
      groupStreamsRef.current.set(group.id, mgr);
      mgr.connect(group.id);
    }
  }, [authState, groupOrders, handleAuthExpired, processOrderLifecycle]);

  useEffect(() => () => {
    for (const mgr of groupStreamsRef.current.values()) mgr.reset();
    groupStreamsRef.current.clear();
  }, []);

  const acknowledgeDelivery = useCallback((orderId: string) => {
    const uid = userIdRef.current;
    ackDeliveriesRef.current.add(orderId);
    if (uid) writeAckDeliveries(uid, ackDeliveriesRef.current);
    setDeliveryQueue((q) => q.filter((o) => o.id !== orderId));
  }, []);

  useEffect(() => {
    const manager = new OrderStreamManager({
      onOrder: (order) => {
        if (!sessionRef.current.signal.aborted) {
          rememberOrders([order]);
        }
      },
      onStateChange: (orderId, state) => {
        if (sessionRef.current.signal.aborted && state !== 'idle') return;
        setOrderStreamStates((previous) => {
          if (state === 'idle') {
            if (!(orderId in previous)) return previous;
            const next = { ...previous };
            delete next[orderId];
            return next;
          }
          if (previous[orderId] === state) return previous;
          return { ...previous, [orderId]: state };
        });
      },
      onAuthExpired: () => {
        if (!sessionRef.current.signal.aborted) {
          handleAuthExpired();
        }
      },
    });
    orderStreamRef.current = manager;
    return () => {
      manager.reset();
      orderStreamRef.current = null;
    };
  }, [handleAuthExpired, rememberOrders]);

  const harvestTurnMetadata = useCallback((incomingTurns: ChatTurnDto[]) => {
    const foundNames: Record<string, string> = {};
    const foundOrders: OrderDto[] = [];
    for (const turn of incomingTurns) {
      for (const frame of turn.events) {
        if (frame.event.type === 'suggestions') {
          for (const dish of frame.event.dishes) {
            foundNames[dish.restaurant_id] = dish.restaurant_name;
          }
        } else if (frame.event.type === 'order') {
          foundNames[frame.event.order.restaurant_id] = frame.event.order.restaurant_name;
          foundOrders.push(frame.event.order);
        }
      }
    }
    if (Object.keys(foundNames).length > 0) {
      setRestaurantNames((prev) => ({ ...prev, ...foundNames }));
    }
    rememberOrders(foundOrders);
  }, [rememberOrders]);

  const applyAuthoritativeCart = useCallback((latest: CartDto) => {
    const sameCart = latest.id === cartIdRef.current;
    if (sameCart && latest.version < cartVersionRef.current) return;
    if (!sameCart && cartIdRef.current === null && latest.id === null && latest.version === 0) return;
    cartIdRef.current = latest.id;
    cartVersionRef.current = latest.version;
    setCart((prev) => {
      const preservedName = latest.restaurant_name
        ?? (latest.restaurant_id && latest.restaurant_id === prev.restaurant_id ? prev.restaurant_name : undefined);
      return preservedName ? { ...latest, restaurant_name: preservedName } : latest;
    });
    setCartReady(true);
  }, []);

  const refreshCart = useCallback(async () => {
    const session = sessionRef.current;
    cartRequest.current?.abort();
    const request = new AbortController();
    cartRequest.current = request;
    const seq = ++cartSeqRef.current;
    const signal = AbortSignal.any([session.signal, request.signal, AbortSignal.timeout(10_000)]);
    try {
      const latest = await cartApi.get(signal);
      if (signal.aborted || seq !== cartSeqRef.current) return;
      cartIdRef.current = latest.id;
      cartVersionRef.current = latest.version;
      setCart(latest);
      setCartReady(true);
      return latest;
    } catch (err) {
      if (session.signal.aborted || request.signal.aborted || seq !== cartSeqRef.current) return;
      setCartReady(false);
      if (err instanceof ApiClientError && err.status === 401) handleAuthExpired();
    }
  }, [handleAuthExpired]);

  const refreshContext = useCallback(async (expectedCity?: string) => {
    const session = sessionRef.current;
    const activeUserId = userIdRef.current;
    if (!activeUserId || session.signal.aborted) return;
    contextRequest.current?.abort();
    const request = new AbortController();
    contextRequest.current = request;
    const seq = ++contextSeqRef.current;
    const signal = AbortSignal.any([session.signal, request.signal, AbortSignal.timeout(6_000)]);
    try {
      const next = await genieApi.getContext(signal);
      if (signal.aborted || userIdRef.current !== activeUserId || seq !== contextSeqRef.current) return;
      if (expectedCity && next.city !== expectedCity) return;
      setGenieContext(next);
      contextFetchedAt.current = Date.now();
      contextCityRef.current = next.city;
    } catch (err) {
      if (session.signal.aborted || request.signal.aborted || seq !== contextSeqRef.current) return;
      if (err instanceof ApiClientError && err.status === 401) handleAuthExpired();
      // Optional weather/context failures must never block normal Genie usage.
    }
  }, [handleAuthExpired]);

  const loadConversations = useCallback(
    async (cursor?: string) => {
      listRequest.current?.abort();
      const request = new AbortController();
      listRequest.current = request;
      const signal = AbortSignal.any([sessionRef.current.signal, request.signal]);
      setConversationsLoading(true);
      try {
        const result = await genieApi.listConversations({ limit: 12, cursor },
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted) return;
        setConversations((prev) => {
          if (!cursor) return result.conversations;
          const byId = new Map(prev.map((c) => [c.id, c]));
          for (const item of result.conversations) byId.set(item.id, item);
          return [...byId.values()];
        });
        setNextCursor(result.next_cursor);
        return result.conversations;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ApiClientError && err.status === 401) {
          handleAuthExpired();
          return [];
        }
        setNotice({
          tone: 'error',
          message:
            err instanceof ApiClientError
              ? formatFriendlyError(err.code, err.message)
              : 'Could not load conversations.',
        });
        return [];
      } finally {
        if (!signal.aborted) setConversationsLoading(false);
      }
    },
    [handleAuthExpired]
  );

  const loadConversation = useCallback(
    async (id: string, before?: number) => {
      if (activeConvRef.current !== id) return;
      historyRequest.current?.abort();
      const request = new AbortController();
      historyRequest.current = request;
      const signal = AbortSignal.any([sessionRef.current.signal, request.signal]);
      setHistoryLoading(true);
      try {
        const history = await genieApi.getConversation(id, { limit: 20, before },
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted || activeConvRef.current !== id) return;

        if (before === undefined) {
          setConstraints(history.constraints);
          setCheckoutPhase(history.phase);
          setActivePreview(history.preview);
          setRecoveryPreviewId(history.recovery_preview_id);
        }
        setNextBefore(history.next_before);
        harvestTurnMetadata(history.turns);

        if (history.turns.length > 0) {
          for (const histTurn of history.turns) {
            if (histTurn.status === 'settled') {
              markTurnSeenRef.current(histTurn.message_id);
            }
          }
          const firstMsg = history.turns[0]?.message;
          setConversationLabels((prev) =>
            prev[id] && history.next_before ? prev : { ...prev, [id]: deriveConversationLabel(firstMsg, history.updated_at) }
          );
        }

        setTurns((prev) => {
          if (!before) return history.turns;
          const byMsgId = new Map<string, ChatTurnDto>();
          for (const t of [...history.turns, ...prev]) {
            byMsgId.set(t.message_id, t);
          }
          return [...byMsgId.values()].sort((a, b) => a.sequence - b.sequence);
        });
      } catch (err) {
        if (signal.aborted || activeConvRef.current !== id) return;
        if (!before) setActivePreview(null);
        if (err instanceof ApiClientError && err.status === 401) {
          handleAuthExpired();
          return;
        }
        setNotice({
          tone: 'error',
          message:
            err instanceof ApiClientError
              ? formatFriendlyError(err.code, err.message)
              : 'Could not load conversation history.',
        });
      } finally {
        if (!signal.aborted && activeConvRef.current === id) setHistoryLoading(false);
      }
    },
    [handleAuthExpired, harvestTurnMetadata]
  );

  const bootstrapSession = useCallback(async () => {
    sessionRef.current.abort();
    const session = new AbortController();
    sessionRef.current = session;
    setAuthState('loading');
    try {
      const meData = await meApi.get(session.signal);
      if (session.signal.aborted) return;
      userIdRef.current = meData.id;
      ackDeliveriesRef.current = readAckDeliveries(meData.id);
      try {
        for (const key of Object.keys(sessionStorage)) {
          if (key.startsWith('twiggy-ui-meta:')) sessionStorage.removeItem(key);
        }
      } catch {
        // Storage may be unavailable in this browser.
      }
      const savedPending = readPendingSubmission(meData.id);
      restoredPending.current = savedPending;
      setPendingPersisted(savedPending);
      setMe(meData);
      setAuthNotice(null);
      setAuthState('signed_in');
      if (pendingInviteRef.current) {
        setActiveSection('groups');
      }
      if (savedPending) {
        activeConvRef.current = savedPending.conversationId;
        setActiveConversationId(savedPending.conversationId);
        void loadConversation(savedPending.conversationId);
      }
      void refreshCart();
      void loadConversations();
      void refreshContext(meData.profile.city);
      void refreshGroupOrders();
    } catch (err) {
      if (session.signal.aborted) return;
      if (err instanceof ApiClientError && err.status === 401) {
        resetUserScopedState();
        return;
      }
      resetUserScopedState('Could not reach the backend server. Try signing in again.');
    }
  }, [loadConversation, loadConversations, refreshCart, refreshContext, refreshGroupOrders, resetUserScopedState, setPendingPersisted]);

  useEffect(() => {
    void bootstrapSession();
    const session = sessionRef.current;
    return () => session.abort();
  }, [bootstrapSession]);

  useEffect(() => {
    const refreshOnReturn = async () => {
      if (document.visibilityState !== 'visible' || !userIdRef.current || sendingRef.current || profileBusyRef.current) return;
      const signal = sessionRef.current.signal;
      try {
        const current = await meApi.get(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted || sendingRef.current || profileBusyRef.current) return;
        if (current.id !== userIdRef.current) {
          resetUserScopedState('Your session changed in another tab. Please sign in again.');
          return;
        }
        setMe((previous) => JSON.stringify(previous?.profile) === JSON.stringify(current.profile) ? previous : current);
        const id = activeConvRef.current;
        await Promise.all([refreshCart(), id ? loadConversation(id) : undefined]);
      } catch (error) {
        if (!signal.aborted && error instanceof ApiClientError && error.status === 401) handleAuthExpired();
      }
    };
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => document.removeEventListener('visibilitychange', refreshOnReturn);
  }, [handleAuthExpired, loadConversation, refreshCart, resetUserScopedState]);

  const latestTurn = turns.at(-1);
  useLayoutEffect(() => {
    const messageId = latestTurn?.message_id;
    if (activeSection !== 'chat' || !messageId) return;
    if (lastScrolledMessage.current !== messageId) followingLatest.current = true;
    lastScrolledMessage.current = messageId;
    const node = scrollAreaRef.current;
    if (node && followingLatest.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [activeSection, latestTurn]);

  const recoverTurnReceipt = useCallback(async (
    pending: PendingSubmission, signal: AbortSignal, firstDelay = 0,
  ): Promise<'settled' | 'absent' | 'pending'> => {
    let delay = firstDelay;
    const { conversationId, payload } = pending;
    for (let attempt = 0; attempt < RECOVERY_MAX_ATTEMPTS && !signal.aborted; attempt++) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(delay, 5) * 1000));
      if (signal.aborted) return 'pending';
      try {
        const response = await genieApi.getTurn(conversationId, payload.message_id,
          AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
        if (signal.aborted) return 'pending';
        if (response.turn.status === 'settled') {
          if (activeConvRef.current === conversationId) {
            setTurns((previous) => [...previous.filter((turn) => turn.message_id !== payload.message_id), {
              ...response.turn, events: mergeFrames([], response.turn.events),
            }].sort((a, b) => a.sequence - b.sequence));
            harvestTurnMetadata([response.turn]);
          }
          return 'settled';
        }
        delay = response.retryAfterSeconds ?? 2;
      } catch (err) {
        if (signal.aborted) return 'pending';
        if (err instanceof ApiClientError && err.status === 401) {
          handleAuthExpired();
          return 'pending';
        }
        if (err instanceof ApiClientError && err.status === 404) return 'absent';
        delay = 2;
      }
    }
    return 'pending';
  }, [handleAuthExpired, harvestTurnMetadata]);

  const settleSubmission = useCallback(async (conversationId: string, signal: AbortSignal) => {
    await Promise.all([refreshCart(), loadConversation(conversationId)]);
    if (signal.aborted) return;
    setPendingPersisted(null);
    void loadConversations();
  }, [loadConversation, loadConversations, refreshCart, setPendingPersisted]);

  const showRecoveryResult = useCallback(async (pending: PendingSubmission, signal: AbortSignal, delay = 0) => {
    const result = await recoverTurnReceipt(pending, signal, delay);
    if (signal.aborted) return;
    if (result === 'settled') {
      setNotice(null);
      await settleSubmission(pending.conversationId, signal);
    } else {
      setCanRetryPending(result === 'absent');
    }
  }, [recoverTurnReceipt, settleSubmission]);

  const submitMessage = useCallback(async (text: string, options?: {
    action?: GenieMessageRequestDto['action']; reuse?: PendingSubmission;
  }) => {
    const trimmed = text.trim();
    const signal = sessionRef.current.signal;
    if (!trimmed || !userIdRef.current || signal.aborted || sendingRef.current || profileBusyRef.current ||
        (pendingRef.current && options?.reuse !== pendingRef.current)) return;
    if (!options?.reuse && (!cartReady || historyLoading)) return;
    if (options?.reuse && Date.now() < retryAfter.current) {
      const seconds = Math.ceil((retryAfter.current - Date.now()) / 1000);
      setNotice({ tone: 'warn', message: `Please wait ${seconds} seconds before retrying this request.` });
      return;
    }

    sendingRef.current = true;
    stopVoiceRef.current();
    setSending(true);
    setNotice(null);
    setActiveSection('chat');
    let pending = options?.reuse;

    try {
      let conversationId = pending?.conversationId ?? activeConvRef.current;
      if (!conversationId) {
        const created = await genieApi.createConversation(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted) return;
        conversationId = created.id;
        setConversations((prev) => [
          { ...created, phase: 'NONE' }, ...prev.filter((c) => c.id !== created.id),
        ]);
      }
      if (activeConvRef.current !== conversationId) {
        historyRequest.current?.abort();
        setHistoryLoading(false);
        setTurns([]);
        setConstraints({});
        setNextBefore(null);
        setActivePreview(null);
        setRecoveryPreviewId(undefined);
        setCheckoutPhase('NONE');
        activeConvRef.current = conversationId;
        setActiveConversationId(conversationId);
      }
      const targetConvId = conversationId;
      const approvalText = trimmed.replace(/[.!]$/, '').trim();
      const typedConsent = !options?.action && /^(?:yes|confirm|place this order|no|reject|do not place the order)$/i.test(approvalText);
      const reference = typedConsent ? approvalReference(activePreview, checkoutPhase, cart) : undefined;
      const payload = pending?.payload ?? {
        message_id: crypto.randomUUID(), text: trimmed, ...(options?.action ? { action: options.action } : {}),
        ...(reference ? { reply_to: reference } : {}),
      };
      pending = { conversationId: targetConvId, payload };
      setPendingPersisted(pending);
      setConversationLabels((prev) => prev[targetConvId] ? prev : {
        ...prev, [targetConvId]: deriveConversationLabel(trimmed, new Date().toISOString()),
      });
      setTurns((prev) => prev.some((turn) => turn.message_id === payload.message_id) ? prev : [
        ...prev, {
          conversation_id: targetConvId, message_id: payload.message_id,
          sequence: (prev.at(-1)?.sequence ?? 0) + 1, message: payload.text, status: 'processing', events: [],
        },
      ]);
      if (!payload.action && !options?.reuse) setComposerText('');

      const result = await streamGenieMessage(targetConvId, payload, (frame) => {
        if (signal.aborted || activeConvRef.current !== targetConvId) return;
        // Replay is display data. Cart, phase and preview come from current REST snapshots after settlement.
        setTurns((prev) => prev.map((turn) => turn.message_id === payload.message_id ? {
          ...turn, status: frame.event.type === 'done' ? 'settled' : 'processing',
          events: mergeFrames(turn.events, [frame]),
        } : turn));
        if (frame.event.type === 'order') rememberOrders([frame.event.order]);
        if (frame.event.type === 'cart') {
          ++cartSeqRef.current;
          applyAuthoritativeCart(frame.event.cart);
        }
      }, AbortSignal.any([signal, AbortSignal.timeout(65_000)]));
      if (signal.aborted) return;
      if (result.receivedDone) await settleSubmission(targetConvId, signal);
      else await showRecoveryResult(pending, signal, 1);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiClientError && err.status === 401) {
        handleAuthExpired();
        return;
      }
      if (pending && err instanceof ApiClientError) {
        if (err.code === 'CHAT_BUSY' || err.status === 429) {
          retryAfter.current = Date.now() + (err.retryAfterSeconds ?? 2) * 1000;
        }
        if (err.status >= 400 && err.status < 500 && ![408, 429].includes(err.status) && err.code !== 'TURN_IN_PROGRESS') {
          // These JSON responses rejected this submission before producing a receipt.
          setPendingPersisted(null);
          await Promise.all([loadConversation(pending.conversationId), refreshCart()]);
          if (signal.aborted) return;
        }
      }
      if (pendingRef.current && pending) {
        setNotice({ tone: 'warn', message: 'Checking for the original receipt…' });
        await showRecoveryResult(pending, signal, err instanceof ApiClientError ? err.retryAfterSeconds ?? 1 : 1);
        if (!signal.aborted) setNotice(null);
      } else {
        setNotice({ tone: 'error', message: err instanceof ApiClientError
          ? formatFriendlyError(err.code, err.message) : 'Could not start a conversation. Please try again.' });
      }
    } finally {
      if (!signal.aborted) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [activePreview, applyAuthoritativeCart, cart, cartReady, checkoutPhase, handleAuthExpired, historyLoading, loadConversation, refreshCart, rememberOrders,
    setPendingPersisted, settleSubmission, showRecoveryResult]);

  const checkPending = useCallback(async (pending: PendingSubmission) => {
    const signal = sessionRef.current.signal;
    if (signal.aborted || sendingRef.current || pending !== pendingRef.current) return;
    sendingRef.current = true;
    stopVoiceRef.current();
    setSending(true);
    setCanRetryPending(false);
    if (activeConvRef.current !== pending.conversationId) {
      setActiveSection('chat');
      setTurns([]);
      setConstraints({});
      setCheckoutPhase('NONE');
      setActivePreview(null);
      setRecoveryPreviewId(undefined);
      setNextBefore(null);
      activeConvRef.current = pending.conversationId;
      setActiveConversationId(pending.conversationId);
      void loadConversation(pending.conversationId);
    }
    try {
      await showRecoveryResult(pending, signal);
    } finally {
      if (!signal.aborted) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [loadConversation, showRecoveryResult]);

  useEffect(() => {
    if (pendingSubmission && restoredPending.current === pendingSubmission) {
      restoredPending.current = null;
      void checkPending(pendingSubmission);
    }
  }, [checkPending, pendingSubmission]);

  const resetConversation = () => {
    stopVoiceRef.current();
    resetSpokenRef.current();
    historyRequest.current?.abort();
    setHistoryLoading(false);
    setActiveSection('chat');
    setTurns([]);
    setConstraints({});
    setCheckoutPhase('NONE');
    setActivePreview(null);
    setRecoveryPreviewId(undefined);
    setNextBefore(null);
    setNotice(null);
    setMenuOpen(false);
  };

  const handleNewCraving = () => {
    if (sendingRef.current) return;
    resetConversation();
    activeConvRef.current = null;
    setActiveConversationId(null);
    void refreshCart();
  };

  const handleSelectConversation = async (id: string) => {
    if (sendingRef.current) return;
    resetConversation();
    activeConvRef.current = id;
    setActiveConversationId(id);
    await Promise.all([loadConversation(id), refreshCart()]);
  };

  const handleAddSuggestion = (dish: DishSuggestionDto) => {
    setRestaurantNames((prev) => ({ ...prev, [dish.restaurant_id]: dish.restaurant_name }));
    void submitMessage(`Add 1 ${dish.name} to my basket.`, {
      action: {
        type: 'add',
        args: {
          dish_id: dish.id,
          restaurant_id: dish.restaurant_id,
          quantity: 1,
        },
      },
    });
  };

  const handleReviewOrder = () => {
    if (recoveryPreviewId) return;
    setBasketOpen(false);
    void submitMessage('Review my order.', { action: { type: 'preview' } });
  };

  const handleConfirmPreview = (preview: PreviewDisplayDto) => {
    submitConsent(preview, 'Confirm.');
  };

  const submitConsent = (preview: PreviewDisplayDto, text: 'Confirm.' | 'Reject.') => {
    const reference = approvalReference(activePreview, checkoutPhase, cart);
    if (!cartReady || reference?.prompt_id !== preview.prompt_id) return;
    void submitMessage(text, {
      action: { type: 'consent', ...reference },
    });
  };

  const handleRejectPreview = (preview: PreviewDisplayDto) => submitConsent(preview, 'Reject.');

  const handleRecoverPlacement = (previewId: string) => {
    void submitMessage('Recover my order.', {
      action: { type: 'recover', preview_id: previewId },
    });
  };

  const handleRefreshOrder = async (orderId: string) => {
    const signal = sessionRef.current.signal;
    setRefreshingOrderId(orderId);
    setNotice(null);
    try {
      const updated = await ordersApi.get(orderId, signal);
      if (!signal.aborted) {
        rememberOrders([updated]);
        if (orderStreamStates[orderId] === 'unavailable') {
          orderStreamRef.current?.reconnect(updated);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiClientError && err.status === 401) {
        handleAuthExpired();
        return;
      }
      setNotice({ tone: 'error', message: err instanceof ApiClientError
        ? formatFriendlyError(err.code, err.message) : 'Could not refresh order status.' });
    } finally {
      if (!signal.aborted) setRefreshingOrderId((current) => current === orderId ? null : current);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    if (sendingRef.current || pendingRef.current || profileBusyRef.current || !cartReady) return;
    const signal = sessionRef.current.signal;
    setCancellingOrderId(orderId);
    try {
      await submitMessage('Cancel order.', { action: { type: 'cancel', args: { order_id: orderId } } });
      if (!signal.aborted) await handleRefreshOrder(orderId);
    } finally {
      if (!signal.aborted) setCancellingOrderId(null);
    }
  };

  const handleUpdateQuantity = (dishId: string, quantity: number) => {
    const name = cart.items.find(({ dish }) => dish.id === dishId)?.dish.name;
    if (!name) return;
    setBasketOpen(false);
    void submitMessage(quantity === 0 ? `Remove ${name} from my basket.` : `Set ${name} quantity to ${quantity}.`, {
      action: { type: 'edit', args: { action: 'set_quantity', dish_id: dishId, quantity } },
    });
  };

  const handleClearBasket = () => {
    setBasketOpen(false);
    void submitMessage('Clear my basket.', { action: { type: 'edit', args: { action: 'clear' } } });
  };

  const handleLogout = async () => {
    const signal = sessionRef.current.signal;
    try {
      await authApi.logout(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      if (!signal.aborted) {
        authChannel.current?.postMessage('changed');
        resetUserScopedState(undefined, true);
      }
    } catch {
      if (!signal.aborted) setNotice({ tone: 'error', message: 'Could not sign out. Please try again.' });
    }
  };

  const viewSession = sessionRef.current;
  const expireViewSession = useCallback(() => {
    if (!viewSession.signal.aborted) handleAuthExpired();
  }, [handleAuthExpired, viewSession]);
  const rememberHistoryOrders = useCallback((orders: OrderDto[]) => {
    if (!viewSession.signal.aborted) rememberOrders(orders);
  }, [rememberOrders, viewSession]);

  const handleSaveProfile = async (patch: Parameters<typeof meApi.updateProfile>[0]) => {
    if (viewSession.signal.aborted || profileBusyRef.current || pendingRef.current || sendingRef.current) return;
    const signal = viewSession.signal;
    profileBusyRef.current = true;
    setProfileBusy(true);
    try {
      const { profile } = await meApi.updateProfile(patch, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      if (signal.aborted) return;
      setMe((prev) => (prev ? { ...prev, profile } : prev));
      setActivePreview(null);
      const id = activeConvRef.current;
      const cityChanged = profile.city !== contextCityRef.current;
      await Promise.all([
        refreshCart(),
        id ? loadConversation(id) : undefined,
        cityChanged ? refreshContext(profile.city) : undefined,
      ]);
    } finally {
      if (!signal.aborted) {
        profileBusyRef.current = false;
        setProfileBusy(false);
      }
    }
  };

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closeBasket = useCallback(() => setBasketOpen(false), []);
  const openMenu = () => { closeBasket(); setMenuOpen(true); };
  const openBasket = () => { closeMenu(); setBasketOpen(true); };
  const actionsDisabled = sending || Boolean(pendingSubmission) || historyLoading || profileBusy || !cartReady;

  const cartItemCount = useMemo(
    () => cart.items.reduce((sum, item) => sum + item.quantity, 0),
    [cart]
  );

  const sidebarItems = useMemo(
    () =>
      conversations.map((conv) => ({
        id: conv.id,
        label: conversationLabels[conv.id] ?? deriveConversationLabel(undefined, conv.updated_at),
      })),
    [conversations, conversationLabels]
  );

  const knownOrdersList = useMemo(
    () =>
      Object.values(knownOrdersById).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      ),
    [knownOrdersById]
  );

  const visibleOrdersForLiveTracking = useMemo(() => {
    if (authState !== 'signed_in') return [];
    if (activeSection === 'orders') {
      return knownOrdersList;
    }
    if (activeSection === 'chat') {
      const byId = new Map<string, OrderDto>();
      for (const turn of turns) {
        for (const frame of turn.events) {
          if (frame.event.type === 'order') {
            const id = frame.event.order.id;
            byId.set(id, knownOrdersById[id] ?? frame.event.order);
          }
        }
      }
      return [...byId.values()].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    }
    return [];
  }, [activeSection, authState, knownOrdersById, knownOrdersList, turns]);

  useEffect(() => {
    if (activeSection !== 'chat') {
      stopVoiceRef.current();
    }
  }, [activeSection]);

  const previousAutoReadRef = useRef(false);
  useEffect(() => {
    const justEnabled = voice.synthesis.autoRead && !previousAutoReadRef.current;
    previousAutoReadRef.current = voice.synthesis.autoRead;
    if (activeSection !== 'chat' || !voice.synthesis.autoRead || !latestTurn || latestTurn.status !== 'settled') {
      return;
    }
    if (justEnabled) {
      // Enabling Auto-read only speaks subsequent new responses, never the already-visible turn.
      markTurnSeenRef.current(latestTurn.message_id);
      return;
    }
    const speechText = buildTurnSpeechText(latestTurn, knownOrdersById);
    if (speechText) {
      voice.maybeAutoSpeak(latestTurn.message_id, speechText);
    }
  }, [activeSection, knownOrdersById, latestTurn, voice.maybeAutoSpeak, voice.synthesis.autoRead]);

  useEffect(() => {
    const manager = orderStreamRef.current;
    if (!manager) return;
    if (authState !== 'signed_in') {
      manager.reset();
      return;
    }
    // Keep active non-terminal orders streaming globally so lifecycle toasts and delivery celebration
    // fire even when the user navigates to Explore, another conversation, or Preferences.
    const merged = [...visibleOrdersForLiveTracking];
    for (const order of Object.values(knownOrdersById)) {
      if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED' && !merged.some((o) => o.id === order.id)) {
        merged.push(order);
      }
    }
    manager.sync(merged);
  }, [authState, knownOrdersById, visibleOrdersForLiveTracking]);

  const showingWelcome = activeSection === 'chat' && turns.length === 0 && !historyLoading;

  useEffect(() => {
    if (authState !== 'signed_in' || !showingWelcome || !me) return;
    const stale = Date.now() - contextFetchedAt.current > 10 * 60 * 1000;
    if (contextCityRef.current !== me.profile.city || stale) {
      void refreshContext(me.profile.city);
    }
  }, [authState, me, refreshContext, showingWelcome]);

  if (authState === 'loading') {
    return (
      <div className="boot-loading" role="status" aria-live="polite">
        <BrandMark />
        <p style={{ color: 'var(--color-muted-ink)', fontSize: '15px' }}>
          Checking your session…
        </p>
      </div>
    );
  }

  if (authState === 'signed_out' || !me) {
    return <AuthView initialNotice={authNotice} onAuthenticated={() => {
      authChannel.current?.postMessage('changed');
      return bootstrapSession();
    }} />;
  }

  const accountInitial = accountInitialFromEmail(me.email);

  const sidebarContent = (showMascot: boolean) => (
    <Sidebar
      activeSection={activeSection}
      activeConversationId={activeConversationId}
      conversations={sidebarItems}
      conversationsLoading={conversationsLoading}
      hasMoreConversations={Boolean(nextCursor)}
      profile={me.profile}
      switchingDisabled={sending}
      showMascot={showMascot}
      unreadOrders={ordersUnread}
      onNewCraving={handleNewCraving}
      onNavigate={(section) => {
        setActiveSection(section);
        if (section === 'orders') setOrdersUnread(false);
        setMenuOpen(false);
        setNotice(null);
      }}
      onSelectConversation={(id) => void handleSelectConversation(id)}
      onLoadMoreConversations={() => {
        if (nextCursor) void loadConversations(nextCursor);
      }}
    />
  );

  const basketContent = (showRibbon: boolean) => (
    <BasketPanel
      cart={cart}
      savedBudget={me.profile.budget}
      restaurantName={cart.restaurant_id ? restaurantNames[cart.restaurant_id] : undefined}
      busy={actionsDisabled}
      reviewDisabled={Boolean(recoveryPreviewId)}
      showRibbon={showRibbon}
      onUpdateQuantity={(dishId, qty) => void handleUpdateQuantity(dishId, qty)}
      onRemoveItem={(dishId) => handleUpdateQuantity(dishId, 0)}
      onClearBasket={() => void handleClearBasket()}
      onReviewOrder={handleReviewOrder}
      onAskGenie={() => {
        setBasketOpen(false);
        setActiveSection('chat');
      }}
    />
  );

  return (
    <div className="app-shell">
      <AppHeader
        city={me.profile.city}
        cartItemCount={cartItemCount}
        accountInitial={accountInitial}
        switchingDisabled={sending}
        onOpenMenu={openMenu}
        onOpenBasket={openBasket}
        onBrandClick={handleNewCraving}
        onOpenPreferences={() => setActiveSection('preferences')}
      />

      <div className="workspace-body">
        <aside className="sidebar-rail" aria-label="Sidebar navigation">
          {sidebarContent(true)}
        </aside>

        <main className="chat-column">
          {notice && (
            <div
              role={notice.tone === 'error' ? 'alert' : 'status'}
              aria-live="polite"
              className={`inline-banner ${
                notice.tone === 'error'
                  ? 'inline-banner--error'
                  : 'inline-banner--warn'
              }`}
              style={{
                borderRadius: 0,
                borderLeft: 'none',
                borderRight: 'none',
                borderTop: 'none',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                padding: '8px 16px',
                flexShrink: 0,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: '180px' }}>
                {notice.tone === 'error' ? (
                  <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                ) : (
                  <Info size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                )}
                <span>{notice.message}</span>
              </span>
              <span style={{ display: 'inline-flex', gap: '8px' }}>
                <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                  Dismiss
                </Button>
              </span>
            </div>
          )}

          {pendingSubmission && (
            <div className="inline-banner inline-banner--warn" style={{ flexShrink: 0, flexWrap: 'wrap' }}>
              <span role="status">{sending ? 'Waiting for the current message…' : canRetryPending
                ? 'The server has no receipt for this message. You can retry the original request.'
                : 'A message is awaiting a receipt. Check it before sending another.'}</span>
              <Button variant="haldi" size="sm" disabled={sending} onClick={() => void checkPending(pendingSubmission)}>
                <RefreshCw size={14} aria-hidden="true" /> Check receipt
              </Button>
              {canRetryPending && (
                <Button variant="secondary" size="sm" disabled={sending}
                  onClick={() => void submitMessage(pendingSubmission.payload.text, { reuse: pendingSubmission })}>
                  Retry original request
                </Button>
              )}
            </div>
          )}
          {!cartReady && !sending && (
            <div className="inline-banner inline-banner--warn" style={{ flexShrink: 0, flexWrap: 'wrap' }}>
              <span role="status">Check your current basket before making changes.</span>
              <Button variant="secondary" size="sm" onClick={() => void refreshCart()}>Refresh basket</Button>
            </div>
          )}

          <div className="chat-scroll-area" ref={scrollAreaRef} onScroll={(event) => {
            const node = event.currentTarget;
            followingLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
          }}>
            {activeSection === 'chat' && historyLoading && turns.length === 0 && (
              <div className="chat-inner" aria-label="Loading conversation">
                <div className="skeleton" style={{ height: '32px', width: '48%' }} />
                <div className="skeleton" style={{ height: '64px', width: '78%' }} />
                <div className="skeleton" style={{ height: '64px', width: '62%' }} />
              </div>
            )}

            {showingWelcome && (
              <WelcomeView
                disabled={actionsDisabled}
                context={genieContext}
                onSelectPrompt={(prompt) => void submitMessage(prompt)}
              />
            )}

            {activeSection === 'chat' && turns.length > 0 && (
              <ActiveChatView
                profile={me.profile}
                constraints={constraints}
                turns={turns}
                accountInitial={accountInitial}
                cart={cart}
                checkoutPhase={checkoutPhase}
                activePreview={activePreview}
                recoveryPreviewId={recoveryPreviewId}
                knownOrdersById={knownOrdersById}
                orderStreamStates={orderStreamStates}
                refreshingOrderId={refreshingOrderId}
                cancellingOrderId={cancellingOrderId}
                hasEarlierTurns={Boolean(nextBefore)}
                loadingEarlier={historyLoading}
                actionsDisabled={actionsDisabled}
                onLoadEarlier={() => {
                  if (activeConversationId && nextBefore) {
                    void loadConversation(activeConversationId, nextBefore);
                  }
                }}
                onEditPreferences={() => setActiveSection('preferences')}
                onAddSuggestion={handleAddSuggestion}
                onConfirmPreview={handleConfirmPreview}
                onRejectPreview={handleRejectPreview}
                onRequestFreshReview={handleReviewOrder}
                onClearBasket={handleClearBasket}
                onUseDemoAddress={() => handleSaveProfile({ address: defaultDemoAddress(me.profile.city) })}
                onRecoverPlacement={handleRecoverPlacement}
                onRefreshOrder={(id) => void handleRefreshOrder(id)}
                onCancelOrder={(id) => void handleCancelOrder(id)}
                synthesisSupported={voice.synthesis.supported}
                speakingKey={voice.synthesis.status === 'speaking' ? voice.synthesis.activeKey : null}
                onToggleSpeak={voice.toggleSpeak}
              />
            )}

            {activeSection === 'explore' && (
              <ExploreView
                profile={me.profile}
                cartBusy={actionsDisabled}
                onAddDish={(dish, restaurantName) => handleAddSuggestion({ ...dish, restaurant_name: restaurantName })}
                onAuthExpired={expireViewSession}
                onBackToChat={() => setActiveSection('chat')}
              />
            )}

            {activeSection === 'groups' && (
              <GroupOrdersView
                currentUserId={me.id}
                accountEmail={me.email}
                pendingInviteToken={pendingInviteToken}
                initialGroupId={initialGroupId}
                onClearInitialGroup={() => setInitialGroupId(null)}
                onClearInviteToken={() => setPendingInviteToken(null)}
                onAuthExpired={expireViewSession}
                onBackToChat={() => setActiveSection('chat')}
              />
            )}

            {activeSection === 'orders' && (
              <OrdersView
                knownOrders={knownOrdersList}
                groupOrders={groupOrders}
                groupOrdersLoading={groupOrdersLoading}
                groupOrdersError={groupOrdersError}
                currentUserId={me.id}
                orderStreamStates={orderStreamStates}
                refreshingOrderId={refreshingOrderId}
                cancellingOrderId={cancellingOrderId}
                onOrderLoaded={(order) => {
                  if (!viewSession.signal.aborted) rememberOrders([order]);
                }}
                onHistoryOrders={rememberHistoryOrders}
                onRefreshGroupOrders={refreshGroupOrders}
                onOpenGroup={(gid) => {
                  setInitialGroupId(gid);
                  setActiveSection('groups');
                }}
                cancelDisabled={actionsDisabled}
                onRefreshOrder={(id) => void handleRefreshOrder(id)}
                onCancelOrder={(id) => void handleCancelOrder(id)}
                onBackToChat={() => setActiveSection('chat')}
                onAuthExpired={expireViewSession}
              />
            )}

            {activeSection === 'preferences' && (
              <PreferencesView
                email={me.email}
                profile={me.profile}
                onSaveProfile={handleSaveProfile}
                saveDisabled={actionsDisabled}
                onLogout={handleLogout}
                onBackToChat={() => setActiveSection('chat')}
                onAuthExpired={expireViewSession}
              />
            )}

            {activeSection === 'about' && (
              <div className="secondary-panel">
                <Card variant="shadow">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <Sparkles size={24} strokeWidth={2.2} />
                      <h1 style={{ fontSize: '28px', fontWeight: 800 }}>About Twiggy Genie</h1>
                    </div>
                    <p style={{ color: 'var(--color-muted-ink)' }}>
                      Twiggy Genie connects your natural-language food requests to real backend
                      discovery, cart validation, MCP tool execution, explicit checkout consent,
                      and simulated order tracking. No real payments or deliveries occur.
                    </p>
                    <p style={{ fontSize: '14px', color: 'var(--color-muted-ink)' }}>
                      Allergen exclusions rely on catalogue labels only and cannot guarantee
                      absence of cross-contact. Mascot provenance is recorded in{' '}
                      <span className="mono">web/public/assets/PROVENANCE.md</span>.
                    </p>
                    <p style={{ fontSize: '14px', color: 'var(--color-muted-ink)' }}>
                      <strong>Voice input &amp; read-aloud:</strong> Supports English (India) and
                      Hindi (India) via browser-native speech APIs. Mixed-language Hinglish is
                      best-effort and depends on your browser. Speech recognition may process audio
                      through external browser or vendor services; browser-native does not mean
                      offline. Twiggy does not record or upload raw audio. Recognized speech enters
                      the editable composer and never submits automatically—giving you an
                      opportunity to edit before explicitly sending. HTTPS is required outside
                      localhost.
                    </p>
                    <div>
                      <Button variant="primary" onClick={() => setActiveSection('chat')}>
                        Back to Ask Genie
                      </Button>
                    </div>
                  </div>
                </Card>
              </div>
            )}
          </div>

          {activeSection === 'chat' && (
            <div className="composer-dock">
              {voice.synthesis.error && (
                <div className="composer-voice-error composer-voice-error--dock" role="alert">
                  <AlertCircle size={14} strokeWidth={2.2} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span>{voice.synthesis.error}</span>
                  <button
                    type="button"
                    className="composer-voice-dismiss"
                    onClick={voice.clearSynthesisError}
                  >
                    Dismiss
                  </button>
                </div>
              )}
              <ChatComposer
                value={composerText}
                disabled={actionsDisabled}
                placeholder={sending ? 'Genie is working on your request…' : 'Ask Genie anything…'}
                onChange={setComposerText}
                onSubmit={() => void submitMessage(composerText)}
                voice={{
                  locale: voice.locale,
                  onLocaleChange: voice.setLocale,
                  recognition: voice.recognition,
                  onStartListening: () => voice.startListening(composerText),
                  onStopListening: voice.stopListening,
                  onAbortListening: voice.abortListening,
                  onClearRecognitionError: voice.clearRecognitionError,
                  synthesisSupported: voice.synthesis.supported,
                  autoRead: voice.synthesis.autoRead,
                  onAutoReadChange: voice.setAutoRead,
                }}
              />
            </div>
          )}
        </main>

        <aside className="basket-rail" aria-label="Your basket">
          {basketContent(true)}
        </aside>
      </div>

      <MobileDrawer open={menuOpen} side="left" title="Menu" onClose={closeMenu}>
        {sidebarContent(false)}
      </MobileDrawer>

      <MobileDrawer
        open={basketOpen}
        side="right"
        title="Your Basket"
        onClose={closeBasket}
      >
        {basketContent(false)}
      </MobileDrawer>

      <OrderStatusToast
        toast={activeToast}
        onDismiss={() => setActiveToast(null)}
        onViewOrders={() => {
          const targetGroup = activeToast?.isGroupOrder ? activeToast.groupId : undefined;
          setActiveToast(null);
          setOrdersUnread(false);
          if (targetGroup) {
            setInitialGroupId(targetGroup);
            setActiveSection('groups');
          } else {
            setActiveSection('orders');
          }
        }}
      />

      <DeliveryCelebrationModal
        order={deliveryQueue[0] ?? null}
        onAcknowledge={acknowledgeDelivery}
        onViewOrder={(order) => {
          acknowledgeDelivery(order.id);
          setOrdersUnread(false);
          if (order.isGroupOrder && order.groupId) {
            setInitialGroupId(order.groupId);
            setActiveSection('groups');
          } else {
            setActiveSection('orders');
          }
        }}
      />
    </div>
  );
}

export default App;
