"use client";

import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BootIcon } from "@/components/icons/BootIcon";
import { useBootContext } from "@/contexts/BootContext";
import { useIdentityContext } from "@/contexts/IdentityContext";
import { useBoot } from "@/hooks/useBoot";
import { bootBurst } from "@/lib/boot-burst";
import { cookTagFor } from "@/lib/cooks";
import { isLongPost } from "@/lib/post-content";
import { clockTime, dayKey, dayLabel } from "@/lib/utils";
import type { Cook, Post } from "@/types";
import { Manifesto } from "./Manifesto";

// ── Inline amber spinner (16px, Tailwind animate-spin) ───────────────────────

function BootSpinner() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="animate-spin text-amber-400"
    >
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeOpacity="0.25" />
      <path
        d="M12 2a10 10 0 0 1 10 10"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ── Status label map ─────────────────────────────────────────────────────────

const STATUS_LABEL: Record<string, string> = {
  pending: "",
  sending: "Sending...",
  retrying: "Retrying...",
  preparing: "Preparing...",
};

// ── Boot button ──────────────────────────────────────────────────────────────

interface BootButtonProps {
  postId: number;
  bootCount: number;
  postPubkey: string | null;
  bootPrice: number;
  freeBootsRemaining: number;
  onBooted?: () => void;
  onFundNeeded?: (address: string, balance?: number, fee?: number) => void;
  onFreeBootUsed?: () => void;
}

function BootButton({
  postId,
  bootCount,
  postPubkey,
  bootPrice,
  freeBootsRemaining,
  onBooted,
  onFundNeeded,
  onFreeBootUsed,
}: BootButtonProps) {
  const { identity, requireIdentity } = useIdentityContext();
  const { bootingPostId, bootStatus, throttled, consolidationWarningDismissed } = useBootContext();
  const { boot } = useBoot({ onBooted, onFundNeeded, onFreeBootUsed });
  const [optimisticBoots, setOptimisticBoots] = useState(0);
  const prevBootCountRef = useRef(bootCount);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Goes up by one each time a boost of this post lands: replays the icon's bump.
  const [bumps, setBumps] = useState(0);

  useEffect(() => {
    setOptimisticBoots(0);
  }, []);

  // When the authoritative bootCount advances (the live-count poll caught up —
  // it already includes our own boot), clear the optimistic offset so we don't
  // double-count (would briefly show authoritative + 1). Live counts from other
  // sources also land here. See "Option B — live authoritative counts".
  useEffect(() => {
    if (bootCount > prevBootCountRef.current) setOptimisticBoots(0);
    prevBootCountRef.current = bootCount;
  }, [bootCount]);

  const isFree = freeBootsRemaining > 0;
  const canBoot = !!postPubkey;

  // Is this specific button currently booting?
  const isThisBooting = bootingPostId === postId;
  // Is any boot in progress (including this one)?
  const anyBooting = bootingPostId !== null;
  // Should this button be dimmed (another post is booting OR throttled)?
  const isDimmed = (anyBooting && !isThisBooting) || throttled;

  const showExtended =
    isThisBooting &&
    (bootStatus === "sending" || bootStatus === "retrying" || bootStatus === "preparing");

  const showConsolidationHint =
    isThisBooting && bootStatus === "preparing" && !consolidationWarningDismissed;

  async function handleBoot() {
    if (!postPubkey || anyBooting || throttled) return;
    // Opens SignInModal if locked; caller retaps after signing in.
    if (!requireIdentity() || !identity) return;
    setOptimisticBoots((prev) => prev + 1);
    const result = await boot(postId, identity);
    if (!result.success) {
      setOptimisticBoots((prev) => Math.max(0, prev - 1));
      return;
    }
    // Landed: bump the icon and send a few boots flying from it.
    setBumps((n) => n + 1);
    const box = buttonRef.current?.getBoundingClientRect();
    if (box) bootBurst(box.left + box.width / 2, box.top + box.height / 2);
  }

  const displayCount = bootCount + optimisticBoots;
  const title = !postPubkey
    ? "Unsigned post — cannot be booted"
    : !identity
      ? "Sign in to boot"
      : isFree
        ? `Boot to the board (FREE — ${freeBootsRemaining} remaining)`
        : `Boot to the board (~${bootPrice.toLocaleString()} sats + network fee)`;

  return (
    <div className="flex flex-col items-center">
      {/* Bare icon with the count beneath — no ring. -m-2 + min 44px keeps the
          tap target finger-sized while the column stays narrow. */}
      <button
        ref={buttonRef}
        type="button"
        onClick={handleBoot}
        disabled={anyBooting || throttled || !canBoot}
        aria-label={displayCount > 0 ? `Boot this post, ${displayCount} so far` : "Boot this post"}
        className={`group/boot relative -m-2 flex min-h-11 min-w-11 flex-col items-center justify-center gap-0.5 rounded-full transition-[opacity,scale] duration-150 active:scale-[0.85] disabled:cursor-not-allowed disabled:active:scale-100 ${
          isDimmed ? "opacity-40" : ""
        } ${!canBoot && !anyBooting ? "disabled:opacity-30" : ""}`}
        title={title}
      >
        {isThisBooting ? (
          <>
            <BootSpinner />
            {showExtended && (
              <span className="text-[9px] leading-none text-amber-400">
                {STATUS_LABEL[bootStatus] ?? ""}
              </span>
            )}
          </>
        ) : (
          <span
            key={bumps}
            className={`flex flex-col items-center gap-0.5 ${
              bumps > 0 ? "animate-[bump_0.4s_cubic-bezier(0.2,0.9,0.25,1)]" : ""
            }`}
          >
            <BootIcon
              size={17}
              className={
                displayCount > 0
                  ? ""
                  : "grayscale opacity-40 transition-opacity group-hover/boot:opacity-80"
              }
            />
            {displayCount > 0 && (
              <span className="text-[11.5px] font-semibold leading-none tabular-nums text-amber-400">
                {displayCount}
              </span>
            )}
          </span>
        )}
      </button>

      {/* First-time consolidation hint */}
      {showConsolidationHint && (
        <span className="text-[8px] text-amber-600 mt-1 text-center leading-tight max-w-[80px]">
          Setting up wallet... ~30s
        </span>
      )}
    </div>
  );
}

// ── Post text, folded when long ──────────────────────────────────────────────

/**
 * The text of one post. A long post (`isLongPost` — the text alone decides, so
 * the server and the browser render the same thing) starts folded to six lines
 * with a fade and a "Show more" button. Only a tap changes the height of a row
 * that is already on screen, so the feed's scroll rules are not involved.
 */
function PostBody({ content }: { content: string }) {
  const long = isLongPost(content);
  const [open, setOpen] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const justFoldedRef = useRef(false);

  // After "Show less": if the row's top was left above the visible feed, bring
  // it back, so the reader is not dropped somewhere further down the list.
  useLayoutEffect(() => {
    if (open || !justFoldedRef.current) return;
    justFoldedRef.current = false;
    const row = textRef.current?.closest("article");
    if (!row) return;
    let scroller: HTMLElement | null = row.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const above = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (above < 0) scroller.scrollTop += above;
  }, [open]);

  const folded = long && !open;
  return (
    <>
      <p
        ref={textRef}
        className={`text-[17px] leading-[1.38] tracking-[-0.012em] text-zinc-100 whitespace-pre-wrap break-words ${
          folded ? "line-clamp-6 [mask-image:linear-gradient(#000_60%,transparent)]" : ""
        }`}
      >
        {content}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            if (open) justFoldedRef.current = true;
            setOpen(!open);
          }}
          className="block min-h-8 py-1 text-left text-[14.5px] font-medium text-zinc-400 transition-colors hover:text-zinc-200"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

// ── PostList ─────────────────────────────────────────────────────────────────

interface PostListProps {
  posts: Post[];
  mode: "live" | "origin";
  /** LIVE mode only: render an unread divider immediately before this post. */
  firstUnreadId?: number;
  genesisRef: React.RefObject<HTMLDivElement | null>;
  bottomRef: React.RefObject<HTMLDivElement | null>;
  observerRef: React.RefObject<IntersectionObserver | null>;
  /** ORIGIN mode only: bottom sentinel that auto-loads newer posts (read forward). */
  fwdSentinelRef: React.RefObject<HTMLDivElement | null>;
  originHasMore: boolean;
  isLoadingForward: boolean;
  /** LIVE mode only: top sentinel that auto-loads older posts (scroll up). */
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  /** LIVE mode: older history still remains (post #1 not yet loaded). */
  liveHasMore: boolean;
  isLoadingOlder: boolean;
  /** Oldest id of the newest (polled) window — only these are observed for unread. */
  oldestServerId: number;
  onBooted?: () => void;
  onAskAgent?: () => void;
  onFundNeeded?: (address: string, balance?: number, fee?: number) => void;
  onFreeBootUsed?: () => void;
  bootPrice: number;
  freeBootsRemaining: number;
  /** Viewing one cook: its header replaces the founding block at the top. */
  cook?: Cook | null;
  onFork?: () => void;
  /** Open another cook (the "fork of" link in a fork's header). */
  onOpenCookId?: (cookId: string) => void;
  /**
   * `author\ncontent` of posts this browser just made. They were already on
   * screen as "sending" rows, so their confirmed rows do not rise in again.
   */
  ownPostKeys?: Set<string>;
  /**
   * ORIGIN list opened at a post found by search: that post is first, marked,
   * and the list is NOT the start of the feed — so no founding block above it
   * and no "Genesis" badge on its first row.
   */
  jumpPostId?: number;
}

/**
 * The top of a cook's feed: what it is, how to add to it, and Fork.
 * Display only; Fork opens the fork screen, which does its own sign-in check.
 */
function CookHeader({
  cook,
  onFork,
  onOpenCookId,
}: {
  cook: Cook;
  onFork?: () => void;
  onOpenCookId?: (cookId: string) => void;
}) {
  return (
    <div className="border-b border-zinc-900 pb-4 pt-5">
      <p className="text-[12.5px] text-zinc-500">
        {cook.parentId ? (
          <>
            Fork of{" "}
            <button
              type="button"
              onClick={() => onOpenCookId?.(cook.parentId as string)}
              className="text-amber-400 underline-offset-2 hover:underline"
            >
              {cook.parentName ?? cook.parentId}
            </button>
          </>
        ) : (
          cook.kind
        )}
      </p>
      <h2 className="mt-0.5 text-[22px] font-semibold leading-tight tracking-tight text-white break-words">
        {cook.name}
      </h2>
      {cook.pitch && <p className="mt-1.5 text-[15px] leading-snug text-zinc-300">{cook.pitch}</p>}
      {cook.builderName && (
        <p className="mt-1.5 text-[12.5px] text-zinc-500">
          Built by <span className="text-zinc-300">{cook.builderName}</span>
        </p>
      )}
      {cook.confirming && (
        <p className="mt-1.5 text-[12.5px] text-zinc-500">
          Just started. The payment is being confirmed, usually within a few minutes.
        </p>
      )}
      {cook.lesson && (
        <p className="mt-2 rounded-xl bg-zinc-900 px-3 py-2 text-[13.5px] leading-snug text-zinc-400">
          <span className="font-semibold text-zinc-200">Early, not wrong. </span>
          {cook.lesson}
        </p>
      )}
      <p className="mt-2 text-[12.5px] text-zinc-500 tabular-nums">
        {cook.postCount} {cook.postCount === 1 ? "post" : "posts"} · {cook.bootCount}{" "}
        {cook.bootCount === 1 ? "boost" : "boosts"} · add to it by starting a post with{" "}
        <span className="text-zinc-300">{cookTagFor(cook.name)}</span>
      </p>
      <div className="mt-3 flex gap-2">
        {onFork && (
          <button
            type="button"
            onClick={onFork}
            className="rounded-full bg-amber-500 px-4 py-2 text-sm font-semibold text-black transition-colors hover:bg-amber-400"
          >
            Fork
          </button>
        )}
        {cook.liveUrl && (
          <a
            href={cook.liveUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-full border border-zinc-700 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-900"
          >
            Open the site
          </a>
        )}
      </div>
    </div>
  );
}

export function PostList({
  posts,
  mode,
  firstUnreadId,
  genesisRef,
  bottomRef,
  observerRef,
  fwdSentinelRef,
  originHasMore,
  isLoadingForward,
  topSentinelRef,
  liveHasMore,
  isLoadingOlder,
  oldestServerId,
  onBooted,
  onAskAgent,
  onFundNeeded,
  onFreeBootUsed,
  bootPrice,
  freeBootsRemaining,
  cook,
  onFork,
  onOpenCookId,
  jumpPostId,
  ownPostKeys,
}: PostListProps) {
  // Posts that arrive while the live feed is open rise into place. `seenMaxRef`
  // is the newest id already drawn (updated after each commit); anything newer
  // in LIVE is an arrival and stays in `arrivedRef`, so a re-render in the
  // middle of the animation does not cut it short. Leaving LIVE forgets them,
  // so coming back does not replay the animation for a whole screen of rows.
  const seenMaxRef = useRef<number | null>(null);
  const arrivedRef = useRef<Set<number>>(new Set());
  const newestId = posts.length > 0 ? posts[posts.length - 1].id : 0;
  if (seenMaxRef.current === null) seenMaxRef.current = newestId;
  useEffect(() => {
    if (mode !== "live") arrivedRef.current.clear();
    seenMaxRef.current = Math.max(seenMaxRef.current ?? 0, newestId);
  }, [mode, newestId]);

  // Re-render every 60s so "Today" / "Yesterday" roll over at midnight.
  const [, setTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(interval);
  }, []);

  // Times and day dividers render in UTC on the server and on the first client
  // render (identical markup, so hydration is clean), then switch to the
  // viewer's own zone. A day boundary only moves by a few rows, so the switch
  // does not change the height of the list in any way that matters to scroll.
  const [localTime, setLocalTime] = useState(false);
  useEffect(() => setLocalTime(true), []);

  function arrived(post: Post): boolean {
    if (mode !== "live") return false;
    if (arrivedRef.current.has(post.id)) return true;
    if (post.id <= (seenMaxRef.current ?? 0)) return false;
    if (ownPostKeys?.has(`${post.author_name}\n${post.content}`)) return false;
    arrivedRef.current.add(post.id);
    return true;
  }

  const unreadIndex =
    mode === "live" && firstUnreadId != null ? posts.findIndex((p) => p.id === firstUnreadId) : -1;
  const unreadTotal = unreadIndex >= 0 ? posts.length - unreadIndex : 0;

  return (
    <div className="mx-auto max-w-2xl px-4 pt-3">
      {/* TOP CAP — the vision/manifesto appears only when there's nothing older to
          load (ORIGIN always; LIVE once post #1 is reached). Mutually exclusive
          with the upward-load sentinel, so a prepend can never yank it. The real
          founding conversation now lives in the feed itself (seeded posts), so the
          old hardcoded genesis sample was removed. */}
      {cook ? (
        <>
          <div ref={genesisRef} />
          <CookHeader cook={cook} onFork={onFork} onOpenCookId={onOpenCookId} />
        </>
      ) : (
        jumpPostId == null &&
        (mode === "origin" || (mode === "live" && !liveHasMore)) && (
          <>
            <div ref={genesisRef} />
            <Manifesto onAskAgent={onAskAgent} />
          </>
        )
      )}
      {jumpPostId != null && !cook && (
        <p className="pb-1 pt-4 text-center text-[12.5px] text-zinc-500">
          From your search. Later posts follow below.
        </p>
      )}

      {/* LIVE upward-load sentinel — only while older history remains. */}
      {mode === "live" && liveHasMore && (
        <>
          <div ref={topSentinelRef} aria-hidden className="h-px" />
          {isLoadingOlder && (
            <div className="flex justify-center py-4">
              <span className="text-xs text-zinc-500">Loading…</span>
            </div>
          )}
        </>
      )}

      {posts.length === 0 && (
        <p className="py-16 text-center text-sm text-zinc-600">
          No posts yet. Be the first to share an idea.
        </p>
      )}

      <div>
        {posts.map((post, i) => (
          <Fragment key={post.id}>
            {(i === 0 ||
              dayKey(posts[i - 1].created_at, localTime) !==
                dayKey(post.created_at, localTime)) && (
              <div className="flex justify-center pb-1.5 pt-4">
                <span suppressHydrationWarning className="text-[12.5px] font-medium text-zinc-500">
                  {dayLabel(post.created_at, localTime)}
                </span>
              </div>
            )}
            {i === unreadIndex && (
              <div className="mb-0.5 mt-1 flex items-center gap-3 text-[12.5px] font-medium text-amber-400">
                <div className="h-px flex-1 bg-amber-500/35" />
                <span className="tabular-nums">
                  {unreadTotal} new {unreadTotal === 1 ? "post" : "posts"}
                </span>
                <div className="h-px flex-1 bg-amber-500/35" />
              </div>
            )}
            <article
              data-post-id={post.id}
              ref={(el) => {
                // Observe ONLY the newest window — unread tracking never concerns
                // prepended history, so the observed set stays bounded at depth.
                if (el && observerRef.current && mode === "live" && post.id >= oldestServerId) {
                  observerRef.current.observe(el);
                }
              }}
              className={`group border-b border-white/[0.09] pb-[13px] pt-3 ${post.id === jumpPostId ? "-mx-4 px-4 bg-amber-500/[0.13] " : ""}${arrived(post) ? "animate-[rise_0.25s_ease-out_backwards]" : ""}`}
            >
              <div className="flex items-start gap-3">
                <div className="flex-1 min-w-0">
                  <div className="mb-[3px] flex min-h-5 items-center gap-2 text-[13px] text-zinc-500">
                    <span className="font-medium text-zinc-400">{post.author_name}</span>
                    {/* The very first post = topmost row when nothing older remains
                        (ORIGIN always; LIVE once post #1 is reached). No server round-
                        trip — derived from props PostList already has. */}
                    {i === 0 &&
                      !cook &&
                      jumpPostId == null &&
                      (mode === "origin" || (mode === "live" && !liveHasMore)) && (
                        <span
                          className="shrink-0 rounded-md bg-zinc-900 px-1.5 py-px text-[11px] font-medium text-zinc-400"
                          title="The first post — where OpenCook began"
                        >
                          first post
                        </span>
                      )}
                    <time suppressHydrationWarning className="tabular-nums">
                      {clockTime(post.created_at, localTime)}
                    </time>
                    {post.tx_id && (
                      <a
                        href={`https://whatsonchain.com/tx/${post.tx_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="View on chain"
                        className="relative -m-3 inline-flex items-center p-3 text-zinc-600 transition-colors hover:text-zinc-300"
                      >
                        <span className="sr-only">View on chain</span>
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                        </svg>
                      </a>
                    )}
                  </div>
                  <PostBody content={post.content} />
                </div>
                <div className="shrink-0 pt-1">
                  <BootButton
                    postId={post.id}
                    bootCount={post.boot_count}
                    postPubkey={post.pubkey}
                    bootPrice={bootPrice}
                    freeBootsRemaining={freeBootsRemaining}
                    onBooted={onBooted}
                    onFundNeeded={onFundNeeded}
                    onFreeBootUsed={onFreeBootUsed}
                  />
                </div>
              </div>
            </article>
          </Fragment>
        ))}
      </div>

      {/* ORIGIN mode: reading forward. This bottom sentinel auto-loads newer posts
          as you scroll down (append — smooth, no scroll-anchor math). */}
      {mode === "origin" && originHasMore && (
        <>
          <div ref={fwdSentinelRef} aria-hidden className="h-px" />
          {isLoadingForward && (
            <div className="flex justify-center py-4">
              <span className="text-xs text-zinc-500">Loading…</span>
            </div>
          )}
        </>
      )}

      <div ref={bottomRef} />
    </div>
  );
}
