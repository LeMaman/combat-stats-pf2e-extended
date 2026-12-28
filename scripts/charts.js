/**
 * ChartsApp v2.0.1 - V14 Ready
 * - Tracked stats: damageDealt, damageTaken, healingDone, kills, maxSingleHit, maxSingleHeal, timesDowned
 * - nameDisplay support
 * - Player colours from game.users
 * - Chart.js from CDN
 */

import { exportToExcel } from "./exporter.js";
import { SUPPORT_METRICS } from "./support.js";
import { METRICS } from "./mitigation.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const MODULE_ID   = "combat-stats-pf2e-extended";
const S_HISTORY   = "combatHistory";
const CHARTJS_CDN = "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js";

// Palette ciclica per il damage meter (stile WoW Logs)
const ABILITY_PALETTE = [
  "#d4af37", "#ff2020", "#52a8e0", "#2ecc71", "#a855f7",
  "#ff8c00", "#1abc9c", "#e84393", "#4682b4", "#c0392b"
];
// Le prime 3 righe prendono oro/argento/bronzo
const MEDAL_COLORS = ["#e6c34a", "#c7ccd1", "#cd7f32"];

function buildAbilityTable(actorId, history, nameDisplay, userColors) {
  if (!actorId) return null;
  let rawName = actorId;
  let rawType = "character";
  for (const fight of history) {
    if (fight.characters?.[actorId]) { rawName = fight.characters[actorId].name; rawType = fight.characters[actorId].type ?? "character"; break; }
  }
  const displayName = resolveDisplayName(actorId, rawName, nameDisplay, rawType);
  const color = userColors[actorId] ?? null;

  const abilityKeys = new Set();
  for (const fight of history) {
    const abilities = fight.characters?.[actorId]?.abilities ?? {};
    for (const key of Object.keys(abilities)) abilityKeys.add(key);
  }

  const rows = [];
  let grandTotal = 0;
  for (const key of abilityKeys) {
    let total = 0, hits = 0, max = 0;
    for (const fight of history) {
      const ab = fight.characters?.[actorId]?.abilities?.[key];
      total += Number(ab?.damageDealt) || 0;
      hits  += Number(ab?.hits) || 0;
      max    = Math.max(max, Number(ab?.maxHit) || 0);
    }
    grandTotal += total;
    rows.push({ ability: key, total, hits, avg: hits > 0 ? Math.round(total / hits) : 0, max });
  }
  rows.sort((a, b) => b.total - a.total);

  const topTotal = rows[0]?.total || 1;
  rows.forEach((row, i) => {
    row.pct      = Math.round((row.total / topTotal) * 100);
    row.sharePct = grandTotal > 0 ? Math.round((row.total / grandTotal) * 100) : 0;
    row.color    = MEDAL_COLORS[i] ?? ABILITY_PALETTE[i % ABILITY_PALETTE.length];
  });

  return { displayName, color, rows };
}

let _chartJsReady = false;
async function ensureChartJs() {
  if (_chartJsReady || globalThis.Chart) { _chartJsReady = true; return; }
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src     = CHARTJS_CDN;
    s.onload  = () => { _chartJsReady = true; resolve(); };
    s.onerror = () => reject(new Error("Chart.js CDN load failed"));
    document.head.appendChild(s);
  });
}

function buildPlayerColourMap() {
  const map = {};
  for (const user of game.users ?? []) {
    const actor = user.character;
    if (!actor) continue;
    const col = user.color?.css ?? user.color ?? null;
    if (col) { map[actor.id] = col; map[actor.name] = col; }
  }
  return map;
}

function resolveDisplayName(actorId, actorName, mode, actorType = "character") {
  if (actorType === "unattributed") return "Unattributed";
  let name = actorName;
  if (mode === "username") {
    const user = game.users?.find(u => u.character?.id === actorId);
    if (user) name = user.name ?? actorName;
  } else if (mode === "firstname") {
    name = actorName.split(" ")[0];
  } else if (mode === "lastname") {
    const parts = actorName.split(" "); name = parts[parts.length - 1];
  }
  // Vedi nota in summary.js: emoji in coda invece di prefisso testuale, per non troncare il nome
  // e perché qui finisce anche in etichette Chart.js su canvas (niente icone Font Awesome).
  return actorType === "npc" ? `${name} 🐾` : name;
}

function sumFights(history) {
  const map = {};
  for (const fight of history) {
    for (const [id, c] of Object.entries(fight.characters ?? {})) {
      if (!map[id]) map[id] = {
        id, name: c.name, type: c.type ?? "character",
        damageDealt: 0, damageTaken: 0, healingDone: 0,
        kills: 0, maxSingleHit: 0, maxSingleHeal: 0, timesDowned: 0
      };
      if (fight.mitigationSchema >= 1) for (const metric of METRICS) {
        if (["resistancePrevented","immunityPrevented"].includes(metric) && fight.mitigationSchema < 2) continue;
        map[id][metric] = (map[id][metric] ?? 0) + (c[metric] ?? 0);
      }
      if (fight.supportSchema === 1) for (const metric of SUPPORT_METRICS) map[id][metric]=(map[id][metric]??0)+(c[metric]??0);
      map[id].damageDealt  += c.damageDealt  ?? 0;
      map[id].damageTaken  += c.damageTaken  ?? 0;
      map[id].healingDone  += c.healingDone  ?? 0;
      map[id].kills        += c.kills        ?? 0;
      map[id].maxSingleHit  = Math.max(map[id].maxSingleHit,  c.maxSingleHit  ?? 0);
      map[id].maxSingleHeal = Math.max(map[id].maxSingleHeal, c.maxSingleHeal ?? 0);
      map[id].timesDowned  += c.timesDowned  ?? 0;
      map[id].name          = c.name;
      map[id].type          = c.type ?? map[id].type;
    }
  }
  return Object.values(map).sort((a, b) => b.damageDealt - a.damageDealt);
}

function grandTotals(chars) {
  return chars.reduce((a, c) => {
    for (const metric of [...METRICS,...SUPPORT_METRICS]) if (Number.isFinite(c[metric])) a[metric] = (a[metric] ?? 0) + c[metric];
    a.damageDealt += c.damageDealt ?? 0;
    a.damageTaken += c.damageTaken ?? 0;
    a.healingDone += c.healingDone ?? 0;
    a.kills       += c.kills       ?? 0;
    a.timesDowned += c.timesDowned ?? 0;
    return a;
  }, { damageDealt:0, damageTaken:0, healingDone:0, kills:0, timesDowned:0 });
}

export class ChartsApp extends HandlebarsApplicationMixin(ApplicationV2) {

  constructor() {
    super();
    this._chart        = null;
    this._metric       = "dealt";
    this._chartType    = "bar";
    this._tab          = "totals";
    this._fightId      = null;
    this._abilityChars = new Set();
  }

  static DEFAULT_OPTIONS = {
    id:      "combat-stats-charts",
    classes: ["combat-stats", "charts"],
    window:  { title: "Combat Stats Extended", resizable: true, draggable: true },
    position: { width: 1220, height: 620 }
  };

  static PARTS = {
    body: { template: "modules/combat-stats-pf2e-extended/templates/charts.hbs" }
  };

  async _prepareContext() {
    const history     = game.settings.get(MODULE_ID, S_HISTORY) ?? [];
    const nameDisplay = (() => { try { return game.settings.get(MODULE_ID, "nameDisplay"); } catch { return "full"; } })();

    const colourMap = buildPlayerColourMap();
    const totals = sumFights(history).map(c => ({
      ...c,
      displayName:  resolveDisplayName(c.id, c.name, nameDisplay, c.type),
      playerColor:  colourMap[c.id] ?? colourMap[c.name] ?? null
    }));
    const gTotal = grandTotals(totals);

    let selectedFight = null, fightChars = [], fightDefeated = [];
    let fightTotal = { damageDealt:0, damageTaken:0, healingDone:0, kills:0 };

    if (this._fightId) {
      selectedFight = history.find(f => f.id === this._fightId);
      if (selectedFight) {
        fightChars = Object.values(selectedFight.characters ?? {})
          .sort((a, b) => (b.damageDealt ?? 0) - (a.damageDealt ?? 0))
          .map(c => ({
            ...c,
            displayName: resolveDisplayName(c.id, c.name, nameDisplay, c.type),
            playerColor: colourMap[c.id] ?? colourMap[c.name] ?? null
          }));
        fightTotal = grandTotals(fightChars);
        fightDefeated = (selectedFight.defeated ?? []).map(d => ({
          name:       d.name,
          killerName: d.killedBy ? (game.actors.get(d.killedBy)?.name ?? "Sconosciuto") : null
        }));
      }
    }

    const g = k => { try { return game.settings.get(MODULE_ID, k); } catch { return true; } };
    const show = {
      kills:       g("trackKills"),
      damageDealt: g("trackDamageDealt"),
      damageTaken: g("trackDamageTaken"),
      healingDone: g("trackHealingDone"),
    };

    // ── Abilities tab ──
    const abilityIds = new Set();
    for (const fight of history) for (const [id,c] of Object.entries(fight.characters ?? {})) if (c.type !== "unattributed") abilityIds.add(id);
    for (const id of this._abilityChars) if (!abilityIds.has(id)) this._abilityChars.delete(id);

    const abilityCharacters = Array.from(abilityIds).map(id => {
      let rawName = id;
      let rawType = "character";
      for (const fight of history) {
        if (fight.characters?.[id]) { rawName = fight.characters[id].name; rawType = fight.characters[id].type ?? "character"; break; }
      }
      return { id, name: resolveDisplayName(id, rawName, nameDisplay, rawType), selected: this._abilityChars.has(id) };
    }).sort((a, b) => a.name.localeCompare(b.name));

    const abilityTables = Array.from(this._abilityChars)
      .map(id => buildAbilityTable(id, history, nameDisplay, colourMap))
      .filter(Boolean);

    return {
      history, hasData: history.length > 0,
      tab: this._tab, metric: this._metric, chartType: this._chartType,
      isGM: game.user.isGM,
      totals, grandTotal: gTotal,
      legacyHistory: history.some(f => !(f.mitigationSchema >= 1)),
      legacyAttribution: history.some(f => f.mitigationSchema === 1),
      hasSupport:history.some(f=>f.supportSchema===1),
      fightHasSupport:selectedFight?.supportSchema===1,
      selectedFight, fightChars, fightTotal, fightDefeated,
      date: selectedFight ? new Date(selectedFight.date).toLocaleString() : "",
      show,
      abilityCharacters, abilityTables
    };
  }

  _onRender(context, options) {
    const html = this.element;

    html.querySelectorAll(".cs-tab-btn").forEach(btn =>
      btn.addEventListener("click", () => { this._tab = btn.dataset.tab; this.render(true); })
    );

    html.querySelector("#cs-close-fight-tab")?.addEventListener("click", () => {
      this._fightId = null; this._tab = "totals"; this.render(true);
    });

    html.querySelectorAll(".cs-mode-btn").forEach(btn =>
      btn.addEventListener("click", () => {
        this._metric = btn.dataset.mode;
        html.querySelectorAll(".cs-mode-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        this._buildChart(html);
      })
    );

    html.querySelectorAll(".cs-type-btn").forEach(btn =>
      btn.addEventListener("click", () => {
        this._chartType = btn.dataset.type;
        html.querySelectorAll(".cs-type-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        this._buildChart(html);
      })
    );

    html.querySelector("#cs-fight-select")?.addEventListener("change", (ev) => {
      this._fightId = ev.target.value || null;
      this._tab     = this._fightId ? "fight" : "totals";
      this.render(true);
    });

    html.querySelector("#cs-delete-fight")?.addEventListener("click", async () => {
      if (!this._fightId) return;
      const history = game.settings.get(MODULE_ID, S_HISTORY) ?? [];
      const fight   = history.find(f => f.id === this._fightId);
      if (!fight) return;
      const ok = await foundry.applications.api.DialogV2.confirm({
        window:  { title: "Delete Fight" },
        content: `<p>Do you want to delete <strong>${fight.name}</strong>? This cannot be undone.</p>`
      });
      if (!ok) return;
      await game.settings.set(MODULE_ID, S_HISTORY, history.filter(f => f.id !== this._fightId));
      this._fightId = null; this._tab = "totals";
      this.render(true);
    });

    html.querySelector("#cs-export-excel")?.addEventListener("click", () => {
      exportToExcel(game.settings.get(MODULE_ID, S_HISTORY) ?? [], "combat-stats");
    });

    html.querySelector("#cs-clear-history")?.addEventListener("click", async () => {
      const ok = await foundry.applications.api.DialogV2.confirm({
        window:  { title: "Delete History" },
        content: "<p>Delete <strong>ALL</strong> the history? This cannot be undone.</p>"
      });
      if (ok) {
        await game.settings.set(MODULE_ID, S_HISTORY, []);
        this._fightId = null; this._tab = "totals";
        this.render(true);
      }
    });

    html.querySelectorAll(".cs-char-chip").forEach(chip =>
      chip.addEventListener("click", () => {
        const id = chip.dataset.actorId;
        if (this._abilityChars.has(id)) this._abilityChars.delete(id);
        else this._abilityChars.add(id);
        this.render(true);
      })
    );

    if (this._tab === "history") this._buildChart(html);
  }

  async _buildChart(html) {
    const canvas = html.querySelector("#cs-chart-canvas");
    if (!canvas) return;
    const allHistory = game.settings.get(MODULE_ID, S_HISTORY) ?? [];
    const history = this._metric === "support" ? allHistory.filter(f=>f.supportSchema===1) : ["resistance","immunity"].includes(this._metric) ? allHistory.filter(f => f.mitigationSchema >= 2) : ["prevented","shield","temp"].includes(this._metric) ? allHistory.filter(f => f.mitigationSchema >= 1) : allHistory;
    if (!history.length) {
      if (this._chart) { this._chart.destroy(); this._chart = null; }
      if (allHistory.length && !canvas.parentElement.querySelector('.cs-no-data')) canvas.parentElement.insertAdjacentHTML("beforeend", '<p class="cs-no-data">No Extended mitigation data in this history yet.</p>');
      return;
    }
    canvas.parentElement.querySelector(".cs-no-data")?.remove();

    try { await ensureChartJs(); } catch(e) {
      const c = html.querySelector(".cs-chart-container");
      if (c) c.innerHTML = `<p class="cs-no-data">Chart.js non disponibile.<br>Controlla la connessione internet.</p>`;
      return;
    }

    if (this._chart) { this._chart.destroy(); this._chart = null; }

    const nameDisplay = (() => { try { return game.settings.get(MODULE_ID, "nameDisplay"); } catch { return "full"; } })();
    const colourMap   = buildPlayerColourMap();
    const fallback    = ["#ce4141","#e67e22","#2ecc71","#52a8e0","#e0c852","#a352e0","#e07f52","#52e0d1"];
    const textColor   = getComputedStyle(document.documentElement).getPropertyValue("--cs-text").trim() || "#eee";
    const fieldMap    = {
      dealt:  "damageDealt",
      taken:  "damageTaken",
      prevented: "damagePrevented",
      shield: "shieldBlocked",
      temp: "tempHPAbsorbed",
      resistance: "resistancePrevented",
      support: "supportCredits",
      immunity: "immunityPrevented",
      healed: "healingDone",
      kills:  "kills",
      maxhit: "maxSingleHit",
      maxheal:"maxSingleHeal",
      downed: "timesDowned"
    };
    const field = fieldMap[this._metric] ?? "damageDealt";

    // ── Trend: una linea per personaggio, un punto per scontro ──────────
    if (this._chartType === "trend") {
      const allIds = new Set();
      for (const fight of history) for (const id of Object.keys(fight.characters ?? {})) allIds.add(id);
      const labels = history.map(f => f.name ?? f.id);
      const datasets = [];
      let ti = 0;
      for (const actorId of allIds) {
        let rawName = actorId;
        let rawType = "character";
        for (const fight of history) {
          if (fight.characters?.[actorId]) { rawName = fight.characters[actorId].name; rawType = fight.characters[actorId].type ?? "character"; break; }
        }
        const displayName = resolveDisplayName(actorId, rawName, nameDisplay, rawType);
        const colour = colourMap[actorId] ?? fallback[ti % fallback.length];
        const data = history.map(fight => Number(fight.characters?.[actorId]?.[field]) || 0);
        datasets.push({
          label: displayName, data,
          borderColor: colour, backgroundColor: colour + "33",
          pointBackgroundColor: colour, tension: 0.3, fill: false
        });
        ti++;
      }
      this._chart = new Chart(canvas.getContext("2d"), {
        type: "line",
        data: { labels, datasets },
        options: {
          responsive: true, maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: { display: true, position: "top", labels: { color: textColor, padding: 12, font: { size: 12 } } },
            tooltip: { callbacks: { label: c => ` ${c.dataset.label}: ${c.raw}` } }
          },
          scales: {
            x: { ticks: { color: textColor }, grid: { color: "#44444488" } },
            y: { beginAtZero: true, ticks: { color: textColor }, grid: { color: "#44444488" } }
          }
        }
      });
      return;
    }

    const actorKeys   = new Map();
    history.forEach(f => Object.entries(f.characters ?? {}).forEach(([id, c]) => {
      if (!actorKeys.has(id)) actorKeys.set(id, resolveDisplayName(id, c.name, nameDisplay, c.type));
    }));

    const isMax = field === "maxSingleHit" || field === "maxSingleHeal";
    const labels = [];
    const barData = [];
    const barColors = [];
    const barBorders = [];
    let i = 0;
    for (const [id, displayName] of actorKeys) {
      const colour = colourMap[id] ?? fallback[i % fallback.length];
      const values = history.flatMap(fight => {
        const entry = Object.entries(fight.characters ?? {}).find(([eid]) => eid === id);
        return entry ? [entry[1][field] ?? 0] : [0];
      });
      const total = isMax ? Math.max(...values) : values.reduce((a, b) => a + b, 0);
      labels.push(displayName);
      barData.push(total);
      barColors.push(colour + "99");
      barBorders.push(colour);
      i++;
    }

    const isDoughnut = this._chartType === "doughnut";

    const datasets = [{
      label: "",
      data: barData,
      backgroundColor: isDoughnut ? barBorders.map(c => c + "cc") : barColors,
      borderColor:     isDoughnut ? barBorders.map(c => c + "ff") : barBorders,
      borderWidth: 2,
      tension: 0.3
    }];

    this._chart = new Chart(canvas.getContext("2d"), {
      type: this._chartType,
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: isDoughnut
            ? { display: true, position: "right", labels: { color: textColor, padding: 16, font: { size: 13 } } }
            : { display: false },
          tooltip: { callbacks: {
            label: isDoughnut
              ? c => ` ${c.label}: ${c.parsed}`
              : c => ` ${c.parsed.y}`
          }}
        },
        scales: isDoughnut ? {} : {
          x: { ticks: { color: textColor }, grid: { color: "#44444488" } },
          y: { beginAtZero: true, ticks: { color: textColor }, grid: { color: "#44444488" } }
        }
      }
    });
  }
}