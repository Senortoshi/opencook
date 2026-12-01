"use client";

import { IdentityChip } from "./IdentityBar";

interface HeaderProps {
  isAtTop: boolean;
  genesisHydrated: boolean;
  genesisVisited: boolean;
  onScrollToGenesis: () => void;
  onOpenFairness: () => void;
  /** Total unread shown on the menu button. */
  unreadCount: number;
  menuOpen: boolean;
  onOpenMenu: () => void;
  /** Name of the cook being viewed; shown in place of "OpenCook". */
  title?: string | null;
  /** Open search (the side menu, with the caret in its search box). */
  onSearch: () => void;
}

export function Header({
  onScrollToGenesis,
  unreadCount,
  menuOpen,
  onOpenMenu,
  title,
  onSearch,
}: HeaderProps) {
  return (
    <header className="shrink-0 bg-black">
      {/* 48px bar. Height = safe-area-inset-top + 48px with the inset as top
          padding, so the row isn't covered by the PWA status bar (where
          statusBarStyle is black-translucent — content extends behind the
          status bar). In Safari the env value resolves to 0. */}
      <div className="mx-auto flex h-[calc(env(safe-area-inset-top)+3rem)] max-w-2xl items-center gap-0.5 pl-1.5 pr-2 pt-[env(safe-area-inset-top)] lg:pl-3">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label={unreadCount > 0 ? `Open menu, ${unreadCount} unread` : "Open menu"}
          aria-expanded={menuOpen}
          aria-controls="side-menu"
          className="flex h-10 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-zinc-100 transition-colors hover:bg-zinc-900 active:opacity-60 lg:hidden"
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 8.5h16M4 15.5h10" />
          </svg>
          {unreadCount > 0 && (
            <span className="grid h-5 min-w-5 place-items-center rounded-full bg-amber-500 px-1.5 text-xs font-semibold tabular-nums leading-none text-black">
              {unreadCount}
            </span>
          )}
        </button>

        {/* Title — the cook being viewed, otherwise the product name. One plain
            line, as in the mock: no two-tone wordmark, no subtitle. */}
        <button
          type="button"
          onClick={onScrollToGenesis}
          className="flex h-full min-w-0 flex-1 items-center px-1 text-left"
          title="OpenCook — back to the vision"
        >
          <h1 className="truncate text-[17px] font-semibold leading-tight tracking-[-0.015em] text-white">
            {title || "OpenCook"}
          </h1>
        </button>

        {/* The Genesis/Origin shortcut is no longer rendered here: "The
            beginning" in the side menu does the same thing. `isAtTop`,
            `genesisHydrated`, `genesisVisited` and `onOpenFairness` stay in
            HeaderProps so Feed.tsx is untouched. */}

        <button
          type="button"
          onClick={onSearch}
          aria-label="Search posts"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-zinc-100 transition-colors hover:bg-zinc-900 active:opacity-60"
        >
          <svg
            width="21"
            height="21"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        </button>

        <IdentityChip />
      </div>
    </header>
  );
}
