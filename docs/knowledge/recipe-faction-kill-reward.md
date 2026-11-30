---
id: recipe-faction-kill-reward
title: Bounty: pay me for killing a faction's ships
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
Every time you destroy a ship of the chosen faction, you get paid and see a notice.

## What you choose

| Question | What it controls | Default |
|---|---|---|
| Which faction's ships count? | The owner of the destroyed ship (e.g. xenon, khaak, argon). | xenon |
| How many credits per kill? | Paid instantly on each qualifying kill. | 25000 |
| What should the notice say? | Shown on screen with each payment. | Bounty collected! |

## Result with the defaults

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Bounty_xenon" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Built with the "Bounty: pay me for killing a faction's ships" recipe in X4 Forge. -->
  <cues>
    <cue name="Bounty_Kill" instantiate="true" namespace="this">
      <conditions>
        <event_object_destroyed object="player.target" />
      </conditions>
      <actions>
        <do_if value="event.object.owner == faction.xenon">
          <reward_player money="25000" />
          <show_help custom="'Bounty collected!'" duration="5s" />
        </do_if>
      </actions>
    </cue>
  </cues>
</mdscript>
```
