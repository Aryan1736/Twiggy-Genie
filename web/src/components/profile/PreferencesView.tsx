import { useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, LogOut, MapPin, Save, Settings } from 'lucide-react';
import { Badge, Button, Card, Input } from '../ui';
import {
  CATALOGUE_CITIES,
  DIET_OPTIONS,
  KNOWN_ALLERGENS,
  type CatalogueCity,
  type Diet,
  type KnownAllergen,
  type ProfileDto,
  type ProfilePatchDto,
} from '../../types/contracts';
import { ApiClientError } from '../../api/client';
import { defaultDemoAddress, formatAllergen, formatDiet, formatFriendlyError, isSimulatedDemoAddress } from '../../utils/format';

export interface PreferencesViewProps {
  email?: string;
  profile: ProfileDto;
  onSaveProfile: (patch: ProfilePatchDto) => Promise<void>;
  saveDisabled: boolean;
  onLogout: () => Promise<void> | void;
  onBackToChat: () => void;
  onAuthExpired: () => void;
}

export function PreferencesView({
  email,
  profile,
  onSaveProfile,
  saveDisabled,
  onLogout,
  onBackToChat,
  onAuthExpired,
}: PreferencesViewProps) {
  const [city, setCity] = useState<CatalogueCity>(profile.city);
  const [diet, setDiet] = useState<Diet>(profile.diet);
  const [allergens, setAllergens] = useState<KnownAllergen[]>(profile.allergens);
  const [budget, setBudget] = useState(profile.budget !== undefined ? String(profile.budget) : '');
  const [address, setAddress] = useState(profile.address ?? '');
  const [lat, setLat] = useState(
    profile.coordinate_source === 'provided' ? String(profile.coordinates.lat) : ''
  );
  const [lng, setLng] = useState(
    profile.coordinate_source === 'provided' ? String(profile.coordinates.lng) : ''
  );

  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    setCity(profile.city);
    setDiet(profile.diet);
    setAllergens(profile.allergens);
    setBudget(profile.budget !== undefined ? String(profile.budget) : '');
    setAddress(profile.address ?? '');
    setLat(profile.coordinate_source === 'provided' ? String(profile.coordinates.lat) : '');
    setLng(profile.coordinate_source === 'provided' ? String(profile.coordinates.lng) : '');
  }, [profile]);

  const toggleAllergen = (item: KnownAllergen) => {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item]
    );
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || saveDisabled) return;
    setError(null);
    setSavedMsg(null);

    const patch: ProfilePatchDto = {};
    if (city !== profile.city) patch.city = city;
    if (diet !== profile.diet) patch.diet = diet;

    const prevAllergens = [...profile.allergens].sort().join(',');
    const nextAllergens = [...allergens].sort().join(',');
    if (prevAllergens !== nextAllergens) patch.allergens = allergens;

    const trimmedBudget = budget.trim();
    if (trimmedBudget === '') {
      if (profile.budget !== undefined) patch.budget = null;
    } else if (!/^\d+$/.test(trimmedBudget)) {
      setError('Budget must be a nonnegative whole INR amount.');
      return;
    } else {
      const parsed = Number.parseInt(trimmedBudget, 10);
      if (parsed > 2_147_483_647) {
        setError('Budget is too large.');
        return;
      }
      if (parsed !== profile.budget) patch.budget = parsed;
    }

    const trimmedAddress = address.trim();
    if (trimmedAddress === '') {
      if (profile.address !== undefined) patch.address = null;
    } else if (trimmedAddress !== (profile.address ?? '')) {
      patch.address = trimmedAddress;
    }

    const trimmedLat = lat.trim();
    const trimmedLng = lng.trim();
    if (trimmedLat === '' && trimmedLng === '') {
      if (profile.coordinate_source === 'provided') patch.coordinates = null;
    } else if (trimmedLat === '' || trimmedLng === '') {
      setError('Provide both latitude and longitude, or leave both blank.');
      return;
    } else {
      const parsedLat = Number(trimmedLat);
      const parsedLng = Number(trimmedLng);
      if (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90) {
        setError('Latitude must be between -90 and 90.');
        return;
      }
      if (!Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180) {
        setError('Longitude must be between -180 and 180.');
        return;
      }
      if (
        profile.coordinate_source !== 'provided' ||
        parsedLat !== profile.coordinates.lat ||
        parsedLng !== profile.coordinates.lng
      ) {
        patch.coordinates = { lat: parsedLat, lng: parsedLng };
      }
    }

    if (Object.keys(patch).length === 0) {
      setSavedMsg('No changes to save.');
      return;
    }

    setSaving(true);
    try {
      await onSaveProfile(patch);
      setSavedMsg('Preferences saved. Your basket and previews are checked against the updated profile.');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      if (err instanceof ApiClientError) {
        setError(formatFriendlyError(err.code, err.message));
      } else {
        setError('Could not save preferences right now.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="secondary-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Settings size={24} strokeWidth={2.2} />
          <h1 style={{ fontSize: '28px', fontWeight: 800 }}>Preferences</h1>
        </div>
        <Button variant="secondary" size="sm" onClick={onBackToChat}>
          Back to Ask Genie
        </Button>
      </div>

      <Card variant="shadow">
        <form className="auth-form" onSubmit={handleSave} noValidate>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', paddingBottom: '12px', borderBottom: 'var(--border-subtle)' }}>
            <div>
              <div style={{ fontSize: '13px', color: 'var(--color-muted-ink)' }}>Signed in as</div>
              <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{email ?? 'Account user'}</div>
            </div>
            <Badge tone={profile.coordinate_source === 'provided' ? 'mint' : 'yellow'}>
              <MapPin size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>
                {profile.coordinate_source === 'provided'
                  ? 'Provided coordinates'
                  : 'City simulator point'}
              </span>
            </Badge>
          </div>

          <div className="form-grid-2">
            <div className="field">
              <label className="field-label" htmlFor="pref-city">
                City
              </label>
              <select
                id="pref-city"
                className="input"
                value={city}
                onChange={(e) => setCity(e.target.value as CatalogueCity)}
              >
                {CATALOGUE_CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="pref-diet">
                Diet
              </label>
              <select
                id="pref-diet"
                className="input"
                value={diet}
                onChange={(e) => setDiet(e.target.value as Diet)}
              >
                {DIET_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {formatDiet(d)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <fieldset className="allergen-fieldset">
            <legend className="field-label">Excluded allergens</legend>
            <div className="allergen-chips">
              {KNOWN_ALLERGENS.map((item) => {
                const active = allergens.includes(item);
                return (
                  <label
                    key={item}
                    className={`allergen-chip ${active ? 'allergen-chip--active' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleAllergen(item)}
                    />
                    <span>{formatAllergen(item)}</span>
                  </label>
                );
              })}
            </div>
            <p className="field-helper">
              Filtered by catalogue labels only. Cross-contact cannot be guaranteed.
            </p>
          </fieldset>

          <Input
            label="Default budget (INR)"
            type="text"
            inputMode="numeric"
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
            placeholder="No default budget"
            helper="Leave blank to clear your saved default budget."
          />

          <div className="field">
            <Input
              label="Delivery address"
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={`Demo Residence, ${city}`}
              helper={
                isSimulatedDemoAddress(address.trim(), city)
                  ? 'Simulated delivery address assigned for demo checkout. Edit anytime to use a custom address (simulated delivery only).'
                  : 'Required before checkout (simulated delivery only). Changing address without coordinates resets to city point.'
              }
            />
            {isSimulatedDemoAddress(profile.address, profile.city) && (
              <div style={{ marginTop: '6px' }}>
                <Badge tone="yellow">Simulated demo address</Badge>
              </div>
            )}
            {address.trim() === '' && (
              <div style={{ marginTop: '6px' }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={saving || saveDisabled}
                  onClick={() => {
                    setAddress(defaultDemoAddress(city));
                    setError(null);
                    setSavedMsg(null);
                  }}
                >
                  Use simulated address ({defaultDemoAddress(city)})
                </Button>
              </div>
            )}
          </div>

          <div className="form-grid-2">
            <Input
              label="Latitude (optional)"
              type="text"
              inputMode="decimal"
              value={lat}
              onChange={(e) => setLat(e.target.value)}
              placeholder={String(profile.coordinates.lat)}
            />
            <Input
              label="Longitude (optional)"
              type="text"
              inputMode="decimal"
              value={lng}
              onChange={(e) => setLng(e.target.value)}
              placeholder={String(profile.coordinates.lng)}
            />
          </div>

          {error && (
            <div className="inline-banner inline-banner--error" role="alert">
              <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
              <span>{error}</span>
            </div>
          )}

          {savedMsg && (
            <div className="inline-banner inline-banner--success" role="status">
              <CheckCircle2 size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
              <span>{savedMsg}</span>
            </div>
          )}

          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', paddingTop: '4px' }}>
            <Button type="submit" variant="primary" disabled={saving || saveDisabled || loggingOut}>
              <Save size={17} strokeWidth={2.2} aria-hidden="true" />
              <span>{saving ? 'Saving…' : 'Save preferences'}</span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              disabled={loggingOut}
              onClick={handleLogoutClick}
            >
              <LogOut size={17} strokeWidth={2.2} aria-hidden="true" />
              <span>{loggingOut ? 'Signing out…' : 'Sign out'}</span>
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
