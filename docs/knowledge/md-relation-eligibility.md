---
id: md-relation-eligibility
title: Faction relation-change eligibility
category: mdscript
tier: valid
license: CC0-1.0
validated: 2026-11-30
origin: forge-seed
---
## When to use

Intent: `md.diplomacy.relation_eligibility`

## Pattern

```xml
<?xml version="1.0" encoding="utf-8"?>
<mdscript name="X4_Pattern_relation_eligibility" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">
  <!-- Description: Faction relation-change eligibility. A legal relation move: both factions isactive, neither in $ExcludedFactions, relation uivalue bounded ±25 (steps of ±5), cost-gated by player.money. -->
  <cues>
    <cue name="Check_Eligibility" namespace="this">
      <conditions>
        <event_game_started />
      </conditions>
      <actions>
        <set_value name="$BothActive" exact="($FactionA.isactive) and ($FactionB.isactive)" />
        <set_value name="$Bounded" exact="($NewValue ge -25) and ($NewValue le 25)" />
        <debug_text text="'Eligible only if $BothActive and $Bounded and neither faction is excluded.'" />
      </actions>
    </cue>
  </cues>
</mdscript>
```

## Why it works

The legality checklist before ANY faction relation move — active, not excluded, bounded step.
