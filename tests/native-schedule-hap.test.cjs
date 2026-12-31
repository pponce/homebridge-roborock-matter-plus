"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { setImmediate: tick } = require("node:timers/promises");

function compile(source) {
  try {
    const ts = require("typescript");
    return ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2018,
      },
    }).outputText;
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    // Local dependency-free checks; CI uses the repository's TypeScript above.
    return (
      require("node:module")
        .stripTypeScriptTypes(source, { mode: "transform" })
        .replace(
          /import\s+(\{[^}]+\})\s+from\s+("[^"]+");/g,
          "const $1 = require($2);"
        )
        .replace(/export (class|function)/g, "$1") +
      "\nmodule.exports = { NativeScheduleControls, isNativeScheduleControl };"
    );
  }
}
class Characteristic {
  constructor() {
    this.notifications = [];
  }
  removeAllListeners() {
    return this;
  }
  onGet(fn) {
    this.get = fn;
    return this;
  }
  onSet(fn) {
    this.set = fn;
    return this;
  }
  sendEventNotification(value) {
    this.notifications.push(value);
    return this;
  }
}
class Service {
  constructor() {
    this.on = new Characteristic();
    this.history = [];
  }
  setCharacteristic() {
    return this;
  }
  getCharacteristic() {
    return this.on;
  }
  updateCharacteristic(_key, value) {
    this.value = value;
    this.history.push(value);
    return this;
  }
}
class Accessory {
  constructor(name, uuid) {
    this.displayName = name;
    this.UUID = uuid;
    this.context = {};
    this.services = new Map();
  }
  getService(key) {
    return this.services.get(key);
  }
  addService(key) {
    const s = new Service();
    this.services.set(key, s);
    return s;
  }
}
function harness(t, config = {}, hap) {
  const h = {
    calls: [],
    registered: [],
    removed: [],
    engines: [],
    errors: [],
    preferences: [],
  };
  class Controller {
    constructor(options) {
      this.options = options;
      this.state = { robots: {} };
      h.engines.push(this);
    }
    async initialize() {
      if (h.initializing) await h.initializing;
    }
    get pauseUntilTomorrow() {
      return this.state.pauseUntilTomorrow !== false;
    }
    async setPauseUntilTomorrow(value) {
      h.preferences.push(value);
      if (h.preferenceFail) throw new Error("preference save failed");
      this.state.pauseUntilTomorrow = value;
      this.options.changed();
    }
    status(id) {
      return this.state.robots[id] || { paused: false, delayed: false };
    }
    async execute(id, action) {
      h.calls.push([id, action]);
      if (h.execute) return h.execute(id, action, this);
      if (h.fail === id) throw new Error("simulated robot failure");
      this.state.robots[id] ||= { paused: false, delayed: false };
      const s = this.state.robots[id];
      if (action === "pause") s.paused = true;
      if (action === "resume") s.paused = false;
      if (action === "startDelay" || action === "delay") s.delayed = true;
      if (action === "cancelDelay") s.delayed = false;
      this.options.changed();
    }
    dispose() {
      this.disposed = true;
    }
  }
  const module = { exports: {} };
  const source = fs.readFileSync(
    path.join(__dirname, "../src/native_schedule_controls.ts"),
    "utf8"
  );
  vm.runInNewContext(compile(source), {
    module,
    exports: module.exports,
    setTimeout,
    clearTimeout,
    require: (id) => {
      if (id.endsWith("nativeScheduleController"))
        return { NativeScheduleController: Controller };
      if (id.endsWith("scheduleControlStore"))
        return { ScheduleControlStore: class {} };
      if (id.endsWith("nativeScheduleApi"))
        return { createNativeScheduleApi: () => ({}) };
      if (id.endsWith("redactSecrets")) return { redactSecrets: String };
      if (id === "node:fs") return { existsSync: () => false };
      if (id === "./settings")
        return { HAP_PLUGIN_IDENTIFIER: "plugin", PLATFORM_NAME: "platform" };
      return require(id);
    },
  });
  h.accessories = [];
  h.platform = {
    platformConfig: { email: "test@example.invalid", ...config },
    roborockAPI: {},
    Service: hap?.Service || { AccessoryInformation: "info", Switch: "switch" },
    Characteristic: hap?.Characteristic || {
      Manufacturer: "manufacturer",
      Model: "model",
      SerialNumber: "serial",
      Name: "name",
      On: "on",
    },
    api: {
      hap: hap || { uuid: { generate: (s) => s } },
      platformAccessory: hap?.Accessory || Accessory,
      registerPlatformAccessories: (_p, _n, values) =>
        h.registered.push(...values),
      unregisterPlatformAccessories: (_p, _n, values) =>
        h.removed.push(...values),
    },
    log: { info() {}, error: (s) => h.errors.push(s) },
  };
  h.manager = new module.exports.NativeScheduleControls(
    h.platform,
    h.accessories,
    {},
    "/unused"
  );
  h.sync = () =>
    h.manager.sync([
      { duid: "a", name: "Uptown" },
      { duid: "b", name: "Downtown" },
    ]);
  h.service = (duid, control) =>
    h.accessories
      .find((a) => a.context.duid === duid && a.context.control === control)
      .getService(h.platform.Service.Switch);
  h.characteristic = (duid, control) =>
    h.service(duid, control).getCharacteristic(h.platform.Characteristic.On);
  t.after(() => h.manager.dispose());
  return h;
}

test("new controls are opt-in and independent of the legacy action-switch master", (t) => {
  const off = harness(t);
  off.sync();
  assert.equal(off.registered.length, 0);
  const on = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
    enableHomeKitActionSwitches: false,
  });
  on.sync();
  on.sync();
  assert.equal(on.registered.length, 9);
  assert.equal(new Set(on.registered.map((a) => a.UUID)).size, 9);
});

test("missing scope settings default to all-vacuum controls and still operate every vacuum", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    enableScheduleDelay: true,
  });
  h.sync();
  assert.equal(h.registered.length, 3);
  assert.ok(h.accessories.every((a) => a.context.duid === null));
  assert.deepEqual(h.accessories.map((a) => a.context.control).sort(), [
    "delay",
    "delayActive",
    "pause",
  ]);
  h.characteristic(null, "pause").set(true);
  await h.manager.commandTail;
  assert.deepEqual(h.calls, [
    ["a", "pause"],
    ["b", "pause"],
  ]);
  h.characteristic(null, "pause").set(false);
  await h.manager.commandTail;
  h.characteristic(null, "delay").set(true);
  await h.manager.commandTail;
  assert.deepEqual(h.calls.slice(-2), [
    ["a", "delay"],
    ["b", "delay"],
  ]);
  assert.equal(h.characteristic(null, "delayActive").get(), true);
  h.characteristic(null, "delayActive").set(false);
  await h.manager.commandTail;
  assert.deepEqual(h.calls.slice(-2), [
    ["a", "cancelDelay"],
    ["b", "cancelDelay"],
  ]);
});

for (const [name, options, expected] of [
  [
    "individual pause only",
    {
      schedulePauseAll: false,
      schedulePausePerVacuum: true,
      enableScheduleDelay: false,
    },
    ["a:pause", "b:pause", "all:pauseUntilTomorrow"],
  ],
  [
    "individual delay only",
    {
      enableSchedulePauseUntilTomorrow: false,
      scheduleDelayAll: false,
      scheduleDelayPerVacuum: true,
    },
    [
      "a:delay",
      "a:delayActive",
      "b:delay",
      "b:delayActive",
      "all:pauseUntilTomorrow",
    ],
  ],
  [
    "all pause and individual delay",
    { scheduleDelayAll: false, scheduleDelayPerVacuum: true },
    [
      "all:pause",
      "a:delay",
      "a:delayActive",
      "b:delay",
      "b:delayActive",
      "all:pauseUntilTomorrow",
    ],
  ],
  [
    "individual pause and all delay",
    { schedulePauseAll: false, schedulePausePerVacuum: true },
    [
      "a:pause",
      "b:pause",
      "all:delay",
      "all:delayActive",
      "all:pauseUntilTomorrow",
    ],
  ],
  [
    "all pause hidden but delay remains",
    { schedulePauseAll: false },
    ["all:delay", "all:delayActive", "all:pauseUntilTomorrow"],
  ],
  [
    "no scope selected",
    { schedulePauseAll: false, scheduleDelayAll: false },
    [],
  ],
  [
    "masters off override selected scopes",
    {
      enableSchedulePauseUntilTomorrow: false,
      enableScheduleDelay: false,
      schedulePausePerVacuum: true,
      scheduleDelayPerVacuum: true,
    },
    [],
  ],
]) {
  test(`control exposure supports ${name}`, (t) => {
    const h = harness(t, {
      exposeSchedulePauseUntilTomorrowSwitch: true,
      enableSchedulePauseUntilTomorrow: true,
      enableScheduleDelay: true,
      ...options,
    });
    h.sync();
    const actual = h.accessories
      .map((a) => `${a.context.duid ?? "all"}:${a.context.control}`)
      .sort();
    assert.deepEqual(actual, [...expected].sort());
  });
}

test("the settings page controls auto-resume without an extra Home switch by default", (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePauseUntilTomorrow: false,
    scheduleReturnToDock: true,
  });
  const cached = new Accessory(
    "Pause Until Tomorrow",
    "hap:roborock:native-schedule:all:pauseUntilTomorrow"
  );
  cached.context = {
    kind: "nativeScheduleControl",
    duid: null,
    control: "pauseUntilTomorrow",
  };
  h.accessories.push(cached);
  h.sync();
  assert.deepEqual(h.removed, [cached]);
  assert.deepEqual(
    h.accessories.map((a) => a.context.control),
    ["pause"]
  );
  assert.equal(h.engines[0].options.config.schedulePauseUntilTomorrow, false);
  assert.equal(h.engines[0].options.config.scheduleReturnToDock, true);
});

test("hiding the shared switch during empty discovery keeps delay controls and ignores stale writes", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    exposeSchedulePauseUntilTomorrowSwitch: true,
  });
  h.sync();
  const preference = h.accessories.find(
    (a) => a.context.control === "pauseUntilTomorrow"
  );
  const button = h.characteristic(null, "pauseUntilTomorrow");
  button.set(false);
  await h.manager.commandTail;
  assert.deepEqual(h.preferences, [false]);
  h.platform.platformConfig.exposeSchedulePauseUntilTomorrowSwitch = false;
  h.manager.sync([]);
  assert.deepEqual(h.removed, [preference]);
  assert.equal(h.manager.size, 2);
  assert.deepEqual(h.accessories.map((a) => a.context.control).sort(), [
    "delay",
    "delayActive",
  ]);
  button.set(true);
  await h.manager.commandTail;
  assert.deepEqual(h.preferences, [false]);
  assert.deepEqual(h.calls, []);
});

test("deselecting per-vacuum controls removes cached copies even during empty discovery and preserves all controls", (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    enableScheduleDelay: true,
    schedulePausePerVacuum: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  const all = h.accessories.filter((a) => a.context.duid === null);
  h.engines[0].state.robots.a = { paused: true, delayed: false };
  h.engines[0].state.robots.b = { paused: false, delayed: true };
  h.platform.platformConfig.schedulePausePerVacuum = false;
  h.platform.platformConfig.scheduleDelayPerVacuum = false;
  h.manager.sync([]);
  assert.deepEqual(h.accessories, all);
  assert.equal(h.removed.length, 6);
  assert.equal(h.characteristic(null, "pause").get(), true);
  assert.equal(h.characteristic(null, "delayActive").get(), true);
  assert.deepEqual(h.calls, []);
});

test("deselecting all-vacuum controls preserves selected individual controls and the shared preference", (t) => {
  const h = harness(t, {
    exposeSchedulePauseUntilTomorrowSwitch: true,
    enableSchedulePauseUntilTomorrow: true,
    enableScheduleDelay: true,
    schedulePausePerVacuum: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  const individual = h.accessories.filter((a) => a.context.duid !== null);
  const preference = h.accessories.find(
    (a) => a.context.control === "pauseUntilTomorrow"
  );
  h.platform.platformConfig.schedulePauseAll = false;
  h.platform.platformConfig.scheduleDelayAll = false;
  h.sync();
  assert.equal(h.accessories.length, 7);
  assert.ok(individual.every((a) => h.accessories.includes(a)));
  assert.ok(h.accessories.includes(preference));
  assert.equal(h.removed.length, 3);
  assert.deepEqual(h.calls, []);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("Pause All and Resume All protect the entire batch and release while paused", async (t) => {
  const h = harness(t, { enableSchedulePauseUntilTomorrow: true });
  h.sync();
  const pause = h.characteristic(null, "pause");
  for (const value of [true, false]) {
    const last = deferred();
    const action = value ? "pause" : "resume";
    h.execute = async (id, _action, engine) => {
      if (id === "b") await last.promise;
      engine.state.robots[id] = { paused: value, delayed: false };
      engine.options.changed();
    };
    assert.equal(h.manager.busy, false);
    pause.set(value);
    // The press is queued but no robot request has been sent yet.
    assert.equal(h.manager.busy, true);
    await tick();
    assert.deepEqual(h.calls.slice(-2), [
      ["a", action],
      ["b", action],
    ]);
    assert.equal(h.engines[0].status("a").paused, value);
    assert.equal(h.engines[0].status("b").paused, !value);
    assert.equal(h.manager.busy, true);
    last.resolve();
    await h.manager.commandTail;
    assert.equal(pause.get(), value);
    assert.equal(h.manager.busy, false);
  }
});

test("automatic restoration holds the refresh guard without a HomeKit press", (t) => {
  const h = harness(t, { enableSchedulePauseUntilTomorrow: true });
  h.sync();
  const engine = h.engines[0];
  engine.restoring = true;
  assert.equal(h.manager.busy, true);
  engine.restoring = false;
  assert.equal(h.manager.busy, false);
  assert.deepEqual(h.calls, []);
});

test("a failed pause keeps the refresh guard until the queued delay finishes", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
    enableScheduleDelay: true,
  });
  h.sync();
  h.fail = "a";
  h.characteristic("a", "pause").set(true);
  const first = h.manager.commandTail;
  h.characteristic(null, "delay").set(true);
  await first;
  assert.equal(h.manager.busy, true);
  await h.manager.commandTail;
  assert.deepEqual(h.calls, [
    ["a", "pause"],
    ["a", "delay"],
    ["b", "delay"],
  ]);
  assert.equal(h.errors.length, 2);
  assert.equal(h.characteristic(null, "delayActive").get(), true);
  assert.equal(h.manager.busy, false);
});

test("pause stays optimistic through initialization, GETs and refreshes; aggregate follows any robot", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  const startup = deferred(),
    write = deferred();
  h.initializing = startup.promise;
  h.sync();
  h.execute = async (id, action, engine) => {
    await write.promise;
    engine.state.robots[id] = { paused: true, delayed: false };
    engine.options.changed();
  };
  h.characteristic("b", "pause").set(true);
  assert.equal(h.characteristic("b", "pause").get(), true);
  assert.equal(h.characteristic(null, "pause").get(), true);
  h.engines[0].options.changed();
  assert.equal(h.service("b", "pause").value, true);
  startup.resolve();
  await tick();
  const mark = h.service("b", "pause").history.length;
  h.sync();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.characteristic("b", "pause").get(), true);
  write.resolve();
  await h.manager.commandTail;
  assert.equal(h.characteristic("b", "pause").get(), true);
  assert.ok(h.service("b", "pause").history.slice(mark).every(Boolean));
  assert.equal(h.characteristic("a", "pause").get(), false);
});

test("resume stays OFF while restoring; failure reverts ON and logs an error", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  h.engines[0].state.robots.a = { paused: true, delayed: false };
  const write = deferred();
  h.execute = async () => {
    await write.promise;
    throw new Error("restore refused");
  };
  h.characteristic("a", "pause").set(false);
  assert.equal(h.characteristic("a", "pause").get(), false);
  h.engines[0].options.changed();
  assert.equal(h.service("a", "pause").value, false);
  assert.equal(h.characteristic(null, "pause").get(), false);
  write.resolve();
  await h.manager.commandTail;
  assert.equal(h.characteristic("a", "pause").get(), true);
  assert.match(
    h.errors[0],
    /\[SCHEDULE CONTROL FAILED\].*Uptown.*resume.*restore refused.*reverted to ON/
  );
});

test("failed partial pause reverts OFF despite tentative journal flags until recovery completes", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  h.execute = async (id, action, engine) => {
    engine.state.robots[id] = {
      paused: true,
      delayed: false,
      recovering: true,
    };
    engine.options.changed();
    throw new Error("timer confirmation failed");
  };
  h.characteristic("b", "pause").set(true);
  await h.manager.commandTail;
  assert.equal(h.characteristic("b", "pause").get(), false);
  h.engines[0].options.changed();
  h.sync();
  assert.equal(h.service("b", "pause").value, false);
  assert.equal(h.characteristic(null, "pause").get(), false);
  assert.match(
    h.errors[0],
    /SCHEDULE CONTROL FAILED.*Downtown.*reverted to OFF.*restoration is still pending/
  );
  delete h.engines[0].state.robots.b;
  h.engines[0].options.changed();
  assert.equal(h.characteristic("b", "pause").get(), false);
  assert.equal(h.manager.failedValues.size, 0);
});

test("newer individual OFF survives an older all-vacuum ON and executes after the whole batch", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  const write = deferred();
  h.execute = async (id, action, engine) => {
    if (id === "a" && action === "pause") await write.promise;
    engine.state.robots[id] = { paused: action === "pause", delayed: false };
    engine.options.changed();
  };
  h.characteristic(null, "pause").set(true);
  await tick();
  h.characteristic("b", "pause").set(false);
  assert.equal(h.characteristic("b", "pause").get(), false);
  assert.equal(h.characteristic("a", "pause").get(), true);
  const mark = h.service("b", "pause").history.length;
  write.resolve();
  await h.manager.commandTail;
  assert.deepEqual(h.calls, [
    ["a", "pause"],
    ["b", "pause"],
    ["b", "resume"],
  ]);
  assert.equal(h.characteristic("b", "pause").get(), false);
  assert.ok(
    h
      .service("b", "pause")
      .history.slice(mark)
      .every((v) => !v)
  );
  assert.equal(h.characteristic(null, "pause").get(), true);
});

test("all-vacuum partial failure rolls back only the failed robot and keeps aggregate any-paused semantics", async (t) => {
  const h = harness(t, {
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  h.fail = "a";
  h.characteristic(null, "pause").set(true);
  assert.equal(h.characteristic("a", "pause").get(), true);
  assert.equal(h.characteristic("b", "pause").get(), true);
  await h.manager.commandTail;
  assert.equal(h.characteristic("a", "pause").get(), false);
  assert.equal(h.characteristic("b", "pause").get(), true);
  assert.equal(h.characteristic(null, "pause").get(), true);
  assert.equal(h.errors.length, 1);
});

test("Delay Active is optimistic but the Delay button remains momentary", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  const write = deferred();
  h.execute = async (id, action, engine) => {
    await write.promise;
    engine.state.robots[id] = { delayed: true, paused: false };
  };
  h.characteristic("a", "delayActive").set(true);
  assert.equal(h.characteristic("a", "delayActive").get(), true);
  assert.equal(h.characteristic(null, "delayActive").get(), true);
  assert.equal(h.characteristic("a", "delay").get(), false);
  write.resolve();
  await h.manager.commandTail;
  assert.equal(h.characteristic("a", "delayActive").get(), true);
});

test("Delay Active reflects any delayed robot and OFF cancels both without resuming ordinary pauses", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  h.engines[0].state.robots.a = { delayed: true, paused: true };
  assert.equal(h.characteristic(null, "delayActive").get(), true);
  h.characteristic(null, "delayActive").set(false);
  await tick();
  await tick();
  assert.deepEqual(h.calls, [
    ["a", "cancelDelay"],
    ["b", "cancelDelay"],
  ]);
  assert.equal(h.engines[0].status("a").paused, true);
  assert.equal(h.characteristic(null, "delayActive").get(), false);
});

test("momentary OFF sends no command; all-vacuum actions continue after one failure", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  h.fail = "a";
  h.characteristic(null, "delay").set(false);
  assert.equal(h.calls.length, 0);
  h.characteristic(null, "delay").set(true);
  await tick();
  await tick();
  assert.deepEqual(h.calls, [
    ["a", "delay"],
    ["b", "delay"],
  ]);
  assert.equal(h.errors.length, 1);
  assert.equal(h.engines[0].status("b").delayed, true);
});

test("stateful ON requests one delay and disabling exposure removes only these controls", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  h.characteristic("a", "delayActive").set(true);
  await tick();
  await tick();
  assert.deepEqual(h.calls, [["a", "startDelay"]]);
  const unrelated = new Accessory("Existing schedule", "existing");
  h.accessories.push(unrelated);
  h.platform.platformConfig.enableScheduleDelay = false;
  h.sync();
  assert.equal(h.removed.length, 6);
  assert.deepEqual(h.accessories, [unrelated]);
});

test("each Delay button accepts one ON burst and rearms after its own reset", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  const all = h.characteristic(null, "delay");
  const first = h.characteristic("a", "delay");
  const second = h.characteristic("b", "delay");
  for (let i = 0; i < 18; i++) {
    all.set(true);
    first.set(true);
    first.set(false);
  }
  second.set(true);
  await h.manager.commandTail;
  const batch = [
    ["a", "delay"],
    ["b", "delay"],
    ["a", "delay"],
    ["b", "delay"],
  ];
  assert.deepEqual(h.calls, batch);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  for (const button of [all, first, second]) {
    assert.deepEqual(button.notifications, [false]);
    button.set(true);
  }
  await h.manager.commandTail;
  assert.deepEqual(h.calls, [...batch, ...batch]);
});

for (const result of ["pending", "success", "failure"]) {
  test(`delay pulse ends after 1.5 seconds with a ${result} cloud request`, async (t) => {
    const h = harness(t, {
      enableScheduleDelay: true,
      scheduleDelayPerVacuum: true,
    });
    h.sync();
    const write = deferred();
    h.execute = async () => {
      if (result === "pending") await write.promise;
      if (result === "failure") throw new Error("cloud refused delay");
    };
    const button = h.characteristic("b", "delay");
    assert.equal(button.set(true), undefined);
    assert.equal(button.get(), true);
    h.sync();
    h.engines[0].options.changed();
    assert.equal(button.get(), true);
    assert.equal(h.characteristic(null, "delay").get(), false);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.equal(button.get(), false);
    assert.deepEqual(button.notifications, [false]);
    write.resolve();
    await h.manager.commandTail;
    if (result === "failure")
      assert.match(h.errors[0], /SCHEDULE CONTROL FAILED.*cloud refused delay/);
  });
}

// Exercise HAP's real cache and notification behavior in the installed toolchain.
// The dependency-free diagnostic runner can still run the other tests locally.
let realHap;
try {
  realHap = require("node:module").createRequire(require.resolve("homebridge"))(
    "hap-nodejs"
  );
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}
if (process.env.CI && !realHap)
  throw new Error(
    "CI must install hap-nodejs to validate real HomeKit notifications"
  );
test(
  "real HAP emits OFF after intervening reads and an already-OFF cached value",
  { skip: !realHap },
  async (t) => {
    const h = harness(
      t,
      { enableScheduleDelay: true, scheduleDelayPerVacuum: true },
      realHap
    );
    h.sync();
    const write = deferred();
    h.execute = async () => write.promise;
    const accessory = h.accessories.find(
      (a) => a.context.duid === "b" && a.context.control === "delay"
    );
    const button = accessory
      .getService(realHap.Service.Switch)
      .getCharacteristic(realHap.Characteristic.On);
    const changes = [];
    button.on("change", (event) => changes.push(event));
    await button.handleSetRequest(true);
    assert.equal(await button.handleGetRequest(), true);
    h.sync();
    h.engines[0].options.changed();
    assert.equal(await button.handleGetRequest(), true);
    // Reproduce a cache that has already been read/refreshed OFF; normal updates
    // alone must not decide whether the client receives the reset event.
    button.updateValue(false);
    const mark = changes.length;
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.ok(
      changes
        .slice(mark)
        .some((event) => event.newValue === false && event.reason === "event")
    );
    assert.equal(await button.handleGetRequest(), false);
    write.resolve();
    await h.manager.commandTail;
  }
);

test("Pause Active keeps its accessory identity and one shared preference defaults ON", async (t) => {
  const h = harness(t, {
    exposeSchedulePauseUntilTomorrowSwitch: true,
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  const pauses = h.accessories.filter((a) => a.context.control === "pause");
  assert.equal(pauses.length, 3);
  const downtown = pauses.find((a) => a.context.duid === "b");
  assert.equal(downtown.UUID, "hap:roborock:native-schedule:robot:b:pause");
  downtown.displayName = "Downtown Pause Until Tomorrow";
  h.sync();
  assert.equal(downtown.displayName, "Downtown Pause Active");
  const preference = h.accessories.filter(
    (a) => a.context.control === "pauseUntilTomorrow"
  );
  assert.equal(preference.length, 1);
  assert.equal(preference[0].context.duid, null);
  assert.equal(preference[0].displayName, "Pause Until Tomorrow");
  assert.equal(h.characteristic(null, "pauseUntilTomorrow").get(), true);
  assert.equal(h.characteristic(null, "pause").get(), false);
  assert.equal(h.removed.length, 0);
  h.characteristic(null, "pauseUntilTomorrow").set(false);
  assert.equal(h.characteristic(null, "pauseUntilTomorrow").get(), false);
  await h.manager.commandTail;
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.preferences, [false]);
  h.sync();
  assert.equal(h.characteristic(null, "pauseUntilTomorrow").get(), false);
});

test("preference requests retain press order with pauses and revert on persistence failure", async (t) => {
  const h = harness(t, {
    exposeSchedulePauseUntilTomorrowSwitch: true,
    enableSchedulePauseUntilTomorrow: true,
    schedulePausePerVacuum: true,
  });
  h.sync();
  const seen = [];
  h.execute = async (_id, _action, engine) => {
    seen.push(engine.pauseUntilTomorrow);
  };
  h.characteristic(null, "pauseUntilTomorrow").set(false);
  h.characteristic("b", "pause").set(true);
  h.characteristic(null, "pauseUntilTomorrow").set(true);
  await h.manager.commandTail;
  assert.deepEqual(seen, [false]);
  assert.equal(h.characteristic(null, "pauseUntilTomorrow").get(), true);
  h.preferenceFail = true;
  h.characteristic(null, "pauseUntilTomorrow").set(false);
  await h.manager.commandTail;
  assert.equal(h.characteristic(null, "pauseUntilTomorrow").get(), true);
  assert.match(
    h.errors[0],
    /SCHEDULE CONTROL FAILED.*Pause Until Tomorrow.*preference save failed.*reverted to ON/
  );
});

test("failed Delay Active ON reverts OFF when no schedule changes remain", async (t) => {
  const h = harness(t, {
    enableScheduleDelay: true,
    scheduleDelayPerVacuum: true,
  });
  h.sync();
  h.fail = "b";
  h.characteristic("b", "delayActive").set(true);
  assert.equal(h.characteristic("b", "delayActive").get(), true);
  await h.manager.commandTail;
  assert.equal(h.characteristic("b", "delayActive").get(), false);
  assert.match(
    h.errors[0],
    /SCHEDULE CONTROL FAILED.*startDelay.*reverted to OFF/
  );
});

for (const action of ["start", "cancel"]) {
  test(`failed delay ${action} keeps Delay Active ON while schedule recovery remains`, async (t) => {
    const h = harness(t, {
      enableScheduleDelay: true,
      scheduleDelayPerVacuum: true,
    });
    h.sync();
    if (action === "cancel")
      h.engines[0].state.robots.b = { paused: false, delayed: true };
    h.execute = async (id, _action, engine) => {
      engine.state.robots[id] = {
        paused: false,
        delayed: true,
        recovering: true,
      };
      engine.options.changed();
      throw new Error("schedule update refused after partial changes");
    };
    const requested = action === "start";
    h.characteristic("b", "delayActive").set(requested);
    assert.equal(h.characteristic("b", "delayActive").get(), requested);
    await h.manager.commandTail;
    assert.equal(h.characteristic("b", "delayActive").get(), true);
    assert.equal(h.characteristic(null, "delayActive").get(), true);
    h.sync();
    h.engines[0].options.changed();
    assert.equal(h.characteristic("b", "delayActive").get(), true);
    assert.match(
      h.errors[0],
      /Delay Active remains ON until schedule restoration finishes/
    );
    delete h.engines[0].state.robots.b;
    h.engines[0].options.changed();
    assert.equal(h.characteristic("b", "delayActive").get(), false);
    assert.equal(h.characteristic(null, "delayActive").get(), false);
  });
}
