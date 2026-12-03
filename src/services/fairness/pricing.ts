/**
 * Dynamic boot pricing — scales with active contributor count.
 */

import { FAIRNESS_CONFIG } from "./config";
import { type FreeBootGrantRow, freeBootStanding } from "./free-boot-grant";

const {
  bootPriceFloor,
  bootPriceCeiling,
  satsPerContributor,
  priceCacheTtlMs,
  activeWindowDays,
  minPostsForPricing,
} = FAIRNESS_CONFIG;

let cachedCount: number | null = null;
let cachedAt = 0;

export function calculateBootPrice(activeContributors: number): number {
  const raw = activeContributors * satsPerContributor;
  return Math.max(bootPriceFloor, Math.min(bootPriceCeiling, raw));
}

/**
 * Count ESTABLISHED contributors — pubkeys with >= minPostsForPricing posts in
 * the active window. A drive-by spammer minting one fresh identity per post
 * contributes 1 each and is filtered out, so it can't inflate the price real
 * payers face (Phase 4). Bonus: the HAVING collapses the spam long tail, so this
 * is also cheaper at scale. Uncached — getBootPrice() caches the result.
 */
export function countActiveContributors(
  db: import("better-sqlite3").Database,
  launchTs: string = FAIRNESS_CONFIG.launchTs
): number {
  // Two independent lower bounds on the same column: the 30-day active window AND
  // the launch epoch. Pre-launch posts (backdated genesis seed + pre-launch test
  // posts) are excluded by `created_at >= launchTs`, so they never inflate the
  // dynamic boot price real payers face. Effective floor = max(now-30d, launchTs).
  const row = db
    .prepare(
      `SELECT COUNT(*) as count FROM (
       SELECT pubkey
       FROM posts
       WHERE pubkey IS NOT NULL
       AND created_at > datetime('now', '-' || ? || ' days')
       AND created_at >= ?
       GROUP BY pubkey
       HAVING COUNT(*) >= ?
     )`
    )
    .get(activeWindowDays, launchTs, minPostsForPricing) as { count: number };
  return row.count;
}

export function getBootPrice(db: import("better-sqlite3").Database): number {
  const now = Date.now();
  if (cachedCount === null || now - cachedAt > priceCacheTtlMs) {
    cachedCount = Math.max(1, countActiveContributors(db));
    cachedAt = now;
  }
  return calculateBootPrice(cachedCount);
}

export function getBootPriceForUser(
  db: import("better-sqlite3").Database,
  pubkey: string
): { price: number; isFree: boolean; freeRemaining: number; nextFreeAt: number | null } {
  const price = getBootPrice(db);

  const grant = db
    .prepare("SELECT free_boots_used, last_free_boot_at FROM boot_grants WHERE pubkey = ?")
    .get(pubkey) as FreeBootGrantRow | undefined;

  // `freeRemaining` is what is left of the one-time allowance; `isFree` also
  // needs today's free boost to be unused, so it can be false while some remain.
  const standing = freeBootStanding(grant);

  return {
    price: standing.free ? 0 : price,
    isFree: standing.free,
    freeRemaining: standing.remaining,
    nextFreeAt: standing.nextFreeAt,
  };
}
