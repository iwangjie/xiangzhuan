import { expect, test } from "nsh/test";
import {
  activeRestScene,
  DEFAULT_SETTINGS,
  canPostponeNow,
  canSkipNow,
  finishOutro,
  finishRest,
  focusEnd,
  forceNext,
  idleAwayResets,
  idlePaused,
  IDLE_PAUSE_OPTIONS,
  IDLE_RESET_OPTIONS,
  pauseFocus,
  phase,
  phaseLabel,
  phaseLine,
  postponeRest,
  postpones,
  remainingMs,
  resolveRestAction,
  restActionConfirmation,
  restEnd,
  restForced,
  restFinishing,
  restInputLocked,
  restOpen,
  restSceneDrawn,
  resumeFocus,
  setAllowSkip,
  setIdlePauseMinutes,
  setIdleResetMinutes,
  setWorkMinutes,
  settings,
  skipEnabled,
  skipRest,
  startFocus,
  startRest,
  stats,
  stopCycle,
  tick,
  today,
} from "./state";

function reset(): void {
  stopCycle();
  focusEnd.set(null);
  restEnd.set(null);
  restOpen.set(false);
  restForced.set(false);
  forceNext.set(false);
  postpones.set(0);
  settings.set({ ...DEFAULT_SETTINGS, lockRest: false });
  restSceneDrawn.set(null);
  stats.set({ date: today(), focusMinutes: 0, rests: 0, skips: 0 });
}

test("the rest scene resolves the random default from its draw", () => {
  reset();
  expect(settings().restScene).toBe("random");
  restSceneDrawn.set("caustic");
  expect(activeRestScene()).toBe("caustic");
  restSceneDrawn.set(null);
  expect(activeRestScene()).toBe("shrine");
});

test("an explicit scene ignores the random draw", () => {
  reset();
  settings.update((s) => ({ ...s, restScene: "caustic" }));
  restSceneDrawn.set(null);
  expect(activeRestScene()).toBe("caustic");
  settings.update((s) => ({ ...s, restScene: "shrine" }));
  restSceneDrawn.set("caustic");
  expect(activeRestScene()).toBe("shrine");
  settings.update((s) => ({ ...s, restScene: "blank" }));
  expect(activeRestScene()).toBe("blank");
});

function restFromFocus(): void {
  startFocus();
  focusEnd.set(Date.now() - 1);
  tick();
  expect(phase()).toBe("rest");
}

test("a focus ends into a full rest", () => {
  reset();
  restFromFocus();
  expect(restOpen()).toBe(true);
  expect(restForced()).toBe(false);
});

test("the default rest locks out skipping and postponing", () => {
  reset();
  settings.update((s) => ({ ...s, lockRest: true }));
  restFromFocus();
  expect(restInputLocked()).toBe(true);
  expect(canSkipNow()).toBe(false);
  expect(canPostponeNow()).toBe(false);
  skipRest();
  expect(phase()).toBe("rest");
  postponeRest();
  expect(phase()).toBe("rest");
  expect(restOpen()).toBe(true);
});

test("enabling skipping unlocks rest actions from the default settings", () => {
  reset();
  settings.set({ ...DEFAULT_SETTINGS });
  expect(skipEnabled()).toBe(false);
  setAllowSkip(true);
  expect(skipEnabled()).toBe(true);
  expect(settings().lockRest).toBe(false);
  restFromFocus();
  expect(canSkipNow()).toBe(true);
  expect(canPostponeNow()).toBe(true);
  setAllowSkip(false);
  expect(canSkipNow()).toBe(false);
  expect(canPostponeNow()).toBe(true);
});

test("only the third postponement asks for confirmation and forces the next rest", () => {
  reset();
  restFromFocus();
  for (let i = 0; i < 2; i++) {
    expect(canPostponeNow()).toBe(true);
    postponeRest();
    expect(restActionConfirmation()).toBe(null);
    expect(phase()).toBe("postpone");
    startRest();
  }
  postponeRest();
  expect(restActionConfirmation()?.action).toBe("postpone");
  expect(postpones()).toBe(2);
  expect(forceNext()).toBe(false);
  expect(phase()).toBe("rest");
  resolveRestAction(restActionConfirmation()!.id, false);
  expect(restActionConfirmation()).toBe(null);
  expect(postpones()).toBe(2);
  expect(phase()).toBe("rest");
  postponeRest();
  resolveRestAction(restActionConfirmation()!.id, true);
  expect(phase()).toBe("postpone");
  expect(forceNext()).toBe(true);
  startRest();
  expect(restForced()).toBe(true);
  expect(canPostponeNow()).toBe(false);
  expect(canSkipNow()).toBe(false);
  finishRest();
  // The rest window keeps playing the burn-out/pour outro; it ends on "done".
  expect(phase()).toBe("rest");
  expect(canPostponeNow()).toBe(false);
  expect(canSkipNow()).toBe(false);
  finishOutro();
  expect(forceNext()).toBe(false);
  expect(phase()).toBe("focus");
  startRest();
  expect(canSkipNow()).toBe(true);
});

test("a skip requires confirmation and forces the next rest only once", () => {
  reset();
  restFromFocus();
  skipRest();
  const first = restActionConfirmation()!;
  expect(first.action).toBe("skip");
  expect(phase()).toBe("rest");
  expect(stats().skips).toBe(0);
  expect(forceNext()).toBe(false);
  skipRest();
  expect(restActionConfirmation()?.id).toBe(first.id);
  resolveRestAction(first.id, false);
  expect(phase()).toBe("rest");
  expect(stats().skips).toBe(0);
  skipRest();
  const second = restActionConfirmation()!;
  resolveRestAction(first.id, true);
  expect(restActionConfirmation()?.id).toBe(second.id);
  expect(phase()).toBe("rest");
  resolveRestAction(second.id, true);
  resolveRestAction(second.id, true);
  expect(stats().skips).toBe(1);
  expect(forceNext()).toBe(true);
  expect(phase()).toBe("focus");
  startRest();
  expect(restForced()).toBe(true);
});

test("rest expiry dismisses the pending confirmation even when the user confirms first", () => {
  reset();
  restFromFocus();
  skipRest();
  const confirmation = restActionConfirmation()!;
  restEnd.set(Date.now() - 1);
  resolveRestAction(confirmation.id, true);
  expect(restActionConfirmation()).toBe(null);
  expect(phase()).toBe("rest");
  expect(restFinishing()).toBe(true);
  expect(stats().skips).toBe(0);
  expect(forceNext()).toBe(false);
  finishOutro();
});

test("a rest with skipping off can only be postponed", () => {
  reset();
  settings.update((s) => ({ ...s, allowSkip: false }));
  restFromFocus();
  expect(canSkipNow()).toBe(false);
  skipRest();
  expect(phase()).toBe("rest");
  expect(canPostponeNow()).toBe(true);
  postponeRest();
  expect(phase()).toBe("postpone");
});

test("pausing freezes focus and resuming gives the time back", () => {
  reset();
  startFocus();
  const end = focusEnd();
  expect(end).not.toBe(null);
  pauseFocus();
  const frozen = remainingMs();
  tick();
  expect(remainingMs()).toBe(frozen);
  expect(focusEnd()).toBe(end);
  resumeFocus();
  // The paused duration (0 ms inside one test) is returned; never lost.
  expect(focusEnd()).toBeGreaterThanOrEqual(end!);
});

test("changing the focus length mid-session rescales the remainder", () => {
  reset();
  startFocus();
  const before = remainingMs();
  setWorkMinutes(50);
  expect(settings().workMinutes).toBe(50);
  expect(remainingMs()).toBeGreaterThan(before * 1.8);
});

const minute = 60_000;

test("the default idle thresholds pause at one minute and reset at three", () => {
  reset();
  expect(DEFAULT_SETTINGS.idlePauseMinutes).toBe(1);
  expect(DEFAULT_SETTINGS.idleResetMinutes).toBe(3);
});

test("one idle minute freezes the timer and a short absence resumes the remainder", () => {
  reset();
  startFocus();
  const since = focusEnd()! - 23 * minute;
  tick(since + minute - 1, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(false);
  tick(since + minute + 200, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(true);
  // The freeze lands on the configured minute after the last input, not on
  // the tick that noticed it.
  expect(remainingMs()).toBe(22 * minute);
  tick(since + 2.5 * minute, { idleSince: since, lastAway: null });
  expect(remainingMs()).toBe(22 * minute);
  expect(phase()).toBe("focus");
  const until = since + 2.5 * minute;
  const activity = { idleSince: null, lastAway: { since, until } };
  tick(until, activity);
  expect(idlePaused()).toBe(false);
  expect(remainingMs()).toBe(22 * minute);
  tick(until + minute, activity);
  expect(remainingMs()).toBe(21 * minute);
});

test("an absence at the reset threshold restarts a full round on input", () => {
  reset();
  settings.update((value) => ({ ...value, workMinutes: 45 }));
  startFocus();
  const since = focusEnd()! - 40 * minute;
  const until = since + 3 * minute;
  const focusBefore = stats().focusMinutes;
  tick(since + minute, { idleSince: since, lastAway: null });
  tick(until, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(true);
  expect(idleAwayResets()).toBe(true);
  tick(until, { idleSince: null, lastAway: { since, until } });
  expect(idlePaused()).toBe(false);
  expect(remainingMs()).toBe(45 * minute);
  expect(phase()).toBe("focus");
  expect(stats().focusMinutes).toBe(focusBefore);
});

test("a mid-absence pause is reported as a pending reset", () => {
  reset();
  startFocus();
  const since = focusEnd()! - 22 * minute;
  tick(since + minute + 200, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(true);
  expect(idleAwayResets()).toBe(false);
  tick(since + 3 * minute, { idleSince: since, lastAway: null });
  expect(idleAwayResets()).toBe(true);
  expect(phaseLabel()).toBe("已离开");
  expect(phaseLine()).toBe("离开已久，回来重起一轮。");
});

test("a short absence under the pause threshold keeps the remainder", () => {
  reset();
  startFocus();
  const since = focusEnd()! - 22 * minute;
  const until = since + 30_000;
  tick(until, { idleSince: null, lastAway: { since, until } });
  expect(phase()).toBe("focus");
  expect(idlePaused()).toBe(false);
  // Under a minute away the incense keeps burning: the clock did not stop.
  expect(remainingMs()).toBe(22 * minute - 30_000);
});

test("a completed absence across a long sleep resets even without a tick", () => {
  reset();
  startFocus();
  const since = focusEnd()! - 22 * minute;
  const until = since + 28 * minute;
  tick(until + 100, { idleSince: null, lastAway: { since, until } });
  expect(phase()).toBe("focus");
  expect(remainingMs()).toBe(25 * minute - 100);
});

test("the idle thresholds are configurable and ignore values off the list", () => {
  reset();
  setIdlePauseMinutes(2);
  setIdleResetMinutes(10);
  expect(settings().idlePauseMinutes).toBe(2);
  expect(settings().idleResetMinutes).toBe(10);
  // Only the offered steps mean anything; anything else leaves the setting be.
  setIdlePauseMinutes(7);
  setIdleResetMinutes(4);
  expect(settings().idlePauseMinutes).toBe(2);
  expect(settings().idleResetMinutes).toBe(10);
  setIdlePauseMinutes(1);
  setIdleResetMinutes(3);
  expect(settings().idlePauseMinutes).toBe(1);
  expect(settings().idleResetMinutes).toBe(3);
  expect(IDLE_PAUSE_OPTIONS).toEqual([1, 2]);
  expect(IDLE_RESET_OPTIONS).toEqual([3, 5, 10]);
});

test("a configured pause threshold drives the freeze", () => {
  reset();
  setIdlePauseMinutes(2);
  startFocus();
  const since = focusEnd()! - 23 * minute;
  tick(since + 2 * minute - 1, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(false);
  tick(since + 2 * minute + 200, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(true);
  expect(remainingMs()).toBe(21 * minute);
});

test("input at the pause boundary releases a freeze even without a recorded absence", () => {
  reset();
  startFocus();
  const since = focusEnd()! - 25 * minute;
  const at = since + minute;
  tick(at, { idleSince: since, lastAway: null });
  expect(idlePaused()).toBe(true);
  tick(at + 100, { idleSince: null, lastAway: null });
  expect(idlePaused()).toBe(false);
  expect(remainingMs()).toBe(24 * minute);
});

test("idle tracking leaves manual pause and the active rest countdown alone", () => {
  reset();
  startFocus();
  pauseFocus();
  const frozen = remainingMs();
  const since = Date.now() + 1;
  const until = since + 30 * minute;
  tick(until, { idleSince: null, lastAway: { since, until } });
  expect(remainingMs()).toBe(frozen);
  expect(idlePaused()).toBe(false);
  resumeFocus();
  startRest();
  tick(restEnd()!, { idleSince: Date.now() - 30 * minute, lastAway: null });
  expect(restFinishing()).toBe(true);
});

test("the daily skip count no longer prevents an eligible skip", () => {
  reset();
  stats.update((s) => ({ ...s, skips: 24 }));
  restFromFocus();
  expect(canSkipNow()).toBe(true);
  skipRest();
  resolveRestAction(restActionConfirmation()!.id, true);
  expect(stats().skips).toBe(25);
  expect(phase()).toBe("focus");
});
