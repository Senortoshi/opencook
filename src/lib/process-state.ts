/**
 * State shared by the whole server process.
 *
 * A production build loads a server-only module more than once: the API routes
 * get one copy and the page with its server actions gets another (proven on a
 * local `next build` 2026-12-02 — a module-level `console.log` fired twice).
 * A plain `let` or `const` at the top of a module is therefore NOT one value
 * per process. For the server wallet that meant two independent sets of
 * "coins already spent", two spend locks and two daily-spend counters: the
 * health check read a counter nothing wrote to, and showed a balance that
 * still counted a coin the other copy had already spent.
 *
 * `processState(name, init)` keeps the value on `globalThis` under a registered
 * symbol, so every copy of the module gets the SAME object. Hold mutable state
 * as fields of that object (never copy a field into a module-level variable).
 *
 * Use it for anything that guards money or limits abuse. A cache that is only
 * allowed to be stale does not need it.
 */

const REGISTRY = Symbol.for("opencook.process-state");

type Registry = Map<string, unknown>;

function registry(): Registry {
  const g = globalThis as { [REGISTRY]?: Registry };
  if (!g[REGISTRY]) g[REGISTRY] = new Map();
  return g[REGISTRY];
}

export function processState<T extends object>(name: string, init: () => T): T {
  const reg = registry();
  if (!reg.has(name)) reg.set(name, init());
  return reg.get(name) as T;
}

/** Tests only: forget all shared state so the next `processState` call starts fresh. */
export function resetProcessState(): void {
  registry().clear();
}
