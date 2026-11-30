---
id: lua-menu-registration
title: Register a custom menu (guarded)
category: luaui
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `lua.menu.menu_registration`

## Pattern

```lua
local menu = { name = "<MENU_NAME>" }

local function init()
    if Menus == nil then return end   -- guard: global may not be ready
    for _, m in ipairs(Menus) do
        if m.name == menu.name then return end  -- already registered
    end
    table.insert(Menus, menu)
    if Helper and Helper.registerMenu then
        Helper.registerMenu(menu)
    end
end

function menu.onShowMenu()
    -- build/refresh the menu here via Helper / widgetSystem
end

init()
```

## Why it works

Register a menu via X4's Helper, guarded so a missing global doesn't hard-error during load.
