/** Longest timeout Discord allows. */
export const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const PART = /(\d+)\s*([smhdw])/gy;

/**
 * Parses a timeout duration such as "10m", "2h", "1d12h" or "1w". Returns milliseconds, or undefined when the
 * text is not a duration or is outside 1 minute to 28 days.
 */
export function parseDuration(text: string): number | undefined {
  const input = text.trim().toLowerCase().replace(/\s+/g, '');
  if (input === '') return undefined;
  PART.lastIndex = 0;
  let total = 0;
  let consumed = 0;
  for (let match = PART.exec(input); match; match = PART.exec(input)) {
    total += Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
    consumed = PART.lastIndex;
  }
  if (consumed !== input.length) return undefined;
  if (total < UNIT_MS.m || total > MAX_TIMEOUT_MS) return undefined;
  return total;
}

/** "1d 2h 30m" style text for replies, DMs and the mod-log. */
export function formatDuration(ms: number): string {
  const parts: string[] = [];
  let rest = Math.round(ms / 1000);
  for (const [unit, size] of [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]] as const) {
    const n = Math.floor(rest / size);
    if (n > 0) parts.push(`${n}${unit}`);
    rest -= n * size;
  }
  return parts.join(' ') || '0s';
}
