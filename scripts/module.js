/**
 * Combat Stats v2.0.1 - V14 Ready
 */

import { SUPPORT_LEDGER } from "./support.js";
import { LEDGER_SETTING } from "./mitigation.js";
import { CombatTracker }       from "./tracker.js";
import { ChartsApp }           from "./charts.js";
import { CombatStatsSettings } from "./settings-menu.js";

export const MODULE_ID       = "combat-stats-pf2e-extended";
export const SETTING_HISTORY = "combatHistory";
export const SETTING_CURRENT = "currentCombatData";

export const COLOR_DEFAULTS = {
  accent:       "#d4af37",
  bg:           "#1a1a24",
  bgRow:        "#252530",
  dealt:        "#ff2020",
  taken:        "#52a8e0",
  healed:       "#2ecc71",
  text:         "#eeeeee",
  bigHit:       "#ff6a00",
  maxSingleHit: "#ff4500",
  maxSingleHeal:"#27ae60",
  timesDowned:  "#e8e8e8",
};

class TrackedStatsDialog extends FormApplication {
  static get defaultOptions() {
    return foundry.utils.mergeObject(super.defaultOptions, {
      id:       "cs-tracked-stats",
      title:    "Combat Stats Extended — Tracked Statistics",
      template: "modules/combat-stats-pf2e-extended/templates/tracked-stats.hbs",
      width:    340,
      height:   "auto",
      classes:  ["combat-stats", "cs-settings-window"]
    });
  }

  getData() {
    const g = k => game.settings.get(MODULE_ID, k);
    return {
      trackKills:         g("trackKills"),
      trackDamageDealt:   g("trackDamageDealt"),
      trackDamageTaken:   g("trackDamageTaken"),
      trackHealingDone:   g("trackHealingDone"),
      trackMaxSingleHeal: g("trackMaxSingleHeal"),
      trackTimesDowned:   g("trackTimesDowned"),
      chatShowDamagePrevented: g("chatShowDamagePrevented"),
      chatShowKills:          g("chatShowKills"),
      chatShowDamageDealt:    g("chatShowDamageDealt"),
      chatShowDamageTaken:    g("chatShowDamageTaken"),
      chatShowHealingDone:    g("chatShowHealingDone"),
    };
  }

  async _updateObject(event, formData) {
    for (const [key, value] of Object.entries(formData)) {
      await game.settings.set(MODULE_ID, key, value);
    }
    ui.notifications.info("Combat Stats Extended | Tracked statistics saved.");
  }
}

Hooks.once("init", () => {
  console.log("Combat Stats Extended | 0.1.2-alpha — init");

  const hidden = { scope: "world", config: false };

  game.settings.register(MODULE_ID, SUPPORT_LEDGER, { ...hidden, type: Object, default: {}, name: "Support ledger" });
  game.settings.register(MODULE_ID, LEDGER_SETTING, { ...hidden, type: Object, default: {}, name: "Mitigation ledger" });
  game.settings.register(MODULE_ID, "chatShowDamagePrevented", { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, SETTING_HISTORY, { ...hidden, type: Array,  default: [], name: "History" });
  game.settings.register(MODULE_ID, SETTING_CURRENT, { ...hidden, type: Object, default: {}, name: "Current" });
  game.settings.register(MODULE_ID, "announcerActorId", {
    scope: "world",
    config: true,
    type: String,
    default: "",
    name: "Chat Announcer Actor ID ",
    hint: "Enter the Actor's UUID (e.g., XYZ123ABC). Do not include the 'Actor.' prefix. Leave empty to use the default: Combat Stats."
  });

  game.settings.register(MODULE_ID, "trackKills",             { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "trackDamageDealt",   { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "trackDamageTaken",   { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "trackHealingDone",   { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "trackMaxSingleHeal", { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "trackTimesDowned",       { ...hidden, type: Boolean, default: true });

  game.settings.register(MODULE_ID, "chatShowKills",       { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "chatShowDamageDealt", { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "chatShowDamageTaken", { ...hidden, type: Boolean, default: true });
  game.settings.register(MODULE_ID, "chatShowHealingDone", { ...hidden, type: Boolean, default: true });

  const colorKeys = [
    { key: "colorAccent",       def: COLOR_DEFAULTS.accent       },
    { key: "colorBg",           def: COLOR_DEFAULTS.bg           },
    { key: "colorBgRow",        def: COLOR_DEFAULTS.bgRow        },
    { key: "colorDealt",        def: COLOR_DEFAULTS.dealt        },
    { key: "colorTaken",        def: COLOR_DEFAULTS.taken        },
    { key: "colorHealed",       def: COLOR_DEFAULTS.healed       },
    { key: "colorText",         def: COLOR_DEFAULTS.text         },
    { key: "colorMaxSingleHit", def: COLOR_DEFAULTS.maxSingleHit },
    { key: "colorMaxSingleHeal",def: COLOR_DEFAULTS.maxSingleHeal},
    { key: "colorTimesDowned",  def: COLOR_DEFAULTS.timesDowned  },
  ];
  for (const { key, def } of colorKeys) {
    game.settings.register(MODULE_ID, key, { ...hidden, type: String, default: def, onChange: () => applyTheme() });
  }

  const world = { scope: "world", config: true, restricted: true };

  game.settings.register(MODULE_ID, "playersCanViewCharts", {
    ...world,
    type:    Boolean,
    default: false,
    name:    "Players can view charts",
    hint:    "Allow non-GM players to open the Combat Stats chart window."
  });

  game.settings.register(MODULE_ID, "nameDisplay", {
    ...world,
    type:    String,
    default: "full",
    name:    "Name display in recap",
    hint:    "How character names appear in the end-of-combat chat card.",
    choices: {
      full:      "Full name — e.g. Player Character",
      firstname: "First name only — e.g. Player",
      lastname:  "Last name only — e.g. Character",
      username:  "Foundry username — e.g. Smantella"
    }
  });

  game.settings.register(MODULE_ID, "aoeCountsAsOne", {
    ...world,
    type:    Boolean,
    default: false,
    name:    "Count AoE as a single hit",
    hint:    "When enabled, damage dealt to multiple targets in one roll is summed for the big hit tracker. When disabled, only the highest single-target value is used."
  });

  game.settings.register(MODULE_ID, "trackAlliedNpcs", {
    ...world,
    type:    Boolean,
    default: false,
    name:    "Track allied NPCs",
    hint:    "When enabled, non-party NPCs marked as allies (right-click an NPC in the Actors sidebar → \"Track in Combat Stats\", or any NPC token with Friendly disposition if unmarked) get their own entry in the stats — damage dealt, taken, healing, kills and times downed — instead of always being ignored."
  });

  game.settings.register(MODULE_ID, "bigHitThreshold", {
    ...world,
    type:    Number,
    default: 30,
    range:   { min: 0, max: 999, step: 1 },
    name:    "Big hit threshold",
    hint:    "Minimum damage in a single hit to trigger the achievement message. Set to 0 to disable."
  });

  game.settings.register(MODULE_ID, "bigHitColor", {
    ...hidden,
    type:    String,
    default: "#ff6a00",
    onChange: () => {} 
  });

  game.settings.register(MODULE_ID, "bigHitMessage", {
    ...hidden,
    type:    String,
    default: "" 
  });

  game.settings.registerMenu(MODULE_ID, "trackedStatsMenu", {
    name:  "Tracked Statistics",
    label: "Configure",
    hint:  "Toggle which stats are tracked and displayed.",
    icon:  "fa-solid fa-list-check",
    type:  TrackedStatsDialog,
    restricted: true
  });

  game.settings.registerMenu(MODULE_ID, "themeMenu", {
    name:  "Theme & Data",
    label: "Configure",
    hint:  "Customise colors and manage combat history data.",
    icon:  "fa-solid fa-palette",
    type:  CombatStatsSettings,
    restricted: true
  });
});

Hooks.once("ready", () => {
  if (game.modules.get("combat-stats-pf2e")?.active) {
    if (game.user.isGM) ui.notifications.warn("Disable the original Combat Stats PF2e before using Combat Stats Extended.");
    return;
  }
  applyTheme();
  game.combatStatsExtended = new CombatTracker();
  game.combatStatsExtended.init();
  console.log("Combat Stats Extended | Ready.");
});

// Toggle manuale "traccia questo NPC come alleato" dal menu contestuale della sidebar Attori.
// Vince sempre sulla disposition del token (vedi CombatTracker._isTrackedActor) — utile per un NPC
// che non ha (o non deve avere) un token amichevole in scena ma va comunque contato, o viceversa
// per escludere un NPC amichevole che non si vuole vedere nel recap.
//
// NOTA: il nome dell'hook e la forma delle entry sono cambiati con la migrazione della sidebar ad
// ApplicationV2 in v13. Il vecchio "getActorDirectoryEntryContext" (con jQuery <li> e {name, icon,
// condition, callback}) non scatta più: ora è "getActorContextOptions" con un HTMLElement puro e
// {label, icon, visible, onClick}. Riferimento: hookEvents.getDocumentContextOptions, v13+.
function _actorFromContextTarget(target) {
  const entryId = target?.closest?.("[data-entry-id]")?.dataset.entryId;
  return entryId ? game.actors.get(entryId) : null;
}

Hooks.on("getActorContextOptions", (application, menuItems) => {
  menuItems.push({
    label: "Combat Stats Extended: Track as ally",
    icon: '<i class="fa-solid fa-shield-heart"></i>',
    visible: target => {
      if (!game.user.isGM) return false;
      const actor = _actorFromContextTarget(target);
      return actor?.type === "npc" && actor.getFlag(MODULE_ID, "isAlly") !== true;
    },
    onClick: async (event, target) => {
      const actor = _actorFromContextTarget(target);
      if (!actor) return;
      await actor.setFlag(MODULE_ID, "isAlly", true);
      ui.notifications.info(`Combat Stats Extended | "${actor.name}" will now be tracked as an ally.`);
    }
  });
  menuItems.push({
    label: "Combat Stats Extended: Stop tracking",
    icon: '<i class="fa-solid fa-shield-slash"></i>',
    visible: target => {
      if (!game.user.isGM) return false;
      const actor = _actorFromContextTarget(target);
      return actor?.type === "npc" && actor.getFlag(MODULE_ID, "isAlly") === true;
    },
    onClick: async (event, target) => {
      const actor = _actorFromContextTarget(target);
      if (!actor) return;
      // Impostato esplicitamente a false (non semplicemente rimosso): questo forza l'esclusione
      // anche se il token dell'NPC ha disposition Amichevole, invece di tornare al rilevamento
      // automatico che potrebbe ri-includerlo comunque.
      await actor.setFlag(MODULE_ID, "isAlly", false);
      ui.notifications.info(`Combat Stats Extended | "${actor.name}" is no longer tracked as an ally.`);
    }
  });
});

Hooks.on("getSceneControlButtons", (controls) => {
  if (game.modules.get("combat-stats-pf2e")?.active) return;
  const canView = game.user?.isGM || game.settings.get(MODULE_ID, "playersCanViewCharts");
  if (!canView) return;

  const entries    = Object.entries(controls);
  const anchorKeys = ["sequencer", "specials", "fxmaster", "token-fxtools"];
  let   anchorIdx  = entries.findIndex(([k]) => anchorKeys.includes(k));
  if (anchorIdx === -1) anchorIdx = entries.length - 1;

  const ourEntry = ["combat-stats-extended", {
    name: "combat-stats-extended", title: "Combat Stats Extended",
    icon: "fa-solid fa-chart-column", visible: true,
    tools: {
      "open-charts": {
        name: "open-charts", title: "Open Combat Stats Extended",
        icon: "fa-solid fa-chart-column", button: true,
        onClick: () => {
          const existing = Object.values(ui.windows ?? {}).find(w => w.constructor?.name === "ChartsApp");
          if (existing) existing.bringToFront?.() ?? existing.bringToTop?.();
          else new ChartsApp().render(true);
        }
      }
    }
  }];

  const before    = entries.slice(0, anchorIdx + 1);
  const after     = entries.slice(anchorIdx + 1);
  const reordered = [...before, ourEntry, ...after];
  for (const k of Object.keys(controls)) delete controls[k];
  for (const [k, v] of reordered) controls[k] = v;
});

export function applyTheme() {
  const g    = k => game.settings.get(MODULE_ID, k);
  const root = document.documentElement;
  try {
    root.style.setProperty("--cs-accent",        g("colorAccent"));
    root.style.setProperty("--cs-bg",            g("colorBg"));
    root.style.setProperty("--cs-bg-row",        g("colorBgRow"));
    root.style.setProperty("--cs-dealt",         g("colorDealt"));
    root.style.setProperty("--cs-taken",         g("colorTaken"));
    root.style.setProperty("--cs-healed",        g("colorHealed"));
    root.style.setProperty("--cs-text",          g("colorText"));

    root.style.setProperty("--cs-maxhit",        g("colorMaxSingleHit"));
    root.style.setProperty("--cs-maxheal",       g("colorMaxSingleHeal"));
    root.style.setProperty("--cs-downed",        g("colorTimesDowned"));
  } catch(e) {
  }
}