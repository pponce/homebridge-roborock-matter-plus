"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  NativeScheduleController,
} = require("../roborockLib/lib/nativeScheduleController");
const {
  atLocal,
  shiftedCron,
  nextReset,
} = require("../roborockLib/lib/scheduleCalendar");
const {
  cleaningFromStatus,
  createNativeScheduleApi,
  parseTimers,
} = require("../roborockLib/lib/nativeScheduleApi");
const clone = (v) => JSON.parse(JSON.stringify(v));
process.env.TZ = "America/Los_Angeles";
const time = (clock, date = "2026-10-09") =>
  Date.parse(`${date}T${clock}:00-07:00`);
function job(id, cron, enabled = true) {
  return {
    id,
    cron,
    timeZoneId: "America/Los_Angeles",
    enabled,
    repeated: true,
    nextFireTime: 123,
    param: {
      id: 1,
      method: "server_scheduled_start",
      params: [{ name: `timer-${id}`, segments: "1,2", fan_power: 104 }],
    },
  };
}
function harness(
  t,
  {
    now = time("09:05"),
    jobs = [job(1, "0 9 ? * 1,2,3,4,5"), job(2, "30 9 ? * 1,2,3,4,5")],
    minutes = 60,
    controls = {
      scheduleReturnToDock: true,
      exposeSchedulePauseUntilTomorrowSwitch: true,
    },
  } = {}
) {
  const h = {
    now,
    jobs: clone(jobs),
    timers: jobs.map((j) => ({ id: `timer-${j.id}`, enabled: true })),
    cleaning: true,
    statusReads: 0,
    calls: [],
    saved: { version: 1, robots: {} },
    controllers: [],
  };
  const store = {
    load: () => clone(h.saved),
    save: (data) => {
      if (h.storageFails) throw new Error("disk unavailable");
      h.saved = clone(data);
    },
  };
  const api = {
    getJobs: async () => {
      if (h.readFails) throw new Error("cloud unavailable");
      return clone(h.jobs);
    },
    getTimers: async () => clone(h.timers),
    putJob: async (_d, id, body) => {
      h.calls.push(["job", id, clone(body)]);
      if (h.rejectJob === id) throw new Error("write refused");
      const index = h.jobs.findIndex((j) => String(j.id) === id);
      h.jobs[index] = { id: h.jobs[index].id, ...clone(body) };
      if (h.loseAck) {
        h.readFails = true;
        throw new Error("lost reply");
      }
    },
    putTimer: async (_d, id, enabled) => {
      h.calls.push(["timer", id, enabled]);
      h.timers.find((timer) => timer.id === id).enabled = enabled;
      if (h.mirrorCloudFlag)
        h.jobs.find((job) => `timer-${job.id}` === id).enabled = enabled;
    },
    dockIfCleaning: async () => {
      h.statusReads++;
      if (!h.cleaning) return false;
      h.calls.push(["dock"]);
      h.cleaning = false;
      return true;
    },
  };
  h.newController = (config = {}) => {
    const controller = new NativeScheduleController({
      api,
      store,
      clock: () => h.now,
      config: {
        enableScheduleDelay: true,
        enableSchedulePauseUntilTomorrow: true,
        scheduleDelayMinutes: minutes,
        ...controls,
        ...config,
      },
    });
    h.controllers.push(controller);
    return controller;
  };
  h.controller = h.newController();
  t.after(() => h.controllers.forEach((c) => c.dispose()));
  return h;
}

for (const action of ["pause", "delay", "startDelay"]) {
  test(`${action} leaves active cleaning alone by default`, async (t) => {
    for (const controls of [{}, { scheduleReturnToDock: false }]) {
      const h = harness(t, { controls });
      await h.controller.execute("robot", action);
      assert.equal(h.statusReads, 0);
      assert.equal(h.cleaning, true);
      assert.equal(
        h.calls.some(([kind]) => kind === "dock"),
        false
      );
      if (action === "pause") {
        assert.equal(h.controller.status("robot").paused, true);
        assert.ok(h.timers.every((timer) => !timer.enabled));
      } else {
        assert.equal(h.jobs[0].cron, "0 9 ? * 1,2,3,4,5");
        assert.equal(h.jobs[1].cron, "30 10 ? * 1,2,3,4,5");
        assert.equal(h.saved.robots.robot.jobs["1"], undefined);
      }
    }
  });

  test(`${action} docks once when enabled and never during recovery`, async (t) => {
    const h = harness(t, { controls: { scheduleReturnToDock: true } });
    await h.controller.execute("robot", action);
    assert.equal(h.cleaning, false);
    assert.deepEqual(h.calls[0], ["dock"]);
    h.controller.dispose();
    h.cleaning = true;
    h.now = time("00:10", "2026-10-10");
    const restarted = h.newController();
    await restarted.initialize();
    assert.equal(h.cleaning, true);
    assert.equal(h.statusReads, 1);
    assert.equal(h.calls.filter(([kind]) => kind === "dock").length, 1);
    assert.equal(restarted.status("robot").paused, false);
    assert.equal(restarted.status("robot").delayed, false);
  });
}

// Drive the real adapter with fresh robot replies while the controller owns
// the schedule changes. A dock acknowledgement can precede a state change.
function dockingHarness(t, states, rejectedCommand) {
  const h = harness(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: h.now });
  h.commands = [];
  h.logs = [];
  h.controller.log = (id, message) => h.logs.push([id, message]);
  const adapter = createNativeScheduleApi(
    {
      messageQueueHandler: {
        async sendRequest(duid, method, params, secure, unused, options) {
          assert.equal(duid, "robot");
          assert.equal(method, "get_status");
          assert.deepEqual(params, []);
          if (h.statusReads++) assert.ok(options.requestTimeoutMs <= 8000);
          const next = states.shift();
          assert.ok(next, "unexpected status read");
          return [{ charge_status: 1, ...next }];
        },
      },
      vacuums: {
        robot: {
          async command(duid, method, params, options) {
            assert.equal(duid, "robot");
            assert.deepEqual(params, []);
            assert.equal(options.waitForResult, true);
            assert.equal(options.throwOnError, true);
            assert.equal(h.calls.length, 0);
            h.commands.push(method);
            if (method === rejectedCommand) throw new Error("command refused");
          },
        },
      },
    },
    {
      currentThrottleError: () => undefined,
      recordRequest() {},
      recordThrottle() {},
    }
  );
  h.controller.api.dockIfCleaning = adapter.dockIfCleaning;
  h.run = async (action, expectedFailure) => {
    const run = h.controller.execute("robot", action);
    const result = expectedFailure ? assert.rejects(run, expectedFailure) : run;
    // Advance the clock through both bounded status checks.
    for (let i = 0; i < 16; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
    await result;
  };
  return h;
}

const washing = { state: 23, in_cleaning: 3 };
const paused = { state: 10, in_cleaning: 3 };
const returning = { state: 6, in_cleaning: 0 };

for (const action of ["pause", "delay", "startDelay"]) {
  test(`${action} sends a paused room clean to charge once before schedule edits`, async (t) => {
    const h = dockingHarness(t, [paused]);
    await h.run(action);
    assert.equal(h.statusReads, 1);
    assert.deepEqual(h.commands, ["app_charge"]);
    assert.match(h.logs[0][1], /return to dock for a paused clean/);
    if (action === "pause") {
      assert.ok(h.timers.every((timer) => !timer.enabled));
      assert.equal(h.controller.status("robot").paused, true);
    } else {
      // At 09:05 both the interrupted 09:00 run and the 09:30 run qualify.
      assert.deepEqual(
        h.jobs.map((job) => job.cron),
        ["0 10 ? * 1,2,3,4,5", "30 10 ? * 1,2,3,4,5"]
      );
    }
  });

  test(`${action} stops an active wash and confirms return before editing schedules`, async (t) => {
    const h = dockingHarness(t, [
      washing,
      washing,
      paused,
      paused,
      { state: 10, in_cleaning: 0 },
      returning,
    ]);
    await h.run(action);
    assert.deepEqual(h.commands, ["app_stop_wash", "app_charge"]);
    assert.equal(h.statusReads, 6);
    assert.match(h.logs[0][1], /stopped mop washing.*state 6/);
    if (action === "pause") {
      assert.ok(h.timers.every((timer) => !timer.enabled));
      assert.equal(h.controller.status("robot").paused, true);
    } else {
      assert.deepEqual(
        h.jobs.map((j) => j.cron),
        ["0 10 ? * 1,2,3,4,5", "30 10 ? * 1,2,3,4,5"]
      );
    }
  });
}

test("only an unfinished cleaning task qualifies a paused robot for docking", () => {
  for (const mode of [1, 2, 3]) {
    const status = { state: 10, in_cleaning: mode };
    assert.equal(cleaningFromStatus({ ...status, charge_status: 0 }), true);
    assert.equal(cleaningFromStatus({ ...status, charge_status: 1 }), true);
  }
  for (const mode of [0, null, undefined, 4, "3"]) {
    assert.equal(cleaningFromStatus({ state: 10, in_cleaning: mode }), false);
  }
  for (const state of [3, 6, 8, 15, 100]) {
    assert.equal(cleaningFromStatus({ state, in_cleaning: 3 }), false);
  }
});

test("schedule pause leaves a paused job alone with docking disabled", async (t) => {
  const h = dockingHarness(t, [paused]);
  h.controller = h.newController({ scheduleReturnToDock: false });
  await h.run("pause");
  assert.deepEqual(h.commands, []);
  assert.equal(h.statusReads, 0);
  assert.ok(h.timers.every((timer) => !timer.enabled));
});

test("a rejected dock for a paused job is not replayed", async (t) => {
  const h = dockingHarness(t, [paused], "app_charge");
  await h.run("pause", /command refused/);
  assert.deepEqual(h.commands, ["app_charge"]);
  assert.deepEqual(h.calls, []);
  assert.equal(h.controller.status("robot").paused, false);
});

test("travelling to wash goes directly to charge", async (t) => {
  const h = dockingHarness(t, [{ state: 26, in_cleaning: 3 }]);
  await h.run("pause");
  assert.deepEqual(h.commands, ["app_charge"]);
  assert.equal(h.statusReads, 1);
});

for (const state of [6, 8, 15, 100]) {
  test(`state ${state} after wash stop needs no extra dock command`, async (t) => {
    const h = dockingHarness(t, [washing, { state, in_cleaning: 0 }]);
    await h.run("pause");
    assert.deepEqual(h.commands, ["app_stop_wash"]);
    assert.ok(h.timers.every((timer) => !timer.enabled));
  });
}

for (const state of [10, 23, 26]) {
  test(`state ${state} without a cleaning task leaves the dock alone`, async (t) => {
    const h = dockingHarness(t, [{ state, in_cleaning: 0 }]);
    await h.run("delay");
    assert.deepEqual(h.commands, []);
    assert.equal(h.jobs[0].cron, "0 9 ? * 1,2,3,4,5");
    assert.equal(h.jobs[1].cron, "30 10 ? * 1,2,3,4,5");
    assert.equal(cleaningFromStatus({ state }), false);
  });
}

for (const [reason, states, error, rejected] of [
  ["wash stop refused", [washing], /command refused/, "app_stop_wash"],
  ["new clean", [washing, { state: 18 }], /washing stopped/],
  ["missing state", [washing, {}], /fresh cleaning state/],
  ["new task", [washing, { state: 10, in_cleaning: 2 }], /washing stopped/],
  ["wash still active", Array(5).fill(washing), /washing stopped/],
  ["charge refused", [washing, paused], /command refused/, "app_charge"],
  ["still paused", [washing, ...Array(5).fill(paused)], /confirm return/],
]) {
  test(`no replay or schedule edits when docking fails (${reason})`, async (t) => {
    const h = dockingHarness(t, [...states], rejected);
    await h.run("pause", error);
    const charging = states.includes(paused);
    assert.deepEqual(
      h.commands,
      charging ? ["app_stop_wash", "app_charge"] : ["app_stop_wash"]
    );
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.status("robot").paused, false);
  });
}

test("a hidden switch uses the setting and retains the saved Home preference", async (t) => {
  const h = harness(t, { controls: { schedulePauseUntilTomorrow: false } });
  const exposed = { exposeSchedulePauseUntilTomorrowSwitch: true };
  const home = h.newController(exposed);
  assert.equal(home.pauseUntilTomorrow, true);
  await home.setPauseUntilTomorrow(false);
  await home.execute("robot", "pause");
  home.dispose();
  // A journal created when only the Home preference existed.
  delete h.saved.robots.robot.autoResume;
  h.now = time("09:05", "2026-10-12");
  const settings = h.newController({ schedulePauseUntilTomorrow: true });
  await settings.initialize();
  assert.equal(settings.pauseUntilTomorrow, true);
  assert.equal(settings.status("robot").paused, true);
  assert.equal(h.saved.robots.robot.expiresAt, time("00:05", "2026-10-13"));
  await assert.rejects(settings.setPauseUntilTomorrow(false), /settings/);
  assert.equal(h.saved.pauseUntilTomorrow, false);
  settings.dispose();
  const restored = h.newController(exposed);
  await restored.initialize();
  assert.equal(restored.pauseUntilTomorrow, false);
  h.now = time("00:06", "2026-10-13");
  await restored.recoverDue();
  assert.equal(restored.status("robot").paused, true);
});

test("re-enabling automatic resume in settings schedules the next reset only once", async (t) => {
  const h = harness(t, { controls: {} });
  assert.equal(h.controller.pauseUntilTomorrow, true);
  await h.controller.execute("robot", "pause");
  h.controller.dispose();
  const indefinite = h.newController({ schedulePauseUntilTomorrow: false });
  await indefinite.initialize();
  assert.equal(indefinite.pauseUntilTomorrow, false);
  h.now = time("09:05", "2026-10-12");
  await indefinite.recoverDue();
  assert.equal(indefinite.status("robot").paused, true);
  indefinite.dispose();
  const timed = h.newController({ scheduleResetTime: "10:15" });
  await timed.initialize();
  assert.equal(timed.status("robot").paused, true);
  assert.equal(h.saved.robots.robot.expiresAt, time("10:15", "2026-10-12"));
  timed.dispose();
  h.now = time("10:20", "2026-10-12");
  const missed = h.newController({ scheduleResetTime: "10:15" });
  await missed.initialize();
  assert.equal(missed.status("robot").paused, false);
  assert.ok(h.timers.every((timer) => timer.enabled));
});

test("a delay that becomes a pause follows the configured reset preference", async (t) => {
  const h = harness(t, {
    controls: { schedulePauseUntilTomorrow: false },
    now: time("23:45"),
    jobs: [job(1, "50 23 ? * 5")],
  });
  await h.controller.execute("robot", "delay");
  h.controller.dispose();
  h.now = time("00:06", "2026-10-10");
  const restarted = h.newController();
  await restarted.initialize();
  assert.equal(restarted.status("robot").paused, true);
  assert.equal(restarted.status("robot").delayed, true);
  assert.equal(h.timers[0].enabled, false);
  await restarted.execute("robot", "cancelDelay");
  assert.equal(h.timers[0].enabled, true);
  assert.equal(h.statusReads, 0);
});

test("stacks by current times, re-evaluates after completion, and restores exact originals", async (t) => {
  const h = harness(t),
    originals = clone(h.jobs);
  await h.controller.execute("robot", "delay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 10 ? * 1,2,3,4,5", "30 10 ? * 1,2,3,4,5"]
  );
  assert.deepEqual(
    h.timers.map((v) => v.enabled),
    [true, true]
  );
  assert.equal(h.controller.status("robot").delayed, true);
  h.now = time("09:20");
  await h.controller.execute("robot", "delay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 11 ? * 1,2,3,4,5", "30 11 ? * 1,2,3,4,5"]
  );
  h.now = time("11:20");
  await h.controller.execute("robot", "delay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 11 ? * 1,2,3,4,5", "30 12 ? * 1,2,3,4,5"]
  );
  assert.equal(h.calls.filter((c) => c[0] === "dock").length, 1);
  await h.controller.execute("robot", "cancelDelay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    originals.map((j) => j.cron)
  );
  assert.deepEqual(
    h.jobs.map((j) => j.param),
    originals.map((j) => j.param)
  );
  assert.equal(h.controller.status("robot").delayed, false);
});

for (const [action, config] of [
  ["pause", { schedulePauseAll: false, schedulePausePerVacuum: true }],
  ["pause", { schedulePauseAll: true, schedulePausePerVacuum: false }],
  ["delay", { scheduleDelayAll: false, scheduleDelayPerVacuum: true }],
  ["delay", { scheduleDelayAll: true, scheduleDelayPerVacuum: false }],
]) {
  test(`${action} survives restart with only ${Object.values(config)[0] ? "all-vacuum" : "per-vacuum"} controls selected`, async (t) => {
    const h = harness(t);
    await h.controller.execute("robot", action);
    h.controller.dispose();
    const calls = h.calls.length,
      jobs = clone(h.jobs),
      timers = clone(h.timers);
    const restarted = h.newController(config);
    await restarted.initialize();
    assert.equal(h.calls.length, calls);
    assert.deepEqual(h.jobs, jobs);
    assert.deepEqual(h.timers, timers);
    assert.equal(
      restarted.status("robot")[action === "pause" ? "paused" : "delayed"],
      true
    );
  });
}

test("hiding the last pause control restores an indefinite pause while leaving the preference OFF", async (t) => {
  const h = harness(t);
  h.timers[1].enabled = false;
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "pause");
  h.controller.dispose();
  const restarted = h.newController({
    schedulePauseAll: false,
    schedulePausePerVacuum: false,
  });
  await restarted.initialize();
  assert.equal(restarted.status("robot").paused, false);
  assert.deepEqual(
    h.timers.map((v) => v.enabled),
    [true, false]
  );
  assert.equal(restarted.pauseUntilTomorrow, false);
});

test("hiding the last delay control restores stacked times before the daily reset", async (t) => {
  const h = harness(t),
    originals = clone(h.jobs);
  await h.controller.execute("robot", "delay");
  await h.controller.execute("robot", "delay");
  h.controller.dispose();
  const restarted = h.newController({
    scheduleDelayAll: false,
    scheduleDelayPerVacuum: false,
  });
  await restarted.initialize();
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    originals.map((j) => j.cron)
  );
  assert.equal(restarted.status("robot").delayed, false);
});

test("hiding the last delay control also restores an indefinite cutoff pause", async (t) => {
  const h = harness(t, { now: time("23:10"), jobs: [job(1, "30 23 ? * 5")] });
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "delay");
  h.controller.dispose();
  assert.equal(h.controller.status("robot").paused, true);
  const restarted = h.newController({
    scheduleDelayAll: false,
    scheduleDelayPerVacuum: false,
  });
  await restarted.initialize();
  assert.equal(restarted.status("robot").paused, false);
  assert.equal(restarted.status("robot").delayed, false);
  assert.equal(h.timers[0].enabled, true);
});

test("a paused vacuum receives no time edit; a new manual clean is docked only on an explicit press", async (t) => {
  const h = harness(t);
  h.timers[1].enabled = false;
  await h.controller.execute("robot", "pause");
  assert.equal(h.controller.status("robot").paused, true);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [false, false]
  );
  h.cleaning = true;
  await h.controller.recoverDue();
  assert.equal(h.cleaning, true);
  await h.controller.execute("robot", "delay");
  assert.equal(h.cleaning, false);
  assert.equal(h.calls.filter((c) => c[0] === "job").length, 0);
  await h.controller.execute("robot", "resume");
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [true, false]
  );
});

test("pausing a delayed vacuum restores times while timers remain off, then unpause restores its mask", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  await h.controller.execute("robot", "pause");
  assert.equal(h.controller.status("robot").delayed, false);
  assert.equal(h.controller.status("robot").paused, true);
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 9 ? * 1,2,3,4,5", "30 9 ? * 1,2,3,4,5"]
  );
  assert.equal(
    h.timers.some((t) => t.enabled),
    false
  );
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.controller.status("robot").paused, true);
});

test("disabled and off-day schedules are not shifted", async (t) => {
  const h = harness(t, {
    jobs: [job(1, "30 9 ? * 5"), job(2, "0 10 ? * 5"), job(3, "0 10 ? * 6")],
  });
  h.timers[1].enabled = false;
  await h.controller.execute("robot", "delay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["30 10 ? * 5", "0 10 ? * 5", "0 10 ? * 6"]
  );
  assert.equal(h.timers[1].enabled, false);
});

test("crossing midnight rotates weekdays but reaching the reset converts to a pause", async (t) => {
  const h = harness(t, { now: time("22:59"), jobs: [job(1, "0 23 ? * 5")] });
  h.cleaning = false;
  await h.controller.execute("robot", "delay");
  assert.equal(h.jobs[0].cron, "0 0 ? * 6");
  h.now = time("00:02", "2026-10-10");
  h.cleaning = true;
  await h.controller.execute("robot", "delay");
  assert.equal(h.jobs[0].cron, "0 23 ? * 5");
  assert.equal(h.controller.status("robot").paused, true);
  assert.equal(h.controller.status("robot").delayed, true);
  h.now = time("00:05", "2026-10-10");
  await h.controller.recoverDue();
  assert.equal(h.timers[0].enabled, true);
  assert.equal(h.controller.status("robot").paused, false);
});

test("saved originals recover after a restart and a lost write acknowledgement", async (t) => {
  const h = harness(t);
  h.loseAck = true;
  await assert.rejects(h.controller.execute("robot", "delay"));
  assert.equal(
    h.saved.robots.robot.jobs["1"].original.cron,
    "0 9 ? * 1,2,3,4,5"
  );
  assert.equal(h.controller.status("robot").delayed, true);
  h.controller.dispose();
  h.loseAck = false;
  h.readFails = false;
  h.now += 61000;
  const restarted = h.newController();
  await restarted.initialize();
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 9 ? * 1,2,3,4,5", "30 9 ? * 1,2,3,4,5"]
  );
  assert.deepEqual(
    h.timers.map((v) => v.enabled),
    [true, true]
  );
  assert.equal(restarted.status("robot").delayed, false);
});

test("an outage during cancellation retains active state until restoration succeeds", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  h.readFails = true;
  await assert.rejects(h.controller.execute("robot", "cancelDelay"));
  assert.equal(h.controller.status("robot").delayed, true);
  h.readFails = false;
  h.now += 61000;
  await h.controller.recoverDue();
  assert.equal(h.controller.status("robot").delayed, false);
});

test("restoration preserves manual enable changes and abandons conflicting cron edits", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  h.jobs[0].enabled = false;
  h.timers[0].enabled = false;
  h.jobs[1].cron = "42 14 ? * 5";
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.jobs[0].cron, "0 9 ? * 1,2,3,4,5");
  assert.equal(h.jobs[0].enabled, false);
  assert.equal(h.timers[0].enabled, false);
  assert.equal(h.jobs[1].cron, "42 14 ? * 5");
  assert.equal(
    h.saved.robots.robot.conflicts[0].saved.original.cron,
    "30 9 ? * 1,2,3,4,5"
  );
});

test("no schedule mutation starts if saving originals fails", async (t) => {
  const h = harness(t);
  h.storageFails = true;
  await assert.rejects(h.controller.execute("robot", "delay"));
  assert.equal(
    h.calls.filter((c) => ["timer", "job"].includes(c[0])).length,
    0
  );
});

test("turning a feature off restores saved changes at startup", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  h.controller.dispose();
  const disabled = h.newController({
    enableScheduleDelay: false,
    enableSchedulePauseUntilTomorrow: false,
  });
  await disabled.initialize();
  assert.equal(disabled.status("robot").delayed, false);
  assert.equal(h.jobs[0].cron, "0 9 ? * 1,2,3,4,5");
});

test("stateful ON is idempotent; momentary delay presses still add time", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "startDelay");
  const calls = h.calls.length;
  await h.controller.execute("robot", "startDelay");
  assert.equal(h.calls.length, calls);
  await h.controller.execute("robot", "delay");
  assert.equal(h.jobs[0].cron, "0 11 ? * 1,2,3,4,5");
});

test("calendar rejects ambiguous or nonexistent DST times and respects configurable reset", () => {
  assert.throws(
    () => atLocal("2026-11-01", 1, 30, "America/Los_Angeles"),
    /daylight/
  );
  assert.throws(
    () => atLocal("2026-03-08", 2, 30, "America/Los_Angeles"),
    /daylight/
  );
  assert.equal(nextReset(time("09:05"), "10:30"), time("10:30"));
  assert.equal(
    shiftedCron(
      job(1, "50 23 ? * 5"),
      time("23:50"),
      time("00:20", "2026-10-10")
    ),
    "20 0 ? * 6"
  );
});

test("fresh status and timer parsers never infer missing state as inactive", () => {
  assert.equal(cleaningFromStatus([{ state: 5 }]), true);
  assert.equal(cleaningFromStatus({ state: 23, in_cleaning: 1 }), true);
  assert.equal(cleaningFromStatus({ state: 8 }), false);
  assert.throws(() => cleaningFromStatus({}));
  assert.throws(() => parseTimers([[1, "unknown"]]));
});

test("Delay Active OFF can cancel its own cutoff pause without canceling an ordinary pause", async (t) => {
  const h = harness(t, { now: time("23:45"), jobs: [job(1, "50 23 ? * 5")] });
  h.cleaning = false;
  await h.controller.execute("robot", "delay");
  assert.equal(h.controller.status("robot").delayed, true);
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.timers[0].enabled, true);
  await h.controller.execute("robot", "pause");
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.timers[0].enabled, false);
  assert.equal(h.controller.status("robot").paused, true);
});

test("models that mirror timer enable into cloud.enabled preserve the fresh flag during edits", async (t) => {
  const h = harness(t);
  h.mirrorCloudFlag = true;
  await h.controller.execute("robot", "delay");
  assert.equal(
    h.jobs.every((j) => j.enabled),
    true
  );
  assert.equal(
    h.calls.filter((c) => c[0] === "job").every((c) => c[2].enabled === false),
    true
  );
  assert.equal(h.jobs[0].cron, "0 10 ? * 1,2,3,4,5");
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.jobs[0].cron, "0 9 ? * 1,2,3,4,5");
  assert.equal(
    h.jobs.every((j) => j.enabled),
    true
  );
});

test("turning an inactive Pause switch OFF does not cancel a separate active delay", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  await h.controller.execute("robot", "resume");
  assert.equal(h.controller.status("robot").delayed, true);
  assert.equal(h.jobs[0].cron, "0 10 ? * 1,2,3,4,5");
});

test("hiding the ordinary pause feature restores its mask even if Delay remains enabled", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "pause");
  h.controller.dispose();
  const changed = h.newController({ enableSchedulePauseUntilTomorrow: false });
  await changed.initialize();
  assert.equal(changed.status("robot").paused, false);
  assert.equal(
    h.timers.every((timer) => timer.enabled),
    true
  );
});

test("the three evening schedules shift using the wire timeZoneId and restore their exact payloads", async (t) => {
  const h = harness(t, {
    now: time("16:17"),
    jobs: [
      job(1, "10 18 ? * 1,2,3,4,5"),
      job(2, "28 18 ? * 1,2,3,4,5"),
      job(3, "49 18 ? * 1,2,3,4,5"),
    ],
  });
  h.cleaning = false;
  const original = clone(h.jobs);
  await h.controller.execute("robot", "delay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["10 19 ? * 1,2,3,4,5", "28 19 ? * 1,2,3,4,5", "49 19 ? * 1,2,3,4,5"]
  );
  assert.equal(h.controller.status("robot").delayed, true);
  for (const [, , body] of h.calls.filter((c) => c[0] === "job")) {
    assert.equal(body.timeZoneId, "America/Los_Angeles");
    assert.equal(Object.hasOwn(body, "timezone"), false);
    assert.deepEqual(Object.keys(body).sort(), [
      "cron",
      "enabled",
      "param",
      "repeated",
      "timeZoneId",
    ]);
  }
  await h.controller.execute("robot", "cancelDelay");
  const definition = (j) => {
    const result = clone(j);
    delete result.nextFireTime;
    return result;
  };
  assert.deepEqual(h.jobs.map(definition), original.map(definition));
  assert.equal(h.controller.status("robot").delayed, false);
});

test("invalid recurrence or timeZoneId is rejected before any schedule writes", async (t) => {
  for (const override of [
    { repeated: false },
    { timeZoneId: undefined },
    { timeZoneId: "" },
    { timeZoneId: "invalid-zone" },
  ]) {
    const h = harness(t, { jobs: [{ ...job(1, "30 9 ? * 5"), ...override }] });
    h.cleaning = false;
    await assert.rejects(
      h.controller.execute("robot", "delay"),
      /repeated|timeZoneId|time zone/i
    );
    assert.equal(h.calls.length, 0);
  }
});

test("calendar uses the cloud timezone even when the host timezone differs", () => {
  const { occurrenceToday } = require("../roborockLib/lib/scheduleCalendar");
  const originalZone = process.env.TZ;
  process.env.TZ = "UTC";
  try {
    const schedule = job(1, "50 23 ? * 5");
    const occurrence = occurrenceToday(schedule, time("23:20"));
    assert.equal(occurrence.timestamp, time("23:50"));
    assert.equal(
      shiftedCron(schedule, occurrence.timestamp, time("00:50", "2026-10-10")),
      "50 0 ? * 6"
    );
  } finally {
    process.env.TZ = originalZone;
  }
});

test("automatic resume defaults ON and the preference alone never operates a robot", async (t) => {
  const h = harness(t);
  assert.equal(h.controller.pauseUntilTomorrow, true);
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.setPauseUntilTomorrow(true);
  assert.equal(h.controller.pauseUntilTomorrow, true);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.saved.robots, {});
});

test("indefinite pause survives multiple resets and a restart without undoing manual enables", async (t) => {
  const h = harness(t);
  h.timers[1].enabled = false;
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "pause");
  h.controller.dispose();
  const calls = h.calls.length;
  h.now = time("10:00", "2026-10-12");
  const restarted = h.newController();
  await restarted.initialize();
  assert.equal(restarted.pauseUntilTomorrow, false);
  assert.equal(restarted.status("robot").paused, true);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [false, false]
  );
  h.timers[0].enabled = true;
  h.timers[1].enabled = true;
  await restarted.recoverDue();
  assert.equal(h.calls.length, calls);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [true, true]
  );
  await restarted.execute("robot", "resume");
  assert.equal(restarted.status("robot").paused, false);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [true, true]
  );
  assert.equal(restarted.pauseUntilTomorrow, false);
});

test("re-enabling automatic resume after missed resets waits until the next reset", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "pause");
  await h.controller.setPauseUntilTomorrow(false);
  h.now = time("10:00", "2026-10-12");
  await h.controller.setPauseUntilTomorrow(true);
  const calls = h.calls.length;
  await h.controller.recoverDue();
  assert.equal(h.controller.status("robot").paused, true);
  assert.equal(h.calls.length, calls);
  assert.equal(h.saved.robots.robot.expiresAt, time("00:05", "2026-10-13"));
  h.now = time("00:05", "2026-10-13");
  await h.controller.recoverDue();
  assert.equal(h.controller.status("robot").paused, false);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [true, true]
  );
  assert.equal(h.controller.pauseUntilTomorrow, true);
});

test("a new delay press does not expire an indefinite ordinary pause", async (t) => {
  const h = harness(t);
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "pause");
  const calls = h.calls.length;
  h.now = time("10:00", "2026-10-12");
  await h.controller.execute("robot", "delay");
  assert.equal(h.controller.status("robot").paused, true);
  assert.equal(h.calls.length, calls);
});

test("delayed times still restore daily with automatic pause resume OFF", async (t) => {
  const h = harness(t);
  const originals = h.jobs.map((j) => j.cron);
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "delay");
  h.now = time("00:05", "2026-10-10");
  await h.controller.recoverDue();
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    originals
  );
  assert.equal(h.controller.status("robot").delayed, false);
  assert.equal(h.controller.pauseUntilTomorrow, false);
});

test("a delay converted to a pause honors the preference and can still be canceled", async (t) => {
  const h = harness(t, { now: time("23:45"), jobs: [job(1, "50 23 ? * 5")] });
  h.cleaning = false;
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "delay");
  h.now = time("00:05", "2026-10-10");
  await h.controller.recoverDue();
  assert.equal(h.controller.status("robot").paused, true);
  assert.equal(h.controller.status("robot").delayed, true);
  assert.equal(h.timers[0].enabled, false);
  await h.controller.execute("robot", "cancelDelay");
  assert.equal(h.timers[0].enabled, true);
});

test("recovery and disabling pause exposure still restore with automatic resume OFF", async (t) => {
  const h = harness(t);
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "pause");
  h.readFails = true;
  await assert.rejects(h.controller.execute("robot", "resume"));
  h.readFails = false;
  h.now += 61000;
  await h.controller.recoverDue();
  assert.equal(h.controller.status("robot").paused, false);
  await h.controller.execute("robot", "pause");
  h.controller.dispose();
  const hidden = h.newController({ enableSchedulePauseUntilTomorrow: false });
  await hidden.initialize();
  assert.equal(hidden.status("robot").paused, false);
  assert.equal(hidden.pauseUntilTomorrow, false);
});

test("a failed preference save preserves the saved setting and pause deadline", async (t) => {
  const h = harness(t);
  await h.controller.setPauseUntilTomorrow(false);
  await h.controller.execute("robot", "pause");
  const before = clone(h.controller.state);
  h.now = time("10:00", "2026-10-12");
  h.storageFails = true;
  await assert.rejects(
    h.controller.setPauseUntilTomorrow(true),
    /disk unavailable/
  );
  assert.equal(h.controller.pauseUntilTomorrow, false);
  assert.deepEqual(h.controller.state, before);
});

test("queued expiration rechecks a preference switched OFF before it can run", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "pause");
  h.now = time("00:05", "2026-10-10");
  const preference = h.controller.setPauseUntilTomorrow(false);
  const expiration = h.controller.recoverDue();
  await Promise.all([preference, expiration]);
  assert.equal(h.controller.status("robot").paused, true);
  assert.deepEqual(
    h.timers.map((t) => t.enabled),
    [false, false]
  );
});

test("changing the shared preference preserves an existing stacked delay across restart", async (t) => {
  const h = harness(t);
  await h.controller.execute("robot", "delay");
  await h.controller.execute("robot", "delay");
  const jobs = clone(h.jobs),
    saved = clone(h.saved.robots.robot.jobs),
    calls = h.calls.length;
  await h.controller.setPauseUntilTomorrow(false);
  h.controller.dispose();
  const restarted = h.newController();
  await restarted.initialize();
  await restarted.setPauseUntilTomorrow(true);
  assert.equal(restarted.status("robot").delayed, true);
  assert.deepEqual(h.jobs, jobs);
  assert.deepEqual(h.saved.robots.robot.jobs, saved);
  assert.equal(h.calls.length, calls);
  await restarted.execute("robot", "cancelDelay");
  assert.deepEqual(
    h.jobs.map((j) => j.cron),
    ["0 9 ? * 1,2,3,4,5", "30 9 ? * 1,2,3,4,5"]
  );
});

test("daily restoration covers every vacuum and releases the guard before a retry", async (t) => {
  const h = harness(t);
  const c = h.controller;
  await c.execute("a", "pause");
  c.state.robots.b = clone(c.state.robots.a);
  h.now = time("00:06", "2026-10-10");
  const snapshots = [];
  c.changed = () => snapshots.push(c.restoring);
  const read = c.api.getJobs;
  c.api.getJobs = async (id) => {
    if (id === "a") throw new Error("first robot unavailable");
    return read(id);
  };

  assert.equal(c.restoring, false);
  const reset = c.recoverDue();
  assert.equal(c.restoring, true);
  await reset;
  assert.equal(c.status("a").recovering, true);
  assert.equal(c.status("b").paused, false);
  assert.ok(snapshots.length >= 2);
  assert.ok(snapshots.every(Boolean));
  assert.equal(c.restoring, false);

  c.api.getJobs = read;
  h.now += 61000;
  await c.recoverDue();
  assert.equal(c.status("a").paused, false);
  assert.equal(c.restoring, false);
});
