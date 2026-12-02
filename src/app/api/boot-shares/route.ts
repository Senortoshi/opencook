import { type NextRequest, NextResponse } from "next/server";
import { cookQuoteSecret } from "@/lib/cook-quote";
import { cookPaymentsDisabled } from "@/lib/cook-switch";
import { cookIdFrom } from "@/lib/cooks";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { getServerAddress } from "@/services/bsv/wallet";
import { quoteCookFee } from "@/services/fairness/cook-fee";
import { boostCreatorPubkey } from "@/services/fairness/creator";
import { getBootPrice, getBootPriceForUser } from "@/services/fairness/pricing";
import { calculateSplit } from "@/services/fairness/split";
import { calculateWeights } from "@/services/fairness/weights";

export async function GET(req: NextRequest) {
  // Rate limit: 30 requests per minute per IP
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const rl = rateLimit(`boot-shares:${ip}`, { limit: 30, windowMs: 60_000 });
  if (!rl.success) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  const { searchParams } = req.nextUrl;
  const postIdParam = searchParams.get("postId");
  const pubkey = searchParams.get("pubkey") ?? "";

  const postId = parseInt(postIdParam ?? "", 10);
  if (!Number.isInteger(postId) || postId <= 0) {
    return NextResponse.json({ error: "Invalid postId" }, { status: 400 });
  }

  // Validate the post exists and is boostable
  const post = db.prepare("SELECT id, pubkey, content_id FROM posts WHERE id = ?").get(postId) as
    | { id: number; pubkey: string | null; content_id: string | null }
    | undefined;

  if (!post) {
    return NextResponse.json({ error: "Post not found" }, { status: 404 });
  }
  if (!post.pubkey) {
    return NextResponse.json({ error: "Post is unsigned — cannot be booted" }, { status: 422 });
  }

  // Require server wallet for split calculation — without it, platform share
  // has no valid destination address
  const platformAddress = getServerAddress();
  if (!platformAddress) {
    return NextResponse.json({ error: "Server wallet not configured" }, { status: 503 });
  }

  // The fee to start or fork a cook: the same split at the cook fee, never
  // free, signed so the payment can be checked against it later
  // (services/fairness/cook-fee.ts). `claim` is the caller's own spawn / fork
  // post; which post the fee boosts is decided by that claim, and `postId`
  // must agree with it.
  const cookParam = searchParams.get("cook");
  if (cookParam !== null) {
    if (cookPaymentsDisabled()) {
      return NextResponse.json(
        { error: "Starting a cook is not open here yet", code: "COOKS_CLOSED" },
        { status: 503 }
      );
    }
    const cookId = cookIdFrom(cookParam);
    const claimPostId = parseInt(searchParams.get("claim") ?? "", 10);
    const secret = cookQuoteSecret();
    if (!cookId || !Number.isInteger(claimPostId) || claimPostId <= 0) {
      return NextResponse.json({ error: "Invalid cook or claim" }, { status: 400 });
    }
    if (!secret) {
      return NextResponse.json({ error: "Server wallet not configured" }, { status: 503 });
    }
    const quoted = await quoteCookFee(db, { cookId, claimPostId, platformAddress, secret });
    if (!quoted.ok) {
      if (quoted.reason === "name_taken") {
        return NextResponse.json(
          { error: "That name is taken", code: "NAME_TAKEN" },
          { status: 409 }
        );
      }
      if (quoted.reason === "parent_confirming") {
        return NextResponse.json(
          {
            error: "That cook is still being confirmed. Try again in a few minutes.",
            code: "PARENT_CONFIRMING",
          },
          { status: 425 }
        );
      }
      return NextResponse.json(
        { error: "Nothing to pay for", code: quoted.reason },
        { status: 404 }
      );
    }
    if (quoted.quote.payPostId !== postId) {
      return NextResponse.json({ error: "Wrong post for this cook" }, { status: 400 });
    }
    return NextResponse.json({
      bootPrice: quoted.quote.total,
      isFree: false,
      freeRemaining: 0,
      shares: quoted.shares,
      postCid: quoted.postCid,
      claimPostId: quoted.quote.claimPostId,
      quote: quoted.token,
    });
  }

  // Dynamic price — base price always needed even if this boot is free (server pays it)
  const basePrice = getBootPrice(db);
  const { price, isFree, freeRemaining } = pubkey
    ? getBootPriceForUser(db, pubkey)
    : { price: basePrice, isFree: false, freeRemaining: 0 };

  // The actual sats that will flow (free boots still cost the server the dynamic price)
  const effectivePrice = isFree ? basePrice : price;

  const weights = calculateWeights(db);

  // Who gets the creator share: the post's author, or inside a cook that has
  // a builder, that builder (services/fairness/creator.ts).
  const creatorPubkey = boostCreatorPubkey(db, post.id, post.pubkey);
  let creatorAddress: string;
  try {
    const { PublicKey } = await import("@bsv/sdk");
    creatorAddress = PublicKey.fromString(creatorPubkey).toAddress().toString();
  } catch {
    return NextResponse.json({ error: "Invalid creator pubkey" }, { status: 422 });
  }

  const split = calculateSplit(
    effectivePrice,
    creatorPubkey,
    creatorAddress,
    platformAddress,
    weights
  );

  // Flatten all recipient shares into a single list for the client
  const shares = [
    split.platform,
    ...(split.creatorBonus.sats > 0 ? [split.creatorBonus] : []),
    ...split.pool,
  ]
    .filter((r) => r.sats > 0)
    .map(({ address, sats, type }) => ({ address, sats, type }));

  return NextResponse.json({
    bootPrice: effectivePrice,
    isFree,
    freeRemaining,
    shares,
    // Chain-reproducible id of the boosted post — echoed into the client-built
    // boot audit record as post_cid (see lib/content-id.ts / lib/boot-audit.ts).
    postCid: post.content_id ?? undefined,
  });
}
