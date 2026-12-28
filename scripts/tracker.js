/**
 * CombatTracker v2.0.1 - V14 Ready
 *
 * Strategy:
 * - Attacker attribution: intercept createChatMessage for PF2e damage rolls.
 * Damage chat messages carry flags.pf2e.context.actor (attacker uuid/id)
 * and flags.pf2e.target.actor (target uuid).
 * - Damage / healing applied: preUpdateActor snapshot + updateActor delta.
 * PF2e applies all damage (including healing, which is negative) through
 * actor.applyDamage(), which always ends in an updateActor call.
 * - NPC defeat: detected in updateActor when HP reaches 0.
 */

import { SummaryApp } from "./summary.js";
import { MitigationLedger, mergeMitigation, isWriterGM } from "./mitigation.js";
import { SupportLedger, mergeSupport } from "./support.js";

const MODULE_ID = "combat-stats-pf2e-extended";
const S_HISTORY = "combatHistory";
const S_CURRENT = "currentCombatData";
const TTL_MS           = 30_000; // pulizia generale della mappa _pending, non usato per il matching dei broadcast
const BROADCAST_TTL_MS = 60_000; // finestra per considerare un entry "broadcast:" ancora valida per un nuovo colpo, con
                                  // rinnovo scorrevole ad ogni uso (vedi _findBroadcast). In origine era di soli 5s, per
                                  // proteggersi dal bug storico di misattribuzione (danno di un NPC non tracciato agganciato
                                  // per errore al broadcast di un giocatore). Da quando ogni messaggio riserva SEMPRE il
                                  // proprio slot per il bersaglio quando l'attaccante è risolvibile (vedi createChatMessage),
                                  // il broadcast serve solo più per messaggi che non indicano alcun bersaglio esplicito — una
                                  // casistica molto più ristretta — quindi si può permettere una finestra realistica: un GM
                                  // che applica danno "un bersaglio alla volta" da una card multi-bersaglio può impiegare
                                  // anche un minuto o più tra un click e l'altro (verificato empiricamente: 5s troppo corti,
                                  // un caso reale con Force Barrage ha perso il secondo colpo dopo ~1 minuto di pausa).

export class CombatTracker {

  constructor() {
    this.mitigation = new MitigationLedger(actor => this._isTrackedActor(actor));
    this.support = new SupportLedger(actor => this._isTrackedActor(actor));
    this._pending      = new Map();
    this._hpSnapshot   = {};
    this._aoeBuffer    = new Map(); // attackerId → { total, itemName, round, timer }
    this._pendingHeals = new Map(); // actorId → { delta, ts, timer } — cure senza attaccante ancora noto (vedi updateActor)
    this._lastEvent    = new Map(); // targetActorId → { type, targetId, attackerId, amount } — ultimo danno/cura contabilizzato, per poterlo annullare col tasto "undo" di PF2e
  }

  // Un attore va tracciato nelle stats se è un PG, oppure se è un NPC alleato: quest'ultimo caso
  // richiede l'impostazione "trackAlliedNpcs" attiva E (un flag esplicito sull'attore stesso, che
  // vince sempre, oppure — in assenza di flag — la disposition Amichevole del suo token in scena).
  _isTrackedActor(actor) {
    if (!actor) return false;
    if (actor.type === "character") return true;
    if (actor.type !== "npc") return false;
    if (!game.settings.get(MODULE_ID, "trackAlliedNpcs")) return false;

    const flag = actor.getFlag(MODULE_ID, "isAlly");
    if (flag === true) return true;
    if (flag === false) return false;

    const tokens = actor.getActiveTokens?.() ?? [];
    return tokens.some(t => t.document.disposition === CONST.TOKEN_DISPOSITIONS.FRIENDLY);
  }

  init() {
    Hooks.on("createCombat", async (combat) => {
      if (!isWriterGM()) return;
      const fightNumber = (game.settings.get(MODULE_ID, S_HISTORY)?.length ?? 0) + 1;
      const defaultName = `Fight #${fightNumber}`;
      const name        = await this._promptFightName(defaultName);
      this._resetCurrent(combat.id, name);
      console.log(`Combat Stats Extended | Started: "${name}" [${combat.id}]`);
    });

    Hooks.on("deleteCombat", async (combat) => {
      if (!isWriterGM()) return;
      const current = game.settings.get(MODULE_ID, S_CURRENT);
      if (!current?.combatId || current.combatId !== combat.id) return;
      await this._finaliseAndSave(combat, current.fightName);
    });

    this._initHooks();
    this.mitigation.init();
    this.support.init();
  }

  _promptFightName(defaultName) {
    return new Promise((resolve) => {
      new Dialog({
        title: "Combat Stats Extended — Combat Name",
        content: `
          <div style="padding:8px 4px;">
            <label style="display:block;margin-bottom:6px;font-weight:600;color:var(--cs-accent,#d4af37);">
              Combat name:
            </label>
            <input id="cs-fight-name" type="text" value="${defaultName}"
              style="width:100%;padding:5px 8px;background:#111827;color:#eee;
                     border:1px solid var(--cs-accent,#d4af37);border-radius:4px;
                     font-family:inherit;font-size:1em;" autofocus>
          </div>`,
        buttons: {
          ok: {
            icon:  '<i class="fa-solid fa-swords"></i>',
            label: "Confirm",
            callback: (html) => {
              const val = html.find("#cs-fight-name").val()?.trim();
              resolve(val || defaultName);
            }
          }
        },
        default: "ok",
        close: () => resolve(defaultName)
      }, { classes: ["dialog", "combat-stats-dialog"], width: 360 }).render(true);
    });
  }

  _initHooks() {

    Hooks.on("preUpdateActor", (actor, changes) => {
      if (!isWriterGM() || !game.combat?.active) return;
      if (changes?.system?.attributes?.hp?.value === undefined) return;
      const key = actor.token?.id ?? actor.id;
      this._hpSnapshot[key] = actor.system.attributes.hp.value;
    });

    Hooks.on("createChatMessage", (message) => {
      if (!isWriterGM() || !game.combat?.active) return;
      const pf2e = message.flags?.pf2e;
      if (!pf2e) return;

      const ctx = pf2e.context;
      const ctxType = ctx?.type ?? "";

      // ── "damage-taken" — messaggio di log post-applicazione (pozioni ed
      // effetti auto-applicati, es. bere un elisir). Struttura diversa dai
      // messaggi "damage-roll": fonte/oggetto in pf2e.origin, bersaglio in
      // pf2e.appliedDamage.uuid, con isHealing esplicito — niente euristiche.
      if (ctxType === "damage-taken") {
        const applied = pf2e.appliedDamage;
        if (!applied) return;

        const originActorUuid = pf2e.origin?.actor ?? applied.uuid;
        const attackerActor   = originActorUuid ? (fromUuidSync?.(originActorUuid) ?? game.actors.get(originActorUuid)) : null;
        if (!attackerActor || !this._isTrackedActor(attackerActor)) return;

        const originItem = pf2e.origin?.uuid ? fromUuidSync?.(pf2e.origin.uuid) : null;
        const itemName    = originItem?.name ?? null;

        const targetActor = applied.uuid ? (fromUuidSync?.(applied.uuid) ?? game.actors.get(applied.uuid)) : null;
        const isHeal = applied.isHealing === true;

        // Le guarigioni auto-applicate (pozioni, elisir) applicano l'HP
        // PRIMA di creare questo messaggio di log — updateActor è già
        // passato e ha bufferizzato il delta in _pendingHeals in attesa di
        // sapere chi/cosa l'ha curata. Consumiamolo ora, retroattivamente.
        if (isHeal && targetActor && this._pendingHeals.has(targetActor.id)) {
          const buf = this._pendingHeals.get(targetActor.id);
          clearTimeout(buf.timer);
          this._pendingHeals.delete(targetActor.id);

          const current = game.settings.get(MODULE_ID, S_CURRENT);
          if (current?.combatId) {
            const trackHealingDone = game.settings.get(MODULE_ID, "trackHealingDone");
            const healEventId = this._acc(
              current, attackerActor.id, attackerActor.name, "healingDone", buf.delta, itemName,
              { trackTotal: trackHealingDone, actorType: attackerActor.type }
            );
            // Stessa cautela della sezione updateActor: chiave per token, non per actor.id, per non
            // collidere con altri token slegati dello stesso Actor.
            this._lastEvent.set(targetActor.token?.id ?? targetActor.id, {
              type: "heal",
              targetId: targetActor.id,
              attackerId: attackerActor.id,
              amount: buf.delta,
              healEventId
            });
            game.settings.set(MODULE_ID, S_CURRENT, current);
          }
          return;
        }

        // Altrimenti il messaggio è arrivato PRIMA dell'update (comportamento
        // "normale", come per gli attacchi): registra un pending come al solito.
        const entry = {
          attacker: { id: attackerActor.id, name: attackerActor.name },
          itemName,
          isHeal,
          ts: Date.now()
        };

        if (targetActor) {
          this._pending.set(targetActor.id, entry);
        } else {
          this._pending.set(`broadcast:${attackerActor.id}`, entry);
        }

        this._pruneStale();
        return;
      }

      if (!ctx || !["damage-roll", "spell-cast"].includes(ctxType)) {
        if (ctxType && ctxType !== "damage-roll") return;
      }

      // Alcuni cast (es. Force Barrage lanciato tramite una macro custom che crea il tiro di danno
      // "a mano" con DamageRoll.toMessage(), fuori dal normale flusso di PF2e) generano un messaggio
      // con flags.pf2e completamente vuoto — niente context, niente origin. L'unica traccia rimasta
      // di chi ha lanciato l'incantesimo è message.speaker (un campo di Foundry, non di PF2e, sempre
      // popolato da ChatMessage.getSpeaker()). Confermato via debug live: il messaggio col totale del
      // danno aveva speaker.actor = l'incantatrice, mentre flags.pf2e = {}. I successivi "damage-taken"
      // non hanno MAI un attaccante utilizzabile in questi casi (né in origin né in speaker, che lì
      // punta al bersaglio) — vanno agganciati tramite il broadcast registrato qui.
      // Diagnosticato da un utente che segnalava "0 statistiche tracciate" per Force Barrage.
      const attackerUuid = ctx?.actor ?? pf2e.origin?.actor ?? message.speaker?.actor ?? null;
      if (!attackerUuid) return;
      const attackerActor = fromUuidSync?.(attackerUuid) ?? game.actors.get(attackerUuid);
      if (!attackerActor) return;

      // Anche se l'attaccante non è tracciato (npc non alleato), riserviamo comunque lo slot per il
      // suo bersaglio: se non lo facessimo, il successivo updateActor di quel bersaglio non troverebbe
      // nulla in _pending e finirebbe per aggredire _findBroadcast(), agganciando per errore il danno
      // a un broadcast lasciato aperto da un giocatore — bug segnalato da un utente.
      // Con attacker: null il colpo "occupa" il proprio evento senza essere contabilizzato a nessuno.
      // Un NPC alleato tracciato (vedi _isTrackedActor) conta invece a tutti gli effetti.
      const isTrackableAttacker = this._isTrackedActor(attackerActor);

      const itemName = pf2e.origin?.name ?? message.item?.name ?? null;

      const isHeal = this._messageIsHeal(message);

      const targetUuid = pf2e.target?.actor ?? null;
      const targetActor = targetUuid ? (fromUuidSync?.(targetUuid) ?? game.actors.get(targetUuid)) : null;

      const entry = {
        attacker: isTrackableAttacker ? { id: attackerActor.id, name: attackerActor.name, type: attackerActor.type } : null,
        itemName,
        isHeal,
        ts: Date.now()
      };

      if (targetActor) {
        this._pending.set(targetActor.id, entry);
      } else if (isTrackableAttacker) {
        // Il fallback "broadcast" (nessun bersaglio esplicito nel messaggio, tipico di AoE su template)
        // resta riservato ai soli attaccanti tracciabili: non ha senso lasciare in giro un broadcast
        // per un attaccante di cui comunque non contabilizziamo nulla, e così facendo evitiamo anche di
        // creare nuove finestre di ambiguità.
        this._pending.set(`broadcast:${attackerActor.id}`, entry);
      }

      this._pruneStale();
    });

    Hooks.on("updateActor", (actor, changes, options, userId) => {
      if (!isWriterGM() || !game.combat?.active) return;
      const newHP = changes?.system?.attributes?.hp?.value;
      if (newHP === undefined) return;
      const current = game.settings.get(MODULE_ID, S_CURRENT);
      if (!current?.combatId) return;

      const tokenKey = actor.token?.id ?? actor.id;
      const priorHP = this._hpSnapshot[tokenKey];
      delete this._hpSnapshot[tokenKey];
      if (priorHP === undefined || priorHP === newHP) return;

      const delta = newHP - priorHP;

      // ── Undo del danno/cura (freccina "revert" sulla chat card) — PF2e
      // marca esplicitamente questo update con options.damageUndo. Non è un
      // nuovo evento: bisogna annullare l'ultimo evento contabilizzato per
      // questo attore, non trattarlo come un danno/cura nuovo (altrimenti
      // le stat raddoppierebbero l'errore invece di correggerlo).
      if (options?.damageUndo === true) {
        // Chiavato per token (tokenKey), non per actor.id: due token slegati che condividono lo
        // stesso Actor di base (es. due mostri identici copia-incollati) avrebbero altrimenti
        // sovrascritto a vicenda "l'ultimo evento da annullare", facendo sì che l'undo su un token
        // annullasse per errore le stat dell'altro. Bug scoperto testando due Giant Centipede.
        const evt = this._lastEvent.get(tokenKey);
        if (evt) {
          this._lastEvent.delete(tokenKey);
          if (evt.type === "damage") {
            if (current.characters?.[evt.targetId]) {
              current.characters[evt.targetId].damageTaken =
                Math.max(0, (current.characters[evt.targetId].damageTaken ?? 0) - evt.amount);
            }
            if (evt.attackerId && current.characters?.[evt.attackerId]) {
              const attackerChar = current.characters[evt.attackerId];
              attackerChar.damageDealt = Math.max(0, (attackerChar.damageDealt ?? 0) - evt.amount);

              // Rimuovi ESATTAMENTE quel colpo dallo storico e ricalcola il
              // vero massimo residuo (non semplicemente "lascia il vecchio
              // massimo" — se era proprio quello annullato, deve riemergere
              // il secondo più alto).
              if (evt.hitEventId && attackerChar.hitHistory) {
                attackerChar.hitHistory = attackerChar.hitHistory.filter(h => h.id !== evt.hitEventId);
                this._recomputeMaxHit(attackerChar);
              }

              // Se quel colpo era anche membro di un aggregato AoE ("conta
              // come un solo colpo"), scorporalo: sottrai il suo importo
              // dall'aggregato invece di lasciarlo intatto.
              if (evt.hitEventId) {
                this._undoAoeMembership(current, evt.attackerId, evt.hitEventId, evt.amount);
              }

              if (evt.killed) {
                attackerChar.kills = Math.max(0, (attackerChar.kills ?? 0) - 1);
              }
            }

            if (evt.defeatedEntryId && current.defeated) {
              current.defeated = current.defeated.filter(d => d.eventId !== evt.defeatedEntryId);
            }
          } else if (evt.type === "heal") {
            if (evt.attackerId && current.characters?.[evt.attackerId]) {
              const healerChar = current.characters[evt.attackerId];
              healerChar.healingDone = Math.max(0, (healerChar.healingDone ?? 0) - evt.amount);

              if (evt.healEventId && healerChar.healHistory) {
                healerChar.healHistory = healerChar.healHistory.filter(h => h.id !== evt.healEventId);
                this._recomputeMaxHeal(healerChar);
              }
            }
          }
          // Nota residua: il massimo per singola abilità nella tab Abilities
          // (char.abilities[source].maxHit) non viene ricalcolato sull'undo —
          // è un dettaglio secondario della UI, non del punteggio principale.
          game.settings.set(MODULE_ID, S_CURRENT, current);
        }
        return;
      }

      const isBroadcast = !this._pending.has(actor.id);
      const pending = this._pending.get(actor.id) ?? this._findBroadcast();

      if (delta < 0) {
        const dmgApplied = Math.abs(delta);

        // Un NPC alleato tracciato subisce danno/downed esattamente come un PG. Un NPC nemico (non
        // tracciato) invece no: il suo "danno subito" finisce solo nella lista current.defeated più sotto.
        const targetIsTrackedAlly = actor.type === "npc" && this._isTrackedActor(actor);

        if (actor.type === "character" || targetIsTrackedAlly) {
          if (game.settings.get(MODULE_ID, "trackDamageTaken"))
            this._acc(current, actor.id, actor.name, "damageTaken", dmgApplied, null, { actorType: actor.type });

          if (game.settings.get(MODULE_ID, "trackTimesDowned") && newHP <= 0 && priorHP > 0)
            this._acc(current, actor.id, actor.name, "timesDowned", 1, null, { actorType: actor.type });
        }

        let hitEventId      = null;
        let killed          = false;
        let defeatedEntryId = null;

        // Un nemico è "sconfitto" solo se non è un NPC alleato tracciato — altrimenti un alleato
        // abbattuto dai nemici finirebbe erroneamente contato come una uccisione del party.
        const isDefeatableEnemy = actor.type === "npc" && !targetIsTrackedAlly;

        if (pending && pending.attacker) {
          if (game.settings.get(MODULE_ID, "trackDamageDealt")) {
            hitEventId = this._acc(current, pending.attacker.id, pending.attacker.name, "damageDealt", dmgApplied, pending.itemName, { actorType: pending.attacker.type });
          }

          // AoE big-hit buffering: sum damage across all targets before comparing to maxSingleHit
          if (isBroadcast && game.settings.get(MODULE_ID, "aoeCountsAsOne")) {
            this._bufferAoeHit(pending.attacker, dmgApplied, pending.itemName, hitEventId);
          }

          if (game.settings.get(MODULE_ID, "trackKills") && isDefeatableEnemy && newHP <= 0 && priorHP > 0) {
            this._accKill(current, pending.attacker.id, pending.attacker.name, actor.name, pending.attacker.type);
            killed = true;
          }
        }

        if (isDefeatableEnemy && newHP <= 0 && priorHP > 0) {
          if (!current.defeated) current.defeated = [];
          const killedBy = pending?.attacker?.id ?? null;
          const defeatedId = actor.token?.id ?? actor.id;
          if (!current.defeated.some(d => d.id === defeatedId && d.killedBy === killedBy)) {
            defeatedEntryId = foundry.utils.randomID();
            current.defeated.push({ name: actor.name, id: defeatedId, killedBy, eventId: defeatedEntryId });
          }
        }

        this._lastEvent.set(tokenKey, {
          type: "damage",
          targetId: actor.id,
          attackerId: pending?.attacker?.id ?? null,
          amount: dmgApplied,
          hitEventId,
          killed,
          defeatedEntryId
        });

        if (this._pending.has(actor.id)) this._pending.delete(actor.id);

      } else {
        const healApplied = delta; 

        if (pending?.isHeal && pending.attacker) {
          const trackHealingDone = game.settings.get(MODULE_ID, "trackHealingDone");
          const healEventId = this._acc(
            current, pending.attacker.id, pending.attacker.name, "healingDone", healApplied, pending.itemName,
            { trackTotal: trackHealingDone, actorType: pending.attacker.type }
          );

          this._lastEvent.set(tokenKey, {
            type: "heal",
            targetId: actor.id,
            attackerId: pending.attacker.id,
            amount: healApplied,
            healEventId
          });

          if (this._pending.has(actor.id)) this._pending.delete(actor.id);
        } else if (actor.type === "character" || this._isTrackedActor(actor)) {
          // Nessun attaccante ancora noto: probabile guarigione auto-applicata
          // (pozione/elisir) il cui messaggio "damage-taken" arriva DOPO questo
          // updateActor invece che prima. Bufferizziamo il delta in attesa che
          // il messaggio arrivi e lo attribuisca retroattivamente.
          const key = actor.id;
          const prevBuf = this._pendingHeals.get(key);
          if (prevBuf?.timer) clearTimeout(prevBuf.timer);
          const timer = setTimeout(() => this._pendingHeals.delete(key), 5000);
          this._pendingHeals.set(key, { delta: healApplied, ts: Date.now(), timer });
        }
      }

      game.settings.set(MODULE_ID, S_CURRENT, current);
    });
  }

  _messageIsHeal(message) {
    const pf2e = message.flags?.pf2e ?? {};

    const opts = pf2e.context?.options ?? [];
    if (opts.includes?.("action:heal") || opts.some?.(o => o.includes("healing"))) return true;

    const itemType = pf2e.origin?.type ?? "";
    if (itemType === "heal-action") return true;

    for (const roll of (message.rolls ?? [])) {
      try {
        const formula = typeof roll === "string" ? roll : (roll.formula ?? roll._formula ?? "");
        if (formula.toLowerCase().includes("[healing]")) return true;
      } catch {  }
    }

    return false;
  }

  _findBroadcast() {
    const now = Date.now();
    for (const [key, entry] of this._pending) {
      if (!key.startsWith("broadcast:")) continue;
      if (now - entry.ts <= BROADCAST_TTL_MS) {
        // Finestra scorrevole: ogni volta che il broadcast viene effettivamente usato per
        // agganciare un colpo, il timer si rinnova. In pratica, un incantesimo il cui danno
        // viene applicato ai vari bersagli uno alla volta (click "Applica danno" su ogni card,
        // magari con qualche secondo di pausa fra un click e l'altro) resta valido finché la
        // sequenza di applicazioni continua, invece di scadere dopo un tempo fisso dal cast
        // anche se il GM sta ancora applicando danno legittimo dello stesso incantesimo.
        entry.ts = now;
        return entry;
      }
    }
    return null;
  }

  _pruneStale() {
    const cut = Date.now() - TTL_MS;
    for (const [k, v] of this._pending) if (v.ts < cut) this._pending.delete(k);
  }

  // hitEventId (opzionale): l'id dell'entry già inserita in hitHistory per
  // QUESTO singolo colpo verso UN bersaglio dell'AoE — viene ricordato come
  // "membro" dell'aggregato, così se quel colpo specifico viene annullato in
  // seguito (options.damageUndo) possiamo sottrarlo dall'aggregato invece di
  // lasciarlo intatto o buttarlo via del tutto.
  _bufferAoeHit(attacker, amount, itemName, hitEventId = null) {
    const key = attacker.id;
    if (this._aoeBuffer.has(key)) {
      const buf = this._aoeBuffer.get(key);
      buf.total += amount;
      if (hitEventId) buf.memberEventIds.push(hitEventId);
      clearTimeout(buf.timer);
    } else {
      this._aoeBuffer.set(key, {
        total: amount, itemName, round: game.combat?.round ?? null,
        memberEventIds: hitEventId ? [hitEventId] : []
      });
    }
    const buf = this._aoeBuffer.get(key);
    buf.timer = setTimeout(() => {
      this._aoeBuffer.delete(key);
      const cur = game.settings.get(MODULE_ID, S_CURRENT);
      const char = cur?.characters?.[key];
      if (!char) return;
      const floored = Math.floor(buf.total);
      if (floored <= 0) return; // tutti i colpi membri sono stati annullati prima che il buffer scadesse

      // L'aggregato entra in hitHistory come un colpo normale (marcato
      // isAoe) invece di scrivere direttamente maxSingleHit — così compete
      // ad armi pari con gli altri colpi nel ricalcolo, ed è annullabile.
      if (!char.hitHistory) char.hitHistory = [];
      char.hitHistory.push({
        id: foundry.utils.randomID(),
        amount: floored,
        source: buf.itemName ?? "",
        round: buf.round,
        isAoe: true,
        memberEventIds: buf.memberEventIds ?? []
      });
      this._recomputeMaxHit(char);
      game.settings.set(MODULE_ID, S_CURRENT, cur);
    }, 250);
  }

  // Se il colpo annullato (hitEventId) faceva parte di un aggregato AoE —
  // già "consolidato" in hitHistory oppure ancora "in volo" nel buffer dei
  // 250ms — lo scorpora: sottrae il suo importo, lo toglie dai membri, e se
  // l'aggregato resta vuoto o a zero lo elimina del tutto.
  _undoAoeMembership(current, attackerId, hitEventId, amount) {
    if (!attackerId || !hitEventId) return;

    const char = current.characters?.[attackerId];
    if (char?.hitHistory) {
      const agg = char.hitHistory.find(h => h.isAoe && h.memberEventIds?.includes(hitEventId));
      if (agg) {
        agg.amount = Math.max(0, agg.amount - amount);
        agg.memberEventIds = agg.memberEventIds.filter(id => id !== hitEventId);
        if (agg.memberEventIds.length === 0 || agg.amount <= 0) {
          char.hitHistory = char.hitHistory.filter(h => h.id !== agg.id);
        }
        this._recomputeMaxHit(char);
      }
    }

    const buf = this._aoeBuffer.get(attackerId);
    if (buf?.memberEventIds?.includes(hitEventId)) {
      buf.total -= amount;
      buf.memberEventIds = buf.memberEventIds.filter(id => id !== hitEventId);
      if (buf.memberEventIds.length === 0 || buf.total <= 0) {
        clearTimeout(buf.timer);
        this._aoeBuffer.delete(attackerId);
      }
    }
  }

  // Ritorna l'eventId dell'eventuale colpo/cura registrato in hitHistory/
  // healHistory (undefined se il campo non ne tiene uno) — serve a
  // _lastEvent per poter rimuovere ESATTAMENTE quella voce in caso di undo,
  // invece di limitarsi a decrementare un totale cumulativo.
  // opts.trackTotal (default true): se false, aggiorna comunque lo storico
  // (hitHistory/healHistory) e il conseguente massimo, ma NON somma
  // l'importo al totale cumulativo — serve a preservare il comportamento
  // storico per cui il "colpo/cura massima" viene tracciato a prescindere
  // dall'impostazione che abilita/disabilita il totale cumulativo.
  _acc(current, actorId, actorName, field, amount, source = null, opts = {}) {
    const { trackTotal = true, actorType = "character" } = opts;
    if (!current.characters) current.characters = {};
    if (!current.characters[actorId])
      current.characters[actorId] = {
        id: actorId, name: actorName, type: actorType,
        damageDealt: 0, damageTaken: 0, healingDone: 0,
        kills: 0, maxSingleHit: 0, maxSingleHitSource: "", maxSingleHitRound: null,
        maxSingleHeal: 0, maxSingleHealSource: "", timesDowned: 0,
        hitHistory: [], healHistory: []
      };
    const char = current.characters[actorId];
    if (trackTotal) {
      char[field] = Math.floor((char[field] ?? 0) + amount);
    }
    char.name   = actorName;
    char.id     = actorId;
    if (!char.type) char.type = actorType;

    let eventId;

    if (field === "damageDealt") {
      const floored = Math.floor(amount);
      eventId = foundry.utils.randomID();
      if (!char.hitHistory) char.hitHistory = [];
      char.hitHistory.push({ id: eventId, amount: floored, source: source ?? "", round: game.combat?.round ?? null });
      this._recomputeMaxHit(char);

      if (source) {
        if (!char.abilities) char.abilities = {};
        if (!char.abilities[source]) char.abilities[source] = { damageDealt: 0, hits: 0, maxHit: 0 };
        const ab = char.abilities[source];
        ab.damageDealt += floored;
        ab.hits++;
        ab.maxHit = Math.max(ab.maxHit, floored);
      }
    }

    if (field === "healingDone" && amount > 0) {
      const floored = Math.floor(amount);
      eventId = foundry.utils.randomID();
      if (!char.healHistory) char.healHistory = [];
      char.healHistory.push({ id: eventId, amount: floored, source: source ?? "" });
      this._recomputeMaxHeal(char);
    }

    return eventId;
  }

  // Ricalcola maxSingleHit dal solo hitHistory rimasto (dopo un undo, per
  // esempio) — non un semplice confronto col valore corrente, altrimenti il
  // "secondo colpo più alto" non riemergerebbe mai quando il più alto viene
  // rimosso.
  _recomputeMaxHit(char) {
    if (!char.hitHistory?.length) {
      char.maxSingleHit = 0; char.maxSingleHitSource = ""; char.maxSingleHitRound = null;
      return;
    }
    const best = char.hitHistory.reduce((a, b) => (b.amount > a.amount ? b : a));
    char.maxSingleHit       = best.amount;
    char.maxSingleHitSource = best.source ?? "";
    char.maxSingleHitRound  = best.round ?? null;
  }

  _recomputeMaxHeal(char) {
    if (!char.healHistory?.length) {
      char.maxSingleHeal = 0; char.maxSingleHealSource = "";
      return;
    }
    const best = char.healHistory.reduce((a, b) => (b.amount > a.amount ? b : a));
    char.maxSingleHeal       = best.amount;
    char.maxSingleHealSource = best.source ?? "";
  }

  _accKill(current, actorId, actorName, victimName, actorType = "character") {
    if (!current.characters) current.characters = {};
    if (!current.characters[actorId])
      current.characters[actorId] = {
        id: actorId, name: actorName, type: actorType,
        damageDealt: 0, damageTaken: 0, healingDone: 0,
        kills: 0, maxSingleHit: 0,
        hitHistory: [], healHistory: []
      };
    if (!current.characters[actorId].type) current.characters[actorId].type = actorType;
    current.characters[actorId].kills = (current.characters[actorId].kills ?? 0) + 1;
    console.log(`Combat Stats Extended | Kill: ${actorName} → ${victimName}`);
  }

  _resetCurrent(combatId, fightName) {
    game.settings.set(MODULE_ID, S_CURRENT, { combatId, fightName, characters: {}, defeated: [] });
  }

  async _finaliseAndSave(combat, fightName) {
    const mitigationEvents = await this.mitigation.getEvents(combat.id);
    const supportEvents = this.support.enabled ? await this.support.getEvents(combat.id) : {};
    const mitigationChars = mergeMitigation(game.settings.get(MODULE_ID, S_CURRENT)?.characters, mitigationEvents);
    const current = game.settings.get(MODULE_ID, S_CURRENT);
    const history = game.settings.get(MODULE_ID, S_HISTORY) ?? [];
    const record  = {
      id:         foundry.utils.randomID(),
      date:       new Date().toISOString(),
      name:       fightName || combat.name || `Fight #${history.length + 1}`,
      characters: this.support.enabled ? mergeSupport(mitigationChars,supportEvents) : mitigationChars,
      supportSchema: this.support.enabled ? 1 : null,
      supportEvents,
      mitigationSchema: 2,
      mitigationEvents,
      defeated:   current.defeated   ?? []
    };
    history.push(record);
    await game.settings.set(MODULE_ID, S_HISTORY, history);
    await game.settings.set(MODULE_ID, S_CURRENT, {});
    await this.mitigation.clearCombat(combat.id);
    if (this.support.enabled) await this.support.clearCombat(combat.id);
    console.log(`Combat Stats Extended | Saved: ${record.name}`);
    SummaryApp.openOnce(record);
  }
}