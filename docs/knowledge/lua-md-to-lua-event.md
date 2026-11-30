---
id: lua-md-to-lua-event
title: MD → Lua event handler
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `lua.events.md_to_lua_event`

## Pattern

```lua
-- MD side:  <raise_lua_event name="'<NS>.<EVENT>'" param="..." />
-- The param is read back with the GetNPCBlackboard / event-param convention.
RegisterEvent("<NS>.<EVENT>", function(_, param)
    -- param is the value MD passed (table, string, or number).
    DebugError("[<NS>] <EVENT> received: " .. tostring(param))
    -- ... handle it ...
end)
```

## Why it works

Receive an MD `raise_lua_event` (name="<NS>.<EVENT>") and read its param table.
