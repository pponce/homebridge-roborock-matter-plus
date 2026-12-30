# Schedule controls on v3.43.2

## Objective and branches

Keep native pause and repeatable delay on both builds of
`pponce/homebridge-roborock-matter-plus` based on
`mathiashornbek/homebridge-roborock-matter` v3.43.2 (d1ebf8d).

- `upstream_plus_SCHEDULE_PAUSE_DELAY` follows upstream transport policies.
- `SCHEDULE_PAUSE_DELAY` adds schedule-aware preventive refresh, 30-second MQTT
  readiness for native controls, request diagnostics and schedule inspection tools.

## Operation

Under **Extra Schedule controls**, enable Pause Schedules and Delay Schedules.
Enable **Return to Dock When Pausing or Delaying Schedules** to dock an active
vacuum on an explicit request. With it off, Delay includes only upcoming runs.
**Expose Pause Until Tomorrow Switch** gives Apple Home exclusive control of
automatic resume. Both options default off. Automatic resume defaults on.

The saved Home setting and the settings page value are independent. An
indefinite pause becomes timed at the next reset if automatic resume is enabled.
When upgrading with an indefinite pause, keep the switch exposed or set
**Pause Until Tomorrow** off before the next reset.

## Switch and docking behavior

The HomeKit action switches in upstream v3.43.2 and both branches accepted
every ON write. Each switch now accepts one command during its 1.5-second
pulse. The per-vacuum and all-vacuum Delay buttons follow the same rule.
A new press after reset adds an interval. Stateful switches still process
changes in order.

With schedule docking enabled, Pause Active, Delay and Delay Active use fresh
robot status. While travelling to wash (26) during a cleaning task, send
`app_charge` once. While washing (23) with `in_cleaning` of 1, 2 or 3, send
`app_stop_wash` once and wait for paused (10). Send `app_charge` only if
paused. Confirm returning, docking, charging or fully charged before editing
schedules. Skip the second command if the robot already started returning.
The cleaning mode observed before docking determines recent-run eligibility.
A standalone wash does not qualify. Recovery sends neither command.

Each wash transition allows up to four status checks within an eight-second
budget. An unconfirmed transition fails the request before new schedule
edits for that vacuum. Review the robot and schedules before trying again.
The switch changes and the schedule changes are in separate commits so the
action switch fix can be reviewed independently.

## Verification and next steps

TypeScript 5.5.3 type checks and builds passed for both branches with local
Homebridge and HAP declarations. The output matches the committed `dist/`.
The full build passed 149 Node tests and nine Python tests. The upstream-based
build passed 118 Node tests. Each Node run skipped one HAP notification test.
That test and a repeated-write test passed separately on both builds using
HAP-NodeJS 0.12.2 accessory classes with network and storage dependencies
isolated. Eighteen ON writes produced one command, and a new press after reset
produced a second. Full Jest, formatting checks and a live test remain to be
verified in the installed environment or CI.

1. Install the desired branch with Homebridge stopped, then start Homebridge.
2. Enable **Return to Dock When Pausing or Delaying Schedules**. For a timed
   pause, turn **Pause Until Tomorrow** on in the controlling interface.
3. On one robot during an active pre-clean mop wash, turn on **Pause Active**.
   Confirm the return and disabled schedules in the Roborock app. Check
   `/var/lib/homebridge/homebridge.log` for `Schedule control stopped mop washing`.
   Turn **Pause Active** off to restore the original enabled schedules.
4. During a separate clean, use the **Return to Dock** switch once. Check for
   one initial send and acknowledgement. A Delay press should add one interval
   per affected schedule. Cancel it with **Delay Active** off and verify the
   original times.
