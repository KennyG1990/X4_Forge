---
id: md-station-shortage-read
title: Station cargo shortage formula
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `md.economy.station_shortage`

## Pattern

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Pattern_station_shortage_read" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Station cargo shortage formula. The "Fill" engine: $station.cargo.{$ware}.count (current) vs .target (desired); shortage severity = 1 - count/target. -->
  <cues>
    <cue name="Read_Shortage" namespace="this">
      <conditions>
        <event_game_started />
      </conditions>
      <actions>
        <set_value name="$Count" exact="$Station.cargo.{$Ware}.count" />
        <set_value name="$Target" exact="$Station.cargo.{$Ware}.target" />
        <set_value name="$Shortage" exact="1.0f - ($Count / $Target)" />
      </actions>
    </cue>
  </cues>
</mdscript>
```

## Why it works

Read a station's cargo vs target and compute shortage severity — the economy-read pattern.
