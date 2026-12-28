/**
 * exporter.js v1.5.5 - V14 Ready
 * Uses SheetJS + FileSaver.js for reliable cross-platform Excel download.
 */

import { SUPPORT_METRICS, SUPPORT_LABELS } from "./support.js";

const XLSX_CDN      = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
const FILESAVER_CDN = "https://cdnjs.cloudflare.com/ajax/libs/FileSaver.js/2.0.5/FileSaver.min.js";

let _xlsxLoaded     = false;
let _fileSaverLoaded = false;

async function loadScript(url) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url;
    s.onload  = resolve;
    s.onerror = () => reject(new Error(`Failed to load: ${url}`));
    document.head.appendChild(s);
  });
}

async function ensureDeps() {
  if (!_xlsxLoaded && !globalThis.XLSX) {
    await loadScript(XLSX_CDN);
    _xlsxLoaded = true;
  }
  if (!_fileSaverLoaded && !globalThis.saveAs) {
    await loadScript(FILESAVER_CDN);
    _fileSaverLoaded = true;
  }
}

export async function exportToExcel(history, filename = "combat-stats") {
  if (!history?.length) {
    ui.notifications.warn("Combat Stats Extended | Nessun dato da esportare.");
    return;
  }

  try {
    await ensureDeps();
  } catch(e) {
    ui.notifications.error("Combat Stats Extended | Impossibile caricare le librerie. Controlla la connessione.");
    console.error(e);
    return;
  }

  const XLSX = globalThis.XLSX;
  const wb   = XLSX.utils.book_new();

  history.forEach((fight, idx) => {
    const chars = Object.values(fight.characters ?? {}).sort((a, b) => b.damageDealt - a.damageDealt);

    const rows = [["Personaggio", "Tipo", "Danni Inflitti", "Danni Subiti", "Cure", "Sconfitti", "Damage Prevented", "Shield Block", "Temporary HP", "Resistance", "Immunity", "Unquantified Blocks"]];
    chars.forEach(c => rows.push([c.name, c.type === "unattributed" ? "Unattributed" : c.type === "npc" ? "NPC" : "PG", c.damageDealt, c.damageTaken, c.healingDone, c.kills ?? 0, c.damagePrevented ?? "", c.shieldBlocked ?? "", c.tempHPAbsorbed ?? "", c.resistancePrevented ?? "", c.immunityPrevented ?? "", c.unquantifiedBlocks ?? ""]));

    const tot = chars.reduce((a, c) => [a[0]+c.damageDealt, a[1]+c.damageTaken, a[2]+c.healingDone, a[3]+(c.kills??0)], [0,0,0,0]);
    rows.push(["TOTALE", "", ...tot, ...["damagePrevented","shieldBlocked","tempHPAbsorbed","resistancePrevented","immunityPrevented","unquantifiedBlocks"].map(key => fight.mitigationSchema >= (["resistancePrevented","immunityPrevented"].includes(key) ? 2 : 1) ? chars.reduce((t,c) => t+(c[key]??0),0) : "")]);

    if ((fight.defeated ?? []).length > 0) {
      rows.push([]);
      rows.push(["Nemici Sconfitti", "Ucciso da"]);
      fight.defeated.forEach(d => {
        const killerName = d.killedBy ? (game.actors.get(d.killedBy)?.name ?? "Sconosciuto") : "—";
        rows.push([d.name, killerName]);
      });
    }

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = [{ wch: 24 }, { wch: 8 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 22 }];
    _boldRow(ws, XLSX, 0);

    XLSX.utils.book_append_sheet(wb, ws, _sheetName(fight.name, idx + 1));
  });

  const summaryRows = [["Scontro", "Data", "Personaggio", "Tipo", "Danni Inflitti", "Danni Subiti", "Cure", "Sconfitti", "Damage Prevented", "Shield Block", "Temporary HP", "Resistance", "Immunity", "Unquantified Blocks"]];
  history.forEach(fight => {
    const date = new Date(fight.date).toLocaleDateString("it-IT");
    Object.values(fight.characters ?? {})
      .sort((a, b) => b.damageDealt - a.damageDealt)
      .forEach(c => summaryRows.push([fight.name, date, c.name, c.type === "unattributed" ? "Unattributed" : c.type === "npc" ? "NPC" : "PG", c.damageDealt, c.damageTaken, c.healingDone, c.kills ?? 0, c.damagePrevented ?? "", c.shieldBlocked ?? "", c.tempHPAbsorbed ?? "", c.resistancePrevented ?? "", c.immunityPrevented ?? "", c.unquantifiedBlocks ?? ""]));
    summaryRows.push([]);
  });
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  wsSummary["!cols"] = [{ wch: 22 }, { wch: 12 }, { wch: 24 }, { wch: 8 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 22 }];
  _boldRow(wsSummary, XLSX, 0);
  XLSX.utils.book_append_sheet(wb, wsSummary, "Tutti gli Scontri");

  const supportRows=[["Fight","Character",...SUPPORT_LABELS]];
  for (const fight of history.filter(f=>f.supportSchema===1)) {
    for (const c of Object.values(fight.characters??{}))
      supportRows.push([fight.name,c.name,...SUPPORT_METRICS.map(k=>c[k]??0)]);
  }
  if(supportRows.length>1) {
    const ws=XLSX.utils.aoa_to_sheet(supportRows);
    ws["!cols"]=[{wch:25},{wch:24},...SUPPORT_LABELS.map(l=>({wch:Math.max(14,l.length+2)}))];
    XLSX.utils.book_append_sheet(wb,ws,"Support");
  }
  const safeFilename = `${filename}_${_dateStamp()}.xlsx`;
  const wbArray = XLSX.write(wb, { bookType: "xlsx", type: "array" });
  const blob    = new Blob([wbArray], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });

  globalThis.saveAs(blob, safeFilename);
  ui.notifications.info(`Combat Stats Extended | Esportato: ${safeFilename}`);
}

function _sheetName(name, idx) {
  return ((name ?? `Scontro ${idx}`).replace(/[\\\/\?\*\[\]:]/g, "").trim().slice(0, 31)) || `Scontro ${idx}`;
}

function _dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,"0")}${String(d.getDate()).padStart(2,"0")}`;
}

function _boldRow(ws, XLSX, rowIdx) {
  const range = XLSX.utils.decode_range(ws["!ref"] ?? "A1");
  for (let col = range.s.c; col <= range.e.c; col++) {
    const addr = XLSX.utils.encode_cell({ r: rowIdx, c: col });
    if (ws[addr]) ws[addr].s = { font: { bold: true } };
  }
}