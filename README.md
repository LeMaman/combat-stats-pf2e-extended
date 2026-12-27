# Combat Stats Extended — PF2e 0.1.1 (alpha)

**Experimental test build.** Target: Foundry VTT 14.368, PF2e 8.5.1.
0.1.0 shield and temp HP amounts were tested in Foundry 14.368 / PF2e 8.5.1; 0.1.1 source and IWR changes have automated tests and await live validation. Do not enable in a live campaign until the test checklist passes.

## Install or update through Foundry Setup

In Foundry Setup → Add-on Modules → Install Module, paste this Manifest URL:

```text
https://raw.githubusercontent.com/LeMaman/combat-stats-pf2e-extended/main/module.json
```

Click Install, then enable it in a **test world only** with the original Combat Stats disabled. For future updates, return to Setup and use the module's Update button. Modifiers Matter can stay active.

The stable manifest points to the version-specific ZIP under `dist/`. This experimental package is distributed directly from the repository; it is not an official Foundry package registry entry or a verified Foundry release.

## Manual installation / Ручне встановлення

1. GM/server administrator: back up the world and test on a **separate world** or copy.
2. Create `Data/modules/combat-stats-pf2e-extended/`. Extract this archive's contents directly into that folder. The `module.json` must be directly inside this directory, not nested one level deeper.
3. Restart Foundry if required, open the test world as GM, and open **Manage Modules**.
4. Disable **Combat Stats — PF2e** (original) in the test world only. Enable **Combat Stats Extended — PF2e (Alpha)**. Modifiers Matter may remain enabled, but its support statistics have not been implemented yet.
5. Reload all connected clients. Use only one active GM for the first tests.
6. Create a combat, confirm its name, start combat and use PF2e's standard chat damage buttons. End/delete it to generate the recap; campaign totals and individual fight views are in the Charts window.

If needed, export the original history as JSON first using its settings, and import it into Extended from the Theme & Data menu. It has a separate module ID and separate storage; old fights never had mitigation information, so the new metrics start with newly recorded encounters. No automatic migration or modification of the original data.

If anything fails, disable Extended and re-enable the original. No combat rules, actors' HP, shield HP or conditions are modified by the new tracking code.

## What is new?

- **Temporary HP Absorbed**: actual positive consumption of `system.attributes.hp.temp` recorded by PF2e in its applied-damage flag. Grants, expiry, replacement and healing are not counted. Credits the effect's origin actor using the exact raw HP `tempsource` item ID; innate/owned item rules credit the owner. An absent or ambiguous source is shown as Unattributed.
- **Shield Block**: actual amount absorbed, when the local PF2e chat message reports that value. Damage taken by the shield item itself is **not** counted again as prevented damage.
- **Resistance / Immunity**: count the actual negative adjustments in PF2e's damage card, excluding ignored resistance, weaknesses and non-IWR unaffected entries. Attribution follows the prepared IWR entry's source and matching item; an intrinsic defense or owned non-effect item credits the recipient, while an ally's spell credits the origin actor. Ambiguous, redirected or unresolved sources remain Unattributed.
- **Damage Prevented** = Shield Block + consumed Temporary HP + Resistance + Immunity. Attribution is actual applied-source credit, not counterfactual marginal value; each prevented point is counted once. A block for which the amount cannot be verified is marked with an asterisk and a separate count, not silently guessed.
- Recap: new purple column; hover for the breakdown. Unquantified blocks are indicated.
- Totals, individual fight table, chart modes (Prevented, Shield Block, Temporary HP, Resistance, Immunity), Excel and JSON history.
- Separate, serialized mitigation ledger keyed by combat and chat message; multiple notifications for the same card do not double-count. If PF2e clears the specific card's appliedDamage flag or marks it `isReverted: true`, the exact mitigation event is reversed. The latter was confirmed in 8.5.1 chat data; the fix awaits live validation. The manual GM correction below is still available.
- The old Damage Taken/Dealt metrics still mean actual regular HP delta, as in the original tracker. Damage prevented is a separate metric, not extra damage dealt.

## Test checklist / Тестовий сценарій

Run without other automation that changes damage. Use the regular PF2e **Apply Damage** and **Shield Block** buttons. Verify target temp HP and shield durability directly between cases, and examine the combat recap at the end.

| Case | Set-up / action | Expected mitigation |
|---|---|---|
| 1 | No shield, no temp HP; apply damage 10 | 0 |
| 2 | Temp HP 5, apply damage 3 | Temp 3, normal HP untouched |
| 3 | With 5 fresh temp HP, apply damage 12 | Temp 5, regular HP damage 7 |
| 4 | Shield Hardness 8, raised/unbroken, no temp HP; block hit for 20 | Shield 8; do not add shield item HP loss |
| 5 | Same shield, block hit for 4 | Shield 4 if the system publishes the absorbed amount; otherwise unknown block (test whether your system's full block text gives the number) |
| 6 | Shield Hardness 8, temp HP 5; block 30 | Shield 8 + Temp 5 = 13 prevented, regular HP damage 17 |
| 7 | Grant temp HP 5 and let them disappear or replace them without damage | 0 |
| 8 | Perform two different hits with mitigation; click Undo on the earlier card | Only that card's mitigation is removed when appliedDamage is cleared or isReverted is true |
| 9 | Repeat case 2 with a player applying damage, rather than the GM | Temp 3 on the GM's recap, no duplicates |
| 10 | Use several combatants/targets, including a friendly NPC (enable allied NPC tracking if applicable) | Correct attribution; enemy is not counted |

| 11 | Ally casts Rousing Splash on target; consume 2 temporary HP | 2 credited to caster, not recipient |
| 12 | Ally grants Resistance 5 fire; apply 7 fire damage | 5 credited to caster; 2 regular HP damage |
| 13 | Repeat with a 2 fire hit | 2 credited to caster, not 5 |
| 14 | Intrinsic fire resistance 5, hit for 7 fire | 5 credited to recipient |
| 15 | Intrinsic immunity to piercing, hit for 7 piercing | 7 immunity prevented; no appliedDamage required |
| 16 | Combined block, temp HP and resistance; undo the card | Each source gets its actual amount; all that card's contributions disappear on undo |

Cases 1–10 assume no other resistances, weaknesses or persistent damage. Restore HP/resources as needed before each case rather than counting a manually edited HP value as a new hit.

## Diagnostics for GM (current test combat; browser console)

Open F12 → Console as the active GM; these commands inspect the ledger, no HP changes.

```js
console.table(Object.values(await game.combatStatsExtended.mitigation.getEvents()))
```

If a shield block is not detected, inspect the latest system damage card's localized output (you can redact names before sharing):

```js
const m = [...game.messages].reverse().find(m => m.flags?.pf2e?.context?.type === "damage-taken");
console.log({id:m?.id, content:m?.content, appliedDamage:m?.flags?.pf2e?.appliedDamage, mitigation:m?.flags?.["combat-stats-pf2e-extended"]?.mitigation});
```

For a suspected Undo problem, use the same command **before and after** clicking Undo, or fetch that exact card by ID via `game.messages.get("MESSAGE_ID")`. Report the output, game/system version, expected result, and actual result. If the HP is already correctly reverted but the mitigation ledger is not corrected, GM may manually reverse that exact message **before the combat ends**:

```js
await game.combatStatsExtended.mitigation.undoMessage("MESSAGE_ID")
```

Do not use the manual command unless the original damage really has been reverted. It changes only the new statistics, not the actor or the original tracker's statistics.

## Known limits / roadmap

- Source attribution is conservative and may be unavailable for effects without origin data, same-name effects from different casters, overlapping IWR or redirected IWR. The total still includes verified amounts. Manual temp HP grants observed during the current client session that leave stale source IDs are marked unknown; grants made before loading may retain stale IDs. No automatic attribution for arbitrary HP edits, redirects, or preventive effects outside the measured categories.
- 0.1.0 saved encounters credited temp HP to recipients and did not record IWR. They are not retrospectively rewritten; start a new test encounter after updating to 0.1.1.
- Shield amount is extracted from the exact localized PF2e damage statement; this is a best-effort adapter validated live for partial and full shields in English 8.5.1. Unknown blocks (where detected) remain visible but unquantified. Output not matching any known template may be missed. Real-game samples are required to validate both partial and full block across languages.
- Undo follows the system's specific message flag update. Other module-based or manual corrections and corrections after combat ends are not automatically counted. A full shield block may not have an Undo card at all. The original base damage/healing tracker's legacy last-event Undo behavior is not redesigned.
- No automatic stats from Modifiers Matter yet. Hits/Crits Enabled, saves and damage attribution are planned separately.
- Existing original tracker approximations (e.g. matching damage rolls to applied HP deltas) are inherited.
- Tests under `tests/` are Node unit and mock-hook tests, not Foundry integration tests. Run `node --test tests/mitigation.test.mjs` with Node 22+ if developing locally.

## Credits and license

Based on **Combat Stats PF2e v2.3.0** by **Smantella**, source: https://github.com/Smantella/combat-stats-pf2e (original release https://github.com/Smantella/combat-stats-pf2e/releases/tag/v2.3.0).
Original and adapted code are licensed under **Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)**.
License: https://creativecommons.org/licenses/by-sa/4.0/ (legal code: https://creativecommons.org/licenses/by-sa/4.0/legalcode).
Changes in this fork: new ID and namespace, experimental mitigation event ledger and UI, independent storage, mock tests and documentation. This is an independent test fork; no endorsement by the original author or Foundry is implied.
