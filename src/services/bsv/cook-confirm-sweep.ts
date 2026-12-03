/**
 * Makes a paid cook final, or takes it back. SERVER-ONLY.
 *
 * A cook goes live the moment the network has SEEN its payment (zero
 * confirmations — `activateFork`). This sweep then follows that payment:
 *
 *   - in a block, and the merkle proof checks out against the block header
 *     from a second service  → `confirmCook`: the cook is final, has a
 *     builder, and can be forked;
 *   - refused by the network (it lost a double-spend) → `revokeCook` at once;
 *   - still not in a block long after it should be, AND a second service
 *     (WhatsOnChain) is sure it does not have the payment → `revokeCook`.
 *
 * So an unconfirmed payment never buys anything that lasts: cheat and the
 * cook is gone, with nothing collected in the meantime (an unconfirmed cook
 * has no builder — `services/fairness/creator.ts`).
 *
 * It never revokes on silence. If the status service cannot be reached, the
 * cook is left alone and looked at again later; only a definite answer, or a
 * definite "not mined" after the deadline, takes a cook back.
 *
 * Like the anchor sweep it has no worker of its own: it is started,
 * fire-and-forget, from ordinary traffic (`GET /api/posts`, `activateFork`),
 * is single-flight for the whole process, and does a bounded amount per run.
 */

import { confirmCook, markCookChecked, revokeCook, unconfirmedCooks } from "@/lib/cooks-db";
import { db as defaultDb } from "@/lib/db";
import { processState } from "@/lib/process-state";
import { fetchTxStatus, paymentStanding, secondOpinion, verifyMined } from "./tx-status";

type DB = typeof defaultDb;

/** Look a payment up at most this often. */
const RECHECK_MS = 20_000;
/**
 * A fee payment pays a normal fee and is mined in the next block or two. One
 * that is still not in a block after this long is not going to be.
 */
export const REVOKE_AFTER_MS = 3 * 60 * 60_000;
const PER_SWEEP = 3;

const sweepState = processState("cook-confirm-sweep", () => ({ inFlight: false }));

/** SQLite's UTC "YYYY-MM-DD HH:MM:SS" → ms since epoch. */
function sqliteUtcMs(value: string): number {
  return Date.parse(`${value.replace(" ", "T")}Z`);
}

export type SweepOutcome = "confirmed" | "revoked" | "waiting";

/** Follow up one unconfirmed cook. Exported for tests. */
export async function checkCookPayment(
  db: DB,
  cook: { id: string; txid: string; createdAt: string },
  now: number
): Promise<SweepOutcome> {
  markCookChecked(db, cook.id, now);
  const status = await fetchTxStatus(cook.txid);
  const standing = paymentStanding(status);

  if (standing === "mined" && status?.merklePath) {
    const height = await verifyMined(cook.txid, status.merklePath);
    if (height !== null && confirmCook(db, cook.id, cook.txid, height, status.merklePath)) {
      return "confirmed";
    }
    return "waiting"; // proof not checkable right now — ask again
  }
  // Mined but no proof handed over yet: never revoke a mined payment.
  if (standing === "mined") return "waiting";
  if (standing === "dead") {
    // A second service must not say it is in a block.
    if ((await secondOpinion(cook.txid)) === "confirmed") return "waiting";
    console.warn(
      `[OpenCook] cook ${cook.id}: payment ${cook.txid.slice(0, 16)}… refused — revoked`
    );
    return revokeCook(db, cook.id, cook.txid) ? "revoked" : "waiting";
  }
  // Only a definite answer counts toward the deadline: `status` is null when
  // the service could not be reached, and silence never revokes.
  const age = now - sqliteUtcMs(cook.createdAt);
  if (status && age > REVOKE_AFTER_MS) {
    // Past the deadline the broadcast service still does not call it mined.
    // Take the cook back only when a second, unrelated service is SURE it does
    // not have the payment at all. If it has it (or cannot be asked), wait.
    if ((await secondOpinion(cook.txid)) !== "absent") return "waiting";
    console.warn(
      `[OpenCook] cook ${cook.id}: payment ${cook.txid.slice(0, 16)}… not mined (${status.txStatus}) — revoked`
    );
    return revokeCook(db, cook.id, cook.txid) ? "revoked" : "waiting";
  }
  return "waiting";
}

/** Fire-and-forget; never throws. Safe to call on every request. */
export async function sweepCookPayments(db: DB = defaultDb): Promise<void> {
  if (sweepState.inFlight) return;
  sweepState.inFlight = true;
  try {
    const now = Date.now();
    const due = unconfirmedCooks(db, PER_SWEEP).filter((c) => now - c.checkedAt >= RECHECK_MS);
    for (const cook of due) {
      await checkCookPayment(db, cook, now);
    }
  } catch (e) {
    console.error("[OpenCook] cook confirm sweep failed", e);
  } finally {
    sweepState.inFlight = false;
  }
}
