/**
 * Who receives the creator share of a boost (15% today, `config.ts`).
 *
 * THE RULE (DECISIONS "A cook pays its builder, not the idea's poster"):
 *   - a post OUTSIDE a cook → the post's own author, as always;
 *   - a post INSIDE a cook that has a builder → the cook's builder;
 *   - a post inside a cook with NO builder → the post's own author.
 *
 * A cook has a builder only once its payment is CONFIRMED (proven to be in a
 * block, `confirmCook`). A paid cook is live the moment the network has seen
 * the payment, but until the block it could still be taken back, so boosts
 * inside it pay the boosted post's author — there is nothing to collect from a
 * cook whose payment does not hold.
 *
 * A cook's BUILDER is the account that signed the post that started it
 * (`OC<name> spawn` or `OC<name> fork of OC<parent>`) and paid to take it live.
 * `activateCook` only accepts the payment from that same account, so the
 * builder can be read from the chain alone: the signer of the spawn or fork
 * post. Nobody at OpenCook picks or approves a builder.
 *
 * The first cooks were filed by hand (`data/cooks-seed.ts`) and nobody paid to
 * start them, so they have NO builder: a hand-kept list must never decide who
 * is paid. A boost inside one of them pays the boosted post's author, exactly
 * as it did before cooks existed.
 *
 * This only chooses WHICH pubkey the existing split pays. The percentages, the
 * pool and the platform cut are untouched (`split.ts`).
 */

import { normalizePubkey } from "@/lib/pubkey";

type Db = import("better-sqlite3").Database;

/**
 * The pubkey the creator share of a boost of `postId` goes to.
 * `postPubkey` is the boosted post's own signer, returned whenever the post is
 * not in a cook that has a builder.
 */
export function boostCreatorPubkey(db: Db, postId: number, postPubkey: string): string {
  const row = db
    .prepare(`
      SELECT founder.pubkey AS pubkey
      FROM cook_posts cp
      JOIN cooks c ON c.id = cp.cook_id
      JOIN posts founder ON founder.id = c.founder_post_id
      WHERE cp.post_id = ? AND c.status = 'live' AND c.confirmed_height IS NOT NULL
    `)
    .get(postId) as { pubkey: string | null } | undefined;
  // Returned exactly as stored, so it matches the same account's entry in the
  // contributor pool (`weights.ts` reads the same column).
  return row?.pubkey && normalizePubkey(row.pubkey) ? row.pubkey : postPubkey;
}
