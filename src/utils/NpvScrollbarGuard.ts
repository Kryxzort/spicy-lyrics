/**
 * Keeps Spotify's Now Playing panel scrollbar from re-measuring on every lyrics frame.
 *
 * The panel scrolls through OverlayScrollbars, which watches the whole panel with a
 * subtree MutationObserver. The card's lyrics (and add-ons that decorate them) rewrite
 * inline styles every frame, so OverlayScrollbars re-measured the panel
 * ~140 times a second. Each measure briefly takes the panel's content out of layout
 * ("noContent"), so it is a full style recalc and relayout of every lyric span — the
 * bulk of the card's cost while it animates.
 *
 * Nothing below the card can change the panel's scroll size: the card's box is sized
 * from outside (fixed compact body, definite height when expanded). So mutations below
 * the card are ignored. Changes on the card element itself (Expanded, Collapsed) and
 * everything else in the panel still reach OverlayScrollbars, and its resize observers
 * are untouched.
 *
 * Spotify re-sends its scrollbar options on React re-renders, which resets
 * `update.ignoreMutation` to null, so the instance's `options()` is wrapped to keep the
 * filter in every call.
 */

type MutationFilter = (mutation: MutationRecord) => boolean;

interface OverlayScrollbarsInstance {
  options(newOptions?: Record<string, unknown>, pure?: boolean): Record<string, any>;
  elements(): { host: HTMLElement; viewport: HTMLElement };
  update(force?: boolean): boolean;
}

interface Guarded {
  instance: OverlayScrollbarsInstance;
  originalOptions: OverlayScrollbarsInstance["options"];
  filters: Set<MutationFilter>;
}

const guarded = new WeakMap<OverlayScrollbarsInstance, Guarded>();

const isInstance = (value: unknown): value is OverlayScrollbarsInstance =>
  !!value &&
  typeof value === "object" &&
  typeof (value as OverlayScrollbarsInstance).options === "function" &&
  typeof (value as OverlayScrollbarsInstance).elements === "function" &&
  typeof (value as OverlayScrollbarsInstance).update === "function";

// Spotify's React wrapper keeps the instance in a hook ref (`{ current: () => instance }`
// or `{ current: instance }`) on the component that renders the host.
function fromHookValue(
  value: unknown,
  depth = 0,
  seen = new Set<unknown>()
): OverlayScrollbarsInstance | null {
  if (!value || typeof value !== "object" || seen.has(value) || depth > 3) return null;
  seen.add(value);
  if (isInstance(value)) return value;
  const current = (value as { current?: unknown }).current;
  if (typeof current === "function") {
    try {
      const result = (current as () => unknown)();
      if (isInstance(result)) return result;
    } catch {
      // Not the instance getter.
    }
  }
  for (const key of Object.keys(value)) {
    if (
      key.startsWith("_") ||
      key === "return" ||
      key === "child" ||
      key === "sibling" ||
      key === "alternate" ||
      key === "stateNode"
    )
      continue;
    const found = fromHookValue((value as Record<string, unknown>)[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

/** The OverlayScrollbars instance whose host is `host`, found through React's fibers. */
function findInstance(host: HTMLElement): OverlayScrollbarsInstance | null {
  for (let el: HTMLElement | null = host; el; el = el.parentElement) {
    const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let fiber = fiberKey ? (el as unknown as Record<string, any>)[fiberKey] : null;
    for (let up = 0; fiber && up < 12; up++, fiber = fiber.return) {
      for (let hook = fiber.memoizedState, n = 0; hook && n < 40; hook = hook.next, n++) {
        const found = fromHookValue(hook.memoizedState);
        if (found && found.elements().host === host) return found;
      }
    }
  }
  return null;
}

function guard(instance: OverlayScrollbarsInstance): Guarded {
  const existing = guarded.get(instance);
  if (existing) return existing;
  const filters = new Set<MutationFilter>();
  const ignoreMutation: MutationFilter = (mutation) => {
    for (const filter of filters) if (filter(mutation)) return true;
    return false;
  };
  const originalOptions = instance.options;
  const state: Guarded = { instance, originalOptions, filters };
  instance.options = function (newOptions?: Record<string, unknown>, pure?: boolean) {
    if (newOptions && typeof newOptions === "object") {
      const update = (newOptions.update ?? {}) as Record<string, unknown>;
      newOptions = { ...newOptions, update: { ...update, ignoreMutation } };
    }
    return originalOptions.call(this, newOptions, pure);
  };
  guarded.set(instance, state);
  // OverlayScrollbars only rebuilds its observer (and picks up ignoreMutation) when
  // `update.attributes` changes, so flip it away and back.
  const attributes = originalOptions.call(instance).update?.attributes ?? null;
  instance.options({ update: { attributes: attributes ? null : [] } });
  instance.options({ update: { attributes } });
  return state;
}

/**
 * Stops the panel scrollbar that contains `card` from reacting to mutations below the
 * card. Returns a cleanup that removes the filter again.
 */
export function guardNpvScrollbar(card: HTMLElement): () => void {
  const host = card.closest<HTMLElement>("[data-overlayscrollbars]");
  if (!host) return () => {};
  let state: Guarded;
  try {
    const instance = findInstance(host);
    if (!instance) return () => {};
    state = guard(instance);
  } catch {
    return () => {};
  }
  const filter: MutationFilter = (mutation) => {
    const target = mutation.target;
    const el = target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement;
    return !!el && el !== card && card.contains(el);
  };
  state.filters.add(filter);
  return () => {
    state.filters.delete(filter);
  };
}
