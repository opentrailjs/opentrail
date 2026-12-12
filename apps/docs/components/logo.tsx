/** The Opentrail mark: a trail of three steps. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <rect x="3" y="14" width="5" height="7" rx="1" fill="currentColor" opacity="0.35" />
      <rect x="9.5" y="9" width="5" height="12" rx="1" fill="currentColor" opacity="0.65" />
      <rect x="16" y="3" width="5" height="18" rx="1" fill="currentColor" />
    </svg>
  );
}
