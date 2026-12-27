import test from "node:test";
import assert from "node:assert/strict";
import { extractMitigation, parseShieldStatement, readTempHP, mergeMitigation, MitigationLedger, MODULE_ID, LEDGER_SETTING, tempProvenance, iwrProvenance, readIWR } from "../scripts/mitigation.js";

function localization(partial = "<actor>{actor}</actor> takes {hpDamage} damage, shield absorbs {absorbedDamage} damage.", full = "<actor>{actor}</actor>'s shield absorbs all {absorbedDamage} damage.") {
  const strings = {"PF2E.Actor.ApplyDamage.DamagedForNShield": partial, "PF2E.Actor.ApplyDamage.ShieldAbsorbsAll": full};
  return { has: key => key in strings, format: (key, data) => (strings[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => data[k] ?? "") };
}
const i18n = localization();
const target = { id:"pc", uuid:"Actor.pc", name:"Test Guardian", type:"character", documentName:"Actor", _source:{system:{attributes:{hp:{temp:5,tempsource:"own-feat"}}}}, items:new Map([["own-feat",{id:"own-feat",name:"Own defense",type:"feat",system:{rules:[{key:"TempHP"}]}}]]) };
function message({id="msg", html = "", temp = 0, hp = 0, shield = 0, healing=false, noFlag=false, type="damage-taken"} = {}) {
  return {
    id, actor:target, content:html,
    flags:{pf2e:{
      context:{type},
      appliedDamage: noFlag ? null : {uuid:target.uuid, isHealing:healing, shield:shield ? {id:"item", damage:shield} : null,
        updates:[{path:"system.attributes.hp.value", value:hp},{path:"system.attributes.hp.temp", value:temp}]}
    }},
    updateSource(updates){ for (const [key,val] of Object.entries(updates)) {
      if (key === "flags."+MODULE_ID+".mitigation") (this.flags[MODULE_ID] ??= {}).mitigation=val;
    }}
  };
}

test("only actually consumed temporary HP counts; healing and increases are ignored", () => {
  assert.equal(readTempHP(message({temp:5}).flags.pf2e.appliedDamage),5);
  assert.equal(readTempHP(message({temp:-5}).flags.pf2e.appliedDamage),0);
  assert.equal(readTempHP(message({temp:5,healing:true}).flags.pf2e.appliedDamage),0);
  assert.equal(readTempHP(null),0);
  assert.equal(extractMitigation(message({type:"damage-roll",temp:5}),i18n),null);
});
test("partial Shield Block plus temp HP; shield item damage is not mitigation", () => {
  const m = message({temp:5,hp:17,shield:22,html:"<p><span>Test Guardian</span> takes 22 damage, shield absorbs <b>8</b> damage. Shield takes 22 damage.</p>"});
  assert.deepEqual(extractMitigation(m,i18n), {tempHPAbsorbed:5,shieldBlocked:8,damagePrevented:13,resistancePrevented:0,immunityPrevented:0,iwr:[],unquantifiedBlocks:0});
});
test("full shield block without an appliedDamage flag", () => {
  const m = message({noFlag:true,html:"<p>Test Guardian's shield absorbs all 4 damage.</p>"});
  assert.equal(extractMitigation(m,i18n).damagePrevented,4);
});
test("full block with no numeric value is marked unknown, not guessed", () => {
  const locale = localization(undefined, "{actor}'s shield absorbs all damage!");
  assert.deepEqual(extractMitigation(message({noFlag:true,html:"Test Guardian's shield absorbs all damage!"}),locale), {tempHPAbsorbed:0,shieldBlocked:0,damagePrevented:0,resistancePrevented:0,immunityPrevented:0,iwr:[],unquantifiedBlocks:1});
});
test("different locale can parse actual absorbed value", () => {
  const locale = localization("{actor}: Schild absorbiert {absorbedDamage}; Schaden {hpDamage}.");
  assert.deepEqual(parseShieldStatement("Test Guardian: Schild absorbiert 8; Schaden 22.",locale), {known:8,unknown:false});
});
test("shield HP loss without verified absorption is flagged, never counted as damage prevented", () => {
  assert.deepEqual(extractMitigation(message({shield:22,temp:5,html:"unrecognized text"}),i18n),{tempHPAbsorbed:5,shieldBlocked:0,damagePrevented:5,resistancePrevented:0,immunityPrevented:0,iwr:[],unquantifiedBlocks:1});
});
test("a normal hit or temp HP expiry with no damage message does not count", () => {
  assert.equal(extractMitigation(message({hp:12,html:"Test Guardian takes 12 damage."}),i18n),null);
});
test("source metadata works across client languages", () => {
  const m = message({temp:5,html:"foreign language"});
  m.flags[MODULE_ID] = { mitigation:{schema:1,shieldBlocked:8,unquantifiedBlock:false} };
  assert.equal(extractMitigation(m,i18n).damagePrevented,13);
});
test("merge keeps direct stats, creates defensive-only characters and excludes reversed events", () => {
  const base = {pc:{id:"pc",name:"Test Guardian",damageTaken:17}};
  const e = { actorId:"pc",actorName:"Test Guardian",actorType:"character",tempHPAbsorbed:5,shieldBlocked:8,damagePrevented:13,unquantifiedBlocks:0 };
  const result=mergeMitigation(base,{a:e,b:{...e,undone:true},c:{...e,actorId:"bard",actorName:"Bard"}});
  assert.equal(result.pc.damageTaken,17);
  assert.equal(result.pc.damagePrevented,13);
  assert.equal(result.bard.damagePrevented,13);
  assert.equal(result.bard.damageDealt,0);
  assert.equal(base.pc.damagePrevented,undefined);
});

test("mocked Foundry lifecycle: creator metadata, GM event dedup, precise card reversal and fight isolation", async () => {
  const callbacks = new Map();
  globalThis.Hooks={on:(name,cb)=>callbacks.set(name,cb)};
  const settings=new Map([[LEDGER_SETTING,{}]]);
  globalThis.game={user:{isGM:true,id:"gm"},users:{activeGM:{id:"gm"}},combat:{id:"fight-1",active:true,round:2},i18n,settings:{
    get:(module,key)=>settings.get(key),
    set:async(module,key,value)=>{await new Promise(r=>setTimeout(r,1));settings.set(key,structuredClone(value));}
  }};
  const ledger=new MitigationLedger(a=>a.type==="character");
  ledger.init();
  const hit1=message({id:"one",temp:5,hp:17,shield:22,html:"Test Guardian takes 22 damage, shield absorbs 8 damage."});
  const hit2=message({id:"two",temp:3,hp:5,shield:8,html:"Test Guardian takes 8 damage, shield absorbs 6 damage."});
  callbacks.get("preCreateChatMessage")(hit1);
  assert.equal(hit1.flags[MODULE_ID].mitigation.shieldBlocked,8);
  callbacks.get("createChatMessage")(hit1);
  callbacks.get("createChatMessage")(hit2);
  callbacks.get("createChatMessage")(hit1);
  let events=await ledger.getEvents();
  assert.equal(Object.keys(events).length,2);
  assert.equal(mergeMitigation({},events).pc.damagePrevented,22);
  // Revert the first, not the latest damage card.
  hit1.flags.pf2e.appliedDamage.isReverted=true;
  callbacks.get("updateChatMessage")(hit1);
  callbacks.get("updateChatMessage")(hit1);
  events=await ledger.getEvents();
  assert.equal(mergeMitigation({},events).pc.damagePrevented,9);
  hit2.flags.pf2e.appliedDamage=null;
  callbacks.get("updateChatMessage")(hit2);
  assert.deepEqual(mergeMitigation({},await ledger.getEvents()),{});
  game.combat.id="fight-2";
  const hit3=message({id:"three",temp:4});
  callbacks.get("createChatMessage")(hit3);
  assert.equal(mergeMitigation({},await ledger.getEvents()).pc.damagePrevented,4);
  await ledger.clearCombat("fight-1");
  assert.deepEqual(await ledger.getEvents("fight-1"),{});
  assert.ok(await ledger.undoMessage("three"));
  assert.deepEqual(mergeMitigation({},await ledger.getEvents()),{});
});

test("recap, chart context and spreadsheet export reflect the same mitigation totals", async () => {
  const { SummaryApp } = await import("../scripts/summary.js");
  const record={id:"fight", name:"Test fight", date:"2026-12-27T00:00:00Z",mitigationSchema:2,characters:{
    pc:{id:"pc",type:"character",name:"Test Guardian",damageDealt:10,damageTaken:17,healingDone:0,kills:0,shieldBlocked:8,tempHPAbsorbed:5,resistancePrevented:3,immunityPrevented:7,damagePrevented:23,unquantifiedBlocks:1}
  }};
  let posted, workbook;
  globalThis.game={user:{isGM:true},users:[],actors:{get:()=>null},i18n:{localize:key=>key},settings:{get:(_module,key)=>key==="combatHistory"?[record]:undefined}};
  globalThis.CONST={CHAT_MESSAGE_STYLES:{OTHER:0}};
  globalThis.ChatMessage={create:async data=>{posted=data;}};
  await SummaryApp.postToChat(record);
  assert.match(posted.content,/Shield Block: 8; Temporary HP: 5/);
  assert.match(posted.content,/>23\*</);
  assert.match(posted.content,/1 shield block\(s\) have no verified amount/);
  globalThis.foundry={applications:{api:{ApplicationV2:class {},HandlebarsApplicationMixin:Base=>class extends Base{}}}};
  const { ChartsApp } = await import("../scripts/charts.js");
  const charts=new ChartsApp();
  charts._fightId=record.id;
  const ctx=await charts._prepareContext();
  assert.equal(ctx.grandTotal.damagePrevented,23);
  assert.equal(ctx.fightTotal.shieldBlocked,8);
  assert.equal(ctx.fightChars[0].tempHPAbsorbed,5);
  globalThis.ui={notifications:{info(){},warn(){},error(){}}};
  globalThis.XLSX={utils:{
    book_new:()=>[], aoa_to_sheet:rows=>({rows,"!ref":"A1:J4"}),
    book_append_sheet:(wb,ws,name)=>wb.push({ws,name}),decode_range:()=>({s:{c:0},e:{c:0}}),encode_cell:()=>"A1"
  },write:wb=>{workbook=wb;return new Uint8Array();}};
  globalThis.saveAs=()=>{};
  const {exportToExcel}=await import("../scripts/exporter.js");
  await exportToExcel([record],"test");
  assert.deepEqual(workbook[0].ws.rows[1].slice(-6),[23,8,5,3,7,1]);
  assert.deepEqual(workbook[0].ws.rows[2].slice(-6),[23,8,5,3,7,1]);
  assert.deepEqual(workbook[1].ws.rows[1].slice(-6),[23,8,5,3,7,1]);
});

const caster = {id:"caster",uuid:"Actor.caster",name:"Cleric",type:"character",documentName:"Actor"};
const other = {id:"other",uuid:"Actor.other",name:"Bard",type:"character",documentName:"Actor"};
const effect = (id,name,rule,origin=caster.uuid) => ({id,name,type:"effect",system:{context:{origin:{actor:origin}},rules:[{key:rule}]}});
const makeActor = ({items=[],resistances=[],immunities=[],baseResistances=[],baseImmunities=[],sourceId="temp1"}={}) => ({
  ...target,
  system:{attributes:{resistances,immunities}},
  _source:{system:{attributes:{hp:{temp:0,tempsource:sourceId},resistances:baseResistances,immunities:baseImmunities}}},
  items:new Map(items.map(i=>[i.id,i]))
});
const iwrHTML = applications => '<section class="damage-taken"><span class="iwr" data-visibility="gm" data-applications="'+JSON.stringify(applications).replaceAll('"','&quot;')+'"></span></section>';
const temp1=effect("temp1","Spell Effect: Splash","TempHP");
const temp2=effect("temp2","Spell Effect: Splash","TempHP",other.uuid);
const resist=effect("res1","Spell Effect: Resist Energy (Fire)","Resistance");
const fire={type:"fire",value:5,source:resist.name,doubleVs:[]};
test("lowercase tempsource selects the exact effect even after full depletion",()=>{
  const a=makeActor({items:[temp1,temp2],sourceId:"temp2"});
  assert.deepEqual(tempProvenance(a),{uuid:other.uuid,source:temp2.name,itemId:temp2.id});
  assert.equal(tempProvenance(a,true).uuid,null);
  assert.equal(tempProvenance(makeActor({items:[temp1],sourceId:"missing"})).uuid,null);
  const orphan=effect("temp1","Unknown","TempHP",null);
  assert.equal(tempProvenance(makeActor({items:[orphan]})).uuid,null);
  assert.equal(tempProvenance(target).uuid,target.uuid);
});
test("actual capped resistance, full immunity without appliedDamage, ignored and weaknesses",()=>{
  const html=iwrHTML([
    {category:"resistance",type:"fire",adjustment:-2,ignored:false},
    {category:"immunity",type:"piercing",adjustment:-7},
    {category:"resistance",type:"cold",adjustment:-9,ignored:true},
    {category:"weakness",type:"fire",adjustment:5}
  ]);
  assert.deepEqual(readIWR(html),[
    {category:"resistance",type:"fire",amount:2,redirected:false},
    {category:"immunity",type:"piercing",amount:7,redirected:false}
  ]);
  const e=extractMitigation(message({html,noFlag:true}),i18n);
  assert.equal(e.damagePrevented,9);
  assert.equal(e.resistancePrevented,2);
  assert.equal(e.immunityPrevented,7);
  const m=message({temp:3,html});m.flags.pf2e.appliedDamage.isReverted=true;
  assert.equal(extractMitigation(m,i18n),null);
});
test("IWR source: allied spell, equipped item, intrinsic immunity, ambiguity, redirects",()=>{
  const a=makeActor({items:[resist],resistances:[fire],immunities:[{type:"piercing"}],baseImmunities:[{type:"piercing"}]});
  const app={category:"resistance",type:"fire",amount:2};
  assert.deepEqual(iwrProvenance(a,app),{uuid:caster.uuid,source:resist.name});
  assert.equal(iwrProvenance(a,{category:"immunity",type:"piercing",amount:7}).uuid,target.uuid);
  const charm={id:"charm",name:"Charm",type:"equipment",system:{rules:[{key:"Resistance"}]}};
  const self=makeActor({items:[charm],resistances:[{type:"fire",value:5,source:charm.name}]});
  assert.equal(iwrProvenance(self,app).uuid,target.uuid);
  const namedDuplicate=effect("res2",resist.name,"Resistance",other.uuid);
  const ambiguous=makeActor({items:[resist,namedDuplicate],resistances:[fire]});
  assert.equal(iwrProvenance(ambiguous,app).uuid,null);
  assert.equal(iwrProvenance(a,{...app,redirected:true}).uuid,null);
});
test("mixed mitigation credits each source only once, unknowns separate, undo removes all credit",()=>{
  const e={schema:2,actorId:target.id,actorName:target.name,actorType:target.type,
    shieldBlocked:3,tempHPAbsorbed:5,tempProvider:caster,resistancePrevented:2,immunityPrevented:7,
    damagePrevented:17,iwr:[
      {category:"resistance",amount:2,provider:caster},
      {category:"immunity",amount:7,provider:null}
    ]};
  const result=mergeMitigation({}, {a:e,b:{...e,undone:true}});
  assert.equal(result.pc.damagePrevented,3);
  assert.equal(result.caster.damagePrevented,7);
  assert.equal(result.__cse_unattributed__.damagePrevented,7);
  assert.equal(Object.values(result).reduce((n,c)=>n+c.damagePrevented,0),17);
  assert.deepEqual(mergeMitigation({}, {a:{...e,undone:true}}),{});
});
test("live-like snapshot credits caster, retains exact card data after effect disappears",async()=>{
  const hooks=new Map(),settings=new Map([[LEDGER_SETTING,{}]]);
  const a=makeActor({items:[temp1,resist],resistances:[fire]});
  globalThis.Hooks={on:(name,cb)=>hooks.set(name,cb)};
  globalThis.game={user:{isGM:true,id:"gm"},users:{activeGM:{id:"gm"}},combat:{id:"fight",active:true,round:1},i18n,
    actors:[a,caster],settings:{get:(_,k)=>settings.get(k),set:async(_,k,v)=>settings.set(k,structuredClone(v))}};
  globalThis.fromUuidSync=uuid=>[a,caster].find(x=>x.uuid===uuid);
  const ledger=new MitigationLedger(x=>x.type==="character");ledger.init();
  const m=message({temp:2,html:iwrHTML([{category:"resistance",type:"fire",adjustment:-3}])});m.actor=a;
  hooks.get("preCreateChatMessage")(m);
  a.items.clear();a.system.attributes.resistances=[];
  hooks.get("createChatMessage")(m);
  let events=await ledger.getEvents();
  assert.equal(events.msg.tempProvider.uuid,caster.uuid);
  assert.equal(events.msg.iwr[0].provider.uuid,caster.uuid);
  assert.equal(mergeMitigation({},events).caster.damagePrevented,5);
  m.flags.pf2e.appliedDamage.isReverted=true;hooks.get("updateChatMessage")(m);
  assert.deepEqual(mergeMitigation({},await ledger.getEvents()),{});
  delete globalThis.fromUuidSync;
});
test("manual grant observed with stale tempsource is unattributed",()=>{
  const a=makeActor({items:[temp1]});const ledger=new MitigationLedger(()=>true);
  ledger.tempStates.set(a.uuid,0);
  a._source.system.attributes.hp.temp=5;
  ledger.observeTemp(a,{"system.attributes.hp.temp":5});
  assert.equal(ledger.provenance(a,{tempHPAbsorbed:2,iwr:[]}).temp.uuid,null);
  ledger.observeTemp(a,{"system.attributes.hp.temp":5,"system.attributes.hp.tempsource":temp1.id});
  assert.equal(ledger.provenance(a,{tempHPAbsorbed:2,iwr:[]}).temp.uuid,caster.uuid);
});
