---
id: md-order-dispatch
title: Dispatch an order to a ship
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `md.ship.create_order`

## Pattern

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Pattern_order_dispatch" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Dispatch an order to a ship. create_order on an EXISTING ship; the order id must match an aiscript order. Fleets come from the JOB system, never from spawning. -->
  <cues>
    <cue name="Dispatch_Order" namespace="this">
      <conditions>
        <event_cue_signalled cue="md.$$SCRIPTNAME$$.Watch_Setup" />
      </conditions>
      <actions>
        <create_order object="$Ship" id="'MoveWait'" />
      </actions>
    </cue>
  </cues>
</mdscript>
```

Replace `$$SCRIPTNAME$$` with the name of your own script.

## Why it works

Give an existing ship a real order (no spawning, no cheating) — the fleet-actuation primitive.
