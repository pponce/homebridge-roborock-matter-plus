# Pause and delay cloud schedules

Use **Extra Schedule controls** in the plugin settings to enable **Pause Schedules**,
**Delay Schedules**, or both. Pair the Homebridge child bridge with Apple Home.
Choose one set of controls for all vacuums, individual controls for each vacuum,
or both. Each feature is off by default and starts with the all-vacuums option selected.

## Apple Home switches

- **Pause Active** disables the selected vacuum's enabled schedules. Turn it off
  to restore them without starting a cleaning or replaying missed runs.
- **Delay X Minutes** postpones today's eligible schedules by one interval per press.
  Repeated ON writes count as one press until the button resets after 1.5 seconds.
  Press again after it resets to add another interval, even if an update is pending.
- **Delay Active** turns on during a delay. Turn it off to restore the original
  schedule times. Turning it on when inactive applies one interval.
- **Pause Until Tomorrow** is an optional shared switch that controls automatic
  resume for every vacuum. Turning it off keeps pauses active until you restore
  them or turn automatic resume back on.

With both features enabled and the default scopes, Apple Home shows three
switches. Exposing **Pause Until Tomorrow** adds a fourth.

## Choose when to send a vacuum to its dock

**Return to Dock When Pausing or Delaying Schedules** is off by default.
With it off, cleaning continues or stays paused and Delay moves only future runs.

Turn it on to send a vacuum home when you pause or delay its schedules during
a scheduled or manual clean. This includes a paused clean if the robot still
reports an unfinished whole-home, zone or room job. An idle robot or a paused
robot with no unfinished job stays where it is.

For example, if you pause a room clean in Apple Home and then turn on **All
Vacuums Pause Active**, that robot goes home and schedules pause for all
selected vacuums. Pausing a cleaning job by itself leaves schedules unchanged.

If the robot is washing its mop as part of a cleaning job, the plugin stops the
wash, waits for a pause and sends the robot to charge. It checks that the robot
is returning or docked before changing schedules. If the robot is still on its
way to wash, it goes directly to charge. A standalone wash is left alone.

If the plugin cannot confirm the wash stopped or the return began, it reports
the failure in the Homebridge log and leaves that vacuum's schedules unchanged.
Check the robot in the Roborock app before trying again. Canceling a delay,
restoring schedules or restarting Homebridge never sends a dock command.

## Choose when paused schedules resume

**Pause Until Tomorrow** is on by default in plugin settings. Scheduled cleaning
resumes at the next daily reset. Turn it off for an indefinite pause.

**Expose Pause Until Tomorrow Switch** is off by default. Turn it on to control
this preference in Apple Home or through a scene. The plugin greys out and ignores
the settings checkbox while the switch is exposed. The switch starts on if it
has no saved value. It remembers its own value across restarts. Hiding the switch
returns control to the settings checkbox.

For a trip, turn **Pause Until Tomorrow** off and **Pause Active** on. When you
return, turn **Pause Active** off to restore schedules immediately. Turn
**Pause Until Tomorrow** back on to use automatic resume for future pauses.
Turning automatic resume on while paused schedules a reset for the next daily
reset time. It does not immediately restore schedules.

An ordinary delay always resets daily, regardless of this preference. If a delay
would reach or pass the reset time, it becomes a pause and follows this preference.
The shared switch is therefore available even with only Delay enabled.

## Scope and feedback

Hiding individual controls while keeping an all-vacuums control,
or the reverse, preserves active pauses and delays. Deselecting every control
for a feature restores its saved changes on restart, just like disabling that
feature, including indefinite pauses. Existing selected controls keep their UUIDs.
An all-vacuum stateful switch is ON when at least one vacuum has the corresponding active state. Its
OFF action restores all affected vacuums. A failure for one vacuum does not stop
the operation for the others. Check the Homebridge log for the result.

Direct ON/OFF presses on stateful switches display the requested state immediately
while work completes. A failed request reverts that display. If a delay only
partially succeeds, Delay Active stays ON until saved schedules are restored.
Turning Delay Active OFF is optimistic too. A failed cancellation returns it to
ON. A momentary Delay button reset is an acknowledgement of the press, not proof
that schedules changed.

In the combined `SCHEDULE_PAUSE_DELAY` build, a native control needing MQTT can
wait up to thirty seconds for reply readiness before sending. This allows the
initial ten-second reconnect backoff plus connection and subscription time.
The robot's normal response timeout is separate, and an expired unsent request
is never replayed later. The existing total retry budget still bounds a command
that first failed over LAN. The upstream-only branch keeps upstream transport
behavior.

## Which schedules are delayed?

Each press uses the current schedule times, including any delays already applied.

- Delay moves today's future enabled schedules.
- When Delay sends a running or paused cleaning job back to the dock, it also
  considers the most recent enabled schedule due within the preceding ten
  minutes. If several schedules tie, Delay skips them and logs the ambiguity.
- If **Pause Active** is already on, Delay leaves schedule times unchanged.
  It can still send a vacuum with an unfinished cleaning job to its dock.
- Disabled schedules and schedules without an occurrence today stay unchanged.

With return to dock enabled, a 09:00 schedule can move to 10:00 after a press at 09:05 while the
robot is cleaning. Another press at 09:20 moves it to 11:00, even while docked.
A press at 11:20 while docked leaves that past occurrence alone.

The ten-minute check is a timing rule, not verified cleaning-history matching.
A manual clean shortly after a completed schedule can make that recent schedule
eligible again. When docking is enabled, a run that started more than ten minutes ago
returns to the dock without being rescheduled. A rescheduled run can start from the beginning.
Manual runs never become new scheduled jobs, and manual cleaning started after
the command is allowed to continue normally.

## Interval, reset and cancellation

The delay interval defaults to **60 minutes**. One setting applies to all delay
switches. It accepts whole minutes from 1 to 1440. Changing it affects subsequent
presses, preserving the original times already saved. An edit whose new time is
already past or less than a minute away is refused, without adding extra intervals.

The daily reset defaults to **00:05**, in the Homebridge host's timezone. Each
schedule's own timezone determines which day/time is eligible. Delayed times
always return to their originals at the daily reset. Paused schedules resume
there only when **Pause Until Tomorrow** is ON.

You can manually enable individual schedules while Pause Active is ON. The plugin
does not keep turning them back OFF. Resume preserves those enabled schedules and
restores the remaining enabled states owned by the pause. Pause Active tracks the
pause awaiting restoration. It does not promise that every schedule remains OFF.

Existing pauses and delays retain the deadline saved when they began; changing
the reset time applies to subsequent periods. Re-enabling Pause Until Tomorrow
uses the currently configured next reset.

If a selected delay would reach or pass the reset, that vacuum is paused instead.
Delay Active remains ON for this converted pause, so it can still
be canceled when only Delay Schedules is enabled. Turning it OFF restores that
delay's saved enable states. An independently requested Pause Active
continues until manually restored or ended by an enabled daily reset.

Canceling a delay restores times without starting cleaning or docking a robot.
Original times are saved separately from the accumulated delays. Originals and
pending recovery work survive restarts, and hiding a feature does not discard
restoration work. If a restore fails, the active indicator remains ON while the
plugin retries. Recovery never sends a start-cleaning or return-to-dock command.

Homebridge must be running and connected to restore exactly at the reset. If it
is stopped or the cloud is unavailable, the saved cloud schedule can retain its
temporary time until recovery succeeds. Detected external edits and deletions
are preserved. Conflicts are logged and their original snapshots retained locally.

## Supported schedule definitions

These controls target cloud schedules linked to robot timers, as verified on
`roborock.vacuum.a15` and `roborock.vacuum.a27` for time editing. Delay supports
repeated schedules with one time and a weekday list, such as `10 8 ? * 1,2,3,4,5`.
Unsupported definitions and ambiguous/nonexistent daylight-saving times are
refused. Routines and other schedule formats are not shifted by these controls.
End-to-end behavior still needs live validation on each robot model.

## Moving from an external pause controller

Install this plugin version with the new options left OFF first. Keep the old
controller's files and snapshots until the cutover has been verified.

1. Use the old controller to restore any active pauses and verify the intended
   enabled schedules in the Roborock app. Do this when no schedule is about to run.
   Already-disabled schedules do not reveal the old controller's saved originals.
2. Disable its reconciliation and daily-reset timers, allow current operations
   to finish, and disable Home automations or cron jobs that invoke the old scripts.
3. Disable the old Roborock Script2 switches. Other Script2 uses can remain.
4. Enable the native options, save and restart the plugin. Verify one vacuum
   before using the all-vacuum controls, then update Home automations to use them.

For `pponce/roborockPauseSchedules`, the timers are
`roborock-pause-reconcile.timer` and `roborock-pause-until-tomorrow.timer`.
Stopping them does not restore paused schedules or cancel an operation already
running. Complete restoration before retiring those timers.

The plugin saves its private recovery journal as
`roborock-schedule-controls-<account-hash>.json` in Homebridge's storage directory.
Do not delete this file while a pause, delay or restoration is active.
