import {
  Clock,
  Cloud,
  CloudRain,
  Flame,
  IndianRupee,
  Leaf,
  MapPin,
  ShieldCheck,
  Sparkles,
  Sun,
  ThermometerSnowflake,
  UtensilsCrossed,
} from 'lucide-react';
import type { GenieContextDto, WeatherCondition } from '../../types/contracts';
import { Badge, Mascot } from '../ui';

const BASE_QUICK_PROMPTS = [
  { id: 'spicy', label: 'Something spicy', prompt: 'Show me something spicy for dinner.', icon: Flame, tone: 'quick-prompt-card--peach' },
  { id: 'budget', label: 'Under ₹300', prompt: 'Find me a filling meal under ₹300.', icon: IndianRupee, tone: 'quick-prompt-card--yellow' },
  { id: 'veg', label: 'Pure veg dinner', prompt: 'I want a pure veg dinner.', icon: Leaf, tone: 'quick-prompt-card--mint' },
  { id: 'surprise', label: 'Surprise me', prompt: 'Suggest something popular that fits my saved preferences.', icon: Sparkles, tone: 'quick-prompt-card--rice' },
] as const;

function WeatherIcon({ condition }: { condition: WeatherCondition }) {
  switch (condition) {
    case 'RAINY':
      return <CloudRain size={13} strokeWidth={2.2} aria-hidden="true" />;
    case 'HOT':
      return <Sun size={13} strokeWidth={2.2} aria-hidden="true" />;
    case 'COOL':
      return <ThermometerSnowflake size={13} strokeWidth={2.2} aria-hidden="true" />;
    case 'NEUTRAL':
      return <Cloud size={13} strokeWidth={2.2} aria-hidden="true" />;
  }
}

function weatherLabel(condition: WeatherCondition): string {
  switch (condition) {
    case 'RAINY': return 'Rainy';
    case 'HOT': return 'Hot';
    case 'COOL': return 'Cool';
    case 'NEUTRAL': return 'Clear';
  }
}

export interface WelcomeViewProps {
  disabled?: boolean;
  context?: GenieContextDto | null;
  onSelectPrompt: (prompt: string) => void;
}

const WEATHER_MAX_OBSERVATION_AGE_MS = 2 * 60 * 60 * 1000;
const WEATHER_MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;

function isFreshWeather(observedAt: string, nowMs = Date.now()): boolean {
  const observedMs = Date.parse(observedAt);
  return Number.isFinite(observedMs) &&
    nowMs - observedMs <= WEATHER_MAX_OBSERVATION_AGE_MS &&
    observedMs - nowMs <= WEATHER_MAX_FUTURE_SKEW_MS;
}

export function WelcomeView({ disabled = false, context = null, onSelectPrompt }: WelcomeViewProps) {
  const weather = context?.weather_status === 'available' && context.weather && isFreshWeather(context.weather.observed_at)
    ? context.weather
    : null;
  const attribution = weather ? context?.attribution : null;

  const contextualCards = (context?.prompts ?? []).map((item, idx) => ({
    id: item.id,
    label: item.label,
    prompt: item.prompt,
    icon: item.category === 'weather'
      ? (weather?.condition === 'RAINY' ? CloudRain : weather?.condition === 'HOT' ? Sun : weather?.condition === 'COOL' ? ThermometerSnowflake : Cloud)
      : Clock,
    tone: idx % 2 === 0 ? 'quick-prompt-card--haldi' : 'quick-prompt-card--mint',
  }));

  const cards = contextualCards.length > 0
    ? [...contextualCards, ...BASE_QUICK_PROMPTS.slice(0, Math.max(0, 4 - contextualCards.length))]
    : [...BASE_QUICK_PROMPTS];

  return (
    <section className="welcome-view" aria-labelledby="welcome-heading">
      <Mascot variant="hero" alt="Friendly orange Twiggy Genie chef mascot waving" />

      {context && (
        <div className="welcome-context" aria-label="Local context">
          <div className="welcome-context-pills">
            <Badge tone="neutral">
              <Clock size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>{context.greeting}</span>
            </Badge>
            <Badge tone="neutral">
              <MapPin size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>{context.city}</span>
            </Badge>
            {weather && (
              <Badge tone={weather.condition === 'RAINY' ? 'yellow' : weather.condition === 'HOT' ? 'peach' : 'mint'}>
                <WeatherIcon condition={weather.condition} />
                <span>{Math.round(weather.temperature_c)}°C · {weatherLabel(weather.condition)}</span>
              </Badge>
            )}
          </div>
          {attribution && (
            <p className="welcome-weather-attribution">
              Weather by{' '}
              <a href={attribution.url} target="_blank" rel="noopener noreferrer">
                {attribution.name}
              </a>
              {' · '}
              <a href={attribution.license_url} target="_blank" rel="noopener noreferrer">
                {attribution.license}
              </a>
            </p>
          )}
        </div>
      )}

      <h1 id="welcome-heading" className="welcome-title">
        Hungry? <span className="welcome-title-underline">Make a wish.</span>
      </h1>

      <p className="welcome-subtitle">
        Tell Genie what you&apos;re craving. I&apos;ll search matching open restaurants, respect
        your saved diet and budget, and always ask before placing an order.
      </p>

      <div className="quick-prompts-grid" role="group" aria-label="Quick craving suggestions">
        {cards.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              className={`quick-prompt-card ${item.tone}`}
              onClick={() => onSelectPrompt(item.prompt)}
            >
              <Icon size={20} strokeWidth={2.3} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      <div className="welcome-pillars" aria-label="Key safeguards">
        <Badge tone="neutral">
          <IndianRupee size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>Budget-aware</span>
        </Badge>
        <Badge tone="mint">
          <UtensilsCrossed size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>Catalogue label filters</span>
        </Badge>
        <Badge tone="haldi">
          <ShieldCheck size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>Consent required to order</span>
        </Badge>
      </div>
    </section>
  );
}
