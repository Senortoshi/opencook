/**
 * Feedback for a boost that landed: a few boots fly up from the button and, on
 * phones that support it, one short buzz. Display only — it is called after the
 * boost has succeeded and touches nothing but the page.
 */
export function bootBurst(x: number, y: number): void {
  if (typeof document === "undefined") return;
  for (let k = 0; k < 7; k++) {
    const boot = document.createElement("span");
    boot.className = "boot-burst";
    boot.setAttribute("aria-hidden", "true");
    boot.textContent = "🥾";
    boot.style.left = `${x}px`;
    boot.style.top = `${y}px`;
    boot.style.setProperty("--dx", `${Math.round(Math.random() * 110 - 55)}px`);
    boot.style.setProperty("--r", `${Math.round(Math.random() * 90 - 45)}deg`);
    boot.style.animationDelay = `${k * 40}ms`;
    document.body.appendChild(boot);
    setTimeout(() => boot.remove(), 1400);
  }
  buzz(12);
}

/** One short vibration where the device has it (Android); silent elsewhere. */
export function buzz(ms: number): void {
  try {
    navigator.vibrate?.(ms);
  } catch {
    // not available — nothing to do
  }
}
