/**
 * Combat Stats Extended — experimental mitigation ledger.
 * Counts PF2e's actual applied temporary-HP deltas (not HP grants/expiry),
 * and Shield Block absorption reported in the system damage statement.
 * Does not equate damage to the shield item with damage prevented.
 */
export const MODULE_ID = "combat-stats-pf2e-extended";
export const LEDGER_SETTING = "mitigationLedger";
export const METRICS = ["damagePrevented", "shieldBlocked", "tempHPAbsorbed", "unquantifiedBlocks"];

export const positiveInt = value =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

export function readTempHP(applied) {
  if (!applied || applied.isHealing === true || !Array.isArray(applied.updates)) return 0;
  const temp = applied.updates.find(entry => entry?.path === "system.attributes.hp.temp");
  return positiveInt(temp?.value);
}

function plainText(html) {
  if (typeof html !== "string") return "";
  if (typeof DOMParser !== "undefined") {
    return (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "")
      .replace(/\s+/g, " ").trim();
  }
  // Only used by the framework-free unit tests; browser path decodes entities.
  return html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}
const escapeRx = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOKENS = {
  actor: "CSEACTORPLACEHOLDER", hpDamage: "CSEHITPLACEHOLDER",
  absorbedDamage: "CSEBLOCKPLACEHOLDER", shieldDamage: "CSESHIELDPLACEHOLDER",
  persistentDamages: "CSEPERSISTPLACEHOLDER", segments: "CSESEGMENTPLACEHOLDER",
};

// Format the *local* PF2e translation with markers, then look for precisely
// that statement. This avoids hardcoding English or mistaking shield HP loss
// for the absorbed amount. If a translation omits the number, do not guess.
export function parseShieldStatement(content, i18n) {
  const text = plainText(content);
  if (!text || !i18n?.format) return { known: 0, unknown: false };
  const markerPattern = new RegExp(Object.values(TOKENS).join("|"), "g");
  const groupMap = new Map(Object.entries(TOKENS).map(([key, marker]) => [marker, key]));
  for (const suffix of ["DamagedForNShield", "ShieldAbsorbsAll"]) {
    const key = "PF2E.Actor.ApplyDamage." + suffix;
    if (i18n.has && !i18n.has(key)) continue;
    const template = plainText(i18n.format(key, TOKENS));
    if (!template || template === key) continue;
    let rx = "", pos = 0, capture = 0, absorbedIndex = 0;
    for (const match of template.matchAll(markerPattern)) {
      rx += escapeRx(template.slice(pos, match.index));
      const field = groupMap.get(match[0]);
      if (field === "absorbedDamage") {
        rx += "(\\d+)"; capture++; if (!absorbedIndex) absorbedIndex = capture;
      } else if (["hpDamage", "shieldDamage", "segments"].includes(field)) {
        rx += "(?:\\d+)";
      } else {
        rx += "(?:.{1,200}?)";
      }
      pos = match.index + match[0].length;
    }
    rx += escapeRx(template.slice(pos));
    // Use only translations that include a meaningful literal statement.
    if (template.replace(markerPattern, "").trim().length < 5) continue;
    const match = new RegExp(rx, "u").exec(text);
    if (!match) continue;
    if (!absorbedIndex) return { known: 0, unknown: true };
    const known = positiveInt(Number(match[absorbedIndex]));
    return { known, unknown: known === 0 };
  }
  return { known: 0, unknown: false };
}

export function extractMitigation(message, i18n, useClientMetadata = true) {
  const pf2e = message?.flags?.pf2e;
  if (pf2e?.context?.type !== "damage-taken" || pf2e.appliedDamage?.isHealing === true) return null;
  const applied = pf2e.appliedDamage;
  const tempHPAbsorbed = readTempHP(applied);
  const metadata = useClientMetadata ? message.flags?.[MODULE_ID]?.mitigation : null;
  const shield = metadata?.schema === 1
    ? { known: positiveInt(metadata.shieldBlocked), unknown: metadata.unquantifiedBlock === true }
    : parseShieldStatement(message.content, i18n);
  const shieldBlocked = shield.known;
  const unquantifiedBlocks = !shieldBlocked && (shield.unknown || positiveInt(applied?.shield?.damage) > 0) ? 1 : 0;
  if (!tempHPAbsorbed && !shieldBlocked && !unquantifiedBlocks) return null;
  return { tempHPAbsorbed, shieldBlocked, unquantifiedBlocks,
    damagePrevented: tempHPAbsorbed + shieldBlocked };
}

export function mergeMitigation(characters, events) {
  const result = structuredClone(characters ?? {});
  for (const char of Object.values(result)) for (const field of METRICS) char[field] = 0;
  for (const evt of Object.values(events ?? {})) {
    if (evt.undone) continue;
    const c = result[evt.actorId] ??= {
      id: evt.actorId, name: evt.actorName, type: evt.actorType,
      damageDealt: 0, damageTaken: 0, healingDone: 0, kills: 0,
      maxSingleHit: 0, maxSingleHeal: 0, timesDowned: 0,
      hitHistory: [], healHistory: [], ...Object.fromEntries(METRICS.map(m => [m, 0]))
    };
    for (const field of METRICS) c[field] = (c[field] ?? 0) + positiveInt(evt[field]);
  }
  return result;
}

export function isWriterGM() {
  return game.user?.isGM && (!game.users?.activeGM || game.users.activeGM.id === game.user.id);
}

function resolveTarget(message) {
  const applied = message.flags?.pf2e?.appliedDamage;
  let doc;
  if (applied?.uuid) {
    try { doc = globalThis.fromUuidSync?.(applied.uuid); } catch {}
  }
  if (doc?.actor) doc = doc.actor;
  if (doc?.documentName === "Actor" || doc?.system?.attributes?.hp) return doc;
  return message.actor ?? game.actors?.get(message.speaker?.actor) ?? null;
}

export class MitigationLedger {
  constructor(isTrackedActor) {
    this.isTrackedActor = isTrackedActor;
    this.queue = Promise.resolve();
  }
  enqueue(fn) {
    const next = this.queue.then(fn);
    this.queue = next.catch(err => console.error("Combat Stats Extended | Mitigation persistence failed", err));
    return next;
  }
  init() {
    // preCreate is local to the author. Store only numeric derived data on the
    // pending document so clients using different languages do not need to parse it.
    Hooks.on("preCreateChatMessage", (message) => {
      if (!game.combat?.active || message.flags?.pf2e?.context?.type !== "damage-taken") return;
      try {
        const values = extractMitigation(message, game.i18n, false);
        if (!values) return;
        message.updateSource({ ["flags." + MODULE_ID + ".mitigation"]: {
          schema: 1, shieldBlocked: values.shieldBlocked,
          unquantifiedBlock: values.unquantifiedBlocks > 0
        }});
      } catch (err) { console.warn("Combat Stats Extended | Cannot read client mitigation", err); }
    });
    Hooks.on("createChatMessage", (message) => {
      if (!isWriterGM() || !game.combat?.active) return;
      try {
        const values = extractMitigation(message, game.i18n);
        if (!values) return;
        const actor = resolveTarget(message);
        if (!actor || !this.isTrackedActor(actor)) return;
        const combatId = game.combat.id, messageId = message.id;
        if (!messageId) return;
        const evt = {
          ...values, actorId: actor.id, actorName: actor.name, actorType: actor.type,
          actorUuid: actor.uuid, messageId, round: game.combat.round ?? null,
          hadAppliedDamage: !!message.flags?.pf2e?.appliedDamage,
          shieldItemDamage: positiveInt(message.flags?.pf2e?.appliedDamage?.shield?.damage), undone: false
        };
        this.enqueue(async () => {
          const ledger = structuredClone(game.settings.get(MODULE_ID, LEDGER_SETTING) ?? {});
          const events = ledger[combatId] ??= {};
          if (events[messageId]) return;
          events[messageId] = evt;
          await game.settings.set(MODULE_ID, LEDGER_SETTING, ledger);
          if (evt.unquantifiedBlocks) console.warn("Combat Stats Extended | Shield Block has no verified amount. See message", messageId);
        });
      } catch (err) { console.warn("Combat Stats Extended | Cannot track mitigation", err); }
    });
    Hooks.on("updateChatMessage", (message) => {
      if (!isWriterGM() || !message.id || message.flags?.pf2e?.context?.type !== "damage-taken") return;
      // Reversal follows the specific card, not the most recent hit on the actor.
      // Verify the card's appliedDamage payload has actually been cleared.
      if (message.flags?.pf2e?.appliedDamage == null) {
        this.enqueue(async () => {
          const ledger = structuredClone(game.settings.get(MODULE_ID, LEDGER_SETTING) ?? {});
          let changed = false;
          for (const events of Object.values(ledger)) {
            const evt = events[message.id];
            if (evt?.hadAppliedDamage && !evt.undone) { evt.undone = true; changed = true; }
          }
          if (changed) await game.settings.set(MODULE_ID, LEDGER_SETTING, ledger);
        });
      }
    });
    Hooks.on("updateActor", (actor, changes, options) => {
      if (isWriterGM() && options?.damageUndo === true && game.combat?.active) {
        console.debug("Combat Stats Extended | PF2e damageUndo observed; waiting for specific card reversal", actor.uuid);
      }
    });
  }
  async getEvents(combatId = game.combat?.id) {
    if (!isWriterGM()) throw new Error("Active GM only");
    await this.queue;
    return structuredClone(game.settings.get(MODULE_ID, LEDGER_SETTING)?.[combatId] ?? {});
  }
  // Explicit correction in the active fight, when PF2e or another module does
  // not mark its undo card as reverted. No actual HP or shield data is changed.
  undoMessage(messageId, combatId = game.combat?.id) {
    if (!isWriterGM()) throw new Error("Active GM only");
    return this.enqueue(async () => {
      const ledger = structuredClone(game.settings.get(MODULE_ID, LEDGER_SETTING) ?? {});
      const evt = ledger[combatId]?.[messageId];
      if (!evt) return false;
      evt.undone = true;
      await game.settings.set(MODULE_ID, LEDGER_SETTING, ledger);
      return true;
    });
  }
  clearCombat(combatId) {
    return this.enqueue(async () => {
      const ledger = structuredClone(game.settings.get(MODULE_ID, LEDGER_SETTING) ?? {});
      if (!ledger[combatId]) return;
      delete ledger[combatId];
      await game.settings.set(MODULE_ID, LEDGER_SETTING, ledger);
    });
  }
}
