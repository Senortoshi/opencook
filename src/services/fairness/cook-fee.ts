/**
 * The fee to start or fork a cook — the quote. SERVER-ONLY.
 *
 * The fee is an ordinary paid boost at a fixed, larger price
 * (`FAIRNESS_CONFIG.cookFeeSats`), split the way every boost is: 5% platform,
 * 15% creator share, 80% pool. This file adds no new split and moves no money.
 * It only works out the same split for the fee amount and SIGNS it, so
 * `activateCook` can later check the payment against what was quoted
 * (lib/cook-quote.ts explains why a signed quote and not a fresh calculation).
 *
 * Which post the fee boosts is decided by the claim (`CookClaim.payPostId`,
 * lib/cooks-db.ts), never by the caller.
 */

import { type CookQuote, isCookQuote, signCookQuote } from "@/lib/cook-quote";
import { cookClaim, isCookLive } from "@/lib/cooks-db";
import { FAIRNESS_CONFIG } from "./config";
import { boostCreatorPubkey } from "./creator";
import { calculateSplit } from "./split";
import { calculateWeights } from "./weights";

type Db = import("better-sqlite3").Database;

export type CookFeeQuote =
  | {
      ok: true;
      quote: CookQuote;
      /** The server's signature over `quote`. */
      token: string;
      /** The same shares with their kind, in the order they are signed. */
      shares: { address: string; sats: number; type: string }[];
      /** Chain-reproducible id of the boosted post, for the payment's record. */
      postCid?: string;
    }
  | {
      ok: false;
      reason:
        | "no_claim"
        | "name_taken"
        | "unsigned"
        | "bad_creator"
        | "unquotable"
        | "parent_confirming";
    };

export async function quoteCookFee(
  db: Db,
  input: { cookId: string; claimPostId: number; platformAddress: string; secret: string }
): Promise<CookFeeQuote> {
  const claim = cookClaim(db, input.claimPostId);
  if (!claim || claim.cookId !== input.cookId) return { ok: false, reason: "no_claim" };
  // A fork whose parent is gone cannot be paid for.
  if (claim.parentId !== null && claim.parentName === null)
    return { ok: false, reason: "no_claim" };
  // The parent's own payment is not in a block yet, so it has no builder to pay.
  if (claim.parentConfirming) return { ok: false, reason: "parent_confirming" };
  // Someone else's payment already took the name: do not let this one be paid.
  if (isCookLive(db, claim.cookId)) return { ok: false, reason: "name_taken" };

  const post = db
    .prepare("SELECT id, pubkey, content_id FROM posts WHERE id = ?")
    .get(claim.payPostId) as
    | { id: number; pubkey: string | null; content_id: string | null }
    | undefined;
  if (!post?.pubkey) return { ok: false, reason: "unsigned" };

  const creatorPubkey = boostCreatorPubkey(db, post.id, post.pubkey);
  let creatorAddress: string;
  try {
    const { PublicKey } = await import("@bsv/sdk");
    creatorAddress = PublicKey.fromString(creatorPubkey).toAddress().toString();
  } catch {
    return { ok: false, reason: "bad_creator" };
  }

  const total = FAIRNESS_CONFIG.cookFeeSats;
  const split = calculateSplit(
    total,
    creatorPubkey,
    creatorAddress,
    input.platformAddress,
    calculateWeights(db)
  );
  const shares = [
    split.platform,
    ...(split.creatorBonus.sats > 0 ? [split.creatorBonus] : []),
    ...split.pool,
  ]
    .filter((r) => r.sats > 0)
    .map(({ address, sats, type }) => ({ address, sats, type }));

  const quote: CookQuote = {
    cookId: claim.cookId,
    claimPostId: claim.postId,
    payPostId: claim.payPostId,
    total,
    shares: shares.map(({ address, sats }) => ({ address, sats })),
  };
  // Never sign a quote `activateFork` would later refuse as malformed.
  if (!isCookQuote(quote)) return { ok: false, reason: "unquotable" };
  return {
    ok: true,
    quote,
    token: signCookQuote(quote, input.secret),
    shares,
    postCid: post.content_id ?? undefined,
  };
}
