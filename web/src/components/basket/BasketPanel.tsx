import {
  AlertTriangle,
  ArrowRight,
  Minus,
  Plus,
  ShieldCheck,
  ShoppingBasket,
  Store,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { Badge, Button } from '../ui';
import type { CartDto } from '../../types/contracts';

export interface BasketPanelProps {
  cart: CartDto;
  savedBudget?: number;
  restaurantName?: string;
  busy?: boolean;
  reviewDisabled?: boolean;
  onUpdateQuantity: (dishId: string, nextQuantity: number) => void;
  onRemoveItem: (dishId: string) => void;
  onReviewOrder: () => void;
  onClearBasket?: () => void;
  onAskGenie?: () => void;
  showRibbon?: boolean;
}

export function BasketPanel({
  cart,
  savedBudget,
  restaurantName,
  busy = false,
  reviewDisabled = false,
  onUpdateQuantity,
  onRemoveItem,
  onReviewOrder,
  onClearBasket,
  onAskGenie,
  showRibbon = true,
}: BasketPanelProps) {
  const effectiveBudget = cart.budget ?? savedBudget;
  const hasBudget = effectiveBudget !== undefined;
  const isOverBudget = hasBudget && cart.total > effectiveBudget;
  const remaining = hasBudget ? effectiveBudget - cart.total : 0;
  const progressPct =
    hasBudget && effectiveBudget > 0
      ? Math.min(100, Math.round((cart.total / effectiveBudget) * 100))
      : cart.total > 0
        ? 100
        : 0;

  return (
    <div className="basket-container">
      {showRibbon && (
        <div className="basket-ribbon">
          <ShoppingBasket size={22} strokeWidth={2.3} aria-hidden="true" />
          <span>Your Basket</span>
        </div>
      )}

      <div className="basket-card">
        {cart.items.length === 0 ? (
          <div className="basket-empty">
            <ShoppingBasket size={36} strokeWidth={1.8} aria-hidden="true" />
            <p style={{ fontWeight: 700, color: 'var(--color-ink)', fontSize: '16px' }}>
              Your basket is empty
            </p>
            <p style={{ fontSize: '14px' }}>
              Ask Genie for a craving or add a suggested dish to start building your order.
            </p>
            {onAskGenie && (
              <Button variant="haldi" size="sm" onClick={onAskGenie}>
                Start a craving
              </Button>
            )}
          </div>
        ) : (
          <>
            {cart.restaurant_id && (
              <div className="basket-restaurant-label">
                <Store size={15} strokeWidth={2.2} aria-hidden="true" />
                <span>{cart.restaurant_name ?? restaurantName ?? `Restaurant ${cart.restaurant_id}`}</span>
                <span className="mono" style={{ fontSize: '11px', marginLeft: 'auto' }}>
                  {cart.restaurant_id}
                </span>
              </div>
            )}

            <div className="basket-items-list" aria-label="Basket items">
              {cart.items.map(({ dish, quantity, line_total }) => (
                <div className="basket-item" key={dish.id}>
                  <div className="basket-item-top">
                    <div style={{ minWidth: 0 }}>
                      <div className="basket-item-name">{dish.name}</div>
                      <div className="basket-item-unit tabular-nums">₹{dish.price} each</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <span className="basket-item-price tabular-nums">₹{line_total}</span>
                      <button
                        type="button"
                        className="basket-remove-btn"
                        disabled={busy}
                        onClick={() => onRemoveItem(dish.id)}
                        aria-label={`Remove ${dish.name}`}
                      >
                        <X size={16} strokeWidth={2.2} />
                      </button>
                    </div>
                  </div>

                  <div className="basket-item-controls">
                    <div className="qty-stepper" role="group" aria-label={`Quantity for ${dish.name}`}>
                      <button
                        type="button"
                        className="qty-btn"
                        disabled={busy}
                        aria-label={quantity === 1 ? `Remove ${dish.name}` : `Decrease quantity of ${dish.name}`}
                        onClick={() => onUpdateQuantity(dish.id, quantity - 1)}
                      >
                        {quantity === 1 ? (
                          <Trash2 size={14} strokeWidth={2.2} />
                        ) : (
                          <Minus size={14} strokeWidth={2.6} />
                        )}
                      </button>
                      <span className="qty-value tabular-nums" aria-live="polite">
                        {quantity}
                      </span>
                      <button
                        type="button"
                        className="qty-btn"
                        disabled={busy || quantity >= 99}
                        aria-label={`Increase quantity of ${dish.name}`}
                        onClick={() => onUpdateQuantity(dish.id, quantity + 1)}
                      >
                        <Plus size={14} strokeWidth={2.6} />
                      </button>
                    </div>

                    {cart.eta_minutes !== undefined && (
                      <span className="mono" style={{ fontSize: '12px', color: 'var(--color-muted-ink)' }}>
                        ~{cart.eta_minutes} min (sim)
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {onClearBasket && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '-6px' }}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={onClearBasket}
                  style={{ fontSize: '12.5px', color: 'var(--color-muted-ink)' }}
                >
                  Clear basket
                </Button>
              </div>
            )}

            {cart.warnings.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {cart.warnings.map((warning) => (
                  <Badge key={`${warning.code}-${warning.dish_id ?? 'cart'}`} tone="yellow">
                    <AlertTriangle size={14} strokeWidth={2.2} aria-hidden="true" />
                    <span style={{ whiteSpace: 'normal' }}>{warning.message}</span>
                  </Badge>
                ))}
              </div>
            )}

            <div className="basket-budget">
              <div className="basket-budget-row">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Wallet size={16} strokeWidth={2.1} aria-hidden="true" />
                  <span>{cart.budget !== undefined ? 'Cart budget' : 'Saved budget'}</span>
                </span>
                <span className="tabular-nums">
                  {hasBudget ? `₹${effectiveBudget}` : 'None set'}
                </span>
              </div>

              {hasBudget && (
                <>
                  <div
                    className="budget-bar-track"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={Math.max(effectiveBudget, 1)}
                    aria-valuenow={Math.min(cart.total, Math.max(effectiveBudget, 1))}
                    aria-label="Basket total relative to budget"
                  >
                    <div
                      className={`budget-bar-fill ${isOverBudget ? 'budget-bar-fill--over' : ''}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <div
                    className={`basket-budget-status tabular-nums ${
                      isOverBudget ? 'basket-budget-status--over' : ''
                    }`}
                  >
                    {isOverBudget
                      ? `₹${Math.abs(remaining)} over budget`
                      : `₹${remaining} remaining`}
                  </div>
                </>
              )}
            </div>

            <div className="basket-summary">
              <div className="basket-total-row">
                <span className="basket-total-label">Total</span>
                <span className="basket-total-value tabular-nums">₹{cart.total}</span>
              </div>
              <p style={{ fontSize: '12px', color: 'var(--color-muted-ink)' }}>
                Whole INR from catalogue prices. No delivery fees or taxes in this simulator.
              </p>
            </div>

            <Button variant="primary" fullWidth disabled={busy || reviewDisabled} onClick={onReviewOrder}>
              <span>Review order</span>
              <ArrowRight size={18} strokeWidth={2.4} aria-hidden="true" />
            </Button>

            <div className="basket-note">
              <ShieldCheck
                size={18}
                strokeWidth={2.2}
                aria-hidden="true"
                style={{ color: 'var(--color-success-ink)', flexShrink: 0, marginTop: '1px' }}
              />
              <span>You&apos;ll always approve before Genie places an order.</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
