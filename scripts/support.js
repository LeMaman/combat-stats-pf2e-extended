/** Optional Modifiers Matter 1.16.9 adapter. No changes to roll mechanics. */
import { MODULE_ID, isWriterGM, METRICS as MITIGATION_METRICS } from "./mitigation.js";

export const SUPPORT_LEDGER = "supportLedger";
export const SUPPORT_METRICS = [
  "supportCredits", "essentialCredits", "sharedCredits", "selfCredits",
  "hitsEnabled", "critsEnabled", "hitsPrevented", "critsPrevented",
  "critFailsPrevented", "enemyCritFailsEnabled", "savesImproved",
  "enemySavesWorsened", "checksImproved", "enemyChecksWorsened"
];
export const SUPPORT_LABELS = [
  "Support Credits", "Essential", "Shared", "Self", "Hits Enabled", "Crits Enabled",
  "Hits Prevented", "Crits Prevented", "Crit Fails Prevented", "Enemy Crit Fails Enabled",
  "Saves Improved", "Enemy Saves Worsened", "Checks Improved", "Enemy Checks Worsened"
];
const UNATTRIBUTED = {id:"__cse_unattributed__",name:"Unattributed",type:"unattributed"};
const FLAG = "conditionOrigin";
const meta = message => message?.flags?.[MODULE_ID]?.support;
const nonce = message => message?.flags?.[MODULE_ID]?.supportNonce;
const ctx = message => message?.flags?.pf2e?.context;
const ref = a => a?.uuid ? {uuid:a.uuid,id:a.id,name:a.name,type:a.type} : null;
const getDoc = uuid => { try {return uuid ? globalThis.fromUuidSync?.(uuid) : null;} catch {return null;} };
const getActor = uuid => {const d=getDoc(uuid);return d?.documentName==="Actor" || d?.system?.attributes?.hp ? d : d?.actor ?? null;};
const clean = s => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
const isOffGuard = (m,item) => {
  const label = clean(m.name);
  const slug = clean(item?.slug ?? item?.system?.slug);
  const localized = clean(globalThis.game?.i18n?.localize?.("PF2E.condition.off-guard.name"));
  return [label,slug].some(v => /\b(off guard|flat footed|flanking)\b/.test(v))
    || (!!localized && !localized.includes("pf2e") && label.includes(localized));
};

export function resolveModifierSource(m) {
  const item = getDoc(m.sourceUuid);
  if (isOffGuard(m,item)) return {excluded:true};
  if (!item) return {uuid:null,source:null};
  const origin = item.system?.context?.origin?.actor;
  if (typeof origin === "string" && origin) return {uuid:origin,source:item.name};
  if (item.type === "condition") {
    const recorded = item.flags?.[MODULE_ID]?.[FLAG];
    return {uuid:recorded?.actorUuid ?? null,source:item.name};
  }
  if (item.actor && !["effect","affliction"].includes(item.type))
    return {uuid:item.actor.uuid,source:item.name};
  return {uuid:null,source:item.name};
}

/** Four PF2e degrees; natural 1/20 modifies the degree by one step. */
export const degree = (delta,natural) => Math.max(0,Math.min(3,
  (delta >= 10 ? 3 : delta >= 0 ? 2 : delta <= -10 ? 0 : 1) + (natural === 20 ? 1 : natural === 1 ? -1 : 0)));
const DEGREES=["criticalFailure","failure","success","criticalSuccess"];
function checkNumbers(message) {
  const c=ctx(message), roll=message.rolls?.[0];
  const opts=c?.contextualOptions?.postRoll ?? [];
  const optionNumber=prefix=>{
    const v=opts.find(o=>typeof o==="string" && o.startsWith(prefix));
    return v ? Number(v.slice(prefix.length)) : NaN;
  };
  const delta=optionNumber("check:total:delta:");
  const natural=optionNumber("check:total:natural:");
  const total=roll?.total, dc=c?.dc?.value;
  const d=Number.isFinite(delta)?delta: Number.isFinite(total)&&Number.isFinite(dc)?total-dc:NaN;
  const n=Number.isFinite(natural)?natural:roll?.terms?.[0]?.total;
  const out=DEGREES.indexOf(c?.outcome);
  if (!Number.isFinite(d)||!Number.isInteger(n)||n<1||n>20||out<0||degree(d,n)!==out) return null;
  // MM itself does not implement all PF2e degree adjustments.
  if (Object.keys(c.dosAdjustments ?? {}).length || (c.unadjustedOutcome && c.unadjustedOutcome!==c.outcome)) return null;
  return {delta:d,natural:n,outcome:out};
}
const kind = type => {
  if (["attack-roll","spell-attack-roll"].includes(type)) return "attack";
  if (type==="saving-throw") return "save";
  if (["skill-check","perception-check","check"].includes(type)) return "check";
  return null;
};
function categories(actual,without,ally,type) {
  if (type==="save") return [ally?"savesImproved":"enemySavesWorsened"];
  if (type==="check") return [ally?"checksImproved":"enemyChecksWorsened"];
  const out=[];
  if (ally) {
    if (actual>=2&&without<2) out.push("hitsEnabled");
    if (actual===3&&without<3) out.push("critsEnabled");
    if (actual>=1&&without===0&&actual<2) out.push("critFailsPrevented");
  } else {
    if (without>=2&&actual<2) out.push("hitsPrevented");
    if (without===3&&actual<3) out.push("critsPrevented");
    if (without===1&&actual===0) out.push("enemyCritFailsEnabled");
  }
  return out;
}

/** Snapshot verified MM output at roll time, before effects/conditions disappear. */
export function assessSupport(event,isTrackedActor) {
  const {chatMessage:message,significantModifiers:mods,rollingActor,actorWithDc,targetedToken}=event ?? {};
  const c=ctx(message), k=kind(c?.type);
  if (!message || !k || c.isReroll || !Array.isArray(mods)) return null;
  // MM's actor lookup may return the base actor for an unlinked token.
  const roller=getActor(c.origin?.token) ?? getActor(c.origin?.actor) ?? message.actor ?? rollingActor;
  const dcActor=actorWithDc ?? targetedToken?.actor ?? null;
  if (!roller) return null;
  const ally=isTrackedActor(roller);
  // Accept enemies only with opposition or an explicit enemy vs tracked ally.
  const enemy=!ally && (roller.alliance==="opposition" ||
    (dcActor && isTrackedActor(dcActor) && (c.options??[]).includes("target:enemy")));
  if (!ally&&!enemy) return null;
  // Avoid counting PvP/friendly attacks as party support.
  if (k==="attack" && dcActor && ally && isTrackedActor(dcActor)) return null;
  const numbers=checkNumbers(message);
  if (!numbers) return null;
  const {delta,natural,outcome}=numbers;
  const grouped=new Map();
  for (const m of mods) {
    if (!["ESSENTIAL","HELPFUL","HARMFUL","DETRIMENTAL"].includes(m?.significance)
      || !["roll","dc"].includes(m.appliedTo) || !Number.isFinite(m.value)) continue;
    const shift=m.appliedTo==="roll"?m.value:-m.value;
    if (ally?shift<=0:shift>=0) continue;
    const source=resolveModifierSource(m);
    if (source.excluded) continue;
    const provider=getActor(source.uuid);
    if (provider&&!isTrackedActor(provider)) continue;
    const p=ref(provider);
    const id=p?.id??UNATTRIBUTED.id;
    const group=grouped.get(id)??{provider:p,shift:0,modifiers:[]};
    group.shift+=shift;
    group.modifiers.push({name:m.name,sourceUuid:m.sourceUuid??null,source:source.source,
      appliedTo:m.appliedTo,value:m.value,significance:m.significance});
    grouped.set(id,group);
  }
  if (!grouped.size) return null;
  const collectivelyWithout=degree(delta-[...grouped.values()].reduce((s,g)=>s+g.shift,0),natural);
  if (ally?collectivelyWithout>=outcome:collectivelyWithout<=outcome) return null;
  const credits=[];
  for (const g of grouped.values()) {
    const without=degree(delta-g.shift,natural);
    const essential=ally?without<outcome:without>outcome;
    const effectiveWithout=essential?without:collectivelyWithout;
    const metrics=categories(outcome,effectiveWithout,ally,k);
    if (!metrics.length) continue;
    credits.push({provider:g.provider,essential,self:!!g.provider && g.modifiers.every(m=>g.provider.uuid===(m.appliedTo==="roll"?roller.uuid:dcActor?.uuid)),
      categories:metrics,without:DEGREES[effectiveWithout],modifiers:g.modifiers});
  }
  if (!credits.length) return null;
  return {schema:1,type:c.type,outcome:c.outcome,delta,natural,roller:ref(roller),
    target:ref(dcActor),ally,credits};
}
export function mergeSupport(characters,events) {
  const result=structuredClone(characters??{});
  for (const c of Object.values(result)) for (const m of SUPPORT_METRICS) c[m]=0;
  for (const ev of Object.values(events??{})) {
    if (ev.undone) continue;
    for (const credit of ev.credits??[]) {
      const p=credit.provider??UNATTRIBUTED;
      const c=result[p.id]??={id:p.id,name:p.name,type:p.type,damageDealt:0,damageTaken:0,
        healingDone:0,kills:0,maxSingleHit:0,maxSingleHeal:0,timesDowned:0,
        hitHistory:[],healHistory:[],...Object.fromEntries(MITIGATION_METRICS.map(m=>[m,0]))};
      for (const m of SUPPORT_METRICS) c[m]??=0;
      c.supportCredits++;
      c[credit.essential?"essentialCredits":"sharedCredits"]++;
      if (credit.self) c.selfCredits++;
      for (const key of new Set(credit.categories??[]))
        if (SUPPORT_METRICS.includes(key)) c[key]++;
    }
  }
  return result;
}

/** Read condition drops at DOM capture time, before PF2e consumes dropCanvasData. */
export class ConditionOrigins {
  constructor(){this.drag=null;this.pending=null;}
  start(event) {
    this.drag=null;this.pending=null;
    const link=event.target?.closest?.(".content-link[data-uuid]");
    const card=link?.closest?.("[data-message-id]");
    const message=game.messages?.get(card?.dataset.messageId);
    const origin=message?.flags?.pf2e?.origin;
    if (!link||!origin?.actor||!origin?.uuid) return;
    const uuid=link.dataset.uuid;
    const doc=getDoc(uuid);
    if (doc?.type!=="condition" && !uuid?.includes("pf2e.conditionitems")) return;
    this.drag={uuid,slug:doc?.system?.slug??doc?.slug??null,actorUuid:origin.actor,
      itemUuid:origin.uuid,messageId:message.id,started:Date.now()};
  }
  dropTarget(event) {
    const view=globalThis.canvas?.app?.canvas??globalThis.canvas?.app?.view??document.querySelector("#board");
    if (view && (event.target===view || event.target?.closest?.("#board")===view)) {
      let p;
      try {
        p=canvas.canvasCoordinatesFromClient?.({x:event.clientX,y:event.clientY});
        if (!p || !Number.isFinite(p.x)||!Number.isFinite(p.y)) {
          const rect=view.getBoundingClientRect();
          p=canvas.stage.worldTransform.applyInverse(new PIXI.Point(event.clientX-rect.left,event.clientY-rect.top));
        }
        const candidates=[...canvas.tokens.quadtree.getObjects(new PIXI.Rectangle(p.x,p.y)).values()]
          .sort((a,b)=>b.document.elevation-a.document.elevation||b.document.sort-a.document.sort);
        return candidates.find(t=>t.visible)?.actor?.uuid??null;
      } catch {return null;}
    }
    // Actor sheet drop: only a resolved Actor ID is accepted.
    const actorId=event.target?.closest?.("[data-actor-id]")?.dataset.actorId;
    return game.actors?.get(actorId)?.uuid??null;
  }
  drop(event) {
    this.pending=null;
    const drag=this.drag;this.drag=null;
    if (!drag||Date.now()-drag.started>60000) return;
    try {
      const data=JSON.parse(event.dataTransfer?.getData("text/plain")||"null");
      if (data?.type!=="Item"||data.uuid!==drag.uuid) return;
      const targetUuid=this.dropTarget(event);
      if (!targetUuid) return;
      this.pending={...drag,targetUuid,value:Number.isFinite(data.value)?data.value:null,expires:Date.now()+5000};
    } catch {}
  }
  match(item,userId) {
    if (userId&&userId!==game.user.id) return null;
    const p=this.pending;
    if (!p||Date.now()>p.expires||item.type!=="condition"||item.parent?.uuid!==p.targetUuid) return null;
    const source=item._source?._stats?.compendiumSource??item._stats?.compendiumSource;
    if (source!==p.uuid&&(!p.slug||p.slug!==(item.system?.slug??item.slug))) return null;
    this.pending=null;
    return {actorUuid:p.actorUuid,itemUuid:p.itemUuid,messageId:p.messageId,value:p.value};
  }
  onCreate(item,userId) {
    const p=this.match(item,userId);
    if (p) item.updateSource({["flags."+MODULE_ID+"."+FLAG]:p});
  }
  onUpdate(item,changes,userId) {
    if (item.type!=="condition" || (userId&&userId!==game.user.id)) return;
    const value=changes.system?.value?.value??changes["system.value.value"];
    const old=item._source?.system?.value?.value;
    if (!Number.isFinite(value)||!Number.isFinite(old)||value<=old) return;
    const prev=item.flags?.[MODULE_ID]?.[FLAG];
    const p=this.match(item,userId);
    // Existing and additional sources differ: PF2e drag increments values,
    // not a replacement, so a single owner cannot be justified.
    const next=p&&prev?.actorUuid===p.actorUuid?p:null;
    if (prev||p) {
      changes.flags??={};changes.flags[MODULE_ID]??={};
      changes.flags[MODULE_ID][FLAG]=next;
    }
  }
  init() {
    window.addEventListener("dragstart",e=>this.start(e),true);
    window.addEventListener("drop",e=>this.drop(e),true);
    window.addEventListener("dragend",()=>{this.drag=null;},true);
    Hooks.on("preCreateItem",(item,data,opts,userId)=>{
      try {this.onCreate(item,userId);} catch (err) {console.warn("Combat Stats Extended | condition source capture",err);}
    });
    Hooks.on("preUpdateItem",(item,changes,opts,userId)=>{
      try {this.onUpdate(item,changes,userId);} catch (err) {console.warn("Combat Stats Extended | condition source update",err);}
    });
  }
}

export class SupportLedger {
  constructor(isTrackedActor) {
    this.isTrackedActor=isTrackedActor;
    this.queue=Promise.resolve();
    this.pending=new Map();
    this.writing=new Set();
    this.conditions=new ConditionOrigins();
  }
  get enabled(){return game.modules?.get("pf2e-modifiers-matter")?.active===true;}
  enqueue(fn) {
    const next=this.queue.then(fn);
    this.queue=next.catch(err=>console.error("Combat Stats Extended | Support ledger",err));
    return next;
  }
  stamp(message) {
    if (!nonce(message)) message.updateSource({["flags."+MODULE_ID+".supportNonce"]:foundry.utils.randomID()});
    return nonce(message);
  }
  flush(message) {
    const key=nonce(message), record=this.pending.get(key);
    if (!record||!message.id||this.writing.has(key)) return;
    if (meta(message)?.combatId===record.combatId) {this.pending.delete(key);return;}
    this.writing.add(key);
    Promise.resolve().then(()=>message.setFlag(MODULE_ID,"support",record))
      .then(()=>this.pending.delete(key))
      .catch(err=>console.warn("Combat Stats Extended | Support snapshot not persisted",err))
      .finally(()=>this.writing.delete(key));
  }
  receive(event) {
    if (!this.enabled||!game.combat?.active) return;
    const message=event.chatMessage;
    const data=assessSupport(event,this.isTrackedActor);
    if (!data) return;
    const key=this.stamp(message);
    const record={...data,combatId:game.combat.id,round:game.combat.round??null};
    this.pending.set(key,record);
    // MM fires from an async preCreate handler. Stamp immediately and
    // reconcile the persisted chat message as well, without guessing by time.
    const existing=game.messages?.contents?.find(m=>nonce(m)===key);
    if (existing) this.flush(existing);
    else message.updateSource({["flags."+MODULE_ID+".support"]:record});
    const timer=setTimeout(()=>this.pending.delete(key),60000);
    timer?.unref?.();
  }
  accept(message) {
    if (!isWriterGM()) return;
    const data=meta(message);
    if (!game.combat?.active||data?.schema!==1||data.combatId!==game.combat.id||!message.id) return;
    const current=ctx(message);
    if (current?.isReroll||current?.outcome!==data.outcome) return this.remove(message.id,data.combatId);
    const row={...structuredClone(data),messageId:message.id};
    if (!Array.isArray(row.credits)) return;
    row.credits=row.credits.filter(c=>Array.isArray(c.categories)).map(c=>{
      const actor=getActor(c.provider?.uuid);
      return {...c,provider:actor&&this.isTrackedActor(actor)?ref(actor):null,
        categories:c.categories.filter(k=>SUPPORT_METRICS.slice(4).includes(k))};
    }).filter(c=>c.categories.length);
    if (!row.credits.length) return;
    return this.enqueue(async()=>{
      const ledger=structuredClone(game.settings.get(MODULE_ID,SUPPORT_LEDGER)??{});
      const events=ledger[data.combatId]??={};
      if (events[message.id]) return;
      events[message.id]=row;
      await game.settings.set(MODULE_ID,SUPPORT_LEDGER,ledger);
    });
  }
  remove(messageId,combatId=game.combat?.id) {
    if (!isWriterGM()||!combatId) return;
    return this.enqueue(async()=>{
      const ledger=structuredClone(game.settings.get(MODULE_ID,SUPPORT_LEDGER)??{});
      if (!ledger[combatId]?.[messageId]) return;
      ledger[combatId][messageId].undone=true;
      await game.settings.set(MODULE_ID,SUPPORT_LEDGER,ledger);
    });
  }
  init() {
    if (!this.enabled) return;
    this.conditions.init();
    Hooks.on("preCreateChatMessage",message=>{
      if (game.combat?.active&&kind(ctx(message)?.type)&&!ctx(message)?.isReroll) this.stamp(message);
    });
    Hooks.on("modifiersMatter",event=>{
      try {this.receive(event);} catch(err){console.warn("Combat Stats Extended | MM capture",err);}
    });
    Hooks.on("createChatMessage",message=>{this.flush(message);this.accept(message);});
    Hooks.on("updateChatMessage",message=>{if (ctx(message)?.isReroll) this.remove(message.id,meta(message)?.combatId); else this.accept(message);});
    Hooks.on("deleteChatMessage",message=>this.remove(message.id,meta(message)?.combatId));
  }
  async getEvents(combatId=game.combat?.id) {
    if (!isWriterGM()) throw new Error("Active GM only");
    await this.queue;
    return structuredClone(game.settings.get(MODULE_ID,SUPPORT_LEDGER)?.[combatId]??{});
  }
  clearCombat(combatId) {
    return this.enqueue(async()=>{
      const ledger=structuredClone(game.settings.get(MODULE_ID,SUPPORT_LEDGER)??{});
      if (!ledger[combatId]) return;
      delete ledger[combatId];
      await game.settings.set(MODULE_ID,SUPPORT_LEDGER,ledger);
    });
  }
}
