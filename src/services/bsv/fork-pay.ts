/**
 * Pay the fee for a new cook or a fork so it can go live — browser side.
 *
 * The fee is an ordinary PAID boost (of the post the server names for this
 * claim), so it goes out through the SAME audited pieces a boost uses and this
 * file adds no new way of moving money:
 *   /api/boot-shares  → who gets what, at the cook fee, signed by the server
 *   clientSideBoot    → builds, signs, broadcasts; writes the cook's id into
 *                       the payment's on-chain record
 *   /api/boot-confirm → server verifies the transaction and records it
 * then one extra, money-free step: `activateFork` ties that payment to the
 * cook, checking it against the signed quote.
 *
 * THE RULE INHERITED FROM useBoot (Finding 6): once a payment is broadcast,
 * NEVER build another one for the same fork. The txid + raw transaction are
 * written to the pending-fork list the moment they exist, and every retry
 * re-submits that same payment.
 *
 * Callers MUST be past `requireIdentity()` (CLAUDE.md Hard Rule 7).
 */

import { bootConfirmMessage } from "@/lib/boot-message";
import { spawnMessage } from "@/lib/cooks";
import {
  loadPendingForks,
  type PendingFork,
  type PendingForkQuote,
  reopenPendingFork,
  setPendingForkPayment,
  settlePendingFork,
} from "@/lib/pending-forks";

export type ForkPayResult =
  | { status: "live" }
  | { status: "needs_funds"; balance?: number; fee?: number; price: number }
  /**
   * Paid, but the last step did not finish. Trying again will NOT pay again,
   * as long as the caller passes `payment` back in on the fork (the browser's
   * storage may have refused to keep it).
   */
  | { status: "paid_not_live"; reason: string; payment: NonNullable<PendingFork["payment"]> }
  /** Someone else's payment took the name first. Nothing was paid here. */
  | { status: "name_taken" }
  | { status: "failed"; reason: string };

export interface ForkPayDeps {
  activateFork: (
    cookId: string,
    txid: string,
    payerPubkey: string,
    signature: string,
    proof: { rawTx: string; quote: unknown; token: string }
  ) => Promise<{ ok: boolean; reason?: string }>;
  onStatus?: (status: "paying" | "confirming") => void;
  /** Wait between "has the network seen it yet?" asks. Tests set 0. */
  seenRetryMs?: number;
}

/** How many times to ask whether the network has seen a just-sent payment. */
const SEEN_ATTEMPTS = 6;
const SEEN_RETRY_MS = 1500;

type Store = Pick<Storage, "getItem" | "setItem">;

async function signWith(wif: string, message: string): Promise<{ sig: string; pubkey: string }> {
  const { PrivateKey } = await import("@bsv/sdk");
  const key = PrivateKey.fromWif(wif);
  return {
    sig: key.sign(Array.from(new TextEncoder().encode(message))).toDER("hex") as string,
    pubkey: key.toPublicKey().toString(),
  };
}

/** Confirm an already-broadcast payment with the server, then take the fork live. */
async function finish(
  identity: { wif: string; name: string },
  fork: PendingFork,
  payment: NonNullable<PendingFork["payment"]>,
  store: Store,
  deps: ForkPayDeps
): Promise<ForkPayResult> {
  deps.onStatus?.("confirming");
  try {
    const boot = await signWith(identity.wif, bootConfirmMessage(payment.postId, payment.txid));
    const body = JSON.stringify({
      postId: payment.postId,
      txid: payment.txid,
      rawTx: payment.rawTx,
      booterPubkey: boot.pubkey,
      signature: boot.sig,
      booterName: identity.name,
    });
    const post = () =>
      fetch("/api/boot-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    let res = await post();
    for (let attempt = 0; attempt < 2 && res.status === 503; attempt++) {
      await new Promise((r) => setTimeout(r, 1500));
      res = await post();
    }
    // 409 = this payment is already recorded (fine) — unless it is a conflict.
    if (!res.ok && res.status !== 409) {
      return { status: "paid_not_live", reason: `confirm ${res.status}`, payment };
    }
    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      if (data?.code === "TX_CONFLICT") {
        return { status: "paid_not_live", reason: "conflict", payment };
      }
    }

    const spawn = await signWith(identity.wif, spawnMessage(fork.id, payment.txid));
    // The cook goes live as soon as the network has SEEN the payment. Right
    // after sending that can take a moment, so "not_seen" is asked again a few
    // times before giving up (the payment stays in the waiting list either way).
    let activated: { ok: boolean; reason?: string } = { ok: false, reason: "not_seen" };
    for (let attempt = 0; attempt < SEEN_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, deps.seenRetryMs ?? SEEN_RETRY_MS));
      activated = await deps.activateFork(fork.id, payment.txid, spawn.pubkey, spawn.sig, {
        rawTx: payment.rawTx,
        quote: payment.quote,
        token: payment.token ?? "",
      });
      if (activated.ok || activated.reason !== "not_seen") break;
    }
    if (!activated.ok) {
      reopenPendingFork(store, fork.id);
      return { status: "paid_not_live", reason: activated.reason ?? "not activated", payment };
    }
    // Kept (marked settled), not removed: if the cook is taken back before its
    // block, this same payment must be usable again, never a second one.
    settlePendingFork(store, fork.id);
    return { status: "live" };
  } catch (e) {
    return {
      status: "paid_not_live",
      reason: e instanceof Error ? e.message : String(e),
      payment,
    };
  }
}

/**
 * Pay for `fork` (or finish a payment already made) and take it live.
 * `claim` comes from the server (`getCookStatus`): the caller's own claiming
 * post, and the post the fee must boost.
 */
export async function payForFork(
  identity: { wif: string; address: string; name: string },
  fork: PendingFork,
  claim: { payPostId: number; claimPostId: number },
  store: Store,
  deps: ForkPayDeps
): Promise<ForkPayResult> {
  const payPostId = claim.payPostId;
  // A payment already went out for this fork → never build another.
  // (`fork.payment` first: it is what this screen itself saw go out, even if
  // the browser's storage refused to keep it.)
  const known = fork.payment ?? loadPendingForks(store).find((f) => f.id === fork.id)?.payment;
  if (known) return finish(identity, fork, known, store, deps);

  try {
    deps.onStatus?.("paying");
    const sharesRes = await fetch(
      `/api/boot-shares?postId=${payPostId}&pubkey=${encodeURIComponent(identity.address)}` +
        `&cook=${encodeURIComponent(fork.id)}&claim=${claim.claimPostId}`
    );
    if (sharesRes.status === 409) return { status: "name_taken" };
    if (!sharesRes.ok) return { status: "failed", reason: `shares ${sharesRes.status}` };
    const shares = await sharesRes.json();
    // Without the server's signed quote the payment could not be checked
    // afterwards, so never pay without one.
    if (typeof shares.quote !== "string" || !Array.isArray(shares.shares)) {
      return { status: "failed", reason: "no quote" };
    }
    const quote: PendingForkQuote = {
      cookId: fork.id,
      claimPostId: claim.claimPostId,
      payPostId,
      total: shares.bootPrice,
      shares: (shares.shares as { address: string; sats: number }[]).map((s) => ({
        address: s.address,
        sats: s.sats,
      })),
    };

    const { clientSideBoot, consolidateUtxos } = await import("./client-boot");
    const build = () =>
      clientSideBoot(
        identity.wif,
        identity.address,
        payPostId,
        shares.shares,
        shares.bootPrice,
        undefined,
        shares.postCid,
        fork.id
      );
    let result = await build();
    if (result.status === "needs_consolidation") {
      const tidy = await consolidateUtxos(identity.wif, identity.address);
      if (tidy.status !== "success") return { status: "failed", reason: "could not prepare" };
      result = await build();
    }
    if (result.status === "insufficient_funds") {
      return {
        status: "needs_funds",
        balance: result.balance,
        fee: result.estimatedFee,
        price: shares.bootPrice,
      };
    }
    if (result.status !== "success" || !result.txid || !result.rawTx) {
      return { status: "failed", reason: result.error ?? result.status };
    }

    // The money is out. Write it down BEFORE anything else can fail.
    const payment = {
      txid: result.txid,
      rawTx: result.rawTx,
      postId: payPostId,
      quote,
      token: shares.quote as string,
    };
    setPendingForkPayment(store, fork.id, payment);
    return finish(identity, fork, payment, store, deps);
  } catch (e) {
    return { status: "failed", reason: e instanceof Error ? e.message : String(e) };
  }
}
