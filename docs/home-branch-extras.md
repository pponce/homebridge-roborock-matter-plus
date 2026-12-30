# Choosing a schedule controls build

Both builds use the same plugin identity, saved schedule data and HomeKit
accessory identifiers. Choose one build at a time and configure the
[schedule controls](schedule-controls.md) in the plugin settings.

- **upstream_plus_SCHEDULE_PAUSE_DELAY** runs the schedule controls with
  upstream's MQTT request and session policies.
- **SCHEDULE_PAUSE_DELAY** also coordinates preventive MQTT refresh with
  schedule operations and includes the [schedule inspection tools](schedule-time-investigation.md).

## MQTT behavior

Both builds support [session recovery and preventive refresh](mqtt-session-recovery.md).
The plugin enables both by default. Turning either option off in settings
disables preventive refresh. Restart the child bridge after changing those settings.

In **SCHEDULE_PAUSE_DELAY**, preventive refresh waits for queued schedule
batches and complete pause and delay operations, including gaps between requests.
Native controls allow up to 30 seconds for the MQTT reply subscription to become
ready. The normal 10-second response timeout starts after publication. Explicit
total deadlines still apply when retrying over the cloud after a LAN failure.
An expired unsent request is never replayed.

Diagnostics include the remaining time until preventive refresh and whether
refresh is waiting for idle. Interrupted cloud writes are marked as having an
unknown outcome. Repeated initialization avoids installing duplicate listeners.
