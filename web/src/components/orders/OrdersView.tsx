import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Package, Search } from 'lucide-react';
import { ApiClientError, ordersApi } from '../../api/client';
import { loadOrderHistory, type OrderHistoryPosition } from '../../api/order-history';
import type { OrderStreamState } from '../../api/order-stream';
import { Button, Card, Input } from '../ui';
import { OrderTrackingCard } from './OrderTrackingCard';
import type { OrderDto } from '../../types/contracts';
import { formatFriendlyError } from '../../utils/format';

export interface OrdersViewProps {
  knownOrders: OrderDto[];
  orderStreamStates?: Record<string, OrderStreamState>;
  refreshingOrderId: string | null;
  cancellingOrderId: string | null;
  onOrderLoaded: (order: OrderDto) => void;
  onHistoryOrders: (orders: OrderDto[]) => void;
  cancelDisabled: boolean;
  onRefreshOrder: (orderId: string) => void;
  onCancelOrder: (orderId: string) => void;
  onBackToChat: () => void;
  onAuthExpired: () => void;
}

export function OrdersView({
  knownOrders,
  orderStreamStates = {},
  refreshingOrderId,
  cancellingOrderId,
  onOrderLoaded,
  onHistoryOrders,
  cancelDisabled,
  onRefreshOrder,
  onCancelOrder,
  onBackToChat,
  onAuthExpired,
}: OrdersViewProps) {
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

  useEffect(() => {
    void loadHistory();
    return () => historyRequest.current?.abort();
  }, [loadHistory]);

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
        Shows orders from retained Genie conversations and any owned order ID you look up below.
        All order stages and timings are simulated.
      </p>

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

      {historyLoading && <p role="status">Looking for orders in your conversations…</p>}
      {historyError && <p role="alert">{historyError}</p>}
      {!historyComplete && !historyLoading && (
        <div>
          <Button variant="secondary" size="sm" onClick={() => void loadHistory()}>
            {historyError ? 'Retry order history' : 'Load more conversation orders'}
          </Button>
        </div>
      )}
      {knownOrders.length === 0 && historyComplete && (
        <Card variant="flat">
          <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--color-muted-ink)' }}>
            <Package size={32} strokeWidth={1.8} aria-hidden="true" style={{ marginBottom: '8px' }} />
            <p style={{ fontWeight: 700, color: 'var(--color-ink)' }}>No orders tracked yet</p>
            <p style={{ fontSize: '14px', marginTop: '4px' }}>
              Place a simulated order through Genie or enter an owned order ID above to track it.
            </p>
          </div>
        </Card>
      )}
      {knownOrders.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {knownOrders.map((order) => (
            <OrderTrackingCard
              key={order.id}
              order={order}
              liveState={orderStreamStates[order.id]}
              refreshing={refreshingOrderId === order.id}
              cancelBusy={cancellingOrderId === order.id}
              cancelDisabled={cancelDisabled}
              onRefresh={onRefreshOrder}
              onCancel={onCancelOrder}
            />
          ))}
        </div>
      )}
    </div>
  );
}
