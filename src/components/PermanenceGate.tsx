"use client";

/**
 * One-time permanence acknowledgement shown BEFORE a user's first post (Phase 3
 * surfacing). The first post is the legally-meaningful moment — the first time the
 * user causes a permanent on-chain write — so this is an affirmative-consent gate,
 * not a buried footer link. Copy mirrors `legal/permanence-acknowledgement.md`.
 * Shown once per device (a localStorage flag set on confirm), then never again.
 */
interface PermanenceGateProps {
  onConfirm: () => void;
  onCancel: () => void;
}

export function PermanenceGate({ onConfirm, onCancel }: PermanenceGateProps) {
  return (
    <>
      <button
        type="button"
        aria-label="Cancel"
        onClick={onCancel}
        className="fixed inset-0 z-[70] w-full cursor-default bg-black/60 animate-[fadeIn_0.2s_ease-out]"
      />
      <div className="fixed inset-0 z-[70] flex items-end justify-center pointer-events-none min-[700px]:items-center">
        <div className="overflow-hidden oc-panel">
          <div className="px-5 py-5">
            <h2 className="text-[19px] font-semibold tracking-tight text-zinc-100">
              Before you post
            </h2>
            <ul className="mt-3 space-y-2 text-[13px] leading-snug text-zinc-100">
              <li className="flex gap-2">
                <span className="text-amber-400">•</span>
                <span>
                  <strong className="font-semibold">Your posts are permanent</strong> — they
                  can&apos;t be edited or deleted.
                </span>
              </li>
              <li className="flex gap-2">
                <span className="text-amber-400">•</span>
                <span>
                  <strong className="font-semibold">
                    You&apos;re responsible for your account
                  </strong>{" "}
                  — keep your recovery file safe.
                </span>
              </li>
            </ul>
            <p className="mt-3 text-[11px] leading-relaxed text-zinc-500">
              Posts are written to a public blockchain: permanent, visible to anyone, forever. If
              you lose your recovery file or passphrase, your identity and any value tied to it are
              gone for good. Don&apos;t post your real name, contact details, or anything private.
            </p>
            <div className="mt-5 flex gap-2">
              <button
                type="button"
                onClick={onCancel}
                className="flex-1 rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onConfirm}
                className="flex-1 rounded-lg bg-amber-400 px-3 py-2 text-xs font-medium text-black transition-colors hover:bg-amber-300"
              >
                I understand — Post
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
