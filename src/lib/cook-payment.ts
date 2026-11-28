/**
 * Read a cook-fee payment back out of its raw transaction. SERVER-ONLY use
 * (it is pure, but only `activateFork` needs it).
 *
 * The transaction is self-proving: its id is the hash of its bytes, so a
 * transaction that hashes to a txid `/api/boot-confirm` already recorded IS
 * that payment. From it we read two things:
 *   - who was paid what (every pay-to-address output);
 *   - which cook, and which payer, the payment's own record names (`cook` and
 *     `booter` in the boot_split record, see lib/boot-audit.ts).
 * The second one is what makes "this payment took this cook live" readable
 * from the chain alone, with nothing kept on a server.
 */

export interface CookPayment {
  outputs: { address: string | null; sats: number }[];
  /** The cook named in the payment's on-chain record. Null when it names none. */
  recordCook: string | null;
  /** The address the record says made the payment. Null when there is no record. */
  recordBooter: string | null;
  /** The post the record says was boosted. Null when there is no record. */
  recordPostId: number | null;
}

interface BootRecord {
  cook: string | null;
  booter: string | null;
  postId: number | null;
}

/** Decode the data of an `OP_FALSE OP_RETURN <push>` script. Null if it isn't one. */
export function opReturnData(script: number[]): number[] | null {
  if (script.length < 3 || script[0] !== 0x00 || script[1] !== 0x6a) return null;
  const op = script[2];
  let length: number;
  let start: number;
  if (op >= 0x01 && op <= 0x4b) {
    length = op;
    start = 3;
  } else if (op === 0x4c && script.length >= 4) {
    length = script[3];
    start = 4;
  } else if (op === 0x4d && script.length >= 5) {
    length = script[3] | (script[4] << 8);
    start = 5;
  } else if (op === 0x4e && script.length >= 7) {
    length = script[3] + script[4] * 2 ** 8 + script[5] * 2 ** 16 + script[6] * 2 ** 24;
    start = 7;
  } else {
    return null;
  }
  if (start + length > script.length) return null;
  return script.slice(start, start + length);
}

/** The `cook`, `booter` and `post_id` named in a boot_split record. Null if it is not one. */
export function readBootRecord(data: number[]): BootRecord | null {
  try {
    const record = JSON.parse(new TextDecoder().decode(new Uint8Array(data)));
    if (!record || typeof record !== "object") return null;
    if (record.type !== "boot_split") return null;
    return {
      cook: typeof record.cook === "string" ? record.cook : null,
      booter: typeof record.booter === "string" ? record.booter : null,
      postId: Number.isSafeInteger(record.post_id) ? record.post_id : null,
    };
  } catch {
    return null;
  }
}

/**
 * Parse `rawTx` and check it hashes to `txid`. Null when it does not parse or
 * is a different transaction.
 */
export async function readCookPayment(rawTx: string, txid: string): Promise<CookPayment | null> {
  try {
    const { Transaction, Utils } = await import("@bsv/sdk");
    const tx = Transaction.fromHex(rawTx);
    if ((tx.id("hex") as string).toLowerCase() !== txid.toLowerCase()) return null;

    let record: BootRecord | null = null;
    const outputs = tx.outputs.map((out) => {
      const sats = out.satoshis ?? 0;
      let address: string | null = null;
      try {
        const chunks = out.lockingScript.chunks;
        // Same pay-to-address match as /api/boot-confirm.
        if (
          chunks.length === 5 &&
          chunks[0].op === 0x76 &&
          chunks[1].op === 0xa9 &&
          chunks[2].op === 20 &&
          chunks[2].data?.length === 20 &&
          chunks[3].op === 0x88 &&
          chunks[4].op === 0xac
        ) {
          address = Utils.toBase58Check(chunks[2].data);
        } else if (record === null) {
          // The first record output is the one that counts.
          const data = opReturnData(out.lockingScript.toBinary());
          if (data) record = readBootRecord(data);
        }
      } catch {
        // not an output we read
      }
      return { address, sats };
    });
    const found = record as BootRecord | null;
    return {
      outputs,
      recordCook: found?.cook ?? null,
      recordBooter: found?.booter ?? null,
      recordPostId: found?.postId ?? null,
    };
  } catch {
    return null;
  }
}
