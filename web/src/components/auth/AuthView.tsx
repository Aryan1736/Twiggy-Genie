import { useState, type FormEvent } from 'react';
import { AlertCircle, LogIn, UserPlus } from 'lucide-react';
import { BrandMark, Button, Card, Input, Mascot } from '../ui';
import {
  CATALOGUE_CITIES,
  DIET_OPTIONS,
  KNOWN_ALLERGENS,
  type CatalogueCity,
  type Diet,
  type KnownAllergen,
  type ProfileInputDto,
} from '../../types/contracts';
import { authApi, ApiClientError } from '../../api/client';
import { formatAllergen, formatDiet, formatFriendlyError } from '../../utils/format';

export interface AuthViewProps {
  initialNotice?: string | null;
  onAuthenticated: () => Promise<void> | void;
}

export function AuthView({ initialNotice, onAuthenticated }: AuthViewProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [city, setCity] = useState<CatalogueCity>('Bengaluru');
  const [diet, setDiet] = useState<Diet>('veg');
  const [allergens, setAllergens] = useState<KnownAllergen[]>([]);
  const [budget, setBudget] = useState('');
  const [address, setAddress] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleAllergen = (item: KnownAllergen) => {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item]
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !password) {
      setError('Please enter your email and password.');
      return;
    }

    if (mode === 'signup' && password.length < 12) {
      setError('Password must be at least 12 characters long.');
      return;
    }

    let parsedBudget: number | undefined;
    if (mode === 'signup' && budget.trim() !== '') {
      if (!/^\d+$/.test(budget.trim())) {
        setError('Budget must be a whole INR amount (0 or greater).');
        return;
      }
      parsedBudget = Number.parseInt(budget.trim(), 10);
      if (parsedBudget > 2_147_483_647) {
        setError('Budget is too large.');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (mode === 'login') {
        await authApi.login({ email: trimmedEmail, password });
      } else {
        const profile: ProfileInputDto = {
          city,
          diet,
          allergens,
          ...(parsedBudget !== undefined ? { budget: parsedBudget } : {}),
          ...(address.trim() ? { address: address.trim() } : {}),
        };
        await authApi.signup({ email: trimmedEmail, password, profile });
      }
      await onAuthenticated();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(formatFriendlyError(err.code, err.message));
      } else {
        setError('Network error. Make sure the backend is running.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-shell">
        <div className="auth-header">
          <BrandMark />
          <Mascot variant="hero" alt="Twiggy Genie chef mascot waving" />
          <h1 className="auth-title">
            {mode === 'login' ? 'Welcome back!' : 'Create your food profile'}
          </h1>
          <p className="auth-subtitle">
            {mode === 'login'
              ? 'Sign in to chat with Genie, manage your saved preferences, and keep your basket in sync.'
              : 'Set your city, diet, and catalogue allergen filters once. Genie respects them in every chat.'}
          </p>
        </div>

        <Card variant="shadow" className="auth-card">
          {initialNotice && (
            <div className="inline-banner inline-banner--warn" role="status">
              <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
              <span>{initialNotice}</span>
            </div>
          )}

          <div className="auth-mode-tabs" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={`auth-mode-tab ${mode === 'login' ? 'auth-mode-tab--active' : ''}`}
              onClick={() => {
                setMode('login');
                setError(null);
              }}
            >
              <LogIn size={16} strokeWidth={2.2} aria-hidden="true" />
              <span>Log in</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signup'}
              className={`auth-mode-tab ${mode === 'signup' ? 'auth-mode-tab--active' : ''}`}
              onClick={() => {
                setMode('signup');
                setError(null);
              }}
            >
              <UserPlus size={16} strokeWidth={2.2} aria-hidden="true" />
              <span>Sign up</span>
            </button>
          </div>

          <form className="auth-form" onSubmit={handleSubmit} noValidate>
            <Input
              label="Email"
              type="email"
              name="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />

            <Input
              label="Password"
              type="password"
              name="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={mode === 'signup' ? 12 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              helper={mode === 'signup' ? 'At least 12 characters.' : undefined}
              placeholder={mode === 'signup' ? 'Minimum 12 characters' : 'Enter your password'}
            />

            {mode === 'signup' && (
              <>
                <div className="form-grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor="signup-city">
                      City
                    </label>
                    <select
                      id="signup-city"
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
                    <label className="field-label" htmlFor="signup-diet">
                      Diet
                    </label>
                    <select
                      id="signup-diet"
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
                  <legend className="field-label">Exclude allergens (optional)</legend>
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
                    Catalogue labels only. Cross-contact cannot be guaranteed.
                  </p>
                </fieldset>

                <Input
                  label="Default budget (INR, optional)"
                  type="text"
                  inputMode="numeric"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  placeholder="e.g. 500"
                  helper="Whole rupees. Leave blank for no default budget."
                />

                <Input
                  label="Delivery address (optional now)"
                  type="text"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Street, area, landmark"
                  helper="Required before checkout (simulated delivery only)."
                />
              </>
            )}

            {error && (
              <div className="inline-banner inline-banner--error" role="alert">
                <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                <span>{error}</span>
              </div>
            )}

            <Button type="submit" variant="primary" fullWidth disabled={submitting}>
              {submitting
                ? mode === 'login'
                  ? 'Signing in…'
                  : 'Creating account…'
                : mode === 'login'
                  ? 'Sign in'
                  : 'Create account'}
            </Button>
          </form>
        </Card>

        <p className="auth-footnote">
          Simulated ordering only — no real payment or delivery occurs.
        </p>
      </div>
    </div>
  );
}
