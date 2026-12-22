import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Clock,
  Compass,
  Flame,
  MapPin,
  Plus,
  Search,
  Star,
  Store,
} from 'lucide-react';
import { ApiClientError, exploreApi } from '../../api/client';
import { Badge, Button, Card, Input } from '../ui';
import type {
  DiscoveryFiltersDto,
  DishDto,
  ProfileDto,
  RestaurantMenuResponseDto,
  RestaurantSearchItemDto,
} from '../../types/contracts';
import { formatAllergen, formatDiet, formatFriendlyError } from '../../utils/format';

export interface ExploreViewProps {
  profile: ProfileDto;
  cartBusy: boolean;
  onAddDish: (dish: DishDto, restaurantName: string) => void;
  onAuthExpired: () => void;
  onBackToChat: () => void;
}

export function ExploreView({
  profile,
  cartBusy,
  onAddDish,
  onAuthExpired,
  onBackToChat,
}: ExploreViewProps) {
  const [queryText, setQueryText] = useState('');
  const [cuisine, setCuisine] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const [minRating, setMinRating] = useState('');
  const [maxEta, setMaxEta] = useState('');
  const [minSpice, setMinSpice] = useState('');

  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [restaurants, setRestaurants] = useState<RestaurantSearchItemDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedMenu, setSelectedMenu] = useState<RestaurantMenuResponseDto | null>(null);
  const [menuLoading, setMenuLoading] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  const startRequest = useCallback(() => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    return controller.signal;
  }, []);

  const buildFilters = useCallback(
    (targetPage: number): DiscoveryFiltersDto | string => {
      const filters: DiscoveryFiltersDto = { page: targetPage, limit: 10 };
      if (queryText.trim()) filters.query = queryText.trim();
      if (cuisine.trim()) filters.cuisine = cuisine.trim();

      if (maxPrice.trim()) {
        if (!/^\d+$/.test(maxPrice.trim())) return 'Max dish price must be a whole INR number.';
        filters.max_price = Number.parseInt(maxPrice.trim(), 10);
      }
      if (minRating.trim()) {
        const val = Number(minRating.trim());
        if (!Number.isFinite(val) || val < 0 || val > 5) return 'Min rating must be between 0 and 5.';
        filters.min_rating = val;
      }
      if (maxEta.trim()) {
        if (!/^\d+$/.test(maxEta.trim())) return 'Max ETA must be whole minutes.';
        const val = Number.parseInt(maxEta.trim(), 10);
        if (val > 1440) return 'Max ETA cannot exceed 1440 minutes.';
        filters.max_eta_minutes = val;
      }
      if (minSpice.trim()) {
        if (!/^[0-5]$/.test(minSpice.trim())) return 'Min spice must be 0 to 5.';
        filters.min_spice = Number.parseInt(minSpice.trim(), 10);
      }
      return filters;
    },
    [cuisine, maxEta, maxPrice, minRating, minSpice, queryText]
  );

  const runSearch = useCallback(
    async (targetPage: number) => {
      const built = buildFilters(targetPage);
      if (typeof built === 'string') {
        setError(built);
        return;
      }
      const signal = startRequest();
      setError(null);
      setMenuLoading(false);
      setLoading(true);
      try {
        const result = await exploreApi.searchRestaurants(built, signal);
        if (signal.aborted) return;
        setRestaurants(result.restaurants);
        setTotal(result.total);
        setPage(result.page);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ApiClientError && err.status === 401) {
          onAuthExpired();
          return;
        }
        setError(
          err instanceof ApiClientError
            ? formatFriendlyError(err.code, err.message)
            : 'Could not search restaurants right now.'
        );
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [buildFilters, onAuthExpired, startRequest]
  );

  useEffect(() => {
    void runSearch(1);
    return () => requestRef.current?.abort();
    // Initial load when opening Explore or when the saved profile changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);

  const handleFilterSubmit = (event: FormEvent) => {
    event.preventDefault();
    setSelectedMenu(null);
    void runSearch(1);
  };

  const handleOpenMenu = async (restaurant: RestaurantSearchItemDto) => {
    const signal = startRequest();
    setMenuLoading(true);
    setError(null);
    try {
      const result = await exploreApi.getMenu(restaurant.id, {}, signal);
      if (signal.aborted) return;
      setSelectedMenu(result);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setError(
        err instanceof ApiClientError
          ? formatFriendlyError(err.code, err.message)
          : 'Could not load restaurant menu.'
      );
    } finally {
      if (!signal.aborted) setMenuLoading(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / 10));

  return (
    <div className="explore-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Compass size={24} strokeWidth={2.2} />
          <h1 style={{ fontSize: '28px', fontWeight: 800 }}>Explore food</h1>
        </div>
        <Button variant="secondary" size="sm" onClick={onBackToChat}>
          Back to Ask Genie
        </Button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
        <Badge tone="mint">
          <MapPin size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>{profile.city}</span>
        </Badge>
        <Badge tone="neutral">{formatDiet(profile.diet)}</Badge>
        {profile.allergens.map((a) => (
          <Badge key={a} tone="peach">
            Excludes: {formatAllergen(a)}
          </Badge>
        ))}
        {profile.budget !== undefined && (
          <Badge tone="yellow" className="tabular-nums">
            Saved budget: ₹{profile.budget}
          </Badge>
        )}
      </div>

      {selectedMenu ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Button variant="secondary" size="sm" onClick={() => setSelectedMenu(null)}>
              <ArrowLeft size={16} strokeWidth={2.2} aria-hidden="true" />
              <span>All restaurants</span>
            </Button>
          </div>

          <Card variant="shadow">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px', paddingBottom: '12px', borderBottom: 'var(--border-subtle)' }}>
              <div>
                <h2 style={{ fontSize: '24px', fontWeight: 800 }}>{selectedMenu.restaurant.name}</h2>
                <div className="restaurant-meta-row" style={{ marginTop: '4px' }}>
                  <span>{selectedMenu.restaurant.cuisine}</span>
                  <span>·</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                    <Star size={14} strokeWidth={2.2} aria-hidden="true" />
                    <span className="tabular-nums">{selectedMenu.restaurant.rating.toFixed(1)}</span>
                  </span>
                  <span>·</span>
                  <span className="mono">{'₹'.repeat(selectedMenu.restaurant.price_band)}</span>
                </div>
              </div>
              <Badge tone="mint">Open</Badge>
            </div>

            {selectedMenu.dishes.length === 0 ? (
              <p style={{ padding: '20px 0', color: 'var(--color-muted-ink)' }}>
                No eligible dishes match your saved diet, allergen exclusions, and budget at this restaurant.
              </p>
            ) : (
              <div>
                {selectedMenu.dishes.map((dish) => (
                  <div className="menu-dish-row" key={dish.id}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontFamily: 'var(--font-display)', fontWeight: 800, fontSize: '16px' }}>
                        {dish.name}
                      </div>
                      <div className="restaurant-meta-row" style={{ marginTop: '3px' }}>
                        <span className="tabular-nums">₹{dish.price}</span>
                        <span>·</span>
                        <span className="tabular-nums">~{dish.eta_minutes} min (sim)</span>
                        {dish.spice_level > 0 && (
                          <>
                            <span>·</span>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px' }}>
                              <Flame size={13} strokeWidth={2.2} aria-hidden="true" />
                              <span>Spice {dish.spice_level}/5</span>
                            </span>
                          </>
                        )}
                        {dish.jain_friendly && <Badge tone="mint">Jain</Badge>}
                      </div>
                    </div>

                    <Button
                      variant="mint"
                      size="sm"
                      disabled={cartBusy}
                      onClick={() => onAddDish(dish, selectedMenu.restaurant.name)}
                    >
                      <Plus size={15} strokeWidth={2.6} aria-hidden="true" />
                      <span>Add</span>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      ) : (
        <>
          <Card variant="shadow">
            <form onSubmit={handleFilterSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div className="explore-filters">
                <Input
                  label="Search"
                  placeholder="Dosa, biryani, restaurant…"
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                />
                <Input
                  label="Cuisine"
                  placeholder="e.g. South Indian"
                  value={cuisine}
                  onChange={(e) => setCuisine(e.target.value)}
                />
                <Input
                  label="Max price (INR)"
                  inputMode="numeric"
                  placeholder="e.g. 300"
                  value={maxPrice}
                  onChange={(e) => setMaxPrice(e.target.value)}
                />
                <Input
                  label="Min rating (0–5)"
                  inputMode="decimal"
                  placeholder="e.g. 4"
                  value={minRating}
                  onChange={(e) => setMinRating(e.target.value)}
                />
                <Input
                  label="Max ETA (min)"
                  inputMode="numeric"
                  placeholder="e.g. 30"
                  value={maxEta}
                  onChange={(e) => setMaxEta(e.target.value)}
                />
                <Input
                  label="Min spice (0–5)"
                  inputMode="numeric"
                  placeholder="e.g. 2"
                  value={minSpice}
                  onChange={(e) => setMinSpice(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <Button type="submit" variant="primary" size="sm" disabled={loading}>
                  <Search size={15} strokeWidth={2.4} aria-hidden="true" />
                  <span>{loading ? 'Searching…' : 'Search'}</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={loading}
                  onClick={() => {
                    setQueryText('');
                    setCuisine('');
                    setMaxPrice('');
                    setMinRating('');
                    setMaxEta('');
                    setMinSpice('');
                  }}
                >
                  Clear filters
                </Button>
              </div>
            </form>
          </Card>

          {error && (
            <div className="inline-banner inline-banner--error" role="alert">
              <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
              <span>{error}</span>
            </div>
          )}

          {loading ? (
            <div className="explore-grid" aria-label="Loading restaurants">
              <div className="skeleton" style={{ height: '120px' }} />
              <div className="skeleton" style={{ height: '120px' }} />
            </div>
          ) : restaurants.length === 0 ? (
            <Card variant="flat">
              <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--color-muted-ink)' }}>
                <Store size={32} strokeWidth={1.8} aria-hidden="true" style={{ marginBottom: '8px' }} />
                <p style={{ fontWeight: 700, color: 'var(--color-ink)' }}>No matching open restaurants</p>
                <p style={{ fontSize: '14px', marginTop: '4px' }}>
                  Your saved diet, allergen exclusions, and budget are strictly enforced. Try relaxing your search filters.
                </p>
              </div>
            </Card>
          ) : (
            <>
              <div style={{ fontSize: '13.5px', color: 'var(--color-muted-ink)' }}>
                Showing <strong className="tabular-nums">{restaurants.length}</strong> of{' '}
                <strong className="tabular-nums">{total}</strong> matching open restaurants
              </div>

              <div className="explore-grid">
                {restaurants.map((rest) => (
                  <article className="restaurant-card" key={rest.id}>
                    <div className="restaurant-card-header">
                      <div>
                        <h2 className="restaurant-card-name">{rest.name}</h2>
                        <div className="restaurant-meta-row" style={{ marginTop: '2px' }}>
                          <span>{rest.cuisine}</span>
                          <span>·</span>
                          <span className="mono">{'₹'.repeat(rest.price_band)}</span>
                        </div>
                      </div>
                      <Badge tone="haldi" className="tabular-nums">
                        <Star size={12} strokeWidth={2.4} aria-hidden="true" />
                        <span>{rest.rating.toFixed(1)}</span>
                      </Badge>
                    </div>

                    <div className="restaurant-meta-row">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                        <Clock size={14} strokeWidth={2.2} aria-hidden="true" />
                        <span className="tabular-nums">~{rest.eta_minutes} min (sim)</span>
                      </span>
                      <span>·</span>
                      <span className="tabular-nums">{rest.distance_km} km</span>
                      <span>·</span>
                      <span className="tabular-nums">{rest.dishes.length} eligible</span>
                    </div>

                    <div style={{ marginTop: 'auto', paddingTop: '6px' }}>
                      <Button
                        variant="mint"
                        size="sm"
                        disabled={menuLoading}
                        onClick={() => void handleOpenMenu(rest)}
                      >
                        {menuLoading ? 'Loading menu…' : 'View menu'}
                      </Button>
                    </div>
                  </article>
                ))}
              </div>

              {totalPages > 1 && (
                <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', alignItems: 'center' }}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page <= 1 || loading}
                    onClick={() => void runSearch(page - 1)}
                  >
                    Previous
                  </Button>
                  <span className="mono tabular-nums" style={{ fontSize: '13px' }}>
                    Page {page} / {totalPages}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page >= totalPages || loading}
                    onClick={() => void runSearch(page + 1)}
                  >
                    Next
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
