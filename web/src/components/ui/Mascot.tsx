import { useState } from 'react';
import { Sparkles } from 'lucide-react';

export interface MascotProps {
  variant: 'hero' | 'avatar' | 'sidebar';
  alt?: string;
}

export function Mascot({ variant, alt = 'Twiggy Genie chef mascot' }: MascotProps) {
  const [failed, setFailed] = useState(false);
  const src = variant === 'avatar' ? '/assets/genie-avatar.jpg' : '/assets/genie-mascot-wave.jpg';

  const wrapClass =
    variant === 'hero'
      ? 'mascot-hero-wrap'
      : variant === 'avatar'
        ? 'mascot-avatar-wrap'
        : 'mascot-sidebar-wrap';

  if (failed) {
    return (
      <div
        className={wrapClass}
        aria-label={alt}
        style={{
          backgroundColor: 'var(--color-orange)',
          border: 'var(--border-bold)',
          borderRadius: '999px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Sparkles size={variant === 'hero' ? 40 : 18} strokeWidth={2.2} />
      </div>
    );
  }

  return (
    <div className={wrapClass}>
      <img
        src={src}
        alt={alt}
        className="mascot-img"
        width={variant === 'hero' ? 156 : variant === 'avatar' ? 40 : 84}
        height={variant === 'hero' ? 156 : variant === 'avatar' ? 40 : 84}
        onError={() => setFailed(true)}
      />
    </div>
  );
}
