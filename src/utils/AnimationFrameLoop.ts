import Logger from "./Logger.ts";
import { $animationFpsCap, $animationFpsCapEnabled } from "./stores.ts";
import { isExperimentEnabled } from "./experiments.ts";

const frameLogger = new Logger("Animation Frame");

/**
 * One requestAnimationFrame loop shared by everything that repaints every frame
 * (the lyrics animator and the Kawarp backgrounds), capped by `$animationFpsCap`.
 *
 * Both have to render on the *same* frames: if each capped itself on its own
 * schedule, the page would still be repainted on the union of their frames.
 */

type FrameCallback = (timestamp: number) => void;

const callbacks = new Set<FrameCallback>();

// vsync timestamps jitter by a fraction of a millisecond. Without some slack a
// 60 fps cap on a 60 Hz display would drop every other frame.
const FRAME_SLACK_MS = 1;

// Same bounds and default as the settings slider. The value comes from the
// persisted settings blob, so it is validated rather than trusted.
const MIN_FPS_CAP = 15;
const MAX_FPS_CAP = 240;
const DEFAULT_FPS_CAP = 60;

const computeFrameInterval = (): number => {
  if (!$animationFpsCapEnabled.get()) return 0;
  const saved = Number($animationFpsCap.get());
  const fps = Number.isFinite(saved)
    ? Math.min(MAX_FPS_CAP, Math.max(MIN_FPS_CAP, saved))
    : DEFAULT_FPS_CAP;
  return 1000 / fps;
};

let frameInterval = computeFrameInterval();
const updateFrameInterval = () => {
  frameInterval = computeFrameInterval();
};
$animationFpsCapEnabled.listen(updateFrameInterval);
$animationFpsCap.listen(updateFrameInterval);

let lastRender = -Infinity;

const shouldRender = (timestamp: number): boolean => {
  if (frameInterval === 0) return true;
  const elapsed = timestamp - lastRender;
  if (elapsed < frameInterval - FRAME_SLACK_MS) return false;
  // Keep the phase so a 60 fps cap on a 144 Hz display averages out to 60,
  // but start over after a stall (hidden window, long task) instead of bursting.
  lastRender =
    elapsed >= frameInterval && elapsed < frameInterval * 2
      ? timestamp - (elapsed % frameInterval)
      : timestamp;
  return true;
};

// One-shot callbacks for the next rendered frame (see requestCappedFrame).
let pending = new Map<number, FrameCallback>();
let nextPendingId = 1;

const run = (callback: FrameCallback, timestamp: number) => {
  // One throwing subscriber must not stop the others (or the loop).
  try {
    callback(timestamp);
  } catch (err) {
    frameLogger.error("Animation frame callback failed", err);
  }
};

const frame = (timestamp: number) => {
  if (!shouldRender(timestamp)) return;
  for (const callback of callbacks) run(callback, timestamp);
  if (pending.size > 0) {
    // Swap first: callbacks that schedule themselves again land on the next frame.
    const due = pending;
    pending = new Map();
    for (const callback of due.values()) run(callback, timestamp);
  }
};

// Popup Lyrics shows the page in a Document PiP window, which paints on its own
// frame clock. Driven from the main window's frames, about one popup frame in
// twenty was painted between two updates and showed the scroll standing still.
// While the popup is open its frames drive the loop; the main window keeps
// ticking only to notice it closing, since a closed window's frames just stop.
// Spotify's own Miniplayer is a Document PiP window too, hence the wrapper check.
const popupWindow = (): Window | null => {
  const w = (window as { documentPictureInPicture?: { window?: Window | null } })
    .documentPictureInPicture?.window;
  return w && !w.closed && w.document.querySelector(".spicy-pip-wrapper") ? w : null;
};

let drivingPopup: Window | null = null;

const popupLoop = (timestamp: number) => {
  const popup = popupWindow();
  if (!popup || popup !== drivingPopup) {
    drivingPopup = null;
    return;
  }
  // Callers compare against this window's performance.now(); the popup's clock
  // has its own origin.
  frame(timestamp + (popup.performance.timeOrigin - performance.timeOrigin));
  popup.requestAnimationFrame(popupLoop);
};

// Idle sleep. Asking for a frame makes the browser run a whole frame (animations, style,
// paint, commit) on every display refresh, 240 times a second on some setups, even when the
// callbacks have nothing to do. With the music paused and the page still, the lyrics have
// settled and the pollers find nothing new, so the loop stops asking and ticks every
// IDLE_TICK_MS instead. Anything that could need a frame wakes it straight away: a change
// to the page, pointer, wheel or key input, play/pause, a seek. Renderers that move on
// their own (the animated backgrounds) keep it awake while they run, via keepFramesWhile.
const IDLE_AFTER_MS = 1000;
const IDLE_TICK_MS = 250;

const keepAwakeChecks = new Set<() => boolean>();
let lastActivity = -Infinity;
let lastPosition = -1;
let sleeping = false;
let tickTimer: ReturnType<typeof setTimeout> | null = null;
let activityObserver: MutationObserver | null = null;

const idleSleepEnabled = (): boolean => {
  try {
    return isExperimentEnabled("idleFrameLoop");
  } catch {
    // Read before the experiments module has finished loading.
    return false;
  }
};

const markActivity = () => {
  lastActivity = performance.now();
  if (sleeping) wake();
};

let listening = false;

// The page observer only runs while paused: during playback the lyrics change styles on
// every frame, and it would queue a record for each of them.
const observePage = (on: boolean) => {
  if (!on) {
    activityObserver?.disconnect();
    activityObserver = null;
    return;
  }
  if (activityObserver || !document.documentElement) return;
  activityObserver = new MutationObserver(markActivity);
  activityObserver.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style"],
  });
};

const listenForInput = () => {
  if (listening) return;
  listening = true;
  const opts = { capture: true, passive: true } as const;
  for (const type of ["pointermove", "pointerdown", "wheel", "keydown", "visibilitychange"]) {
    window.addEventListener(type, markActivity, opts);
  }
  Spicetify?.Player?.addEventListener?.("onplaypause", markActivity);
  Spicetify?.Player?.addEventListener?.("songchange", markActivity);
};

const canSleep = (timestamp: number): boolean => {
  if (!idleSleepEnabled()) {
    observePage(false);
    return false;
  }
  listenForInput();
  const paused = Spicetify?.Player?.isPlaying?.() === false;
  observePage(paused);
  if (!paused) return false;
  const position = Spicetify.Player.getProgress?.() ?? -1;
  if (position !== lastPosition) {
    lastPosition = position;
    lastActivity = timestamp;
  }
  if (timestamp - lastActivity < IDLE_AFTER_MS) return false;
  if (pending.size > 0) return false;
  for (const check of keepAwakeChecks) {
    try {
      if (check()) return false;
    } catch {
      return false;
    }
  }
  return true;
};

const wake = () => {
  if (!sleeping) return;
  sleeping = false;
  if (tickTimer !== null) clearTimeout(tickTimer);
  tickTimer = null;
  requestAnimationFrame(loop);
};

const idleTick = () => {
  tickTimer = null;
  if (!sleeping) return;
  const now = performance.now();
  // The pollers (repeat/shuffle state, the scrollbar) keep running, just slower.
  frame(now);
  if (canSleep(now)) tickTimer = setTimeout(idleTick, IDLE_TICK_MS);
  else wake();
};

const loop = (timestamp: number) => {
  const popup = popupWindow();
  if (!popup) {
    drivingPopup = null;
    frame(timestamp);
    if (canSleep(timestamp)) {
      sleeping = true;
      tickTimer = setTimeout(idleTick, IDLE_TICK_MS);
      return;
    }
  } else if (drivingPopup !== popup) {
    drivingPopup = popup;
    popup.requestAnimationFrame(popupLoop);
  }
  requestAnimationFrame(loop);
};

requestAnimationFrame(loop);

/**
 * Keep the shared loop on every frame while `check` returns true, for renderers that move
 * without changing the page (a WebGL background, a canvas copy of a video).
 */
export function keepFramesWhile(check: () => boolean): () => void {
  keepAwakeChecks.add(check);
  markActivity();
  return () => keepAwakeChecks.delete(check);
}

/** Run `callback` on every rendered frame. Returns a function that unsubscribes it. */
export function onAnimationFrame(callback: FrameCallback): () => void {
  callbacks.add(callback);
  return () => callbacks.delete(callback);
}

/**
 * requestAnimationFrame, but on the next frame the cap lets through. For
 * JS-driven motion that should not redraw the page more often than the lyrics do.
 */
export function requestCappedFrame(callback: FrameCallback): number {
  const id = nextPendingId++;
  pending.set(id, callback);
  if (sleeping) wake();
  return id;
}

export function cancelCappedFrame(id: number): void {
  pending.delete(id);
}
