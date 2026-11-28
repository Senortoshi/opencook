import { afterEach, describe, expect, it } from "vitest";
import {
  type CookQuote,
  cookQuoteSecret,
  isCookQuote,
  signCookQuote,
  verifyCookQuote,
} from "./cook-quote";

const A = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const B = "1dice8EMZmqKvrGE4Qc9bUFf9PX3xaYDp";

const quote: CookQuote = {
  cookId: "frogrun",
  claimPostId: 12,
  payPostId: 12,
  total: 1000,
  shares: [
    { address: A, sats: 50 },
    { address: B, sats: 950 },
  ],
};

describe("cook fee quote", () => {
  const saved = process.env.BSV_SERVER_WIF;
  afterEach(() => {
    if (saved === undefined) delete process.env.BSV_SERVER_WIF;
    else process.env.BSV_SERVER_WIF = saved;
  });

  it("verifies only the exact quote that was signed, with the same secret", () => {
    const token = signCookQuote(quote, "secret");
    expect(verifyCookQuote(quote, token, "secret")).toBe(true);
    expect(verifyCookQuote(quote, token, "other secret")).toBe(false);

    const changed: CookQuote[] = [
      { ...quote, cookId: "frogswim" },
      { ...quote, claimPostId: 13 },
      { ...quote, payPostId: 13 },
      { ...quote, total: 999 },
      { ...quote, shares: [quote.shares[1], quote.shares[0]] },
      {
        ...quote,
        shares: [
          { address: A, sats: 49 },
          { address: B, sats: 951 },
        ],
      },
      {
        ...quote,
        shares: [
          { address: B, sats: 50 },
          { address: B, sats: 950 },
        ],
      },
    ];
    for (const other of changed) expect(verifyCookQuote(other, token, "secret")).toBe(false);
  });

  it("rejects anything that is not a token", () => {
    for (const token of [undefined, null, 5, "", "zz", "0".repeat(63), "G".repeat(64)]) {
      expect(verifyCookQuote(quote, token, "secret")).toBe(false);
    }
  });

  it("checks a quote's shape, including that the shares add up to the total", () => {
    expect(isCookQuote(quote)).toBe(true);
    const bad: unknown[] = [
      null,
      "quote",
      { ...quote, cookId: "Frog Run" },
      { ...quote, claimPostId: 0 },
      { ...quote, payPostId: 1.5 },
      { ...quote, total: 1001 },
      { ...quote, shares: [] },
      { ...quote, shares: [{ address: A, sats: 1000 }, null] },
      { ...quote, shares: [{ address: "nope", sats: 1000 }] },
      {
        ...quote,
        shares: [
          { address: A, sats: -1 },
          { address: B, sats: 1001 },
        ],
      },
    ];
    for (const value of bad) expect(isCookQuote(value)).toBe(false);
  });

  it("has no secret without a server wallet key, and a stable one with it", () => {
    delete process.env.BSV_SERVER_WIF;
    expect(cookQuoteSecret()).toBeNull();
    process.env.BSV_SERVER_WIF = "a-wallet-key";
    const secret = cookQuoteSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(cookQuoteSecret()).toBe(secret);
    // The secret is derived, never the key itself.
    expect(secret).not.toContain("a-wallet-key");
  });
});
