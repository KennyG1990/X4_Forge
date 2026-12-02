/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves read-only savegame witness queries (`#164`):
 *   1. Exact Egosoft UI relation curve & bands (`libraries/factions.xml`).
 *   2. Gzipped `.xml.gz` save streaming extracts player ships (including docked
 *      subordinate ships inside a carrier!), sector ancestry, pilot NPC, crew counts,
 *      active vs default order, commander connection resolution, and macro purpose.
 *   3. Known stations (`knownto="player"`, `known="1"`, `owner="player"`) extract buy
 *      offers only (excluding `seller`-only offers) and exclude unknown stations.
 *   4. Canonical `#164` witness queries (`--query stations --owner-band ally --buys-ware`
 *      and `--query ships --has-pilot false --min-crew 1`) return exact matches.
 *   5. Missing fields report `'unavailable'` and `null` (never guessed).
 *   6. Save files stay 100% unmodified (`sha256` & `mtimeMs`), and missing/corrupt files exit `2`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeX4UiRelation } from '../src/lib/savegameWitness';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function runWitnessCli(args: string[]) {
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const script = path.resolve(process.cwd(), 'scripts', 'x4save-witness.ts');
  const env = { ...process.env, X4_REFERENCE_ROOT: '', X4_XSD_PATH: '', X4_FORGE_E2E_MODE: '' };
  const cmd = process.platform === 'win32' ? `"${tsxBin}" "${script}" ${args.map(a => `"${a}"`).join(' ')}` : tsxBin;
  return process.platform === 'win32'
    ? spawnSync(cmd, { cwd: process.cwd(), env, encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(cmd, [script, ...args], { cwd: process.cwd(), env, encoding: 'utf8', shell: false, windowsHide: true });
}

const FIXTURE_SAVE_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- <component class="station" code="CMT-999" known="1"/> ignored inside comment -->
<savegame>
  <info>
    <save id="save_001" name="Witness Fixture" date="1760000000" version="900"/>
    <game version="9.00" time="12345.67"/>
    <player name="Pilot Test" location="{20004,101}" money="987654"/>
  </info>
  <factions>
    <faction id="player">
      <relations>
        <relation faction="argon" relation="0.6"/>
        <relation faction="teladi" relation="0.05"/>
        <relation faction="split" relation="-0.0032"/>
        <relation faction="xenon" relation="-1"/>
        <booster faction="teladi" amount="0.1" time="12000"/>
      </relations>
    </faction>
    <faction id="argon">
      <relations>
        <relation faction="player" relation="0.6"/>
      </relations>
    </faction>
  </factions>
  <universe>
    <component class="galaxy" macro="xu_ep2_universe_macro" code="GAL-001" id="[0x1]">
      <component class="cluster" macro="cluster_01_macro" code="CLU-001" knownto="player" id="[0x2]">
        <component class="sector" macro="cluster_01_sector001_macro" code="SEC-ALPHA" owner="argon" knownto="player" id="[0x10]">
          <component class="zone" macro="zone001_macro" code="ZON-001" id="[0x20]">

            <!-- 1. Player carrier with commander subordinatelink, pilot, 2 crew, Wait default + MoveWait active, and docked ship_s inside -->
            <component class="ship_xl" macro="ship_test_carrier_macro" code="CAR-100" name="Carrier One" owner="player" id="[0x100]">
              <connection connection="subordinates" id="[0x900]">
                <connected connection="[0x200]"/>
              </connection>
              <orders>
                <order id="[0x1]" default="1" order="Wait"/>
                <order id="[0x2]" order="MoveWait" state="started"/>
              </orders>
              <control>
                <post id="aipilot" component="[0x101]"/>
                <post id="defence" component="[0x102]"/>
              </control>
              <people>
                <person macro="crew_svc" role="service"/>
                <person macro="crew_mar" role="marine"/>
              </people>
              <component class="cockpit" macro="bridge_xl" id="[0x105]">
                <component class="npc" macro="npc_pilot" name="Captain Jane" code="NPC-101" owner="player" id="[0x101]"/>
              </component>
              <!-- Docked subordinate scout WITHOUT pilot, WITH 3 crew, inside carrier -->
              <component class="ship_s" macro="ship_test_trader_macro" code="SUB-200" name="Crew Shutte" owner="player" id="[0x200]">
                <connection connection="commander" id="[0x201]">
                  <connected connection="[0x900]"/>
                </connection>
                <orders>
                  <order id="[0x3]" default="1" order="DockAndWait"/>
                </orders>
                <control/>
                <people>
                  <person macro="crew_svc" role="service"/>
                  <person macro="crew_svc" role="service"/>
                  <person macro="crew_mar" role="marine"/>
                </people>
              </component>
            </component>

            <!-- 2. Incomplete ship with missing control, unmaterialized fillpercent people, and dangling commander -->
            <component class="ship_m" macro="ship_unknown_macro" code="INC-300" owner="player" id="[0x300]">
              <connection connection="commander" id="[0x301]">
                <connected connection="[0xdeadbeef]"/>
              </connection>
              <people fillpercent="50"/>
            </component>

            <!-- 3. Known allied Argon station with buy and sell offers -->
            <component class="station" macro="station_gen_factory_macro" code="ARG-ST1" name="Argon Hull Factory" owner="argon" knownto="faction_ai player" id="[0x400]">
              <trade>
                <offers>
                  <trade id="[0xa1]" buyer="[0x400]" ware="hullparts" price="22500" amount="450" desired="500" flags="invertfactionrestriction"/>
                  <trade id="[0xa2]" seller="[0x400]" ware="claytronics" price="180000" amount="25" flags="none"/>
                </offers>
              </trade>
            </component>

            <!-- 4. Unknown Teladi station (must be excluded from knownStations) -->
            <component class="station" macro="station_gen_factory_macro" code="TEL-HIDDEN" owner="teladi" id="[0x500]">
              <trade>
                <offers>
                  <trade id="[0xb1]" buyer="[0x500]" ware="hullparts" price="19000" amount="100" desired="100"/>
                </offers>
              </trade>
            </component>

            <!-- 5. Known station with unlisted owner faction (ownerRelation must be unavailable) -->
            <component class="station" macro="station_gen_factory_macro" code="UNLISTED-ST" owner="pioneers" known="1" id="[0x600]">
              <trade/>
            </component>

          </component>
        </component>
      </component>
    </component>
  </universe>
</savegame>
`;

async function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'x4-save-witness-')));
  const checks: string[] = [];

  try {
    // 1. Exact Egosoft UI relation curve and bands.
    assert.equal(computeX4UiRelation(1.0).uiValue, 30);
    assert.equal(computeX4UiRelation(0.5).uiValue, 27);
    assert.equal(computeX4UiRelation(0.32).uiValue, 25);
    assert.equal(computeX4UiRelation(0.1).uiValue, 20);
    assert.equal(computeX4UiRelation(0.032).uiValue, 15);
    assert.equal(computeX4UiRelation(0.01).uiValue, 10);
    assert.equal(computeX4UiRelation(0.0032).uiValue, 5);
    assert.equal(computeX4UiRelation(0).uiValue, 0);
    assert.equal(computeX4UiRelation(-0.0032).uiValue, -5);
    assert.equal(computeX4UiRelation(-0.032).uiValue, -15);
    assert.equal(computeX4UiRelation(-0.5).uiValue, -27);
    assert.equal(computeX4UiRelation(-1.0).uiValue, -30);
    assert.equal(computeX4UiRelation(0.6).band, 'ally');
    assert.ok(computeX4UiRelation(0.6).activeRanges.includes('friend'));
    checks.push('egosoft_ui_relation_curve_and_bands');

    // Stage mock unpacked corpus + compressed .xml.gz save fixture.
    const unpacked = path.join(tmp, 'unpacked');
    writeFile(unpacked, 'index/macros.xml', [
      '<index>',
      '  <entry name="ship_test_carrier_macro" value="assets/units/ship_test_carrier_macro"/>',
      '  <entry name="ship_test_trader_macro" value="assets/units/ship_test_trader_macro"/>',
      '</index>',
    ].join('\n'));
    writeFile(unpacked, 'assets/units/ship_test_carrier_macro.xml', '<macros><macro name="ship_test_carrier_macro"><properties><purpose primary="fight"/></properties></macro></macros>');
    writeFile(unpacked, 'assets/units/ship_test_trader_macro.xml', '<macros><macro name="ship_test_trader_macro"><properties><purpose primary="trade"/></properties></macro></macros>');

    const gzPath = path.join(tmp, 'save_fixture.xml.gz');
    const gzBytes = zlib.gzipSync(Buffer.from(FIXTURE_SAVE_XML, 'utf8'));
    fs.writeFileSync(gzPath, gzBytes);
    const beforeSha = sha256(fs.readFileSync(gzPath));
    const beforeMtime = fs.statSync(gzPath).mtimeMs;

    // 2 & 3 & 5: Full witness snapshot over gzipped save + unpacked macro purpose resolution.
    const allRes = runWitnessCli([gzPath, '--unpacked', unpacked, '--json']);
    assert.equal(allRes.status, 0, `expected exit 0: stderr=${allRes.stderr}`);
    const parsedAll = JSON.parse(allRes.stdout);

    assert.equal(parsedAll.counts.totalShips, 3);
    assert.equal(parsedAll.counts.totalRelations, 4);
    assert.equal(parsedAll.counts.totalKnownStations, 2);

    const carrier = parsedAll.playerShips.find((s: { id: string }) => s.id === '[0x100]');
    assert.equal(carrier.name, 'Carrier One');
    assert.equal(carrier.purpose, 'fight');
    assert.equal(carrier.purposeStatus, 'resolved');
    assert.equal(carrier.pilot.name, 'Captain Jane');
    assert.equal(carrier.pilotStatus, 'assigned');
    assert.deepEqual(carrier.crew, { total: 2, service: 1, marines: 1 });
    assert.equal(carrier.crewStatus, 'counted');
    assert.equal(carrier.sector.code, 'SEC-ALPHA');
    assert.equal(carrier.currentOrder.order, 'MoveWait');
    assert.equal(carrier.orderStatus, 'active');
    assert.equal(carrier.commander, null);
    assert.equal(carrier.commanderStatus, 'none');

    const dockedSub = parsedAll.playerShips.find((s: { id: string }) => s.id === '[0x200]');
    assert.equal(dockedSub.purpose, 'trade');
    assert.equal(dockedSub.pilotStatus, 'unassigned');
    assert.deepEqual(dockedSub.crew, { total: 3, service: 2, marines: 1 });
    assert.equal(dockedSub.currentOrder.order, 'DockAndWait');
    assert.equal(dockedSub.orderStatus, 'default-only');
    assert.equal(dockedSub.commander.id, '[0x100]');
    assert.equal(dockedSub.commanderStatus, 'assigned');
    assert.equal(dockedSub.dockedInId, '[0x100]');
    checks.push('player_ships_hierarchy_docked_crew_pilot_orders_and_commander');

    // Known stations vs hidden + buy offers only.
    const argStation = parsedAll.knownStations.find((s: { id: string }) => s.id === '[0x400]');
    assert.ok(argStation);
    assert.equal(argStation.buyOffers.length, 1, 'sell offer must be excluded from buyOffers');
    assert.equal(argStation.buyOffers[0].ware, 'hullparts');
    assert.equal(argStation.buyOffers[0].priceCr, 225);
    assert.equal(argStation.ownerRelation.band, 'ally');
    assert.equal(parsedAll.knownStations.some((s: { id: string }) => s.id === '[0x500]'), false, 'unknown station must be excluded');
    checks.push('known_stations_and_buy_offers_exclude_unknown_and_sell_only');

    // Incomplete fields -> explicit 'unavailable', never guessed.
    const incompleteShip = parsedAll.playerShips.find((s: { id: string }) => s.id === '[0x300]');
    assert.equal(incompleteShip.purpose, null);
    assert.equal(incompleteShip.purposeStatus, 'unavailable');
    assert.equal(incompleteShip.pilot, null);
    assert.equal(incompleteShip.pilotStatus, 'unavailable');
    assert.equal(incompleteShip.crew, null);
    assert.equal(incompleteShip.crewStatus, 'unavailable');
    assert.equal(incompleteShip.orderStatus, 'unavailable');
    assert.equal(incompleteShip.commander, null);
    assert.equal(incompleteShip.commanderStatus, 'unavailable');
    const unlistedStation = parsedAll.knownStations.find((s: { id: string }) => s.id === '[0x600]');
    assert.equal(unlistedStation.ownerRelation, null);
    assert.equal(unlistedStation.ownerRelationStatus, 'unavailable');
    checks.push('missing_fields_reported_unavailable_never_guessed');

    // 4. Canonical #164 witness queries.
    const allyBuyerRes = runWitnessCli([gzPath, '--query', 'stations', '--owner-band', 'ally', '--buys-ware', 'hullparts', '--json']);
    assert.equal(allyBuyerRes.status, 0);
    const parsedAllyBuyer = JSON.parse(allyBuyerRes.stdout);
    assert.equal(parsedAllyBuyer.knownStations.length, 1);
    assert.equal(parsedAllyBuyer.knownStations[0].id, '[0x400]');

    const noPilotCrewRes = runWitnessCli([gzPath, '--query', 'ships', '--has-pilot', 'false', '--min-crew', '1', '--json']);
    assert.equal(noPilotCrewRes.status, 0);
    const parsedNoPilotCrew = JSON.parse(noPilotCrewRes.stdout);
    assert.equal(parsedNoPilotCrew.playerShips.length, 1);
    assert.equal(parsedNoPilotCrew.playerShips[0].id, '[0x200]');
    checks.push('witness_filters_match_issue_164_scenarios');

    // 6. Strict read-only immutability + missing/corrupt input exit 2.
    assert.equal(sha256(fs.readFileSync(gzPath)), beforeSha);
    assert.equal(fs.statSync(gzPath).mtimeMs, beforeMtime);
    const missingRes = runWitnessCli([path.join(tmp, 'does-not-exist.xml.gz')]);
    assert.equal(missingRes.status, 2);
    const corruptPath = path.join(tmp, 'corrupt.xml.gz');
    fs.writeFileSync(corruptPath, Buffer.from([0x1f, 0x8b, 0x08, 0xff, 0xff, 0x00]));
    const corruptRes = runWitnessCli([corruptPath]);
    assert.equal(corruptRes.status, 2);
    checks.push('strict_readonly_save_immutability_and_invalid_input_exit_2');

    console.log(`save-witness selftest: ${checks.length}/${checks.length} PASS (${checks.join(', ')})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
