import { P2PKH, PrivateKey, Script, Transaction, UnlockingScript } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import { bootAuditPayload } from "./boot-audit";
import { opReturnData, readBootRecord, readCookPayment } from "./cook-payment";

const bytes = (text: string) => Array.from(new TextEncoder().encode(text));

/** A record output written exactly the way client-boot.ts writes it. */
function recordScript(payload: string): Script {
  const script = new Script();
  script.writeOpCode(0x00);
  script.writeOpCode(0x6a);
  script.writeBin(bytes(payload));
  return script;
}

function payment(payload: string | null, pay: { address: string; sats: number }[]) {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: "ab".repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new UnlockingScript(),
    sequence: 0xffffffff,
  });
  for (const out of pay) {
    tx.addOutput({ lockingScript: new P2PKH().lock(out.address), satoshis: out.sats });
  }
  if (payload !== null) tx.addOutput({ lockingScript: recordScript(payload), satoshis: 0 });
  return { rawTx: tx.toHex(), txid: tx.id("hex") as string };
}

describe("reading a cook-fee payment back from its transaction", () => {
  const alice = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
  const bob = PrivateKey.fromRandom().toPublicKey().toAddress().toString();

  it("reads who was paid and which cook the payment names", async () => {
    const record = bootAuditPayload({
      postId: 7,
      booter: alice,
      funded: "booter",
      total: 1000,
      postCid: "c".repeat(64),
      cook: "frogrun",
    });
    const { rawTx, txid } = payment(record, [
      { address: alice, sats: 50 },
      { address: bob, sats: 950 },
    ]);
    expect(await readCookPayment(rawTx, txid)).toEqual({
      outputs: [
        { address: alice, sats: 50 },
        { address: bob, sats: 950 },
        { address: null, sats: 0 },
      ],
      recordCook: "frogrun",
      recordBooter: alice,
      recordPostId: 7,
    });
    // The txid is compared without regard to letter case.
    expect((await readCookPayment(rawTx, txid.toUpperCase()))?.recordCook).toBe("frogrun");
  });

  it("an ordinary boost names no cook", async () => {
    const record = bootAuditPayload({ postId: 7, booter: alice, funded: "booter", total: 1000 });
    const { rawTx, txid } = payment(record, [{ address: bob, sats: 1000 }]);
    expect((await readCookPayment(rawTx, txid))?.recordCook).toBeNull();
    const bare = payment(null, [{ address: bob, sats: 1000 }]);
    expect(await readCookPayment(bare.rawTx, bare.txid)).toMatchObject({
      recordCook: null,
      recordBooter: null,
    });
  });

  it("refuses a transaction that is not the one named, and junk", async () => {
    const { rawTx } = payment(null, [{ address: bob, sats: 1000 }]);
    expect(await readCookPayment(rawTx, "0".repeat(64))).toBeNull();
    expect(await readCookPayment("not hex", "0".repeat(64))).toBeNull();
  });

  it("decodes every size of data push, and nothing else", () => {
    for (const length of [1, 75, 76, 255, 256, 70_000]) {
      const data = new Array(length).fill(0x41);
      const script = new Script();
      script.writeOpCode(0x00);
      script.writeOpCode(0x6a);
      script.writeBin(data);
      expect(opReturnData(script.toBinary())).toEqual(data);
    }
    expect(opReturnData([0x6a, 0x01, 0x41])).toBeNull(); // no leading OP_FALSE
    expect(opReturnData([0x00, 0x6a, 0x05, 0x41])).toBeNull(); // push runs past the end
    expect(opReturnData([0x00, 0x6a])).toBeNull();
  });

  it("only a boot_split record can name a cook", () => {
    expect(
      readBootRecord(bytes('{"type":"boot_split","cook":"frogrun","booter":"1A","post_id":7}'))
    ).toEqual({ cook: "frogrun", booter: "1A", postId: 7 });
    expect(readBootRecord(bytes('{"type":"post","cook":"frogrun"}'))).toBeNull();
    expect(readBootRecord(bytes('{"type":"boot_split","cook":5,"post_id":"7"}'))).toEqual({
      cook: null,
      booter: null,
      postId: null,
    });
    expect(readBootRecord(bytes("not json"))).toBeNull();
  });
});
