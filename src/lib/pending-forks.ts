/**
 * Cooks and forks this device started that are still waiting for their payment.
 * (The names say "fork" because forks came first; a cook started from nothing
 * is kept in the same list, with an empty `parentName`.)
 *
 * A cook or fork only goes live once its fee is paid (lib/cooks-db.ts `activateCook`).
 * Between "I made the fork post" and "the payment went through" the person may
 * close the tab, run out of balance, or lose connection — so the browser keeps
 * a small list in localStorage and the side menu offers to finish each one.
 *
 * `payment` is filled in THE MOMENT a payment is broadcast, before anything
 * else: a later retry then re-submits that same payment and never pays twice.
 *
 * Pure: storage is passed in. Nothing here is secret (a raw transaction is
 * public once broadcast), and nothing here moves money.
 */

export const PENDING_FORKS_KEY = "opencook_pending_forks";
export const PENDING_FORKS_EVENT = "opencook:pending-forks";

export interface PendingFork {
  id: string;
  name: string;
  /** The cook this one forks. Empty for a cook started from nothing. */
  parentName: string;
  /**
   * Set once a payment was broadcast for this fork. Never cleared while pending.
   * `quote` + `token` are the fee quote the server signed and this payment
   * paid; they go back to the server with the payment so the fee can be checked.
   */
  payment?: {
    txid: string;
    rawTx: string;
    postId: number;
    quote?: PendingForkQuote;
    token?: string;
  };
  /**
   * Nothing left to do for now (the cook went live, or the name went to
   * someone else), but a payment was made, so the record is KEPT: it holds the
   * only copy of the signed quote, without which that payment could never be
   * used again (a cook taken back, or the name coming free later). Settled
   * forks are not shown as waiting.
   */
  settled?: boolean;
}

/** Same shape as `CookQuote` (lib/cook-quote.ts, server-only). */
export interface PendingForkQuote {
  cookId: string;
  claimPostId: number;
  payPostId: number;
  total: number;
  shares: { address: string; sats: number }[];
}

type Store = Pick<Storage, "getItem" | "setItem">;

export function loadPendingForks(store: Pick<Storage, "getItem">): PendingFork[] {
  try {
    const parsed = JSON.parse(store.getItem(PENDING_FORKS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f): f is PendingFork =>
        !!f &&
        typeof f.id === "string" &&
        typeof f.name === "string" &&
        typeof f.parentName === "string"
    );
  } catch {
    return [];
  }
}

function save(store: Store, forks: PendingFork[]): boolean {
  try {
    const value = JSON.stringify(forks);
    store.setItem(PENDING_FORKS_KEY, value);
    return store.getItem(PENDING_FORKS_KEY) === value;
  } catch {
    return false;
  }
}

/** Remember a fork that was just created (no-op if already listed). */
export function addPendingFork(store: Store, fork: PendingFork): boolean {
  const forks = loadPendingForks(store);
  if (forks.some((f) => f.id === fork.id)) return true;
  return save(store, [...forks, fork]);
}

/**
 * Record the payment that was broadcast for a fork. Returns false if it could
 * not be stored — the caller still continues (the payment is already out), it
 * just can't be resumed from this device.
 */
export function setPendingForkPayment(
  store: Store,
  id: string,
  payment: NonNullable<PendingFork["payment"]>
): boolean {
  const forks = loadPendingForks(store);
  const index = forks.findIndex((f) => f.id === id);
  if (index < 0) return false;
  // Never replace a recorded payment with a different one.
  if (forks[index].payment && forks[index].payment?.txid !== payment.txid) return false;
  forks[index] = { ...forks[index], payment };
  return save(store, forks);
}

/** The forks to show as still waiting for something. */
export function waitingForks(forks: PendingFork[]): PendingFork[] {
  return forks.filter((f) => !f.settled);
}

/**
 * Nothing more to do for this fork right now. One that was PAID for is kept,
 * marked settled (see `PendingFork.settled`); one that never paid is forgotten.
 */
export function settlePendingFork(store: Store, id: string): boolean {
  const forks = loadPendingForks(store);
  const fork = forks.find((f) => f.id === id);
  if (!fork) return true;
  if (!fork.payment) return removePendingFork(store, id);
  return save(
    store,
    forks.map((f) => (f.id === id ? { ...f, settled: true } : f))
  );
}

/** A settled fork needs attention again (its payment is being re-used). */
export function reopenPendingFork(store: Store, id: string): boolean {
  const forks = loadPendingForks(store);
  if (!forks.some((f) => f.id === id && f.settled)) return true;
  return save(
    store,
    forks.map((f) => (f.id === id ? { ...f, settled: false } : f))
  );
}

/** Forget a fork that was never paid for. */
export function removePendingFork(store: Store, id: string): boolean {
  return save(
    store,
    loadPendingForks(store).filter((f) => f.id !== id)
  );
}
