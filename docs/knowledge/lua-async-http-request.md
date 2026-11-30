---
id: lua-async-http-request
title: Async HTTP request (non-blocking)
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `lua.http.async_http_request`

## Pattern

```lua
local http = <HTTP_CLIENT>   -- e.g. require("extensions.sn_mod_support_apis.lua.simple_http")
local json = require("json")

local function callExternal(payload)
    http.request({
        method = "POST",
        url = "<URL>",
        body = json.encode(payload or {}),
        headers = { ["Content-Type"] = "application/json" }
    }, function(err, response)
        if err ~= nil then
            AddUITriggeredEvent("<NS>", "<EVENT>.error", tostring(err))
            return
        end
        local ok, decoded = pcall(json.decode, response and response.body or "")
        AddUITriggeredEvent("<NS>", "<EVENT>.response", ok and decoded or {})
    end)
end
```

## Why it works

Call an external local process without blocking the game loop; handle the JSON response in the callback.
