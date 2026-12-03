"use server";

import { headers } from "next/headers";
import { screenContent } from "@/lib/content-filter";
import { contentId } from "@/lib/content-id";
import { readCookPayment } from "@/lib/cook-payment";
import { cookQuoteSecret, isCookQuote, verifyCookQuote } from "@/lib/cook-quote";
import { cookPaymentsDisabled } from "@/lib/cook-switch";
import { spawnMessage } from "@/lib/cooks";
import {
  activateCook,
  type CookStatus,
  cookPosts,
  cookStatus,
  fileNewPost,
  listCooks,
} from "@/lib/cooks-db";
import { db } from "@/lib/db";
import { tryConsumeFreeBootForIp } from "@/lib/free-boot-cap";
import {
  hasDisallowedControlChars,
  MAX_POST_LENGTH,
  normalizePostContent,
} from "@/lib/post-content";
import { likePattern, normalizeSearchQuery, SEARCH_LIMIT } from "@/lib/post-search";
import { normalizePubkey } from "@/lib/pubkey";
import { rateLimit } from "@/lib/rate-limit";
import {
  FREE_BOOT_COST_SATS,
  hasDailyBudget,
  postLogCostSats,
  recordDailySpend,
} from "@/lib/server-spend-budget";
import { generateAnonName } from "@/lib/utils";
import { FAIRNESS_CONFIG } from "@/services/fairness/config";

async function getBsvSdk() {
  const { PublicKey, Signature } = await import("@bsv/sdk");
  return { PublicKey, Signature };
}

import { sweepOrphans } from "@/services/bsv/anchor-sweep";
import { sweepCookPayments } from "@/services/bsv/cook-confirm-sweep";
import { logPostOnChain } from "@/services/bsv/onchain";
import { fetchTxStatus, paymentStanding } from "@/services/bsv/tx-status";
import { isServerSpendDisabled } from "@/services/bsv/wallet";
import { executeBoot } from "@/services/fairness/boot-orchestrator";
import { getBootPrice, getBootPriceForUser } from "@/services/fairness/pricing";
import type { BootboardData, BootboardHistoryRow, BootboardRow, Cook, Post } from "@/types";

export interface CreatePostResult {
  ok: boolean;
  reason?:
    | "bad_input"
    | "too_long"
    | "missing_pubkey"
    | "rate_limited"
    | "daily_limit"
    | "paused"
    | "invalid_signature"
    | "rejected_content";
}

export async function createPost(formData: FormData): Promise<CreatePostResult> {
  const raw = formData.get("content");
  if (typeof raw !== "string") return { ok: false, reason: "bad_input" };
  // Cheap pre-normalize bound (worst case every char is a newline → doubled by CRLF).
  if (raw.length > MAX_POST_LENGTH * 2) return { ok: false, reason: "too_long" };
  // Canonical LF + trimmed form — the multipart transport turns LF into CRLF, and the
  // client signed the LF string. This ONE string is verified, screened, stored and
  // logged on-chain. See lib/post-content.ts.
  const content = normalizePostContent(raw);
  if (content.length === 0) return { ok: false, reason: "bad_input" };
  if (content.length > MAX_POST_LENGTH) return { ok: false, reason: "too_long" };
  // Reject (never strip — the client signed these bytes) invisible C0/DEL control
  // chars other than tab/newline: no legit client sends them, and each expands to a
  // 6-byte JSON escape in the immutable on-chain record.
  if (hasDisallowedControlChars(content)) return { ok: false, reason: "bad_input" };

  const author = formData.get("author");
  const authorName =
    typeof author === "string" && /^anon_[a-z0-9]{4}$/.test(author) ? author : generateAnonName();

  const signature = formData.get("signature");
  // One spelling per key (compressed, lower-case hex). Stored as sent, the
  // same key written two ways counted as two contributors paid at one
  // address, and every paid boost then failed to record.
  const pubkey = normalizePubkey(formData.get("pubkey"));
  if (pubkey === null) return { ok: false, reason: "missing_pubkey" };

  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";
  // Per-IP before the signature check (bounds the checking work). The per-key
  // limit comes AFTER it: a key is public, so counted before, anyone could use
  // up someone else's limit and stop them posting.
  const burst = rateLimit(`createPostIp:${ip}`, { limit: 30, windowMs: 60_000 });
  if (!burst.success) return { ok: false, reason: "rate_limited" };

  if (typeof signature !== "string") return { ok: false, reason: "invalid_signature" };
  try {
    const { PublicKey, Signature } = await getBsvSdk();
    const messageBytes = Array.from(new TextEncoder().encode(content));
    const verified = PublicKey.fromString(pubkey).verify(
      messageBytes,
      Signature.fromDER(signature, "hex")
    );
    if (!verified) return { ok: false, reason: "invalid_signature" };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
  const rl = rateLimit(`createPost:${pubkey}`, { limit: 10, windowMs: 60_000 });
  if (!rl.success) return { ok: false, reason: "rate_limited" };

  // Pre-publish content screen (Phase 3, thin-core, illegal-floor only). This is the
  // ONLY point that can stop content reaching the immutable chain — the OP_RETURN is
  // broadcast fire-and-forget right after the insert below. Best-effort + extensible;
  // permissive when CONTENT_DENYLIST is unset. See lib/content-filter.ts.
  if (!screenContent(content).ok) return { ok: false, reason: "rejected_content" };

  // Phase 4 abuse/cost gates — ALL run BEFORE the DB insert, so a refused post is
  // never inserted (the all-posts-on-chain invariant: never store a post we won't
  // fund on-chain). Run after the content screen so a rejected-content attempt
  // doesn't burn a legit user's daily cap.
  const envPostIpLimit = Number(process.env.ONCHAIN_POST_IP_LIMIT);
  const postIpDailyLimit =
    Number.isFinite(envPostIpLimit) && envPostIpLimit > 0 ? envPostIpLimit : 200;
  const ipRl = rateLimit(`postIp:${ip}`, { limit: postIpDailyLimit, windowMs: 24 * 60 * 60_000 });
  if (!ipRl.success) return { ok: false, reason: "daily_limit" };

  // Kill-switch + daily spend ceiling: REFUSE rather than insert-off-chain (a
  // post we can't fund on-chain must not exist). The durable sweep still anchors
  // already-accepted posts; these gates only block NEW acceptance.
  if (isServerSpendDisabled()) return { ok: false, reason: "paused" };
  if (!hasDailyBudget(postLogCostSats(content))) return { ok: false, reason: "paused" };

  const sigStr = typeof signature === "string" ? signature : null;
  const pkStr = typeof pubkey === "string" ? pubkey : null;
  // Chain-reproducible content id (sha256_hex(pubkey \n content)). pkStr is
  // always non-null here — createPost rejects a missing pubkey above.
  const cid = pkStr !== null ? contentId(pkStr, content) : null;

  // One transaction: the post and its cook filing land together.
  const postId = db.transaction(() => {
    const inserted = db
      .prepare(
        "INSERT INTO posts (content, author_name, signature, pubkey, content_id) VALUES (?, ?, ?, ?, ?)"
      )
      .run(content, authorName, sigStr, pkStr, cid);
    const id = inserted.lastInsertRowid as number;
    // Cooks: file the post under the cook its text is tagged with (and create
    // the cook when the post is a valid fork). An index only — the tag is in
    // the signed post text. See lib/cooks.ts.
    fileNewPost(db, id, content);
    return id;
  })();

  // Fire-and-forget: log on-chain, update tx_id if successful

  logPostOnChain({
    content,
    author: authorName,
    signature: sigStr,
    pubkey: pkStr,
    cid,
  })
    .then((txid) => {
      if (txid) {
        db.prepare("UPDATE posts SET tx_id = ? WHERE id = ?").run(txid, postId);
        recordDailySpend(postLogCostSats(content));
      } else {
        console.error(`OpenCook: on-chain logging returned null for post ${postId}`);
      }
    })
    .catch((e) => {
      console.error(`OpenCook: on-chain logging failed for post ${postId}`, e);
    });

  // Durable guarantee: drain any older un-anchored post (this one is too fresh
  // to be swept — see anchor-sweep MIN_AGE). Fire-and-forget, single-flight.
  void sweepOrphans();

  return { ok: true };
}

export async function getPosts(beforeId?: number): Promise<Post[]> {
  if (beforeId !== undefined) {
    return db
      .prepare(`
      SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
      FROM posts p
      LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
        ON bc.post_id = p.id
      WHERE p.id < ?
      ORDER BY p.id DESC
      LIMIT 100
    `)
      .all(beforeId) as Post[];
  }
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    ORDER BY p.id DESC
    LIMIT 100
  `)
    .all() as Post[];
}

export async function getNewPosts(sinceId: number): Promise<Post[]> {
  if (!Number.isInteger(sinceId) || sinceId < 0) return [];
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id > ?
    ORDER BY p.id DESC
  `)
    .all(sinceId) as Post[];
}

/**
 * Get posts that have been updated since the client last saw them.
 * Currently this means posts that recently received a tx_id (on-chain confirmation).
 * Returns posts with id <= sinceId that have a tx_id (the client may have them without tx_id).
 */
export async function getUpdatedPosts(knownIds: number[]): Promise<Post[]> {
  if (!knownIds.length) return [];
  // Only check posts the client already has — return those that now have a tx_id
  const placeholders = knownIds.map(() => "?").join(",");
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id IN (${placeholders}) AND p.tx_id IS NOT NULL
    ORDER BY p.id DESC
  `)
    .all(...knownIds) as Post[];
}

export async function getOlderPosts(beforeId: number): Promise<Post[]> {
  if (!Number.isInteger(beforeId) || beforeId <= 0) return [];
  return getPosts(beforeId);
}

/** Oldest 100 posts, ascending (id 1 first) — the ORIGIN window. */
export async function getOldestPosts(): Promise<Post[]> {
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    ORDER BY p.id ASC
    LIMIT 100
  `)
    .all() as Post[];
}

/** Next 100 posts NEWER than afterId, ascending — ORIGIN mode reads forward. */
export async function getForwardPosts(afterId: number): Promise<Post[]> {
  if (!Number.isInteger(afterId) || afterId < 0) return [];
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id > ?
    ORDER BY p.id ASC
    LIMIT 100
  `)
    .all(afterId) as Post[];
}

/** Every cook, most recently active first (side menu + cook headers). Read-only. */
export async function getCooks(): Promise<Cook[]> {
  return listCooks(db);
}

/** One cook's posts in chat order (oldest first). Read-only. */
export async function getCookPosts(cookId: string): Promise<Post[]> {
  if (typeof cookId !== "string" || cookId.length > 64) return [];
  return cookPosts(db, cookId);
}

/**
 * Is this cook live, or is it the asker's own claim still waiting for its
 * payment? Null when the name is free for the asker. Read-only.
 */
export async function getCookStatus(cookId: string, pubkey?: string): Promise<CookStatus | null> {
  if (typeof cookId !== "string" || cookId.length > 64) return null;
  return cookStatus(db, cookId, typeof pubkey === "string" ? pubkey : null);
}

/** The fee to start or fork a cook, in sats. Read-only. */
export async function getCookFee(): Promise<number> {
  return FAIRNESS_CONFIG.cookFeeSats;
}

/** What the browser sends with a fee payment so it can be checked. */
export interface CookFeeProof {
  /** The payment's raw transaction (public once broadcast). */
  rawTx: string;
  /** The quote the server signed: who is paid what. */
  quote: unknown;
  /** The server's signature over that quote. */
  token: string;
}

/**
 * Take a claimed cook or fork live once its fee is paid.
 *
 * The payment is an ordinary PAID boost, already verified and recorded by
 * `/api/boot-confirm`. Here the payer proves the payment is meant for THIS
 * cook by signing `spawn:<cookId>:<txid>` with the key that paid; the address
 * is DERIVED from the verified pubkey, never taken from the client. The fee
 * itself is checked from the payment's own raw transaction against the quote
 * the server signed for it (`proof`). No money moves in this action.
 */
export async function activateFork(
  cookId: string,
  txid: string,
  payerPubkey: string,
  signature: string,
  proof: CookFeeProof
): Promise<{ ok: boolean; reason?: string }> {
  if (
    typeof cookId !== "string" ||
    cookId.length > 64 ||
    typeof txid !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(txid) ||
    typeof signature !== "string" ||
    !/^[0-9a-fA-F]{16,200}$/.test(signature) ||
    !proof ||
    typeof proof !== "object" ||
    typeof proof.rawTx !== "string" ||
    proof.rawTx.length > 2_000_000 ||
    !/^(?:[0-9a-fA-F]{2})+$/.test(proof.rawTx) ||
    !isCookQuote(proof.quote)
  ) {
    return { ok: false, reason: "bad_input" };
  }
  // Off-switch for a deployment where these payments are not yet signed off.
  if (cookPaymentsDisabled()) return { ok: false, reason: "closed" };
  const quote = proof.quote;
  const pubkey = normalizePubkey(payerPubkey);
  if (!pubkey) return { ok: false, reason: "bad_input" };
  // Per-IP first (each call can cost a lookup at the broadcast service). The
  // per-key limit comes after the signature: counted before it, anyone could
  // spend a payer's limit with junk calls and stall a cook that was paid for.
  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";
  if (!rateLimit(`activateForkIp:${ip}`, { limit: 40, windowMs: 60_000 }).success) {
    return { ok: false, reason: "rate_limited" };
  }

  const cleanTxid = txid.toLowerCase();
  let payerAddress: string;
  try {
    const { PublicKey, Signature } = await getBsvSdk();
    const key = PublicKey.fromString(pubkey);
    const message = Array.from(new TextEncoder().encode(spawnMessage(cookId, cleanTxid)));
    if (!key.verify(message, Signature.fromDER(signature, "hex"))) {
      return { ok: false, reason: "invalid_signature" };
    }
    payerAddress = key.toAddress().toString();
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
  const rl = rateLimit(`activateFork:${pubkey}`, { limit: 20, windowMs: 60_000 });
  if (!rl.success) return { ok: false, reason: "rate_limited" };
  // The quote must be one this server signed, and the transaction must be the
  // recorded payment itself (it hashes to `txid`).
  const secret = cookQuoteSecret();
  if (!secret) return { ok: false, reason: "not_configured" };
  if (!verifyCookQuote(quote, proof.token, secret)) return { ok: false, reason: "wrong_quote" };
  const payment = await readCookPayment(proof.rawTx, cleanTxid);
  if (!payment) return { ok: false, reason: "bad_input" };

  // Zero-confirmation, done safely: the cook goes live NOW, as long as the
  // network has seen this payment and nothing is competing with it. It is made
  // final (or taken back) by the confirm sweep once the block arrives.
  //   not_seen  — not on the network yet, or no answer: the caller asks again;
  //   contested — another transaction is spending the same coins;
  //   payment_failed — the network refused it.
  const standing = paymentStanding(await fetchTxStatus(cleanTxid));
  if (standing === "unknown") return { ok: false, reason: "not_seen" };
  if (standing === "contested") return { ok: false, reason: "contested" };
  if (standing === "dead") return { ok: false, reason: "payment_failed" };

  const result = activateCook(db, {
    cookId,
    txid: cleanTxid,
    payerAddress,
    payerPubkey: pubkey,
    minFeeSats: FAIRNESS_CONFIG.cookFeeSats,
    proof: {
      outputs: payment.outputs,
      recordCook: payment.recordCook,
      recordBooter: payment.recordBooter,
      recordPostId: payment.recordPostId,
      quote,
    },
  });
  if (result.ok) void sweepCookPayments();
  return result;
}

/**
 * Search posts by text: a case-insensitive "contains", newest first.
 *
 * Read-only and public (every post is already public). Rate-limited per IP
 * because, unlike the feed poll, each call scans the posts table. `limited`
 * tells the menu to say "slow down" instead of showing "no results".
 */
export async function searchPosts(
  rawQuery: string
): Promise<{ posts: Post[]; more: boolean; limited?: boolean }> {
  const query = normalizeSearchQuery(rawQuery);
  if (!query) return { posts: [], more: false };

  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";
  const rl = rateLimit(`searchPosts:${ip}`, { limit: 60, windowMs: 60_000 });
  if (!rl.success) return { posts: [], more: false, limited: true };

  const rows = db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.content LIKE ? ESCAPE '\\'
    ORDER BY p.id DESC
    LIMIT ?
  `)
    .all(likePattern(query), SEARCH_LIMIT + 1) as Post[];
  return { posts: rows.slice(0, SEARCH_LIMIT), more: rows.length > SEARCH_LIMIT };
}

/**
 * Authoritative boot counts for a set of (confirmed, visible) posts. Lets the
 * feed poll refresh counts that change from ANY boot source — Bootboard re-boot,
 * another user, a server-funded free boost — not just this client's optimistic
 * +1. Lightweight: returns only `id` + `boot_count`, no post bodies.
 */
export async function getPostCounts(ids: number[]): Promise<{ id: number; boot_count: number }[]> {
  if (!ids.length) return [];
  const placeholders = ids.map(() => "?").join(",");
  return db
    .prepare(`
    SELECT p.id, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id IN (${placeholders})
  `)
    .all(...ids) as { id: number; boot_count: number }[];
}

export async function getBootboard(): Promise<BootboardData> {
  const current = db
    .prepare(`
    SELECT b.*, p.content, p.author_name, p.signature
    FROM bootboard b
    JOIN posts p ON p.id = b.post_id
    WHERE b.held_until IS NULL
    ORDER BY b.booted_at DESC
    LIMIT 1
  `)
    .get() as BootboardRow | undefined;

  const history = db
    .prepare(`
    SELECT b.post_id, b.boosted_by, b.boosted_by_name, b.booted_at, b.held_until,
      CAST((julianday(b.held_until) - julianday(b.booted_at)) * 86400 AS INTEGER) as duration_seconds,
      p.content, p.author_name
    FROM bootboard b
    JOIN posts p ON p.id = b.post_id
    WHERE b.held_until IS NOT NULL
    ORDER BY b.held_until DESC
    LIMIT 50
  `)
    .all() as BootboardHistoryRow[];

  const stats = db
    .prepare(`
    SELECT COUNT(*) as total_boots FROM bootboard
  `)
    .get() as { total_boots: number };

  return { current: current ?? null, history, totalBoots: stats.total_boots };
}

export interface BootPostResult {
  processingMs: number;
  // Present on success
  success?: boolean;
  isFree?: boolean;
  txid?: string;
  recipients?: number;
  // Present when the client must handle payment
  requiresPayment?: boolean;
  bootPrice?: number;
  // Present on failure
  error?: string;
  // Free-boot broadcast timed out — the boot MAY have landed. The client must
  // treat this as "submitted" and NOT offer a retry (a retry double-pays). No
  // `error` is set so the client doesn't show a failure/retry. Phase 2 Build A.
  indeterminate?: boolean;
}

export async function bootPost(
  postId: number,
  boostedBy: string,
  boostedByName: string
): Promise<BootPostResult> {
  const start = performance.now();

  // Input validation
  if (!Number.isInteger(postId) || postId <= 0) return { processingMs: 0, error: "Invalid postId" };
  if (typeof boostedBy !== "string" || boostedBy.length > 200 || boostedBy.trim().length === 0)
    return { processingMs: 0, error: "Invalid boostedBy" };
  if (typeof boostedByName !== "string" || boostedByName.trim().length === 0)
    return { processingMs: 0, error: "Invalid boostedByName" };

  // 30 boots per minute per caller.
  const rl = rateLimit(`bootPost:${boostedBy}`, { limit: 30, windowMs: 60_000 });
  if (!rl.success) return { processingMs: 0, error: "Rate limit exceeded" };

  // Check whether the per-identity grant would make this boot free (server pays)
  // or paid (client must build tx).
  const { isFree: grantAllowsFree, price: bootPrice } = getBootPriceForUser(db, boostedBy);

  // Per-IP cap on SERVER-FUNDED free boots — additive defense that STACKS WITH
  // the per-identity grant (whichever binds first wins). Only consult/consume
  // the IP bucket when the grant would otherwise make this free: paid boots cost
  // the server nothing, so they must NEVER be gated by the IP cap (a paying user
  // can't be blocked). Fails toward PAID. See DECISIONS.md "Per-IP free-boot cap".
  let isFree = grantAllowsFree;
  let effectiveBootPrice = bootPrice;
  if (grantAllowsFree) {
    if (!hasDailyBudget(FREE_BOOT_COST_SATS)) {
      // Daily server-spend ceiling reached → route this free boost to paid (the
      // boost still happens, the user funds it), exactly like grant exhaustion.
      isFree = false;
      effectiveBootPrice = getBootPrice(db);
    } else {
      const hdrs = await headers();
      const ip =
        hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        hdrs.get("x-real-ip")?.trim() ||
        "unknown";
      if (!tryConsumeFreeBootForIp(ip)) {
        // IP cap binds → route to paid, exactly like grant exhaustion. The grant
        // path returns price 0, so recompute the real dynamic price for the client.
        isFree = false;
        effectiveBootPrice = getBootPrice(db);
      }
    }
  }

  if (!isFree) {
    // Paid boot: client must build and broadcast the split transaction itself,
    // then call /api/boot-confirm. Return the price so the client can proceed.
    const processingMs = Math.round((performance.now() - start) * 100) / 100;
    return { processingMs, requiresPayment: true, bootPrice: effectiveBootPrice, isFree: false };
  }

  // Free boot: server wallet pays, orchestrator handles the full workflow.
  const result = await executeBoot(db, postId, boostedBy, boostedByName);

  const processingMs = Math.round((performance.now() - start) * 100) / 100;

  if (!result.success) {
    // Broadcast timed out — the free boot MAY have landed on-chain. Signal the
    // client it's "submitted" (NO error → no "tap to retry", which would rebuild
    // a new tx and double-pay this post). The grant is already consumed; the feed
    // poll surfaces the boot if it landed. See Phase 2 Build A.
    if (result.indeterminate) {
      // Broadcast timed out — the server wallet MAY have spent (the tx may have
      // landed; the grant is consumed, not refunded). Count it against the daily
      // ceiling — over-counting a non-landed tx is the safe direction for a cap.
      recordDailySpend(FREE_BOOT_COST_SATS);
      return { processingMs, indeterminate: true, isFree: true };
    }
    // Step 8: the free grant was exhausted concurrently (another in-flight boot
    // consumed the last slot between the check above and executeBoot's atomic
    // consume) — executeBoot signals this with isFree:false. Route to the paid
    // path so the client transparently builds a paid boot instead of erroring.
    if (!result.isFree) {
      return { processingMs, requiresPayment: true, bootPrice: result.price, isFree: false };
    }
    return { processingMs, error: result.error ?? "Boot failed", isFree: true };
  }

  // Server wallet spent on this free boost — count it against the daily ceiling.
  recordDailySpend(FREE_BOOT_COST_SATS);

  return {
    processingMs,
    success: true,
    isFree: true,
    txid: result.txid,
    recipients: result.recipients,
  };
}
