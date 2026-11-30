---
id: lua-lua-to-md-signal
title: Lua → MD signal
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `lua.events.lua_to_md_signal`

## Pattern

```lua
-- Lua -> MD: fire a UI event MD can react to with
--   <event_ui_triggered screen="'<NS>'" control="'<EVENT>'" />
local function notifyMD(payload)
    AddUITriggeredEvent("<NS>", "<EVENT>", payload)
end

notifyMD({ ok = true })
```

## Why it works

Send a result from Lua back to MD, where a cue listens for the UI-triggered event.
