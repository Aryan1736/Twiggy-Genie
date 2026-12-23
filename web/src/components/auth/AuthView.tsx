import { useState, type FormEvent } from 'react';
import { AlertCircle, Eye, EyeOff, Pizza, Sparkles } from 'lucide-react';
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

function PosterSparkle({ className }: { className: string }) {
  return (
    <svg
      className={className}
      width="30"
      height="30"
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M16 2L19.6 12.4L30 16L19.6 19.6L16 30L12.4 19.6L2 16L12.4 12.4L16 2Z"
        fill="#FFFDFA"
        stroke="#24201C"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AuthView({ initialNotice, onAuthenticated }: AuthViewProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [city, setCity] = useState<CatalogueCity>('Bengaluru');
  const [diet, setDiet] = useState<Diet>('veg');
  const [allergens, setAllergens] = useState<KnownAllergen[]>([]);
  const [budget, setBudget] = useState('');
  const [address, setAddress] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleAllergen = (item: KnownAllergen) => {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item]
    );
  };

  const switchMode = (nextMode: 'login' | 'signup') => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setError(null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !password) {
      setError('Please enter your email and password.');
      return;
    }

    if (mode === 'signup' && password.length < 6) {
      setError('Password must be at least 6 characters long.');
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

  const handleDemoStart = async () => {
    if (submitting || demoLoading) return;
    setError(null);
    setDemoLoading(true);
    try {
      await authApi.demo();
      await onAuthenticated();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(formatFriendlyError(err.code, err.message));
      } else {
        setError('Network error. Make sure the backend is running.');
      }
    } finally {
      setDemoLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-split">
        <aside className="auth-brand-panel" aria-label="Twiggy Genie introduction">
          <div className="auth-brand-top">
            <BrandMark />
          </div>

          <div className="auth-brand-copy">
            <p className="auth-eyebrow">Your AI food companion</p>
            <h1 className="auth-hero-title">
              You crave it.
              <br />
              Genie gets it.
            </h1>
            <p className="auth-hero-subtitle">
              Discover, order and satisfy your cravings. All through a simple conversation.
            </p>
          </div>

          <div className="auth-mascot-stage">
            <PosterSparkle className="auth-sparkle auth-sparkle--left" />
            <PosterSparkle className="auth-sparkle auth-sparkle--right" />

            <div className="auth-bubble auth-bubble--left" aria-hidden="true">
              <Pizza size={16} strokeWidth={2.2} className="auth-bubble-icon" />
              <span>Pizza tonight?</span>
            </div>

            <div className="auth-bubble auth-bubble--right" aria-hidden="true">
              <span>Under &#8377;300?</span>
            </div>

            <div className="auth-mascot-frame">
              <Mascot variant="hero" alt="Twiggy Genie chef mascot waving" />
            </div>
            <div className="auth-mascot-shadow" aria-hidden="true" />
          </div>

          <p className="auth-brand-tagline">Chat. Crave. Order. Repeat.</p>
        </aside>

        <main className="auth-form-panel">
          <div className="auth-shell">
            <header className="auth-form-header">
              <h2 className="auth-title">
                {mode === 'login' ? 'Welcome back!' : 'Create your account'}
              </h2>
              <p className="auth-subtitle">
                {mode === 'login'
                  ? 'Something delicious is waiting for you.'
                  : 'Set your city, diet, and allergen preferences once.'}
              </p>
            </header>

            <Card variant="flat" className="auth-card">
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
                  onClick={() => switchMode('login')}
                >
                  Log in
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'signup'}
                  className={`auth-mode-tab ${mode === 'signup' ? 'auth-mode-tab--active' : ''}`}
                  onClick={() => switchMode('signup')}
                >
                  Sign up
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

                <div className="field">
                  <label className="field-label" htmlFor="auth-password">
                    Password
                  </label>
                  <div className="auth-password-wrap">
                    <input
                      id="auth-password"
                      className="input auth-password-input"
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                      required
                      minLength={mode === 'signup' ? 6 : 1}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={mode === 'signup' ? 'Minimum 6 characters' : 'Enter your password'}
                      aria-describedby={mode === 'signup' ? 'auth-password-helper' : undefined}
                    />
                    <button
                      type="button"
                      className="auth-password-toggle"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((prev) => !prev)}
                    >
                      {showPassword ? (
                        <EyeOff size={18} strokeWidth={2.1} aria-hidden="true" />
                      ) : (
                        <Eye size={18} strokeWidth={2.1} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  {mode === 'signup' && (
                    <span id="auth-password-helper" className="field-helper">
                      At least 6 characters.
                    </span>
                  )}
                </div>

                {mode === 'signup' && (
                  <div key="signup-fields" className="auth-mode-panel">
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
                      label="Delivery address (optional)"
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder={`Demo Residence, ${city}`}
                      helper={`Leave blank to use a simulated delivery address: "Demo Residence, ${city}". You can change it anytime in Preferences.`}
                    />
                  </div>
                )}

                {error && (
                  <div className="inline-banner inline-banner--error" role="alert">
                    <AlertCircle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                    <span>{error}</span>
                  </div>
                )}

                <Button type="submit" variant="primary" fullWidth disabled={submitting || demoLoading}>
                  {submitting
                    ? mode === 'login'
                      ? 'Signing in…'
                      : 'Creating account…'
                    : mode === 'login'
                      ? 'Sign in'
                      : 'Create account'}
                </Button>
              </form>

              {mode === 'login' && (
                <div className="auth-demo-section">
                  <div className="auth-divider" aria-hidden="true">
                    <span>or</span>
                  </div>
                  <Button
                    type="button"
                    variant="mint"
                    fullWidth
                    disabled={submitting || demoLoading}
                    onClick={() => void handleDemoStart()}
                  >
                    <Sparkles size={17} strokeWidth={2.2} aria-hidden="true" />
                    <span>{demoLoading ? 'Starting demo…' : 'Try Genie — Demo account'}</span>
                  </Button>
                  <p className="auth-demo-note">
                    Creates a fresh isolated account (Bengaluru, non-veg, simulated address).
                  </p>
                </div>
              )}
            </Card>

            <p className="auth-footnote">
              Simulated ordering only — no real payment or delivery occurs.
            </p>
          </div>
        </main>
      </div>
    </div>
  );
}
