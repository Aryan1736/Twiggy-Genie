import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Package, Search, Users } from 'lucide-react';
import type { GroupOrderSnapshot, GroupSummary } from '../../../../shared/group.ts';
import { ApiClientError, ordersApi } from '../../api/client';
import { loadOrderHistory, type OrderHistoryPosition } from '../../api/order-history';
import type { OrderStreamState } from '../../api/order-stream';
import { Badge, Button, Card, Input } from '../ui';
import { OrderTrackingCard } from './OrderTrackingCard';
import type { OrderDto } from '../../types/contracts';
import { formatFriendlyError, formatInr } from '../../utils/format';

export interface GroupOrderEntry {
  group: GroupSummary;
  order: GroupOrderSnapshot;
}

export interface OrdersViewProps {
  knownOrders: OrderDto[];
  groupOrders?: GroupOrderEntry[];
  groupOrdersLoading?: boolean;
  groupOrdersError?: string | null;
  currentUserId?: string;
  orderStreamStates?: Record<string, OrderStreamState>;
  refreshingOrderId: string | null;
  cancellingOrderId: string | null;
  onOrderLoaded: (order: OrderDto) => void;
  onHistoryOrders: (orders: OrderDto[]) => void;
  onRefreshGroupOrders?: () => void;
  onOpenGroup?: (groupId: string) => void;
  cancelDisabled: boolean;
  onRefreshOrder: (orderId: string) => void;
  onCancelOrder: (orderId: string) => void;
  onBackToChat: () => void;
  onAuthExpired: () => void;
}

type OrdersFilter = 'all' | 'personal' | 'group';

export function OrdersView({
  knownOrders,
  groupOrders = [],
  groupOrdersLoading = false,
  groupOrdersError = null,
  currentUserId,
  orderStreamStates = {},
  refreshingOrderId,
  cancellingOrderId,
  onOrderLoaded,
  onHistoryOrders,
  onRefreshGroupOrders,
  onOpenGroup,
  cancelDisabled,
  onRefreshOrder,
  onCancelOrder,
  onBackToChat,
  onAuthExpired,
}: OrdersViewProps) {
  const [filter, setFilter] = useState<OrdersFilter>('all');
  const [lookupId, setLookupId] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyComplete, setHistoryComplete] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const position = useRef<OrderHistoryPosition>({ listed: false, conversations: [] });
  const historyRequest = useRef<AbortController | null>(null);

  const loadHistory = useCallback(async () => {
    if (historyRequest.current && !historyRequest.current.signal.aborted) return;
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const complete = await loadOrderHistory(position.current, onHistoryOrders, controller.signal);
      if (!controller.signal.aborted) setHistoryComplete(complete);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiClientError && error.status === 401) onAuthExpired();
      else setHistoryError('Could not load more conversation orders. Please try again.');
    } finally {
      if (!controller.signal.aborted) {
        setHistoryLoading(false);
        historyRequest.current = null;
      }
    }
  }, [onAuthExpired, onHistoryOrders]);

  const onRefreshGroupOrdersRef = useRef(onRefreshGroupOrders);
  onRefreshGroupOrdersRef.current = onRefreshGroupOrders;

  useEffect(() => {
    void loadHistory();
    onRefreshGroupOrdersRef.current?.();
    return () => historyRequest.current?.abort();
  }, [loadHistory]);

  const groupOrderIds = useMemo(
    () => new Set(groupOrders.map((entry) => entry.order.id)),
    [groupOrders]
  );

  // Deduplicate: any order backed by a group order is rendered once as a Group order card.
  const personalOrders = useMemo(
    () => knownOrders.filter((order) => !groupOrderIds.has(order.id)),
    [groupOrderIds, knownOrders]
  );

  const unifiedEntries = useMemo(() => {
    const items: Array<
      | { kind: 'personal'; createdAt: number; order: OrderDto }
      | { kind: 'group'; createdAt: number; entry: GroupOrderEntry }
    > = [];
    if (filter !== 'group') {
      for (const order of personalOrders) {
        items.push({ kind: 'personal', createdAt: new Date(order.created_at).getTime(), order });
      }
    }
    if (filter !== 'personal') {
      for (const entry of groupOrders) {
        items.push({ kind: 'group', createdAt: new Date(entry.order.created_at).getTime(), entry });
      }
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }, [filter, groupOrders, personalOrders]);

  const handleLookup = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = lookupId.trim();
    if (!trimmed) {
      setLookupError('Enter an order UUID to look up.');
      return;
    }
    setLookupError(null);
    setLookupBusy(true);
    try {
      const order = await ordersApi.get(trimmed);
      onOrderLoaded(order);
      setLookupId('');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setLookupError(
        err instanceof ApiClientError
          ? err.status === 404
            ? 'No owned order was found with that ID.'
            : formatFriendlyError(err.code, err.message)
          : 'Could not look up that order right now.'
      );
    } finally {
      setLookupBusy(false);
    }
  };

  return (
    <div className="explore-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Package size={24} strokeWidth={2.2} />
          <h1 style={{ fontSize: '28px', fontWeight: 800 }}>Orders</h1>
        </div>
        <Button variant="secondary" size="sm" onClick={onBackToChat}>
          Back to Ask Genie
        </Button>
      </div>

      <p style={{ fontSize: '14px', color: 'var(--color-muted-ink)' }}>
        Shows personal orders from your Genie conversations, authorized group orders, and any owned
        order ID you look up below. All order stages and timings are simulated.
      </p>

      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }} role="tablist" aria-label="Filter orders">
        {(
          [
            ['all', `All (${personalOrders.length + groupOrders.length})`],
            ['personal', `Personal (${personalOrders.length})`],
            ['group', `Group (${groupOrders.length})`],
          ] as const
        ).map(([key, label]) => (
          <Button
            key={key}
            role="tab"
            aria-selected={filter === key}
            variant={filter === key ? 'haldi' : 'secondary'}
            size="sm"
            onClick={() => setFilter(key)}
          >
            {label}
          </Button>
        ))}
      </div>

      <Card variant="shadow">
        <form onSubmit={handleLookup} style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 260px' }}>
            <Input
              label="Look up by order ID"
              placeholder="Paste order UUID"
              value={lookupId}
              onChange={(e) => setLookupId(e.target.value)}
            />
          </div>
          <Button type="submit" variant="haldi" disabled={lookupBusy}>
            <Search size={16} strokeWidth={2.3} aria-hidden="true" />
            <span>{lookupBusy ? 'Checking…' : 'Track order'}</span>
          </Button>
        </form>

        {lookupError && (
          <div className="inline-banner inline-banner--error" role="alert" style={{ marginTop: '12px' }}>
            <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
            <span>{lookupError}</span>
          </div>
        )}
      </Card>

      {(historyLoading || groupOrdersLoading) && <p role="status">Looking for your orders…</p>}
      {historyError && <p role="alert">{historyError}</p>}
      {groupOrdersError && <p role="alert">{groupOrdersError}</p>}
      {!historyComplete && !historyLoading && (
        <div>
          <Button variant="secondary" size="sm" onClick={() => void loadHistory()}>
            {historyError ? 'Retry order history' : 'Load more conversation orders'}
          </Button>
        </div>
      )}
      {unifiedEntries.length === 0 && historyComplete && !groupOrdersLoading && (
        <Card variant="flat">
          <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--color-muted-ink)' }}>
            <Package size={32} strokeWidth={1.8} aria-hidden="true" style={{ marginBottom: '8px' }} />
            <p style={{ fontWeight: 700, color: 'var(--color-ink)' }}>
              {filter === 'group' ? 'No group orders placed yet' : filter === 'personal' ? 'No personal orders yet' : 'No orders tracked yet'}
            </p>
            <p style={{ fontSize: '14px', marginTop: '4px' }}>
              Place a simulated order through Genie, join a group order, or enter an owned order ID above to track it.
            </p>
          </div>
        </Card>
      )}
      {unifiedEntries.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {unifiedEntries.map((item) => {
            if (item.kind === 'personal') {
              const order = item.order;
              return (
                <OrderTrackingCard
                  key={`personal:${order.id}`}
                  order={order}
                  liveState={orderStreamStates[order.id]}
                  refreshing={refreshingOrderId === order.id}
                  cancelBusy={cancellingOrderId === order.id}
                  cancelDisabled={cancelDisabled}
                  onRefresh={onRefreshOrder}
                  onCancel={onCancelOrder}
                />
              );
            }
            const { group, order } = item.entry;
            const myShare = currentUserId
              ? order.contributions
                  .filter((c) => c.user_id === currentUserId)
                  .reduce((sum, c) => sum + c.line_total, 0)
              : null;
            const isTerminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
            const badgeTone =
              order.status === 'DELIVERED' ? 'mint' : order.status === 'CANCELLED' ? 'neutral' : 'haldi';
            const contributionMap = new Map<string, { label: string; total: number; items: string[] }>();
            for (const c of order.contributions) {
              const existing = contributionMap.get(c.user_id) ?? { label: c.display_label, total: 0, items: [] };
              existing.total += c.line_total;
              existing.items.push(`${c.quantity} × ${c.dish_name}`);
              contributionMap.set(c.user_id, existing);
            }
            return (
              <Card key={`group:${order.id}`} variant="shadow">
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <Users size={18} strokeWidth={2.3} aria-hidden="true" />
                      <strong style={{ fontFamily: 'var(--font-display)', fontSize: '18px' }}>
                        {order.restaurant_name}
                      </strong>
                      <Badge tone="haldi">Group order</Badge>
                      <Badge tone={group.my_role === 'HOST' ? 'mint' : 'neutral'}>
                        {group.my_role === 'HOST' ? 'Host' : 'Participant'}
                      </Badge>
                    </div>
                    <Badge tone={badgeTone}>{order.status.replaceAll('_', ' ')}</Badge>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '13px', color: 'var(--color-muted-ink)' }}>
                    {group.name && <span>Group: <strong>{group.name}</strong></span>}
                    <span>{order.city}</span>
                    {!isTerminal && <span>ETA {order.eta_minutes} min (sim)</span>}
                    {isTerminal && <span>Simulated delivery</span>}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '14px' }}>
                    {[...contributionMap.entries()].map(([uid, info]) => (
                      <div key={uid} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                        <span>
                          <strong>{uid === currentUserId ? `${info.label} (You)` : info.label}:</strong>{' '}
                          {info.items.join(', ')}
                        </span>
                        <span className="tabular-nums">{formatInr(info.total)}</span>
                      </div>
                    ))}
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '10px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--color-border-soft, rgba(36, 32, 28, 0.14))',
                    }}
                  >
                    <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '14px' }}>
                      {myShare !== null && (
                        <span>
                          Your share: <strong className="tabular-nums">{formatInr(myShare)}</strong>
                        </span>
                      )}
                      <span>
                        Group total: <strong className="tabular-nums">{formatInr(order.total)}</strong>
                      </span>
                    </div>
                    {onOpenGroup && (
                      <Button variant="secondary" size="sm" onClick={() => onOpenGroup(group.id)}>
                        Open group workspace
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
