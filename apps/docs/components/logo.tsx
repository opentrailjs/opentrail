/** The Opentrail mark: an open O, and the newest event on its trail. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path d="M20.38 11.41A8.4 8.4 0 1 1 12.59 3.62" stroke="currentColor" strokeWidth="3.8" strokeLinecap="round" />
      <circle cx="18.08" cy="5.92" r="2.75" fill="currentColor" />
    </svg>
  );
}
