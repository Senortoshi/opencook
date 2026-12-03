/**
 * Integration tests for cooks: the first cooks, filing posts by tag, starting
 * and forking a cook, and "a cook is not live, and holds no name, until its fee
 * is paid".
 * In-memory SQLite; on-chain logging and the server wallet are mocked. Fee
 * payments are real transactions (built here, never broadcast).
 */

import { P2PKH, PrivateKey, Script, Transaction, UnlockingScript } from "@bsv/sdk";
import { headers } from "next/headers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/bsv/onchain", () => ({
  logPostOnChain: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/services/bsv/anchor-sweep", () => ({
  sweepOrphans: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/fairness/boot-orchestrator", () => ({
  executeBoot: vi.fn(),
}));
vi.mock("@/services/bsv/wallet", () => ({
  isServerSpendDisabled: vi.fn().mockReturnValue(false),
  getServerAddress: vi.fn().mockReturnValue(null),
}));
// The network's view of a payment. Default: seen, nothing competing — an
// ordinary honest payment a moment after it was sent. `paymentStanding` stays real.
vi.mock("@/services/bsv/tx-status", async (original) => ({
  ...(await original<typeof import("@/services/bsv/tx-status")>()),
  fetchTxStatus: vi.fn(),
  verifyMined: vi.fn(),
  secondOpinion: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["x-forwarded-for", "10.0.0.9"]])),
}));

import { COOK_SEEDS } from "@/data/cooks-seed";
import { bootAuditPayload } from "@/lib/boot-audit";
import { type CookQuote, cookQuoteSecret } from "@/lib/cook-quote";
import { forkPostText, spawnMessage, spawnPostText } from "@/lib/cooks";
import { activateCook, confirmCook, ensureCookTables, seedCooks } from "@/lib/cooks-db";
import { db } from "@/lib/db";
import {
  checkCookPayment,
  REVOKE_AFTER_MS,
  sweepCookPayments,
} from "@/services/bsv/cook-confirm-sweep";
import { fetchTxStatus, secondOpinion, type TxStatus, verifyMined } from "@/services/bsv/tx-status";
import { FAIRNESS_CONFIG } from "@/services/fairness/config";
import { quoteCookFee } from "@/services/fairness/cook-fee";
import { boostCreatorPubkey } from "@/services/fairness/creator";
import { activateFork, createPost, getCookPosts, getCookStatus, getCooks } from "./actions";

// The quote is signed with a secret derived from the server wallet key. A
// throwaway key made here; the wallet itself stays mocked.
process.env.BSV_SERVER_WIF = PrivateKey.fromRandom().toWif();
const PLATFORM = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const FEE = FAIRNESS_CONFIG.cookFeeSats;

const net = (txStatus: string, extra: Partial<TxStatus> = {}): TxStatus => ({
  txStatus,
  blockHeight: null,
  merklePath: null,
  competingTxs: [],
  ...extra,
});
const SEEN = net("SEEN_ON_NETWORK");
const MINED = net("MINED", { blockHeight: 900_000, merklePath: "proof" });

const pubkeyOf = (key: PrivateKey) => key.toPublicKey().toString();
const addressOf = (key: PrivateKey) => key.toPublicKey().toAddress().toString();

function sign(key: PrivateKey, message: string): string {
  return key.sign(Array.from(new TextEncoder().encode(message))).toDER("hex") as string;
}

let keyCounter = 0;
/** Post as a fresh account each time (keeps the per-account rate limit out of the way). */
async function postAs(content: string, key = PrivateKey.fromRandom()) {
  keyCounter++;
  const fd = new FormData();
  fd.set("content", content);
  fd.set("author", `anon_t${keyCounter}`);
  fd.set("pubkey", key.toPublicKey().toString());
  fd.set("signature", sign(key, content));
  const result = await createPost(fd);
  const row = db.prepare("SELECT id FROM posts ORDER BY id DESC LIMIT 1").get() as { id: number };
  return { result, id: row.id };
}

interface Payment {
  txid: string;
  rawTx: string;
  quote: CookQuote;
  token: string;
}

let txCounter = 0;
/**
 * Pay the fee for `payer`'s claim on `cookId`: ask for the signed quote, build
 * the real transaction a browser would (one output per share plus the on-chain
 * record naming the cook), and record it the way /api/boot-confirm does.
 * The options bend one thing at a time, for the refusal tests.
 */
async function payFee(
  cookId: string,
  payer: PrivateKey,
  opts: {
    /** Change the outputs actually paid. */
    outputs?: (shares: { address: string; sats: number }[]) => { address: string; sats: number }[];
    /** The cook written into the payment's record (null = none). */
    recordCook?: string | null;
    /** Register the boost with the server against this post instead of the right one. */
    boostPostId?: number;
    /** The post written into the payment's record, instead of the right one. */
    recordPostId?: number;
    /** Register the boost with the server under this address instead of the payer's. */
    boostedBy?: string;
    /** The payer written into the payment's record, instead of the real one. */
    recordBooter?: string;
    free?: boolean;
    /** Do not record the boost at all. */
    unrecorded?: boolean;
  } = {}
): Promise<Payment> {
  const status = await getCookStatus(cookId, pubkeyOf(payer));
  if (!status || status.claimPostId === null) throw new Error(`no claim on ${cookId}`);
  const quoted = await quoteCookFee(db, {
    cookId,
    claimPostId: status.claimPostId,
    platformAddress: PLATFORM,
    secret: cookQuoteSecret() as string,
  });
  if (!quoted.ok) throw new Error(`no quote: ${quoted.reason}`);

  txCounter++;
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: txCounter.toString(16).padStart(64, "0"),
    sourceOutputIndex: 0,
    unlockingScript: new UnlockingScript(),
    sequence: 0xffffffff,
  });
  const paid = opts.outputs ? opts.outputs(quoted.quote.shares) : quoted.quote.shares;
  for (const share of paid) {
    tx.addOutput({ lockingScript: new P2PKH().lock(share.address), satoshis: share.sats });
  }
  const record = new Script();
  record.writeOpCode(0x00);
  record.writeOpCode(0x6a);
  record.writeBin(
    Array.from(
      new TextEncoder().encode(
        bootAuditPayload({
          postId: opts.recordPostId ?? quoted.quote.payPostId,
          booter: opts.recordBooter ?? addressOf(payer),
          funded: "booter",
          total: quoted.quote.total,
          postCid: quoted.postCid,
          cook: opts.recordCook === undefined ? cookId : (opts.recordCook ?? undefined),
        })
      )
    )
  );
  tx.addOutput({ lockingScript: record, satoshis: 0 });
  const txid = tx.id("hex") as string;

  if (!opts.unrecorded) {
    const boot = db
      .prepare(
        "INSERT INTO bootboard (post_id, boosted_by, boosted_by_name, is_free) VALUES (?,?,?,?)"
      )
      .run(
        opts.boostPostId ?? quoted.quote.payPostId,
        opts.boostedBy ?? addressOf(payer),
        "anon_pay",
        opts.free ? 1 : 0
      );
    db.prepare(
      "INSERT INTO payouts (boot_event_id, recipient_pubkey, recipient_address, amount_sats, payout_type, txid) VALUES (?,?,?,?,?,?)"
    ).run(boot.lastInsertRowid, "platform", PLATFORM, 1, "platform", txid);
  }
  return { txid, rawTx: tx.toHex(), quote: quoted.quote, token: quoted.token };
}

let testIp = 0;

function activate(cookId: string, payment: Payment, payer: PrivateKey, signer = payer) {
  return activateFork(
    cookId,
    payment.txid,
    pubkeyOf(payer),
    sign(signer, spawnMessage(cookId, payment.txid)),
    { rawTx: payment.rawTx, quote: payment.quote, token: payment.token }
  );
}

/** One of the first cooks: filed by hand, nobody paid to start it, so it has no builder. */
function makeParent(): number {
  const founder = db
    .prepare(
      "INSERT INTO posts (content, author_name, pubkey, created_at) VALUES ('the first idea', 'anon_og', 'pk_og', '2026-03-01 00:00:00')"
    )
    .run().lastInsertRowid as number;
  db.prepare(
    "INSERT INTO cooks (id, name, kind, founder_post_id, created_at) VALUES ('froge', 'Froge', 'Cook', ?, '2026-03-01 00:00:00')"
  ).run(founder);
  db.prepare("INSERT INTO cook_posts (post_id, cook_id) VALUES (?, 'froge')").run(founder);
  return founder;
}

/** Start a cook the real way: claim it and pay for it. Returns its first post. */
async function startCook(name: string, builder: PrivateKey): Promise<number> {
  const spawn = await postAs(spawnPostText(name, ""), builder);
  const id = name.toLowerCase();
  const payment = await payFee(id, builder);
  expect(await activate(id, payment, builder)).toEqual({ ok: true });
  expect(confirmCook(db, id, payment.txid, 900_000, null)).toBe(true);
  return spawn.id;
}

describe("cooks — integration", () => {
  beforeEach(() => {
    for (const table of ["payouts", "bootboard", "cook_posts", "cook_claims", "cooks", "posts"]) {
      db.exec(`DELETE FROM ${table}`);
    }
    vi.clearAllMocks();
    vi.mocked(fetchTxStatus).mockResolvedValue(SEEN);
    vi.mocked(verifyMined).mockResolvedValue(900_000);
    // The second service is sure it does not have the payment, unless a test says otherwise.
    vi.mocked(secondOpinion).mockResolvedValue("absent");
    // A fresh address per test, so the per-address limits do not carry over.
    testIp++;
    vi.mocked(headers).mockResolvedValue(
      new Map([["x-forwarded-for", `10.0.${testIp}.9`]]) as unknown as Awaited<
        ReturnType<typeof headers>
      >
    );
  });

  it("seeds the first cooks and files only posts that exist and predate the list", () => {
    // Post 27 exists and is old; post 28 exists but was made AFTER the list (a
    // local test post that merely reuses the number) and must not be filed.
    db.prepare(
      "INSERT INTO posts (id, content, author_name, created_at) VALUES (27, 'https://therealbitcoin.fun/', 'anon_a', '2026-02-24 19:13:00')"
    ).run();
    db.prepare(
      "INSERT INTO posts (id, content, author_name, created_at) VALUES (28, 'unrelated new post', 'anon_b', '2026-12-01 00:00:00')"
    ).run();

    expect(seedCooks(db)).toBe(1);
    expect(seedCooks(db)).toBe(0); // idempotent

    const filed = db.prepare("SELECT post_id, cook_id FROM cook_posts").all();
    expect(filed).toEqual([{ post_id: 27, cook_id: "therealbitcoinfun" }]);
    const count = db.prepare("SELECT COUNT(*) c FROM cooks").get() as { c: number };
    expect(count.c).toBe(COOK_SEEDS.length);
  });

  it("lists live cooks, most recently active first, with their posts in chat order", async () => {
    makeParent();
    const a = await postAs("OCfroge add a hat");
    const b = await postAs("OCfroge and boots");
    await postAs("no tag here");
    expect(a.result).toEqual({ ok: true });

    const cooks = await getCooks();
    expect(cooks).toHaveLength(1);
    expect(cooks[0]).toMatchObject({ id: "froge", name: "Froge", postCount: 3, lastPostId: b.id });
    expect(cooks[0].recentPostIds[0]).toBe(b.id);

    const posts = await getCookPosts("froge");
    expect(posts.map((p) => p.content)).toEqual([
      "the first idea",
      "OCfroge add a hat",
      "OCfroge and boots",
    ]);
    // Any spelling of the tag reaches the same cook.
    expect(await getCookPosts("OCFroge.")).toHaveLength(3);
    expect(await getCookPosts("nope")).toEqual([]);
  });

  it("a tag for a cook that does not exist starts nothing", async () => {
    makeParent();
    await postAs("OCbrandnew my idea");
    expect(await getCooks()).toHaveLength(1);
    expect(await getCookStatus("brandnew")).toBeNull();
  });

  it("a new cook is claimed with `OC<name> spawn`, and exists only once its signer pays the fee", async () => {
    const builder = PrivateKey.fromRandom();
    const builderPubkey = pubkeyOf(builder);

    const spawn = await postAs(spawnPostText("FrogRun", "an endless runner"), builder);
    expect(await getCookStatus("frogrun", builderPubkey)).toEqual({
      id: "frogrun",
      name: "FrogRun",
      status: "pending",
      parentId: null,
      parentName: null,
      // A cook started from nothing is paid for by boosting its own first post.
      payPostId: spawn.id,
      claimPostId: spawn.id,
      yours: true,
    });
    // An unpaid claim is nothing: not listed, no feed, and the name is free to
    // anyone who is not the claimer.
    expect(await getCooks()).toEqual([]);
    expect(await getCookPosts("frogrun")).toEqual([]);
    expect(await getCookStatus("frogrun")).toBeNull();
    expect(await getCookStatus("frogrun", pubkeyOf(PrivateKey.fromRandom()))).toBeNull();
    // A post tagged for it files nowhere.
    await postAs("OCFrogRun too early");
    expect(db.prepare("SELECT COUNT(*) c FROM cook_posts").get()).toEqual({ c: 0 });

    const payment = await payFee("frogrun", builder);
    // The fee is the cook fee, split like any boost: 5% platform, and with an
    // empty pool the rest comes back to the signer as creator of their own post.
    expect(payment.quote.total).toBe(FEE);
    expect(payment.quote.shares).toEqual([
      { address: PLATFORM, sats: Math.floor(FEE * 0.05) },
      { address: addressOf(builder), sats: FEE - Math.floor(FEE * 0.05) },
    ]);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });

    const [cook] = await getCooks();
    expect(cook).toMatchObject({
      id: "frogrun",
      kind: "Cook",
      parentId: null,
      pitch: "an endless runner",
      founderPostId: spawn.id,
      postCount: 1,
    });
    // Live at once, on a payment the network has only SEEN — but not final:
    // no builder yet, so there is nothing to collect if the payment fails.
    expect(cook.confirming).toBe(true);
    expect(cook.builderName).toBeNull();
    expect(await getCookStatus("frogrun", builderPubkey)).toMatchObject({
      status: "live",
      yours: true,
    });
    // Asking again after a dropped reply is harmless.
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });

    const poster = PrivateKey.fromRandom();
    const idea = await postAs("OCFrogRun add a double jump", poster);
    expect(boostCreatorPubkey(db, idea.id, pubkeyOf(poster))).toBe(pubkeyOf(poster));

    // The block arrives and its proof checks out: the cook is final.
    vi.mocked(fetchTxStatus).mockResolvedValue(MINED);
    // (`activate` already started one look-up; let it finish, then make the cook due again.)
    await new Promise((r) => setTimeout(r, 0));
    db.exec("UPDATE cooks SET payment_checked_at = 0");
    await sweepCookPayments(db);
    const [final] = await getCooks();
    expect(final.confirming).toBe(false);
    expect(final.builderName).toMatch(/^anon_/);
    expect(
      db.prepare("SELECT confirmed_height, merkle_path FROM cooks WHERE id = 'frogrun'").get()
    ).toEqual({ confirmed_height: 900_000, merkle_path: "proof" });

    // From now on, a boost of ANYONE's post inside the cook pays its builder.
    expect(boostCreatorPubkey(db, idea.id, pubkeyOf(poster))).toBe(builderPubkey);
    // A post outside the cook still pays its own author.
    const outside = await postAs("an ordinary post", poster);
    expect(boostCreatorPubkey(db, outside.id, pubkeyOf(poster))).toBe(pubkeyOf(poster));
  });

  it("a claim does not hold the name: the first one PAID for gets it", async () => {
    const first = PrivateKey.fromRandom();
    const second = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", "claimed first, never paid"), first);
    const theirs = await postAs(spawnPostText("FrogRun", "paid first"), second);

    // Both claims stand side by side, each paid for through its own post.
    expect((await getCookStatus("frogrun", pubkeyOf(second)))?.payPostId).toBe(theirs.id);

    // A payment the first claimer made in the same moment...
    const late = await payFee("frogrun", first);
    // ...loses to the one that is taken live first.
    expect(await activate("frogrun", await payFee("frogrun", second), second)).toEqual({
      ok: true,
    });
    expect(await activate("frogrun", late, first)).toEqual({ ok: false, reason: "name_taken" });

    const [cook] = await getCooks();
    expect(cook).toMatchObject({ id: "frogrun", founderPostId: theirs.id, pitch: "paid first" });
    // The first claimer now sees a live cook that is not theirs, and can no
    // longer get a quote to pay for it.
    expect(await getCookStatus("frogrun", pubkeyOf(first))).toMatchObject({
      status: "live",
      yours: false,
    });
    const claim = db
      .prepare("SELECT MIN(post_id) AS id FROM cook_claims WHERE cook_id = 'frogrun'")
      .get() as { id: number };
    expect(
      await quoteCookFee(db, {
        cookId: "frogrun",
        claimPostId: claim.id,
        platformAddress: PLATFORM,
        secret: cookQuoteSecret() as string,
      })
    ).toEqual({ ok: false, reason: "name_taken" });
    // A new spawn post for a live name is just a post into that cook.
    await postAs(spawnPostText("FrogRun", "mine now"), first);
    expect(await getCookPosts("frogrun")).toHaveLength(2);
  });

  it("a fork of a cook that has a builder pays that builder", async () => {
    const builder = PrivateKey.fromRandom();
    const parentPost = await startCook("Froge", builder);
    const forker = PrivateKey.fromRandom();

    const fork = await postAs(forkPostText("FrogRun", "Froge", "an endless runner"), forker);
    expect(await getCookStatus("frogrun", pubkeyOf(forker))).toEqual({
      id: "frogrun",
      name: "FrogRun",
      status: "pending",
      parentId: "froge",
      parentName: "Froge",
      payPostId: parentPost,
      claimPostId: fork.id,
      yours: true,
    });
    expect((await getCooks()).map((c) => c.id)).toEqual(["froge"]); // not listed yet

    const payment = await payFee("frogrun", forker);
    // The creator share of the fee goes to the parent's builder.
    expect(payment.quote.payPostId).toBe(parentPost);
    expect(payment.quote.shares).toEqual([
      { address: PLATFORM, sats: Math.floor(FEE * 0.05) },
      { address: addressOf(builder), sats: FEE - Math.floor(FEE * 0.05) },
    ]);
    expect(await activate("frogrun", payment, forker)).toEqual({ ok: true });

    const cooks = await getCooks();
    expect(cooks.map((c) => c.id)).toEqual(["frogrun", "froge"]);
    expect(cooks[0]).toMatchObject({
      kind: "Fork of Froge",
      parentId: "froge",
      pitch: "an endless runner",
      founderPostId: fork.id,
      postCount: 1,
    });
    // The fork is live at once; it gets its own builder when its block arrives.
    expect(cooks[0].confirming).toBe(true);
    expect(cooks[0].builderName).toBeNull();
    expect(confirmCook(db, "frogrun", payment.txid, 900_001, null)).toBe(true);
    expect((await getCooks())[0].builderName).toMatch(/^anon_/);
  });

  it("a fork of one of the first, hand-filed cooks is paid through the fork's own post", async () => {
    // Nobody paid to start the parent, so the hand-kept list must not decide
    // who receives the creator share of the fork fee.
    const founder = makeParent();
    const forker = PrivateKey.fromRandom();
    const fork = await postAs(forkPostText("FrogRun", "Froge", ""), forker);

    const status = await getCookStatus("frogrun", pubkeyOf(forker));
    expect(status?.payPostId).toBe(fork.id);
    expect(status?.payPostId).not.toBe(founder);

    const payment = await payFee("frogrun", forker);
    expect(payment.quote.shares.map((s) => s.address)).toEqual([PLATFORM, addressOf(forker)]);
    expect(await activate("frogrun", payment, forker)).toEqual({ ok: true });
    const cooks = await getCooks();
    expect(cooks[0]).toMatchObject({ id: "frogrun", kind: "Fork of Froge", parentId: "froge" });
    expect(cooks[1].builderName).toBeNull(); // the hand-filed parent still has no builder
  });

  it("only the account that signed the claim can pay to take the cook live", async () => {
    const builder = PrivateKey.fromRandom();
    const stranger = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);

    // The builder's own real payment, pointed at by somebody with no claim.
    const payment = await payFee("frogrun", builder);
    expect(await activate("frogrun", payment, stranger)).toEqual({
      ok: false,
      reason: "not_founder",
    });
    expect(await getCooks()).toEqual([]);
  });

  it("refuses a payment that is not a real, own, paid fee for this claim", async () => {
    const other = (await postAs("another post")).id;
    const builder = PrivateKey.fromRandom();
    const stranger = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const refused = (reason: string) => ({ ok: false, reason });

    // Never recorded by /api/boot-confirm.
    expect(
      await activate("frogrun", await payFee("frogrun", builder, { unrecorded: true }), builder)
    ).toEqual(refused("no_payment"));
    // A boost of some other post (the payment's own record says so).
    expect(
      await activate("frogrun", await payFee("frogrun", builder, { recordPostId: other }), builder)
    ).toEqual(refused("wrong_post"));
    // A server-funded free boost is not a payment.
    expect(
      await activate("frogrun", await payFee("frogrun", builder, { free: true }), builder)
    ).toEqual(refused("not_paid"));
    // Somebody else's payment (its own record names them): the builder can
    // sign, but did not pay it.
    const theirs = await payFee("frogrun", builder, { recordBooter: addressOf(stranger) });
    expect(await activate("frogrun", theirs, builder)).toEqual(refused("wrong_payer"));
    // Claiming to be the payer without their key.
    expect(await activate("frogrun", theirs, stranger, builder)).toEqual(
      refused("invalid_signature")
    );
    // A boost made BEFORE the claim existed cannot be reused.
    const early = await payFee("frogrun", builder);
    db.prepare("UPDATE bootboard SET booted_at = '2000-01-01 00:00:00'").run();
    expect(await activate("frogrun", early, builder)).toEqual(refused("too_old"));

    // THE FEE. Paying the platform but keeping the rest:
    const short = await payFee("frogrun", builder, {
      outputs: (shares) => shares.filter((s) => s.address === PLATFORM),
    });
    expect(await activate("frogrun", short, builder)).toEqual(refused("underpaid"));
    // Paying everyone one sat less than quoted:
    const shaved = await payFee("frogrun", builder, {
      outputs: (shares) => shares.map((s) => ({ ...s, sats: s.sats - 1 })),
    });
    expect(await activate("frogrun", shaved, builder)).toEqual(refused("underpaid"));
    // Sending the money to an address the quote does not name:
    const diverted = await payFee("frogrun", builder, {
      outputs: (shares) => shares.map((s) => ({ ...s, address: addressOf(stranger) })),
    });
    expect(await activate("frogrun", diverted, builder)).toEqual(refused("underpaid"));

    // THE QUOTE must be the one the server signed.
    const good = await payFee("frogrun", builder);
    const cheaper: CookQuote = {
      ...good.quote,
      total: 2,
      shares: [
        { address: PLATFORM, sats: 1 },
        { address: addressOf(builder), sats: 1 },
      ],
    };
    expect(await activate("frogrun", { ...good, quote: cheaper }, builder)).toEqual(
      refused("wrong_quote")
    );
    expect(await activate("frogrun", { ...good, token: "0".repeat(64) }, builder)).toEqual(
      refused("wrong_quote")
    );

    // THE ON-CHAIN RECORD must name this cook.
    expect(
      await activate("frogrun", await payFee("frogrun", builder, { recordCook: null }), builder)
    ).toEqual(refused("not_named"));
    expect(
      await activate("frogrun", await payFee("frogrun", builder, { recordCook: "other" }), builder)
    ).toEqual(refused("not_named"));

    // A transaction that is not the recorded payment, and plain junk.
    expect(await activate("frogrun", { ...good, rawTx: short.rawTx }, builder)).toEqual(
      refused("bad_input")
    );
    expect(
      await activateFork("frogrun", "zz", "nope", "00", { rawTx: "", quote: null, token: "" })
    ).toEqual(refused("bad_input"));

    expect(await getCooks()).toEqual([]);
    // And the honest payment still works after all of that.
    expect(await activate("frogrun", good, builder)).toEqual({ ok: true });
  });

  it("a stranger who registers the builder's payment first cannot strand it", async () => {
    // /api/boot-confirm takes the booster AND the post from whoever submits a
    // transaction first. Someone watching for fee payments could submit the
    // builder's broadcast payment themselves, under their own name and against
    // some other post. Payer and post are read from the payment itself, so it
    // still counts.
    const builder = PrivateKey.fromRandom();
    const stranger = PrivateKey.fromRandom();
    const elsewhere = (await postAs("some other post", stranger)).id;
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder, {
      boostedBy: addressOf(stranger),
      boostPostId: elsewhere,
    });

    expect(await activate("frogrun", payment, stranger)).toEqual({
      ok: false,
      reason: "not_founder",
    });
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
  });

  it("one payment takes one cook live, not two", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    await postAs(spawnPostText("FrogSwim", ""), builder);

    const payment = await payFee("frogrun", builder);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
    // The same payment cannot be pointed at the other claim: its quote and its
    // on-chain record both name frogrun.
    expect((await activate("frogswim", payment, builder)).ok).toBe(false);
    expect(await getCookStatus("frogswim", pubkeyOf(builder))).toMatchObject({ status: "pending" });
    // A second, separate payment does it.
    expect(await activate("frogswim", await payFee("frogswim", builder), builder)).toEqual({
      ok: true,
    });
  });

  it("does not go live on a payment the network has not seen, is contesting, or refused", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);

    for (const [status, reason] of [
      [null, "not_seen"], // the status service gave no answer
      [net("NOT_FOUND"), "not_seen"],
      [net("ANNOUNCED_TO_NETWORK"), "not_seen"],
      [net("DOUBLE_SPEND_ATTEMPTED"), "contested"],
      [net("SEEN_ON_NETWORK", { competingTxs: ["ab".repeat(32)] }), "contested"],
      [net("REJECTED"), "payment_failed"],
    ] as const) {
      vi.mocked(fetchTxStatus).mockResolvedValue(status);
      expect(await activate("frogrun", payment, builder)).toEqual({ ok: false, reason });
      expect(await getCooks()).toEqual([]);
    }
    // Once the network has it, the very same payment works.
    vi.mocked(fetchTxStatus).mockResolvedValue(SEEN);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
  });

  it("takes the cook back when its payment is refused: the name is free again", async () => {
    const cheat = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), cheat);
    const payment = await payFee("frogrun", cheat);
    expect(await activate("frogrun", payment, cheat)).toEqual({ ok: true });
    await postAs("OCFrogRun a post while it was up");

    // The cheat's own double-spend wins; the fee payment is refused.
    vi.mocked(fetchTxStatus).mockResolvedValue(net("REJECTED"));
    expect(
      await checkCookPayment(
        db,
        { id: "frogrun", txid: payment.txid, createdAt: "2026-12-02 00:00:00" },
        Date.now()
      )
    ).toBe("revoked");
    expect(await getCooks()).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) c FROM cook_posts").get()).toEqual({ c: 0 });
    // That payment cannot bring it back…
    expect(await activate("frogrun", payment, cheat)).toEqual({
      ok: false,
      reason: "payment_failed",
    });
    // …and an honest account can have the name.
    const honest = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), honest);
    vi.mocked(fetchTxStatus).mockResolvedValue(SEEN);
    expect(await activate("frogrun", await payFee("frogrun", honest), honest)).toEqual({
      ok: true,
    });
  });

  it("revokes only on a definite answer; a confirmed cook is never revoked", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
    const created = (
      db.prepare("SELECT created_at FROM cooks WHERE id = 'frogrun'").get() as {
        created_at: string;
      }
    ).created_at;
    const cook = { id: "frogrun", txid: payment.txid, createdAt: created };
    const late = Date.parse(`${created.replace(" ", "T")}Z`) + REVOKE_AFTER_MS + 60_000;

    // Within the deadline, an unmined payment just waits.
    expect(await checkCookPayment(db, cook, Date.now())).toBe("waiting");
    // Past the deadline but the service is unreachable: silence never revokes.
    vi.mocked(fetchTxStatus).mockResolvedValue(null);
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    // Mined, but the proof cannot be checked right now: never revoke a mined payment.
    vi.mocked(fetchTxStatus).mockResolvedValue(MINED);
    vi.mocked(verifyMined).mockResolvedValue(null);
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    vi.mocked(fetchTxStatus).mockResolvedValue(net("MINED", { blockHeight: 900_000 }));
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    expect((await getCooks()).map((c) => c.id)).toEqual(["frogrun"]);

    // Proof holds → confirmed, and from then on nothing takes it back.
    vi.mocked(fetchTxStatus).mockResolvedValue(MINED);
    vi.mocked(verifyMined).mockResolvedValue(900_000);
    expect(await checkCookPayment(db, cook, late)).toBe("confirmed");
    vi.mocked(fetchTxStatus).mockResolvedValue(net("REJECTED"));
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    expect((await getCooks()).map((c) => c.id)).toEqual(["frogrun"]);
  });

  it("a payment still not in a block long after it should be takes the cook back", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
    const created = (
      db.prepare("SELECT created_at FROM cooks WHERE id = 'frogrun'").get() as {
        created_at: string;
      }
    ).created_at;
    const late = Date.parse(`${created.replace(" ", "T")}Z`) + REVOKE_AFTER_MS + 60_000;
    vi.mocked(fetchTxStatus).mockResolvedValue(net("NOT_FOUND"));
    expect(
      await checkCookPayment(db, { id: "frogrun", txid: payment.txid, createdAt: created }, late)
    ).toBe("revoked");
    expect(await getCooks()).toEqual([]);
  });

  it("a cook cannot be forked for money until its own payment is confirmed", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("Froge", ""), builder);
    const parentPayment = await payFee("froge", builder);
    expect(await activate("froge", parentPayment, builder)).toEqual({ ok: true });

    const forker = PrivateKey.fromRandom();
    const fork = await postAs(forkPostText("FrogRun", "Froge", ""), forker);
    const ask = () =>
      quoteCookFee(db, {
        cookId: "frogrun",
        claimPostId: fork.id,
        platformAddress: PLATFORM,
        secret: cookQuoteSecret() as string,
      });
    expect(await ask()).toEqual({ ok: false, reason: "parent_confirming" });
    expect(confirmCook(db, "froge", parentPayment.txid, 900_000, null)).toBe(true);
    expect(await ask()).toMatchObject({ ok: true });
  });

  it("refuses a signed quote for less than the fee in force", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);
    const { readCookPayment } = await import("@/lib/cook-payment");
    const read = await readCookPayment(payment.rawTx, payment.txid);
    if (!read) throw new Error("unreadable payment");
    const input = {
      cookId: "frogrun",
      txid: payment.txid,
      payerAddress: addressOf(builder),
      payerPubkey: pubkeyOf(builder),
      proof: {
        outputs: read.outputs,
        recordCook: read.recordCook,
        recordBooter: read.recordBooter,
        recordPostId: read.recordPostId,
        quote: payment.quote,
      },
    };
    // The same honest payment, judged by a server whose fee is higher than the quote.
    expect(activateCook(db, { ...input, minFeeSats: FEE + 1 })).toEqual({
      ok: false,
      reason: "underpaid",
    });
    expect(activateCook(db, { ...input, minFeeSats: FEE })).toEqual({ ok: true });
  });

  it("a fork needs a live parent, and a live name just files the post", async () => {
    makeParent();
    await postAs("OCghost fork of OCnowhere\nno such parent");
    expect(db.prepare("SELECT COUNT(*) c FROM cook_claims").get()).toEqual({ c: 0 });

    // A name that is only claimed, not paid for, cannot be forked.
    await postAs(spawnPostText("FrogRun", ""));
    await postAs(forkPostText("FrogSwim", "FrogRun", ""));
    expect(
      db.prepare("SELECT COUNT(*) c FROM cook_claims WHERE cook_id = 'frogswim'").get()
    ).toEqual({ c: 0 });

    // `froge` is live: this is an ordinary post into froge, not a new cook.
    await postAs("OCfroge fork of OCfroge");
    expect((await getCooks()).map((c) => c.id)).toEqual(["froge"]);
    expect(await getCookPosts("froge")).toHaveLength(2);
  });

  it("an unpaid cook left by the earlier shape becomes a claim and frees its name", async () => {
    const squatter = PrivateKey.fromRandom();
    const post = db
      .prepare("INSERT INTO posts (content, author_name, pubkey) VALUES (?, 'anon_s', ?)")
      .run("OCFrogRun spawn", pubkeyOf(squatter)).lastInsertRowid as number;
    db.prepare(
      "INSERT INTO cooks (id, name, kind, founder_post_id, status) VALUES ('frogrun', 'FrogRun', 'Cook', ?, 'pending')"
    ).run(post);
    db.prepare("INSERT INTO cook_posts (post_id, cook_id) VALUES (?, 'frogrun')").run(post);

    ensureCookTables(db);

    expect(db.prepare("SELECT COUNT(*) c FROM cooks").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) c FROM cook_posts").get()).toEqual({ c: 0 });
    expect(await getCookStatus("frogrun")).toBeNull();
    expect(await getCookStatus("frogrun", pubkeyOf(squatter))).toMatchObject({
      status: "pending",
      claimPostId: post,
    });
  });

  it("takes a cook back after the deadline only when a second service is sure the payment is gone", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
    const created = (
      db.prepare("SELECT created_at FROM cooks WHERE id = 'frogrun'").get() as {
        created_at: string;
      }
    ).created_at;
    const cook = { id: "frogrun", txid: payment.txid, createdAt: created };
    const late = Date.parse(`${created.replace(" ", "T")}Z`) + REVOKE_AFTER_MS + 60_000;

    // The broadcast service has lost track of it, but the second one has it.
    vi.mocked(fetchTxStatus).mockResolvedValue(net("NOT_FOUND"));
    vi.mocked(secondOpinion).mockResolvedValue("known");
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    vi.mocked(secondOpinion).mockResolvedValue("confirmed");
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    // The second service cannot be asked: wait.
    vi.mocked(secondOpinion).mockResolvedValue(null);
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    // "Refused" from the broadcast service, yet the second one has it in a block: wait.
    vi.mocked(fetchTxStatus).mockResolvedValue(net("REJECTED"));
    vi.mocked(secondOpinion).mockResolvedValue("confirmed");
    expect(await checkCookPayment(db, cook, late)).toBe("waiting");
    expect((await getCooks()).map((c) => c.id)).toEqual(["frogrun"]);

    // Both agree it is gone.
    vi.mocked(fetchTxStatus).mockResolvedValue(net("NOT_FOUND"));
    vi.mocked(secondOpinion).mockResolvedValue("absent");
    expect(await checkCookPayment(db, cook, late)).toBe("revoked");
  });

  it("a stranger's junk calls cannot use up a payer's limit and stall a paid cook", async () => {
    const builder = PrivateKey.fromRandom();
    await postAs(spawnPostText("FrogRun", ""), builder);
    const payment = await payFee("frogrun", builder);
    // 25 calls naming the payer's key, signed by someone else (more than the
    // per-key limit of 20), from another address.
    const stranger = PrivateKey.fromRandom();
    vi.mocked(headers).mockResolvedValue(
      new Map([["x-forwarded-for", "10.9.9.9"]]) as unknown as Awaited<ReturnType<typeof headers>>
    );
    for (let i = 0; i < 25; i++) {
      expect((await activate("frogrun", payment, builder, stranger)).ok).toBe(false);
    }
    vi.mocked(headers).mockResolvedValue(
      new Map([["x-forwarded-for", "10.8.8.8"]]) as unknown as Awaited<ReturnType<typeof headers>>
    );
    expect(await activate("frogrun", payment, builder)).toEqual({ ok: true });
  });

  it("stores one spelling per key: upper-case is stored lower-case, the long form is refused", async () => {
    const key = PrivateKey.fromRandom();
    const canonical = key.toPublicKey().toString();
    const post = async (spelling: string) => {
      const fd = new FormData();
      fd.set("content", "hello");
      fd.set("author", "anon_abcd");
      fd.set("pubkey", spelling);
      fd.set("signature", sign(key, "hello"));
      return createPost(fd);
    };
    expect(await post(canonical.toUpperCase())).toMatchObject({ ok: true });
    expect(db.prepare("SELECT pubkey FROM posts").all()).toEqual([{ pubkey: canonical }]);
    // The uncompressed (65-byte) form of a key is not accepted at all.
    expect(await post(`04${"ab".repeat(64)}`)).toMatchObject({ ok: false });
    expect(db.prepare("SELECT COUNT(*) c FROM posts").get()).toEqual({ c: 1 });
  });
});
