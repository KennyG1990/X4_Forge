---
id: guide-order-override-suspension
title: Order Cancellation vs. Override Suspension (event_object_order_cancelled)
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
In X4 9.00, starting an override order on a ship — most commonly `<create_order ... immediate="true" override="true">` inside `aiscripts/interrupt.attacked.xml` (`'Attack'` / `'Flee'`), `aiscripts/lib.respond.inspected.xml`, `aiscripts/lib.respond.foundlockbox.xml`, `aiscripts/lib.respond.foundabandonedship.xml`, or `md/conversations.xml` — **suspends** the currently running order rather than deleting it. Once the override finishes, the suspended order automatically resumes.

### The Trap
Even though the interrupted order still exists in `$Ship.orders` and will resume on its own, X4 raises `<event_object_order_cancelled>` at the moment the override takes control. A cue that treats every `<event_object_order_cancelled>` as permanent cancellation will either:
- Re-issue a second `<create_order>` while the original order is still suspended in the queue (causing duplicate orders), or
- Prematurely tear down mission/tracking state while the ship is merely defending itself or fleeing.

### Proven Guards
1. **Permanent removal only (Egosoft vanilla idiom in `md/factionsubgoal_recon.xml`):** Check `<check_value value="not event.param.exists" />` (or `not $Ship.orders.indexof.{$Order}`).
2. **Track live override suspension explicitly:** Branch on `<do_if value="@$Order.exists and @$Ship.order.isoverride">` to pause watchers until `<event_object_order_ready>` / order resumption.
3. **Inspect all vanilla override issuers:** Browse **Override Orders** in the Object Browser or call MCP `list_override_order_issuers` (`GET /api/agent/reference/override-orders`).

## Example

```xml
<cue name="On_Tracked_Order_Removed" instantiate="true" namespace="this">
  <conditions>
    <event_object_order_cancelled object="$TrackedShip" />
    <!-- Ignore temporary suspension when an override="true" order (Attack/Flee/Police) interrupts -->
    <check_value value="not event.param.exists" />
  </conditions>
  <actions>
    <debug_text text="'Order permanently removed on ' + $TrackedShip.knownname" />
  </actions>
</cue>
```
