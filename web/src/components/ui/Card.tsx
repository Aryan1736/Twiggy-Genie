import type { ReactNode } from 'react';

export interface CardProps {
  variant?: 'default' | 'shadow' | 'flat';
  className?: string;
  children: ReactNode;
}

export function Card({ variant = 'default', className = '', children }: CardProps) {
  const variantClass = variant === 'default' ? '' : `card--${variant}`;
  return <div className={`card ${variantClass} ${className}`.trim()}>{children}</div>;
}
