"use strict";

const READ = {
  preferCloud: true,
  operationClass: "read",
  // Native controls acknowledge HomeKit immediately and run in the background.
  // Allow upstream's first 10 s reconnect backoff plus connect/SUBACK time.
  // Leave requestTimeoutMs unset: explicit values now bound the whole command.
  // The default robot-response timeout remains 10 s after publication.
  cloudGateTimeoutMs: 30000,
};
const WRITE = {
  ...READ,
  operationClass: "write",
  waitForResult: true,
  throwOnError: true,
};

function parseTimers(value) {
  if (!Array.isArray(value))
    throw new Error("Robot did not return a timer list");
  const ids = new Set();
  return value.map((entry) => {
    if (
      !Array.isArray(entry) ||
      !["string", "number"].includes(typeof entry[0]) ||
      !["on", "off"].includes(entry[1]) ||
      ids.has(String(entry[0]))
    ) {
      throw new Error("Robot returned an unrecognized schedule timer");
    }
    const id = String(entry[0]);
    ids.add(id);
    return { id, enabled: entry[1] === "on" };
  });
}
function parseStatus(value) {
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (!value || !Number.isInteger(value.state))
    throw new Error("Robot did not return a fresh cleaning state");
  return value;
}

function cleaningFromStatus(value) {
  const status = parseStatus(value);
  if ([5, 11, 17, 18].includes(status.state)) return true;
  // A paused robot or a mop wash may still belong to an unfinished full,
  // zone or room clean. charge_status can remain set away from the dock.
  if ([10, 23, 26].includes(status.state))
    return [1, 2, 3].includes(status.in_cleaning);
  if ([2, 3, 6, 8, 12, 14, 15, 16, 22, 28, 29, 100].includes(status.state))
    return false;
  throw new Error(
    "Robot state is not recognized for schedule delay eligibility"
  );
}

function createNativeScheduleApi(roborock, coordinator) {
  let lastWriteAt = 0;
  async function guarded(operation) {
    try {
      return await operation();
    } catch (error) {
      if (Number(error?.response?.status ?? error?.status) === 429)
        coordinator.recordThrottle(error);
      throw error;
    }
  }
  async function spaceWrite(kind = "primaryWrite") {
    const wait = Math.max(
      0,
      lastWriteAt + (coordinator.policy?.writeSpacingMs ?? 750) - Date.now()
    );
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    const throttle = coordinator.currentThrottleError();
    if (throttle) throw throttle;
    lastWriteAt = Date.now();
    coordinator.recordRequest(kind);
  }
  async function command(duid, method, params) {
    const vacuum = roborock.vacuums?.[duid];
    if (typeof vacuum?.command !== "function")
      throw new Error("Robot command connection is unavailable");
    return guarded(() => vacuum.command(duid, method, params, WRITE));
  }
  async function readStatus(duid, options = READ) {
    const throttle = coordinator.currentThrottleError();
    if (throttle) throw throttle;
    coordinator.recordRequest("read");
    return guarded(async () =>
      parseStatus(
        await roborock.messageQueueHandler.sendRequest(
          duid,
          "get_status",
          [],
          false,
          false,
          options
        )
      )
    );
  }

  // Both wash commands can be acknowledged before the state changes. Only
  // poll status, never replay either write. charge_status can stay set even
  // while the robot is washing or moving away from the dock.
  async function waitForWashTransition(duid, task, phase) {
    const deadline = Date.now() + 8000;
    for (const delay of [750, 1000, 1500, 2000]) {
      if (Date.now() + delay + 1000 > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      const requestTimeoutMs = deadline - Date.now();
      if (requestTimeoutMs < 1000) break;
      const { state, in_cleaning: active } = await readStatus(duid, {
        ...READ,
        requestTimeoutMs,
      });
      if (Date.now() > deadline) break;
      if (active !== undefined && active !== 0 && active !== task) break;
      if ([6, 8, 15, 100].includes(state) && !active) return state;
      if (phase === "pause" && state === 10) return state;
      // Only a stale report of the previous state is safe to wait through.
      if (state !== (phase === "pause" ? 23 : 10)) break;
    }
    throw new Error(
      phase === "pause"
        ? "Could not confirm mop washing stopped. No return command was sent"
        : "Could not confirm return to dock after stopping mop washing"
    );
  }

  const api = {
    enqueue: (operation) =>
      coordinator.enqueue(operation, (error) => {
        throw error;
      }),
    getJobs: async (duid) =>
      guarded(async () => {
        coordinator.recordRequest("read");
        const response = await roborock.api.get(
          `user/devices/${encodeURIComponent(duid)}/jobs`,
          { timeout: 15000 }
        );
        if (
          response.data?.success !== true ||
          !Array.isArray(response.data.result)
        )
          throw new Error("Cloud schedules could not be read");
        return response.data.result;
      }),
    getTimers: async (duid) =>
      guarded(async () => {
        coordinator.recordRequest("read");
        return parseTimers(await roborock.getServerTimers(duid, READ));
      }),
    putJob: async (duid, id, job) =>
      guarded(async () => {
        await spaceWrite();
        // Reuse the existing Hawk-signed axios connection and exact JSON body.
        const response = await roborock.api.put(
          `user/devices/${encodeURIComponent(duid)}/jobs/${encodeURIComponent(id)}`,
          JSON.stringify(job),
          { timeout: 15000, headers: { "Content-Type": "application/json" } }
        );
        if (response.data?.success !== true)
          throw new Error("Cloud rejected the schedule time update");
      }),
    putTimer: async (duid, id, enabled) => {
      await spaceWrite();
      let failure;
      try {
        await command(duid, "upd_server_timer", [[id, enabled ? "on" : "off"]]);
      } catch (error) {
        failure = error;
      }
      const actual = (await api.getTimers(duid)).find(
        (timer) => timer.id === id
      );
      if (actual?.enabled === enabled) return;
      if (!actual) throw new Error("Schedule timer disappeared during update");
      // Some V1 robots expose server timers but require the standard update.
      // Do not retry a refused/throttled/unknown write blindly. A fresh timer
      // reading above must establish that the primary did not take effect.
      if (Number(failure?.response?.status ?? failure?.status) === 429)
        throw failure;
      await spaceWrite("fallbackWrite");
      await command(duid, "upd_timer", [id, enabled ? "on" : "off"]);
    },
    dockIfCleaning: async (duid, log = () => {}) => {
      const status = await readStatus(duid);
      if (!cleaningFromStatus(status)) return false;

      // State 26 is still travelling to wash. Only state 23 needs the wash
      // stopped first. A standalone wash has no active cleaning task.
      if (status.state !== 23) {
        await spaceWrite();
        await command(duid, "app_charge", []);
        if (status.state === 10) {
          log(duid, "Robot acknowledged return to dock for a paused clean.");
        }
        return true;
      }

      const task = status.in_cleaning;
      await spaceWrite();
      await command(duid, "app_stop_wash", []);
      let state = await waitForWashTransition(duid, task, "pause");
      if (state === 10) {
        await spaceWrite();
        await command(duid, "app_charge", []);
        state = await waitForWashTransition(duid, task, "return");
      }
      log(
        duid,
        `Schedule control stopped mop washing and confirmed return to dock (state ${state}).`
      );
      return true;
    },
  };
  return api;
}
module.exports = { createNativeScheduleApi, parseTimers, cleaningFromStatus };
