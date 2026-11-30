---
id: guide-hud-button-in-3-steps
title: Wire a HUD Button in 3 Steps
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
The Forge wires HUD → game logic through MD signals; you never write Lua by hand.

### Step 1 — Draw the button
Open **HUD & LUA UI** (top bar) and add a `button` widget inside a `window` (or load the *HUD Button* starter template). Its `label` is what the pilot reads.

### Step 2 — Name its signal
In the button's properties set `signal` to a cue-friendly name, e.g. `My_Button_Pressed`. The compiler emits the Lua that raises this as an MD-visible signal when clicked.

### Step 3 — Catch it in MD
On the MD canvas, add a cue whose condition is `event_cue_signalled` with `cue="md.$YourScript$.My_Button_Pressed"` — or simply an event node listening for the signal name. Everything the game can do (spawn, reward, log, speak) hangs off that cue's actions.

Deploy (the rail's one-click deploy works here too), load a save, click your button, and watch the cue fire in the debug watcher.

## Example

```xml
<!-- Step 1+2 (HUD designer output): -->
<button text="DECLARE RED ALERT" signal="My_Button_Pressed" />

<!-- Step 3 (MD side — catches the click): -->
<cue name="On_My_Button" instantiate="true" namespace="this">
  <conditions>
    <event_cue_signalled cue="md.Setup.My_Button_Pressed" />
  </conditions>
  <actions>
    <write_to_logbook category="general" text="'HUD button pressed!'" />
  </actions>
</cue>
```
