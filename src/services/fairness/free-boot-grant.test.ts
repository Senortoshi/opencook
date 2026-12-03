import { describe, expect, it } from "vitest";
import { FAIRNESS_CONFIG } from "./config";
import { freeBootStanding } from "./free-boot-grant";

const DAY = FAIRNESS_CONFIG.freeBootCooldownMs;
const LIMIT = FAIRNESS_CONFIG.freeBootsPerUser;
const NOW = 1_800_000_000_000;

describe("freeBootStanding — 15 free boosts, one a day", () => {
  it("the rule is 24 hours", () => {
    expect(DAY).toBe(24 * 60 * 60 * 1000);
  });

  it("a wallet never seen has a free boost and the whole allowance", () => {
    expect(freeBootStanding(undefined, NOW)).toEqual({
      free: true,
      remaining: LIMIT,
      nextFreeAt: null,
    });
  });

  it("a row from before the rule (no time recorded) is free", () => {
    expect(freeBootStanding({ free_boots_used: 3, last_free_boot_at: null }, NOW)).toEqual({
      free: true,
      remaining: LIMIT - 3,
      nextFreeAt: null,
    });
  });

  it("after a free boost the next is not free, and says when it opens", () => {
    const last = NOW - 60_000;
    expect(freeBootStanding({ free_boots_used: 1, last_free_boot_at: last }, NOW)).toEqual({
      free: false,
      remaining: LIMIT - 1,
      nextFreeAt: last + DAY,
    });
  });

  it("is still closed one millisecond before 24 hours, open at 24 hours", () => {
    const last = NOW - DAY;
    expect(freeBootStanding({ free_boots_used: 1, last_free_boot_at: last + 1 }, NOW).free).toBe(
      false
    );
    expect(freeBootStanding({ free_boots_used: 1, last_free_boot_at: last }, NOW).free).toBe(true);
  });

  it("an allowance that is used up is never free, however long ago", () => {
    expect(
      freeBootStanding({ free_boots_used: LIMIT, last_free_boot_at: NOW - 30 * DAY }, NOW)
    ).toEqual({ free: false, remaining: 0, nextFreeAt: null });
    expect(
      freeBootStanding({ free_boots_used: LIMIT + 4, last_free_boot_at: null }, NOW).free
    ).toBe(false);
  });

  it("a last use in the future (clock moved back) reads as waiting, not free", () => {
    const standing = freeBootStanding({ free_boots_used: 1, last_free_boot_at: NOW + 5000 }, NOW);
    expect(standing.free).toBe(false);
    expect(standing.nextFreeAt).toBe(NOW + 5000 + DAY);
  });
});
