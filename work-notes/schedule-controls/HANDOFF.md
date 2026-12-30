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

## Verification and follow-up

Both builds passed local TypeScript checks and emitted the plugin with TypeScript
5.5.3 using declarations generated from Homebridge 1.8.3 and HAP-NodeJS 0.12.2.
The upstream-based build passed 96 Node tests and the full build passed 131
Node tests and nine Python tests. The local runner lacked the live HAP dependency
for one notification test per build. Check the two verification runs on GitHub
for the installed-dependency checks, including Jest and real HAP events.

- [Upstream-based validation](https://github.com/pponce/homebridge-roborock-matter-plus/actions/runs/52829624061)
- [Full validation](https://github.com/pponce/homebridge-roborock-matter-plus/actions/runs/52829674590)

For a live check, use one vacuum and a known schedule. Verify that docking is
opt-in, that a 60-minute delay can be extended and canceled, and that turning
**Pause Until Tomorrow** off survives a child bridge restart. Restore the
schedule with **Pause Active** off. Check `/var/lib/homebridge/homebridge.log`
and confirm the original times and enabled states in the Roborock app.
