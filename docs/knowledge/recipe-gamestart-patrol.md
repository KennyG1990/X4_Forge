---
id: recipe-gamestart-patrol
title: Escort: spawn ships for me at game start
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
A wing of fighters of your chosen faction appears in your sector when the game starts.

## What you choose

| Question | What it controls | Default |
|---|---|---|
| Which faction owns the ships? | Sets ship ownership (e.g. argon, teladi). | argon |
| How many fighters (1-5)? | Each is a light fighter spawned in your current sector. | 2 |

## Result with the defaults

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Escort_argon" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Built with the "Escort: spawn ships for me at game start" recipe in X4 Forge. -->
  <cues>
    <cue name="Spawn_Escort" namespace="this">
      <conditions>
        <event_game_started />
      </conditions>
      <actions>
        <create_ship name="$Escort1" macro="ship_arg_s_fighter_01_a_macro" sector="player.sector">
          <owner exact="faction.argon" />
        </create_ship>
        <create_ship name="$Escort2" macro="ship_arg_s_fighter_01_a_macro" sector="player.sector">
          <owner exact="faction.argon" />
        </create_ship>
      </actions>
    </cue>
  </cues>
</mdscript>
```
