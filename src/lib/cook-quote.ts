/**
 * The fee quote for starting or forking a cook. SERVER-ONLY.
 *
 * The fee is an ordinary paid boost, but a bigger one than the boost price, so
 * the server has to be able to tell afterwards that the payment really paid
 * the people it quoted. It cannot simply work the split out again and compare:
 * shares drift every time someone posts or boosts, and a payment that has
 * already gone out must never be refused for that (DECISIONS "Paid-boot
 * confirm records from on-chain outputs").
 *
 * So the server SIGNS the quote it hands out. The browser pays exactly that
 * quote and hands it back with the transaction. `activateCook` then checks the
 * transaction against the signed quote, not against a fresh calculation.
 * Nothing is stored: the signature is the proof the server wrote the quote.
 *
 * The signing secret is derived from the server wallet key, so it survives a
 * redeploy (a payment made before a restart can still be finished after it)
 * and needs no extra setting.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface QuoteShare {
  address: string;
  sats: number;
}

export interface CookQuote {
  /** The cook the fee is for. */
  cookId: string;
  /** The signed post that claims the name (the spawn or fork post). */
  claimPostId: number;
  /** The post the payment boosts. */
  payPostId: number;
  /** The whole fee in sats. Equals the sum of `shares`. */
  total: number;
  /** Who is paid what. */
  shares: QuoteShare[];
}

/** Most recipients a quote may carry (keeps a hostile request small). */
export const QUOTE_MAX_SHARES = 5000;

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{25,40}$/;

/** Is this value shaped like a quote? (Says nothing about who wrote it.) */
export function isCookQuote(value: unknown): value is CookQuote {
  if (!value || typeof value !== "object") return false;
  const q = value as Record<string, unknown>;
  const positiveInt = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (typeof q.cookId !== "string" || !/^[a-z0-9]{3,32}$/.test(q.cookId)) return false;
  if (!positiveInt(q.claimPostId) || !positiveInt(q.payPostId) || !positiveInt(q.total)) {
    return false;
  }
  if (!Array.isArray(q.shares) || q.shares.length === 0 || q.shares.length > QUOTE_MAX_SHARES) {
    return false;
  }
  let sum = 0;
  for (const share of q.shares as unknown[]) {
    if (!share || typeof share !== "object") return false;
    const s = share as Record<string, unknown>;
    if (typeof s.address !== "string" || !ADDRESS_RE.test(s.address)) return false;
    if (!positiveInt(s.sats)) return false;
    sum += s.sats as number;
  }
  return sum === q.total;
}

function canonical(quote: CookQuote): string {
  const shares = quote.shares.map((s) => `${s.address}=${s.sats}`).join(",");
  return `cookquote:v1:${quote.cookId}:${quote.claimPostId}:${quote.payPostId}:${quote.total}:${shares}`;
}

/** The signing secret, or null when the server has no wallet key (then no quotes). */
export function cookQuoteSecret(): string | null {
  const wif = process.env.BSV_SERVER_WIF;
  if (!wif) return null;
  return createHash("sha256").update(`opencook-cook-quote:${wif}`).digest("hex");
}

export function signCookQuote(quote: CookQuote, secret: string): string {
  return createHmac("sha256", secret).update(canonical(quote)).digest("hex");
}

export function verifyCookQuote(quote: CookQuote, token: unknown, secret: string): boolean {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return false;
  const expected = Buffer.from(signCookQuote(quote, secret), "hex");
  const given = Buffer.from(token, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
