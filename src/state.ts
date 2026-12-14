import { batch, computed, signal, Storage } from "nsh";
import { displays, Window } from "nsh/desktop";
import { placeMainWindow } from "./popover";

export type Phase = "idle" | "focus" | "rest" | "postpone";

export type RestScene = "shrine" | "caustic" | "blank" | "random";

function isRestScene(value: unknown): value is RestScene {
  return value === "shrine" || value === "caustic" || value === "blank" || value === "random";
}

export interface Settings {
  workMinutes: number;
  restSeconds: number;
  postponeMinutes: number;
  allowSkip: boolean;
  startAtLogin: boolean;
  /** Keep the app out of the Dock (menu bar only). */
  hideDockIcon: boolean;
  /** Keep the rest screen frontmost and swallow keyboard and mouse input. */
  lockRest: boolean;
  /** Which page the rest screen shows. */
  restScene: RestScene;
  /** Idle minutes that freeze the focus countdown. */
  idlePauseMinutes: number;
  /** Idle minutes that restart the round, as though a rest had been taken. */
  idleResetMinutes: number;
}

export interface Stats {
  date: string;
  focusMinutes: number;
  rests: number;
  skips: number;
}

export const DEFAULT_SETTINGS: Settings = {
  workMinutes: 25,
  restSeconds: 90,
  postponeMinutes: 5,
  allowSkip: true,
  startAtLogin: false,
  hideDockIcon: true,
  lockRest: true,
  restScene: "random",
  idlePauseMinutes: 1,
  idleResetMinutes: 3,
};

/** Stored values are snapped to these lists. The two lists are disjoint and the
 * reset list starts above the pause list, so a pause can never outlast a reset. */
export const IDLE_PAUSE_OPTIONS: readonly number[] = [1, 2];
export const IDLE_RESET_OPTIONS: readonly number[] = [3, 5, 10];

const SETTINGS_KEY = "xiangzhuan.settings.v1";
const STATS_KEY = "xiangzhuan.stats.v1";
const REST_ACTIVE_KEY = "restActive";
const REST_LOCK_KEY = "restLock";
const REST_REVEAL_KEY = "restRevealOnMove";

/** The native rest lock only forwards mouse movement for the blank screen.
 * Cleared on launch so a crash cannot leave the desktop locked. */
function publishRestBridge(active: boolean): void {
  void Storage.setItem(REST_ACTIVE_KEY, active ? "1" : "0").catch(() => {});
  void Storage.setItem(REST_REVEAL_KEY, active && settings().restScene === "blank" ? "1" : "0").catch(() => {});
  void Storage.setItem(REST_LOCK_KEY, active && settings().lockRest ? "1" : "0").catch(() => {});
}

export const settings = signal<Settings>({ ...DEFAULT_SETTINGS });
export const settingsLoaded = signal(false);
export const stats = signal<Stats>({ date: today(), focusMinutes: 0, rests: 0, skips: 0 });

export const phase = signal<Phase>("idle");
export const now = signal(Date.now());
export const focusEnd = signal<number | null>(null);
export const restEnd = signal<number | null>(null);
export const restOpen = signal(false);
export const paused = signal(false);
let pausedAt: number | null = null;
const idlePausedAt = signal<number | null>(null);
export const idlePaused = computed(() => idlePausedAt() !== null);
/** Last observed input time; null while there is no pending absence. */
export const idleSinceAt = signal<number | null>(null);
let focusStartedAt = 0;
let lastHandledReturnAt = 0;
export const restForced = signal(false);
export const forceNext = signal(false);
export const postpones = signal(0);
export const loginError = signal<string | null>(null);
/** The page drawn for the current rest round when the scene is set to "random"
 * (null: the shrine). Thrown at the start of the round, so the prewarmed page
 * and the one the rest shows are the same draw; a rest never swaps it. */
export const restSceneDrawn = signal<"caustic" | null>(null);

export const activeRestScene = computed(() => {
  const scene = settings().restScene;
  return scene === "random" ? restSceneDrawn() ?? "shrine" : scene;
});

function rollRandomScene(): void {
  if (settings().restScene === "random") restSceneDrawn.set(Math.random() < 0.5 ? "caustic" : null);
}

type RestAction = "skip" | "postpone";
const pendingRestAction = signal<{ id: number; action: RestAction } | null>(null);
export const restActionConfirmation = computed(() => pendingRestAction());
let nextConfirmationId = 0;

/** What the next rest returns to, once it is over. */
let restReturn: "focus" | "idle" = "focus";
/** Guards the delayed close of the rest windows against a new rest. */
let restGeneration = 0;
/** The page is playing its tea-pour outro; the host stops the rest when it
 * reports `done` or the fallback timer below fires. */
export const restFinishing = signal(false);
let finishTimer: number | null = null;

const OUTRO_MS = 12000;
const POSTPONES_BEFORE_FORCED_REST = 3;

export interface InputActivity {
  idleSince: number | null;
  lastAway: { since: number; until: number } | null;
}

function clearFinishTimer(): void {
  if (finishTimer != null) {
    clearTimeout(finishTimer);
    finishTimer = null;
  }
  restFinishing.set(false);
}

export function today(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const workMs = computed(() => Math.max(1, settings().workMinutes) * 60_000);
export const restMs = computed(() => Math.max(1, settings().restSeconds) * 1000);
export const postponeMs = computed(() => Math.max(1, settings().postponeMinutes) * 60_000);
/** Idle time that freezes the countdown; idle time past this resets the round.
 * Load and the setters only ever hold values from the option lists. */
export const idlePauseMs = computed(() => settings().idlePauseMinutes * 60_000);
export const idleResetMs = computed(() => settings().idleResetMinutes * 60_000);

/** The running absence is already long enough that the return will restart the
 * round instead of resuming it. */
export const idleAwayResets = computed(() => {
  const since = idleSinceAt();
  return idlePaused() && since != null && now() - since >= idleResetMs();
});

/** How much is left in the current phase, in milliseconds. */
export const remainingMs = computed(() => {
  const p = phase();
  const at = now();
  if (p === "rest") return restEnd() == null ? restMs() : Math.max(0, restEnd()! - at);
  if (p === "focus" || p === "postpone") {
    const end = focusEnd();
    if (end == null) return workMs();
    const frozen = paused() ? pausedAt : idlePausedAt();
    return Math.max(0, end - (frozen ?? at));
  }
  return workMs();
});

/** The length of the current phase, in milliseconds. */
export const totalMs = computed(() => {
  const p = phase();
  if (p === "rest") return restMs();
  if (p === "postpone") return postponeMs();
  return workMs();
});

/** How much of the current phase is left, from 1 to 0. */
export const remainingPart = computed(() => {
  const total = totalMs();
  return total <= 0 ? 0 : Math.min(1, Math.max(0, remainingMs() / total));
});

/** The native rest lock is engaged for this rest. `restForced` is the
 * per-cycle rule; this is the user's blanket lock. */
export const restInputLocked = computed(() => phase() === "rest" && settings().lockRest);
export const skipEnabled = computed(() => settings().allowSkip && !settings().lockRest);

export const phaseLabel = computed(() => {
  switch (phase()) {
    case "focus":
      if (paused()) return "暂停";
      if (idleAwayResets()) return "已离开";
      return idlePaused() ? "空闲暂停" : "专注";
    case "rest":
      return "休息";
    case "postpone":
      return "延后";
    default:
      return "待燃";
  }
});

export const phaseLine = computed(() => {
  switch (phase()) {
    case "focus":
      if (paused()) return "已暂停，点继续。";
      if (idleAwayResets()) return "离开已久，回来重起一轮。";
      return idlePaused() ? "动一下键鼠就继续。" : "";
    case "rest":
      return restForced() || restInputLocked() ? "这炷香，要燃尽。" : "把眼睛从屏幕上移开。";
    case "postpone":
      return "再处理一小会儿。";
    default:
      return "准备好时，点一炷香。";
  }
});

export const canSkipNow = computed(
  () => phase() === "rest" && !restFinishing() && skipEnabled() && !restForced(),
);
export const canPostponeNow = computed(
  () => phase() === "rest" && !restFinishing() && !restInputLocked() && !restForced(),
);

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function ensureToday(): void {
  const date = today();
  if (stats().date !== date) {
    stats.set({ date, focusMinutes: 0, rests: 0, skips: 0 });
  }
}

function addFocusMinutes(minutes: number): void {
  ensureToday();
  stats.update((s) => ({ ...s, focusMinutes: s.focusMinutes + Math.max(1, Math.round(minutes)) }));
}

function addRest(): void {
  ensureToday();
  stats.update((s) => ({ ...s, rests: s.rests + 1 }));
}

function addSkip(): void {
  ensureToday();
  stats.update((s) => ({ ...s, skips: s.skips + 1 }));
}

export function loadSettings(): void {
  publishRestBridge(false);
  void Storage.getItem(SETTINGS_KEY)
    .then((raw) => {
      if (!raw) return;
      const saved = Object.entries(JSON.parse(raw)).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key));
      const merged = { ...DEFAULT_SETTINGS, ...Object.fromEntries(saved) } as Settings;
      // A hand-edited or stale value must not pick a page that does not exist.
      if (!isRestScene(merged.restScene)) merged.restScene = DEFAULT_SETTINGS.restScene;
      // Same for the idle thresholds: only the listed steps are meaningful.
      if (!IDLE_PAUSE_OPTIONS.includes(merged.idlePauseMinutes)) {
        merged.idlePauseMinutes = DEFAULT_SETTINGS.idlePauseMinutes;
      }
      if (!IDLE_RESET_OPTIONS.includes(merged.idleResetMinutes)) {
        merged.idleResetMinutes = DEFAULT_SETTINGS.idleResetMinutes;
      }
      settings.set(merged);
    })
    .catch(() => {})
    .finally(() => settingsLoaded.set(true));

  void Storage.getItem(STATS_KEY)
    .then((raw) => {
      if (!raw) return;
      const next = JSON.parse(raw) as Partial<Stats>;
      const date = today();
      if (next.date === date) stats.set({ ...stats(), ...next });
      else stats.set({ date, focusMinutes: 0, rests: 0, skips: 0 });
    })
    .catch(() => {});
}

export function saveSettings(): void {
  if (!settingsLoaded()) return;
  void Storage.setItem(SETTINGS_KEY, JSON.stringify(settings())).catch(() => {});
  // Native `dock_hide.dylib` watches this key and switches the activation
  // policy live; absent or "1" keeps the app in the menu bar only.
  void Storage.setItem("hideDockIcon", settings().hideDockIcon ? "1" : "0").catch(() => {});
}

export function saveStats(): void {
  void Storage.setItem(STATS_KEY, JSON.stringify(stats())).catch(() => {});
}

export function updateSettings(patch: Partial<Settings>): void {
  settings.update((s) => ({ ...s, ...patch }));
  if (phase() !== "rest") return;
  const confirmation = pendingRestAction();
  if (confirmation && !canPerformRestAction(confirmation.action)) pendingRestAction.set(null);
  publishRestBridge(true);
}

export function setAllowSkip(allowSkip: boolean): void {
  updateSettings(allowSkip ? { allowSkip, lockRest: false } : { allowSkip });
}

export function setIdlePauseMinutes(minutes: number): void {
  if (IDLE_PAUSE_OPTIONS.includes(minutes)) updateSettings({ idlePauseMinutes: minutes });
}

export function setIdleResetMinutes(minutes: number): void {
  if (IDLE_RESET_OPTIONS.includes(minutes)) updateSettings({ idleResetMinutes: minutes });
}

export function startFocus(): void {
  if (phase() === "rest") return;
  rollRandomScene();
  batch(() => startFocusCountdown(Date.now()));
}

function startFocusCountdown(at: number, left = workMs()): void {
  focusStartedAt = at;
  lastHandledReturnAt = at;
  focusEnd.set(at + left);
  now.set(at);
  paused.set(false);
  pausedAt = null;
  idlePausedAt.set(null);
  idleSinceAt.set(null);
  phase.set("focus");
}

export function pauseFocus(): void {
  if (phase() !== "focus" || paused()) return;
  batch(() => {
    const at = Date.now();
    pausedAt = idlePausedAt() ?? at;
    paused.set(true);
    idlePausedAt.set(null);
    now.set(at);
  });
}

export function resumeFocus(): void {
  if (phase() !== "focus" || !paused()) return;
  const end = focusEnd();
  const from = pausedAt ?? Date.now();
  const left = end == null ? workMs() : Math.max(0, end - from);
  batch(() => startFocusCountdown(Date.now(), left));
}

export function togglePause(): void {
  if (paused()) resumeFocus();
  else pauseFocus();
}

/** Changing the focus length mid-session keeps the elapsed fraction. */
export function setWorkMinutes(minutes: number): void {
  const next = Math.max(1, Math.round(minutes));
  const end = focusEnd();
  if (phase() === "focus" && end != null) {
    const oldTotal = workMs();
    const at = (paused() ? pausedAt : idlePausedAt()) ?? Date.now();
    const left = Math.max(0, end - at);
    const part = oldTotal > 0 ? left / oldTotal : 1;
    focusEnd.set(at + next * 60_000 * part);
  }
  updateSettings({ workMinutes: next });
}

export function startRest(completedWork = false): void {
  if (phase() === "rest") return;
  pendingRestAction.set(null);
  if (completedWork) addFocusMinutes(settings().workMinutes);
  restReturn = phase() === "idle" ? "idle" : "focus";
  if (phase() === "idle") rollRandomScene();
  paused.set(false);
  pausedAt = null;
  idlePausedAt.set(null);
  idleSinceAt.set(null);
  restForced.set(forceNext());
  clearFinishTimer();
  restGeneration++;
  restOpen.set(true);
  publishRestBridge(true);
  focusEnd.set(null);
  restEnd.set(Date.now() + restMs());
  phase.set("rest");
  Window.get("main")?.hide();
  saveStats();
}

function closeRestWindows(): void {
  const generation = ++restGeneration;
  setTimeout(() => {
    if (generation !== restGeneration) return;
    restOpen.set(false);
    publishRestBridge(false);
  }, 420);
}

function nextWork(): void {
  if (restReturn === "idle") {
    focusEnd.set(null);
    phase.set("idle");
  } else {
    rollRandomScene();
    startFocusCountdown(Date.now());
  }
}

export function finishRest(): void {
  if (phase() !== "rest" || restFinishing()) return;
  // The shrine page owns the next ~7 s: the incense burns out, the teapot
  // pours a cup, the room fades to black, then it reports "done". The 12 s
  // timer only ends a rest whose page never reports back.
  restFinishing.set(true);
  pendingRestAction.set(null);
  restEnd.set(null);
  paused.set(false);
  pausedAt = null;
  restForced.set(false);
  postpones.set(0);
  forceNext.set(false);
  clearTimeout(finishTimer ?? undefined);
  finishTimer = setTimeout(finishOutro, OUTRO_MS);
}

/** Ends the rest after the page's outro (called by "done" or the fallback timer). */
export function finishOutro(): void {
  if (phase() !== "rest" || !restFinishing()) return;
  clearFinishTimer();
  addRest();
  closeRestWindows();
  nextWork();
  saveStats();
}

function canPerformRestAction(action: RestAction): boolean {
  return action === "skip" ? canSkipNow() : canPostponeNow();
}

function requestRestAction(action: RestAction): void {
  if (!canPerformRestAction(action) || pendingRestAction()) return;
  if (action === "postpone" && postpones() + 1 < POSTPONES_BEFORE_FORCED_REST) {
    applyPostponement();
    return;
  }
  pendingRestAction.set({ id: ++nextConfirmationId, action });
}

export function postponeRest(): void {
  requestRestAction("postpone");
}

export function skipRest(): void {
  requestRestAction("skip");
}

export function resolveRestAction(id: number, confirmed: boolean): void {
  const confirmation = pendingRestAction();
  if (confirmation?.id !== id) return;
  batch(() => {
    pendingRestAction.set(null);
    if (!confirmed) return;
    tick();
    if (!canPerformRestAction(confirmation.action)) return;
    if (confirmation.action === "skip") applySkip();
    else applyPostponement();
  });
}

function applyPostponement(): void {
  clearFinishTimer();
  paused.set(false);
  pausedAt = null;
  const n = postpones() + 1;
  postpones.set(n);
  if (n >= POSTPONES_BEFORE_FORCED_REST) forceNext.set(true);
  restEnd.set(null);
  restForced.set(false);
  closeRestWindows();
  focusEnd.set(Date.now() + postponeMs());
  phase.set("postpone");
  rollRandomScene();
}

function applySkip(): void {
  clearFinishTimer();
  forceNext.set(true);
  paused.set(false);
  pausedAt = null;
  restEnd.set(null);
  restForced.set(false);
  addSkip();
  closeRestWindows();
  nextWork();
  saveStats();
}

export function stopCycle(): void {
  clearFinishTimer();
  pendingRestAction.set(null);
  paused.set(false);
  pausedAt = null;
  idlePausedAt.set(null);
  idleSinceAt.set(null);
  if (phase() === "rest") {
    restEnd.set(null);
    restForced.set(false);
    closeRestWindows();
  }
  phase.set("idle");
  focusEnd.set(null);
}

function applyFocusActivity(at: number, activity: InputActivity): void {
  const away = activity.lastAway;
  const end = focusEnd();
  if (end == null) return;
  const pauseMs = idlePauseMs();
  const resetMs = idleResetMs();

  if (away && away.until > lastHandledReturnAt && away.until <= at) {
    lastHandledReturnAt = away.until;
    const awayMs = away.until - away.since;
    if (awayMs >= resetMs) {
      // Away long enough to count as a rest taken: the round starts over.
      focusEnd.set(away.until + workMs());
      focusStartedAt = away.until;
      idlePausedAt.set(null);
    } else if (awayMs >= pauseMs) {
      const frozen = idlePausedAt() ?? Math.max(focusStartedAt, away.since + pauseMs);
      focusEnd.set(away.until + Math.max(0, end - frozen));
      focusStartedAt = away.until;
      idlePausedAt.set(null);
    }
  }

  const since = activity.idleSince;
  idleSinceAt.set(since);
  const frozen = idlePausedAt();
  if (frozen != null && (since == null || at - since < pauseMs)) {
    // An input may land between the native sample and the timer tick
    // right at the threshold, before there is a completed idle interval.
    focusEnd.set(at + Math.max(0, focusEnd()! - frozen));
    idlePausedAt.set(null);
  } else if (frozen == null && since != null && at - since >= pauseMs) {
    idlePausedAt.set(Math.max(focusStartedAt, since + pauseMs));
  }
}

export function tick(at = Date.now(), activity?: InputActivity): void {
  batch(() => advanceClock(at, activity));
}

function advanceClock(at: number, activity?: InputActivity): void {
  ensureToday();
  now.set(at);
  const p = phase();
  if (p === "rest") {
    const end = restEnd();
    if (end != null && at >= end) finishRest();
    return;
  }
  if (p === "focus") {
    if (paused()) return;
    if (activity) applyFocusActivity(at, activity);
    if (idlePaused()) return;
  }
  if (p === "focus" || p === "postpone") {
    const end = focusEnd();
    if (end != null && at >= end) startRest(p === "focus");
  }
}

export function showApp(): void {
  if (phase() === "rest") {
    const screen = displays()[0];
    if (screen) Window.get(`rest:${screen.id}`)?.focus();
    return;
  }
  tick();
  placeMainWindow();
  const main = Window.get("main");
  main?.show();
  main?.focus();
}
