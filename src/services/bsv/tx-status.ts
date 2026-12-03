/**
 * Where a transaction stands on the network. SERVER-ONLY.
 *
 * Two questions, two independent sources:
 *   - `fetchTxStatus` asks the broadcast service (ARC, the same one the BSV SDK
 *     broadcasts through) whether the network has SEEN a transaction, whether
 *     another transaction is competing for the same coins, and — once mined —
 *     for the merkle proof.
 *   - `verifyMined` checks that proof against the block header fetched from a
 *     DIFFERENT service (WhatsOnChain). Neither service alone can make the
 *     server believe a payment is in a block when it is not.
 *
 * Kept as its own small module so tests can replace it (no network in tests).
 */

const ARC_BASE = (process.env.ARC_STATUS_BASE ?? "https://arc.gorillapool.io").replace(/\/+$/, "");
// Block headers come from a second, unrelated service on purpose.
const HEADERS_BASE = "https://api.whatsonchain.com/v1/bsv/main";
const TIMEOUT_MS = 8_000;

export interface TxStatus {
  /** ARC's own word, e.g. SEEN_ON_NETWORK, MINED, REJECTED; NOT_FOUND when ARC does not know it. */
  txStatus: string;
  blockHeight: number | null;
  merklePath: string | null;
  competingTxs: string[];
}

/** What a status means for a payment we want to rely on. */
export type PaymentStanding =
  /** The network has it and nothing competes with it. Safe to show at once. */
  | "seen"
  /** In a block (still to be proven with `verifyMined`). */
  | "mined"
  /** Another transaction is spending the same coins. Not safe to rely on. */
  | "contested"
  /** Refused by the network. It will never be mined. */
  | "dead"
  /** Not there yet, or the service has no answer. Ask again. */
  | "unknown";

export function paymentStanding(status: TxStatus | null): PaymentStanding {
  if (!status) return "unknown";
  if (status.txStatus === "REJECTED") return "dead";
  // In a block beats everything: a rival that lost may still be listed.
  if (status.txStatus === "MINED") return "mined";
  if (status.txStatus === "DOUBLE_SPEND_ATTEMPTED" || status.competingTxs.length > 0) {
    return "contested";
  }
  if (status.txStatus === "SEEN_ON_NETWORK") return "seen";
  return "unknown";
}

/** Null when the service could not be reached or gave no usable answer. */
export async function fetchTxStatus(txid: string): Promise<TxStatus | null> {
  if (!/^[0-9a-f]{64}$/.test(txid)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${ARC_BASE}/v1/tx/${txid}`, { signal: controller.signal });
    if (res.status === 404) {
      return { txStatus: "NOT_FOUND", blockHeight: null, merklePath: null, competingTxs: [] };
    }
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.txStatus !== "string") return null;
    return {
      txStatus: body.txStatus,
      blockHeight:
        typeof body.blockHeight === "number" && Number.isSafeInteger(body.blockHeight)
          ? body.blockHeight
          : null,
      merklePath: typeof body.merklePath === "string" && body.merklePath ? body.merklePath : null,
      competingTxs: Array.isArray(body.competingTxs)
        ? body.competingTxs.filter((t): t is string => typeof t === "string")
        : [],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What the SECOND service (WhatsOnChain) says about a transaction. */
export type SecondOpinion =
  /** It has the transaction and it is in a block. */
  | "confirmed"
  /** It has the transaction, not in a block yet. */
  | "known"
  /** It definitely does not have it. */
  | "absent";

/**
 * Ask the second service about `txid`. Null when it could not be reached or
 * gave no clear answer. Used before a cook is taken back, so that the
 * broadcast service alone (a wrong 404, a status that never moves on) can
 * never cost someone a cook they paid for.
 */
export async function secondOpinion(txid: string): Promise<SecondOpinion | null> {
  if (!/^[0-9a-f]{64}$/.test(txid)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${HEADERS_BASE}/tx/hash/${txid}`, { signal: controller.signal });
    if (res.status === 404) return "absent";
    if (!res.ok) return null;
    const body = (await res.json()) as { txid?: unknown; confirmations?: unknown };
    if (typeof body.txid !== "string" || body.txid.toLowerCase() !== txid) return null;
    return typeof body.confirmations === "number" && body.confirmations > 0 ? "confirmed" : "known";
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is `txid` really in the block the proof says? Computes the merkle root from
 * the proof and compares it with that block's header from WhatsOnChain.
 * Returns the block height, or null when the proof does not hold (or the
 * header could not be fetched — the caller simply asks again later).
 */
export async function verifyMined(txid: string, merklePathHex: string): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const { MerklePath } = await import("@bsv/sdk");
    const path = MerklePath.fromHex(merklePathHex);
    // Throws when `txid` is not in the proof at all.
    const root = path.computeRoot(txid);
    const res = await fetch(`${HEADERS_BASE}/block/${path.blockHeight}/header`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const header = (await res.json()) as { merkleroot?: unknown };
    if (typeof header.merkleroot !== "string") return null;
    return header.merkleroot.toLowerCase() === root.toLowerCase() ? path.blockHeight : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
