"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { useInstallBookmark } from "@/components/InstallBookmark";
import { PermanenceGate } from "@/components/PermanenceGate";
import { useIdentityContext } from "@/contexts/IdentityContext";
import { useVoiceToText } from "@/hooks/useVoiceToText";
import { cookTagFor, parseCookPost } from "@/lib/cooks";
import { MAX_POST_LENGTH, normalizePostContent } from "@/lib/post-content";
import { AgentChat } from "./AgentChat";
import { createPost } from "./actions";

interface PostFormProps {
  onPostCreated?: (content: string, author: string, tempId: number) => void;
  onPostRejected?: (tempId: number, reason?: string) => void;
  agentHighlight?: boolean;
  /** Viewing a cook: posts made here are filed under it (its tag is added). */
  cook?: { name: string } | null;
  /** "+" menu → Search: the same action as the search button in the header. */
  onSearch?: () => void;
  /** "+" menu → Start a cook: the same action as "Start a cook" in the side menu. */
  onStartCook?: () => void;
}

export function PostForm({
  onPostCreated,
  onPostRejected,
  agentHighlight,
  cook,
  onSearch,
  onStartCook,
}: PostFormProps): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [isPending, startTransition] = useTransition();
  const [hasContent, setHasContent] = useState(false);
  // Length of the canonical (LF-normalized, trimmed) content — drives the counter
  // and blocks send over MAX_POST_LENGTH. No textarea maxLength: it silently
  // truncated pastes, hiding that the post was over the limit.
  const [charCount, setCharCount] = useState(0);
  const overLimit = charCount > MAX_POST_LENGTH;
  const [justPosted, setJustPosted] = useState(false);
  const [resumeNudge, setResumeNudge] = useState(false);
  // True while the typed text already starts with a cook tag of its own — the
  // amber tag shown in front of the box is then NOT what gets added (see
  // submitForm), so it is hidden.
  const [typedHasTag, setTypedHasTag] = useState(false);
  // The "+" menu above the pill: Ask AI, Search, Start a cook, Install app (when
  // the bookmark would show) and the "created with" line. These used to be rows under the box.
  const [plusOpen, setPlusOpen] = useState(false);
  const plusButtonRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const install = useInstallBookmark();
  const { identity, needsUnlock, sign, requireIdentity } = useIdentityContext();
  // Set when the user tries to submit while locked — drives a focus + amber
  // border pulse once identity arrives, so the user knows their draft is
  // waiting and can hit Enter to send.
  const wantedToPostRef = useRef(false);
  // One-time permanence acknowledgement gate, shown before the user's FIRST post.
  const [showPermanenceGate, setShowPermanenceGate] = useState(false);
  const pendingPostRef = useRef<{
    identity: NonNullable<typeof identity>;
    content: string;
  } | null>(null);

  // Insert transcribed voice text into the compose box. Appends to existing
  // content, re-runs the auto-grow, and CRITICALLY dispatches a native `input`
  // event so React's onInput fires — without it a direct `.value` write is
  // invisible to React, `hasContent` never flips, and the send button never
  // replaces the mic (the user couldn't send a dictated post). (mic rebuild 2026-06-25)
  const handleTranscript = useCallback((text: string) => {
    const el = textareaRef.current;
    if (!el) return;
    el.value = el.value ? `${el.value.trim()} ${text}` : text;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    // Hands-free on touch: don't auto-open the keyboard after dictation (the text
    // appears with the send button ready). On desktop (fine pointer, no on-screen
    // keyboard) keep the caret so the user can keep typing. Mirrors the
    // pointer:coarse check in handleKeyDown. (mic polish 2026-06-26)
    if (!window.matchMedia?.("(pointer: coarse)").matches) el.focus();
  }, []);

  // Record-and-transcribe mic (getUserMedia + MediaRecorder → /api/transcribe →
  // Groq Whisper). Replaces the Web Speech API, which is unfixable on iOS PWAs.
  // See DECISIONS.md "Mic: record + Groq Whisper".
  const {
    state: voiceState,
    error: voiceError,
    toggle: toggleMic,
    dismissError: dismissMicError,
  } = useVoiceToText(handleTranscript);

  // Refocus textarea after post completes
  const wasPendingRef = useRef(false);
  useEffect(() => {
    if (wasPendingRef.current && !isPending) {
      // Hands-free on touch (see performSubmit) — don't re-pop the keyboard when a
      // post completes. Desktop refocuses for the next post.
      if (!window.matchMedia?.("(pointer: coarse)").matches) {
        textareaRef.current?.focus();
      }
    }
    wasPendingRef.current = isPending;
  }, [isPending]);

  const performSubmit = useCallback(
    (currentIdentity: NonNullable<typeof identity>, content: string): void => {
      if (!formRef.current) return;
      const formData = new FormData(formRef.current);
      formData.set("author", currentIdentity.name);
      formData.set("content", content);

      const tempId = Date.now();
      onPostCreated?.(content, currentIdentity.name, tempId);
      formRef.current.reset();
      setHasContent(false);
      setCharCount(0);
      setTypedHasTag(false);
      setJustPosted(true);
      setTimeout(() => setJustPosted(false), 1500);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        // Hands-free on touch: don't re-pop the keyboard after posting (you post
        // via the send button there, and reopening drags the header/bootboard
        // off-screen — #6). Desktop keeps the caret for continuous posting.
        // (mic fix 2026-06-26, mirrors handleTranscript + handleKeyDown)
        if (!window.matchMedia?.("(pointer: coarse)").matches) {
          textareaRef.current.focus();
        }
      }

      startTransition(async () => {
        const sig = await sign(content);
        if (sig) {
          formData.set("signature", sig.signature);
          formData.set("pubkey", sig.pubkey);
        }
        const result = await createPost(formData);
        if (!result.ok) {
          onPostRejected?.(tempId, result.reason);
        }
      });
    },
    [onPostCreated, onPostRejected, sign]
  );

  // The manifesto's "Chat with the agent" CTA raises `agentHighlight` for two
  // seconds. It used to make the Ask AI pill under the box glow; that pill now
  // lives in the "+" menu, so the CTA opens the chat itself.
  useEffect(() => {
    if (agentHighlight) setChatOpen(true);
  }, [agentHighlight]);

  // "+" menu closes on a tap outside it, or Escape.
  useEffect(() => {
    if (!plusOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (plusMenuRef.current?.contains(target) || plusButtonRef.current?.contains(target)) return;
      setPlusOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setPlusOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [plusOpen]);

  function submitForm(): void {
    if (!formRef.current) return;
    // Canonical LF form (see lib/post-content.ts) — the server re-derives this exact
    // string before verifying the signature.
    const typed = normalizePostContent(textareaRef.current?.value ?? "");
    if (!typed) return;
    // In a cook's feed, a post that carries no cook tag of its own gets this
    // cook's tag put in front — the tag is part of the signed text, which is
    // how the post is filed (lib/cooks.ts).
    const trimmed =
      cook && !parseCookPost(typed)
        ? normalizePostContent(`${cookTagFor(cook.name)} ${typed}`)
        : typed;
    if (trimmed.length > MAX_POST_LENGTH) return;

    if (!requireIdentity() || !identity) {
      wantedToPostRef.current = true;
      return;
    }

    // One-time permanence acknowledgement before the user's first permanent
    // on-chain post (Phase 3 surfacing). After they confirm once, never again.
    const acked =
      typeof window !== "undefined" && localStorage.getItem("opencook_permanence_ack") === "1";
    if (!acked) {
      pendingPostRef.current = { identity, content: trimmed };
      setShowPermanenceGate(true);
      return;
    }

    performSubmit(identity, trimmed);
  }

  // After sign-in, focus the textarea + pulse the amber border (only if
  // there's still text to send). The amber border itself shows whenever
  // hasContent, so the pulse is a "your draft is still here" reminder, not
  // a state change. Only fires when a locked submit was attempted —
  // prevents focus-stealing for users who unlock pre-emptively.
  useEffect(() => {
    if (identity && wantedToPostRef.current) {
      wantedToPostRef.current = false;
      textareaRef.current?.focus();
      const hasText = (textareaRef.current?.value.trim() ?? "").length > 0;
      if (hasText) {
        setResumeNudge(true);
        const timer = setTimeout(() => setResumeNudge(false), 1600);
        return () => clearTimeout(timer);
      }
    }
  }, [identity]);

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // On touch devices the on-screen Return key should insert a newline, not post
    // (you post via the send button there). Desktop keeps Enter-to-post /
    // Shift+Enter-for-newline. (QA 2026-06-23)
    const isTouch =
      typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
    if (isTouch) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitForm();
    }
  }

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        submitForm();
      }}
      className="relative w-full max-w-2xl"
    >
      {plusOpen &&
        createPortal(
          <>
            <div
              aria-hidden="true"
              className="fixed inset-0 z-[60] bg-black/60 animate-[fadeIn_0.2s_ease-out]"
            />
            <div
              ref={plusMenuRef}
              id="compose-more"
              role="menu"
              aria-label="More"
              className="oc-panel fixed inset-x-0 bottom-0 z-[60] mx-auto px-2 pt-6 min-[700px]:bottom-[12svh] min-[700px]:p-2"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  setChatOpen(true);
                }}
                className="flex min-h-14 w-full items-center gap-3 rounded-[10px] px-3 text-left text-base text-zinc-100 transition-colors hover:bg-white/5 active:bg-white/10"
              >
                <span className="min-w-0 flex-1">
                  Ask AI
                  <small className="block text-[13px] text-zinc-500">Anything about OpenCook</small>
                </span>
                {/* Decorative GitHub tease, carried over from the old Ask AI pill —
                the real repo link is in the chat's footer. */}
                <svg
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="currentColor"
                  aria-hidden="true"
                  className="shrink-0 text-zinc-400"
                >
                  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
                </svg>
              </button>
              {onSearch && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPlusOpen(false);
                    onSearch();
                  }}
                  className="flex min-h-14 w-full items-center gap-3 rounded-[10px] px-3 text-left text-base text-zinc-100 transition-colors hover:bg-white/5 active:bg-white/10"
                >
                  <span className="min-w-0 flex-1">
                    Search
                    <small className="block text-[13px] text-zinc-500">Find a post</small>
                  </span>
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    aria-hidden="true"
                    className="shrink-0 text-zinc-400"
                  >
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" />
                  </svg>
                </button>
              )}
              {onStartCook && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPlusOpen(false);
                    onStartCook();
                  }}
                  className="flex min-h-14 w-full items-center gap-3 rounded-[10px] px-3 text-left text-base text-zinc-100 transition-colors hover:bg-white/5 active:bg-white/10"
                >
                  <span className="min-w-0 flex-1">
                    Start a cook
                    <small className="block text-[13px] text-zinc-500">
                      Give an idea its own feed
                    </small>
                  </span>
                </button>
              )}
              {/* Same condition and same click as the install bookmark that used
              to sit under the box (useInstallBookmark). */}
              {install.visible && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPlusOpen(false);
                    install.open();
                  }}
                  className="flex min-h-14 w-full items-center gap-3 rounded-[10px] px-3 text-left text-base text-zinc-100 transition-colors hover:bg-white/5 active:bg-white/10"
                >
                  <span className="min-w-0 flex-1">
                    Install app
                    <small className="block text-[13px] text-zinc-500">
                      Put OpenCook on your home screen
                    </small>
                  </span>
                  {/* biome-ignore lint/performance/noImgElement: PWA icon path, no resize/CDN needed */}
                  <img
                    src="/icon-192.png"
                    alt=""
                    aria-hidden="true"
                    width={24}
                    height={24}
                    className="shrink-0 rounded-md"
                  />
                </button>
              )}
              <a
                href="https://bopen.ai"
                target="_blank"
                rel="noopener noreferrer"
                className="block rounded-[10px] px-3 py-2 text-[13px] text-zinc-500 transition-colors hover:text-zinc-300"
              >
                created with bopen.ai
              </a>
            </div>
          </>,
          document.body
        )}

      {/* One pill: "+" · the box · mic or send. The 1px border is see-through
          at rest and only carries the two status colours (posted, draft
          waiting after sign-in). */}
      <div
        className={`flex min-h-[52px] items-end gap-0.5 rounded-[26px] border bg-[#1c1c1e] p-[3px] ${
          resumeNudge ? "" : "transition-colors duration-300"
        } ${
          justPosted
            ? "border-green-600/60"
            : resumeNudge && hasContent
              ? "border-amber-400/60 animate-[nudgePulse_0.8s_ease-in-out_2]"
              : "border-transparent"
        }`}
      >
        <button
          ref={plusButtonRef}
          type="button"
          onClick={() => setPlusOpen((v) => !v)}
          aria-label="More"
          aria-haspopup="menu"
          aria-expanded={plusOpen}
          aria-controls="compose-more"
          className={`grid h-11 w-11 shrink-0 place-items-center rounded-full transition-colors hover:bg-white/5 active:opacity-60 ${
            install.highlight ? "text-amber-400" : "text-zinc-100"
          }`}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            aria-hidden="true"
            className={`transition-transform duration-200 ${plusOpen ? "rotate-45" : ""}`}
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        {cook && !typedHasTag && (
          <span
            aria-hidden="true"
            className="mr-1.5 max-w-[38%] shrink-0 self-center truncate text-[15px] font-medium text-amber-400"
          >
            {cookTagFor(cook.name)}
          </span>
        )}
        <textarea
          ref={textareaRef}
          name="content"
          aria-label={cook ? "Add to this cook" : "Share an idea"}
          placeholder={
            !identity && !needsUnlock
              ? "Setting up your identity..."
              : cook
                ? "Add to this cook"
                : "Share an idea"
          }
          disabled={!identity && !needsUnlock}
          onKeyDown={handleKeyDown}
          className="block max-h-[200px] min-w-0 flex-1 resize-none self-center bg-transparent px-0.5 py-2.5 text-base leading-[1.4] text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:opacity-50 scrollbar-hide"
          style={{ scrollbarWidth: "none" }}
          rows={1}
          onInput={(e) => {
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
            const normalized = normalizePostContent(el.value);
            setHasContent(normalized.length > 0);
            setCharCount(normalized.length);
            setTypedHasTag(parseCookPost(normalized) !== null);
          }}
        />
        {hasContent ? (
          <button
            type="button"
            onClick={submitForm}
            disabled={overLimit}
            aria-label="Post"
            className="compose-send group/send grid h-11 w-11 shrink-0 place-items-center rounded-full disabled:cursor-not-allowed"
            title={overLimit ? `Too long — ${MAX_POST_LENGTH} character max` : "Post"}
          >
            <span className="grid h-9 w-9 place-items-center rounded-full bg-amber-500 text-[#171000] animate-[pop_0.18s_ease-out] transition-colors group-hover/send:bg-amber-400 group-disabled/send:bg-zinc-700 group-disabled/send:text-zinc-400">
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5m0 0-6 6m6-6 6 6" />
              </svg>
            </span>
          </button>
        ) : (
          <button
            type="button"
            onClick={toggleMic}
            disabled={voiceState === "transcribing"}
            aria-label={
              voiceState === "recording"
                ? "Stop recording"
                : voiceState === "transcribing"
                  ? "Transcribing…"
                  : "Voice to text"
            }
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-zinc-100 active:opacity-60 disabled:cursor-default"
            title={
              voiceState === "recording"
                ? "Stop recording"
                : voiceState === "transcribing"
                  ? "Transcribing…"
                  : "Voice to text"
            }
          >
            {voiceState === "transcribing" ? (
              <span className="grid h-9 w-9 place-items-center rounded-full bg-amber-500/15 text-amber-400 ring-1 ring-inset ring-amber-500/25">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                  className="animate-spin"
                >
                  <circle
                    cx="12"
                    cy="12"
                    r="9"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeOpacity="0.25"
                  />
                  <path
                    d="M21 12a9 9 0 0 0-9-9"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                </svg>
              </span>
            ) : (
              <span
                className={`grid h-9 w-9 place-items-center rounded-full transition-colors ${
                  voiceState === "recording" ? "animate-pulse bg-[#ff5a4f] text-white" : ""
                }`}
              >
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <path d="M12 19v3" />
                </svg>
              </span>
            )}
          </button>
        )}
      </div>
      {charCount >= MAX_POST_LENGTH * 0.9 && (
        <p
          className={`mt-1 mr-4 text-right text-[11px] tabular-nums ${
            overLimit ? "text-red-400" : "text-zinc-500"
          }`}
          aria-live="polite"
        >
          {overLimit
            ? `${charCount - MAX_POST_LENGTH} over the ${MAX_POST_LENGTH} character limit`
            : `${charCount} / ${MAX_POST_LENGTH}`}
        </p>
      )}
      {voiceError && (
        <button
          type="button"
          onClick={dismissMicError}
          className="mt-1 w-full text-left text-[11px] text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 hover:bg-amber-500/15 transition-colors"
          aria-live="polite"
        >
          {voiceError}
        </button>
      )}
      {/* The chat has no pill of its own any more: it is opened from the "+"
          menu, or by the manifesto's "Chat with the agent" CTA (agentHighlight). */}
      <AgentChat open={chatOpen} onOpenChange={setChatOpen} hideTrigger />
      {showPermanenceGate && (
        <PermanenceGate
          onConfirm={() => {
            try {
              localStorage.setItem("opencook_permanence_ack", "1");
            } catch {
              /* localStorage unavailable — gate re-appears next attempt, acceptable */
            }
            const pending = pendingPostRef.current;
            pendingPostRef.current = null;
            setShowPermanenceGate(false);
            if (pending) performSubmit(pending.identity, pending.content);
          }}
          onCancel={() => {
            pendingPostRef.current = null;
            setShowPermanenceGate(false);
          }}
        />
      )}
    </form>
  );
}
