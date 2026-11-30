---
id: recipe-timed-message
title: Reminder: show me a message on a timer
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
A message appears when the game starts and repeats on your chosen interval.

## What you choose

| Question | What it controls | Default |
|---|---|---|
| How many minutes between messages? | The repeat interval, in real minutes. | 10 |
| What should the message say? | Shown on screen each time. | Time for a supply check. |

## Result with the defaults

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Timed_Reminder" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Built with the "Reminder: show me a message on a timer" recipe in X4 Forge. -->
  <cues>
    <cue name="Reminder_Boot" namespace="this">
      <conditions>
        <event_game_started />
      </conditions>
      <actions>
        <show_help custom="'Time for a supply check.'" duration="6s" />
      </actions>
    </cue>
    <cue name="Reminder_Tick" instantiate="true" namespace="this" checkinterval="10min">
      <conditions>
        <check_value value="true" />
      </conditions>
      <actions>
        <show_help custom="'Time for a supply check.'" duration="6s" />
        <reset_cue cue="this" />
      </actions>
    </cue>
  </cues>
</mdscript>
```
