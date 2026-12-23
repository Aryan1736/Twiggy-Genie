import { useEffect, useRef } from 'react';
import { Bike, CheckCircle2, ChefHat, X } from 'lucide-react';
import { Badge, Button, Mascot } from '../ui';
import { formatInr } from '../../utils/format';

export interface OrderToastItem {
  id: string;
  orderId: string;
  groupId?: string;
  isGroupOrder?: boolean;
  status: 'PREPARING' | 'OUT_FOR_DELIVERY';
  restaurantName: string;
}

export interface OrderStatusToastProps {
  toast: OrderToastItem | null;
  onDismiss: () => void;
  onViewOrders: () => void;
}

export function OrderStatusToast({ toast, onDismiss, onViewOrders }: OrderStatusToastProps) {
  if (!toast) return null;
  const isOut = toast.status === 'OUT_FOR_DELIVERY';
  return (
    <div
      className={`order-toast ${isOut ? 'order-toast--out' : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className="order-toast-icon" aria-hidden="true">
        {isOut ? <Bike size={18} strokeWidth={2.3} /> : <ChefHat size={18} strokeWidth={2.3} />}
      </div>
      <div className="order-toast-body">
        <div className="order-toast-title">
          {toast.isGroupOrder ? 'Group order · ' : ''}
          {isOut ? 'Out for delivery!' : 'Preparing your food'}
        </div>
        <div className="order-toast-sub">
          {toast.restaurantName} · Simulated order
        </div>
      </div>
      <Button type="button" variant="secondary" size="sm" onClick={onViewOrders}>
        Track
      </Button>
      <button
        type="button"
        className="order-toast-close"
        aria-label="Dismiss order notification"
        onClick={onDismiss}
      >
        <X size={16} strokeWidth={2.4} aria-hidden="true" />
      </button>
    </div>
  );
}

const CONFETTI_PIECES = [
  { left: '8%', delay: '0ms', color: '#FF6326' },
  { left: '16%', delay: '90ms', color: '#FFD447' },
  { left: '24%', delay: '180ms', color: '#BDE8A1' },
  { left: '34%', delay: '60ms', color: '#24201C' },
  { left: '43%', delay: '140ms', color: '#FF6326' },
  { left: '52%', delay: '30ms', color: '#FFD447' },
  { left: '61%', delay: '160ms', color: '#BDE8A1' },
  { left: '70%', delay: '80ms', color: '#FF6326' },
  { left: '79%', delay: '120ms', color: '#FFD447' },
  { left: '88%', delay: '40ms', color: '#BDE8A1' },
];

export interface CelebrationOrder {
  id: string;
  restaurant_name: string;
  total: number;
  items: { name: string; quantity: number }[];
  isGroupOrder?: boolean;
  groupId?: string;
}

export interface DeliveryCelebrationModalProps {
  order: CelebrationOrder | null;
  onAcknowledge: (orderId: string) => void;
  onViewOrder: (order: CelebrationOrder) => void;
}

export function DeliveryCelebrationModal({
  order,
  onAcknowledge,
  onViewOrder,
}: DeliveryCelebrationModalProps) {
  const ackButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!order) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ackButtonRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onAcknowledge(order.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previousFocusRef.current?.focus?.();
    };
  }, [order, onAcknowledge]);

  if (!order) return null;

  const itemSummary = order.items.map((item) => `${item.quantity} × ${item.name}`).join(', ');

  return (
    <div
      className="delivery-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onAcknowledge(order.id);
      }}
    >
      <div
        className="delivery-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delivery-celebration-title"
      >
        <div className="delivery-confetti" aria-hidden="true">
          {CONFETTI_PIECES.map((piece, idx) => (
            <span
              key={idx}
              className="confetti-piece"
              style={{
                left: piece.left,
                animationDelay: piece.delay,
                backgroundColor: piece.color,
              }}
            />
          ))}
        </div>

        <button
          type="button"
          className="delivery-modal-close"
          aria-label="Close delivery notification"
          onClick={() => onAcknowledge(order.id)}
        >
          <X size={18} strokeWidth={2.4} aria-hidden="true" />
        </button>

        <div className="delivery-mascot-badge">
          <Mascot variant="hero" alt="Twiggy Genie celebrating delivery" />
        </div>

        <Badge tone="mint">
          <CheckCircle2 size={14} strokeWidth={2.4} aria-hidden="true" />
          <span>{order.isGroupOrder ? 'Group order delivered (simulated)' : 'Simulated delivery complete'}</span>
        </Badge>

        <h2 id="delivery-celebration-title" className="delivery-modal-title">
          {order.isGroupOrder ? 'Group food has arrived!' : 'Food has arrived!'}
        </h2>

        <div className="delivery-modal-summary">
          <div className="delivery-modal-restaurant">{order.restaurant_name}</div>
          <div className="delivery-modal-items">{itemSummary}</div>
          <div className="delivery-modal-total tabular-nums">Total: {formatInr(order.total)}</div>
        </div>

        <div className="delivery-modal-actions">
          <Button
            ref={ackButtonRef}
            type="button"
            variant="mint"
            onClick={() => onAcknowledge(order.id)}
          >
            Awesome, enjoy!
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => onViewOrder(order)}
          >
            {order.isGroupOrder ? 'Open group order' : 'View order details'}
          </Button>
        </div>
      </div>
    </div>
  );
}
