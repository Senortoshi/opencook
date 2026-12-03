import { FAIRNESS_CONFIG } from "./config";

/** The two `boot_grants` columns that decide whether a boost is free. */
export interface FreeBootGrantRow {
  free_boots_used: number;
  /** When this wallet last used a free boost (ms since 1970, server clock); null = never. */
  last_free_boot_at: number | null;
}

export interface FreeBootStanding {
  /** A free boost is available right now. */
  free: boolean;
  /** Free boosts left out of the one-time allowance (may be > 0 while `free` is false). */
  remaining: number;
  /** When the next free boost opens (ms), or null when one is open now or none are left. */
  nextFreeAt: number | null;
}

/**
 * The ONE place that decides whether a wallet's next boost is free: it still
 * has some of its one-time allowance (`freeBootsPerUser`) AND it has not used a
 * free boost within the last `freeBootCooldownMs` (one per day).
 *
 * Read by `getBootPriceForUser` (the price a wallet is shown and the route
 * `bootPost` takes) and by the atomic consume in `executeBoot` (the check that
 * actually guards the server wallet) — the same function, so the two cannot
 * disagree about the rule.
 *
 * Fails toward PAID: a last-use time in the future (a clock that moved back)
 * reads as "still waiting", never as free.
 */
export function freeBootStanding(
  row: FreeBootGrantRow | undefined,
  now: number = Date.now()
): FreeBootStanding {
  const used = row?.free_boots_used ?? 0;
  const remaining = Math.max(0, FAIRNESS_CONFIG.freeBootsPerUser - used);
  if (remaining === 0) return { free: false, remaining: 0, nextFreeAt: null };
  const last = row?.last_free_boot_at ?? null;
  if (last != null && now - last < FAIRNESS_CONFIG.freeBootCooldownMs) {
    return { free: false, remaining, nextFreeAt: last + FAIRNESS_CONFIG.freeBootCooldownMs };
  }
  return { free: true, remaining, nextFreeAt: null };
}
