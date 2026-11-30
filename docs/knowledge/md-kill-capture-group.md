---
id: md-kill-capture-group
title: Kill capture on a watched group
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `md.group.kill_listener`

## Pattern

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Pattern_kill_capture_group" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Kill capture on a watched group. Group created with a BARE groupname; the listener references it BARE (child cues inherit the namespace). event_object_destroyed: object=destroyed, param=killer. -->
  <cues>
    <cue name="Watch_Setup" namespace="this">
      <conditions>
        <event_game_started />
      </conditions>
      <actions>
        <add_to_group groupname="$Watched" object="player.ship" />
      </actions>
    </cue>
    <cue name="On_Group_Kill" instantiate="true" namespace="this">
      <conditions>
        <event_object_destroyed object="player.target" />
      </conditions>
      <actions>
        <debug_text text="'A watched ship died: event.object is the victim, event.param the killer.'" />
      </actions>
    </cue>
  </cues>
</mdscript>
```

## Anti-pattern

check_all checking player.ship.exists with checkinterval polling

## Why it works

Watch a GROUP of ships and react when any of them is destroyed — the proven listener shape.
