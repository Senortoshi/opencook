"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BootToast } from "@/components/BootToast";
import { FairnessModal } from "@/components/FairnessModal";
import { ForkModal } from "@/components/ForkModal";
import { HomeScreenWelcomeGate } from "@/components/HomeScreenWelcomeGate";
import { InAppPromptModal } from "@/components/InAppPromptModal";
import { InstallPitch } from "@/components/InstallPitch";
import { IosStorageToast } from "@/components/IosStorageToast";
import { SignInModal } from "@/components/SignInModal";
import { BootProvider, useBootContext } from "@/contexts/BootContext";
import { IdentityProvider, useIdentityContext } from "@/contexts/IdentityContext";
import { InstallProvider } from "@/contexts/InstallContext";
import { useFeedPolling } from "@/hooks/useFeedPolling";
import { useScrollTracker } from "@/hooks/useScrollTracker";
import { buzz } from "@/lib/boot-burst";
import {
  loadPendingForks,
  PENDING_FORKS_EVENT,
  type PendingFork,
  waitingForks,
} from "@/lib/pending-forks";
import { MAX_POST_LENGTH } from "@/lib/post-content";
import { clockTime, dayKey, dayLabel } from "@/lib/utils";
import { getStoredAnonName } from "@/services/bsv/identity";
import type { BootboardData, Cook, Post } from "@/types";
import {
  getCookFee,
  getCookPosts,
  getCooks,
  getForwardPosts,
  getOlderPosts,
  getOldestPosts,
} from "./actions";
import { Bootboard } from "./Bootboard";
import { FundAddress } from "./FundAddress";
import { Header } from "./Header";
import { OPEN_ACCOUNT_EVENT } from "./IdentityBar";
import { PostForm } from "./PostForm";
import { PostList } from "./PostList";
import { SideMenu } from "./SideMenu";

/** localStorage: cook id → the newest post id seen when the cook was last opened. */
const COOK_READ_KEY = "opencook_cook_read";

// Landing scroll must run before paint (else a flash at the wrong position).
// useLayoutEffect warns on the server; fall back to useEffect there.
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export type FeedMode = "live" | "origin";

/**
 * Shortest time the old view takes to fade out when switching between the main
 * feed, the beginning, a cook or a search hit. Matches the fade-out below
 * (duration-100) with a little room, so the swap happens while nothing shows.
 */
const SWITCH_MS = 130;

/** "5h", "40m", "under a minute" — how long until the next free boost. */
function waitLabel(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.ceil(minutes / 60)}h`;
}

// A post that was added optimistically before the server confirms it.
interface OptimisticPost {
  id: number; // temporary timestamp ID
  content: string;
  author_name: string;
  created_at: string;
  failed?: boolean;
  failReason?: string;
}

// Remove an optimistic post if a confirmed server post with matching content +
// author already exists.
function pruneOptimistic(optimisticPosts: OptimisticPost[], serverPosts: Post[]): OptimisticPost[] {
  return optimisticPosts.filter(
    (op) =>
      !serverPosts.some((sp) => sp.content === op.content && sp.author_name === op.author_name)
  );
}

// Inner component — lives inside IdentityProvider so it can access identity context.
function FeedContent({
  initialPosts,
  initialBootboard,
  cooksOpen,
}: {
  initialPosts: Post[];
  initialBootboard: BootboardData;
  /** False when paying to start or fork a cook is switched off (lib/cook-switch). */
  cooksOpen: boolean;
}) {
  const { identity, isLoading: identityLoading, requestSaveRecovery } = useIdentityContext();
  const { bootError } = useBootContext();

  // LIVE (newest, default) vs ORIGIN (oldest → read forward). `fading` drives the
  // cross-fade between them.
  const [mode, setMode] = useState<FeedMode>("live");
  const [fading, setFading] = useState(false);

  const {
    posts: serverPosts,
    bootboard,
    refresh,
  } = useFeedPolling({
    initialPosts,
    initialBootboard,
    intervalMs: 5000,
    paused: mode === "origin",
  });

  const [optimisticPosts, setOptimisticPosts] = useState<OptimisticPost[]>([]);
  const [agentHighlight, setAgentHighlight] = useState(false);
  // Default to floor price and 0 free boots — corrected from server once identity loads.
  const [bootPrice, setBootPrice] = useState(1000);
  // Fee to start or fork a cook (server setting). 0 until it is known.
  const [cookFee, setCookFee] = useState(0);
  // Price the deposit screen measures against when it was opened for a cook fee.
  const [fundPrice, setFundPrice] = useState<number | undefined>(undefined);
  useEffect(() => {
    getCookFee()
      .then(setCookFee)
      .catch(() => {});
  }, []);
  const [freeBootsRemaining, setFreeBootsRemaining] = useState(0);
  // One free boost a day: when the next one opens (ms), or null when one is open
  // now. `clock` moves once a minute so the wait shown in the menu counts down
  // and "free" comes back on its own when the time is reached.
  const [nextFreeBootAt, setNextFreeBootAt] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const freeBootWaitMs = nextFreeBootAt != null ? Math.max(0, nextFreeBootAt - clock) : 0;
  // What the boost buttons are told: free boosts usable right now. 0 while
  // today's has been used, so a button never says "free" for a boost that
  // would be paid.
  const freeBootsNow = freeBootWaitMs > 0 ? 0 : freeBootsRemaining;
  const [showFundModal, setShowFundModal] = useState(false);
  const [showFairness, setShowFairness] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  // Search from the header or the "+" menu: show the side menu with the caret
  // in its search box. On a wide screen the menu is already there, so only the
  // caret moves. SideMenu watches the tick.
  const [searchFocusTick, setSearchFocusTick] = useState(0);
  const openSearch = useCallback(() => {
    if (!window.matchMedia("(min-width: 1024px)").matches) setMenuOpen(true);
    setSearchFocusTick((t) => t + 1);
  }, []);
  // The account row in the side menu: handled by the wallet button's own click
  // handler (IdentityBar), so its read-only and sign-in gates apply unchanged.
  const openAccount = useCallback(() => {
    window.dispatchEvent(new Event(OPEN_ACCOUNT_EVENT));
  }, []);
  // Set while the ORIGIN list was opened at a post found by search (it then
  // starts at that post, not at post #1). Cleared by any other navigation.
  const [jumpPostId, setJumpPostId] = useState<number | undefined>(undefined);

  // ── Cooks ── an idea with its own feed (lib/cooks.ts). A cook is VIEWED
  // through the ORIGIN machinery: a static, non-polled list read top-down, with
  // the cook's header in place of the founding block and nothing more to load.
  const [cooks, setCooks] = useState<Cook[]>([]);
  const [activeCook, setActiveCook] = useState<Cook | null>(null);
  const activeCookRef = useRef<Cook | null>(null);
  activeCookRef.current = activeCook;
  const [pendingForks, setPendingForks] = useState<PendingFork[]>([]);
  const [forkTarget, setForkTarget] = useState<{ parent?: Cook; resume?: PendingFork } | null>(
    null
  );
  // "Start a cook": one opener for the side menu and the "+" menu. The screen
  // it opens does its own sign-in check.
  const openStartCook = useCallback(() => setForkTarget({}), []);
  const [cookReadTick, setCookReadTick] = useState(0);
  // Set further down (it needs state declared later); called from handlePostCreated.
  const reloadActiveCookRef = useRef<() => void>(() => {});

  const refreshCooks = useCallback(async (): Promise<Cook[]> => {
    try {
      const list = await getCooks();
      setCooks(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  // Load cooks on mount, and again each time the menu opens.
  useEffect(() => {
    if (menuOpen) refreshCooks();
  }, [menuOpen, refreshCooks]);
  useEffect(() => {
    refreshCooks();
    const readPending = () => {
      try {
        setPendingForks(waitingForks(loadPendingForks(window.localStorage)));
      } catch {
        setPendingForks([]);
      }
    };
    readPending();
    window.addEventListener(PENDING_FORKS_EVENT, readPending);
    window.addEventListener("storage", readPending);
    return () => {
      window.removeEventListener(PENDING_FORKS_EVENT, readPending);
      window.removeEventListener("storage", readPending);
    };
  }, [refreshCooks]);

  // New posts per cook since this device last opened it. A cook never opened
  // here counts from where the main feed was last read, so a returning visitor
  // sees what they missed and a first visit is not a wall of counts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cookReadTick re-reads localStorage
  const cookUnread = useMemo(() => {
    const out: Record<string, number> = {};
    let read: Record<string, number> = {};
    let mainRead = Number.NaN;
    try {
      read = JSON.parse(window.localStorage.getItem(COOK_READ_KEY) ?? "{}") ?? {};
      mainRead = Number(window.localStorage.getItem("opencook_last_read_id"));
    } catch {
      // storage blocked — no counts
    }
    for (const cook of cooks) {
      const last = Number.isFinite(read[cook.id])
        ? read[cook.id]
        : Number.isFinite(mainRead) && mainRead > 0
          ? mainRead
          : (cook.lastPostId ?? 0);
      const n = cook.recentPostIds.filter((id) => id > last).length;
      if (n > 0) out[cook.id] = n;
    }
    return out;
  }, [cooks, cookReadTick]);
  const cookUnreadTotal = useMemo(
    () => Object.values(cookUnread).reduce((sum, n) => sum + n, 0),
    [cookUnread]
  );
  const [userAddress, setUserAddress] = useState("");
  const [userBalance, setUserBalance] = useState<number | undefined>(undefined);
  // Network fee the boot tx needs on top of bootPrice (from the tx builder on an
  // insufficient-funds result) — so the deposit modal's top-up math is exact.
  const [fundFee, setFundFee] = useState<number | undefined>(undefined);

  // ORIGIN forward-load state (scroll DOWN → load newer → append; jank-free).
  const [originPosts, setOriginPosts] = useState<Post[]>([]);
  const [originHasMore, setOriginHasMore] = useState(false);
  const [isLoadingForward, setIsLoadingForward] = useState(false);
  const fwdLoadingRef = useRef(false); // synchronous in-flight lock
  const originHasMoreRef = useRef(false);
  const lastOriginIdRef = useRef<number | undefined>(undefined);
  const fwdSentinelRef = useRef<HTMLDivElement>(null);
  const loadForwardRef = useRef<() => void>(() => {});

  // LIVE upward-load state (scroll UP → prepend older; bottom-relative anchor).
  const [olderPosts, setOlderPosts] = useState<Post[]>([]);
  // fewer than a full initial window ⇒ post #1 is already loaded (no older remain).
  const [liveHasMore, setLiveHasMore] = useState(() => initialPosts.length >= 100);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const olderLoadingRef = useRef(false); // synchronous in-flight lock
  const liveHasMoreRef = useRef(liveHasMore);
  const olderPostsRef = useRef<Post[]>(olderPosts);
  const oldestServerIdRef = useRef(0);
  const serverPostsRef = useRef<Post[]>(serverPosts);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const loadOlderRef = useRef<() => void>(() => {});
  const landedRef = useRef(false); // gates loadOlder until the first landing runs
  const modeRef = useRef<FeedMode>(mode);
  // scrollHeight captured immediately before a prepend / Genesis-reveal commit.
  // null on every other commit — so the anchor effect skips poll appends.
  const prependPrevHeightRef = useRef<number | null>(null);

  // The real boot status for this identity, from the server: on load, and again
  // after each free boost (the server then says when the next one opens).
  const identityAddress = identity?.address;
  const refreshBootStatus = useCallback(() => {
    if (!identityAddress) return;
    fetch(`/api/boot-status?pubkey=${encodeURIComponent(identityAddress)}`)
      .then((res) => res.json())
      .then((data) => {
        if (typeof data.freeBootsRemaining === "number") {
          setFreeBootsRemaining(data.freeBootsRemaining);
        }
        if (typeof data.bootPrice === "number" && data.bootPrice > 0) {
          setBootPrice(data.bootPrice);
        }
        setNextFreeBootAt(typeof data.nextFreeBootAt === "number" ? data.nextFreeBootAt : null);
      })
      .catch(() => {
        // Fall back to default values — free boots will just be 0 (conservative)
      });
  }, [identityAddress]);
  useEffect(() => {
    refreshBootStatus();
  }, [refreshBootStatus]);

  // Prune confirmed posts on every render — no extra effect needed.
  const pendingOptimistic = useMemo(
    () => pruneOptimistic(optimisticPosts, serverPosts),
    [optimisticPosts, serverPosts]
  );

  // Posts made here, as PostList sees them once confirmed (see `ownPostKeys`).
  const ownPostKeys = useMemo(
    () => new Set(optimisticPosts.map((op) => `${op.author_name}\n${op.content}`)),
    [optimisticPosts]
  );

  const handlePostRejected = useCallback((tempId: number, reason?: string) => {
    // Mark as failed, then auto-remove after 3 seconds
    setOptimisticPosts((prev) =>
      prev.map((op) => (op.id === tempId ? { ...op, failed: true, failReason: reason } : op))
    );
    setTimeout(() => {
      setOptimisticPosts((prev) => prev.filter((op) => op.id !== tempId));
    }, 3000);
  }, []);

  const handlePostCreated = useCallback(
    (content: string, author: string, tempId: number) => {
      setOptimisticPosts((prev) => [
        {
          id: tempId,
          content,
          author_name: author,
          created_at: new Date().toISOString(),
        },
        ...prev,
      ]);
      buzz(8);
      // Poll 500ms after posting to confirm quickly
      setTimeout(refresh, 500);
      // In a cook's feed (static, not polled) reload it so the post shows up.
      if (activeCookRef.current) {
        setTimeout(() => reloadActiveCookRef.current(), 1200);
        setTimeout(() => reloadActiveCookRef.current(), 4000);
      }
    },
    [refresh]
  );

  // After a free boost: one fewer, and today's is used. Shown at once from this
  // side; the server's own answer (the exact time) follows.
  const handleFreeBootUsed = useCallback(() => {
    setFreeBootsRemaining((prev) => Math.max(0, prev - 1));
    setClock(Date.now());
    setNextFreeBootAt(Date.now() + 24 * 60 * 60 * 1000);
    refreshBootStatus();
  }, [refreshBootStatus]);

  // LIVE list = prepended older history (ASC) + the newest window (ASC).
  const newestAsc = useMemo(() => [...serverPosts].reverse(), [serverPosts]);
  const liveList = useMemo(() => [...olderPosts, ...newestAsc], [olderPosts, newestAsc]);
  const renderedPosts = mode === "live" ? liveList : originPosts;
  const postIds = useMemo(() => serverPosts.map((p) => p.id), [serverPosts]);
  // Oldest post of the newest (server-polled) window. Stable: the poll only
  // prepends NEWER posts, so serverPosts.at(-1) never changes. Everything with a
  // smaller id is prepended history (never observed for unread — see PostList).
  const oldestServerId = newestAsc[0]?.id ?? 0;

  // Keep synchronous refs in step for the async loadOlder callback + mode-switch reset.
  liveHasMoreRef.current = liveHasMore;
  olderPostsRef.current = olderPosts;
  oldestServerIdRef.current = oldestServerId;
  serverPostsRef.current = serverPosts;
  modeRef.current = mode;

  // Returning-user "unread line" — computed ONCE at first client render and frozen,
  // so the divider position stays stable as the poll adds newer posts.
  const lastReadIdRef = useRef<number | null | undefined>(undefined);
  if (lastReadIdRef.current === undefined) {
    const raw =
      typeof window !== "undefined" ? localStorage.getItem("opencook_last_read_id") : null;
    lastReadIdRef.current = raw ? Number(raw) : null;
  }
  const firstUnreadIdRef = useRef<number | undefined>(undefined);
  const unreadFrozenRef = useRef(false);
  if (!unreadFrozenRef.current) {
    unreadFrozenRef.current = true;
    const lastRead = lastReadIdRef.current;
    if (lastRead != null && serverPosts.length > 0) {
      const asc = [...serverPosts].reverse();
      // Only when the boundary is INSIDE the loaded window (asc[0] is the oldest
      // loaded). Away > a window → land at newest, no divider.
      if (lastRead >= asc[0].id) firstUnreadIdRef.current = asc.find((p) => p.id > lastRead)?.id;
    }
  }

  const {
    scrollRef,
    bottomRef,
    genesisRef,
    observerRef,
    isAtBottom,
    isAtTop,
    unreadCount,
    genesisVisited,
    genesisHydrated,
    scrollToBottom,
    markJustPosted,
  } = useScrollTracker({
    postCount: serverPosts.length,
    postIds,
    trackUnread: mode === "live",
  });

  const isAtBottomRef = useRef(isAtBottom);
  isAtBottomRef.current = isAtBottom;

  // ORIGIN: auto-load NEWER posts as the user scrolls DOWN. Append only — no
  // prepend, no scroll-anchor compensation, so it's naturally smooth.
  const loadForward = useCallback(async () => {
    if (fwdLoadingRef.current || !originHasMoreRef.current) return;
    const cursor = lastOriginIdRef.current;
    if (cursor == null) return;
    fwdLoadingRef.current = true;
    setIsLoadingForward(true);
    try {
      const page = await getForwardPosts(cursor); // ASC
      setOriginPosts((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        return [...prev, ...page.filter((p) => !seen.has(p.id))];
      });
      setOriginHasMore(page.length === 100);
      if (page.length) lastOriginIdRef.current = page[page.length - 1].id;
    } finally {
      fwdLoadingRef.current = false;
      setIsLoadingForward(false);
    }
  }, []);
  useEffect(() => {
    originHasMoreRef.current = originHasMore;
  }, [originHasMore]);
  useEffect(() => {
    loadForwardRef.current = loadForward;
  }, [loadForward]);

  // Forward sentinel at the BOTTOM of the origin list. Re-attaches when mode flips
  // (the sentinel only renders in ORIGIN mode).
  useEffect(() => {
    if (mode !== "origin") return; // sentinel only renders in ORIGIN mode
    const root = scrollRef.current;
    const target = fwdSentinelRef.current;
    if (!root || !target) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadForwardRef.current();
      },
      { root, rootMargin: "0px 0px 800px 0px", threshold: 0 }
    );
    io.observe(target);
    return () => io.disconnect();
  }, [scrollRef, mode]);

  // LIVE: auto-load OLDER posts as the user scrolls UP → prepend ahead of them.
  // Bottom-relative scroll restoration keeps the visible content stationary.
  const loadOlder = useCallback(async () => {
    if (olderLoadingRef.current || !liveHasMoreRef.current) return;
    if (modeRef.current !== "live" || !landedRef.current) return; // never in origin / pre-landing
    const el = scrollRef.current;
    if (!el) return;
    const cursor = olderPostsRef.current.length
      ? olderPostsRef.current[0].id
      : oldestServerIdRef.current;
    if (!cursor || cursor <= 1) {
      setLiveHasMore(false);
      return;
    }
    olderLoadingRef.current = true; // sync lock BEFORE the await
    setIsLoadingOlder(true);
    try {
      const page = await getOlderPosts(cursor); // DESC, id < cursor, LIMIT 100
      // Capture height synchronously, immediately before ANY above-viewport
      // mutation (prepend AND/OR the Genesis reveal). No await below — nothing
      // can interleave.
      prependPrevHeightRef.current = el.scrollHeight;
      if (page.length === 0) {
        setLiveHasMore(false); // reveals Genesis → anchored via the liveHasMore key
        return;
      }
      const asc = [...page].reverse(); // ASC for prepend
      setOlderPosts((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        return [...asc.filter((p) => !seen.has(p.id)), ...prev];
      });
      if (page.length < 100) setLiveHasMore(false); // last page → Genesis caps the top
    } finally {
      olderLoadingRef.current = false;
      setIsLoadingOlder(false);
    }
  }, [scrollRef]);
  useEffect(() => {
    loadOlderRef.current = loadOlder;
  }, [loadOlder]);

  // Bottom-relative anchor. Keyed on olderPosts AND liveHasMore so BOTH the
  // prepend commit and the sentinel→Genesis reveal commit are compensated. NOT
  // keyed on serverPosts, so 5s poll bottom-appends skip it (prependPrevHeightRef
  // is null on those commits). Pre-paint so there's no flash.
  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const before = prependPrevHeightRef.current;
    if (before == null) return; // not a prepend / reveal commit
    prependPrevHeightRef.current = null;
    el.scrollTop += el.scrollHeight - before;
  }, [olderPosts, liveHasMore]);

  // Top sentinel — LIVE only, and only while older history remains (mutually
  // exclusive with the founding block). Large TOP rootMargin fires the load
  // ~1000px BEFORE the physical top so the fetch+prepend+anchor settle off-screen
  // (the key iOS momentum/rubber-band defense).
  useEffect(() => {
    if (mode !== "live" || !liveHasMore) return;
    const root = scrollRef.current;
    const target = topSentinelRef.current;
    if (!root || !target) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadOlderRef.current();
      },
      { root, rootMargin: "1000px 0px 0px 0px", threshold: 0 }
    );
    io.observe(target);
    return () => io.disconnect();
  }, [scrollRef, mode, liveHasMore]);

  // Search result → open the feed AT that post: the ORIGIN machinery (a static
  // list read forward, polling paused) started from the post instead of post #1.
  const handleOpenPost = useCallback(
    async (post: Post) => {
      if (fading) return;
      setFading(true);
      const started = Date.now();
      const page = await getForwardPosts(post.id - 1).catch(() => [] as Post[]);
      const wait = SWITCH_MS - (Date.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const list = page.length > 0 ? page : [post];
      setOriginPosts(list);
      setOriginHasMore(page.length === 100);
      originHasMoreRef.current = page.length === 100;
      lastOriginIdRef.current = list.at(-1)?.id;
      setActiveCook(null);
      setJumpPostId(post.id);
      setMode("origin");
      scrollRef.current?.scrollTo({ top: 0 });
      requestAnimationFrame(() => setFading(false));
    },
    [fading, scrollRef]
  );

  // Open a cook: cross-fade, load its posts, land at the top (its header).
  const openCook = useCallback(
    async (cook: Cook) => {
      if (fading) return;
      setFading(true);
      const started = Date.now();
      const posts = await getCookPosts(cook.id).catch(() => [] as Post[]);
      const wait = SWITCH_MS - (Date.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      setOriginPosts(posts);
      setOriginHasMore(false);
      originHasMoreRef.current = false;
      lastOriginIdRef.current = posts.at(-1)?.id;
      setActiveCook(cook);
      setJumpPostId(undefined);
      setMode("origin");
      scrollRef.current?.scrollTo({ top: 0 });
      try {
        const read = JSON.parse(window.localStorage.getItem(COOK_READ_KEY) ?? "{}") ?? {};
        read[cook.id] = cook.lastPostId ?? 0;
        window.localStorage.setItem(COOK_READ_KEY, JSON.stringify(read));
      } catch {
        // storage blocked — counts just don't clear
      }
      setCookReadTick((t) => t + 1);
      requestAnimationFrame(() => setFading(false));
    },
    [fading, scrollRef]
  );

  const openCookById = useCallback(
    async (cookId: string) => {
      const list = cooks.some((c) => c.id === cookId) ? cooks : await refreshCooks();
      const cook = list.find((c) => c.id === cookId);
      if (cook) openCook(cook);
    },
    [cooks, refreshCooks, openCook]
  );

  // After posting inside a cook, pull its posts again (the cook view is not polled).
  const reloadActiveCook = useCallback(async () => {
    const cook = activeCookRef.current;
    if (!cook) return;
    const posts = await getCookPosts(cook.id).catch(() => null);
    if (!posts || activeCookRef.current?.id !== cook.id) return;
    setOriginPosts(posts);
    lastOriginIdRef.current = posts.at(-1)?.id;
    const fresh = (await refreshCooks()).find((c) => c.id === cook.id);
    if (fresh && activeCookRef.current?.id === cook.id) setActiveCook(fresh);
  }, [refreshCooks]);
  reloadActiveCookRef.current = reloadActiveCook;

  // "Genesis" → ORIGIN: cross-fade out, load the oldest window, land at the top,
  // fade in. The SWITCH_MS floor keeps a fast fetch from flickering.
  const handleGoOrigin = useCallback(async () => {
    if (fading) return;
    setFading(true);
    const started = Date.now();
    const oldest = await getOldestPosts();
    const wait = SWITCH_MS - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    setOriginPosts(oldest);
    setOriginHasMore(oldest.length === 100);
    originHasMoreRef.current = oldest.length === 100;
    lastOriginIdRef.current = oldest.at(-1)?.id;
    setActiveCook(null);
    setJumpPostId(undefined);
    setMode("origin");
    requestAnimationFrame(() => setFading(false));
  }, [fading]);

  // "↓ Latest" → LIVE: cross-fade back to a CLEAN newest window (scroll-up state
  // does not persist across a Genesis round-trip).
  const handleGoLive = useCallback(async () => {
    if (fading) return;
    setFading(true);
    await new Promise((r) => setTimeout(r, SWITCH_MS));
    setOlderPosts([]);
    const hasMore = serverPostsRef.current.length >= 100;
    setLiveHasMore(hasMore);
    liveHasMoreRef.current = hasMore;
    olderPostsRef.current = [];
    prependPrevHeightRef.current = null;
    landedRef.current = false; // re-gate loadOlder until the landing effect re-runs
    setActiveCook(null);
    setJumpPostId(undefined);
    setMode("live");
    requestAnimationFrame(() => setFading(false));
  }, [fading]);

  // Landing (pre-paint): ORIGIN → top; LIVE → bottom, except the very first mount
  // lands on the returning-user's first unread post when there is one.
  const didMountRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (mode === "origin") {
      el.scrollTop = 0;
      return;
    }
    if (!didMountRef.current) {
      didMountRef.current = true;
      const fu = firstUnreadIdRef.current;
      if (fu != null) {
        const target = el.querySelector(`[data-post-id="${fu}"]`) as HTMLElement | null;
        if (target) {
          el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
          landedRef.current = true; // allow upward infinite-scroll now that we've landed
          return;
        }
      }
    }
    el.scrollTop = el.scrollHeight;
    landedRef.current = true; // allow upward infinite-scroll now that we've landed
  }, [mode]);

  // Persist the newest-seen id whenever the user is caught up (at the live bottom).
  useEffect(() => {
    if (mode !== "live" || !isAtBottom || serverPosts.length === 0) return;
    localStorage.setItem("opencook_last_read_id", String(serverPosts[0].id));
  }, [isAtBottom, mode, serverPosts]);
  useEffect(() => {
    const save = () => {
      if (mode === "live" && isAtBottomRef.current && serverPosts.length > 0) {
        localStorage.setItem("opencook_last_read_id", String(serverPosts[0].id));
      }
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") save();
    };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [mode, serverPosts]);

  // When the user posts, their optimistic post appears at the bottom — scroll to
  // it and stick there through the ~500ms confirmation (markJustPosted). Other
  // users' posts never yank the scroll (they go to the unread badge). (QA 2026-06-23)
  const prevOptimisticLen = useRef(optimisticPosts.length);
  useEffect(() => {
    if (optimisticPosts.length > prevOptimisticLen.current) markJustPosted();
    prevOptimisticLen.current = optimisticPosts.length;
  }, [optimisticPosts.length, markJustPosted]);

  // iOS Safari scroll-compositor warmup. iOS's auto-scroll-into-view (which
  // brings the focused textarea above the soft keyboard) skips its
  // scroll-target search if the page has never had a real scroll event.
  // A 1px scroll-and-revert on mount wakes the compositor invisibly so every
  // textarea tap from then on triggers iOS's keyboard adjustment.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy(0, 1);
    el.scrollBy(0, -1);
  }, [scrollRef]);

  const handleAskAgent = useCallback(() => {
    scrollToBottom();
    setAgentHighlight(true);
    setTimeout(() => setAgentHighlight(false), 2000);
  }, [scrollToBottom]);

  // Name for the account row in the side menu: the same one the wallet button
  // carries (the stored name while locked). Null until identity has loaded.
  const accountName = identityLoading ? null : (identity?.name ?? getStoredAnonName());

  // The ↓ pill returns to LIVE in origin mode, else jumps to the newest.
  const handleDownButton = mode === "origin" ? handleGoLive : scrollToBottom;
  const showDown = mode === "origin" || !isAtBottom;
  // Already reading from the beginning: the menu row just returns to the top.
  const scrollToTop = useCallback(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [scrollRef]);

  return (
    <div className="flex h-[100dvh] flex-col lg:pl-[300px]">
      <Header
        isAtTop={isAtTop}
        genesisHydrated={genesisHydrated}
        genesisVisited={genesisVisited}
        onScrollToGenesis={handleGoOrigin}
        onOpenFairness={() => setShowFairness(true)}
        unreadCount={(mode === "live" ? unreadCount : 0) + cookUnreadTotal}
        menuOpen={menuOpen}
        onOpenMenu={() => setMenuOpen(true)}
        title={activeCook?.name ?? null}
        onSearch={openSearch}
      />

      <SideMenu
        open={menuOpen}
        onClose={closeMenu}
        mode={mode}
        unreadCount={mode === "live" ? unreadCount : 0}
        onGoLive={handleDownButton}
        onGoOrigin={
          mode === "origin" && !activeCook && jumpPostId == null ? scrollToTop : handleGoOrigin
        }
        cooks={cooks}
        activeCookId={activeCook?.id ?? null}
        cookUnread={cookUnread}
        onOpenCook={openCook}
        pendingForks={cooksOpen ? pendingForks : []}
        onResumeFork={(fork) => setForkTarget({ resume: fork })}
        onStartCook={cooksOpen ? openStartCook : undefined}
        onOpenPost={handleOpenPost}
        searchFocusTick={searchFocusTick}
        accountName={accountName}
        accountNote={
          freeBootsNow > 0
            ? `${freeBootsNow} free ${freeBootsNow === 1 ? "boost" : "boosts"} · one a day`
            : freeBootsRemaining > 0
              ? `Next free boost in ${waitLabel(freeBootWaitMs)}`
              : "Your account"
        }
        onOpenAccount={openAccount}
      />

      {/* Pinned bootboard — one line; opens the full board on tap */}
      <div className="shrink-0">
        <div className="mx-auto max-w-2xl px-4">
          <Bootboard
            data={bootboard}
            onBooted={refresh}
            bootPrice={bootPrice}
            onFundNeeded={(address, balance, fee) => {
              setUserAddress(address);
              setUserBalance(balance);
              setFundFee(fee);
              setShowFundModal(true);
            }}
          />
        </div>
      </div>

      {/* Scrollable posts area. The wrapper only exists to hold the ↓ button
          over the feed, so showing or hiding it never changes the feed's size. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto overscroll-y-contain relative scrollbar-hide"
          style={{ scrollbarWidth: "none" }}
        >
          {/* Cross-fade between views — opacity only, no scroll animation. Out
              quickly, in a little slower. */}
          <div
            className={`transition-opacity ${fading ? "opacity-0 duration-100" : "opacity-100 duration-200"}`}
          >
            <PostList
              posts={renderedPosts}
              mode={mode}
              firstUnreadId={mode === "live" ? firstUnreadIdRef.current : undefined}
              genesisRef={genesisRef}
              bottomRef={bottomRef}
              observerRef={observerRef}
              fwdSentinelRef={fwdSentinelRef}
              originHasMore={originHasMore}
              isLoadingForward={isLoadingForward}
              topSentinelRef={topSentinelRef}
              liveHasMore={liveHasMore}
              isLoadingOlder={isLoadingOlder}
              oldestServerId={oldestServerId}
              onBooted={refresh}
              onAskAgent={handleAskAgent}
              onFundNeeded={(address, balance, fee) => {
                setUserAddress(address);
                setUserBalance(balance);
                setFundFee(fee);
                setShowFundModal(true);
              }}
              onFreeBootUsed={handleFreeBootUsed}
              bootPrice={bootPrice}
              freeBootsRemaining={freeBootsNow}
              cook={activeCook}
              onFork={
                cooksOpen ? () => activeCook && setForkTarget({ parent: activeCook }) : undefined
              }
              onOpenCookId={openCookById}
              jumpPostId={jumpPostId}
              ownPostKeys={ownPostKeys}
            />

            {/* Posts being sent — at the bottom (newest), oldest first. Each row
                is laid out exactly like a confirmed row in PostList (same
                spacing, same time format, a blank column where the boost
                button will be), so nothing moves when the server's copy
                replaces it. */}
            {mode === "live" && pendingOptimistic.length > 0 && (
              <div className="mx-auto max-w-2xl px-4">
                {/* The day line a confirmed row would get when it is the first
                    post of a new day. */}
                {(liveList.length === 0 ||
                  dayKey(liveList[liveList.length - 1].created_at, true) !==
                    dayKey(pendingOptimistic[pendingOptimistic.length - 1].created_at, true)) && (
                  <div className="flex justify-center pb-1.5 pt-4 animate-[rise_0.25s_ease-out_backwards]">
                    <span className="text-[12.5px] font-medium text-zinc-500">
                      {dayLabel(pendingOptimistic[pendingOptimistic.length - 1].created_at, true)}
                    </span>
                  </div>
                )}
                {[...pendingOptimistic].reverse().map((op) => (
                  <article
                    key={op.id}
                    className={`border-b border-white/[0.09] pb-[13px] pt-3 animate-[rise_0.25s_ease-out_backwards] transition-opacity ${op.failed ? "opacity-50" : ""}`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="mb-[3px] flex min-h-5 items-center gap-2 text-[13px] text-zinc-500">
                          <span className="font-medium text-zinc-400">{op.author_name}</span>
                          <time className="tabular-nums">{clockTime(op.created_at, true)}</time>
                          {op.failed && (
                            <span className="text-red-400 text-[10px]">
                              {op.failReason === "rate_limited"
                                ? "Too fast — try again"
                                : op.failReason === "daily_limit"
                                  ? "Daily post limit reached"
                                  : op.failReason === "paused"
                                    ? "Posting briefly paused"
                                    : op.failReason === "rejected_content"
                                      ? "Can't be posted"
                                      : op.failReason === "too_long"
                                        ? `Too long — ${MAX_POST_LENGTH} character max`
                                        : "Failed to post"}
                            </span>
                          )}
                        </div>
                        <p className="text-[17px] leading-[1.38] tracking-[-0.012em] text-zinc-100 whitespace-pre-wrap break-words">
                          {op.content}
                        </p>
                      </div>
                      <div aria-hidden="true" className="w-7 shrink-0" />
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ↓ button — jump to newest (live) or back to latest (origin). Always
            mounted and floating over the feed: it fades and scales in and out
            instead of taking space from the list. */}
        <button
          type="button"
          onClick={handleDownButton}
          aria-label={mode === "origin" ? "Back to latest" : "Scroll to bottom"}
          aria-hidden={!showDown}
          tabIndex={showDown ? 0 : -1}
          className={`absolute bottom-4 left-1/2 z-30 -ml-[18px] grid h-9 w-9 place-items-center rounded-full bg-[#1c1c1e]/85 text-zinc-100 shadow-[0_0_0_1px_rgba(255,255,255,0.09),0_4px_14px_rgba(0,0,0,0.5)] backdrop-blur-xl transition-[opacity,scale] duration-200 ease-out active:opacity-60 ${
            showDown ? "scale-100 opacity-100" : "pointer-events-none scale-75 opacity-0"
          }`}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
          {unreadCount > 0 && (
            <span className="absolute -top-2 left-1/2 grid h-5 min-w-5 -translate-x-1/2 place-items-center rounded-full bg-amber-500 px-1.5 text-xs font-semibold tabular-nums leading-none text-black">
              {unreadCount}
            </span>
          )}
        </button>
      </div>

      {/* Pinned bottom — compose area. Overlaps the last 12px of the feed
          (-mt-3) so the composer's fade has something to fade over. */}
      <div className="relative -mt-3 shrink-0">
        {/* Install pitch banner — full-width slide-up sheet above the compose.
            Self-gates via the 5-condition `shouldShowInstallPitch`: backed up,
            protected, not standalone, supported platform, not engaged. The
            chevron-tap minimises to the bookmark in PostForm (no timer-based
            suppression — see DECISIONS.md "Install pitch surfaces — no
            timer-based dismissal"). */}
        <InstallPitch variant="banner" />

        {/* The composer sits on a fade, as in the mock: it is see-through at its
            top edge, over the strip of feed the parent overlaps (repaid here
            as extra top padding). No z-index on either on purpose — a stacking
            context would trap the chat / permanence modals rendered inside
            PostForm under the ↓ pill and the side menu. Taps on the see-through
            strip fall through to the feed (pointer-events-none; the form turns
            them back on).

            The rows that used to sit BELOW the input (Ask AI pill, install
            bookmark, "created with") now live in the composer's "+" menu, so
            there is nothing left to collapse when the keyboard opens; the only
            keyboard rule kept is dropping the home-indicator padding while the
            textarea (or the send button) has focus, so the pill sits on the
            keyboard. Pure CSS, touch only. */}
        <div className="pointer-events-none bg-[linear-gradient(transparent,#000_26%)]">
          <div className="group mx-auto max-w-2xl px-2.5 pt-5 pb-[max(0.5rem,env(safe-area-inset-bottom))] transition-[padding] duration-200 pointer-coarse:has-[textarea:focus,.compose-send:focus]:pb-2 lg:px-4">
            <div className="pointer-events-auto">
              <PostForm
                onPostCreated={handlePostCreated}
                onPostRejected={handlePostRejected}
                agentHighlight={agentHighlight}
                cook={activeCook}
                onSearch={openSearch}
                onStartCook={cooksOpen ? openStartCook : undefined}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Fund address modal */}
      {forkTarget && (
        <ForkModal
          parent={forkTarget.parent}
          resume={forkTarget.resume}
          feeSats={cookFee}
          onClose={() => setForkTarget(null)}
          onLive={(cookId) => {
            setForkTarget(null);
            openCookById(cookId);
          }}
          onFundNeeded={(address, balance, fee) => {
            setUserAddress(address);
            setUserBalance(balance);
            setFundFee(fee);
            setFundPrice(cookFee || undefined);
            setShowFundModal(true);
          }}
        />
      )}

      {showFundModal && userAddress && (
        <FundAddress
          address={userAddress}
          bootPrice={fundPrice ?? bootPrice}
          balance={userBalance}
          fee={fundFee}
          onClose={() => {
            setShowFundModal(false);
            setUserBalance(undefined);
            setFundFee(undefined);
            setFundPrice(undefined);
          }}
          onSecure={requestSaveRecovery}
        />
      )}

      {/* Contribution shares modal */}
      {showFairness && <FairnessModal onClose={() => setShowFairness(false)} />}

      {/* Boot failure toast */}
      <BootToast message={bootError} />

      {/* iOS post-install ITP heads-up — fires once on first standalone launch
          (navigator.standalone === true). Mount point inside FeedContent
          guarantees post-welcome-gate sequencing per LAUNCH_PLAN #12. */}
      <IosStorageToast />
    </div>
  );
}

/**
 * Inner wrapper that reads identity context and renders either the welcome gate
 * (when standalone + no identity) or the full feed UI. The gate renders BEFORE
 * any feed UI mounts, so the IdentityBar / Header / PostForm never see a null
 * identity in the awaiting-gate state.
 */
function FeedOrWelcomeGate({
  initialPosts,
  initialBootboard,
  cooksOpen,
}: {
  initialPosts: Post[];
  initialBootboard: BootboardData;
  cooksOpen: boolean;
}) {
  const { awaitingWelcomeGate, acceptRestoredIdentity } = useIdentityContext();

  if (awaitingWelcomeGate) {
    return <HomeScreenWelcomeGate onRestore={acceptRestoredIdentity} />;
  }

  return (
    <FeedContent
      initialPosts={initialPosts}
      initialBootboard={initialBootboard}
      cooksOpen={cooksOpen}
    />
  );
}

export function Feed({
  posts: initialPosts,
  bootboard: initialBootboard,
  cooksOpen = true,
}: {
  posts: Post[];
  bootboard: BootboardData;
  cooksOpen?: boolean;
}) {
  return (
    <BootProvider>
      <IdentityProvider>
        <InstallProvider>
          <SignInModal />
          <InAppPromptModal />
          <FeedOrWelcomeGate
            initialPosts={initialPosts}
            initialBootboard={initialBootboard}
            cooksOpen={cooksOpen}
          />
        </InstallProvider>
      </IdentityProvider>
    </BootProvider>
  );
}
