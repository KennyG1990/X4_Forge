---
id: lua-guarded-update-loop
title: Guarded periodic update
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `lua.lifecycle.guarded_update_loop`

## Pattern

```lua
local accum = 0
local INTERVAL = <INTERVAL_SECONDS>

local function onUpdate()
    local now = (GetCurRealTime and GetCurRealTime()) or 0
    if now - accum < INTERVAL then return end
    accum = now
    -- ... periodic work ...
end

if SetScript then SetScript("onUpdate", onUpdate) end
```

## Why it works

Run logic on a fixed interval without leaking time or hard-erroring if the frame API is missing.
