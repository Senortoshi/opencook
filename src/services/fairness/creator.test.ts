import { PrivateKey } from "@bsv/sdk";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureCookTables } from "@/lib/cooks-db";
import { boostCreatorPubkey } from "./creator";
import { calculateSplit } from "./split";

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, author_name TEXT NOT NULL,
    signature TEXT, pubkey TEXT, content_id TEXT, tx_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  ensureCookTables(db);
  return db;
}

const pubkeyOf = (key: PrivateKey) => key.toPublicKey().toString();

describe("boostCreatorPubkey — who gets the creator share of a boost", () => {
  let db: InstanceType<typeof Database>;
  const builder = pubkeyOf(PrivateKey.fromRandom());
  const poster = pubkeyOf(PrivateKey.fromRandom());

  function post(pubkey: string | null, content = "a post"): number {
    return db
      .prepare("INSERT INTO posts (content, author_name, pubkey) VALUES (?, 'anon_t', ?)")
      .run(content, pubkey).lastInsertRowid as number;
  }
  function cook(
    id: string,
    founderPostId: number,
    opts: { status?: "live" | "pending"; paid?: boolean; confirmed?: boolean } = {}
  ): void {
    db.prepare(
      "INSERT INTO cooks (id, name, founder_post_id, status, activation_txid, confirmed_height) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      id,
      founderPostId,
      opts.status ?? "live",
      opts.paid === false ? null : `tx_${id}`,
      opts.paid === false || opts.confirmed === false ? null : 900_000
    );
    db.prepare("INSERT INTO cook_posts (post_id, cook_id) VALUES (?, ?)").run(founderPostId, id);
  }
  function fileInto(id: string, postId: number): void {
    db.prepare("INSERT INTO cook_posts (post_id, cook_id) VALUES (?, ?)").run(postId, id);
  }

  beforeEach(() => {
    db = createTestDb();
  });

  it("a post outside any cook pays its own author", () => {
    const id = post(poster);
    expect(boostCreatorPubkey(db, id, poster)).toBe(poster);
  });

  it("a post inside a paid-for cook pays the cook's builder, not the post's author", () => {
    cook("frogrun", post(builder, "OCfrogrun spawn"));
    const idea = post(poster, "OCfrogrun add a hat");
    fileInto("frogrun", idea);
    expect(boostCreatorPubkey(db, idea, poster)).toBe(builder);
  });

  it("the builder's own first post pays the builder", () => {
    const first = post(builder, "OCfrogrun spawn");
    cook("frogrun", first);
    expect(boostCreatorPubkey(db, first, builder)).toBe(builder);
  });

  it("a hand-filed cook (nobody paid to start it) has no builder: the author is paid", () => {
    cook("froge", post(builder, "the first idea"), { paid: false });
    const idea = post(poster, "OCfroge add a hat");
    fileInto("froge", idea);
    expect(boostCreatorPubkey(db, idea, poster)).toBe(poster);
  });

  it("a cook still waiting for its payment has no builder yet", () => {
    const first = post(builder, "OCfrogrun spawn");
    cook("frogrun", first, { status: "pending", paid: false });
    expect(boostCreatorPubkey(db, first, builder)).toBe(builder);
    const idea = post(poster, "OCfrogrun add a hat");
    fileInto("frogrun", idea);
    expect(boostCreatorPubkey(db, idea, poster)).toBe(poster);
  });

  it("a paid cook whose payment is not in a block yet has no builder: the author is paid", () => {
    const first = post(builder);
    cook("frogrun", first, { confirmed: false });
    const idea = post(poster);
    fileInto("frogrun", idea);
    expect(boostCreatorPubkey(db, idea, poster)).toBe(poster);
    db.prepare("UPDATE cooks SET confirmed_height = 900000 WHERE id = 'frogrun'").run();
    expect(boostCreatorPubkey(db, idea, poster)).toBe(builder);
  });

  it("falls back to the author when the founding post has no usable key", () => {
    cook("froge", post("not-a-key", "the first idea"));
    const idea = post(poster, "OCfroge add a hat");
    fileInto("froge", idea);
    expect(boostCreatorPubkey(db, idea, poster)).toBe(poster);
  });

  it("through the split: 5% platform, 15% to the builder, 80% to the pool", () => {
    cook("frogrun", post(builder, "OCfrogrun spawn"));
    const idea = post(poster, "OCfrogrun add a hat");
    fileInto("frogrun", idea);

    const creator = boostCreatorPubkey(db, idea, poster);
    const split = calculateSplit(10_000, creator, "1Builder", "1Platform", [
      { pubkey: poster, address: "1Poster", weight: 1, postCount: 1 },
      { pubkey: "someone-else", address: "1Else", weight: 1, postCount: 1 },
    ] as Parameters<typeof calculateSplit>[4]);

    expect(split.platform.sats).toBe(500);
    expect(split.creatorBonus).toMatchObject({ pubkey: builder, address: "1Builder", sats: 1500 });
    // The idea's poster is paid by the pool, like every other contributor.
    expect(split.pool.map((p) => [p.address, p.sats])).toEqual([
      ["1Poster", 4000],
      ["1Else", 4000],
    ]);
    expect(split.totalDistributed).toBe(10_000);
  });
});
