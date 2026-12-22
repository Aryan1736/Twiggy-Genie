import { useEffect, useState } from 'react';
import { AlertCircle, Search } from 'lucide-react';
import { ApiClientError, exploreApi } from '../../api/client';
import { groupApi } from '../../api/group-client';
import type { GroupSnapshot } from '../../../../shared/group.ts';
import type { RestaurantSearchResponseDto } from '../../types/contracts';
import { Button, Card, Input } from '../ui';

export interface GroupCreateFormProps {
  onCreated: (group: GroupSnapshot) => void;
  onCancel: () => void;
  onAuthExpired: () => void;
}

export function GroupCreateForm({ onCreated, onCancel, onAuthExpired }: GroupCreateFormProps) {
  const [query, setQuery] = useState('');
  const [restaurants, setRestaurants] = useState<RestaurantSearchResponseDto['restaurants']>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [name, setName] = useState('');
  const [budgetText, setBudgetText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    exploreApi
      .searchRestaurants({ query: query.trim() || undefined, limit: 20, page: 1 }, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setRestaurants(res.restaurants);
        if (!selectedId && res.restaurants[0]) setSelectedId(res.restaurants[0].id);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiClientError && err.status === 401) {
          onAuthExpired();
          return;
        }
        setError('Could not load open restaurants.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [onAuthExpired, query]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!selectedId) {
      setError('Select an open restaurant first.');
      return;
    }
    let budget: number | undefined;
    const rawBudget = budgetText.trim();
    if (rawBudget) {
      if (!/^\d+$/.test(rawBudget)) {
        setError('Group budget must be a whole INR amount.');
        return;
      }
      budget = Number(rawBudget);
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await groupApi.create({
        restaurant_id: selectedId,
        name: name.trim() || undefined,
        budget,
      });
      onCreated(created);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Could not create group.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card variant="shadow">
      <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div>
          <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '20px', fontWeight: 800 }}>
            Start a group order
          </h2>
          <p className="group-subtitle">
            Choose one open restaurant from your city. Each participant still has their own diet,
            allergen exclusions, and personal contribution budget.
          </p>
        </div>

        <Input
          label="Group name (optional)"
          placeholder="Friday office lunch"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />

        <Input
          label="Combined group budget in ₹ (optional)"
          placeholder="e.g. 2000"
          inputMode="numeric"
          value={budgetText}
          onChange={(e) => setBudgetText(e.target.value)}
        />

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <Input
            label="Filter open restaurants"
            placeholder="Search by restaurant or dish…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {loading ? (
            <div className="skeleton" style={{ height: '64px' }} />
          ) : restaurants.length === 0 ? (
            <p className="group-subtitle" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Search size={14} aria-hidden="true" /> No matching open restaurants found.
            </p>
          ) : (
            <div
              role="radiogroup"
              aria-label="Select restaurant"
              style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}
            >
              {restaurants.map((r) => {
                const selected = r.id === selectedId;
                return (
                  <button
                    key={r.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`group-restaurant-option ${selected ? 'group-restaurant-option--selected' : ''}`}
                    onClick={() => setSelectedId(r.id)}
                  >
                    <span>
                      <strong style={{ display: 'block', fontSize: '14px' }}>{r.name}</strong>
                      <span className="group-subtitle">
                        {r.cuisine} · {r.city} · ★ {r.rating.toFixed(1)}
                      </span>
                    </span>
                    <span className="mono" style={{ fontSize: '12px' }}>{selected ? 'Selected' : 'Choose'}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {error && (
          <div className="inline-banner inline-banner--error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="group-actions">
          <Button type="submit" variant="primary" disabled={submitting || !selectedId}>
            {submitting ? 'Creating…' : 'Create group'}
          </Button>
          <Button type="button" variant="secondary" disabled={submitting} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}
