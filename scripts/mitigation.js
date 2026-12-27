/**
 * Combat Stats Extended — experimental mitigation ledger.
 * Counts PF2e's actual applied temporary-HP deltas and IWR applications,
 * and Shield Block absorption reported in the system damage statement.
 * Does not equate damage to the shield item with damage prevented.
 */
export const MODULE_ID = "combat-stats-pf2e-extended";
export const LEDGER_SETTING = "mitigationLedger";
export const METRICS = ["damagePrevented", "shieldBlocked", "tempHPAbsorbed", "resistancePrevented", "immunityPrevented", "unquantifiedBlocks"];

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

// Only the actual applications emitted by PF2e are counted. The system
// handles caps, exceptions, stacking, and ignored resistance before this step.
export function readIWR(content) {
  if (typeof content !== "string") return [];
  let encoded;
  if (typeof DOMParser !== "undefined") {
    encoded = new DOMParser().parseFromString(content, "text/html")
      .querySelector(".iwr[data-applications]")?.getAttribute("data-applications");
  } else {
    // Framework-free tests: PF2e escapes the JSON attribute as HTML entities.
    encoded = content.match(/data-applications="([^"]*)"/)?.[1]
      ?.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  }
  try {
    const data = JSON.parse(encoded ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter(a => ["resistance", "immunity"].includes(a?.category)
      && a.ignored !== true && positiveInt(-a.adjustment) && typeof a.adjustment === "number")
      .map(a => ({category:a.category, type:String(a.type ?? ""), amount:-a.adjustment,
        redirected: Boolean(a.redirect)}));
  } catch { return []; }
}

function actorRef(actor) {
  return actor?.uuid ? { uuid:actor.uuid, id:actor.id, name:actor.name, type:actor.type } : null;
}
function actorFromUuid(uuid) {
  if (!uuid) return null;
  try {
    const doc = globalThis.fromUuidSync?.(uuid);
    return doc?.actor ?? (doc?.documentName === "Actor" || doc?.system?.attributes?.hp ? doc : null);
  } catch { return null; }
}
function itemOrigin(item, recipient) {
  const origin = item?.system?.context?.origin?.actor;
  if (typeof origin === "string" && origin) return origin;
  // An owned feat, equipment, etc. supplies the recipient's own defense.
  // An effect/condition without an origin is not proof of self-casting.
  return item && !["effect", "condition", "affliction"].includes(item.type)
    ? recipient.uuid : null;
}
const rawHP = actor => actor?._source?.system?.attributes?.hp ?? {};
const tempSourceId = actor => rawHP(actor).tempsource ?? rawHP(actor).tempSource
  ?? actor?.system?.attributes?.hp?.tempsource ?? actor?.system?.attributes?.hp?.tempSource;
export function tempProvenance(actor, invalid = false) {
  const sourceId = tempSourceId(actor);
  const item = sourceId && actor?.items?.get(sourceId);
  if (invalid || !item || !item.system?.rules?.some(r => r.key === "TempHP" && !r.ignored))
    return {uuid:null, source:null};
  return {uuid:itemOrigin(item, actor), source:item.name, itemId:item.id};
}
const normalize = x => typeof x === "string" ? x.trim().toLowerCase() : "";
function labels(entry) {
  return [entry.type, entry.label, entry.typeLabel, entry.applicationLabel].map(normalize).filter(Boolean);
}
function iwrKey(category) { return category === "resistance" ? "resistances" : "immunities"; }
function matchesApplication(entry, application) {
  return labels(entry).includes(normalize(application.type));
}
export function iwrProvenance(actor, application) {
  // Redirects can change the actually applied resistance. The label alone
  // is not sufficient to credit an owner.
  if (!actor || application.redirected) return {uuid:null, source:null};
  const key = iwrKey(application.category);
  const kind = application.category === "resistance" ? "Resistance" : "Immunity";
  const entries = Array.from(actor.system?.attributes?.[key] ?? actor.attributes?.[key] ?? []);
  let candidates = entries.filter(entry => matchesApplication(entry, application));
  // A resistance too small to have supplied the observed amount cannot
  // be the source. Allow doubling when the system lists doubleVs.
  if (application.category === "resistance") {
    candidates = candidates.filter(e => typeof e.value !== "number" ||
      e.value * (e.doubleVs?.length ? 2 : 1) >= application.amount);
  }
  const base = actor._source?.system?.attributes?.[key] ?? [];
  const origins = candidates.map(entry => {
    const source = entry.source;
    if (!source && base.some(b => b.type === entry.type && (kind === "Immunity" || b.value === entry.value)))
      return {uuid:actor.uuid, source:"Intrinsic"};
    const items = Array.from(actor.items?.values?.() ?? actor.items ?? []).filter(i =>
      (i.name === source || i.uuid === source || i.id === source)
      && i.system?.rules?.some(r => r.key === kind && !r.ignored));
    const uuids = new Set(items.map(i => itemOrigin(i,actor)));
    return {uuid:items.length && uuids.size === 1 ? [...uuids][0] : null, source:source || null};
  });
  // Do not guess between overlapping defenses with distinct owners.
  const uuids = new Set(origins.map(x => x.uuid));
  return origins.length && uuids.size === 1
    ? {uuid: origins[0].uuid, source:origins.length === 1 ? origins[0].source : null}
    : {uuid:null, source:null};
}

export function extractMitigation(message, i18n, useClientMetadata = true) {
  const pf2e = message?.flags?.pf2e;
  if (pf2e?.context?.type !== "damage-taken" || pf2e.appliedDamage?.isHealing === true || pf2e.appliedDamage?.isReverted === true) return null;
  const applied = pf2e.appliedDamage;
  const tempHPAbsorbed = readTempHP(applied);
  const metadata = useClientMetadata ? message.flags?.[MODULE_ID]?.mitigation : null;
  const shield = [1, 2].includes(metadata?.schema)
    ? { known: positiveInt(metadata.shieldBlocked), unknown: metadata.unquantifiedBlock === true }
    : parseShieldStatement(message.content, i18n);
  const shieldBlocked = shield.known;
  const unquantifiedBlocks = !shieldBlocked && (shield.unknown || positiveInt(applied?.shield?.damage) > 0) ? 1 : 0;
  const iwr = readIWR(message.content);
  const resistancePrevented = iwr.filter(a => a.category === "resistance").reduce((n,a) => n+a.amount,0);
  const immunityPrevented = iwr.filter(a => a.category === "immunity").reduce((n,a) => n+a.amount,0);
  if (!tempHPAbsorbed && !shieldBlocked && !unquantifiedBlocks && !resistancePrevented && !immunityPrevented) return null;
  return { tempHPAbsorbed, shieldBlocked, unquantifiedBlocks, resistancePrevented, immunityPrevented, iwr,
    damagePrevented: tempHPAbsorbed + shieldBlocked + resistancePrevented + immunityPrevented };
}

export function mergeMitigation(characters, events) {
  const result = structuredClone(characters ?? {});
  for (const char of Object.values(result)) for (const field of METRICS) char[field] = 0;
  const unknown = {id:"__cse_unattributed__", name:"Unattributed", type:"unattributed"};
  function row(ref) {
    return result[ref.id] ??= {
      id:ref.id, name:ref.name, type:ref.type,
      damageDealt:0, damageTaken:0, healingDone:0, kills:0,
      maxSingleHit:0, maxSingleHeal:0, timesDowned:0, hitHistory:[], healHistory:[],
      ...Object.fromEntries(METRICS.map(m => [m,0]))
    };
  }
  function credit(ref, field, amount) {
    amount = positiveInt(amount);
    if (!amount) return;
    const c = row(ref ?? unknown);
    c[field] = (c[field] ?? 0) + amount;
    if (field !== "unquantifiedBlocks") c.damagePrevented += amount;
  }
  for (const evt of Object.values(events ?? {})) {
    if (evt.undone) continue;
    const recipient = {id:evt.actorId,name:evt.actorName,type:evt.actorType};
    credit(recipient, "shieldBlocked", evt.shieldBlocked);
    credit(recipient, "unquantifiedBlocks", evt.unquantifiedBlocks);
    // Pre-0.1.1 event ledgers keep their original recipient-credit semantics.
    credit(evt.schema === 2 ? evt.tempProvider : recipient, "tempHPAbsorbed", evt.tempHPAbsorbed);
    for (const a of evt.iwr ?? []) {
      if (a.category === "resistance") credit(a.provider, "resistancePrevented", a.amount);
      if (a.category === "immunity") credit(a.provider, "immunityPrevented", a.amount);
    }
  }
  return result;
}

export function isWriterGM() {
  return game.user?.isGM && (!game.users?.activeGM || game.users.activeGM.id === game.user.id);
}

function resolveTarget(message) {
  const applied = message.flags?.pf2e?.appliedDamage;
  const doc = actorFromUuid(applied?.uuid);
  if (doc) return doc;
  return message.actor ?? game.actors?.get(message.speaker?.actor) ?? null;
}

export class MitigationLedger {
  constructor(isTrackedActor) {
    this.isTrackedActor = isTrackedActor;
    this.queue = Promise.resolve();
    this.tempStates = new Map();
    this.invalidTemp = new Set();
  }
  enqueue(fn) {
    const next = this.queue.then(fn);
    this.queue = next.catch(err => console.error("Combat Stats Extended | Mitigation persistence failed", err));
    return next;
  }
  // Detect manual temporary-HP grants which leave an old tempsource behind.
  // This is session-local; old grants made before loading cannot be verified.
  observeTemp(actor, changes) {
    if (!actor?.uuid) return;
    const hp = rawHP(actor);
    const next = Number(hp.temp ?? 0);
    const previous = this.tempStates.get(actor.uuid);
    const flat = globalThis.foundry?.utils?.flattenObject?.(changes ?? {}) ?? changes ?? {};
    const explicitSource = ["system.attributes.hp.tempsource","system.attributes.hp.tempSource"]
      .some(k => Object.hasOwn(flat,k)) || changes?.system?.attributes?.hp?.tempsource !== undefined
      || changes?.system?.attributes?.hp?.tempSource !== undefined;
    if (explicitSource) this.invalidTemp.delete(actor.uuid);
    else if (previous !== undefined && next > previous) {
      // Revert restores consumed HP without creating a new grant; handled below.
      this.invalidTemp.add(actor.uuid);
    }
    this.tempStates.set(actor.uuid,next);
  }
  provenance(actor, values) {
    return {
      temp:values.tempHPAbsorbed ? tempProvenance(actor, this.invalidTemp.has(actor.uuid)) : null,
      iwr:values.iwr.map(a => iwrProvenance(actor,a))
    };
  }
  provider(ref, recipient) {
    if (!ref?.uuid) return null;
    const actor = ref.uuid === recipient.uuid ? recipient : actorFromUuid(ref.uuid);
    return actor && this.isTrackedActor(actor) ? actorRef(actor) : null;
  }
  init() {
    for (const actor of game.actors ?? []) if (actor.uuid) this.tempStates.set(actor.uuid,Number(rawHP(actor).temp ?? 0));
    // Capture source IDs at creation on the client that applied the damage.
    // Only numerical IWR from the actual card is counted on the GM.
    Hooks.on("preCreateChatMessage", (message) => {
      if (!game.combat?.active || message.flags?.pf2e?.context?.type !== "damage-taken") return;
      try {
        const values = extractMitigation(message, game.i18n, false);
        if (!values) return;
        const actor = resolveTarget(message);
        message.updateSource({ ["flags." + MODULE_ID + ".mitigation"]: {
          schema: 2, shieldBlocked: values.shieldBlocked,
          unquantifiedBlock: values.unquantifiedBlocks > 0,
          target: actor?.uuid ?? null,
          provenance: actor ? this.provenance(actor,values) : null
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
        const snapshot = message.flags?.[MODULE_ID]?.mitigation;
        const live = this.provenance(actor,values);
        const saved = snapshot?.schema === 2 && snapshot.target === actor.uuid ? snapshot.provenance : null;
        const temp = saved?.temp ?? live.temp;
        const iwr = values.iwr.map((a,i) => {
          const source = saved?.iwr?.length === values.iwr.length ? saved.iwr[i] : live.iwr[i];
          return {...a, source:source?.source ?? null, provider:this.provider(source,actor)};
        });
        const evt = {
          ...values, schema:2, iwr,
          tempSource:temp?.source ?? null, tempProvider:this.provider(temp,actor),
          actorId: actor.id, actorName: actor.name, actorType: actor.type,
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
      // PF2e 8.5.1 preserves the payload and sets isReverted.
      const applied = message.flags?.pf2e?.appliedDamage;
      if (applied == null || applied.isReverted === true) {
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
      if (options?.damageUndo === true) {
        this.tempStates.set(actor.uuid,Number(rawHP(actor).temp ?? 0));
      } else this.observeTemp(actor,changes);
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
