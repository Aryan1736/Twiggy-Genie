import { MapPin, Menu, ShoppingBasket } from 'lucide-react';
import { BrandMark, Button } from '../ui';
import type { CatalogueCity } from '../../types/contracts';

export interface AppHeaderProps {
  city: CatalogueCity;
  cartItemCount: number;
  accountInitial: string;
  switchingDisabled?: boolean;
  onOpenMenu: () => void;
  onOpenBasket: () => void;
  onBrandClick: () => void;
  onOpenPreferences: () => void;
}

export function AppHeader({
  city,
  cartItemCount,
  accountInitial,
  switchingDisabled = false,
  onOpenMenu,
  onOpenBasket,
  onBrandClick,
  onOpenPreferences,
}: AppHeaderProps) {
  return (
    <header className="app-header">
      <div className="header-left">
        <Button
          variant="ghost"
          iconOnly
          className="mobile-menu-btn"
          aria-label="Open navigation menu"
          onClick={onOpenMenu}
        >
          <Menu size={22} strokeWidth={2.2} />
        </Button>

        <button
          type="button"
          onClick={onBrandClick}
          disabled={switchingDisabled}
          aria-label="twiggy genie. home"
          style={{
            background: 'none',
            border: 'none',
            padding: '4px 2px',
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          <BrandMark />
        </button>

        <span className="header-tagline-sticker">Your food genie</span>
      </div>

      <div className="header-right">
        <button
          type="button"
          className="location-pill"
          onClick={onOpenPreferences}
          aria-label={`Saved city: ${city}. Click to view preferences.`}
        >
          <MapPin size={16} strokeWidth={2.2} aria-hidden="true" />
          <span>{city}</span>
        </button>

        <Button
          variant="mint"
          className="mobile-basket-btn"
          aria-label={`Open basket, ${cartItemCount} ${cartItemCount === 1 ? 'item' : 'items'}`}
          onClick={onOpenBasket}
          style={{ padding: '0 12px', gap: '6px' }}
        >
          <ShoppingBasket size={18} strokeWidth={2.2} aria-hidden="true" />
          <span className="tabular-nums" style={{ fontWeight: 800, fontSize: '14px' }}>
            {cartItemCount}
          </span>
        </Button>

        <button
          type="button"
          className="account-avatar-btn"
          onClick={onOpenPreferences}
          aria-label="Account and preferences"
          title="Account & preferences"
        >
          {accountInitial}
        </button>
      </div>
    </header>
  );
}
