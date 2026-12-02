import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTxStatus, paymentStanding, type TxStatus, verifyMined } from "./tx-status";

const status = (txStatus: string, extra: Partial<TxStatus> = {}): TxStatus => ({
  txStatus,
  blockHeight: null,
  merklePath: null,
  competingTxs: [],
  ...extra,
});
const TXID = "ab".repeat(32);

describe("paymentStanding", () => {
  it("only SEEN_ON_NETWORK and MINED count as there", () => {
    expect(paymentStanding(status("SEEN_ON_NETWORK"))).toBe("seen");
    expect(paymentStanding(status("MINED"))).toBe("mined");
  });

  it("an unmined payment with anything competing for the same coins is contested", () => {
    expect(paymentStanding(status("DOUBLE_SPEND_ATTEMPTED"))).toBe("contested");
    expect(paymentStanding(status("SEEN_ON_NETWORK", { competingTxs: [TXID] }))).toBe("contested");
  });

  it("in a block beats a rival that lost", () => {
    expect(paymentStanding(status("MINED", { competingTxs: [TXID] }))).toBe("mined");
  });

  it("a refused payment is dead", () => {
    expect(paymentStanding(status("REJECTED", { competingTxs: [TXID] }))).toBe("dead");
  });

  it("no answer, not found and every in-between stage are unknown", () => {
    expect(paymentStanding(null)).toBe("unknown");
    for (const s of [
      "NOT_FOUND",
      "QUEUED",
      "RECEIVED",
      "STORED",
      "ANNOUNCED_TO_NETWORK",
      "SENT_TO_NETWORK",
      "ACCEPTED_BY_NETWORK",
      "SEEN_IN_ORPHAN_MEMPOOL",
      "MINED_IN_STALE_BLOCK",
      "SOMETHING_NEW",
    ]) {
      expect(paymentStanding(status(s))).toBe("unknown");
    }
  });
});

describe("fetchTxStatus", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (code: number, body: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: code }))
    );

  it("reads the fields it needs and ignores the rest", async () => {
    respond(200, {
      txStatus: "MINED",
      blockHeight: 978109,
      merklePath: "fe00",
      competingTxs: null,
      extraInfo: "",
    });
    expect(await fetchTxStatus(TXID)).toEqual({
      txStatus: "MINED",
      blockHeight: 978109,
      merklePath: "fe00",
      competingTxs: [],
    });
  });

  it("404 is a definite NOT_FOUND; other failures are no answer", async () => {
    respond(404, { status: 404 });
    expect((await fetchTxStatus(TXID))?.txStatus).toBe("NOT_FOUND");
    respond(503, {});
    expect(await fetchTxStatus(TXID)).toBeNull();
    respond(200, { nothing: true });
    expect(await fetchTxStatus(TXID)).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(await fetchTxStatus(TXID)).toBeNull();
  });

  it("never asks about something that is not a txid", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    expect(await fetchTxStatus("../../etc")).toBeNull();
    expect(await fetchTxStatus(TXID.toUpperCase())).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("verifyMined", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a proof that is not a proof verifies nothing, without asking for a header", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    expect(await verifyMined(TXID, "not-hex")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
