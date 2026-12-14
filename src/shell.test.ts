import { expect, open, test, type App } from "nsh/test";

const SETTINGS = "xiangzhuan.settings.v1";
// The app reads the live input-activity snapshot from the real home directory,
// whose timestamps are wall-clock values. A manual clock started at the real
// time would be compared with this machine's idle state, so each timeline starts
// at a fixed epoch that predates any snapshot the native helper can write.
const CLOCK_EPOCH = Date.UTC(2020, 0, 1);

function restWindowId(app: App): string {
  return `rest:${app.window("main").state()?.display ?? "1"}`;
}

test("loading legacy settings drops the daily cap and preserves current settings", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 45, maxDailySkips: 5, lockRest: false }) },
  });

  await app.waitUntil(() => !("maxDailySkips" in JSON.parse(app.storage()[SETTINGS])));
  const saved = JSON.parse(app.storage()[SETTINGS]);
  expect(saved.workMinutes).toBe(45);
  expect(saved.lockRest).toBe(false);
});

test("rest windows stay hidden through focus and only show at the rest", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 440,
    height: 680,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 25, restSeconds: 90 }) },
  });

  const main = app.window("main");
  const restId = restWindowId(app);
  expect(main.state()?.visible).toBe(true);
  // The native windows are created for reuse once the app is up, but they are
  // never shown during focus.
  await app.clock!.runFor(2000);
  expect(app.window(restId).state()?.visible ?? false).toBe(false);

  await main.pressClose();
  expect(main.state()?.visible).toBe(false);
  await app.clock!.fastForward(24 * 60_000);
  expect(app.window(restId).state()?.visible).toBe(false);

  await app.clock!.runFor(61_000);
  expect(app.window(restId).state()?.visible).toBe(true);
  expect(app.storage().restRevealOnMove).toBe("0");
});

test("pausing focus freezes the countdown across long idle periods", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 440,
    height: 680,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 25, restSeconds: 90 }) },
  });

  const restId = restWindowId(app);
  await app.press("pause-focus");
  await app.window("main").pressClose();

  await app.clock!.fastForward(30 * 60_000);
  expect(app.window(restId).state()?.visible).toBe(false);
});

test("rest windows hide again once the rest finishes", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 440,
    height: 680,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 1, restSeconds: 10, lockRest: false }) },
  });

  const restId = restWindowId(app);
  await app.window("main").pressClose();

  await app.clock!.fastForward(61_000);
  expect(app.window(restId).state()?.visible).toBe(true);

  // 10 s rest + the 12 s outro fallback + the 420 ms close delay.
  await app.clock!.runFor(11_000);
  await app.clock!.runFor(13_000);
  expect(app.window(restId).state()?.visible).toBe(false);
});

test("choosing the light rest screen persists for the next launch", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 440,
    height: 900,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 25, restSeconds: 90 }) },
  });

  await app.press("tab-settings");
  await app.press("label:休息画面 光影");
  await app.waitUntil(() => JSON.parse(app.storage()[SETTINGS]).restScene === "caustic");
  expect(JSON.parse(app.storage()[SETTINGS]).restScene).toBe("caustic");
});

test("the blank scene persists and only requests mouse movement during rest", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 360,
    height: 900,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 1, restSeconds: 10, lockRest: true }) },
  });
  await app.press("tab-settings");
  // Switch after the graphics scene has begun prewarming.
  await app.clock!.fastForward(56_000);
  await app.press("label:休息画面 息屏");
  await app.waitUntil(() => JSON.parse(app.storage()[SETTINGS]).restScene === "blank");
  expect(app.storage().restRevealOnMove).toBe("0");
  await app.clock!.runFor(5_000);
  await app.waitUntil(() => app.storage().restRevealOnMove === "1");
  expect(app.storage().restLock).toBe("1");
  await app.clock!.runFor(24_000);
  await app.waitUntil(() => app.storage().restRevealOnMove === "0");
  expect(app.storage().restLock).toBe("0");
});

test("an unknown rest scene falls back to the default", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    storage: { [SETTINGS]: JSON.stringify({ restScene: "moonlight" }) },
  });

  await app.waitUntil(() => JSON.parse(app.storage()[SETTINGS]).restScene === "random");
});

test("the idle thresholds persist and off-list values fall back", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    width: 440,
    height: 900,
    storage: { [SETTINGS]: JSON.stringify({ workMinutes: 25, restSeconds: 90 }) },
  });

  await app.press("tab-rhythm");
  await app.press("label:空闲暂停 2 分");
  await app.press("label:空闲重置 5 分");
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage()[SETTINGS]);
    return saved.idlePauseMinutes === 2 && saved.idleResetMinutes === 5;
  });
  const saved = JSON.parse(app.storage()[SETTINGS]);
  expect(saved.idlePauseMinutes).toBe(2);
  expect(saved.idleResetMinutes).toBe(5);
});

test("a threshold below the option list is replaced by the default on load", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    clock: { time: CLOCK_EPOCH },
    storage: { [SETTINGS]: JSON.stringify({ idlePauseMinutes: 7, idleResetMinutes: 2 }) },
  });

  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage()[SETTINGS]);
    return saved.idlePauseMinutes === 1 && saved.idleResetMinutes === 3;
  });
  const saved = JSON.parse(app.storage()[SETTINGS]);
  expect(saved.idlePauseMinutes).toBe(1);
  expect(saved.idleResetMinutes).toBe(3);
});
