import test from "node:test";
import assert from "node:assert/strict";
import {assessSupport,mergeSupport,ConditionOrigins,SupportLedger,SUPPORT_LEDGER,degree,resolveModifierSource} from "../scripts/support.js";
import {MODULE_ID} from "../scripts/mitigation.js";

const fighter={id:"fighter",uuid:"Actor.fighter",name:"Fighter",type:"character",alliance:"party",documentName:"Actor"};
const caster={id:"caster",uuid:"Actor.caster",name:"Cleric",type:"character",alliance:"party",documentName:"Actor"};
const bard={id:"bard",uuid:"Actor.bard",name:"Bard",type:"character",alliance:"party",documentName:"Actor"};
const enemy={id:"enemy",uuid:"Scene.scene.Token.enemy.Actor.enemy",name:"Enemy",type:"npc",alliance:"opposition",documentName:"Actor"};
const item=(id,type,actor,origin,extra={})=>({id,uuid:actor.uuid+".Item."+id,name:id,type,actor,
  system:{slug:id,context:origin?{origin:{actor:origin.uuid}}:undefined,...extra}});
const bless=item("Bless","effect",fighter,caster);
const aid=item("Aid","effect",fighter,bard);
const frightened=item("frightened","condition",enemy,null);
frightened.flags={[MODULE_ID]:{conditionOrigin:{actorUuid:caster.uuid}}};
const offGuard=item("off-guard","condition",enemy,null);
const self=item("feat","feat",fighter,null);
const docs=new Map([fighter,caster,bard,enemy,bless,aid,frightened,offGuard,self].map(x=>[x.uuid,x]));
globalThis.fromUuidSync=uuid=>docs.get(uuid);
globalThis.game={i18n:{localize:x=>x}};
const tracked=a=>a?.type==="character";
function mod(source,value,appliedTo="roll",significance="ESSENTIAL") {
  return {sourceUuid:source?.uuid,name:source?.name??"Unknown",value,appliedTo,significance};
}
function evt({delta=0,natural=9,type="attack-roll",roller=fighter,target=enemy,mods=[mod(bless,1)],adjusted=false,isReroll=false}={}) {
  const outcome=["criticalFailure","failure","success","criticalSuccess"][degree(delta,natural)];
  const message={id:"message",actor:roller,flags:{pf2e:{context:{type,outcome,unadjustedOutcome:outcome,origin:{actor:roller.uuid},
    dc:{value:20},dosAdjustments:adjusted?{x:{}}:{},options:["target:enemy"],isReroll,
    contextualOptions:{postRoll:[`check:total:delta:${delta}`,`check:total:natural:${natural}`]}}}},rolls:[{total:20+delta}]};
  return {chatMessage:message,rollingActor:roller,actorWithDc:target,significantModifiers:mods};
}
test("Bless: actual live-like hit, crit and crit failure prevention credited to caster",()=>{
  for(const [delta,key] of [[0,"hitsEnabled"],[10,"critsEnabled"],[-9,"critFailsPrevented"]]){
    const data=assessSupport(evt({delta}),tracked);
    assert.equal(data.credits[0].provider.id,caster.id);
    assert.deepEqual(data.credits[0].categories,[key]);
    assert.equal(data.credits[0].essential,true);
  }
});
test("condition source captured, Off-Guard excluded, unknown never credited to victim",()=>{
  const e=evt({mods:[mod(frightened,-1,"dc")]});
  assert.equal(assessSupport(e,tracked).credits[0].provider.id,caster.id);
  assert.equal(assessSupport(evt({mods:[mod(offGuard,-2,"dc")]}),tracked),null);
  assert.equal(assessSupport(evt({mods:[{name:"Off-Guard (Flanking)",value:-2,appliedTo:"dc",significance:"ESSENTIAL"}]}),tracked),null);
  const old=frightened.flags;frightened.flags={};
  assert.equal(assessSupport(e,tracked).credits[0].provider,null);
  frightened.flags=old;
});
test("enemy attack penalties and ally AC buffs prevent hits/crits",()=>{
  const data=assessSupport(evt({delta:-1,roller:enemy,target:fighter,mods:[mod(frightened,-1,"roll","HARMFUL")]}),tracked);
  assert.equal(data.credits[0].provider.id,caster.id);
  assert.deepEqual(data.credits[0].categories,["hitsPrevented"]);
  const crit=assessSupport(evt({delta:9,roller:enemy,target:fighter,mods:[mod(bless,1,"dc","HARMFUL")]}),tracked);
  assert.deepEqual(crit.credits[0].categories,["critsPrevented"]);
});
test("party saves, offensive debuffs on enemy saves and nonattack checks",()=>{
  for(const [type,roller,target,mods,delta,key] of [
    ["saving-throw",fighter,enemy,[mod(bless,1)],0,"savesImproved"],
    ["saving-throw",enemy,fighter,[mod(frightened,-1,"roll","HARMFUL")],-1,"enemySavesWorsened"],
    ["skill-check",fighter,enemy,[mod(bless,1)],0,"checksImproved"]
  ]) assert.deepEqual(assessSupport(evt({type,roller,target,mods,delta}),tracked).credits[0].categories,[key]);
});
test("two helpful sources share credit, multiple effects from same source only count once",()=>{
  const e=assessSupport(evt({delta:1,mods:[mod(bless,1,"roll","HELPFUL"),mod(aid,1,"roll","HELPFUL")]}),tracked);
  assert.equal(e.credits.length,2);assert.ok(e.credits.every(c=>!c.essential));
  const second=item("Second","effect",fighter,caster);docs.set(second.uuid,second);
  const combined=assessSupport(evt({delta:1,mods:[mod(bless,1,"roll","HELPFUL"),mod(second,1,"roll","HELPFUL")]}),tracked);
  assert.equal(combined.credits.length,1);assert.equal(combined.credits[0].essential,true);
  const rows=mergeSupport({}, {e,combined});
  assert.equal(rows.caster.supportCredits,2);
  assert.equal(rows.bard.supportCredits,1);
  assert.equal(rows.caster.essentialCredits,1);
  assert.equal(rows.caster.sharedCredits,1);
});
test("natural 1/20, no mattering modifier, adjusted outcomes and rerolls",()=>{
  assert.equal(degree(0,20),3);assert.equal(degree(0,1),1);
  assert.equal(assessSupport(evt({delta:5}),tracked),null);
  assert.equal(assessSupport(evt({adjusted:true}),tracked),null);
  assert.equal(assessSupport(evt({isReroll:true}),tracked),null);
  assert.equal(assessSupport(evt({target:bard}),tracked),null);
});
test("support merge preserves mitigation, distinguishes self and unknown, excludes undone",()=>{
  const own=assessSupport(evt({mods:[mod(self,1)]}),tracked);
  const unknown=assessSupport(evt({mods:[mod(null,1)]}),tracked);
  const rows=mergeSupport({fighter:{id:"fighter",name:"Fighter",damagePrevented:8}}, {own,unknown,removed:{...own,undone:true}});
  assert.equal(rows.fighter.damagePrevented,8);assert.equal(rows.fighter.selfCredits,1);
  assert.equal(rows.__cse_unattributed__.supportCredits,1);
});
test("condition provenance only matches exact target and source; decay preserves, mixed increase clears",()=>{
  const adapter=new ConditionOrigins(), condition={...frightened,parent:enemy,
    _source:{_stats:{compendiumSource:"Compendium.pf2e.conditionitems.Item.id"},system:{value:{value:2}}},
    flags:{},updateSource(update){this.flags[MODULE_ID]={conditionOrigin:update["flags."+MODULE_ID+".conditionOrigin"]};}};
  globalThis.game={user:{id:"gm"},i18n:{localize:x=>x}};
  const makePending=actor=>({uuid:"Compendium.pf2e.conditionitems.Item.id",targetUuid:enemy.uuid,
    actorUuid:actor.uuid,itemUuid:actor.uuid+".Item.Fear",messageId:"card",value:2,expires:Date.now()+5000});
  adapter.pending=makePending(caster);
  adapter.onCreate({...condition,parent:fighter},"gm");
  assert.ok(adapter.pending);
  adapter.onCreate(condition,"gm");
  assert.equal(condition.flags[MODULE_ID].conditionOrigin.actorUuid,caster.uuid);
  assert.equal(adapter.pending,null);
  const decay={system:{value:{value:1}}};adapter.onUpdate(condition,decay,"gm");
  assert.equal(decay.flags,undefined);
  adapter.pending=makePending(caster);
  const up={system:{value:{value:4}}};adapter.onUpdate(condition,up,"gm");
  assert.equal(up.flags[MODULE_ID].conditionOrigin.actorUuid,caster.uuid);
  adapter.pending=makePending(bard);
  const mixed={system:{value:{value:4}}};adapter.onUpdate(condition,mixed,"gm");
  assert.equal(mixed.flags[MODULE_ID].conditionOrigin,null);
  const manual={system:{value:{value:3}}};adapter.onUpdate(condition,manual,"gm");
  assert.equal(manual.flags[MODULE_ID].conditionOrigin,null);
});
test("GM ledger uses exact message once, creator snapshot reconciled after async hook",async()=>{
  const settings=new Map([[SUPPORT_LEDGER,{}]]),hooks=new Map(),messages=[];
  globalThis.foundry={utils:{randomID:()=>"nonce"}};
  globalThis.window={addEventListener(){}};
  globalThis.Hooks={on:(key,fn)=>hooks.set(key,fn)};
  globalThis.game={user:{id:"gm",isGM:true},users:{activeGM:{id:"gm"}},combat:{id:"fight",active:true,round:1},
    modules:new Map([["pf2e-modifiers-matter",{active:true}]]),messages:{contents:messages},
    i18n:{localize:x=>x},settings:{get:(_,k)=>settings.get(k),set:async(_,k,v)=>settings.set(k,structuredClone(v))}};
  const ledger=new SupportLedger(tracked);ledger.init();
  const e=evt(),m=e.chatMessage;
  m.updateSource=updates=>{for (const [key,value] of Object.entries(updates)) (m.flags[MODULE_ID]??={})[key.split(".").at(-1)]=value;};
  m.setFlag=async(module,key,value)=>{(m.flags[module]??={})[key]=value;hooks.get("updateChatMessage")(m);};
  hooks.get("preCreateChatMessage")(m);
  messages.push(m);hooks.get("createChatMessage")(m);
  hooks.get("modifiersMatter")(e);
  await new Promise(r=>setImmediate(r));
  hooks.get("createChatMessage")(m);
  let events=await ledger.getEvents();
  assert.equal(Object.keys(events).length,1);
  assert.equal(mergeSupport({},events).caster.hitsEnabled,1);
  await ledger.remove(m.id);events=await ledger.getEvents();
  assert.equal(events[m.id].undone,true);
  assert.deepEqual(mergeSupport({},events),{});
  await ledger.clearCombat("fight");
});
test("support recap, charts and workbook use identical credit counts",async()=>{
  const record={id:"fight",name:"Test",date:"2026-12-28T00:00:00Z",mitigationSchema:2,supportSchema:1,
    characters:mergeSupport({}, {bless:assessSupport(evt({delta:10}),tracked)})};
  let posted,workbook;
  globalThis.game={user:{isGM:true},users:[],actors:{get:()=>null},i18n:{localize:key=>key},
    settings:{get:(_,key)=>key==="combatHistory"?[record]:undefined}};
  globalThis.CONST={CHAT_MESSAGE_STYLES:{OTHER:0}};
  globalThis.ChatMessage={create:async data=>{posted=data;}};
  const {SummaryApp}=await import("../scripts/summary.js");
  await SummaryApp.postToChat(record);
  assert.match(posted.content,/Crits Enabled: 1/);
  assert.match(posted.content,/one credit per provider/);
  globalThis.foundry={applications:{api:{ApplicationV2:class {},HandlebarsApplicationMixin:Base=>class extends Base{}}}};
  const {ChartsApp}=await import("../scripts/charts.js");
  const app=new ChartsApp();app._fightId=record.id;
  const context=await app._prepareContext();
  assert.equal(context.grandTotal.supportCredits,1);
  assert.equal(context.fightTotal.critsEnabled,1);
  globalThis.ui={notifications:{info(){},warn(){},error(){}}};
  globalThis.XLSX={utils:{
    book_new:()=>[],aoa_to_sheet:rows=>({rows,"!ref":"A1:J4"}),
    book_append_sheet:(wb,ws,name)=>wb.push({ws,name}),decode_range:()=>({s:{c:0},e:{c:0}}),encode_cell:()=>"A1"
  },write:wb=>{workbook=wb;return new Uint8Array();}};
  globalThis.saveAs=()=>{};
  const {exportToExcel}=await import("../scripts/exporter.js");
  await exportToExcel([record],"test");
  const support=workbook.find(s=>s.name==="Support").ws.rows;
  assert.equal(support[1][support[0].indexOf("Support Credits")],1);
  assert.equal(support[1][support[0].indexOf("Crits Enabled")],1);
});
test("drag captures exact spell and checks drop payload and destination",()=>{
  const sourceUuid="Compendium.pf2e.conditionitems.Item.id";
  const card={dataset:{messageId:"spell-card"}};
  const link={dataset:{uuid:sourceUuid},closest:()=>card};
  globalThis.game={messages:{get:()=>({id:"spell-card",flags:{pf2e:{origin:{actor:caster.uuid,uuid:caster.uuid+".Item.Fear"}}}})}};
  const adapter=new ConditionOrigins();
  adapter.dropTarget=()=>enemy.uuid;
  adapter.start({target:{closest:()=>link}});
  adapter.drop({dataTransfer:{getData:()=>JSON.stringify({type:"Item",uuid:sourceUuid,value:2})}});
  assert.equal(adapter.pending.actorUuid,caster.uuid);
  assert.equal(adapter.pending.targetUuid,enemy.uuid);
  assert.equal(adapter.pending.value,2);
  adapter.start({target:{closest:()=>link}});
  adapter.drop({dataTransfer:{getData:()=>JSON.stringify({type:"Item",uuid:"different"})}});
  assert.equal(adapter.pending,null);
});
