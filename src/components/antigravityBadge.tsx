// Bright initials, colours and icon for T3 Antigravity accounts (used in Dashboard cards & floating widget).

export type AntigravityIdentity = {
  tag: string;
  color: string;
  displayName: string;
};

const KNOWN_IDENTITIES: Array<{ match: RegExp; tag: string; color: string; displayName: string }> = [
  { match: /^(?:antigravity_)?(?:agy_)?t007(?:_ag)?$/i, tag: 'A7', color: '#ff2e93', displayName: 't007' },
  { match: /^(?:antigravity_)?tramuu(?:_ag)?$/i, tag: 'AR', color: '#06b6d4', displayName: 'tramuu' },
];

const FALLBACK_COLORS = ['#a855f7', '#f59e0b', '#22c55e', '#3b82f6'];

export function antigravityIdentity(
  instanceId: string,
  label?: string,
  customTag?: string | null,
  customColor?: string | null,
): AntigravityIdentity {
  const clean = (label || instanceId)
    .replace(/^antigravity_/i, '')
    .replace(/^agy_/i, '')
    .replace(/_ag$/i, '');
  let base: AntigravityIdentity | null = null;
  for (const entry of KNOWN_IDENTITIES) {
    if (entry.match.test(instanceId) || (label && entry.match.test(label))) {
      base = { tag: entry.tag, color: entry.color, displayName: entry.displayName };
      break;
    }
  }
  if (!base) {
    const parts = clean.split(/[_\-\s]+/).filter(Boolean);
    const tag = (parts.length >= 2
      ? `${parts[0][0]}${parts[1][0]}`
      : clean.slice(0, 2) || 'AG').toUpperCase();
    let hash = 0;
    for (let i = 0; i < instanceId.length; i++) hash = (hash * 31 + instanceId.charCodeAt(i)) >>> 0;
    base = {
      tag,
      color: FALLBACK_COLORS[hash % FALLBACK_COLORS.length],
      displayName: clean || instanceId,
    };
  }
  return {
    tag: customTag?.trim() ? customTag.trim().toUpperCase() : base.tag,
    color: customColor?.trim() ? customColor.trim() : base.color,
    displayName: base.displayName,
  };
}

/** Compact 4-point Antigravity sparkle icon with a bright cyan→violet→pink gradient. */
export function AntigravityIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
      style={{ flex: 'none', display: 'inline-block', verticalAlign: 'middle' }}
    >
      <defs>
        <linearGradient id="ag-spark-grad" x1="1" y1="1" x2="15" y2="15" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22d3ee" />
          <stop offset="52%" stopColor="#c084fc" />
          <stop offset="100%" stopColor="#ff2e93" />
        </linearGradient>
      </defs>
      <path
        d="M8 1.2L9.75 6.25L14.8 8L9.75 9.75L8 14.8L6.25 9.75L1.2 8L6.25 6.25L8 1.2Z"
        fill="url(#ag-spark-grad)"
      />
    </svg>
  );
}
