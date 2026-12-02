/**
 * Cooks — storage. SERVER-ONLY (takes a better-sqlite3 handle).
 *
 * Three tables, all a rebuildable INDEX over what is already on-chain (post
 * text, see lib/cooks.ts, and paid boosts), never a source of truth for money:
 *   - `cooks`       one row per LIVE cook: its id (normalized tag), display
 *                   name, optional pitch / link / lesson, the cook it forked
 *                   from, the post that founded it, and the payment that took
 *                   it live.
 *   - `cook_posts`  which cook a post is filed under (a post is in at most one).
 *   - `cook_claims` signed spawn / fork posts not paid for yet. A claim holds
 *                   nothing; the first one PAID gets the name.
 *
 * Deliberately NOT here: any payout or split. Nothing in this file moves or
 * assigns money. Who receives the creator share of a boost inside a cook is
 * worked out in `services/fairness/creator.ts`, from these rows.
 */

import { COOK_SEEDS, CURATED_BEFORE } from "@/data/cooks-seed";
import type { Cook, Post } from "@/types";
import type { CookQuote } from "./cook-quote";
import { cookIdFrom, parseCookPost } from "./cooks";
import { normalizePubkey } from "./pubkey";

type Db = import("better-sqlite3").Database;

/** Most posts one cook view loads (chat order, newest kept). */
export const COOK_POSTS_MAX = 500;
/** Most recent post ids returned per cook for the menu's unread counts. */
const RECENT_IDS_MAX = 200;

export function ensureCookTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cooks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'Cook',
      pitch TEXT,
      live_url TEXT,
      lesson TEXT,
      parent_id TEXT,
      founder_post_id INTEGER,
      status TEXT NOT NULL DEFAULT 'live',
      activation_txid TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // A database that got an earlier shape of this table (no status columns)
  // is brought up to date; CREATE TABLE IF NOT EXISTS alone would not do it.
  const columns = new Set(
    (db.prepare("PRAGMA table_info(cooks)").all() as { name: string }[]).map((c) => c.name)
  );
  if (!columns.has("status")) {
    db.exec("ALTER TABLE cooks ADD COLUMN status TEXT NOT NULL DEFAULT 'live'");
  }
  if (!columns.has("activation_txid")) {
    db.exec("ALTER TABLE cooks ADD COLUMN activation_txid TEXT");
  }
  // A paid cook goes live the moment the network has SEEN its payment, and is
  // CONFIRMED once that payment is proven to be in a block (`confirmCook`).
  // `confirmed_height` NULL with an `activation_txid` = live but not yet
  // confirmed: it can still be taken back (`revokeCook`) if the payment is
  // double-spent or never mined, and until then it has no builder.
  if (!columns.has("confirmed_height")) {
    db.exec("ALTER TABLE cooks ADD COLUMN confirmed_height INTEGER");
  }
  if (!columns.has("merkle_path")) {
    db.exec("ALTER TABLE cooks ADD COLUMN merkle_path TEXT");
  }
  if (!columns.has("payment_checked_at")) {
    db.exec("ALTER TABLE cooks ADD COLUMN payment_checked_at INTEGER NOT NULL DEFAULT 0");
  }
  // One payment can take ONE fork live.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_cooks_activation ON cooks(activation_txid) WHERE activation_txid IS NOT NULL"
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS cook_posts (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      cook_id TEXT NOT NULL
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_cook_posts_cook ON cook_posts(cook_id, post_id)");
  // A CLAIM is a signed spawn or fork post that has not been paid for. It holds
  // nothing: any number of accounts can claim the same name, and the name goes
  // to the first claim that is paid (`activateCook`). Keyed by the claiming post.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cook_claims (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      cook_id TEXT NOT NULL,
      name TEXT NOT NULL,
      pitch TEXT,
      parent_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_cook_claims_cook ON cook_claims(cook_id, post_id)");
  // An earlier shape kept an unpaid cook as a `pending` row in `cooks`, which
  // held its name. Move any such rows to claims; `cooks` holds live cooks only.
  const pending = db.prepare("SELECT COUNT(*) AS n FROM cooks WHERE status = 'pending'").get() as {
    n: number;
  };
  if (pending.n > 0) {
    db.transaction(() => {
      db.exec(`
        INSERT OR IGNORE INTO cook_claims (post_id, cook_id, name, pitch, parent_id, created_at)
        SELECT founder_post_id, id, name, pitch, parent_id, created_at FROM cooks
        WHERE status = 'pending' AND founder_post_id IS NOT NULL
          AND founder_post_id IN (SELECT id FROM posts)
      `);
      db.exec(
        "DELETE FROM cook_posts WHERE cook_id IN (SELECT id FROM cooks WHERE status = 'pending')"
      );
      db.exec("DELETE FROM cooks WHERE status = 'pending'");
    })();
  }
}

/**
 * Create the first cooks and file their (untagged, pre-existing) posts.
 * Additive and idempotent: never changes a cook that exists, never re-files a
 * post that is already filed, and skips post numbers that don't exist here or
 * were created after the list was made. Returns how many posts it filed.
 */
export function seedCooks(db: Db): number {
  const addCook = db.prepare(
    "INSERT OR IGNORE INTO cooks (id, name, kind, pitch, live_url, lesson, parent_id, founder_post_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const eligible = db.prepare("SELECT id FROM posts WHERE id = ? AND created_at < ?");
  const file = db.prepare("INSERT OR IGNORE INTO cook_posts (post_id, cook_id) VALUES (?, ?)");
  let filed = 0;
  db.transaction(() => {
    for (const seed of COOK_SEEDS) {
      const present = seed.postIds.filter((id) => eligible.get(id, CURATED_BEFORE));
      addCook.run(
        seed.id,
        seed.name,
        seed.kind,
        seed.pitch ?? null,
        seed.liveUrl ?? null,
        seed.lesson ?? null,
        seed.parent ?? null,
        present[0] ?? null
      );
      for (const id of present) filed += file.run(id, seed.id).changes;
    }
  })();
  return filed;
}

/**
 * File a NEW post by the tag at the start of its text. Call inside the same
 * transaction that inserts the post. Returns what happened, for tests.
 *
 *  - The cook is live: the post is filed into it.
 *  - The cook is not live and the post is a valid fork (`OCnew fork of
 *    OCparent`, parent live) or a valid start (`OCnew spawn`): the post is
 *    recorded as a CLAIM on that name. A claim holds nothing and creates no
 *    cook. The cook exists only once a claim is paid for (`activateCook`).
 *  - Any other tag for a cook that is not live files nothing.
 */
export function fileNewPost(
  db: Db,
  postId: number,
  content: string
): { cookId: string; claimed: boolean } | null {
  const parsed = parseCookPost(content);
  if (!parsed) return null;
  const live = (id: string) =>
    db.prepare("SELECT 1 FROM cooks WHERE id = ? AND status = 'live'").get(id) !== undefined;

  if (live(parsed.cookId)) {
    db.prepare("INSERT OR IGNORE INTO cook_posts (post_id, cook_id) VALUES (?, ?)").run(
      postId,
      parsed.cookId
    );
    return { cookId: parsed.cookId, claimed: false };
  }
  if (parsed.forkOf ? !live(parsed.forkOf) : !parsed.spawn) return null;
  db.prepare(
    "INSERT OR IGNORE INTO cook_claims (post_id, cook_id, name, pitch, parent_id) VALUES (?, ?, ?, ?, ?)"
  ).run(postId, parsed.cookId, parsed.name, parsed.pitch || null, parsed.forkOf ?? null);
  return { cookId: parsed.cookId, claimed: true };
}

interface CookRow {
  id: string;
  name: string;
  kind: string;
  pitch: string | null;
  live_url: string | null;
  lesson: string | null;
  parent_id: string | null;
  parent_name: string | null;
  founder_post_id: number | null;
  activation_txid: string | null;
  confirmed_height: number | null;
  created_at: string;
  builder_name: string | null;
  post_count: number;
  last_post_id: number | null;
  last_active: string | null;
  boot_count: number;
}

/** Every cook, most recently active first, with what the menu needs. */
export function listCooks(db: Db): Cook[] {
  const rows = db
    .prepare(`
      SELECT c.*, parent.name AS parent_name,
        (SELECT fp.author_name FROM posts fp
          WHERE fp.id = c.founder_post_id AND c.confirmed_height IS NOT NULL) AS builder_name,
        COUNT(cp.post_id) AS post_count,
        MAX(cp.post_id) AS last_post_id,
        MAX(p.created_at) AS last_active,
        COALESCE(SUM((SELECT COUNT(*) FROM bootboard b WHERE b.post_id = cp.post_id)), 0) AS boot_count
      FROM cooks c
      LEFT JOIN cooks parent ON parent.id = c.parent_id
      LEFT JOIN cook_posts cp ON cp.cook_id = c.id
      LEFT JOIN posts p ON p.id = cp.post_id
      WHERE c.status = 'live'
      GROUP BY c.id
      ORDER BY COALESCE(MAX(cp.post_id), 0) DESC, c.created_at DESC
    `)
    .all() as CookRow[];
  const recent = db.prepare(
    "SELECT post_id FROM cook_posts WHERE cook_id = ? ORDER BY post_id DESC LIMIT ?"
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    pitch: row.pitch,
    liveUrl: row.live_url,
    lesson: row.lesson,
    parentId: row.parent_id,
    parentName: row.parent_name,
    founderPostId: row.founder_post_id,
    builderName: row.builder_name,
    confirming: row.activation_txid !== null && row.confirmed_height === null,
    createdAt: row.created_at,
    postCount: row.post_count,
    lastPostId: row.last_post_id,
    lastActive: row.last_active,
    bootCount: row.boot_count,
    recentPostIds: (recent.all(row.id, RECENT_IDS_MAX) as { post_id: number }[]).map(
      (r) => r.post_id
    ),
  }));
}

/** A cook's posts in chat order (oldest first); the newest COOK_POSTS_MAX. */
export function cookPosts(db: Db, cookId: string): Post[] {
  const id = cookIdFrom(cookId);
  if (!id) return [];
  const rows = db
    .prepare(`
      SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
      FROM cook_posts cp
      JOIN posts p ON p.id = cp.post_id
      LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
        ON bc.post_id = p.id
      WHERE cp.cook_id = ?
      ORDER BY p.id DESC
      LIMIT ?
    `)
    .all(id, COOK_POSTS_MAX) as Post[];
  return rows.reverse();
}

export interface CookStatus {
  id: string;
  name: string;
  status: "live" | "pending";
  parentId: string | null;
  parentName: string | null;
  /** Waiting only: the post the fee must boost (see `CookClaim.payPostId`). */
  payPostId: number | null;
  /** Waiting only: the asker's own claiming post. */
  claimPostId: number | null;
  /** Live: the asker is its builder. Waiting: always true (it is the asker's own claim). */
  yours: boolean;
}

export interface CookClaim {
  /** The signed spawn or fork post. Its signer becomes the builder if it is paid. */
  postId: number;
  cookId: string;
  name: string;
  pitch: string | null;
  parentId: string | null;
  parentName: string | null;
  /** The claiming post's signer. */
  pubkey: string | null;
  createdAt: string;
  /**
   * The post the fee must boost. A fork of a cook that HAS a builder boosts
   * that cook's first post, so its builder receives the creator share. Every
   * other claim (a new cook, or a fork of a cook nobody paid to start) boosts
   * the claim's own post. The hand-filed list of first cooks never picks who
   * is paid.
   */
  payPostId: number;
  /**
   * The parent is live but its own payment is not in a block yet. It has no
   * builder until then, so a fork of it cannot be paid for yet.
   */
  parentConfirming: boolean;
}

const CLAIM_SELECT = `
  SELECT cl.post_id, cl.cook_id, cl.name, cl.pitch, cl.parent_id, cl.created_at,
    parent.name AS parent_name, p.pubkey AS pubkey,
    CASE WHEN parent.confirmed_height IS NOT NULL AND parent.founder_post_id IS NOT NULL
      THEN parent.founder_post_id ELSE cl.post_id END AS pay_post_id,
    CASE WHEN parent.activation_txid IS NOT NULL AND parent.confirmed_height IS NULL
      THEN 1 ELSE 0 END AS parent_confirming
  FROM cook_claims cl
  JOIN posts p ON p.id = cl.post_id
  LEFT JOIN cooks parent ON parent.id = cl.parent_id AND parent.status = 'live'
`;

interface ClaimRow {
  post_id: number;
  cook_id: string;
  name: string;
  pitch: string | null;
  parent_id: string | null;
  created_at: string;
  parent_name: string | null;
  pubkey: string | null;
  pay_post_id: number;
  parent_confirming: number;
}

function toClaim(row: ClaimRow): CookClaim {
  return {
    postId: row.post_id,
    cookId: row.cook_id,
    name: row.name,
    pitch: row.pitch,
    parentId: row.parent_id,
    parentName: row.parent_name,
    pubkey: row.pubkey,
    createdAt: row.created_at,
    payPostId: row.pay_post_id,
    parentConfirming: row.parent_confirming === 1,
  };
}

/** One claim, by its claiming post. Null if there is none. */
export function cookClaim(db: Db, claimPostId: number): CookClaim | null {
  const row = db.prepare(`${CLAIM_SELECT} WHERE cl.post_id = ?`).get(claimPostId) as
    | ClaimRow
    | undefined;
  return row ? toClaim(row) : null;
}

/** Every claim on a name, oldest first. */
function claimsOn(db: Db, cookId: string): CookClaim[] {
  const rows = db
    .prepare(`${CLAIM_SELECT} WHERE cl.cook_id = ? ORDER BY cl.post_id`)
    .all(cookId) as ClaimRow[];
  return rows.map(toClaim);
}

/** Is there a live cook with this id? */
export function isCookLive(db: Db, cookId: string): boolean {
  return (
    db.prepare("SELECT 1 FROM cooks WHERE id = ? AND status = 'live'").get(cookId) !== undefined
  );
}

/**
 * One cook's status as seen by `pubkey`: live, or the asker's own claim still
 * waiting for its payment. Null when the name is free as far as the asker is
 * concerned (other people's unpaid claims do not hold it).
 */
export function cookStatus(db: Db, cookId: string, pubkey?: string | null): CookStatus | null {
  const id = cookIdFrom(cookId);
  if (!id) return null;
  const asker = normalizePubkey(pubkey);
  const row = db
    .prepare(`
      SELECT c.id, c.name, c.parent_id, c.activation_txid, parent.name AS parent_name,
        founder.pubkey AS founder_pubkey
      FROM cooks c
      LEFT JOIN cooks parent ON parent.id = c.parent_id
      LEFT JOIN posts founder ON founder.id = c.founder_post_id
      WHERE c.id = ? AND c.status = 'live'
    `)
    .get(id) as
    | {
        id: string;
        name: string;
        parent_id: string | null;
        activation_txid: string | null;
        parent_name: string | null;
        founder_pubkey: string | null;
      }
    | undefined;
  if (row) {
    return {
      id: row.id,
      name: row.name,
      status: "live",
      parentId: row.parent_id,
      parentName: row.parent_name,
      payPostId: null,
      claimPostId: null,
      yours:
        asker !== null &&
        row.activation_txid !== null &&
        normalizePubkey(row.founder_pubkey) === asker,
    };
  }
  if (!asker) return null;
  const mine = claimsOn(db, id).find((c) => normalizePubkey(c.pubkey) === asker);
  if (!mine) return null;
  return {
    id,
    name: mine.name,
    status: "pending",
    parentId: mine.parentId,
    parentName: mine.parentName,
    payPostId: mine.payPostId,
    claimPostId: mine.postId,
    yours: true,
  };
}

/** What `activateCook` needs to know about the payment, read from its raw transaction. */
export interface CookPaymentProof {
  /** Every output of the payment (address null for anything that isn't pay-to-address). */
  outputs: { address: string | null; sats: number }[];
  /** The cook named in the payment's own on-chain record (lib/cook-payment.ts). */
  recordCook: string | null;
  /** The address that record says made the payment. */
  recordBooter: string | null;
  /** The post that record says was boosted. */
  recordPostId: number | null;
  /** The fee quote. The CALLER has already verified the server signed it (lib/cook-quote.ts). */
  quote: CookQuote;
}

export type ActivateResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "unknown_cook"
        | "name_taken"
        | "no_payment"
        | "not_founder"
        | "wrong_post"
        | "wrong_payer"
        | "not_paid"
        | "too_old"
        | "wrong_quote"
        | "not_named"
        | "underpaid"
        | "parent_confirming"
        | "used";
    };

/**
 * Take a claimed cook or fork live — only against a RECORDED, PAID fee.
 *
 * `txid` must be a boost that `/api/boot-confirm` already verified and
 * recorded (so the money really moved), and:
 *   - the name is still free. The first claim that is paid gets it; an unpaid
 *     claim never held it;
 *   - the payer (`payerPubkey`; the caller has verified this key signed
 *     `spawnMessage(cookId, txid)`) is the account that signed the claiming
 *     post. One account claims, pays and becomes the cook's BUILDER, so who
 *     the builder is can be read from the chain: the signer of the spawn or
 *     fork post;
 *   - the payment's own on-chain record names that same account as its payer
 *     and the right post (`CookClaim.payPostId`). Both are read from the
 *     transaction, NOT from what was registered with the server:
 *     `/api/boot-confirm` takes the post and the booster from whoever submits
 *     the transaction first, so a stranger who races to register someone
 *     else's broadcast payment (under their own name, or against another
 *     post) must not be able to strand it;
 *   - it was a paid boost, not a server-funded free one, made after the claim;
 *   - it paid the FEE: every share of the quote the server signed for this
 *     claim is present in the transaction's outputs;
 *   - the payment's own on-chain record names this cook, so the link between
 *     payment and cook can be read from the chain;
 *   - it has not already taken another cook live (unique index).
 * Asking again with the same payment after it worked is success, so a retry
 * after a dropped response is harmless.
 */
export function activateCook(
  db: Db,
  input: {
    cookId: string;
    txid: string;
    payerAddress: string;
    payerPubkey: string;
    proof: CookPaymentProof;
    /**
     * The fee in force now. The signed quote must be for at least this much: a
     * quote signed by another run of the server holding the same wallet key
     * but a lower fee must not be accepted here. (So do not RAISE the fee
     * while payments are in flight — a quote from before the raise is refused.)
     */
    minFeeSats?: number;
  }
): ActivateResult {
  const live = db
    .prepare("SELECT activation_txid FROM cooks WHERE id = ? AND status = 'live'")
    .get(input.cookId) as { activation_txid: string | null } | undefined;
  if (live) {
    return live.activation_txid === input.txid ? { ok: true } : { ok: false, reason: "name_taken" };
  }

  const claims = claimsOn(db, input.cookId);
  if (claims.length === 0) return { ok: false, reason: "unknown_cook" };
  const payer = normalizePubkey(input.payerPubkey);
  const mine = claims.filter((c) => payer !== null && normalizePubkey(c.pubkey) === payer);
  if (mine.length === 0) return { ok: false, reason: "not_founder" };

  const boost = db
    .prepare(`
      SELECT b.is_free, b.booted_at
      FROM payouts py JOIN bootboard b ON b.id = py.boot_event_id
      WHERE py.txid = ? LIMIT 1
    `)
    .get(input.txid) as { is_free: number; booted_at: string } | undefined;
  if (!boost) return { ok: false, reason: "no_payment" };

  const { quote, outputs, recordCook, recordBooter, recordPostId } = input.proof;
  const claim = mine.find((c) => c.postId === quote.claimPostId);
  if (!claim || quote.cookId !== input.cookId) return { ok: false, reason: "wrong_quote" };
  // A fork needs its parent to still be there.
  if (claim.parentId !== null && claim.parentName === null) {
    return { ok: false, reason: "unknown_cook" };
  }
  if (recordPostId !== claim.payPostId) return { ok: false, reason: "wrong_post" };
  if (quote.payPostId !== claim.payPostId) return { ok: false, reason: "wrong_quote" };
  if (recordBooter !== input.payerAddress) return { ok: false, reason: "wrong_payer" };
  if (boost.is_free !== 0) return { ok: false, reason: "not_paid" };
  if (boost.booted_at < claim.createdAt) return { ok: false, reason: "too_old" };
  if (recordCook !== input.cookId) return { ok: false, reason: "not_named" };
  if (claim.parentConfirming) return { ok: false, reason: "parent_confirming" };
  if (input.minFeeSats !== undefined && quote.total < input.minFeeSats) {
    return { ok: false, reason: "underpaid" };
  }

  // The fee: everyone the quote names was paid at least what it says.
  const paid = new Map<string, number>();
  for (const out of outputs) {
    if (out.address) paid.set(out.address, (paid.get(out.address) ?? 0) + out.sats);
  }
  const owed = new Map<string, number>();
  for (const share of quote.shares) {
    owed.set(share.address, (owed.get(share.address) ?? 0) + share.sats);
  }
  for (const [address, sats] of owed) {
    if ((paid.get(address) ?? 0) < sats) return { ok: false, reason: "underpaid" };
  }

  try {
    db.transaction(() => {
      db.prepare(
        "INSERT INTO cooks (id, name, kind, pitch, parent_id, founder_post_id, status, activation_txid) VALUES (?, ?, ?, ?, ?, ?, 'live', ?)"
      ).run(
        claim.cookId,
        claim.name,
        claim.parentName ? `Fork of ${claim.parentName}` : "Cook",
        claim.pitch,
        claim.parentId,
        claim.postId,
        input.txid
      );
      db.prepare("INSERT OR IGNORE INTO cook_posts (post_id, cook_id) VALUES (?, ?)").run(
        claim.postId,
        claim.cookId
      );
    })();
    return { ok: true };
  } catch {
    // Either someone else's payment took the name first (primary key), or this
    // payment already took another cook live (unique index).
    return isCookLive(db, input.cookId)
      ? { ok: false, reason: "name_taken" }
      : { ok: false, reason: "used" };
  }
}

/** A live cook whose payment is not proven to be in a block yet. */
export interface UnconfirmedCook {
  id: string;
  txid: string;
  /** When it went live (UTC, SQLite format). */
  createdAt: string;
  /** When its payment was last looked up (ms since epoch; 0 = never). */
  checkedAt: number;
}

/** Live cooks still waiting for their payment's block, least recently checked first. */
export function unconfirmedCooks(db: Db, limit = 5): UnconfirmedCook[] {
  const rows = db
    .prepare(`
      SELECT id, activation_txid AS txid, created_at, payment_checked_at
      FROM cooks
      WHERE status = 'live' AND activation_txid IS NOT NULL AND confirmed_height IS NULL
      ORDER BY payment_checked_at ASC, created_at ASC
      LIMIT ?
    `)
    .all(limit) as { id: string; txid: string; created_at: string; payment_checked_at: number }[];
  return rows.map((r) => ({
    id: r.id,
    txid: r.txid,
    createdAt: r.created_at,
    checkedAt: r.payment_checked_at,
  }));
}

/** Note that a cook's payment was looked up just now. */
export function markCookChecked(db: Db, cookId: string, now: number): void {
  db.prepare("UPDATE cooks SET payment_checked_at = ? WHERE id = ?").run(now, cookId);
}

/**
 * The payment is in a block: the cook is final. From here it has a builder
 * and can be forked. `merklePath` is kept so anyone can re-check the proof.
 * Only ever confirms the cook this exact payment took live.
 */
export function confirmCook(
  db: Db,
  cookId: string,
  txid: string,
  height: number,
  merklePath: string | null
): boolean {
  return (
    db
      .prepare(
        "UPDATE cooks SET confirmed_height = ?, merkle_path = ? WHERE id = ? AND activation_txid = ? AND confirmed_height IS NULL"
      )
      .run(height, merklePath, cookId, txid).changes === 1
  );
}

/**
 * Take back a cook whose payment did not hold (double-spent, refused, or never
 * mined). Only an UNCONFIRMED cook can be revoked, and only for the payment
 * that took it live. The name is free again; the claim that was paid for is
 * still there, so if that same payment does turn up in a block later it can be
 * used again. Posts that were filed into the cook stay ordinary posts.
 */
export function revokeCook(db: Db, cookId: string, txid: string): boolean {
  return db.transaction(() => {
    const gone = db
      .prepare(
        "DELETE FROM cooks WHERE id = ? AND activation_txid = ? AND confirmed_height IS NULL AND status = 'live'"
      )
      .run(cookId, txid).changes;
    if (gone !== 1) return false;
    db.prepare("DELETE FROM cook_posts WHERE cook_id = ?").run(cookId);
    return true;
  })();
}
