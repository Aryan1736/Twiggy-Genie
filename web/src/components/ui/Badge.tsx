import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'mint' | 'haldi' | 'peach' | 'yellow' | 'danger' | 'preview';

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}

export function Badge({ tone = 'neutral', children, className = '' }: BadgeProps) {
  const toneClass = tone === 'neutral' ? '' : `badge--${tone}`;
  return <span className={`badge ${toneClass} ${className}`.trim()}>{children}</span>;
}
