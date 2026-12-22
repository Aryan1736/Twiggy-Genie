import {
  CheckCircle2,
  Clock,
  MapPin,
  Package,
  RefreshCw,
  Store,
  XCircle,
} from 'lucide-react';
import { Badge, Button } from '../ui';
import type { OrderDto, OrderStatus } from '../../types/contracts';

const ACTIVE_STAGES: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const CANCELLABLE_STATUSES = new Set<OrderStatus>(['PLACED', 'ACCEPTED', 'PREPARING']);

function stageLabel(status: OrderStatus): string {
  switch (status) {
    case 'PLACED':
      return 'Order placed';
    case 'ACCEPTED':
      return 'Restaurant accepted';
    case 'PREPARING':
      return 'Preparing your food';
    case 'OUT_FOR_DELIVERY':
      return 'Out for delivery';
    case 'DELIVERED':
      return 'Delivered';
    case 'CANCELLED':
      return 'Cancelled';
  }
}

function headlineForStatus(status: OrderStatus): string {
  switch (status) {
    case 'DELIVERED':
      return 'Order delivered';
    case 'CANCELLED':
      return 'Order cancelled';
    default:
      return 'Good food incoming!';
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

export interface OrderTrackingCardProps {
  order: OrderDto;
  refreshing?: boolean;
  cancelBusy?: boolean;
  cancelDisabled?: boolean;
  onRefresh?: (orderId: string) => void;
  onCancel?: (orderId: string) => void;
}

export function OrderTrackingCard({
  order,
  refreshing = false,
  cancelBusy = false,
  cancelDisabled = false,
  onRefresh,
  onCancel,
}: OrderTrackingCardProps) {
  const eventTimeByStatus = new Map(order.events.map((e) => [e.status, e.occurred_at]));
  const currentIdx = ACTIVE_STAGES.indexOf(order.status);
  const canCancel = CANCELLABLE_STATUSES.has(order.status) && Boolean(onCancel);
  const isCancelled = order.status === 'CANCELLED';

  return (
    <section className="order-card" aria-label={`Order ${order.id} status`}>
      <div className="order-header">
        <div>
          <h3 className="order-title">{headlineForStatus(order.status)}</h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13.5px', color: 'var(--color-muted-ink)', marginTop: '3px' }}>
            <Store size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>{order.restaurant_name}</span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <Badge tone={isCancelled ? 'danger' : order.status === 'DELIVERED' ? 'mint' : 'haldi'}>
            <Package size={13} strokeWidth={2.2} aria-hidden="true" />
            <span>{stageLabel(order.status)}</span>
          </Badge>
          <Badge tone="yellow">Simulated</Badge>
        </div>
      </div>

      <ol className="order-timeline" aria-label="Order lifecycle timeline">
        {ACTIVE_STAGES.map((stage, idx) => {
          const timestamp = eventTimeByStatus.get(stage);
          const isReached = timestamp !== undefined;
          const isCurrent = !isCancelled && stage === order.status;
          const isDone = isReached && (!isCurrent || stage === 'DELIVERED');
          if (isCancelled && !isReached && idx > 0) return null;

          return (
            <li
              key={stage}
              className={`order-stage ${
                isCurrent ? 'order-stage--active' : isDone ? 'order-stage--done' : ''
              }`}
            >
              <span className="order-stage-dot" aria-hidden="true">
                {isDone || isCurrent ? (
                  <CheckCircle2 size={14} strokeWidth={2.5} />
                ) : (
                  <Clock size={12} strokeWidth={2.1} />
                )}
              </span>
              <span>{stageLabel(stage)}</span>
              {timestamp && <span className="order-stage-time tabular-nums">{formatTime(timestamp)}</span>}
            </li>
          );
        })}

        {isCancelled && (
          <li className="order-stage order-stage--cancelled">
            <span className="order-stage-dot" aria-hidden="true">
              <XCircle size={14} strokeWidth={2.5} />
            </span>
            <span>Order cancelled</span>
            <span className="order-stage-time tabular-nums">
              {formatTime(order.cancelled_at ?? eventTimeByStatus.get('CANCELLED') ?? order.created_at)}
            </span>
          </li>
        )}
      </ol>

      <ul className="approval-items" aria-label="Ordered items">
        {order.items.map((item) => (
          <li className="approval-item-row" key={`${order.id}-${item.dish_id}`}>
            <span>
              <strong className="tabular-nums">{item.quantity}×</strong> {item.name}
            </span>
            <span className="tabular-nums" style={{ fontWeight: 700 }}>
              ₹{item.line_total}
            </span>
          </li>
        ))}
      </ul>

      <div className="basket-total-row">
        <span className="basket-total-label">Total</span>
        <span className="basket-total-value tabular-nums">₹{order.total}</span>
      </div>

      <div className="approval-meta-grid">
        <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: '6px' }}>
          <MapPin size={14} strokeWidth={2.1} aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{order.address}</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <Clock size={14} strokeWidth={2.1} aria-hidden="true" />
          <span className="tabular-nums">Estimated delivery: ~{order.eta_minutes} min (simulated)</span>
        </span>
        <span className="mono" style={{ fontSize: '12px', overflowWrap: 'anywhere' }}>
          Order ID: {order.id}
        </span>
        {currentIdx >= 3 && !isCancelled && (
          <span style={{ fontSize: '12.5px' }}>
            Cancellation is no longer available after dispatch.
          </span>
        )}
      </div>

      <div className="approval-actions">
        {onRefresh && (
          <Button
            variant="secondary"
            size="sm"
            disabled={refreshing}
            onClick={() => onRefresh(order.id)}
          >
            <RefreshCw size={15} strokeWidth={2.2} aria-hidden="true" />
            <span>{refreshing ? 'Refreshing…' : 'Refresh status'}</span>
          </Button>
        )}

        {canCancel && onCancel && (
          <Button
            variant="secondary"
            size="sm"
            disabled={cancelBusy || cancelDisabled}
            onClick={() => onCancel(order.id)}
            style={{ color: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}
          >
            <XCircle size={15} strokeWidth={2.2} aria-hidden="true" />
            <span>{cancelBusy ? 'Cancelling…' : 'Cancel order'}</span>
          </Button>
        )}
      </div>
    </section>
  );
}
