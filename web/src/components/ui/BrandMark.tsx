export interface BrandMarkProps {
  size?: 'md' | 'sm';
}

export function BrandMark({ size = 'md' }: BrandMarkProps) {
  return (
    <span className={`brand-mark ${size === 'sm' ? 'brand-mark--sm' : ''}`}>
      <span className="brand-mark-twiggy">twiggy</span>{' '}
      <span className="brand-mark-genie">genie.</span>
    </span>
  );
}
