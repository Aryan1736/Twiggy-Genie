import { Flame, IndianRupee, Leaf, ShieldCheck, Sparkles, UtensilsCrossed } from 'lucide-react';
import { Badge, Mascot } from '../ui';

const QUICK_PROMPTS = [
  { id: 'spicy', label: 'Something spicy', prompt: 'Show me something spicy for dinner.', icon: Flame, tone: 'quick-prompt-card--peach' },
  { id: 'budget', label: 'Under ₹300', prompt: 'Find me a filling meal under ₹300.', icon: IndianRupee, tone: 'quick-prompt-card--yellow' },
  { id: 'veg', label: 'Pure veg dinner', prompt: 'I want a pure veg dinner.', icon: Leaf, tone: 'quick-prompt-card--mint' },
  { id: 'surprise', label: 'Surprise me', prompt: 'Suggest something popular that fits my saved preferences.', icon: Sparkles, tone: 'quick-prompt-card--rice' },
] as const;

export interface WelcomeViewProps {
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void;
}

export function WelcomeView({ disabled = false, onSelectPrompt }: WelcomeViewProps) {
  return (
    <section className="welcome-view" aria-labelledby="welcome-heading">
      <Mascot variant="hero" alt="Friendly orange Twiggy Genie chef mascot waving" />

      <h1 id="welcome-heading" className="welcome-title">
        Hungry? <span className="welcome-title-underline">Make a wish.</span>
      </h1>

      <p className="welcome-subtitle">
        Tell Genie what you&apos;re craving. I&apos;ll search matching open restaurants, respect
        your saved diet and budget, and always ask before placing an order.
      </p>

      <div className="quick-prompts-grid" role="group" aria-label="Quick craving suggestions">
        {QUICK_PROMPTS.map((item) => {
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
