
// Post-scalp-hit rule: after the first scalp target of the day, further trades use a different target OR a fixed stop.
function scalpNextFields(prefix, cur) {
  const [m, v] = String(cur || "").split(":");
  return `<div class="tb-form-row-inline" style="gap:8px;flex-wrap:wrap">
        <span>After the first scalp hit of the day</span>
        <select id="${prefix}ScalpNextMode"><option value="">same target</option><option value="TARGET"${m === "TARGET" ? " selected" : ""}>new target \u20b9 (blank = no target)</option><option value="SL"${m === "SL" ? " selected" : ""}>fixed stop-loss \u20b9</option></select>
        <input type="number" id="${prefix}ScalpNextValue" min="1" step="any" style="width:110px" value="${Number(v) > 0 ? v : ""}">
      </div>`;
}
function scalpNextValue(root, prefix) {
  const m = root.querySelector("#" + prefix + "ScalpNextMode").value;
  const v = root.querySelector("#" + prefix + "ScalpNextValue").value;
  return m === "TARGET" ? "TARGET:" + (Number(v) > 0 ? v : 0) : (m && Number(v) > 0 ? m + ":" + v : "");
}
"use strict";

// NOTE on identity: live events from eventBridge.js carry `engine` = the
// underlying's tgPrefix (e.g. "ZINCMINI") — not the PM2 process name, and
// not strategy-specific. If the same underlying is ever run under two
// strategies at once, a tick is applied to every card for that underlying
// — the same ambiguity the existing Telegram alerts already have (they key
// off tgPrefix too). Not a regression introduced here.

const grid       = document.getElementById("instrumentGrid");
const hedgePairsPanel = document.getElementById("hedgePairsPanel");
const hedgePairsGrid  = document.getElementById("hedgePairsGrid");
const linkedPairsGrid = document.getElementById("linkedPairsGrid");   // linked hedge-pair legs (ordinary engines grouped by hedgeGroup)
const dualHedgePanel  = document.getElementById("dualHedgePanel");
const dualHedgeGrid   = document.getElementById("dualHedgeGrid");
const logStream  = document.getElementById("logStream");
const connStatus = document.getElementById("connStatus");
const totalPnlEl = document.getElementById("totalSessionPnl");
const engineCountEl = document.getElementById("engineCount");
const autoscrollToggle = document.getElementById("autoscrollToggle");
const refreshBtn = document.getElementById("refreshBtn");
const layoutEditToggle = document.getElementById("layoutEditToggle");
const layoutResetBtn = document.getElementById("layoutResetBtn");
const tokenBtn = document.getElementById("tokenBtn");
const tokenDot = document.getElementById("tokenDot");
const tokenLabel = document.getElementById("tokenLabel");
const tokenPanel = document.getElementById("tokenPanel");
const tokenAccountList = document.getElementById("tokenAccountList");
const appRoot = document.getElementById("appRoot");
const lockScreen = document.getElementById("lockScreen");
const lockDots = document.getElementById("lockDots");
const lockError = document.getElementById("lockError");
const lockSubtitle = document.getElementById("lockSubtitle");
const lockKeypad = document.getElementById("lockKeypad");

let instruments = []; // [{name, underlying, strategy, status, live, ...}]
const sessionPnlByUnderlying = new Map();

function fmtSigned(n) {
  const v = Number(n) || 0;
  return (v >= 0 ? "+" : "") + v.toFixed(0);
}

function cls(n) {
  if (n > 0) return "pos";
  if (n < 0) return "neg";
  return "flat";
}

// ── instrument cards ────────────────────────────────────────────────────
function candleOhlcText(k) {
  const f = v => Number(v).toFixed(2);
  return `candle O:${f(k.o)} H:${f(k.h)} L:${f(k.l)} C:${f(k.c)}`;
}
function cardId(inst) { return `card-${escHtml(inst.name)}`; }

// ── day change (vs previous close, like Kite's watchlist) ───────────────────
const dayRef = {};   // process name -> previous close
async function loadDayRef() {
  try {
    const r = await fetch("/api/daychange");
    if (!r.ok) return;
    const d = await r.json();
    Object.keys(dayRef).forEach(k => delete dayRef[k]);
    Object.assign(dayRef, d);
    instruments.forEach(i => { const el = document.getElementById(cardId(i)); const pe = el && el.querySelector('[data-role="price"]'); if (pe && Number.isFinite(Number(pe.textContent))) paintPrice(el, i, Number(pe.textContent)); });
    dualHedges.forEach(d => { const el = document.getElementById(`dh-${d.name}`); const pe = el && el.querySelector('[data-role="price"]'); if (pe && Number.isFinite(Number(pe.textContent))) paintPrice(el, { name: d.name }, Number(pe.textContent)); });
    hedgePairs.forEach(p => { const el = document.getElementById(`hp-${p.name}`); const pe = el && el.querySelector('[data-role="price"]'); if (pe && Number.isFinite(Number(pe.textContent))) paintPrice(el, { name: p.name }, Number(pe.textContent)); });
  } catch { /* best effort */ }
}
// Day change of a price: { pts, pct, up } or null when the previous close isn't known.
window.dayChangeFor = (name, price) => {
  const ref = dayRef[name] && dayRef[name].prevClose;
  if (!Number.isFinite(ref) || !Number.isFinite(price)) return null;
  const pts = price - ref;
  return { pts, pct: ref ? (pts / ref) * 100 : 0, up: pts >= 0 };
};
window.fmtDayChange = c => c ? `${c.up ? "▲" : "▼"} ${c.pts >= 0 ? "+" : ""}${c.pts.toFixed(2)} (${c.pct >= 0 ? "+" : ""}${c.pct.toFixed(2)}%)` : "";
function paintPrice(el, inst, price) {
  const pe = el.querySelector('[data-role="price"]'), ce = el.querySelector('[data-role="chg"]');
  pe.textContent = Number(price).toFixed(2);
  const c = window.dayChangeFor(inst.name, Number(price));
  const cl = c ? (c.pts === 0 ? "flat" : c.up ? "up" : "down") : "";
  pe.classList.remove("up", "down", "flat"); if (cl) pe.classList.add(cl);
  if (ce) { ce.textContent = window.fmtDayChange(c); ce.className = `card-chg ${cl}`; }
}

let renderedInstrumentNames = null; // null = never rendered yet

// Target line on the instrument card: the armed take-profit level, its size in points, and (adaptive) the regime that
// picked it. Fed by the engine's TARGET event; a fixed target is also derived from the card's own config + the TICK's
// entry price, so it still shows after a dashboard reload. Hidden when flat.
function setCardTarget(inst, t) {
  const el = document.getElementById(cardId(inst));
  const te = el && el.querySelector('[data-role="target"]');
  if (!te) return;
  if (!t) { te.hidden = true; te.textContent = ""; delete te.dataset.mode; return; }
  const mode = t.mode === "adaptive" ? "adaptive" : t.mode === "scalp" ? "scalp" : "fixed";
  te.dataset.mode = mode;
  const pts = Number(t.points);
  te.textContent = `\u{1F3AF} ${Number(t.level).toFixed(2)}  \u00b7  ${Number.isFinite(pts) ? (Math.round(pts * 100) / 100) + " pts" : ""}  \u00b7  ${mode}${t.regime ? " " + t.regime : ""}`;
  te.hidden = false;
}
function targetFromConfig(inst, side, entry) {
  const pts = Number(inst.targetPoints);
  if (!side || !Number.isFinite(Number(entry)) || !(pts > 0)) return null;
  return { mode: "fixed", points: pts, level: side === "LONG" ? Number(entry) + pts : Number(entry) - pts };
}

function buildCard(inst) {
  const el = document.createElement("div");
  el.className = "card";
  el.id = cardId(inst);
  el.innerHTML = `
    <div class="card-top">
      <div class="card-id">
        <span class="card-underlying">${escHtml(inst.underlying)}</span>
        <span class="card-strategy">${escHtml(inst.strategy)}${candleTag(inst)}</span>
      </div>
      <div>
        <span class="status-pill ${inst.status === "online" ? "online" : "offline"}" data-role="status">${escHtml(inst.status)}</span>
        <span class="mode-pill ${inst.live ? "live" : ""}" data-role="mode">${inst.live ? "live" : "paper"}</span>
      </div>
    </div>
    <div class="card-price-row">
      <span class="state-marker flat" data-role="marker">●</span>
      <span class="card-price" data-role="price">—</span>
      <span class="card-chg" data-role="chg"></span>
    </div>
    <div class="card-target" data-role="target" hidden></div>
    <div class="pnl-row">
      <div class="pnl-box">
        <span class="pnl-label">Unrealized</span>
        <span class="pnl-value flat" data-role="upnl">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">Session</span>
        <span class="pnl-value flat" data-role="session">+0</span>
      </div>
    </div>
    <div class="card-controls">
      <button class="btn btn-start" data-action="start">Start</button>
      <button class="btn btn-stop" data-action="stop">Stop</button>
      <button class="btn btn-restart" data-action="restart">Restart</button>
      <button class="btn btn-exit" data-action="exit" title="Close all positions, log MANUAL EXIT, then shut down">Exit</button>
      <button class="btn btn-chart" data-action="chart">Chart</button>
    </div>
  `;
  el.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", () => {
      if (btn.dataset.action === "chart") { window.openInstrumentChart && window.openInstrumentChart(inst); return; }
      control(inst.name, btn.dataset.action, el);
    });
  });
  return el;
}

// The Hedge Pairs panel is visible when either kind of pair exists: classic pair processes or linked-pair legs.
let linkedLegCount = 0;
function syncHedgePairsPanel() { hedgePairsPanel.style.display = (hedgePairs.length || linkedLegCount) ? "" : "none"; }

function renderInstruments() {
  // Linked hedge-pair legs are ordinary engines (same cards, same live updates) but live in the Hedge Pairs panel, not here.
  const plain = instruments.filter(i => !i.hedgeGroup), linked = instruments.filter(i => i.hedgeGroup);
  linkedLegCount = linked.length;
  syncHedgePairsPanel();
  if (instruments.length === 0) {
    grid.innerHTML = `<div class="empty-state">No engines detected — waiting on PM2...</div>`;
    linkedPairsGrid.innerHTML = "";
    engineCountEl.textContent = "0";
    renderedInstrumentNames = null;
    return;
  }

  engineCountEl.textContent = String(plain.length);

  const currentNames = instruments.map(i => `${i.name}${i.hedgeGroup ? "@" + i.hedgeGroup : ""}`).sort().join(",");
  const sameSet = renderedInstrumentNames === currentNames;

  if (!sameSet) {
    // Real change in what's running (added/removed engine, or first load)
    // — full rebuild is correct here, there's nothing live to preserve for
    // a card that didn't exist a moment ago.
    grid.innerHTML = plain.length ? "" : `<div class="empty-state">No standalone engines</div>`;
    for (const inst of plain) {
      grid.appendChild(buildCard(inst));
      loadEngineState(inst);
    }
    linkedPairsGrid.innerHTML = "";
    for (const g of [...new Set(linked.map(i => i.hedgeGroup))]) {
      const head = document.createElement("div");
      head.className = "tb-form-hint";
      head.style.cssText = "grid-column:1/-1;padding:8px 4px 0";
      head.textContent = `LINKED HEDGE PAIR \u00b7 ${g} \u2014 opposite directions = hedged (no stop), same direction = stop active`;
      linkedPairsGrid.appendChild(head);
      for (const inst of linked.filter(i => i.hedgeGroup === g).sort((x, y) => String(x.hedgeRole).localeCompare(String(y.hedgeRole)))) {
        linkedPairsGrid.appendChild(buildCard(inst));
        loadEngineState(inst);
      }
    }
    renderedInstrumentNames = currentNames;
    return;
  }

  // Same instruments still running — patch status/mode pills in place only.
  // This is the fix for values going blank after a while: the 30s periodic
  // resync used to call this and blow away every card (innerHTML = ""),
  // resetting price/marker/uPnl to placeholders until the next WS tick
  // arrived — which could be minutes away on a 15m timeframe. Now a
  // resync that doesn't actually change anything touches nothing live.
  instruments.forEach(inst => {
    const el = document.getElementById(cardId(inst));
    if (!el) return;
    const statusEl = el.querySelector('[data-role="status"]');
    statusEl.textContent = inst.status;
    statusEl.className = `status-pill ${inst.status === "online" ? "online" : "offline"}`;
    const modeEl = el.querySelector('[data-role="mode"]');
    modeEl.textContent = inst.live ? "Live" : "Paper";
    modeEl.className = `mode-pill ${inst.live ? "live" : ""}`;
  });
}

// ── hedge pair cards — main dashboard visibility (previously ONLY visible
// inside the Toolbox "⇄ hedge pairs" modal, which meant a hedge pair
// process running live gave no signal at all on the primary operator
// view — reported directly). Card shell (status/lots/controls) polls the
// same /api/toolbox/hedgepairs list the toolbox modal uses, on the same
// 30s cadence as loadInstruments(), and reuses the generic /api/control
// endpoint for start/stop/restart (name-based, no dependency on the
// single-instrument getEngineProcesses() shape). The 4 PnL panes and the
// main Live Log panel are different: CHANGED Sep 2026 — hedgePairEngine.js
// still runs no live WS ticker (see its own header, still accurate), but
// now emits a per-leg TICK over the SAME eventBridge/WS every poll cycle
// (60s default) via REST LTP polling, same event type strategies.js's
// per-candle TICK already uses — reported directly, this was both "no
// visible logs at all from a running hedge pair" and "no live PnL on its
// card" at once, same root cause.
let hedgePairs = [];

// leg tgPrefix -> {pairName, leg:"core"|"hedge"} — rebuilt every
// loadHedgePairs() poll. Assumes tgPrefix === underlying + "_" + CORE/HEDGE
// (true for every pair running today, ZINC/ZINCMINI and NATURALGAS/
// NATGASMINI included — none of them override context.tgPrefix away from
// the raw underlying string in context.js). If a future pair's underlying
// DOES carry a tgPrefix override, its leg ticks just won't match a card
// here — same silent-no-op the TICK handler already falls back to for any
// unrecognized `msg.engine`, not a new failure mode.
let hedgePairLegIndex = new Map();
// tgPrefix -> last {uPnl, session} this session — survives individual TICK
// events arriving for only one leg at a time, so the aggregate panes always
// reflect both legs' latest known numbers, not just whichever leg just ticked.
const hedgePairLegPnl = new Map();

function buildHedgePairCard(p) {
  const el = document.createElement("div");
  el.className = "card";
  el.id = `hp-${p.name}`;
  el.innerHTML = `
    <div class="card-top">
      <div class="card-id">
        <span class="card-underlying">${p.coreUnderlying}/${p.hedgeUnderlying}</span>
        <span class="card-strategy">${p.hedgeRule === "BASE_LOSS" ? `hedge pair \u00b7 ${p.coreSide || ""} core \u00b7 check ${p.checkMin}m` : `hedge pair \u00b7 unwind:${p.unwindMode}`}</span>
      </div>
      <div>
        <span class="status-pill ${p.status === "online" ? "online" : "offline"}" data-role="status">${p.status}</span>
        <span class="mode-pill ${p.live ? "live" : ""}">${p.live ? "live" : "paper"}</span>
      </div>
    </div>
    <div class="card-price-row">
      <span class="state-marker flat" data-role="marker">\u25cf</span>
      <span class="card-price" data-role="price">\u2014</span>
      <span class="card-chg" data-role="chg"></span>
    </div>
    <div class="card-strategy" style="margin:2px 0 6px">${p.hedgeRule === "BASE_LOSS" ? `${p.coreLots} lot \u00b7 NRML core + MIS hedge (one account)` : `core ${p.coreLots} lot NRML \u00b7 hedge ${p.hedgeLots} lots`}</div>
    <div class="pnl-row">
      <div class="pnl-box">
        <span class="pnl-label">${p.hedgeRule === "BASE_LOSS" ? `${p.coreUnderlying} core (NRML)` : `${p.coreUnderlying} (full lot)`}</span>
        <span class="pnl-value flat" data-role="core-pnl">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">${p.hedgeRule === "BASE_LOSS" ? `${p.hedgeUnderlying} hedge (MIS)` : `${p.hedgeUnderlying} (mini lot)`}</span>
        <span class="pnl-value flat" data-role="hedge-pnl">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">Unrealized</span>
        <span class="pnl-value flat" data-role="unrealized">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">Realized</span>
        <span class="pnl-value flat" data-role="realized">+0</span>
      </div>
    </div>
    <div class="card-controls">
      <button class="btn btn-start" data-action="start">Start</button>
      <button class="btn btn-stop" data-action="stop">Stop</button>
      <button class="btn btn-restart" data-action="restart">Restart</button>
      <button class="btn btn-exit" data-action="exit" title="Close all positions, log MANUAL EXIT, then shut down">Exit</button>
      <button class="btn btn-chart" data-action="chart">Chart</button>
    </div>
  `;
  el.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", () => {
      if (btn.dataset.action === "chart") { window.openInstrumentChart && window.openInstrumentChart(hedgePairChartInst(p)); return; }
      control(p.name, btn.dataset.action, el);
    });
  });
  return el;
}
function hedgePairChartInst(p) {
  return { name: p.name, underlying: p.coreUnderlying, strategy: "HEDGE_PAIR", label: "HEDGE PAIR", candleType: "RAW", timeframe: p.hedgeRule === "BASE_LOSS" ? "5m" : "15m", pair: true };
}

// Called from handleEvent() for any TICK/ENTRY/EXIT whose msg.engine
// matches a known hedge-pair leg tgPrefix. uPnl/session default to the
// leg's last-known values (from hedgePairLegPnl) when an ENTRY/EXIT event
// doesn't carry them, so an entry on one leg doesn't blank the other leg's
// still-valid numbers.
function updateHedgePairLeg(engine, uPnl, session) {
  const hit = hedgePairLegIndex.get(engine);
  if (!hit) return;
  if (uPnl !== undefined) hedgePairLegPnl.set(engine, { uPnl: uPnl || 0, session: session || 0 });

  const el = document.getElementById(`hp-${hit.pairName}`);
  if (!el) return;

  const own = hedgePairLegPnl.get(engine) || { uPnl: 0, session: 0 };
  const ownEl = el.querySelector(`[data-role="${hit.leg}-pnl"]`);
  if (ownEl) { ownEl.textContent = fmtSigned(own.session); ownEl.className = `pnl-value ${cls(own.session)}`; }

  const coreKey  = `${hit.core}_CORE`, hedgeKey = `${hit.hedge}_HEDGE`;
  const c1 = hedgePairLegPnl.get(coreKey)  || { uPnl: 0, session: 0 };
  const c2 = hedgePairLegPnl.get(hedgeKey) || { uPnl: 0, session: 0 };
  const totalUnrealized = c1.uPnl + c2.uPnl;
  const totalRealized   = (c1.session - c1.uPnl) + (c2.session - c2.uPnl);

  const uEl = el.querySelector('[data-role="unrealized"]');
  if (uEl) { uEl.textContent = fmtSigned(totalUnrealized); uEl.className = `pnl-value ${cls(totalUnrealized)}`; }
  const rEl = el.querySelector('[data-role="realized"]');
  if (rEl) { rEl.textContent = fmtSigned(totalRealized); rEl.className = `pnl-value ${cls(totalRealized)}`; }
}

async function loadHedgePairs() {
  try {
    const data = await (await fetch("/api/toolbox/hedgepairs")).json();
    hedgePairs = data.pairs || [];
    if (hedgePairs.length === 0) {
      hedgePairsGrid.innerHTML = "";
      syncHedgePairsPanel();   // stays visible while linked-pair legs exist
      return;
    }
    syncHedgePairsPanel();
    hedgePairsGrid.innerHTML = "";
    hedgePairLegIndex = new Map();
    hedgePairs.forEach(p => {
      hedgePairsGrid.appendChild(buildHedgePairCard(p));
      const legMeta = { pairName: p.name, core: p.coreUnderlying, hedge: p.hedgeUnderlying };
      hedgePairLegIndex.set(`${p.coreUnderlying}_CORE`,   { ...legMeta, leg: "core" });
      hedgePairLegIndex.set(`${p.hedgeUnderlying}_HEDGE`, { ...legMeta, leg: "hedge" });
    });
    hedgePairs.forEach(p => { updateHedgePairLeg(`${p.coreUnderlying}_CORE`, undefined, undefined); updateHedgePairLeg(`${p.hedgeUnderlying}_HEDGE`, undefined, undefined); });
  } catch (err) {
    // Best-effort, same as loadEngineState — a failed poll just leaves the
    // panel as it was rather than erroring the whole dashboard load.
  }
}

// ── dual hedge cards — same main-dashboard-visibility treatment as hedge
// pair cards above (mirrors that block exactly), for the same reason: a
// dual-hedge deployment running live previously gave no signal at all on
// the primary operator view, only inside the Toolbox "⇅ dual hedge" modal.
// One real difference from hedge pairs: BOTH legs of a dual-hedge
// deployment trade the SAME underlying (see dualHedgeEngine.js's header)
// — dualHedgeContext.js suffixes tgPrefix as `${underlying}_DH_LONG` /
// `${underlying}_DH_SHORT` specifically so the two legs' events don't
// collide with each other OR with a plain single-account engine on that
// same underlying (which would just be `${underlying}` with no suffix).
let dualHedges = [];
let dualHedgeLegIndex = new Map(); // tgPrefix -> {dealName, leg:"long"|"short"}
const dualHedgeLegPnl = new Map(); // tgPrefix -> last {uPnl, session}
const pmaLegState = new Map();
let pmaLastPrice = new Map();     // underlying -> last LTP

function dualHedgeStrategyText(d) {
  if (d.strategy === "REALIZE") {
    return `realize & re-open \u00b7 closes a leg at +\u20b9${d.realizeRupees || 3000} then re-opens it (NRML)${d.lossAlertRupees ? ` \u00b7 loss alert -\u20b9${d.lossAlertRupees}` : ""} \u00b7 losing leg never closed`;
  }
  if (d.strategy === "PRICE_MA") {
    const carry = d.carry !== false, extras = [Number(d.pnlBand) > 0 ? `band ${d.pnlBand}pt` : "", Number(d.pnlSmooth) > 1 ? `smooth ${d.pnlSmooth}` : "", Number(d.checkMin) > 1 ? `check ${d.checkMin}m` : "", String(d.hedgeContract || "SAME").toUpperCase() !== "SAME" ? `hedge ${String(d.hedgeContract).toUpperCase() === "NEXT" ? "next month" : d.hedgeContract}` : ""].filter(Boolean);
    return `Hedge \u00b7 ${carry ? `NRML bases hedged by MIS till ${d.eodTime || "EOD"}` : `MIS bases @${d.baseTime} hedged by NRML till ${d.eodTime || "EOD"}`}${extras.length ? ` \u00b7 ${extras.join(" \u00b7 ")}` : ""}`;
  }
  if (d.strategy === "BIAS") {
    const unwind = d.unwindMode === "EOD_ONLY" ? "held to EOD" : "unwinds when the band flips back";
    return `dual bias hedge \u00b7 core: ${d.coreSignal === "DAILY_DSB" ? "daily DSB (HA)" : "daily HA"} @${d.entryTime} \u00b7 hedge: ${d.bandTimeframe}${d.bandHa ? " HA" : ""} band (${unwind}) \u00b7 ${d.coreEod === "CARRY" ? "core carried (NRML)" : `flat ${d.eodTime || "EOD"}${d.coreEod === "CLOSE_MIS" ? " (MIS)" : ""}`}`;
  }
  return `dual hedge \u00b7 stop:${d.slMode === "ATR" ? `${d.atrSlMult}x ATR/${d.atrTimeframe}` : `\u20b9${d.maxLoss}`} \u00b7 tp:\u20b9${d.takeProfit}${d.rangeSize ? ` \u00b7 range:${d.rangeSize}` : ""} (armed only after a flip)${d.gapCapture ? ` \u00b7 gap capture ${d.gcEntry}\u2192${d.gcExit}` : ""}`;
}

function buildDualHedgeCard(d) {
  const el = document.createElement("div");
  el.className = "card";
  el.id = `dh-${d.name}`;
  el.innerHTML = `
    <div class="card-top">
      <div class="card-id">
        <span class="card-underlying">${d.underlying}</span>
        <span class="card-strategy">${dualHedgeStrategyText(d)}</span>
      </div>
      <div>
        <span class="status-pill ${d.status === "online" ? "online" : "offline"}" data-role="status">${d.status}</span>
        <span class="mode-pill ${d.live ? "live" : ""}">${d.live ? "live" : "paper"}</span>
      </div>
    </div>
    <div class="card-price-row">
      <span class="state-marker flat" data-role="marker">\u25cf</span>
      <span class="card-price" data-role="price">\u2014</span>
      <span class="card-chg" data-role="chg"></span>
    </div>
    <div class="card-strategy" style="margin:2px 0 6px">LONG:${d.longUser} \u00b7 SHORT:${d.shortUser} \u00b7 ${d.lots} lot ${d.strategy === "PRICE_MA" ? "each" : d.strategy === "BIAS" ? (d.coreEod === "CARRY" ? "each \u00b7 core carried" : "each \u00b7 flat at EOD") : "NRML each"}</div>
    ${d.strategy === "PRICE_MA" ? `<div class="pnl-row">
      <div class="pnl-box"><span class="pnl-label">LONG base (${d.longUser})</span><span class="pnl-value flat" data-role="LONG_BASE-pnl">+0</span><span class="pnl-label" data-role="LONG_BASE-pos">flat</span></div>
      <div class="pnl-box"><span class="pnl-label">LONG hedge (${d.longUser})</span><span class="pnl-value flat" data-role="LONG_HEDGE-pnl">+0</span><span class="pnl-label" data-role="LONG_HEDGE-pos">flat</span></div>
    </div>
    <div class="pnl-row">
      <div class="pnl-box"><span class="pnl-label">LONG unrealized</span><span class="pnl-value flat" data-role="LONG-acct-u">+0</span></div>
      <div class="pnl-box"><span class="pnl-label">LONG realized</span><span class="pnl-value flat" data-role="LONG-acct-r">+0</span></div>
    </div>
    <div class="pnl-row">
      <div class="pnl-box"><span class="pnl-label">SHORT base (${d.shortUser})</span><span class="pnl-value flat" data-role="SHORT_BASE-pnl">+0</span><span class="pnl-label" data-role="SHORT_BASE-pos">flat</span></div>
      <div class="pnl-box"><span class="pnl-label">SHORT hedge (${d.shortUser})</span><span class="pnl-value flat" data-role="SHORT_HEDGE-pnl">+0</span><span class="pnl-label" data-role="SHORT_HEDGE-pos">flat</span></div>
    </div>
    <div class="pnl-row">
      <div class="pnl-box"><span class="pnl-label">SHORT unrealized</span><span class="pnl-value flat" data-role="SHORT-acct-u">+0</span></div>
      <div class="pnl-box"><span class="pnl-label">SHORT realized</span><span class="pnl-value flat" data-role="SHORT-acct-r">+0</span></div>
    </div>
    <div class="pnl-row">
      <div class="pnl-box"><span class="pnl-label">LTP</span><span class="pnl-value flat" data-role="pma-ltp">-</span></div>
      <div class="pnl-box"><span class="pnl-label">Total unrealized</span><span class="pnl-value flat" data-role="unrealized">+0</span></div>
      <div class="pnl-box"><span class="pnl-label">Realized</span><span class="pnl-value flat" data-role="realized">+0</span></div>
      <div class="pnl-box"><span class="pnl-label">Net</span><span class="pnl-value flat" data-role="net">+0</span></div>
    </div>` : `    <div class="pnl-row">
      <div class="pnl-box">
        <span class="pnl-label">LONG (${d.longUser})</span>
        <span class="pnl-value flat" data-role="long-pnl">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">SHORT (${d.shortUser})</span>
        <span class="pnl-value flat" data-role="short-pnl">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">Unrealized</span>
        <span class="pnl-value flat" data-role="unrealized">+0</span>
      </div>
      <div class="pnl-box">
        <span class="pnl-label">Realized</span>
        <span class="pnl-value flat" data-role="realized">+0</span>
      </div>
    </div>`}
    <div class="card-controls">
      <button class="btn btn-start" data-action="start">Start</button>
      <button class="btn btn-stop" data-action="stop">Stop</button>
      <button class="btn btn-restart" data-action="restart">Restart</button>
      <button class="btn btn-exit" data-action="exit" title="Close all positions, log MANUAL EXIT, then shut down">Exit</button>
      <button class="btn btn-chart" data-action="chart">Chart</button>
    </div>
  `;
  el.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", () => {
      if (btn.dataset.action === "chart") { window.openInstrumentChart && window.openInstrumentChart(dualHedgeChartInst(d)); return; }
      control(d.name, btn.dataset.action, el);
    });
  });
  return el;
}

// The chart for a dual hedge deployment: the instrument on the hedge band's timeframe with the Dynamic Step Band, live price from the long leg.
function dualHedgeChartInst(d) {
  return { name: d.name, underlying: d.underlying, strategy: "DYNAMIC_MID_COLOR", label: "DUAL HEDGE", candleType: d.bandHa ? "HA" : "RAW", timeframe: d.bandTimeframe, bandStep: d.bandStep || null, dual: true };
}

// Same shape as updateHedgePairLeg() — see that function's own comment.
function updateDualHedgeLeg(engine, uPnl, session) {
  const hit = dualHedgeLegIndex.get(engine);
  if (!hit) return;
  if (uPnl !== undefined) dualHedgeLegPnl.set(engine, { uPnl: uPnl || 0, session: session || 0 });

  const el = document.getElementById(`dh-${hit.dealName}`);
  if (!el) return;

  const own = dualHedgeLegPnl.get(engine) || { uPnl: 0, session: 0 };
  const ownEl = el.querySelector(`[data-role="${hit.leg}-pnl"]`);
  if (ownEl) { ownEl.textContent = fmtSigned(own.session); ownEl.className = `pnl-value ${cls(own.session)}`; }

  const longKey = `${hit.underlying}_DH_LONG`, shortKey = `${hit.underlying}_DH_SHORT`;
  const c1 = dualHedgeLegPnl.get(longKey)  || { uPnl: 0, session: 0 };
  const c2 = dualHedgeLegPnl.get(shortKey) || { uPnl: 0, session: 0 };
  const totalUnrealized = c1.uPnl + c2.uPnl;
  const totalRealized   = (c1.session - c1.uPnl) + (c2.session - c2.uPnl);

  const uEl = el.querySelector('[data-role="unrealized"]');
  if (uEl) { uEl.textContent = fmtSigned(totalUnrealized); uEl.className = `pnl-value ${cls(totalUnrealized)}`; }
  const rEl = el.querySelector('[data-role="realized"]');
  if (rEl) { rEl.textContent = fmtSigned(totalRealized); rEl.className = `pnl-value ${cls(totalRealized)}`; }
}

const PMA_KEYS = ["LONG_BASE", "LONG_HEDGE", "SHORT_BASE", "SHORT_HEDGE"];
function updatePmaLeg(msg) {
  const m = /^(.+)_PMA_(LONG_BASE|LONG_HEDGE|SHORT_BASE|SHORT_HEDGE)$/.exec(String(msg.engine || ""));
  if (!m) return false;
  const [, underlying, key] = m;
  pmaLegState.set(msg.engine, { uPnl: Number(msg.uPnl) || 0, session: Number(msg.session) || 0, position: msg.position || null, entryPrice: msg.entryPrice });
  if (Number.isFinite(Number(msg.price)) && /BASE$/.test(key)) pmaLastPrice.set(underlying, Number(msg.price));   // the LTP box is the base contract (a hedge on another expiry has its own price)
  paintPmaCards(underlying);
  return true;
}
function paintPmaCards(underlying) {
  dualHedges.filter(d => d.strategy === "PRICE_MA" && d.underlying === underlying).forEach(d => {
    const el = document.getElementById(`dh-${d.name}`); if (!el) return;
    let u = 0, s = 0; const au = { LONG: 0, SHORT: 0 }, an = { LONG: 0, SHORT: 0 };   // per-account unrealized (base + hedge) and net (unrealized + realized)
    PMA_KEYS.forEach(k => {
      const st = pmaLegState.get(`${underlying}_PMA_${k}`) || { uPnl: 0, session: 0, position: null };
      u += st.uPnl; s += st.session; au[k.split("_")[0]] += st.uPnl; an[k.split("_")[0]] += st.session;
      const pEl = el.querySelector(`[data-role="${k}-pnl"]`);
      if (pEl) { pEl.textContent = fmtSigned(st.session); pEl.className = `pnl-value ${cls(st.session)}`; }
      const posEl = el.querySelector(`[data-role="${k}-pos"]`);
      if (posEl) posEl.textContent = st.position ? `${st.position} @${Number(st.entryPrice).toFixed(2)}` : "flat";
    });
    const set = (role, v) => { const e = el.querySelector(`[data-role="${role}"]`); if (e) { e.textContent = fmtSigned(v); e.className = `pnl-value ${cls(v)}`; } };
    set("unrealized", u); set("realized", s - u); set("net", s);
    ["LONG", "SHORT"].forEach(a => { set(`${a}-acct-u`, au[a]); set(`${a}-acct-r`, an[a] - au[a]); });
    const l = el.querySelector('[data-role="pma-ltp"]'); const px = pmaLastPrice.get(underlying);
    if (l && px !== undefined) l.textContent = px.toFixed(2);
  });
}

async function loadDualHedges() {
  try {
    const data = await (await fetch("/api/toolbox/dualhedge")).json();
    dualHedges = data.deployments || [];
    if (dualHedges.length === 0) {
      dualHedgePanel.style.display = "none";
      return;
    }
    dualHedgePanel.style.display = "";
    dualHedgeGrid.innerHTML = "";
    dualHedgeLegIndex = new Map();
    dualHedges.forEach(d => {
      dualHedgeGrid.appendChild(buildDualHedgeCard(d));
      const legMeta = { dealName: d.name, underlying: d.underlying };
      dualHedgeLegIndex.set(`${d.underlying}_DH_LONG`,  { ...legMeta, leg: "long" });
      dualHedgeLegIndex.set(`${d.underlying}_DH_SHORT`, { ...legMeta, leg: "short" });
    });
    // The grid was just rebuilt with +0 placeholders: paint the last known numbers straight back (otherwise it blanks until the next tick).
    dualHedges.forEach(d => { if (d.strategy === "PRICE_MA") paintPmaCards(d.underlying); });
    dualHedges.forEach(d => { updateDualHedgeLeg(`${d.underlying}_DH_LONG`, undefined, undefined); updateDualHedgeLeg(`${d.underlying}_DH_SHORT`, undefined, undefined); });
  } catch (err) {
    // best-effort, same as loadHedgePairs
  }
}

async function loadEngineState(inst) {
  try {
    const res = await fetch(`/api/state/${encodeURIComponent(inst.underlying)}/${encodeURIComponent(inst.strategy)}?candle=${encodeURIComponent(inst.candleType || "")}`);
    const state = await res.json();
    const el = document.getElementById(cardId(inst));
    if (el && el.dataset.tickSeen) return;   // a live/replayed TICK already filled this card — don't overwrite it with the stored value
    const session = state.realizedToday || 0;
    sessionPnlByUnderlying.set(inst.name, session);
    updateCardPnl(inst.underlying, null, session, inst.name);
    updateTotalPnl();
  } catch { /* best-effort initial load */ }
}

// Cards for an event: matched by process name when the engine sent one (two strategies on the same
// underlying are separate cards), else by underlying (engines started before proc was sent).
function cardsForEvent(underlying, proc) {
  const byProc = proc ? instruments.filter(i => i.name === proc) : [];
  return byProc.length ? byProc : instruments.filter(i => i.underlying === underlying);
}

function updateCardPnl(underlying, uPnl, session, proc) {
  cardsForEvent(underlying, proc)
    .forEach(i => {
      const el = document.getElementById(cardId(i));
      if (!el) return;
      if (uPnl !== null) {
        const uEl = el.querySelector('[data-role="upnl"]');
        uEl.textContent = fmtSigned(uPnl);
        uEl.className = `pnl-value ${cls(uPnl)}`;
      }
      const sEl = el.querySelector('[data-role="session"]');
      sEl.textContent = fmtSigned(session);
      sEl.className = `pnl-value ${cls(session)}`;
    });
}

function updateTotalPnl() {
  let total = 0;
  sessionPnlByUnderlying.forEach(v => total += v);
  totalPnlEl.textContent = fmtSigned(total);
  totalPnlEl.className = `session-value ${cls(total)}`;
}

function flashCards(underlying, direction, proc) {
  cardsForEvent(underlying, proc)
    .forEach(i => {
      const el = document.getElementById(cardId(i));
      if (!el) return;
      el.classList.remove("flash-up", "flash-down");
      void el.offsetWidth; // restart animation
      el.classList.add(direction > 0 ? "flash-up" : "flash-down");
      setTimeout(() => el.classList.remove("flash-up", "flash-down"), 900);
    });
}

const EXIT_CONFIRM = name => `Exit ${name}?\n\nThis closes ALL its open positions at market (carried NRML positions too), logs MANUAL EXIT with the time, then shuts the engine down. Start it again manually when you want it back.`;
async function control(name, action, cardEl) {
  if (action === "exit" && !window.confirm(EXIT_CONFIRM(name))) return;
  cardEl.style.opacity = "0.6";
  try {
    const res = await fetch("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, action }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      appendLog({ type: "ERROR", text: `Control failed (${name} ${action}): ${err.error || res.statusText}` });
    } else {
      appendLog({ type: "SYS", text: `${name} — ${action} sent` });
      setTimeout(loadInstruments, 1500);
    }
  } catch (err) {
    appendLog({ type: "ERROR", text: `Control failed (${name} ${action}): ${err.message}` });
  } finally {
    cardEl.style.opacity = "1";
  }
}

let instLoadFails = 0, instRetryTimer = null;
async function loadInstruments() {
  try {
    const res = await fetch("/api/instruments");
    if (res.status === 401) return;   // locked: the session is re-validated on unlock, which reloads everything
    if (!res.ok) throw new Error(`server returned ${res.status}`);
    instruments = await res.json();
    instLoadFails = 0;
    renderInstruments();
  } catch (err) {
    // Network-level failure (server restarting, phone asleep / network switch): retry quietly, log only the first time.
    if (instLoadFails++ === 0) appendLog({ type: "ERROR", text: `Failed to load instrument list: ${err.message} — retrying` });
    clearTimeout(instRetryTimer);
    instRetryTimer = setTimeout(loadInstruments, Math.min(2000 * instLoadFails, 15000));
  }
}
// Coming back to the tab (or the network returning) refreshes straight away instead of waiting for the next poll.
document.addEventListener("visibilitychange", () => { if (!document.hidden && appStarted) { loadInstruments(); } });
window.addEventListener("online", () => { if (appStarted) { loadInstruments(); } });

refreshBtn.addEventListener("click", () => { loadInstruments(); loadHedgePairs(); loadDualHedges(); });

// ── kite access token ───────────────────────────────────────────────────
// Unified panel: the app's own global account PLUS every Dual Hedge/Gap
// Capture user (they share one registry — see dualHedgeUsers.js's
// header) rendered as one list, each row wired the same way — a real <a>
// href set to Kite's real login URL (works as a normal link tap, no
// popup-blocker issues on mobile) that ALSO reveals an inline paste-back
// panel for pasting the request_token (or full redirect URL) Kite sends
// back. Previously this only existed per-account inside the Dual Hedge
// modal's separate "Manage Users" screen — moved up here so generating (or
// checking the freshness of) ANY account's token doesn't require first
// digging into that modal. tokenAccounts caches the last /api/token/status
// fetch so exchange handlers (added once per render) can look up the right
// endpoint/body shape for whichever row they belong to.
let tokenAccounts = [];

function tokenAccountDescriptor(u) {
  // u === null → the app's own global engineConfig account. Otherwise a
  // redacted dual-hedge/gap-capture user (from /api/token/status's users[]).
  if (u === null) {
    return {
      key: "global", label: "global account",
      hasApiKey: true, // /api/token/login-url itself 400s if API_KEY is unset; treat as "try it"
      hasAccessToken: tokenGlobalSet, tokenFresh: tokenGlobalFresh, accessTokenDate: tokenGlobalDate,
      loginUrlPath: "/api/token/login-url",
      exchangePath: "/api/token/exchange",
      buildBody: val => ({ input: val }),
    };
  }
  return {
    key: u.name, label: u.name,
    hasApiKey: u.hasApiKey, hasAccessToken: u.hasAccessToken, tokenFresh: u.tokenFresh, accessTokenDate: u.accessTokenDate,
    loginUrlPath: `/api/toolbox/dualhedge/users/${encodeURIComponent(u.name)}/login-url`,
    exchangePath: "/api/toolbox/dualhedge/users/token",
    buildBody: val => ({ name: u.name, requestToken: val }),
  };
}

let tokenGlobalSet = false, tokenGlobalFresh = false, tokenGlobalDate = null;

function renderTokenAccountRow(acc) {
  const statusClass = !acc.hasAccessToken ? "unset" : (acc.tokenFresh ? "set" : "stale");
  const statusText  = !acc.hasAccessToken ? "no token" : (acc.tokenFresh ? "fresh" : `stale — ${acc.accessTokenDate || "Unknown date"}`);
  const linkDisabled = !acc.hasApiKey;
  return `
    <div class="token-account-row">
      <div class="token-account-main">
        <span class="token-dot ${statusClass}"></span>
        <span class="token-account-label">${acc.label}</span>
        <span class="token-account-status">${statusText}</span>
      </div>
      <a class="token-account-link${linkDisabled ? " disabled" : ""}" id="tokenGenLink-${acc.key}"
         data-token-toggle="${acc.key}" href="#" target="_blank" rel="noopener">${linkDisabled ? "no API key" : "generate"}</a>
    </div>
    <div class="token-account-panel" id="tokenGenPanel-${acc.key}" style="display:none">
      <div class="token-panel-row">
        <input type="text" id="tokenGenInput-${acc.key}" class="token-input" placeholder="Paste request_token or redirect URL">
        <button class="btn btn-restart" data-token-exchange="${acc.key}">Exchange</button>
      </div>
      <div id="tokenGenErr-${acc.key}"></div>
    </div>`;
}

async function refreshTokenStatus() {
  try {
    const status = await (await fetch("/api/token/status")).json();
    tokenGlobalSet = status.set; tokenGlobalFresh = status.fresh; tokenGlobalDate = status.tokenDate;
    tokenAccounts = [tokenAccountDescriptor(null), ...(status.users || []).map(u => tokenAccountDescriptor(u))];

    // Badge: red the moment ANY account is stale/missing (global OR any
    // Dual Hedge/Gap Capture user) — not just the global one. Flips
    // automatically at the IST date rollover — see engineConfig.js's
    // isAccessTokenFresh() for why no separate EOD-triggered job is needed.
    const needsAttention = tokenAccounts.filter(a => !a.hasAccessToken || !a.tokenFresh);
    if (needsAttention.length === 0) {
      tokenDot.className = "token-dot set";
      tokenLabel.textContent = "Tokens fresh";
    } else {
      tokenDot.className = "token-dot unset";
      tokenLabel.textContent = needsAttention.length === 1 && needsAttention[0].key === "global"
        ? (tokenGlobalSet ? "Token stale" : "Generate token")
        : `${needsAttention.length} stale`;
    }

    tokenAccountList.innerHTML = tokenAccounts.map(renderTokenAccountRow).join("");

    // Prefetch each row's real login URL (pure local string build server-
    // side, no Kite network call — cheap to do for everyone up front, same
    // reasoning the old per-user Dual Hedge panel already used).
    tokenAccounts.filter(a => a.hasApiKey).forEach(async acc => {
      try {
        const data = await (await fetch(acc.loginUrlPath)).json();
        const link = tokenAccountList.querySelector(`#tokenGenLink-${CSS.escape(acc.key)}`);
        if (data.url && link) link.href = data.url;
      } catch { /* leave href as "#" — click still reveals the paste panel */ }
    });

    tokenAccountList.querySelectorAll("[data-token-toggle]").forEach(link => {
      link.addEventListener("click", () => {
        // Real navigation to Kite's login page happens via the href itself
        // (target="_blank") — this handler's only job is to also reveal
        // the paste-back panel for when they come back with a token.
        const panel = tokenAccountList.querySelector(`#tokenGenPanel-${CSS.escape(link.dataset.tokenToggle)}`);
        if (panel) panel.style.display = panel.style.display === "none" ? "" : "none";
      });
    });
    tokenAccountList.querySelectorAll("[data-token-exchange]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const key = btn.dataset.tokenExchange;
        const acc = tokenAccounts.find(a => a.key === key);
        const input = tokenAccountList.querySelector(`#tokenGenInput-${CSS.escape(key)}`);
        const errBox = tokenAccountList.querySelector(`#tokenGenErr-${CSS.escape(key)}`);
        const val = input.value.trim();
        if (!val || !acc) return;
        btn.disabled = true; btn.textContent = "...";
        try {
          const res = await fetch(acc.exchangePath, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(acc.buildBody(val)),
          });
          const data = await res.json();
          if (!res.ok) {
            errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed")}</div>`;
            btn.disabled = false; btn.textContent = "Exchange";
            return;
          }
          appendLog({ type: "SYS", text: `[token] ${acc.label} access token updated — restart engines to pick it up` });
          refreshTokenStatus();
        } catch (err) {
          errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
          btn.disabled = false; btn.textContent = "Exchange";
        }
      });
    });
  } catch {
    tokenDot.className = "token-dot";
    tokenLabel.textContent = "Generate token";
  }
}

tokenBtn.addEventListener("click", e => {
  e.preventDefault(); // href is a placeholder now — this button only toggles the panel, each row has its own real login link
  tokenPanel.classList.toggle("open");
});

// Two ways a Kite login can land back here:
//  (a) Redirect URL = /api/token/callback — the server already exchanged the
//      token and bounced to /?token=ok|error&account=NAME.
//  (b) Redirect URL = the dashboard root (http://localhost:4790/) — the URL
//      arrives with request_token in it and nothing has been exchanged yet, so
//      it's done here (this page is already logged in, so the /api routes are
//      reachable). `account` comes from the login link's redirect_params;
//      without it (an old bookmark) the token is treated as the global account's.
async function handleTokenRedirectParams() {
  const params = new URLSearchParams(location.search);

  if (params.has("request_token")) {
    const rt      = params.get("request_token");
    const account = params.get("account") || "global";
    history.replaceState({}, "", location.pathname);   // never leave the one-time token in the address bar
    try {
      const res = await fetch(
        account === "global" ? "/api/token/exchange" : "/api/toolbox/dualhedge/users/token",
        {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(account === "global" ? { input: rt } : { name: account, requestToken: rt }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "exchange failed");
      appendLog({ type: "SYS", text: `[token] ${account === "global" ? "global account" : account} access token captured and updated — restart engines to pick it up` });
    } catch (err) {
      appendLog({ type: "ERROR", text: `[token] ${account === "global" ? "global account" : account} auto-capture failed: ${escHtml(err.message)} — paste the redirect URL into that account's row instead` });
    }
    refreshTokenStatus();
    return;
  }

  if (!params.has("token")) return;
  const who = params.get("account") && params.get("account") !== "global" ? `${params.get("account")} ` : "";
  if (params.get("token") === "ok") {
    appendLog({ type: "SYS", text: `[token] ${who}access token captured and updated automatically — restart engines to pick it up` });
  } else {
    appendLog({ type: "ERROR", text: `[token] ${who}auto-capture failed: ${params.get("msg") || "Unknown error"}` });
  }
  history.replaceState({}, "", location.pathname);
  refreshTokenStatus();
}

// ── log stream ───────────────────────────────────────────────────────────
const MAX_LOG_LINES = 400;

function ts() {
  return new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });
}

// PM2 logs carry the engine's ANSI colour codes ("\x1b[32m ... \x1b[0m"); the ESC byte is often lost on the way, leaving
// literal "[32m" / "[0m" in the text. Render them as real colours (ESC optional), escaping everything else.
const ANSI_COLORS = { 30: "#6b7280", 31: "#f87171", 32: "#4ade80", 33: "#facc15", 34: "#60a5fa", 35: "#c084fc", 36: "#22d3ee", 37: "#e5e7eb",
  90: "#9ca3af", 91: "#fca5a5", 92: "#86efac", 93: "#fde047", 94: "#93c5fd", 95: "#d8b4fe", 96: "#67e8f9", 97: "#ffffff" };
// darker variants for light mode (the dark-mode greys/whites would vanish on a light background)
const ANSI_COLORS_LIGHT = { 30: "#4b5563", 31: "#b91c1c", 32: "#15803d", 33: "#a16207", 34: "#1d4ed8", 35: "#7e22ce", 36: "#0e7490", 37: "#374151",
  90: "#6b7280", 91: "#dc2626", 92: "#16a34a", 93: "#b45309", 94: "#2563eb", 95: "#9333ea", 96: "#0891b2", 97: "#111827" };
function ansiHtml(text) {
  const esc = String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let open = false, color = null, bold = false, dim = false, out = "", last = 0;
  const re = /\u001b?\[(\d{1,3}(?:;\d{1,3})*)m/g;
  const flush = () => { if (open) { out += "</span>"; open = false; } };
  const start = () => {
    if (!color && !bold && !dim) return;
    out += `<span style="${color ? "color:" + color + ";" : ""}${bold ? "font-weight:700;" : ""}${dim ? "opacity:.6;" : ""}">`; open = true;
  };
  let m;
  while ((m = re.exec(esc))) {
    out += esc.slice(last, m.index); last = re.lastIndex;
    flush();
    for (const code of m[1].split(";").map(Number)) {
      if (code === 0) { color = null; bold = false; dim = false; }
      else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) { bold = false; dim = false; }
      else if (code === 39) color = null;
      else if (ANSI_COLORS[code]) color = (window.TalgoTheme && window.TalgoTheme.isLight() ? ANSI_COLORS_LIGHT : ANSI_COLORS)[code];
    }
    start();
  }
  out += esc.slice(last);
  flush();
  return out;
}
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ── Strategy-specific settings (strategies/strategyParams.js): one generic form for every strategy that declares params ──
function spFormHtml(spec, values, prefix) {
  if (!spec) return "";
  const vals = values || {};
  const rows = spec.map(sp => {
    const id = `${prefix}_${sp.key}`, cur = vals[sp.key] !== undefined ? vals[sp.key] : "";
    const label = `<div class="tb-form-label">${escHtml(sp.label)} \u2014 ${escHtml(sp.help || "")} <span class="tb-native-tag">default ${escHtml(String(sp.default))}</span></div>`;
    if (sp.type === "enum") return `<div class="tb-form-row">${label}<select id="${id}"><option value="">Default (${escHtml(String(sp.default))})</option>${sp.choices.map(c => `<option value="${escHtml(String(c))}"${String(cur) === String(c) ? " selected" : ""}>${escHtml(String(c))}</option>`).join("")}</select></div>`;
    if (sp.type === "text") return `<div class="tb-form-row">${label}<input type="text" id="${id}" value="${escHtml(String(cur))}" placeholder="${escHtml(String(sp.default))}"></div>`;
    if (sp.type === "time") return `<div class="tb-form-row">${label}<input type="time" id="${id}" value="${escHtml(String(cur))}"></div>`;
    return `<div class="tb-form-row">${label}<input type="number" id="${id}" value="${escHtml(String(cur))}" placeholder="${escHtml(String(sp.default))}" min="${sp.min}" max="${sp.max}" step="${sp.type === "int" ? 1 : "any"}"></div>`;
  }).join("");
  return `<div class="tb-form-label" style="margin-top:10px;font-weight:600">Strategy settings (blank = default)</div>${rows}`;
}
// Only explicitly-filled fields are returned (blank = use the default); the server validates ranges and writes the env explicitly.
function spRead(root, spec, prefix) {
  const out = {};
  (spec || []).forEach(sp => {
    const el = root.querySelector(`#${prefix}_${sp.key}`);
    if (el && el.value !== "") out[sp.key] = el.value;
  });
  return out;
}

// Structured segments instead of one padded string — each field is its own
// non-breaking span, so the row wraps (if it must, on a narrow phone)
// between fields rather than splitting a number in half. Fixes the
// "+1300" landing on its own line that padStart+pre-wrap used to produce.
function logRowHtml(segments) {
  return segments.map(([cls, text]) => `<span class="${cls}">${escHtml(text)}</span>`).join("");
}

// Short fixed-width category label shown at the start of every log line —
// lets the eye scan the left edge of the panel and tell TICK/ENTRY/EXIT/
// SYS/ERROR apart without reading the row, since several types otherwise
// share the same pos/neg green-or-red coloring.
const CAT_LABEL = {
  TICK: "tick", ENTRY: "entry", EXIT: "exit", MODE: "mode",
  SHUTDOWN: "eod", SYS: "sys", ERROR: "err",
};

// Capitalise the first letter of a log message, and of the word after a
// leading "[tag] " prefix: "[dashboard] booting..." -> "[Dashboard] Booting...".
function capLog(t) {
  const m = String(t ?? "").match(/^(\[[^\]]*\]\s*)?(.*)$/s);
  const up = x => x.replace(/^[a-z]/, c => c.toUpperCase());
  return (m[1] || "").replace(/^\[([a-z])/, (_, c) => "[" + c.toUpperCase()) + up(m[2]);
}

function appendLog({ type, cssClass, text, instant, segments }) {
  const line = document.createElement("div");
  line.className = `log-line ${type.toLowerCase()} ${cssClass || ""}`.trim();
  if (instant) line.style.animation = "none", line.style.opacity = "1";
  const catLabel = CAT_LABEL[type] || type.toLowerCase();
  const catHtml = `<span class="lf-cat lf-cat-${type.toLowerCase()}">${catLabel}</span>`;
  if (segments) line.innerHTML = catHtml + logRowHtml(segments);
  else line.innerHTML = catHtml + `<span class="lf-text">${escHtml(capLog(text))}</span>`;
  logStream.appendChild(line);
  while (logStream.childElementCount > MAX_LOG_LINES) logStream.removeChild(logStream.firstChild);
  if (autoscrollToggle.checked) logStream.scrollTop = logStream.scrollHeight;
}

// ── websocket relay ──────────────────────────────────────────────────────
let socket = null;

function setConnStatus(state) {
  connStatus.classList.remove("live", "down");
  if (state === "live") {
    connStatus.classList.add("live");
    connStatus.querySelector(".conn-label").textContent = "Live";
  } else if (state === "down") {
    connStatus.classList.add("down");
    connStatus.querySelector(".conn-label").textContent = "Disconnected";
  } else {
    connStatus.querySelector(".conn-label").textContent = "Connecting";
  }
}

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${proto}//${location.host}/ws`);

  socket.addEventListener("open", () => { setConnStatus("live"); if (window.chartOnSocketOpen) window.chartOnSocketOpen(); });
  socket.addEventListener("close", () => { setConnStatus("down"); setTimeout(connect, 3000); });
  socket.addEventListener("error", () => socket.close());

  socket.addEventListener("message", ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleEvent(msg);
  });
}

let replayRemaining = 0;

window.wdSend = obj => { try { if (socket && socket.readyState === 1) { socket.send(JSON.stringify(obj)); return true; } } catch { /* ignore */ } return false; };

function handleEvent(msg) {
  if (msg.type === "DEPTH" || msg.type === "DEPTH_ERR") { if (window.chartOnDepth) window.chartOnDepth(msg); return; }
  if (msg.type === "HELLO") {
    replayRemaining = msg.replaying || 0;
    return;
  }
  // Live price stream (chart + card price). Never replayed, never logged.
  if (msg.type === "LTP") {
    if (window.chartOnLtp) window.chartOnLtp(msg);
    if (updatePmaLeg(msg)) return;
    { const dh = dualHedgeLegIndex.get(msg.engine); if (dh && dh.leg === "long") { const del = document.getElementById(`dh-${dh.dealName}`); if (del) paintPrice(del, { name: dh.dealName }, Number(msg.price)); } }
    { const hit = hedgePairLegIndex.get(msg.engine); if (hit && hit.leg === "core") { const pel = document.getElementById(`hp-${hit.pairName}`); if (pel) paintPrice(pel, { name: hit.pairName }, Number(msg.price)); } }
    cardsForEvent(msg.engine, msg.proc).forEach(i => {
      const el = document.getElementById(cardId(i));
      if (el) paintPrice(el, i, Number(msg.price));
      if (el && Number.isFinite(msg.uPnl)) {
        el.dataset.tickSeen = "1";
        const uEl = el.querySelector('[data-role="upnl"]');
        uEl.textContent = fmtSigned(msg.uPnl); uEl.className = `pnl-value ${cls(msg.uPnl)}`;
        if (Number.isFinite(msg.session)) {
          const sEl = el.querySelector('[data-role="session"]');
          sEl.textContent = fmtSigned(msg.session); sEl.className = `pnl-value ${cls(msg.session)}`;
          sessionPnlByUnderlying.set(msg.proc || i.name, msg.session);
        }
      }
    });
    updateTotalPnl();
    return;
  }
  const isReplay = replayRemaining > 0;
  if (isReplay) replayRemaining--;
  // Entry-gate block (see blockReport.js) — feeds the chart's Filters tab; not a log line.
  if (msg.type === "BLOCK") { if (!isReplay && window.chartOnBlock) window.chartOnBlock(msg); return; }

  const time = ts();

  if (msg.type === "TICK") {
    // DYNAMIC_MID_COLOR (and any future strategy that sets `color`) tags
    // its own TICK payload with a position-DIRECTION color (green=LONG,
    // red=SHORT, white=flat) rather than the default profit-direction
    // marker every other strategy gets. Reuses the existing up/down/flat
    // marker classes (already green/red/white) rather than adding new
    // CSS — just a different circle glyph so it doesn't read as a
    // profit/loss arrow when it isn't one.
    const hasDirectionColor = typeof msg.color === "string";
    const marker = hasDirectionColor
      ? "●"
      : (msg.position ? (msg.uPnl > 0 ? "▲" : msg.uPnl < 0 ? "▼" : "●") : "●");
    const markerCls = hasDirectionColor
      ? (msg.color === "green" ? "up" : msg.color === "red" ? "down" : "flat")
      : (marker === "▲" ? "up" : marker === "▼" ? "down" : "flat");
    const cardsForEngine = cardsForEvent(msg.engine, msg.proc);
    cardsForEngine.forEach(i => {
      const el = document.getElementById(cardId(i));
      if (!el) return;
      el.dataset.tickSeen = "1";
      paintPrice(el, i, Number(msg.price));
      const mEl = el.querySelector('[data-role="marker"]');
      mEl.textContent = marker;
      mEl.className = `state-marker ${markerCls}`;
      // flat -> no target; in a position with a configured fixed target and no TARGET event seen yet, derive it
      const tEl = el.querySelector('[data-role="target"]');
      if (!msg.position) setCardTarget(i, null);
      else if (tEl && tEl.hidden) setCardTarget(i, targetFromConfig(i, msg.position, msg.entryPrice));
    });
    updateCardPnl(msg.engine, msg.uPnl, msg.session, msg.proc);
    updateHedgePairLeg(msg.engine, msg.uPnl, msg.session);
    updateDualHedgeLeg(msg.engine, msg.uPnl, msg.session);
    if (!msg.proc) cardsForEngine.forEach(i => sessionPnlByUnderlying.delete(i.name));
    sessionPnlByUnderlying.set(msg.proc || msg.engine, msg.session);
    updateTotalPnl();

    // Hedge-pair legs (…_CORE / …_HEDGE): the tick only feeds the card above — it is not a log line (one row per tick per leg buried the real events).
    if (/_(CORE|HEDGE)$/.test(String(msg.engine || "")) && !/_PMA_/.test(String(msg.engine || ""))) return;

    const pnlCls = hasDirectionColor
      ? (msg.color === "green" ? "pos" : msg.color === "red" ? "neg" : "flat")
      : (msg.position ? cls(msg.uPnl) : "flat");
    appendLog({
      type: "TICK",
      cssClass: pnlCls,
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        [`lf-marker lf-marker-${markerCls}`, marker],
        ["lf-price", Number(msg.price).toFixed(2)],
        ["lf-num", fmtSigned(msg.uPnl)],
        ["lf-num lf-num-session", fmtSigned(msg.session)],
      ],
    });
    return;
  }

  if (msg.type === "TARGET") {
    cardsForEvent(msg.engine, msg.proc).forEach(i => setCardTarget(i, msg));
    appendLog({
      type: "ENTRY",
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        ["lf-tag", `\u{1F3AF} ${msg.mode === "adaptive" ? "ADAPTIVE " : msg.mode === "scalp" ? "SCALP " : ""}TARGET`],
        ["lf-price", `@ ${Number(msg.level).toFixed(2)}`],
        ["lf-meta", `${Math.round(Number(msg.points) * 100) / 100} pts${msg.regime ? " " + msg.regime : ""}`],
      ],
    });
    return;
  }

  if (msg.type === "ENTRY") {
    if (!isReplay) flashCards(msg.engine, 1, msg.proc);
    updateHedgePairLeg(msg.engine, undefined, undefined);
    updateDualHedgeLeg(msg.engine, undefined, undefined);
    // msg.arrow (▲/▼) is currently only sent by DYNAMIC_MID_COLOR — every
    // other strategy's ENTRY payload has no `arrow` field, so this is a
    // no-op for them (undefined -> empty prefix, unchanged tag).
    appendLog({
      type: "ENTRY",
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        ["lf-tag", `${msg.arrow ? msg.arrow + " " : ""}${msg.side} ENTRY`],
        ["lf-price", `@ ${Number(msg.price).toFixed(2)}`],
        ["lf-meta", `Tr:${msg.trail != null ? Number(msg.trail).toFixed(2) : "-"}`],
        ...(msg.candle ? [["lf-meta", candleOhlcText(msg.candle)]] : []),
      ],
    });
    return;
  }

  if (msg.type === "EXIT") {
    cardsForEvent(msg.engine, msg.proc).forEach(i => setCardTarget(i, null));
    if (!isReplay) flashCards(msg.engine, msg.pnl >= 0 ? 1 : -1, msg.proc);
    updateHedgePairLeg(msg.engine, 0, msg.session);
    updateDualHedgeLeg(msg.engine, 0, msg.session);
    if (!msg.proc) cardsForEvent(msg.engine).forEach(i => sessionPnlByUnderlying.delete(i.name));
    sessionPnlByUnderlying.set(msg.proc || msg.engine, msg.session);
    updateTotalPnl();
    appendLog({
      type: "EXIT",
      cssClass: cls(msg.pnl),
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        ["lf-tag", `${msg.side} ${msg.action}`],
        ["lf-price", `@ ${Number(msg.price).toFixed(2)}`],
        ["lf-meta", msg.reason],
        ["lf-num", `pnl:${fmtSigned(msg.pnl)}`],
        ["lf-num", `sess:${fmtSigned(msg.session)}`],
      ],
    });
    return;
  }

  if (msg.type === "MODE") {
    appendLog({
      type: "MODE",
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        ["lf-tag", msg.label],
        ["lf-meta", msg.detail],
      ],
    });
    return;
  }

  if (msg.type === "SHUTDOWN") {
    // EOD session end — separate from the EXIT event a closed position
    // already produced (positions.js emits that one). This just marks the
    // instrument offline immediately instead of waiting for the next PM2
    // status poll (up to 30s), and logs a clear session-summary line.
    if (!isReplay) {
      instruments
        .filter(i => i.underlying === msg.engine)
        .forEach(i => {
          const el = document.getElementById(cardId(i));
          if (!el) return;
          const statusEl = el.querySelector('[data-role="status"]');
          if (statusEl) { statusEl.textContent = "Offline"; statusEl.className = "status-pill offline"; }
        });
    }
    appendLog({
      type: "SHUTDOWN",
      cssClass: cls(msg.pnl),
      instant: isReplay,
      segments: [
        ["lf-engine", msg.engine],
        ["lf-time", time],
        ["lf-tag", "EOD SHUTDOWN"],
        ["lf-meta", msg.positionLeftOpen ? "position left open — check manually" : `${msg.trades} trades${msg.winRate == null ? "" : `  ${msg.winRate}% win`}`],
        ["lf-num", `pnl:${fmtSigned(msg.pnl)}`],
      ],
    });
    return;
  }
}

// ── freeform dashboard layout (drag + resize any panel) ─────────────────
// Off by default (the plain CSS grid auto-flow keeps working exactly as
// before) — toggled on via the "layout" button in the tabbar. Positions/
// sizes are per-browser (localStorage), not synced anywhere — this is a
// personal arrangement preference, same scope as e.g. autoscrollToggle.
// Once turned on for the first time, freeform stays on for that browser
// (a saved layout existing IS the signal — see reapplySavedLayoutIfAny()
// below) even across reloads; "reset" clears it back to the plain grid.
const LAYOUT_STORAGE_KEY = "talgox_dashboard_layout_v1";
let layoutEditMode = false;
let layoutZTop = 10;

function loadSavedLayout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) || "{}"); }
  catch { return {}; }
}
function saveLayout(layout) {
  try { localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout)); }
  catch { /* storage full/unavailable (e.g. private browsing) — layout just won't persist across reloads, still works this session */ }
}
function dashboardPanels() {
  return Array.from(dashboardView.querySelectorAll(":scope > .panel"));
}

// Freezes each currently-visible panel's rendered position/size (from
// normal grid flow, or from a PREVIOUS freeform session) into absolute
// px — but only for panels that don't already have a saved entry, so
// turning freeform on doesn't jump anything, and a panel that only just
// became visible (hedgePairsPanel/dualHedgePanel toggle display:none -> ""
// once real deployments exist) still gets a sane starting spot instead of
// overlapping everything else at 0,0.
function freezeCurrentPositions(saved) {
  const containerRect = dashboardView.getBoundingClientRect();
  dashboardPanels().forEach(panel => {
    if (panel.style.display === "none" || saved[panel.id]) return;
    const r = panel.getBoundingClientRect();
    saved[panel.id] = {
      left: Math.round(r.left - containerRect.left + dashboardView.scrollLeft),
      top: Math.round(r.top - containerRect.top + dashboardView.scrollTop),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  });
  return saved;
}

function applyLayout(layout) {
  let maxBottom = 0;
  dashboardPanels().forEach(panel => {
    const pos = layout[panel.id];
    if (!pos) return;
    panel.style.left = pos.left + "px";
    panel.style.top = pos.top + "px";
    panel.style.width = pos.width + "px";
    panel.style.height = pos.height + "px";
    if (panel.style.display !== "none") maxBottom = Math.max(maxBottom, pos.top + pos.height);
  });
  dashboardView.style.minHeight = (maxBottom + 40) + "px";
}

function ensureResizeHandle(panel) {
  if (panel.querySelector(":scope > .panel-resize-handle")) return;
  const handle = document.createElement("div");
  handle.className = "panel-resize-handle";
  panel.appendChild(handle);
}

function wirePanelDragAndResize(panel) {
  if (panel.dataset.layoutWired) return;
  panel.dataset.layoutWired = "1";
  ensureResizeHandle(panel);
  const head = panel.querySelector(":scope > .panel-head");
  const resizeHandle = panel.querySelector(":scope > .panel-resize-handle");

  function persist() {
    const layout = loadSavedLayout();
    layout[panel.id] = { left: panel.offsetLeft, top: panel.offsetTop, width: panel.offsetWidth, height: panel.offsetHeight };
    saveLayout(layout);
    applyLayout(layout); // recompute container min-height against the new bounds
  }

  head?.addEventListener("pointerdown", e => {
    if (!layoutEditMode) return;
    if (e.target.closest("button, input, label")) return; // don't hijack the refresh/autoscroll controls living in the same head
    e.preventDefault();
    panel.style.zIndex = String(++layoutZTop);
    const startX = e.clientX, startY = e.clientY;
    const startLeft = panel.offsetLeft, startTop = panel.offsetTop;
    head.setPointerCapture(e.pointerId);
    function onMove(ev) {
      panel.style.left = Math.max(0, startLeft + (ev.clientX - startX)) + "px";
      panel.style.top  = Math.max(0, startTop  + (ev.clientY - startY)) + "px";
    }
    function onUp() {
      head.removeEventListener("pointermove", onMove);
      persist();
    }
    head.addEventListener("pointermove", onMove);
    head.addEventListener("pointerup", onUp, { once: true });
  });

  resizeHandle.addEventListener("pointerdown", e => {
    if (!layoutEditMode) return;
    e.preventDefault();
    e.stopPropagation(); // don't also trigger the drag handler above
    panel.style.zIndex = String(++layoutZTop);
    const startX = e.clientX, startY = e.clientY;
    const startWidth = panel.offsetWidth, startHeight = panel.offsetHeight;
    resizeHandle.setPointerCapture(e.pointerId);
    function onMove(ev) {
      panel.style.width  = Math.max(240, startWidth  + (ev.clientX - startX)) + "px";
      panel.style.height = Math.max(140, startHeight + (ev.clientY - startY)) + "px";
    }
    function onUp() {
      resizeHandle.removeEventListener("pointermove", onMove);
      persist();
    }
    resizeHandle.addEventListener("pointermove", onMove);
    resizeHandle.addEventListener("pointerup", onUp, { once: true });
  });
}

// ── freeform CARD layout (drag + resize the boxes INSIDE each pane) ───────
// Same idea as the panel layout above, one level down: instrument / hedge-pair / dual-hedge
// cards become absolutely positioned inside their grid once arranged. Positions are per
// browser (localStorage), keyed by card id, and re-applied whenever a grid re-renders its
// cards (MutationObserver) so the 30s resync / start-stop never undoes an arrangement.
const CANDLE_TEXT = { RAW: "Raw", HA: "Heikin-Ashi", RANGE: "Range bars" };
const NATIVE_HA = new Set(["DYNAMIC_BAND","DYNAMIC_MID_COLOR","DYNAMIC_MID_COLOR_HL","DSB_GREY","ALMA_BAND","ALMA_DSB","DSB_DUAL","ALMA_FAST","ALMA_DUAL_BAND_SMA5","DUAL_ST_CHOP","MA_SLOPE","MA_SLOPE_SCALP","MA_SLOPE_PURE","MA_SLOPE_HM","HILEGA_MILEGA","DPI_TREND_MEANREV","DPI_MEANREV","ALMA_TRI_BAND","ALMA_PRO_FAST","ALMA_PRO_SLOW","PURE_HA"]);
function nativeCandleOf(strategy) { return NATIVE_HA.has(strategy) ? "HA" : "RAW"; }
window.nativeCandleOf = nativeCandleOf;
function candleText(inst) {
  const t = inst.candleType || nativeCandleOf(inst.strategy);
  return CANDLE_TEXT[t] + (t === "RANGE" ? ` (range ${inst.rangeSize ?? "ATR default"})` : "") + (inst.candleType && inst.candleType !== nativeCandleOf(inst.strategy) ? " — overrides the strategy's native " + CANDLE_TEXT[nativeCandleOf(inst.strategy)] : "");
}
function candleTag(inst) {
  const t = inst.candleType || nativeCandleOf(inst.strategy);
  return ` <span class="candle-tag">${t === "RANGE" ? "RNG" : t}</span>`;
}
const CARD_LAYOUT_KEY = "talgox_card_layout_v1";
const cardGrids = () => Array.from(document.querySelectorAll("#dashboardView .instrument-grid"));
function loadCardLayout() { try { return JSON.parse(localStorage.getItem(CARD_LAYOUT_KEY) || "{}"); } catch { return {}; } }
function saveCardLayout(l) { try { localStorage.setItem(CARD_LAYOUT_KEY, JSON.stringify(l)); } catch { /* not persisted this session only */ } }
const gridCards = g => Array.from(g.querySelectorAll(":scope > .card"));

// Measure cards while the grid is still in normal flow, store any that have no entry yet.
function freezeCardPositions() {
  const saved = loadCardLayout();
  cardGrids().forEach(g => {
    if (g.classList.contains("cards-freeform")) return;   // already positioned
    const gr = g.getBoundingClientRect();
    gridCards(g).forEach(card => {
      if (saved[card.id]) return;
      const r = card.getBoundingClientRect();
      if (!r.width) return;   // grid is in a hidden pane — placed later when it shows
      saved[card.id] = { left: Math.round(r.left - gr.left + g.scrollLeft), top: Math.round(r.top - gr.top + g.scrollTop), width: Math.round(r.width), height: Math.round(r.height) };
    });
  });
  saveCardLayout(saved);
}

function applyCardLayout(g) {
  if (!g.classList.contains("cards-freeform")) return;
  const saved = loadCardLayout();
  let bottom = 0;
  const cards = gridCards(g);
  cards.forEach(card => {
    ensureCardHandle(card);
    wireCard(card);
    const p = saved[card.id];
    if (p) { card.style.left = p.left + "px"; card.style.top = p.top + "px"; card.style.width = p.width + "px"; card.style.height = p.height + "px"; bottom = Math.max(bottom, p.top + p.height); }
  });
  // cards with no saved spot yet (new deployment): stack them under the arranged ones
  let y = bottom ? bottom + 16 : 0;
  cards.forEach(card => {
    if (saved[card.id]) return;
    card.style.left = "0px"; card.style.top = y + "px"; card.style.width = "280px"; card.style.height = "";
    y += (card.offsetHeight || 160) + 16;
    bottom = Math.max(bottom, y);
  });
  g.style.minHeight = (bottom + 18) + "px";
}

function ensureCardHandle(card) {
  if (card.querySelector(":scope > .card-resize-handle")) return;
  const h = document.createElement("div");
  h.className = "card-resize-handle";
  card.appendChild(h);
}

function wireCard(card) {
  if (card.dataset.cardWired) return;
  card.dataset.cardWired = "1";
  const grid = card.parentElement;
  function persist() {
    const l = loadCardLayout();
    l[card.id] = { left: card.offsetLeft, top: card.offsetTop, width: card.offsetWidth, height: card.offsetHeight };
    saveCardLayout(l);
    applyCardLayout(card.parentElement);
  }
  card.addEventListener("pointerdown", e => {
    if (!layoutEditMode || !card.parentElement.classList.contains("cards-freeform")) return;
    const onHandle = e.target.closest(".card-resize-handle");
    if (!onHandle && e.target.closest("button, input, select, a, label")) return;
    e.preventDefault();
    e.stopPropagation();
    card.style.zIndex = String(++layoutZTop);
    const sx = e.clientX, sy = e.clientY, sl = card.offsetLeft, st = card.offsetTop, sw = card.offsetWidth, sh = card.offsetHeight;
    card.setPointerCapture(e.pointerId);
    const move = ev => {
      if (onHandle) { card.style.width = Math.max(220, sw + ev.clientX - sx) + "px"; card.style.height = Math.max(120, sh + ev.clientY - sy) + "px"; }
      else { card.style.left = Math.max(0, sl + ev.clientX - sx) + "px"; card.style.top = Math.max(0, st + ev.clientY - sy) + "px"; }
    };
    card.addEventListener("pointermove", move);
    card.addEventListener("pointerup", () => { card.removeEventListener("pointermove", move); persist(); }, { once: true });
  });
}

function enterCardFreeform() {
  freezeCardPositions();
  cardGrids().forEach(g => { g.classList.add("cards-freeform"); applyCardLayout(g); });
}
function resetCardLayout() {
  try { localStorage.removeItem(CARD_LAYOUT_KEY); } catch { /* nothing to clear */ }
  cardGrids().forEach(g => {
    g.classList.remove("cards-freeform");
    g.style.minHeight = "";
    gridCards(g).forEach(c => { c.style.left = c.style.top = c.style.width = c.style.height = c.style.zIndex = ""; });
  });
}
// re-apply after any re-render of a grid's cards
const cardGridObserver = new MutationObserver(muts => {
  new Set(muts.map(m => m.target)).forEach(g => { if (g.classList && g.classList.contains("instrument-grid")) applyCardLayout(g); });
});
cardGrids().forEach(g => cardGridObserver.observe(g, { childList: true }));

function enterLayoutEditMode() {
  // Capture each panel's CURRENT position/size FIRST, while the container
  // is still the plain CSS grid (position:static) — freezeCurrentPositions()
  // reads getBoundingClientRect(), and that has to happen BEFORE
  // .layout-freeform is added, because that class is what switches panels
  // to position:absolute. Adding it first (the original bug) collapsed
  // every panel to the same top-left spot before we ever measured it, so
  // "current position" was already garbage — that's what caused the
  // jumbling on entering edit mode, and Live Log (last in the HTML, so it
  // paints over earlier siblings by default) visually swallowing
  // Instruments once both were stuck at that same wrong spot.
  const layout = freezeCurrentPositions(loadSavedLayout());
  freezeCardPositions();   // measure the boxes inside each pane too, while still in normal flow
  layoutEditMode = true;
  dashboardView.classList.add("layout-freeform", "layout-edit-mode");
  layoutEditToggle.textContent = "\u2713 done";
  layoutResetBtn.style.display = "";
  saveLayout(layout);
  applyLayout(layout);
  dashboardPanels().forEach(wirePanelDragAndResize);
  enterCardFreeform();
}
function exitLayoutEditMode() {
  layoutEditMode = false;
  dashboardView.classList.remove("layout-edit-mode");
  layoutEditToggle.textContent = "\u26f6 layout";
  // freeform positioning itself stays applied — that IS the point, the
  // custom arrangement should survive leaving edit mode. Only the drag/
  // resize AFFORDANCES (dashed outline, move cursor, resize handles) turn
  // off, via the layout-edit-mode class alone.
}
layoutEditToggle?.addEventListener("click", () => { layoutEditMode ? exitLayoutEditMode() : enterLayoutEditMode(); });
layoutResetBtn?.addEventListener("click", () => {
  try { localStorage.removeItem(LAYOUT_STORAGE_KEY); } catch { /* nothing to clear */ }
  dashboardView.classList.remove("layout-freeform", "layout-edit-mode");
  dashboardView.style.minHeight = "";
  dashboardPanels().forEach(panel => {
    panel.style.left = panel.style.top = panel.style.width = panel.style.height = panel.style.zIndex = "";
  });
  resetCardLayout();
  layoutEditMode = false;
  layoutEditToggle.textContent = "\u26f6 layout";
  layoutResetBtn.style.display = "none";
});

// Re-applies a PREVIOUSLY saved layout on boot, if this browser has one —
// covers a page reload while freeform was already on. A panel that toggles
// visible later (real hedge-pair/dual-hedge deployments showing up after
// boot) picks its own starting spot the next time edit mode is opened;
// until then it just renders wherever the plain grid flow would put it,
// since .layout-freeform positions ONLY the panels present in `saved`.
function reapplySavedLayoutIfAny() {
  if (Object.keys(loadCardLayout()).length) cardGrids().forEach(g => { g.classList.add("cards-freeform"); applyCardLayout(g); });
  const saved = loadSavedLayout();
  if (Object.keys(saved).length === 0) return;
  dashboardView.classList.add("layout-freeform");
  dashboardPanels().forEach(ensureResizeHandle);
  applyLayout(saved);
  layoutResetBtn.style.display = "";
}

// ── boot (behind the PIN lock) ──────────────────────────────────────────
let appStarted = false;
function startApp() {
  if (appStarted) {   // re-locking doesn't tear down the live WS/polling — just re-covers the UI; on unlock, refresh what the locked session could not fetch
    loadInstruments(); loadHedgePairs(); loadDualHedges();
    return;
  }
  appStarted = true;
  appendLog({ type: "SYS", text: `[dashboard] booting...` });
  loadInstruments();
  loadHedgePairs();
  loadDualHedges();
  loadDayRef(); setInterval(loadDayRef, 60000);
  connect();
  refreshTokenStatus();
  handleTokenRedirectParams();
  reapplySavedLayoutIfAny();
  setInterval(loadInstruments, 30000); // periodic resync in case PM2 state changed outside the dashboard
  setInterval(loadHedgePairs, 30000);
  setInterval(loadDualHedges, 30000);
}

function revealApp(instant) {
  if (instant) {
    lockScreen.style.display = "none";
    appRoot.classList.add("unlocked");
    startApp();
    resetIdleTimer();
    return;
  }
  playUnlockSequence();
}

function playUnlockSequence() {
  pinUnlocked = true;
  // 1. dots + keypad fade out (no "access granted" card any more)
  lockDots.classList.add("exit");
  lockKeypad.classList.add("exit");

  // 2. the TALGO-X reveal fades in as the lock screen fades away, the app starting up behind it
  setTimeout(() => {
    playBannerReveal();
  }, 200);
}

// Same TALGO-X wordmark reveal the Toolbox opens with — banner only, none of the toolbox's loading /
// PM2 checklist. Fades in over the lock screen, plays, then fades out to reveal the dashboard.
async function playBannerReveal() {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  try {
    tbBanner.textContent = TB_BANNER_TEXT;
    tbChecklist.innerHTML = "";
    tbBoot.classList.remove("pin-out");
    tbBoot.classList.add("playing", "pin-in");
    tbBanner.style.animation = "none";
    void tbBanner.offsetWidth;
    tbBanner.style.animation = "";
    // The lock screen stays fully opaque underneath while the cover fades in — only once the cover is solid
    // is the lock removed, so the dashboard is never visible between the two.
    await wait(480);
    lockScreen.style.display = "none";
    appRoot.classList.add("unlocked");   // the dashboard builds itself behind the now-opaque cover, unseen
    startApp();
    await wait(1250);
    tbBoot.classList.remove("pin-in");
    tbBoot.classList.add("pin-out");     // cover fades out onto a ready dashboard
    await wait(650);
  } finally {
    lockScreen.style.display = "none";
    appRoot.classList.add("unlocked");
    tbBoot.classList.remove("playing", "pin-in", "pin-out");
    resetIdleTimer();
  }
}

// ── PIN lock ─────────────────────────────────────────────────────────────
let pinLength = 4;
let pinBuffer = "";
let pinLocked = false;
let pinUnlocked = false;

function renderDots() {
  lockDots.innerHTML = "";
  for (let i = 0; i < pinLength; i++) {
    const dot = document.createElement("div");
    dot.className = "lock-dot" + (i < pinBuffer.length ? " filled" : "");
    lockDots.appendChild(dot);
  }
}

function showLockError(text, isLockout) {
  lockError.textContent = text;
  lockError.classList.add("show");
  if (!isLockout) setTimeout(() => lockError.classList.remove("show"), 2200);
}

function shakeAndClear() {
  lockDots.classList.add("shake");
  setTimeout(() => {
    lockDots.classList.remove("shake");
    pinBuffer = "";
    renderDots();
  }, 420);
}

function setLocked(ms) {
  pinLocked = true;
  lockKeypad.style.opacity = "0.4";
  lockKeypad.style.pointerEvents = "none";
  const until = Date.now() + ms;
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (remaining <= 0) {
      pinLocked = false;
      lockKeypad.style.opacity = "1";
      lockKeypad.style.pointerEvents = "auto";
      lockError.classList.remove("show");
      return;
    }
    showLockError(`too many attempts — wait ${remaining}s`, true);
    setTimeout(tick, 1000);
  };
  tick();
}

async function submitPin() {
  try {
    const res = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: pinBuffer }),
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      revealApp(false);
      return;
    }
    if (res.status === 429) {
      shakeAndClear();
      setLocked(data.lockedForMs || 30000);
      return;
    }
    shakeAndClear();
    showLockError(
      data.attemptsLeft != null ? `Incorrect pin — ${data.attemptsLeft} attempt(s) left` : "Incorrect pin"
    );
  } catch (err) {
    shakeAndClear();
    showLockError("verify failed — check connection");
  }
}

function pressKey(key) {
  if (pinLocked || pinUnlocked) return;
  if (key === "del") {
    pinBuffer = pinBuffer.slice(0, -1);
    renderDots();
    return;
  }
  if (pinBuffer.length >= pinLength) return;
  pinBuffer += key;
  renderDots();
  if (pinBuffer.length === pinLength) submitPin();
}

lockKeypad.addEventListener("click", e => {
  const btn = e.target.closest(".key[data-key]");
  if (btn) pressKey(btn.dataset.key);
});

document.addEventListener("keydown", e => {
  if (lockScreen.style.display === "none") return;
  if (/^[0-9]$/.test(e.key)) pressKey(e.key);
  else if (e.key === "Backspace") pressKey("del");
});

let authEnabledFlag = true;

// ── inactivity auto-lock ─────────────────────────────────────────────────
// Re-locks after 2 minutes of no interaction. This is a real re-lock, not
// cosmetic — /api/auth/lock invalidates the session server-side first, so
// the old session can't be used even if someone inspects the request. The
// background WS/polling started by startApp() is deliberately left running
// through a re-lock (like a phone screen locking — data keeps flowing
// underneath, only the display is covered) rather than torn down and
// reconnected, which would add a lot of complexity for a single-operator
// tool. Only active when a PIN is actually configured — no idle timer to
// speak of when auth is disabled.
const IDLE_LIMIT_MS = 2 * 60 * 1000;
let idleTimer = null;

function resetIdleTimer() {
  if (!authEnabledFlag) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(relock, IDLE_LIMIT_MS);
}

["mousemove", "keydown", "touchstart", "click", "scroll", "wheel"].forEach(evt => {
  document.addEventListener(evt, () => {
    if (appRoot.classList.contains("unlocked")) resetIdleTimer();
  }, { passive: true });
});

async function relock() {
  clearTimeout(idleTimer);
  try { await fetch("/api/auth/lock", { method: "POST" }); } catch { /* re-show the lock screen either way */ }

  appRoot.classList.remove("unlocked");
  lockScreen.style.display = "";
  lockScreen.classList.remove("unlocking");
  lockDots.classList.remove("exit");
  lockKeypad.classList.remove("exit");
  lockKeypad.style.opacity = "1";
  lockKeypad.style.pointerEvents = "auto";
  lockSubtitle.textContent = "Session timed out — enter pin to continue";
  pinBuffer = "";
  pinUnlocked = false;
  renderDots();
}

async function initAuth() {
  try {
    const status = await (await fetch("/api/auth/status")).json();
    authEnabledFlag = status.enabled;
    if (!status.enabled) { revealApp(true); return; }
    if (status.authenticated) { revealApp(true); return; }

    pinLength = status.pinLength || 4;
    renderDots();
    if (status.locked) setLocked(status.lockedForMs || 30000);
  } catch {
    lockSubtitle.textContent = "Could not reach server — retrying...";
    setTimeout(initAuth, 3000);
  }
}

// ── toolbox tab ──────────────────────────────────────────────────────────
const tabDashboard = document.getElementById("tabDashboard");
const tabToolbox = document.getElementById("tabToolbox");
const tabRisk = document.getElementById("tabRisk");
const dashboardView = document.getElementById("dashboardView");
const toolboxView = document.getElementById("toolboxView");
const riskView = document.getElementById("riskView");
const tbBoot = document.getElementById("tbBoot");
const tbBanner = document.getElementById("tbBanner");
const tbChecklist = document.getElementById("tbChecklist");
const toolboxList = document.getElementById("toolboxList");
const toolboxRefreshBtn = document.getElementById("toolboxRefreshBtn");
const riskList = document.getElementById("riskList");
const riskRefreshBtn = document.getElementById("riskRefreshBtn");
const tbSelectAll = document.getElementById("tbSelectAll");
const tbStart = document.getElementById("tbStart");
const tbStop = document.getElementById("tbStop");
const tbRestart = document.getElementById("tbRestart");
const tbMode = document.getElementById("tbMode");
const tbDelete = document.getElementById("tbDelete");
const tbLogsModal = document.getElementById("tbLogsModal");
const tbLogsTitle = document.getElementById("tbLogsTitle");
const tbLogsBody = document.getElementById("tbLogsBody");
const tbLogsClose = document.getElementById("tbLogsClose");
const tbModeModal = document.getElementById("tbModeModal");
const tbModeBody = document.getElementById("tbModeBody");
const tbModeClose = document.getElementById("tbModeClose");

// Rendered as real bold text rather than the CLI's block-character ANSI
// Shadow art — block-drawing glyphs (█ ╚ ╝ etc.) don't have consistent
// coverage across mobile browser fonts and came out jagged/uneven with the
// glow applied. Same "TALGO-X" reveal moment, same wordmark styling used
// everywhere else in this dashboard, just without depending on a font's
// Unicode box-drawing support to look clean.
const TB_BANNER_TEXT = "TALGO-X";

let toolboxBootPlayed = false;
let toolboxBooting = false;
let toolboxInstruments = [];
let riskInstruments = [];

const tabAi = document.getElementById("tabAi");
const aiView = document.getElementById("aiView");
const tabRiskObs = document.getElementById("tabRiskObs");
const riskObsView = document.getElementById("riskObsView");
function switchTab(tab) {
  const tabs = { dashboard: [tabDashboard, dashboardView], toolbox: [tabToolbox, toolboxView], risk: [tabRisk, riskView], riskobs: [tabRiskObs, riskObsView], ai: [tabAi, aiView] };
  for (const [name, [btn, view]] of Object.entries(tabs)) {
    btn.classList.toggle("active", name === tab);
    if (name !== tab) view.style.display = "none";
  }
  if (tab === "dashboard") { dashboardView.style.display = ""; return; }
  if (tab === "risk") { riskView.style.display = ""; loadRiskList(); return; }
  if (tab === "riskobs") { riskObsView.style.display = ""; startRiskObs(); return; }
  stopRiskObs();
  if (tab === "ai") { aiView.style.display = ""; loadAiSummary(aiSummaryDays); loadAiTrades(); return; }
  if (toolboxBooting) return;
  if (toolboxBootPlayed) {
    toolboxView.style.display = "";
    loadToolboxList();
  } else {
    playToolboxBoot();
  }
}

tabDashboard.addEventListener("click", () => switchTab("dashboard"));
tabToolbox.addEventListener("click", () => switchTab("toolbox"));
tabRisk.addEventListener("click", () => switchTab("risk"));
tabRiskObs.addEventListener("click", () => switchTab("riskobs"));
tabAi.addEventListener("click", () => switchTab("ai"));
document.getElementById("aiRefreshBtn").addEventListener("click", () => { loadAiSummary(aiSummaryDays); loadAiTrades(); });

async function loadRiskList() {
  try {
    riskInstruments = await (await fetch("/api/instruments")).json();
    renderRiskList();
  } catch (err) {
    riskList.innerHTML = `<div class="empty-state">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

function renderRiskList() {
  if (riskInstruments.length === 0) {
    riskList.innerHTML = `<div class="empty-state">No engines detected</div>`;
    return;
  }
  riskList.innerHTML = "";
  riskInstruments.forEach(inst => {
    const row = document.createElement("div");
    row.className = "tb-row tb-row-risk";
    const chopOn = (inst.strategy === "ALMA_PRO_FAST" || inst.strategy === "ALMA_PRO_SLOW") ? inst.almaChopFilterEnabled !== false : inst.chopFilterEnabled !== false;
    const badges = [
      `<span class="mode-pill ${chopOn ? "live" : ""}">chop ${chopOn ? "on" : "off"}</span>`,
      `<span class="mode-pill ${inst.disableDoubleOrders ? "" : "live"}">double ${inst.disableDoubleOrders ? "off" : "on"}</span>`,
      `<span class="mode-pill ${inst.volumeFilterEnabled ? "live" : ""}">vol ${inst.volumeFilterEnabled ? `sma${inst.volumeSmaPeriod ?? 20}` : "off"}</span>`,
      `<span class="mode-pill ${inst.longCandleFilterEnabled !== false ? "live" : ""}">long-candle ${inst.longCandleFilterEnabled !== false ? "on" : "off"}</span>`,
      `<span class="mode-pill ${inst.dailyHaGateEnabled !== false ? "live" : ""}">dailyha ${inst.dailyHaGateEnabled !== false ? "on" : "off"}</span>`,
    ];
    if (inst.strategy === "PURE_HA") badges.push(`<span class="mode-pill">flip ${inst.flipConfirmCandles ?? 1}</span>`);
    if (inst.hedgeGroup) badges.push(`<span class="mode-pill">hedge pair ${escHtml(inst.hedgeGroup)} \u00b7 leg ${escHtml(inst.hedgeRole || "?")}</span>`);
    if (inst.strategy === "DAILY_HA_BIAS" && inst.biasPeriod === "WEEKLY") badges.push(`<span class="mode-pill">weekly bias</span>`);
    if (inst.strategy === "DAILY_HA_BIAS") badges.push(`<span class="mode-pill">entry ${inst.dailyBiasEntryTime || "10:00"} \u00b7 ${inst.dailyBiasCandle === "CURRENT" ? "today's candle" : "prev candle"}</span>`);
    else if (inst.entryTime) badges.push(`<span class="mode-pill">entry \u2265 ${inst.entryTime}</span>`);
    if (inst.riskObserver) badges.push(`<span class="mode-pill">risk observer</span>`);
    if (inst.slDisabled) badges.push(`<span class="mode-pill live">no stop-loss</span>`);
    else if (inst.hardSlRupees) badges.push(`<span class="mode-pill">hard SL \u20b9${inst.hardSlRupees}</span>`);
    else if (inst.atrSlMult) badges.push(`<span class="mode-pill">atr ${inst.atrSlMult}x</span>`);
    if (inst.dsbExitMode === "SL") badges.push(`<span class="mode-pill live">exit: SL only</span>`);
    if (inst.scalpTarget) badges.push(`<span class="mode-pill live">scalp \u20b9${inst.scalpTarget}${inst.scalpStopDay ? " · stop day" : (inst.scalpNext ? " · then " + (inst.scalpNext === "TARGET:0" ? "no target" : inst.scalpNext.replace("TARGET:", "tgt \u20b9").replace("SL:", "SL \u20b9")) : "")}</span>`);
    if (inst.maxProfitTrades) badges.push(`<span class="mode-pill">max ${inst.maxProfitTrades} profit trades/day</span>`);
    if (inst.maxLosingTrades) badges.push(`<span class="mode-pill">max ${inst.maxLosingTrades} losing trades/day</span>`);
    if (inst.maxLosingSwitches) badges.push(`<span class="mode-pill">max ${inst.maxLosingSwitches} losing flips/day</span>`);
    if (inst.maxDailyLoss) badges.push(`<span class="mode-pill">maxloss -₹${inst.maxDailyLoss}</span>`);
    row.innerHTML = `
      <div class="tb-row-id">
        <span class="tb-underlying">${escHtml(inst.underlying)}</span>
        <span class="tb-strategy">${escHtml(inst.strategy)}${candleTag(inst)}</span>
      </div>
      <div class="tb-row-pills" style="flex-wrap:wrap">${badges.join("")}</div>
      <button class="tb-row-edit" data-name="${escHtml(inst.name)}">Manage risk</button>
    `;
    riskList.appendChild(row);
  });
}

riskList.addEventListener("click", e => {
  const btn = e.target.closest(".tb-row-edit");
  if (!btn) return;
  const inst = riskInstruments.find(i => i.name === btn.dataset.name);
  if (inst) openEditModal(inst);
});

riskRefreshBtn.addEventListener("click", loadRiskList);


function addCheckLine(text, state) {
  const line = document.createElement("div");
  line.className = `tb-check-line ${state || ""}`.trim();
  line.textContent = text;
  tbChecklist.appendChild(line);
  return line;
}

async function playToolboxBoot() {
  toolboxBootPlayed = true;
  toolboxBooting = true;
  toolboxView.style.display = "none";
  tbBanner.textContent = TB_BANNER_TEXT;
  tbChecklist.innerHTML = "";
  tbBoot.classList.add("playing");

  // re-trigger the clip-path reveal animation each time it's played
  tbBanner.style.animation = "none";
  void tbBanner.offsetWidth;
  tbBanner.style.animation = "";

  await new Promise(r => setTimeout(r, 950));

  addCheckLine("✓ Loading Toolbox");
  await new Promise(r => setTimeout(r, 150));

  const pendingLine = addCheckLine("⏳ Connecting to PM2...", "pending");
  let ok = true;
  try {
    const res = await fetch("/api/instruments");
    if (!res.ok) throw new Error("bad response");
    toolboxInstruments = await res.json();
    await loadToolboxExtra();
  } catch {
    ok = false;
  }
  pendingLine.textContent = ok ? "✓ Connecting to PM2" : "✗ Connecting to PM2 — failed";
  pendingLine.className = `tb-check-line ${ok ? "" : "failed"}`;
  await new Promise(r => setTimeout(r, 150));

  addCheckLine(`✓ Checking Running Processes (${toolboxInstruments.length} found)`);
  await new Promise(r => setTimeout(r, 150));
  addCheckLine("✓ Toolbox Ready");
  await new Promise(r => setTimeout(r, 400));

  tbBoot.classList.remove("playing");
  toolboxBooting = false;
  // the person may have switched tabs while it played — only reveal the toolbox if it's still the active tab
  if (tabToolbox.classList.contains("active")) {
    toolboxView.style.display = "";
    renderToolboxList();
  }
}

// Hedge-pair and dual-hedge deployments, listed in the main Toolbox list next to the regular engines
// (same PM2 start/stop/restart/delete; their own Logs + Manage panels).
let toolboxExtra = [];
async function loadToolboxExtra() {
  try {
    const [hp, dh] = await Promise.all([
      fetch("/api/toolbox/hedgepairs").then(r => r.json()).catch(() => ({})),
      fetch("/api/toolbox/dualhedge").then(r => r.json()).catch(() => ({})),
    ]);
    toolboxExtra = [
      ...(hp.pairs || []).map(p => ({ kind: "hedgepair", name: p.name, label: `${p.coreUnderlying} / ${p.hedgeUnderlying}`, tag: "HEDGE PAIR", status: p.status, live: p.live })),
      ...(dh.deployments || []).map(d => ({ kind: "dualhedge", name: d.name, label: d.underlying, tag: d.strategy === "BIAS" ? "DUAL BIAS HEDGE" : d.strategy === "REALIZE" ? "DUAL REALIZE" : d.strategy === "PRICE_MA" ? "PRICE-MA HEDGE" : "DUAL HEDGE", status: d.status, live: d.live })),
    ];
  } catch { toolboxExtra = []; }
}
const isEngineName = n => toolboxInstruments.some(i => i.name === n);

async function loadToolboxList() {
  try {
    toolboxInstruments = await (await fetch("/api/instruments")).json();
    await loadToolboxExtra();
    renderToolboxList();
  } catch (err) {
    toolboxList.innerHTML = `<div class="empty-state">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

function renderToolboxList() {
  renderExtraPanels();
  // Linked hedge-pair legs are ordinary engine processes, but they are shown (and managed) in the Hedge Pairs panel, not here.
  const plain = toolboxInstruments.filter(i => !i.hedgeGroup);
  if (plain.length === 0) {
    toolboxList.innerHTML = `<div class="empty-state">No engines detected</div>`;
    return;
  }
  toolboxList.innerHTML = "";
  plain.forEach(inst => {
    const row = document.createElement("div");
    row.className = "tb-row";
    row.innerHTML = `
      <input type="checkbox" class="tb-check" data-name="${escHtml(inst.name)}">
      <div class="tb-row-id">
        <span class="tb-underlying">${escHtml(inst.underlying)}</span>
        <span class="tb-strategy">${escHtml(inst.strategy)}${candleTag(inst)}</span>
      </div>
      <div class="tb-row-pills">
        <span class="status-pill ${inst.status === "online" ? "online" : "offline"}">${escHtml(inst.status)}</span>
        <span class="mode-pill ${inst.live ? "live" : ""}">${inst.live ? "live" : "paper"}</span>
      </div>
      <button class="tb-row-edit" data-name="${escHtml(inst.name)}">Edit</button>
      <button class="tb-row-logs" data-name="${escHtml(inst.name)}">Logs</button>
    `;
    toolboxList.appendChild(row);
  });
}

// Hedge pairs / dual hedge: their own panels below the engine list.
const hpList = document.getElementById("hpList");
const dhList = document.getElementById("dhList");
function renderExtraPanels() {
  [["hedgepair", hpList], ["dualhedge", dhList]].forEach(([kind, box]) => {
    const items = toolboxExtra.filter(x => x.kind === kind);
    const linked = kind === "hedgepair" ? toolboxInstruments.filter(i => i.hedgeGroup) : [];
    if (!items.length && !linked.length) { box.innerHTML = `<div class="empty-state">None deployed</div>`; return; }
    box.innerHTML = "";
    // Linked hedge pairs (two engines sharing a stop rule): one group header + a row per leg, each with its own Edit / Logs.
    const groups = [...new Set(linked.map(i => i.hedgeGroup))];
    groups.forEach(g => {
      const legs = linked.filter(i => i.hedgeGroup === g).sort((a, b) => String(a.hedgeRole).localeCompare(String(b.hedgeRole)));
      const head = document.createElement("div");
      head.className = "tb-form-hint";
      head.style.cssText = "padding:8px 16px 0";
      head.textContent = `LINKED HEDGE PAIR \u00b7 ${g} \u2014 opposite directions = hedged (no stop); same direction = stop active`;
      box.appendChild(head);
      legs.forEach(inst => {
        const row = document.createElement("div");
        row.className = "tb-row";
        row.innerHTML = `
          <input type="checkbox" class="tb-check" data-name="${escHtml(inst.name)}">
          <div class="tb-row-id">
            <span class="tb-underlying">${escHtml(inst.underlying)} \u00b7 leg ${escHtml(inst.hedgeRole || "?")}</span>
            <span class="tb-strategy">${escHtml(inst.strategy)} \u00b7 ${escHtml(inst.product || "")}${candleTag(inst)}</span>
          </div>
          <div class="tb-row-pills">
            <span class="status-pill ${inst.status === "online" ? "online" : "offline"}">${escHtml(inst.status)}</span>
            <span class="mode-pill ${inst.live ? "live" : ""}">${inst.live ? "live" : "paper"}</span>
          </div>
          <button class="tb-row-edit" data-name="${escHtml(inst.name)}">Edit</button>
          <button class="tb-row-logs" data-name="${escHtml(inst.name)}">Logs</button>
        `;
        box.appendChild(row);
      });
    });
    items.forEach(x => {
      const row = document.createElement("div");
      row.className = "tb-row";
      row.innerHTML = `
        <input type="checkbox" class="tb-check" data-name="${escHtml(x.name)}">
        <div class="tb-row-id">
          <span class="tb-underlying">${escHtml(x.label)}</span>
          <span class="tb-strategy">${escHtml(x.tag)}</span>
        </div>
        <div class="tb-row-pills">
          <span class="status-pill ${x.status === "online" ? "online" : "offline"}">${escHtml(x.status)}</span>
          <span class="mode-pill ${x.live ? "live" : ""}">${x.live ? "live" : "paper"}</span>
        </div>
        <button class="tb-row-manage" data-kind="${escHtml(x.kind)}">Manage</button>
        <button class="tb-row-logs" data-name="${escHtml(x.name)}" data-kind="${escHtml(x.kind)}">Logs</button>
      `;
      box.appendChild(row);
    });
  });
}

toolboxRefreshBtn.addEventListener("click", loadToolboxList);

tbSelectAll.addEventListener("change", () => {
  toolboxList.querySelectorAll(".tb-check").forEach(cb => { cb.checked = tbSelectAll.checked; });
});

function getSelectedNames() {
  return Array.from(toolboxList.querySelectorAll(".tb-check:checked")).map(cb => cb.dataset.name);
}

async function bulkControl(action) {
  const names = getSelectedNames();
  if (names.length === 0) return;
  if (action === "exit" && !window.confirm(EXIT_CONFIRM(names.length === 1 ? names[0] : `${names.length} engines (${names.join(", ")})`))) return;
  for (const name of names) {
    try {
      await fetch("/api/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, action }),
      });
    } catch { /* best-effort, report via list refresh */ }
  }
  setTimeout(loadToolboxList, 1200);
}

tbStart.addEventListener("click", () => bulkControl("start"));
tbStop.addEventListener("click", () => bulkControl("stop"));
tbRestart.addEventListener("click", () => bulkControl("restart"));
const tbExit = document.getElementById("tbExit"); if (tbExit) tbExit.addEventListener("click", () => bulkControl("exit"));

tbDelete.addEventListener("click", async () => {
  const names = getSelectedNames();
  if (names.length === 0) return;
  if (!confirm(`Remove ${names.length} process(es) from PM2? This stops and deletes them — same as toolbox.js's "D" option.`)) return;
  try {
    await fetch("/api/toolbox/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names }),
    });
  } catch { /* fall through to refresh either way */ }
  loadToolboxList();
});

// ── logs modal ───────────────────────────────────────────────────────────
[toolboxList, hpList, dhList].forEach(box => box.addEventListener("click", e => {
  const btn = e.target.closest(".tb-row-logs");
  if (!btn) return;
  openLogsModal(btn.dataset.name, btn.dataset.kind);
}));

// "Manage" on a hedge-pair / dual-hedge row opens that engine's own panel (add / backtest / start / stop / logs / remove).
[hpList, dhList].forEach(box => box.addEventListener("click", e => {
  const btn = e.target.closest(".tb-row-manage");
  if (!btn) return;
  if (btn.dataset.kind === "hedgepair") openHedgePairsModal(); else openDualHedgeModal();
}));
document.getElementById("hpOpenBtn").addEventListener("click", () => openHedgePairsModal());
document.getElementById("dhOpenBtn").addEventListener("click", () => openDualHedgeModal());

// per-panel select-all + Start/Stop/Restart/Delete for the hedge pair / dual hedge panels
document.querySelectorAll(".tbx-selectall").forEach(cb => cb.addEventListener("change", () => {
  document.getElementById(cb.dataset.list).querySelectorAll(".tb-check").forEach(c => { c.checked = cb.checked; });
}));
document.querySelectorAll(".tbx-act").forEach(btn => btn.addEventListener("click", async () => {
  const box = document.getElementById(btn.dataset.list);
  const names = Array.from(box.querySelectorAll(".tb-check:checked")).map(c => c.dataset.name);
  if (!names.length) return;
  const action = btn.dataset.action;
  if (action === "delete") {
    if (!confirm(`Remove ${names.length} process(es) from PM2? This stops and deletes them.`)) return;
    try { await fetch("/api/toolbox/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ names }) }); } catch {}
    loadToolboxList();
    return;
  }
  for (const name of names) {
    try { await fetch("/api/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, action }) }); } catch {}
  }
  setTimeout(loadToolboxList, 1200);
}));

// ── edit params modal ──────────────────────────────────────────────────
[toolboxList, hpList].forEach(box => box.addEventListener("click", e => {
  const btn = e.target.closest(".tb-row-edit");
  if (!btn) return;
  const inst = toolboxInstruments.find(i => i.name === btn.dataset.name);
  if (inst) openEditModal(inst);
}));

const tbEditModal = document.getElementById("tbEditModal");
const tbEditTitle = document.getElementById("tbEditTitle");
const tbEditBody = document.getElementById("tbEditBody");
const tbEditClose = document.getElementById("tbEditClose");

// openEditModal(inst) — web equivalent of toolbox.js's editInstrument().
// Same field set, same strategy-gating, same "blank = keep, 0/clear =
// reset to default" convention for the numeric fields. inst comes straight
// from toolboxInstruments (== getEngineProcesses() output via /api/instruments),
// so every field this needs (lots, targetPoints, targetMode, bandStep,
// greyExitEnabled, almaBandEnabled, almaFastLen, almaBandLen,
// almaChopFilterEnabled, strategy) is already there — no extra fetch.
// Strategies that decide without indicators (STRATEGY_INFO.minimalForm) don't use the indicator-style settings: hide those rows in a form (add / edit / backtest).
const MINIMAL_HIDE = ["Target", "Adaptive", "MaxLosingSwitches", "MaxProfitTrades", "MaxLosingTrades", "ScalpTarget", "ScalpStopDay", "DsbExitMode", "DisableDouble", "AtrSlMult", "AtrMult", "HardSl", "RiskObserver", "SlDisabled", "SlTrail", "AtrTf",
  "VolumeFilter", "VolEnabled", "LongCandleFilter", "LcEnabled", "DailyHaGate", "ChopEnabled", "CandleType"];
function applyMinimalForm(root, prefix, on) {
  if (!root) return;
  for (const sfx of MINIMAL_HIDE) {
    const el = root.querySelector("#" + prefix + sfx); if (!el) continue;
    const row = el.closest(".tb-form-row"); if (!row) continue;
    if (on) { if (row.dataset.minHidden !== "1") { row.dataset.minHidden = "1"; row.dataset.minPrev = row.style.display || ""; } row.style.display = "none"; }
    else if (row.dataset.minHidden === "1") { row.style.display = row.dataset.minPrev || ""; delete row.dataset.minHidden; delete row.dataset.minPrev; }
  }
}
function openEditModal(inst) {
  tbEditTitle.textContent = `${escHtml(inst.underlying)} — ${escHtml(inst.strategy)}`;

  const isAlmaProFast = inst.strategy === "ALMA_PRO_FAST";
  const isAlmaProSlow = inst.strategy === "ALMA_PRO_SLOW";
  const isDynamicBand = inst.strategy === "DYNAMIC_BAND" || inst.strategy === "DYNAMIC_MID_COLOR" || (inst.strategy === "DYNAMIC_MID_COLOR_HL" || inst.strategy === "ALMA_DSB" || inst.strategy === "DSB_GREY" || inst.strategy === "DSB_DUAL");
  const isAlmaTriBand = inst.strategy === "ALMA_TRI_BAND";

  tbEditBody.innerHTML = `
    <div class="tb-form-row">
      <div class="tb-form-label">Lots</div>
      <input type="number" id="editLots" value="${inst.lots === "default" ? 1 : inst.lots}" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Timeframe (candle size the strategy runs on)</div>
      <select id="editTimeframe">
        ${!inst.timeframe ? `<option value="" selected>strategy default (keep)</option>` : ""}
        ${(addState.allTimeframes || ["5m", "15m", "30m", "1h", "1d"]).map(tf => `<option value="${tf}" ${tf === inst.timeframe ? "selected" : ""}>${tf}${tf === inst.timeframe ? " (current)" : ""}</option>`).join("")}
      </select>
      <div class="tb-form-hint">Saving restarts the process on the new timeframe. Avoid changing it while a position is open: stops and signals are rebuilt on the new candles. The end-of-day exit time follows the timeframe unless it was set by hand.</div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Lot multiplier \u2014 price move \u00d7 this = P&amp;L per lot (blank = keep)</div>
      <input type="number" id="editLotMult" min="0" step="any" value="${inst.lotMult ?? ""}" placeholder="${inst.lotMult ? "" : "instrument default"}">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Profit target in points (blank = none, "0"/"clear" to remove)</div>
      <input type="number" id="editTarget" min="0" step="any" value="${inst.targetPoints !== null && inst.targetPoints !== undefined ? inst.targetPoints : ""}">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editAdaptive" ${inst.targetMode === "adaptive" ? "checked" : ""}><span>Use adaptive target sizing instead (CHOP + DPI efficiency) — only applies while the fixed target above is blank</span></label>
    </div>
    <div class="tb-form-row" style="${isAlmaProFast ? "" : "display:none"}">
      <label class="tb-form-row-inline"><input type="checkbox" id="editAlmaBand" ${inst.almaBandEnabled !== false ? "checked" : ""}><span>Use ALMA band gate</span></label>
    </div>
    <div class="tb-form-row" style="${isAlmaProFast ? "" : "display:none"}">
      <div class="tb-form-label">Fast ALMA length (blank = keep, "0"/"clear" = reset to default)</div>
      <input type="number" id="editAlmaFastLen" min="1" step="1" value="${inst.almaFastLen ?? ""}">
    </div>
    <div class="tb-form-row" id="editAlmaBandLenRow" style="${isAlmaProFast && inst.almaBandEnabled !== false ? "" : "display:none"}">
      <div class="tb-form-label">Band ALMA length (blank = keep, "0"/"clear" = reset to default)</div>
      <input type="number" id="editAlmaBandLen" min="1" step="1" value="${inst.almaBandLen ?? ""}">
    </div>
    <div class="tb-form-row" style="${(isAlmaProFast || isAlmaProSlow) ? "" : "display:none"}">
      <label class="tb-form-row-inline"><input type="checkbox" id="editAlmaChop" ${inst.almaChopFilterEnabled !== false ? "checked" : ""}><span>Use Choppiness Index entry filter</span></label>
    </div>
    <div class="tb-form-row" style="${isDynamicBand ? "" : "display:none"}">
      <div class="tb-form-label">Band step in price points (blank = keep, "0"/"clear" = reset to default)</div>
      <input type="number" id="editBandStep" min="0" step="any" value="${inst.bandStep ?? ""}">
    </div>
    <div class="tb-form-row" style="${inst.strategy === "DSB_DUAL" ? "" : "display:none"}">
      <div class="tb-form-label">DSB 2 step in price points (slower band; blank = keep, "0"/"clear" = default 2). The step above is DSB 1.</div>
      <input type="number" id="editBandStep2" min="0" step="any" value="${inst.bandStep2 ?? ""}">
      <div class="tb-form-label" style="margin-top:8px">When DSB 1 flips while in a trade</div>
      <select id="editDsbDualMode">
        <option value="HOLD" ${inst.dsbDualMode !== "EXIT" && inst.dsbDualMode !== "DISAGREE" ? "selected" : ""}>Hold until DSB 2 agrees, then reverse (default)</option>
        <option value="EXIT" ${inst.dsbDualMode === "EXIT" ? "selected" : ""}>Exit when DSB 1 flips; re-enter when both agree</option>
        <option value="DISAGREE" ${inst.dsbDualMode === "DISAGREE" ? "selected" : ""}>Exit whenever the two DSBs disagree</option>
      </select>
    </div>
    <div class="tb-form-row" style="${isDynamicBand ? "" : "display:none"}">
      <div class="tb-form-label">Max losing reversals per day, then flat until next session (blank = off)</div>
      <input type="number" id="editMaxLosingSwitches" min="1" step="1" value="${inst.maxLosingSwitches ?? ""}">
    </div>
    <div class="tb-form-row" style="${isDynamicBand ? "" : "display:none"}">
      <div class="tb-form-label">Max profitable trades per day (any exit), then cooldown until next session (blank = off)</div>
      <input type="number" id="editMaxProfitTrades" min="1" step="1" value="${inst.maxProfitTrades ?? ""}">
    </div>
    <div class="tb-form-row" style="${isDynamicBand ? "" : "display:none"}">
      <div class="tb-form-label">Max losing trades per day (any exit: flip, stop-loss, target), then flat until next session (blank = off)</div>
      <input type="number" id="editMaxLosingTrades" min="1" step="1" value="${inst.maxLosingTrades ?? ""}">
    </div>
    <div class="tb-form-row" style="${isDynamicBand ? "" : "display:none"}">
      <div class="tb-form-label">Scalp target in \u20b9 per trade: exits on the live tick, then waits for the next strategy signal (blank = off)</div>
      <input type="number" id="editScalpTarget" min="1" step="any" value="${inst.scalpTarget ?? ""}">
      <label class="tb-form-row-inline"><input type="checkbox" id="editScalpStopDay" ${inst.scalpStopDay ? "checked" : ""}><span>After a scalp target hit, take no more trades that day</span></label>
      ${scalpNextFields("edit", inst.scalpNext)}
    </div>
    <div class="tb-form-row" style="${(inst.strategy === "DYNAMIC_MID_COLOR" || inst.strategy === "DYNAMIC_MID_COLOR_HL" || inst.strategy === "ALMA_DSB" || inst.strategy === "DSB_DUAL") ? "" : "display:none"}">
      <div class="tb-form-label">Exit on (Dynamic Mid / Mid HL / ALMA + Step Band): the colour/band flip signal, or only the stop-loss</div>
      <select id="editDsbExitMode"><option value="FLIP" ${inst.dsbExitMode !== "SL" ? "selected" : ""}>Signal flip (default)</option><option value="SL" ${inst.dsbExitMode === "SL" ? "selected" : ""}>Stop-loss only (hold through flips)</option></select>
    </div>
    <div class="tb-form-row" style="${isAlmaTriBand ? "" : "display:none"}">
      <label class="tb-form-row-inline"><input type="checkbox" id="editGreyExit" ${inst.greyExitEnabled ? "checked" : ""}><span>Exit on grey state instead of holding through it</span></label>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editDisableDouble" ${inst.disableDoubleOrders ? "checked" : ""}><span>Disable double orders (blocks reversal re-entries only)</span></label>
      <div class="tb-form-hint">Reversal re-entries stay gated only by the Choppiness Index check every entry already gets, whether checked or not</div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">ATR stop-loss multiplier (blank = default)</div>
      <input type="number" id="editAtrSlMult" min="0" step="any" value="${inst.atrSlMult ?? ""}">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Hard stop-loss \u20b9 per position \u2014 replaces the ATR stop when set (blank = use ATR)</div>
      <input type="number" id="editHardSl" min="0" step="any" value="${inst.hardSlRupees ?? ""}">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline" style="${inst.strategy === "DSB_DUAL" ? "" : "display:none"}"><input type="checkbox" id="editRiskObserver" ${inst.riskObserver ? "checked" : ""}><span>Risk Observer: 15m shadow monitor (alerts + Risk Observer tab, never places or changes orders)</span></label>
      <label class="tb-form-row-inline"><input type="checkbox" id="editSlDisabled" ${inst.slDisabled ? "checked" : ""}><span>Disable stop-loss (no ATR / hard stop; exits only on the strategy signal, target or end of day)</span></label>
    </div>
    ${inst.strategy === "PURE_HA" ? `
    <div class="tb-form-row">
      <div class="tb-form-label">reversal candles required to flip, anti-whipsaw (blank = 1, immediate)</div>
      <input type="number" id="editFlipConfirm" min="1" step="1" value="${inst.flipConfirmCandles ?? ""}">
    </div>` : ""}
    ${inst.strategyParamSpec ? spFormHtml(inst.strategyParamSpec, inst.strategyParams, "editSp") : ""}
    ${inst.strategy !== "DAILY_HA_BIAS" && !inst.strategyParamSpec ? `
    <div class="tb-form-row">
      <div class="tb-form-label">entry time IST \u2014 no new entries before it (blank = off, trade from the start)</div>
      <input type="time" id="editEntryTime" value="${inst.entryTime ?? ""}">
    </div>` : ""}
    ${inst.strategy === "DAILY_HA_BIAS" ? `
    <div class="tb-form-row">
      <div class="tb-form-label">trade entry time IST \u2014 the first ${inst.timeframe || "15m"} candle at/after it takes the previous daily HA candle's side (blank = 10:00)</div>
      <input type="time" id="editDhabEntry" value="${inst.dailyBiasEntryTime ?? ""}">
      <div class="tb-form-label" style="margin-top:8px">Daily candle used \u2014 previous = yesterday's completed daily HA candle; present = today's forming daily HA candle at entry time</div>
      <select id="editDhabCandle">
        <option value="">Previous day (default)</option>
        <option value="PREVIOUS" ${inst.dailyBiasCandle === "PREVIOUS" ? "selected" : ""}>Previous day (explicit)</option>
        <option value="CURRENT" ${inst.dailyBiasCandle === "CURRENT" ? "selected" : ""}>Present day (forming)</option>
      </select>
      <label class="tb-form-row-inline" style="margin-top:8px"><input type="checkbox" id="editSlTrail" ${inst.slTrail ? "checked" : ""}><span>Trail the stop (chandelier) \u2014 best price since entry \u2213 ATR stop distance, only ever tightens</span></label>
      <div class="tb-form-label" style="margin-top:8px">ATR timeframe for the stop distance \u2014 1h uses completed 1-hour bars</div>
      <select id="editAtrTf">
        <option value="15m" ${inst.atrSlTimeframe !== "1h" ? "selected" : ""}>Instrument candles (default)</option>
        <option value="1h" ${inst.atrSlTimeframe === "1h" ? "selected" : ""}>1-hour ATR</option>
      </select>
    </div>` : ""}
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editVolumeFilter" ${inst.volumeFilterEnabled ? "checked" : ""}><span>Only enter when volume is above its SMA</span></label>
      <div class="tb-form-hint">Period below only applies while this is checked</div>
      <input type="number" id="editVolumeSmaPeriod" min="1" step="1" value="${inst.volumeSmaPeriod ?? ""}" placeholder="SMA period, blank = default">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editLongCandleFilter" ${inst.longCandleFilterEnabled !== false ? "checked" : ""}><span>Block new entries after an abnormally large candle</span></label>
      <div class="tb-form-hint">On by default. Range >= ATR x multiplier blocks new entries/reversals for a cooldown; existing SL/target/exit are never affected.</div>
      <input type="number" id="editLongCandleAtrPeriod" min="1" step="1" value="${inst.longCandleAtrPeriod ?? ""}" placeholder="ATR period, blank = default (14)">
      <input type="number" id="editLongCandleAtrMult" min="0" step="any" value="${inst.longCandleAtrMult ?? ""}" placeholder="ATR multiplier, blank = default (1.5)">
      <input type="number" id="editLongCandleCooldown" min="0" step="1" value="${inst.longCandleCooldownCandles ?? ""}" placeholder="Cooldown candles, blank = default (2)">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max daily loss in rupees (blank = no floor)</div>
      <input type="number" id="editMaxDailyLoss" min="0" step="any" value="${inst.maxDailyLoss ?? ""}">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Session profit ceiling in rupees, whole day (blank = none)</div>
      <input type="number" id="editSessionTarget" min="0" step="any" value="${inst.sessionTargetRupees ?? ""}">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editChopEnabled" ${inst.chopFilterEnabled ? "checked" : ""}><span>Choppiness Index filter on every entry</span></label>
      <input type="number" id="editChopPeriod" placeholder="Period, default 9" min="1" step="1" value="${inst.chopPeriod ?? ""}">
      <input type="number" id="editChopMax" placeholder="Max threshold, default 58" min="0" step="any" value="${inst.chopMax ?? ""}">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Order product</div>
      <select id="editProduct"><option value="MIS" ${inst.product !== "NRML" ? "selected" : ""}>MIS — intraday, closed at EOD</option><option value="NRML" ${inst.product === "NRML" ? "selected" : ""}>NRML</option></select>
      <select id="editNrmlEod" style="${inst.product === "NRML" ? "" : "display:none"}"><option value="CARRY" ${inst.carryOvernight ? "selected" : ""}>NRML: carry overnight (not closed at EOD)</option><option value="CLOSE" ${!inst.carryOvernight ? "selected" : ""}>NRML: close at EOD (like MIS)</option></select>
      <div class="tb-form-hint">Takes effect when the engine restarts. A daily (1d) engine always carries (NRML).</div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Candle type</div>
      <div class="tb-form-hint">${candleText(inst)} — fixed at deploy (the state file and process are named after it). To run another candle type, deploy the same instrument again with a different candle.</div>
      ${inst.candleType === "RANGE" ? `<input type="number" id="editRangeSize" min="0" step="any" value="${inst.rangeSize ?? ""}" placeholder="Range size, blank = ATR default">` : ""}
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="editDailyHaGate" ${inst.dailyHaGateEnabled !== false ? "checked" : ""}><span>Only allow entries matching the previous daily HA candle's color (green=long only, red=short only)</span></label>
      <div class="tb-form-hint">Off by default; when on, applies universally regardless of strategy.</div>
    </div>
    <div id="editErrBox"></div>
    <button class="tb-submit-btn" id="editSubmit">Save changes (restarts the process)</button>
  `;
  { const _ei = (addState.strategies || []).find(x => x.key === inst.strategy); applyMinimalForm(tbEditBody, "edit", !!(_ei && _ei.minimalForm)); }
  tbEditModal.classList.add("open");

  if (isAlmaProFast) {
    const bandCheck = tbEditBody.querySelector("#editAlmaBand");
    const bandLenRow = tbEditBody.querySelector("#editAlmaBandLenRow");
    bandCheck.addEventListener("change", e => {
      bandLenRow.style.display = e.target.checked ? "" : "none";
    });
  }

  const submitBtn = tbEditBody.querySelector("#editSubmit");
  const errBox = tbEditBody.querySelector("#editErrBox");
  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    submitBtn.textContent = "...";
    errBox.textContent = "";

    const body = {
      name: inst.name,
      lots: tbEditBody.querySelector("#editLots").value,
      targetPoints: tbEditBody.querySelector("#editTarget").value || null,
      targetMode: tbEditBody.querySelector("#editAdaptive").checked ? "adaptive" : "fixed",
    };
    const tfVal = tbEditBody.querySelector("#editTimeframe").value;
    if (tfVal) body.timeframe = tfVal;
    const lmVal = tbEditBody.querySelector("#editLotMult").value;
    if (lmVal) body.lotMult = lmVal;
    if (isAlmaProFast) {
      body.almaBandEnabled = tbEditBody.querySelector("#editAlmaBand").checked;
      body.almaFastLen = tbEditBody.querySelector("#editAlmaFastLen").value || undefined;
      body.almaBandLen = tbEditBody.querySelector("#editAlmaBandLen").value || undefined;
    }
    if (isAlmaProFast || isAlmaProSlow) {
      body.almaChopFilterEnabled = tbEditBody.querySelector("#editAlmaChop").checked;
    }
    if (isDynamicBand) {
      body.bandStep = tbEditBody.querySelector("#editBandStep").value || null;
      if (inst.strategy === "DSB_DUAL") {
        body.bandStep2 = tbEditBody.querySelector("#editBandStep2").value || null;
        body.dsbDualMode = tbEditBody.querySelector("#editDsbDualMode").value;
      }
      body.maxLosingSwitches = tbEditBody.querySelector("#editMaxLosingSwitches").value || null;
      body.maxLosingTrades = tbEditBody.querySelector("#editMaxLosingTrades").value || null;
      body.maxProfitTrades = tbEditBody.querySelector("#editMaxProfitTrades").value || null;
      body.scalpTarget = tbEditBody.querySelector("#editScalpTarget").value || null;
      body.scalpStopDay = tbEditBody.querySelector("#editScalpStopDay").checked;
      body.scalpNext = scalpNextValue(tbEditBody, "edit");
      body.dsbExitMode = tbEditBody.querySelector("#editDsbExitMode").value;
    }
    if (isAlmaTriBand) {
      body.greyExitEnabled = tbEditBody.querySelector("#editGreyExit").checked;
    }
    body.maxDailyLoss = tbEditBody.querySelector("#editMaxDailyLoss").value || null;
    body.sessionTargetRupees = tbEditBody.querySelector("#editSessionTarget").value || null;
    body.chopFilterEnabled = tbEditBody.querySelector("#editChopEnabled").checked;
    body.chopPeriod = tbEditBody.querySelector("#editChopPeriod").value || null;
    body.chopMax = tbEditBody.querySelector("#editChopMax").value || null;
    body.product = tbEditBody.querySelector("#editProduct").value;
    body.nrmlEod = body.product === "NRML" ? tbEditBody.querySelector("#editNrmlEod").value : undefined;
    body.disableDoubleOrders = tbEditBody.querySelector("#editDisableDouble").checked;
    body.atrSlMult = tbEditBody.querySelector("#editAtrSlMult").value || null;
    body.hardSlRupees = tbEditBody.querySelector("#editHardSl").value || null;
    body.slDisabled = tbEditBody.querySelector("#editSlDisabled").checked;
    body.riskObserver = !!(tbEditBody.querySelector("#editRiskObserver") && tbEditBody.querySelector("#editRiskObserver").checked);
    const editFlipConfirmEl = tbEditBody.querySelector("#editFlipConfirm");
    if (editFlipConfirmEl) body.flipConfirmCandles = editFlipConfirmEl.value || null;
    if (inst.strategyParamSpec) body.strategyParams = spRead(tbEditBody, inst.strategyParamSpec, "editSp");   // {} clears back to defaults
    const editDhabEntryEl = tbEditBody.querySelector("#editDhabEntry");
    if (editDhabEntryEl) body.dailyBiasEntryTime = editDhabEntryEl.value || null;
    const editSlTrailEl = tbEditBody.querySelector("#editSlTrail");
    if (editSlTrailEl) { body.slTrail = editSlTrailEl.checked; body.atrSlTimeframe = tbEditBody.querySelector("#editAtrTf").value; }
    const editEntryTimeEl = tbEditBody.querySelector("#editEntryTime");
    if (editEntryTimeEl) body.entryTime = editEntryTimeEl.value || null;
    const editDhabCandleEl = tbEditBody.querySelector("#editDhabCandle");
    if (editDhabCandleEl) body.dailyBiasCandle = editDhabCandleEl.value || null;
    body.volumeFilterEnabled = tbEditBody.querySelector("#editVolumeFilter").checked;
    body.volumeSmaPeriod = tbEditBody.querySelector("#editVolumeSmaPeriod").value || null;
    body.longCandleFilterEnabled = tbEditBody.querySelector("#editLongCandleFilter").checked;
    body.longCandleAtrPeriod = tbEditBody.querySelector("#editLongCandleAtrPeriod").value || null;
    body.longCandleAtrMult = tbEditBody.querySelector("#editLongCandleAtrMult").value || null;
    body.longCandleCooldownCandles = tbEditBody.querySelector("#editLongCandleCooldown").value || null;
    body.dailyHaGateEnabled = tbEditBody.querySelector("#editDailyHaGate").checked;
    const editRange = tbEditBody.querySelector("#editRangeSize");
    if (editRange) body.rangeSize = editRange.value || null;

    try {
      const res = await fetch("/api/toolbox/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        errBox.textContent = data.error || "Failed to save";
        submitBtn.disabled = false;
        submitBtn.textContent = "Save changes (restarts the process)";
        return;
      }
      tbEditModal.classList.remove("open");
      loadToolboxList();
    } catch (err) {
      errBox.textContent = err.message;
      submitBtn.disabled = false;
      submitBtn.textContent = "Save changes (restarts the process)";
    }
  });
}
tbEditClose.addEventListener("click", () => tbEditModal.classList.remove("open"));
tbEditModal.addEventListener("click", e => { if (e.target === tbEditModal) tbEditModal.classList.remove("open"); });

async function openLogsModal(name, kind) {
  tbLogsTitle.textContent = `${name} — logs`;
  tbLogsBody.innerHTML = "Loading...";
  tbLogsModal.classList.add("open");
  const base = kind === "hedgepair" ? "/api/toolbox/hedgepairs/logs" : kind === "dualhedge" ? "/api/toolbox/dualhedge/logs" : "/api/toolbox/logs";
  try {
    const data = await (await fetch(`${base}/${encodeURIComponent(name)}`)).json();
    if (data.error) { tbLogsBody.textContent = data.error; return; }
    let html = `<div class="tb-log-section-title">stdout — ${data.outLogPath || "Unknown path"}</div>`;
    html += `<pre>${ansiHtml(data.out.join("\n") || "(empty)")}</pre>`;
    if (data.err && data.err.length) {
      html += `<div class="tb-log-section-title">stderr — ${data.errLogPath || "Unknown path"}</div>`;
      html += `<pre class="err-line">${ansiHtml(data.err.join("\n"))}</pre>`;
    }
    tbLogsBody.innerHTML = html;
  } catch (err) {
    tbLogsBody.textContent = `Failed to load logs: ${err.message}`;
  }
}
tbLogsClose.addEventListener("click", () => tbLogsModal.classList.remove("open"));
tbLogsModal.addEventListener("click", e => { if (e.target === tbLogsModal) tbLogsModal.classList.remove("open"); });

// ── mode-switch modal ────────────────────────────────────────────────────
let modeTargetLive = null;

tbMode.addEventListener("click", () => {
  const all = getSelectedNames();
  const names = all.filter(isEngineName);   // live/paper is set when a hedge pair / dual hedge is deployed, not switched here
  if (all.length > 0 && names.length === 0) { alert("Mode switching isn't available for hedge pairs / dual hedge \u2014 redeploy them to change live/paper."); return; }
  if (names.length === 0) return;
  openModeModal(names);
});

function openModeModal(names) {
  modeTargetLive = null;
  tbModeBody.innerHTML = `
    <div class="tb-mode-row">
      <div class="tb-mode-target">${names.length} instrument(s) selected</div>
      <div class="tb-mode-choice">
        <button data-mode="paper">Paper</button>
        <button data-mode="live">Live</button>
      </div>
      <div class="tb-form-label">Order product</div>
      <select id="tbProduct"><option value="KEEP" selected>Keep current</option><option value="MIS">MIS — closed at EOD</option><option value="NRML">NRML</option></select>
      <select id="tbNrmlEod" style="display:none"><option value="CARRY">NRML: carry overnight (not closed at EOD)</option><option value="CLOSE">NRML: close at EOD (like MIS)</option></select>
      <div class="tb-form-hint">${names.map(n => { const i = toolboxInstruments.find(x => x.name === n); return i ? escHtml(i.underlying || n) + ": " + (i.product === "NRML" ? (i.carryOvernight ? "NRML, carry overnight" : "NRML, close at EOD") : (i.carryOvernight ? "NRML, carry overnight" : "MIS")) : ""; }).filter(Boolean).join(" · ")} (current). Keep current leaves the product exactly as it is.</div>
      <div class="tb-confirm-live" id="tbConfirmLive">
        <div class="tb-confirm-live-warn">⚠ switching to LIVE places real orders. type LIVE to confirm:</div>
        <input type="text" id="tbConfirmLiveInput" placeholder="Type LIVE">
      </div>
      <button class="tb-mode-submit" id="tbModeSubmit" disabled>Apply</button>
    </div>
  `;
  tbModeModal.classList.add("open");

  const choiceBtns = tbModeBody.querySelectorAll(".tb-mode-choice button");
  const confirmLiveBox = tbModeBody.querySelector("#tbConfirmLive");
  const confirmLiveInput = tbModeBody.querySelector("#tbConfirmLiveInput");
  const submitBtn = tbModeBody.querySelector("#tbModeSubmit");
  const productSel = tbModeBody.querySelector("#tbProduct"), nrmlEodSel = tbModeBody.querySelector("#tbNrmlEod");
  productSel.addEventListener("change", () => { nrmlEodSel.style.display = productSel.value === "NRML" ? "" : "none"; });

  function updateSubmitState() {
    if (modeTargetLive === null) { submitBtn.disabled = true; return; }
    submitBtn.disabled = modeTargetLive && confirmLiveInput.value !== "LIVE";
  }

  choiceBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      choiceBtns.forEach(b => b.classList.remove("picked", "paper", "live"));
      modeTargetLive = btn.dataset.mode === "live";
      btn.classList.add("picked", btn.dataset.mode);
      confirmLiveBox.classList.toggle("show", modeTargetLive);
      updateSubmitState();
    });
  });
  confirmLiveInput.addEventListener("input", updateSubmitState);

  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    submitBtn.textContent = "...";
    for (const name of names) {
      try {
        await fetch("/api/toolbox/mode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            live: modeTargetLive,
            product: productSel.value === "KEEP" ? undefined : productSel.value,
            nrmlEod: productSel.value === "NRML" ? nrmlEodSel.value : undefined,
            confirmLive: modeTargetLive ? confirmLiveInput.value : undefined,
          }),
        });
      } catch { /* best-effort, report via list refresh */ }
    }
    tbModeModal.classList.remove("open");
    loadToolboxList();
  });
}
tbModeClose.addEventListener("click", () => tbModeModal.classList.remove("open"));
tbModeModal.addEventListener("click", e => { if (e.target === tbModeModal) tbModeModal.classList.remove("open"); });

// ── add instrument modal ─────────────────────────────────────────────────
const tbAddModal = document.getElementById("tbAddModal");
const tbAddBody = document.getElementById("tbAddBody");
// Product select shows the NRML end-of-day choice only for NRML (delegated: the add form is re-rendered per step).
document.addEventListener("change", e => {
  const t = e.target; if (!t || (t.id !== "addProduct" && t.id !== "editProduct")) return;
  const pre = t.id === "addProduct" ? "add" : "edit", eod = document.getElementById(pre + "NrmlEod"), hint = document.getElementById("addProductHint");
  if (eod) eod.style.display = t.value === "NRML" ? "" : "none";
  if (hint && pre === "add") hint.textContent = t.value === "NRML" ? "NRML orders are not squared off by the broker. Choose below whether the engine carries the position overnight or still closes it at EOD." : "MIS orders are squared off by the broker and closed by the engine at EOD.";
});
const tbAddClose = document.getElementById("tbAddClose");
document.getElementById("tbOpenAddInstrument").addEventListener("click", openAddInstrumentModal);
tbAddClose.addEventListener("click", () => tbAddModal.classList.remove("open"));
tbAddModal.addEventListener("click", e => { if (e.target === tbAddModal) tbAddModal.classList.remove("open"); });

let addState = {};

// "Custom strategies" / "Built-in strategies" section headers for the strategy pick lists (only when at least one custom strategy exists).
function strategyGroupHeader(container, s, grp) {
  if (!grp.any || grp.last === !!s.custom) return;
  grp.last = !!s.custom;
  const h = document.createElement("div"); h.className = "tb-form-hint"; h.style.cssText = "margin:10px 0 4px;text-transform:uppercase;letter-spacing:1px";
  h.textContent = s.custom ? "Custom strategies" : "Built-in strategies"; container.appendChild(h);
}
function openAddInstrumentModal() {
  addState = { exchange: "MCX" };
  renderAddSearchStep();
  tbAddModal.classList.add("open");
}

function renderAddSearchStep() {
  tbAddBody.innerHTML = `
    <div class="tb-form-row">
      <div class="tb-form-label">Exchange</div>
      <div class="tb-mode-choice" id="addExchangeChoice">
        <button data-ex="MCX" class="picked paper">MCX Futures</button>
        <button data-ex="NSE">NSE Stocks</button>
      </div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Search underlying</div>
      <div class="tb-search-row">
        <input type="text" id="addSearchInput" placeholder="e.g. ZINC, NATGAS...">
        <button id="addSearchBtn">Search</button>
      </div>
    </div>
    <div class="tb-pick-list" id="addPickList"></div>
    <div class="tb-form-hint" id="addSearchHint"></div>
  `;
  const exBtns = tbAddBody.querySelectorAll("#addExchangeChoice button");
  exBtns.forEach(btn => btn.addEventListener("click", () => {
    exBtns.forEach(b => b.classList.remove("picked", "paper", "live"));
    btn.classList.add("picked", btn.dataset.ex === "MCX" ? "paper" : "live");
    addState.exchange = btn.dataset.ex;
    searchInput.placeholder = addState.exchange === "NSE" ? "e.g. RELIANCE, TCS, HDFCBANK..." : "e.g. ZINC, NATGAS...";
    searchInput.value = "";
    runSearch();
  }));
  const searchInput = tbAddBody.querySelector("#addSearchInput");
  const pickList = tbAddBody.querySelector("#addPickList");
  const hint = tbAddBody.querySelector("#addSearchHint");
  async function runSearch() {
    hint.textContent = "Searching...";
    pickList.innerHTML = "";
    try {
      const q = searchInput.value.trim();
      const data = await (await fetch(`/api/toolbox/instruments?exchange=${addState.exchange}&q=${encodeURIComponent(q)}`)).json();
      if (data.error) { hint.textContent = data.error; return; }
      if (data.matches.length === 0) { hint.textContent = "No matches"; return; }
      hint.textContent = data.truncated ? `Showing 500 of ${data.total} — narrow your search` : `${data.matches.length} match(es)`;
      data.matches.forEach(u => {
        const btn = document.createElement("button");
        btn.className = "tb-pick-item";
        btn.textContent = u;
        btn.addEventListener("click", () => selectAddUnderlying(u));
        pickList.appendChild(btn);
      });
    } catch (err) {
      hint.textContent = `Search failed: ${escHtml(err.message)}`;
    }
  }
  tbAddBody.querySelector("#addSearchBtn").addEventListener("click", runSearch);
  searchInput.addEventListener("keydown", e => { if (e.key === "Enter") runSearch(); });
  runSearch();
}

async function selectAddUnderlying(underlying) {
  addState.underlying = underlying;
  tbAddBody.innerHTML = `<div class="tb-form-hint">Resolving ${underlying}...</div>`;
  try {
    const preview = await (await fetch(`/api/toolbox/instruments/${encodeURIComponent(underlying)}/preview?exchange=${addState.exchange}`)).json();
    if (preview.error) {
      tbAddBody.innerHTML = `<div class="tb-err-box">${escHtml(preview.error)}</div><button class="tb-back-link" id="addBackErr">‹ Back to search</button>`;
      tbAddBody.querySelector("#addBackErr").addEventListener("click", renderAddSearchStep);
      return;
    }
    addState.preview = preview;
    const stratData = await (await fetch("/api/toolbox/strategies")).json();
    addState.strategies = stratData.strategies;
    addState.defaultStrategy = stratData.default;
    addState.allTimeframes = stratData.timeframes;
    renderAddConfigStep();
  } catch (err) {
    tbAddBody.innerHTML = `<div class="tb-err-box">Failed: ${escHtml(err.message)}</div>`;
  }
}

function renderAddConfigStep() {
  const p = addState.preview;
  const strategies = addState.strategies;
  const defaultStrat = addState.defaultStrategy;
  tbAddBody.innerHTML = `
    <button class="tb-back-link" id="addBack">‹ Back to search</button>
    <div class="tb-resolved-box">
      <div>Would resolve to <span class="sym">${p.symbol}</span></div>
      <div>expiry: ${p.expiry || "N/a (equity, no roll)"} — broker lot_size ${p.brokerLotSize}</div>
    </div>
    ${p.lotMultRequired ? `
    <div class="tb-warn-box">⚠ lot multiplier required — the broker's lot_size is a contract COUNT, not the real price multiplier (this exact gap caused a real PnL bug once, on NatGas Mini). Look up the actual contract spec before entering this.</div>
    <div class="tb-form-row"><div class="tb-form-label">lot multiplier (required) <span class="req-star" title="required">*</span></div><input type="number" id="addLotMult" placeholder="e.g. 250" min="0" step="any"></div>
    ` : ""}
    <div class="tb-form-row">
      <div class="tb-form-label">Candle type</div>
      <select id="addCandleType">
        <option value="">Strategy's native (default)</option>
        <option value="RAW">Raw (time candles)</option>
        <option value="HA">Heikin-Ashi</option>
        <option value="RANGE">Range bars</option>
      </select>
      <div class="tb-form-label" id="addRangeRowLabel" style="display:none;margin-top:6px">Range bar size (blank = ATR default)</div>
      <input type="number" id="addRangeSize" min="0" step="any" placeholder="Price units, e.g. 1.5" style="display:none">
      <div class="tb-warn-box" id="addCandleWarn" style="display:none"></div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Strategy</div>
      <div id="addStrategyList"></div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Timeframe</div>
      <select id="addTimeframe"></select>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Lots</div>
      <input type="number" id="addLots" value="1" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Mode</div>
      <div class="tb-mode-choice" id="addModeChoice">
        <button data-mode="paper" class="picked paper">Paper</button>
        <button data-mode="live">Live</button>
      </div>
      <div class="tb-confirm-live" id="addConfirmLive">
        <div class="tb-confirm-live-warn">⚠ this will place REAL orders. type LIVE to confirm:</div>
        <input type="text" id="addConfirmLiveInput" placeholder="Type LIVE">
      </div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Order product</div>
      <select id="addProduct"><option value="MIS" selected>MIS — intraday, closed at EOD</option><option value="NRML">NRML</option></select>
      <select id="addNrmlEod" style="display:none"><option value="CARRY">NRML: carry overnight (not closed at EOD)</option><option value="CLOSE">NRML: close at EOD (like MIS)</option></select>
      <div class="tb-form-hint" id="addProductHint">MIS orders are squared off by the broker and closed by the engine at EOD.</div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Profit target in points (tick-monitored, blank = none)</div>
      <input type="number" id="addTarget" min="0" step="any">
    </div>
    <div class="tb-form-row" id="addAlmaBandRow" style="display:none">
      <label class="tb-form-row-inline"><input type="checkbox" id="addAlmaBand" checked><span>Use ALMA band gate (ALMA_PRO_FAST only, default: ON)</span></label>
    </div>
    <div class="tb-form-row" id="addAlmaFastLenRow" style="display:none">
      <div class="tb-form-label">Fast ALMA length (ALMA_PRO_FAST only, blank = default)</div>
      <input type="number" id="addAlmaFastLen" min="1" step="1">
    </div>
    <div class="tb-form-row" id="addAlmaBandLenRow" style="display:none">
      <div class="tb-form-label">Band ALMA length (ALMA_PRO_FAST only, blank = default)</div>
      <input type="number" id="addAlmaBandLen" min="1" step="1">
    </div>
    <div class="tb-form-row" id="addAlmaChopRow" style="display:none">
      <label class="tb-form-row-inline"><input type="checkbox" id="addAlmaChop" checked><span>Use Choppiness Index entry filter (ALMA_PRO_FAST/ALMA_PRO_SLOW only, default: ON)</span></label>
    </div>
    <div class="tb-form-row" id="addBandStepRow" style="display:none">
      <div class="tb-form-label">Band step in price points (DYNAMIC_BAND only, blank = default)</div>
      <input type="number" id="addBandStep" min="0" step="any">
    </div>
    <div class="tb-form-row" id="addDsbDualRow" style="display:none">
      <div class="tb-form-label">DSB_DUAL: DSB 2 step in price points (slower band, blank = default 2; the step above is DSB 1)</div>
      <input type="number" id="addBandStep2" min="0" step="any">
      <div class="tb-form-label" style="margin-top:8px">When DSB 1 flips while in a trade</div>
      <select id="addDsbDualMode">
        <option value="HOLD">Hold until DSB 2 agrees, then reverse (default)</option>
        <option value="EXIT">Exit when DSB 1 flips; re-enter when both agree</option>
        <option value="DISAGREE">Exit whenever the two DSBs disagree</option>
      </select>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max losing reversals per day, then flat until next session (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="addMaxLosingSwitches" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max profitable trades per day, any exit, then cooldown until next session (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="addMaxProfitTrades" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max losing trades per day, any exit (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="addMaxLosingTrades" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Scalp target in \u20b9 per trade: exits on the live tick, then waits for the next signal (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="addScalpTarget" min="1" step="any">
      <label class="tb-form-row-inline"><input type="checkbox" id="addScalpStopDay"><span>After a scalp target hit, take no more trades that day</span></label>
      ${scalpNextFields("add", null)}
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Exit on (Dynamic Mid / Mid HL / ALMA + Step Band only): the flip signal, or only the stop-loss</div>
      <select id="addDsbExitMode"><option value="FLIP">Signal flip (default)</option><option value="SL">Stop-loss only (hold through flips)</option></select>
    </div>
    <div class="tb-form-row" id="addGreyExitRow" style="display:none">
      <label class="tb-form-row-inline"><input type="checkbox" id="addGreyExit"><span>Exit on grey state instead of holding through it (ALMA_TRI_BAND only, default: hold)</span></label>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="addDisableDouble"><span>Disable double orders (blocks reversal re-entries only, default: allowed)</span></label>
      <div class="tb-form-hint">Reversal re-entries stay gated only by the Choppiness Index check every entry already gets, whether checked or not</div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">ATR stop-loss multiplier (blank = default)</div>
      <input type="number" id="addAtrSlMult" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Hard stop-loss \u20b9 per position \u2014 replaces the ATR stop when set (blank = use ATR)</div>
      <input type="number" id="addHardSl" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="addRiskObserver"><span>Risk Observer (DSB_DUAL only): 15m shadow monitor, alerts + Risk Observer tab, never places or changes orders</span></label>
      <label class="tb-form-row-inline"><input type="checkbox" id="addSlDisabled"><span>Disable stop-loss (no ATR / hard stop; exits only on the strategy signal, target or end of day)</span></label>
    </div>
    <div class="tb-form-row" id="addFlipConfirmRow" style="display:none">
      <div class="tb-form-label">Reversal candles required to flip, anti-whipsaw (blank = 1, immediate)</div>
      <input type="number" id="addFlipConfirm" min="1" step="1">
    </div>
    <div id="addStratParams" style="display:none"></div>
    <div class="tb-form-row" id="addEntryTimeRow">
      <div class="tb-form-label">Entry time IST \u2014 no new entries before it (default 09:15 \u2014 clear it to trade from the start)</div>
      <input type="time" id="addEntryTime" value="09:15">
    </div>
    <div class="tb-form-row" id="addDhabEntryRow" style="display:none">
      <div class="tb-form-label">Trade entry time IST \u2014 the first candle (15m by default) at/after it takes the previous daily HA candle's side (blank = 10:00)</div>
      <input type="time" id="addDhabEntry">
      <div class="tb-form-label" style="margin-top:8px">Daily candle used \u2014 previous = yesterday's completed daily HA candle; present = today's forming daily HA candle at entry time</div>
      <select id="addDhabCandle">
        <option value="">Previous day (default)</option>
        <option value="PREVIOUS">Previous day (explicit)</option>
        <option value="CURRENT">Present day (forming)</option>
      </select>
      <label class="tb-form-row-inline" style="margin-top:8px"><input type="checkbox" id="addSlTrail" ><span>Trail the stop (chandelier) \u2014 best price since entry \u2213 ATR stop distance, only ever tightens</span></label>
      <div class="tb-form-label" style="margin-top:8px">ATR timeframe for the stop distance \u2014 1h uses completed 1-hour bars</div>
      <select id="addAtrTf">
        <option value="15m" >Instrument candles (default)</option>
        <option value="1h" >1-hour ATR</option>
      </select>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="addVolumeFilter"><span>Only enter when volume is above its SMA</span></label>
      <div class="tb-form-hint">Period below only applies while this is checked</div>
      <input type="number" id="addVolumeSmaPeriod" min="1" step="1" placeholder="SMA period, blank = default">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="addLongCandleFilter" checked><span>Block new entries after an abnormally large candle</span></label>
      <div class="tb-form-hint">On by default. Existing SL/target/exit are never affected.</div>
      <input type="number" id="addLongCandleAtrPeriod" min="1" step="1" placeholder="ATR period, blank = default (14)">
      <input type="number" id="addLongCandleAtrMult" min="0" step="any" placeholder="ATR multiplier, blank = default (1.5)">
      <input type="number" id="addLongCandleCooldown" min="0" step="1" value="0" placeholder="Cooldown candles (default 0)">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max daily loss in rupees, quits for the day if breached (blank = no floor)</div>
      <input type="number" id="addMaxDailyLoss" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="addDailyHaGate"><span>Only allow entries matching the previous daily HA candle's color (green=long only, red=short only)</span></label>
      <div class="tb-form-hint">Off by default; when on, applies universally regardless of strategy.</div>
    </div>
    <div id="addErrBox"></div>
    <button class="tb-submit-btn" id="addSubmit">Start instrument</button>
  `;
  tbAddBody.querySelector("#addBack").addEventListener("click", renderAddSearchStep);

  let pickedStrategy = defaultStrat;
  const CANDLE_LABELS = { RAW: "Raw (time candles)", HA: "Heikin-Ashi", RANGE: "Range bars" };
  const candleSel = tbAddBody.querySelector("#addCandleType");
  const rangeInp = tbAddBody.querySelector("#addRangeSize");
  const rangeLbl = tbAddBody.querySelector("#addRangeRowLabel");
  const candleWarn = tbAddBody.querySelector("#addCandleWarn");
  function refreshCandleWarn() {
    const chosen = candleSel.value;
    rangeInp.style.display = rangeLbl.style.display = chosen === "RANGE" ? "" : "none";
    const info = strategies.find(x => x.key === pickedStrategy);
    const native = info && info.nativeCandle;
    if (chosen && native && chosen !== native) {
      candleWarn.style.display = "";
      candleWarn.textContent = `⚠ ${info.label} is designed for ${CANDLE_LABELS[native]} — you chose ${CANDLE_LABELS[chosen]}, so the strategy will run on ${CANDLE_LABELS[chosen]} instead (its own candle handling is overridden; results will differ from the original design).`;
    } else candleWarn.style.display = "none";
  }
  candleSel.addEventListener("change", refreshCandleWarn);
  const stratList = tbAddBody.querySelector("#addStrategyList");
  const almaBandRow = tbAddBody.querySelector("#addAlmaBandRow");
  const almaFastLenRow = tbAddBody.querySelector("#addAlmaFastLenRow");
  const almaBandLenRow = tbAddBody.querySelector("#addAlmaBandLenRow");
  const almaChopRow = tbAddBody.querySelector("#addAlmaChopRow");
  const bandStepRow = tbAddBody.querySelector("#addBandStepRow");
  const dsbDualRow = tbAddBody.querySelector("#addDsbDualRow");
  const greyExitRow = tbAddBody.querySelector("#addGreyExitRow");
  const flipConfirmRow = tbAddBody.querySelector("#addFlipConfirmRow");
  const dhabEntryRow = tbAddBody.querySelector("#addDhabEntryRow");
  const stratParamsBox = tbAddBody.querySelector("#addStratParams");
  function renderAddStratParams(info) {
    const spec = info && info.params;
    stratParamsBox.style.display = spec ? "" : "none";
    stratParamsBox.innerHTML = spec ? spFormHtml(spec, {}, "addSp") + `<div class="tb-form-label" style="margin-top:6px;color:var(--warn,#b8860b)">${info.forceCarry ? "Multi-day strategy: always NRML + carry-overnight. " : ""}${info.ownGates ? "Chop / volume / long-candle / HTF / daily-HA gates are not applied to this strategy." : "Universal entry gates (chop, volume, long-candle, HTF, daily-HA) apply as configured under risk management."}</div>` : "";
    tbAddBody.querySelector("#addEntryTimeRow").style.display = ((info && info.ownGates) || (info && info.key === "DAILY_HA_BIAS")) ? "none" : "";
    applyMinimalForm(tbAddBody, "add", !!(info && info.minimalForm));
  }
  const _grp = { last: null, any: strategies.some(x => x.custom) };
  [...strategies.filter(x => x.custom), ...strategies.filter(x => !x.custom)].forEach(s => {
    strategyGroupHeader(stratList, s, _grp);
    const div = document.createElement("div");
    div.className = "tb-strategy-item" + (s.key === defaultStrat ? " picked" : "");
    div.innerHTML = `<div class="tb-strategy-item-label">${s.label}${s.custom ? ' <span class="tb-native-tag">custom</span>' : ""}${s.key === defaultStrat ? " (default)" : ""}${s.nativeCandle ? ` <span class="tb-native-tag">[native: ${CANDLE_LABELS[s.nativeCandle]}]</span>` : ""}</div><div class="tb-strategy-item-desc">${s.description}</div>`;
    div.addEventListener("click", () => {
      pickedStrategy = s.key;
      stratList.querySelectorAll(".tb-strategy-item").forEach(el => el.classList.remove("picked"));
      div.classList.add("picked");
      refreshCandleWarn();
      updateTimeframeOptions(s.timeframe);
      almaBandRow.style.display = s.key === "ALMA_PRO_FAST" ? "" : "none";
      almaFastLenRow.style.display = s.key === "ALMA_PRO_FAST" ? "" : "none";
      almaBandLenRow.style.display = (s.key === "ALMA_PRO_FAST" && tbAddBody.querySelector("#addAlmaBand").checked) ? "" : "none";
      almaChopRow.style.display = (s.key === "ALMA_PRO_FAST" || s.key === "ALMA_PRO_SLOW") ? "" : "none";
      bandStepRow.style.display = (s.key === "DYNAMIC_BAND" || s.key === "DYNAMIC_MID_COLOR" || (s.key === "DYNAMIC_MID_COLOR_HL" || s.key === "ALMA_DSB" || s.key === "DSB_GREY" || s.key === "DSB_DUAL")) ? "" : "none";
      dsbDualRow.style.display = s.key === "DSB_DUAL" ? "" : "none";
      greyExitRow.style.display = s.key === "ALMA_TRI_BAND" ? "" : "none";
      flipConfirmRow.style.display = s.key === "PURE_HA" ? "" : "none";
      dhabEntryRow.style.display = s.key === "DAILY_HA_BIAS" ? "" : "none";
      tbAddBody.querySelector("#addEntryTimeRow").style.display = s.key === "DAILY_HA_BIAS" ? "none" : "";
      renderAddStratParams(s);
    });
    stratList.appendChild(div);
  });
  // Band length row also depends on the band-gate checkbox itself (only
  // meaningful while the gate is on) — separate listener, not just the
  // per-strategy click handler above, so toggling the checkbox alone
  // (without changing strategy) updates its visibility too.
  tbAddBody.querySelector("#addAlmaBand").addEventListener("change", e => {
    almaBandLenRow.style.display = (pickedStrategy === "ALMA_PRO_FAST" && e.target.checked) ? "" : "none";
  });

  const tfSelect = tbAddBody.querySelector("#addTimeframe");
  function updateTimeframeOptions(defaultTf) {
    tfSelect.innerHTML = "";
    (addState.allTimeframes || ["5m", "15m", "30m", "1h", "1d"]).forEach(tf => {
      const opt = document.createElement("option");
      opt.value = tf;
      opt.textContent = tf + (tf === defaultTf ? " (default)" : "");
      if (tf === defaultTf) opt.selected = true;
      tfSelect.appendChild(opt);
    });
  }
  const defStratInfo = strategies.find(s => s.key === defaultStrat);
  updateTimeframeOptions(defStratInfo ? defStratInfo.timeframe : "15m");
  renderAddStratParams(defStratInfo);
  almaBandRow.style.display = defaultStrat === "ALMA_PRO_FAST" ? "" : "none";
  almaFastLenRow.style.display = defaultStrat === "ALMA_PRO_FAST" ? "" : "none";
  almaBandLenRow.style.display = defaultStrat === "ALMA_PRO_FAST" ? "" : "none";
  almaChopRow.style.display = (defaultStrat === "ALMA_PRO_FAST" || defaultStrat === "ALMA_PRO_SLOW") ? "" : "none";

  const modeBtns = tbAddBody.querySelectorAll("#addModeChoice button");
  const confirmLiveBox = tbAddBody.querySelector("#addConfirmLive");
  let isLive = false;
  modeBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      modeBtns.forEach(b => b.classList.remove("picked", "paper", "live"));
      isLive = btn.dataset.mode === "live";
      btn.classList.add("picked", btn.dataset.mode);
      confirmLiveBox.classList.toggle("show", isLive);
    });
  });

  tbAddBody.querySelector("#addSubmit").addEventListener("click", async () => {
    const errBox = tbAddBody.querySelector("#addErrBox");
    errBox.innerHTML = "";
    const submitBtn = tbAddBody.querySelector("#addSubmit");
    const lotMultInput = tbAddBody.querySelector("#addLotMult");
    if (p.lotMultRequired && (!lotMultInput.value || Number(lotMultInput.value) <= 0)) {
      errBox.innerHTML = `<div class="tb-err-box">Lot multiplier is required</div>`;
      return;
    }
    if (isLive && tbAddBody.querySelector("#addConfirmLiveInput").value !== "LIVE") {
      errBox.innerHTML = `<div class="tb-err-box">Type LIVE to confirm live mode</div>`;
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "Starting...";
    try {
      const body = {
        underlying: addState.underlying,
        exchange: addState.exchange,
        lots: tbAddBody.querySelector("#addLots").value,
        lotMultOverride: p.lotMultRequired ? lotMultInput.value : undefined,
        live: isLive,
        confirmLive: isLive ? tbAddBody.querySelector("#addConfirmLiveInput").value : undefined,
        product: tbAddBody.querySelector("#addProduct").value,
        nrmlEod: tbAddBody.querySelector("#addProduct").value === "NRML" ? tbAddBody.querySelector("#addNrmlEod").value : undefined,
        strategy: pickedStrategy,
        candleType: candleSel.value || undefined,
        rangeSize: candleSel.value === "RANGE" ? (rangeInp.value || undefined) : undefined,
        timeframe: tfSelect.value,
        targetPoints: tbAddBody.querySelector("#addTarget").value || undefined,
        almaBandEnabled: pickedStrategy === "ALMA_PRO_FAST" ? tbAddBody.querySelector("#addAlmaBand").checked : undefined,
        almaFastLen: pickedStrategy === "ALMA_PRO_FAST" ? (tbAddBody.querySelector("#addAlmaFastLen").value || undefined) : undefined,
        almaBandLen: pickedStrategy === "ALMA_PRO_FAST" ? (tbAddBody.querySelector("#addAlmaBandLen").value || undefined) : undefined,
        almaChopFilterEnabled: (pickedStrategy === "ALMA_PRO_FAST" || pickedStrategy === "ALMA_PRO_SLOW") ? tbAddBody.querySelector("#addAlmaChop").checked : undefined,
        maxDailyLoss: tbAddBody.querySelector("#addMaxDailyLoss").value || undefined,
        maxLosingSwitches: tbAddBody.querySelector("#addMaxLosingSwitches").value || undefined,
        maxLosingTrades: tbAddBody.querySelector("#addMaxLosingTrades").value || undefined,
        maxProfitTrades: tbAddBody.querySelector("#addMaxProfitTrades").value || undefined,
        scalpTarget: tbAddBody.querySelector("#addScalpTarget").value || undefined,
        scalpStopDay: tbAddBody.querySelector("#addScalpStopDay").checked,
        scalpNext: scalpNextValue(tbAddBody, "add") || undefined,
        dsbExitMode: tbAddBody.querySelector("#addDsbExitMode").value,
        bandStep2: pickedStrategy === "DSB_DUAL" ? (tbAddBody.querySelector("#addBandStep2").value || undefined) : undefined,
        dsbDualMode: pickedStrategy === "DSB_DUAL" ? tbAddBody.querySelector("#addDsbDualMode").value : undefined,
        bandStep: (pickedStrategy === "DYNAMIC_BAND" || pickedStrategy === "DYNAMIC_MID_COLOR" || (pickedStrategy === "DYNAMIC_MID_COLOR_HL" || pickedStrategy === "ALMA_DSB" || pickedStrategy === "DSB_GREY" || pickedStrategy === "DSB_DUAL")) ? (tbAddBody.querySelector("#addBandStep").value || undefined) : undefined,
        greyExitEnabled: pickedStrategy === "ALMA_TRI_BAND" ? tbAddBody.querySelector("#addGreyExit").checked : undefined,
        disableDoubleOrders: tbAddBody.querySelector("#addDisableDouble").checked,
        atrSlMult: tbAddBody.querySelector("#addAtrSlMult").value || undefined,
        hardSlRupees: tbAddBody.querySelector("#addHardSl").value || undefined,
        slDisabled: tbAddBody.querySelector("#addSlDisabled").checked || undefined,
        riskObserver: (pickedStrategy === "DSB_DUAL" && tbAddBody.querySelector("#addRiskObserver").checked) || undefined,
        flipConfirmCandles: pickedStrategy === "PURE_HA" ? (tbAddBody.querySelector("#addFlipConfirm").value || undefined) : undefined,
        strategyParams: (() => { const info = strategies.find(x => x.key === pickedStrategy); return info && info.params ? spRead(tbAddBody, info.params, "addSp") : undefined; })(),
        dailyBiasEntryTime: pickedStrategy === "DAILY_HA_BIAS" ? (tbAddBody.querySelector("#addDhabEntry").value || undefined) : undefined,
        slTrail: pickedStrategy === "DAILY_HA_BIAS" ? tbAddBody.querySelector("#addSlTrail").checked : undefined,
        atrSlTimeframe: pickedStrategy === "DAILY_HA_BIAS" ? tbAddBody.querySelector("#addAtrTf").value : undefined,
        entryTime: pickedStrategy !== "DAILY_HA_BIAS" ? (tbAddBody.querySelector("#addEntryTime").value || undefined) : undefined,
        dailyBiasCandle: pickedStrategy === "DAILY_HA_BIAS" ? (tbAddBody.querySelector("#addDhabCandle").value || undefined) : undefined,
        volumeFilterEnabled: tbAddBody.querySelector("#addVolumeFilter").checked,
        volumeSmaPeriod: tbAddBody.querySelector("#addVolumeSmaPeriod").value || undefined,
        longCandleFilterEnabled: tbAddBody.querySelector("#addLongCandleFilter").checked,
        longCandleAtrPeriod: tbAddBody.querySelector("#addLongCandleAtrPeriod").value || undefined,
        longCandleAtrMult: tbAddBody.querySelector("#addLongCandleAtrMult").value || undefined,
        longCandleCooldownCandles: tbAddBody.querySelector("#addLongCandleCooldown").value || undefined,
        dailyHaGateEnabled: tbAddBody.querySelector("#addDailyHaGate").checked,
      };
      const res = await fetch("/api/toolbox/instrument", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed")}</div>`;
        submitBtn.disabled = false;
        submitBtn.textContent = "Start instrument";
        return;
      }
      tbAddModal.classList.remove("open");
      appendLog({ type: "SYS", text: `Started ${data.name} — ${isLive ? "LIVE" : "PAPER"} — ${pickedStrategy} @ ${data.timeframe}` });
      loadToolboxList();
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
      submitBtn.disabled = false;
      submitBtn.textContent = "Start instrument";
    }
  });
}

// ── backtest modal ───────────────────────────────────────────────────────
const tbBacktestModal = document.getElementById("tbBacktestModal");
const tbBacktestBody = document.getElementById("tbBacktestBody");
const tbBacktestClose = document.getElementById("tbBacktestClose");
document.getElementById("tbOpenBacktest").addEventListener("click", openBacktestModal);
tbBacktestClose.addEventListener("click", () => tbBacktestModal.classList.remove("open"));
tbBacktestModal.addEventListener("click", e => { if (e.target === tbBacktestModal) tbBacktestModal.classList.remove("open"); });

let btState = {};

// Bulk-bar Backtest: open the wizard already set to the selected instrument's strategy / underlying / exchange / candle type.
document.getElementById("tbBacktestSel").addEventListener("click", async () => {
  const names = getSelectedNames();
  if (names.length !== 1) { alert(names.length === 0 ? "Select an instrument to backtest." : "Select just one instrument to backtest."); return; }
  const inst = toolboxInstruments.find(i => i.name === names[0]);
  if (!inst) return;
  btState = { exchange: inst.exchange || "MCX", strategy: inst.strategy, underlying: inst.underlying, candleType: inst.candleType || null,
              rangeSize: inst.rangeSize ?? null, defaultTimeframe: inst.timeframe || null, prefill: inst, sourceName: inst.name };
  tbBacktestBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbBacktestModal.classList.add("open");
  try {
    const stratData = await (await fetch("/api/toolbox/strategies")).json();
    btState.strategies = stratData.strategies;
    btState.timeframes = stratData.timeframes;
    const s = btState.strategies.find(x => x.key === inst.strategy);
    if (s && !btState.defaultTimeframe) btState.defaultTimeframe = s.timeframe;
    if (s && !s.nativeCandle) btState.candleType = null;
    renderBacktestParamsStep();
  } catch (err) {
    tbBacktestBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
});

async function openBacktestModal() {
  btState = { exchange: "MCX" };
  tbBacktestBody.innerHTML = `<div class="tb-form-hint">Loading strategies...</div>`;
  tbBacktestModal.classList.add("open");
  try {
    const stratData = await (await fetch("/api/toolbox/strategies")).json();
    btState.strategies = stratData.strategies;
    btState.timeframes = stratData.timeframes;
    renderBacktestStrategyStep();
  } catch (err) {
    tbBacktestBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

function renderBacktestStrategyStep() {
  tbBacktestBody.innerHTML = `
    <div class="tb-form-row">
      <div class="tb-form-label">Step 1/3 — candle type, then strategy</div>
      <select id="btCandleType">
        <option value="">Strategy's native (default)</option>
        <option value="RAW">Raw (time candles)</option>
        <option value="HA">Heikin-Ashi</option>
        <option value="RANGE">Range bars</option>
      </select>
      <input type="number" id="btRangeSize" min="0" step="any" placeholder="Range size, blank = ATR default" style="display:none;margin-top:6px">
      <div class="tb-form-hint">Picking a type the strategy wasn't designed for overrides it — you'll see the warning when you pick the strategy.</div>
    </div>
    <div class="tb-form-row"><div id="btStrategyList"></div></div>`;
  const btCandleSel = tbBacktestBody.querySelector("#btCandleType");
  const btRangeInp = tbBacktestBody.querySelector("#btRangeSize");
  btCandleSel.value = btState.candleType || "";
  btRangeInp.style.display = btCandleSel.value === "RANGE" ? "" : "none";
  btCandleSel.addEventListener("change", () => { btRangeInp.style.display = btCandleSel.value === "RANGE" ? "" : "none"; });
  const list = tbBacktestBody.querySelector("#btStrategyList");
  const _grp = { last: null, any: btState.strategies.some(x => x.custom) };
  [...btState.strategies.filter(x => x.custom), ...btState.strategies.filter(x => !x.custom)].forEach(s => {
    strategyGroupHeader(list, s, _grp);
    const div = document.createElement("div");
    div.className = "tb-strategy-item";
    div.innerHTML = `<div class="tb-strategy-item-label">${s.label}${s.custom ? ' <span class="tb-native-tag">custom</span>' : ""}${s.nativeCandle ? ` <span class="tb-native-tag">[native: ${CANDLE_TEXT[s.nativeCandle]}]</span>` : ""}</div><div class="tb-strategy-item-desc">${s.description}</div>`;
    div.addEventListener("click", () => {
      btState.candleType = s.nativeCandle ? (btCandleSel.value || null) : null;
      btState.rangeSize = btState.candleType === "RANGE" ? (btRangeInp.value || null) : null;
      btState.candleWarn = (btState.candleType && s.nativeCandle && btState.candleType !== s.nativeCandle)
        ? `⚠ ${s.label} is designed for ${CANDLE_TEXT[s.nativeCandle]} — you chose ${CANDLE_TEXT[btState.candleType]}, so the strategy will run on ${CANDLE_TEXT[btState.candleType]} instead (its own candle handling is overridden; results will differ from the original design).`
        : null;
      btState.strategy = s.key;
      btState.defaultTimeframe = s.timeframe;
      renderBacktestInstrumentStep();
    });
    list.appendChild(div);
  });
}

function renderBacktestInstrumentStep() {
  tbBacktestBody.innerHTML = `
    <button class="tb-back-link" id="btBack1">‹ Back to strategy</button>
    ${btState.candleWarn ? `<div class="tb-warn-box">${btState.candleWarn}</div>` : ""}
    <div class="tb-form-row">
      <div class="tb-form-label">Step 2/3 — instrument</div>
      <div class="tb-mode-choice" id="btExchangeChoice">
        <button data-ex="MCX" class="picked paper">MCX Futures</button>
        <button data-ex="NSE">NSE Stocks</button>
      </div>
    </div>
    <div class="tb-search-row">
      <input type="text" id="btSearchInput" placeholder="Search underlying...">
      <button id="btSearchBtn">Search</button>
    </div>
    <div class="tb-pick-list" id="btPickList"></div>
    <div class="tb-form-hint" id="btSearchHint"></div>
  `;
  tbBacktestBody.querySelector("#btBack1").addEventListener("click", renderBacktestStrategyStep);
  const exBtns = tbBacktestBody.querySelectorAll("#btExchangeChoice button");
  exBtns.forEach(btn => btn.addEventListener("click", () => {
    exBtns.forEach(b => b.classList.remove("picked", "paper", "live"));
    btn.classList.add("picked", btn.dataset.ex === "MCX" ? "paper" : "live");
    btState.exchange = btn.dataset.ex;
    searchInput.placeholder = btState.exchange === "NSE" ? "e.g. NIFTY, BANK, RELIANCE..." : "Search underlying...";
    searchInput.value = "";
    runSearch();
  }));
  const searchInput = tbBacktestBody.querySelector("#btSearchInput");
  const pickList = tbBacktestBody.querySelector("#btPickList");
  const hint = tbBacktestBody.querySelector("#btSearchHint");
  async function runSearch() {
    hint.textContent = "Searching...";
    pickList.innerHTML = "";
    try {
      const q = searchInput.value.trim();
      const data = await (await fetch(`/api/toolbox/instruments?exchange=${btState.exchange}&indices=1&q=${encodeURIComponent(q)}`)).json();
      if (data.error) { hint.textContent = data.error; return; }
      if (data.matches.length === 0) { hint.textContent = "No matches"; return; }
      hint.textContent = data.truncated ? `Showing 500 of ${data.total} — narrow your search` : `${data.matches.length} match(es)`;
      data.matches.forEach(u => {
        const btn = document.createElement("button");
        btn.className = "tb-pick-item";
        btn.textContent = u;
        btn.addEventListener("click", () => { btState.underlying = u; renderBacktestParamsStep(); });
        pickList.appendChild(btn);
      });
    } catch (err) {
      hint.textContent = `Search failed: ${escHtml(err.message)}`;
    }
  }
  tbBacktestBody.querySelector("#btSearchBtn").addEventListener("click", runSearch);
  searchInput.addEventListener("keydown", e => { if (e.key === "Enter") runSearch(); });
  runSearch();
}

async function renderBacktestParamsStep() {
  tbBacktestBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  let paramDefs = [];
  let preview = null;
  try {
    const [paramsRes, previewRes] = await Promise.all([
      fetch(`/api/toolbox/backtest/params/${btState.strategy}`),
      fetch(`/api/toolbox/instruments/${encodeURIComponent(btState.underlying)}/preview?exchange=${btState.exchange}`),
    ]);
    paramDefs = await paramsRes.json();
    if (!Array.isArray(paramDefs)) paramDefs = [];
    preview = await previewRes.json();
    if (preview.error) preview = null; // resolution can still fail here; submit will surface the real error
  } catch { /* proceed with defaults-only form; submit-time validation still catches a missing multiplier */ }

  tbBacktestBody.innerHTML = `
    <button class="tb-back-link" id="btBack2">‹ Back to instrument</button>
    <div class="tb-form-row">
      <div class="tb-form-label">Step 3/3 — range & params</div>
      <div class="tb-form-hint">${btState.underlying} — ${(btState.strategies.find(s => s.key === btState.strategy) || {}).label || btState.strategy}</div>
    </div>
    <div class="tb-form-row"><div class="tb-form-label">Timeframe</div><select id="btTimeframe"></select></div>
    <div class="tb-form-row"><div class="tb-form-label">Days back (default 30, or "max" for all available history) \u2014 ignored when a From date is picked</div><input type="text" inputmode="numeric" id="btDays" placeholder="30 or max"></div>
    <div class="tb-form-row"><div class="tb-form-label">Or pick dates (IST) \u2014 From</div><input type="date" id="btFrom"></div>
    <div class="tb-form-row"><div class="tb-form-label">To (blank = today)</div><input type="date" id="btTo"></div>
    <div class="tb-form-row" id="btLotMultRow" style="display:${preview && preview.lotMultRequired ? "" : "none"}">
      <div class="tb-form-label">Lot multiplier (required for this instrument) <span class="req-star" title="required">*</span></div>
      <input type="number" id="btLotMult" min="0" step="any">
    </div>
    <div id="btParamsBox"></div>
    <div class="tb-form-row">
      <div class="tb-form-label">Risk (same as toolbox's backtest wizard)</div>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btChopEnabled" checked><span>Choppiness Index filter on every entry (default Y)</span></label>
      <input type="number" id="btChopPeriod" placeholder="Period, default 9" min="1" step="1">
      <input type="number" id="btChopMax" placeholder="Max threshold, default 58" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btLcEnabled" checked><span>Block entries after an abnormally large candle (default Y)</span></label>
      <input type="number" id="btLcPeriod" placeholder="ATR period, default 14" min="1" step="1">
      <input type="number" id="btLcMult" placeholder="ATR multiplier, default 1.5" min="0" step="any">
      <input type="number" id="btLcCooldown" value="0" placeholder="Cooldown candles, default 0" min="0" step="1">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btDoubleDisabled"><span>Disable double orders, blocks reversal re-entries only (default N)</span></label>
    </div>
    <div class="tb-form-row" id="btAtrRow">
      <div class="tb-form-label">ATR stop-loss multiplier (blank = default)</div>
      <input type="number" id="btAtrMult" min="0" step="any">
    </div>
    <div class="tb-form-row" id="btHardSlRow">
      <div class="tb-form-label">Hard stop-loss \u20b9 per position \u2014 replaces the ATR stop when set (blank = use ATR)</div>
      <input type="number" id="btHardSl" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btSlDisabled"><span>Disable stop-loss (exits only on the strategy signal, target or end of day)</span></label>
    </div>
    <div class="tb-form-row" id="btEntryTimeRow">
      <div class="tb-form-label">Entry time IST \u2014 no new entries before it (default 09:15 \u2014 clear it for off)</div>
      <input type="time" id="btEntryTime" value="09:15">
    </div>
    <div id="btStratParams" style="display:none"></div>
    <div class="tb-form-row" id="btCostsRow">
      <div class="tb-form-label">MCX costs (brokerage, CTT, exchange/SEBI/GST/stamp + slippage) \u2014 results become NET of costs. Default: on for the newer strategies, off for the older ones (their historical gross numbers)</div>
      <select id="btCosts"><option value="">Default for this strategy</option><option value="true">On</option><option value="false">Off (gross)</option></select>
      <input type="number" id="btSlipTicks" min="0" max="20" step="any" placeholder="slippage ticks per side (default 1)" style="margin-top:6px">
      <input type="number" id="btCostPerTrade" min="0" max="100000" step="any" placeholder="flat cost Rs per lot per round trip (e.g. Zinc 120, NatGas 80) \u2014 overrides the rate model" style="margin-top:6px">
    </div>
    <div class="tb-form-row" id="btDhabEntryRow" style="display:none">
      <div class="tb-form-label">Trade entry time IST \u2014 the first candle at/after it takes the previous daily HA candle's side (blank = 10:00)</div>
      <input type="time" id="btDhabEntry">
      <div class="tb-form-label" style="margin-top:8px">Daily candle used \u2014 previous = yesterday's completed daily HA candle; present = today's forming daily HA candle at entry time</div>
      <select id="btDhabCandle">
        <option value="">Previous day (default)</option>
        <option value="PREVIOUS">Previous day (explicit)</option>
        <option value="CURRENT">Present day (forming)</option>
      </select>
      <label class="tb-form-row-inline" style="margin-top:8px"><input type="checkbox" id="btSlTrail" ><span>Trail the stop (chandelier) \u2014 best price since entry \u2213 ATR stop distance, only ever tightens</span></label>
      <div class="tb-form-label" style="margin-top:8px">ATR timeframe for the stop distance \u2014 1h uses completed 1-hour bars</div>
      <select id="btAtrTf">
        <option value="15m" >Instrument candles (default)</option>
        <option value="1h" >1-hour ATR</option>
      </select>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btVolEnabled"><span>Only enter when volume is above its SMA (default N)</span></label>
      <input type="number" id="btVolPeriod" placeholder="SMA period, default 20" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btCarry"><span>Carry positions overnight past EOD, NRML-style (default N)</span></label>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max daily loss in rupees, quits for the day if breached (blank = no floor)</div>
      <input type="number" id="btMaxLoss" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max losing reversals per day, then flat until next session (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="btMaxLosingSwitches" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max profitable trades per day, any exit, then cooldown until next session (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="btMaxProfitTrades" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Max losing trades per day, any exit (Dynamic Step Band family only, blank = off)</div>
      <input type="number" id="btMaxLosingTrades" min="1" step="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Profit target in points (blank = none). Backtest checks it against each candle's high/low; after a hit the day ends if the day's net is \u2265 0, otherwise trading continues.</div>
      <input type="number" id="btTarget" min="0" step="any">
      <label class="tb-form-row-inline"><input type="checkbox" id="btAdaptive"><span>Use adaptive target sizing instead (CHOP + DPI efficiency) \u2014 only applies while the target above is blank. The scalp target below overrides both.</span></label>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Scalp target in \u20b9 per trade, then wait for the next signal (Dynamic Step Band family only, blank = off). Backtest checks it against each candle's high/low.</div>
      <input type="number" id="btScalpTarget" min="1" step="any">
      <label class="tb-form-row-inline"><input type="checkbox" id="btScalpStopDay"><span>After a scalp target hit, take no more trades that day</span></label>
      ${scalpNextFields("bt", null)}
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Exit on (Dynamic Mid / Mid HL / ALMA + Step Band only): the flip signal, or only the stop-loss</div>
      <select id="btDsbExitMode"><option value="FLIP">Signal flip (default)</option><option value="SL">Stop-loss only (hold through flips)</option></select>
    </div>
    <div class="tb-form-row" id="btDsbDualRow" style="display:none">
      <div class="tb-form-label">DSB 1 flip while in a trade (Dual Dynamic Step Band: DSB 1 / DSB 2 steps are in the parameters above)</div>
      <select id="btDsbDualMode">
        <option value="HOLD">Hold until DSB 2 agrees, then reverse (default)</option>
        <option value="EXIT">Exit when DSB 1 flips; re-enter when both agree</option>
        <option value="DISAGREE">Exit whenever the two DSBs disagree</option>
      </select>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Session target in rupees, quits for the day once reached (blank = no ceiling)</div>
      <input type="number" id="btSessionTarget" min="0" step="any">
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="btDailyHaGate"><span>Only allow entries matching the previous daily HA candle's color (green=long only, red=short only) (default N)</span></label>
    </div>
    <div id="btErrBox"></div>
    <div id="btResultBox"></div>
    <button class="tb-submit-btn" id="btSubmit">Run backtest</button>
  `;
  tbBacktestBody.querySelector("#btBack2").addEventListener("click", renderBacktestInstrumentStep);

  // ALMA_BAND's stop is the opposite band line, not ATR-based (Sep 2026) —
  // hide the ATR field entirely rather than show a control that does
  // nothing, same reasoning as the CLI skipping this prompt for it.
  if (btState.strategy === "ALMA_BAND") {
    tbBacktestBody.querySelector("#btAtrRow").style.display = "none";
    tbBacktestBody.querySelector("#btHardSlRow").style.display = "none";
  }
  {
    const sinfo = (btState.strategies || []).find(x => x.key === btState.strategy);
    const box = tbBacktestBody.querySelector("#btStratParams");
    if (sinfo && sinfo.params) {
      box.style.display = ""; box.innerHTML = spFormHtml(sinfo.params, {}, "btSp");
      if (sinfo.ownGates) tbBacktestBody.querySelector("#btEntryTimeRow").style.display = "none";
    }
    applyMinimalForm(tbBacktestBody, "bt", !!(sinfo && sinfo.minimalForm));
  }
  if (btState.strategy === "DAILY_HA_BIAS") {
    tbBacktestBody.querySelector("#btDhabEntryRow").style.display = "";
    tbBacktestBody.querySelector("#btEntryTimeRow").style.display = "none";
  }

  const tfSelect = tbBacktestBody.querySelector("#btTimeframe");
  (btState.timeframes || ["5m", "15m", "30m", "1h", "1d"]).forEach(tf => {
    const opt = document.createElement("option");
    opt.value = tf;
    opt.textContent = tf + (tf === btState.defaultTimeframe ? " (default)" : "");
    if (tf === btState.defaultTimeframe) opt.selected = true;
    tfSelect.appendChild(opt);
  });

  tbBacktestBody.querySelector("#btDsbDualRow").style.display = btState.strategy === "DSB_DUAL" ? "" : "none";
  const paramsBox = tbBacktestBody.querySelector("#btParamsBox");
  paramDefs.forEach(pd => {
    // The Risk section already has the (per-instrument) ATR stop-loss multiplier — don't show a second one here.
    if (pd.key === "ATR_SL_MULT" && btState.strategy !== "ALMA_BAND") return;
    const row = document.createElement("div");
    row.className = "tb-form-row";
    row.innerHTML = `<div class="tb-form-label">${pd.label} (default ${pd.default})</div><input type="number" step="any" data-param="${pd.key}" placeholder="${pd.default}">`;
    paramsBox.appendChild(row);
  });

  // Prefill from the selected instrument (bulk-bar Backtest): lot multiplier + the DSB limiter / scalp settings.
  if (btState.prefill) {
    const pf = btState.prefill, setV = (id, v) => { const el = tbBacktestBody.querySelector(id); if (el && v !== null && v !== undefined && v !== "") el.value = v; };
    setV("#btLotMult", pf.lotMult);
    // The instrument's own DSB steps (what Edit shows and the live engine uses). Without this the backtest silently ran the
    // engine defaults (blank field = default) instead of e.g. NATGAS DSB 1 = 2 / DSB 2 = 3. A blank instrument value keeps the default.
    { const setParam = (key, v) => { const el = tbBacktestBody.querySelector(`input[data-param="${key}"]`); if (el && v !== null && v !== undefined && v !== "" && Number(v) > 0) el.value = Number(v); };
      setParam("BAND_STEP_DEFAULT", pf.bandStep); if (btState.strategy === "DSB_DUAL") setParam("BAND_STEP2_DEFAULT", pf.bandStep2); }
    setV("#btMaxLosingSwitches", pf.maxLosingSwitches);
    setV("#btMaxLoss", pf.maxDailyLoss);
    setV("#btSessionTarget", pf.sessionTargetRupees);
    setV("#btChopPeriod", pf.chopPeriod); setV("#btChopMax", pf.chopMax);
    { const ce = tbBacktestBody.querySelector("#btChopEnabled"); if (ce) ce.checked = !!pf.chopFilterEnabled; }
    { const cr = tbBacktestBody.querySelector("#btCarry"); if (cr) cr.checked = !!pf.carryOvernight; }
    // Every risk setting mirrors the instrument's own (what Edit shows), so the backtest runs what the engine runs.
    const setC = (id, v) => { const el = tbBacktestBody.querySelector(id); if (el) el.checked = !!v; };
    setC("#btLcEnabled", pf.longCandleFilterEnabled !== false);
    setV("#btLcPeriod", pf.longCandleAtrPeriod); setV("#btLcMult", pf.longCandleAtrMult);
    { const el = tbBacktestBody.querySelector("#btLcCooldown"); if (el) el.value = pf.longCandleCooldownCandles ?? 0; }
    setC("#btDoubleDisabled", pf.disableDoubleOrders);
    setV("#btAtrMult", pf.atrSlMult); setV("#btHardSl", pf.hardSlRupees); setC("#btSlDisabled", pf.slDisabled);
    { const el = tbBacktestBody.querySelector("#btEntryTime"); if (el) el.value = pf.entryTime || ""; }
    setV("#btDhabEntry", pf.dailyBiasEntryTime); setV("#btDhabCandle", pf.dailyBiasCandle);
    setC("#btSlTrail", pf.slTrail); setV("#btAtrTf", pf.atrSlTimeframe);
    setC("#btVolEnabled", pf.volumeFilterEnabled); setV("#btVolPeriod", pf.volumeSmaPeriod);
    setC("#btDailyHaGate", pf.dailyHaGateEnabled !== false);
    setV("#btDsbExitMode", pf.dsbExitMode);
    setV("#btDsbDualMode", pf.dsbDualMode);
    setV("#btMaxLosingTrades", pf.maxLosingTrades);
    setV("#btMaxProfitTrades", pf.maxProfitTrades);
    setV("#btScalpTarget", pf.scalpTarget);
    setV("#btTarget", pf.targetPoints);
    { const ad = tbBacktestBody.querySelector("#btAdaptive"); if (ad) ad.checked = pf.targetMode === "adaptive" && !pf.targetPoints; }
    const sd = tbBacktestBody.querySelector("#btScalpStopDay"); if (sd && pf.scalpStopDay) sd.checked = true;
    const [nm, nv] = String(pf.scalpNext || "").split(":");
    if (nm) { setV("#btScalpNextMode", nm); setV("#btScalpNextValue", Number(nv) > 0 ? nv : ""); }
    btState.prefill = null;
  }

  tbBacktestBody.querySelector("#btSubmit").addEventListener("click", async () => {
    const errBox = tbBacktestBody.querySelector("#btErrBox");
    const resultBox = tbBacktestBody.querySelector("#btResultBox");
    errBox.innerHTML = "";
    resultBox.innerHTML = "";
    const submitBtn = tbBacktestBody.querySelector("#btSubmit");
    submitBtn.disabled = true;
    submitBtn.textContent = "Running... (fetching history + replaying)";
    const params = {};
    paramsBox.querySelectorAll("input[data-param]").forEach(inp => { if (inp.value) params[inp.dataset.param] = inp.value; });
    const body = {
      underlying: btState.underlying,
      exchange: btState.exchange,
      strategy: btState.strategy,
      timeframe: tfSelect.value,
      candleType: btState.candleType || undefined,
      rangeSize: btState.rangeSize || undefined,
      days: tbBacktestBody.querySelector("#btDays").value || undefined,
      from: tbBacktestBody.querySelector("#btFrom").value || undefined,
      to: tbBacktestBody.querySelector("#btTo").value || undefined,
      params,
      lotMultOverride: tbBacktestBody.querySelector("#btLotMult").value || undefined,
      chopFilterEnabled: tbBacktestBody.querySelector("#btChopEnabled").checked,
      chopPeriod: tbBacktestBody.querySelector("#btChopPeriod").value || undefined,
      chopMax: tbBacktestBody.querySelector("#btChopMax").value || undefined,
      longCandleFilterEnabled: tbBacktestBody.querySelector("#btLcEnabled").checked,
      longCandleAtrPeriod: tbBacktestBody.querySelector("#btLcPeriod").value || undefined,
      longCandleAtrMult: tbBacktestBody.querySelector("#btLcMult").value || undefined,
      longCandleCooldownCandles: tbBacktestBody.querySelector("#btLcCooldown").value || undefined,
      disableDoubleOrders: tbBacktestBody.querySelector("#btDoubleDisabled").checked,
      atrSlMult: btState.strategy === "ALMA_BAND" ? undefined : (tbBacktestBody.querySelector("#btAtrMult").value || undefined),
      slDisabled: tbBacktestBody.querySelector("#btSlDisabled").checked || undefined,
      hardSlRupees: btState.strategy === "ALMA_BAND" ? undefined : (tbBacktestBody.querySelector("#btHardSl").value || undefined),
      strategyParams: (() => { const si = (btState.strategies || []).find(x => x.key === btState.strategy); return si && si.params ? spRead(tbBacktestBody, si.params, "btSp") : undefined; })(),
      btCosts: tbBacktestBody.querySelector("#btCosts").value || undefined,
      btSlippageTicks: tbBacktestBody.querySelector("#btSlipTicks").value || undefined,
      btCostPerTrade: tbBacktestBody.querySelector("#btCostPerTrade").value || undefined,
      dailyBiasEntryTime: btState.strategy === "DAILY_HA_BIAS" ? (tbBacktestBody.querySelector("#btDhabEntry").value || undefined) : undefined,
      slTrail: btState.strategy === "DAILY_HA_BIAS" ? tbBacktestBody.querySelector("#btSlTrail").checked : undefined,
      atrSlTimeframe: btState.strategy === "DAILY_HA_BIAS" ? tbBacktestBody.querySelector("#btAtrTf").value : undefined,
      entryTime: btState.strategy !== "DAILY_HA_BIAS" ? (tbBacktestBody.querySelector("#btEntryTime").value || undefined) : undefined,
      dailyBiasCandle: btState.strategy === "DAILY_HA_BIAS" ? (tbBacktestBody.querySelector("#btDhabCandle").value || undefined) : undefined,
      volumeFilterEnabled: tbBacktestBody.querySelector("#btVolEnabled").checked,
      volumeSmaPeriod: tbBacktestBody.querySelector("#btVolPeriod").value || undefined,
      carryOvernight: tbBacktestBody.querySelector("#btCarry").checked,
      maxDailyLoss: tbBacktestBody.querySelector("#btMaxLoss").value || undefined,
      maxLosingSwitches: tbBacktestBody.querySelector("#btMaxLosingSwitches").value || undefined,
      maxLosingTrades: tbBacktestBody.querySelector("#btMaxLosingTrades").value || undefined,
      maxProfitTrades: tbBacktestBody.querySelector("#btMaxProfitTrades").value || undefined,
      targetPoints: tbBacktestBody.querySelector("#btTarget").value || undefined,
      targetMode: tbBacktestBody.querySelector("#btAdaptive").checked ? "adaptive" : undefined,
      scalpTarget: tbBacktestBody.querySelector("#btScalpTarget").value || undefined,
      scalpStopDay: tbBacktestBody.querySelector("#btScalpStopDay").checked,
      scalpNext: scalpNextValue(tbBacktestBody, "bt") || undefined,
      dsbExitMode: tbBacktestBody.querySelector("#btDsbExitMode").value,
      dsbDualMode: tbBacktestBody.querySelector("#btDsbDualMode").value,
      sessionTargetRupees: tbBacktestBody.querySelector("#btSessionTarget").value || undefined,
      dailyHaGateEnabled: tbBacktestBody.querySelector("#btDailyHaGate").checked,
    };
    try {
      const res = await fetch("/api/toolbox/backtest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        if (/lot multiplier/i.test(data.error || "")) tbBacktestBody.querySelector("#btLotMultRow").style.display = "";
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Backtest failed")}</div>`;
        submitBtn.disabled = false;
        submitBtn.textContent = "Run backtest";
        return;
      }
      const m = data.summary;
      const fmtMoney = v => (v >= 0 ? "+" : "") + Math.round(v).toLocaleString();
      const logText = (data.logLines || []).join("\n");
      const isIndexSpot = btState.exchange === "NSE" && /\s/.test(btState.underlying || "");   // NIFTY 50 / NIFTY BANK: index spot, not tradable
      resultBox.innerHTML = `
        <div class="tb-summary-grid">
          <div class="tb-summary-cell"><div class="k">Trades</div><div class="v">${m.trades}</div></div>
          <div class="tb-summary-cell"><div class="k">Win rate</div><div class="v">${(m.winRate * 100).toFixed(1)}%</div></div>
          <div class="tb-summary-cell"><div class="k">Profit factor</div><div class="v">${m.profitFactor === null ? "-" : m.profitFactor === Infinity ? "∞" : m.profitFactor.toFixed(2)}</div></div>
          <div class="tb-summary-cell"><div class="k">Net pnl</div><div class="v">${fmtMoney(m.netPnL)}</div></div>
          <div class="tb-summary-cell"><div class="k">Max drawdown</div><div class="v">${Math.round(Math.abs(m.maxDrawdown)).toLocaleString()}</div></div>
          <div class="tb-summary-cell"><div class="k">Avg trade</div><div class="v">${fmtMoney(m.avgTrade)}</div></div>
        </div>
        ${data.losingSwitch ? `<div class="tb-form-label" style="margin:8px 0">${data.losingSwitch.max ? `Losing-reversal limit ${data.losingSwitch.max}/day: ${data.losingSwitch.losingReversals} losing reversals · ${data.losingSwitch.blockedReversals} blocked · ${data.losingSwitch.daysExhausted} day(s) exhausted` : ""}${data.losingSwitch.max && data.losingSwitch.maxTrades ? "<br>" : ""}${data.losingSwitch.scalpStopDays != null ? `Scalp stop-for-day: hit on ${data.losingSwitch.scalpStopDays} day(s)<br>` : ""}${data.losingSwitch.maxProfitTrades ? `Profitable-trade limit ${data.losingSwitch.maxProfitTrades}/day: reached on ${data.losingSwitch.profitLimitDays} day(s) · ${data.losingSwitch.profitBlocked} entries blocked<br>` : ""}${data.losingSwitch.maxTrades ? `Losing-trade limit ${data.losingSwitch.maxTrades}/day: reached on ${data.losingSwitch.tradeLimitDays} day(s) · ${data.losingSwitch.tradeBlocked} entries blocked` : ""}</div>` : ""}
        <a class="tb-report-link" href="${data.reportUrl}" target="_blank" rel="noopener">Open full report ↗</a>
        <button type="button" class="btn btn-ghost" id="btAiBtn" style="margin-top:10px;width:100%">Analyse this backtest with AI</button>
        <div id="btAiOut"></div>
        ${btState.sourceName ? `<button type="button" class="tb-submit-btn" id="btApplyToInst" style="margin-top:10px;width:100%">Apply these settings to ${btState.sourceName} (restarts it)</button><div id="btApplyOut"></div>` : ""}
        ${isIndexSpot ? `<div class="tb-form-hint" style="margin-top:10px">${escHtml(btState.underlying)} is an index (spot) — backtest only, it can't be deployed. Deploy its future/option instead.</div>` : `<button type="button" class="tb-submit-btn" id="btDeployFromBt" style="margin-top:10px;width:100%">Deploy instrument with this config</button>`}
        <div class="tb-bt-log-wrap">
          <button type="button" class="tb-bt-log-toggle" id="btLogToggle">▸ show full backtest log (${(data.logLines || []).length} lines)</button>
          <pre class="tb-bt-log" id="btLogBody" hidden></pre>
        </div>
      `;
      const depBtn = resultBox.querySelector("#btDeployFromBt"); if (depBtn) depBtn.addEventListener("click", () => renderBtDeployView(body));
      const applyBtn = resultBox.querySelector("#btApplyToInst");
      if (applyBtn) applyBtn.addEventListener("click", async () => {
        const name = btState.sourceName;
        if (!confirm(`Apply these backtest settings to ${name}? This saves them and restarts the process (an open position is not touched by the save itself, but check it first).`)) return;
        const keys = ["chopFilterEnabled", "chopPeriod", "chopMax", "longCandleFilterEnabled", "longCandleAtrPeriod", "longCandleAtrMult", "longCandleCooldownCandles",
          "disableDoubleOrders", "atrSlMult", "hardSlRupees", "slDisabled", "dailyBiasEntryTime", "slTrail", "atrSlTimeframe", "entryTime", "dailyBiasCandle", "volumeFilterEnabled", "volumeSmaPeriod", "carryOvernight",
          "maxDailyLoss", "maxLosingSwitches", "maxLosingTrades", "maxProfitTrades", "targetPoints", "targetMode", "scalpTarget", "scalpStopDay", "scalpNext", "dsbExitMode", "bandStep2", "dsbDualMode", "sessionTargetRupees",
          "dailyHaGateEnabled", "strategyParams"];
        const payload = { name };
        keys.forEach(k => { if (k in body || body[k] === undefined) payload[k] = body[k] === undefined ? null : body[k]; });
        if (btState.strategy === "DAILY_HA_BIAS") delete payload.entryTime; else { delete payload.dailyBiasEntryTime; delete payload.dailyBiasCandle; delete payload.slTrail; delete payload.atrSlTimeframe; }
        { const tp = body.params || {};
          if (payload.atrSlMult == null && tp.ATR_SL_MULT) payload.atrSlMult = tp.ATR_SL_MULT;
          if (btState.strategy === "DSB_DUAL" && payload.bandStep2 == null && tp.BAND_STEP2_DEFAULT) payload.bandStep2 = tp.BAND_STEP2_DEFAULT; }
        if (btState.strategy === "ALMA_BAND") { delete payload.atrSlMult; delete payload.hardSlRupees; }
        const out = resultBox.querySelector("#btApplyOut");
        applyBtn.disabled = true; applyBtn.textContent = "Applying...";
        try {
          const r = await fetch("/api/toolbox/edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || "Apply failed");
          out.innerHTML = `<div class="tb-form-hint">Applied to ${name} — process restarted.</div>`;
          applyBtn.textContent = "Applied"; setTimeout(loadToolboxList, 1200);
        } catch (err) { out.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`; applyBtn.disabled = false; applyBtn.textContent = `Apply these settings to ${name} (restarts it)`; }
      });
      resultBox.querySelector("#btAiBtn").addEventListener("click", async e => {
        const btn = e.currentTarget, out = resultBox.querySelector("#btAiOut");
        btn.disabled = true; const label = btn.textContent; btn.textContent = "Analysing...";
        try {
          const res = await fetch("/api/ai/backtest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file: String(data.jsonUrl).split("/").pop() }) });
          const j = await res.json();
          if (!res.ok) throw new Error(j.error || "Analysis failed");
          out.innerHTML = aiNarrationHtml(j.narration);
        } catch (err) { out.innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`; }
        btn.disabled = false; btn.textContent = label;
      });
      const logToggle = resultBox.querySelector("#btLogToggle");
      const logBody = resultBox.querySelector("#btLogBody");
      logToggle.addEventListener("click", () => {
        const showing = !logBody.hidden;
        logBody.hidden = showing;
        if (!showing && !logBody.textContent) logBody.textContent = logText; // fill lazily on first open
        logToggle.textContent = `${showing ? "▸ show" : "▾ hide"} full backtest log (${(data.logLines || []).length} lines)`;
      });
      submitBtn.disabled = false;
      submitBtn.textContent = "Run backtest";
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
      submitBtn.disabled = false;
      submitBtn.textContent = "Run backtest";
    }
  });
}

// ── backtest → deploy: summary page + Deploy button ──────────────────────
function renderBtDeployView(bt) {
  const kids = Array.from(tbBacktestBody.children);
  kids.forEach(k => { k.dataset.prevDisplay = k.style.display; k.style.display = "none"; });
  let view = tbBacktestBody.querySelector("#btDeployView");
  if (view) view.remove();
  view = document.createElement("div");
  view.id = "btDeployView";
  tbBacktestBody.appendChild(view);

  const esc = v => String(v).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const onOff = (flag, detail) => flag ? `ON${detail ? " — " + detail : ""}` : "OFF";
  const P = bt.params || {};
  const bandStep = P.BAND_STEP_DEFAULT || null;
  // A multiplier tuned in the backtest's strategy-parameter box (ATR_SL_MULT) is per-instrument on deploy; the Risk-section field wins if both are set.
  const atrSlMultDeploy = bt.atrSlMult || P.ATR_SL_MULT || undefined;
  const bandStep2Deploy = bt.strategy === "DSB_DUAL" ? (bt.bandStep2 || P.BAND_STEP2_DEFAULT || undefined) : undefined;
  const almaFastLen = P.ALMA_PRO_FAST_LEN || null;
  const almaBandLen = P.ALMA_PRO_BAND_LEN || null;
  const isDhab = bt.strategy === "DAILY_HA_BIAS";
  const rows = [
    ["Instrument", `${bt.underlying} (${bt.exchange})`],
    ["Strategy", bt.strategy],
    ["Timeframe", bt.timeframe],
    ["Candle type", (bt.candleType || "default") + (bt.candleType === "RANGE" && bt.rangeSize ? ` (size ${bt.rangeSize})` : "")],
    ["Lot multiplier", bt.lotMultOverride || "instrument default"],
    [isDhab ? "Entry time" : "Entry time (no entries before)", (isDhab ? bt.dailyBiasEntryTime : bt.entryTime) || "—"],
    ...(isDhab ? [["Daily bias candle", bt.dailyBiasCandle || "default"]] : []),
    ...(isDhab ? [["Trailing stop", bt.slTrail ? "On (chandelier)" : "Off"], ["ATR timeframe", bt.atrSlTimeframe === "1h" ? "1-hour" : "instrument candles"]] : []),
    ["Stop-loss", bt.slDisabled ? "Disabled" : bt.hardSlRupees ? `Hard ₹${bt.hardSlRupees}` : atrSlMultDeploy ? `ATR × ${atrSlMultDeploy}` : "ATR (default multiplier)"],
    ["Chop filter", onOff(bt.chopFilterEnabled, `period ${bt.chopPeriod || "default"}, max ${bt.chopMax || "default"}`)],
    ["Long-candle block", onOff(bt.longCandleFilterEnabled, `ATR ${bt.longCandleAtrPeriod || "def"} × ${bt.longCandleAtrMult || "def"}, cooldown ${bt.longCandleCooldownCandles || "def"}`)],
    ["Volume filter", onOff(bt.volumeFilterEnabled, `SMA ${bt.volumeSmaPeriod || "default"}`)],
    ["Daily HA gate", onOff(bt.dailyHaGateEnabled)],
    ["Double orders", bt.disableDoubleOrders ? "Disabled" : "Allowed"],
    ["Carry overnight", bt.carryOvernight ? "Yes" : "No"],
    ["Max daily loss", bt.maxDailyLoss ? "₹" + bt.maxDailyLoss : "—"],
    ...(bt.maxLosingSwitches ? [["Max losing reversals/day", bt.maxLosingSwitches]] : []),
    ...(bt.maxProfitTrades ? [["Max profitable trades/day", bt.maxProfitTrades]] : []),
    ...(bt.maxLosingTrades ? [["Max losing trades/day", bt.maxLosingTrades]] : []),
    ...(bt.targetPoints ? [["Target", bt.targetPoints + " points, then done for the day if day net \u2265 0"]] : bt.targetMode === "adaptive" ? [["Target", "Adaptive (sized at entry from CHOP + DPI efficiency)"]] : []),
    ...(bt.scalpTarget ? [["Scalp target", "\u20b9" + bt.scalpTarget + " per trade" + (bt.scalpStopDay ? ", then done for the day" : (bt.scalpNext ? ", then " + (bt.scalpNext === "TARGET:0" ? "no target" : bt.scalpNext.replace("TARGET:", "target \u20b9").replace("SL:", "stop-loss \u20b9")) : ""))]] : []),
    ...(bt.dsbExitMode === "SL" ? [["Exit mode", "Stop-loss only"]] : []),
    ...(bt.sessionTargetRupees ? [["Session target", "₹" + bt.sessionTargetRupees + " (backtest only — not applied on deploy)"]] : []),
    ...(bandStep ? [["Band step", bandStep]] : []),
    ...(bandStep2Deploy ? [["DSB 2 step", bandStep2Deploy]] : []),
    ...(almaFastLen ? [["ALMA fast length", almaFastLen]] : []),
    ...(almaBandLen ? [["ALMA band length", almaBandLen]] : []),
  ];
  const otherParams = Object.entries(P).filter(([k]) => !["BAND_STEP_DEFAULT", "BAND_STEP2_DEFAULT", "ATR_SL_MULT", "ALMA_PRO_FAST_LEN", "ALMA_PRO_BAND_LEN"].includes(k));
  view.innerHTML = `
    <div class="tb-form-hint" style="margin-bottom:10px">Deploy a live engine using the settings from this backtest.</div>
    <table class="tb-deploy-sum" style="width:100%;border-collapse:collapse;font-size:13px">
      ${rows.map(([k, v]) => `<tr><td style="padding:4px 10px 4px 0;opacity:.7;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join("")}
    </table>
    ${otherParams.length ? `<div class="tb-form-hint" style="margin-top:8px">Engine-wide parameters tuned in the backtest (${otherParams.map(([k, v]) => esc(k + "=" + v)).join(", ")}) are global settings, not per-instrument — they are not applied by this deploy.</div>` : ""}
    <div class="tb-form-row" style="margin-top:12px"><label>Lots <span class="req-star">*</span></label><input type="number" id="btdLots" value="1" min="1" step="1"></div>
    <div class="tb-form-row"><label>Mode</label>
      <select id="btdMode"><option value="paper">Paper</option><option value="live">Live</option></select></div>
    <div class="tb-form-row" id="btdLiveRow" style="display:none"><label>Type LIVE to confirm</label><input type="text" id="btdConfirm" autocomplete="off"></div>
    <div id="btdErr"></div>
    <div style="display:flex;gap:8px;margin-top:12px">
      <button type="button" class="tb-submit-btn" id="btdBack" style="flex:0 0 auto;width:auto;min-width:0;padding:6px 12px;font-size:12px;background:transparent;border:1px solid currentColor">← Back</button>
      <button type="button" class="tb-submit-btn" id="btdDeploy" style="flex:1 1 auto;width:auto;min-width:0;padding:14px 20px;font-size:16px;font-weight:700">Deploy</button>
    </div>`;
  const q = sel => view.querySelector(sel);
  q("#btdMode").addEventListener("change", e => { q("#btdLiveRow").style.display = e.target.value === "live" ? "" : "none"; });
  q("#btdBack").addEventListener("click", () => {
    view.remove();
    kids.forEach(k => { k.style.display = k.dataset.prevDisplay || ""; });
  });
  q("#btdDeploy").addEventListener("click", async () => {
    const err = q("#btdErr");
    err.innerHTML = "";
    const isLive = q("#btdMode").value === "live";
    if (isLive && q("#btdConfirm").value !== "LIVE") { err.innerHTML = `<div class="tb-err-box">Type LIVE to confirm live mode</div>`; return; }
    const btn = q("#btdDeploy");
    btn.disabled = true; btn.textContent = "Starting...";
    const body = {
      underlying: bt.underlying, exchange: bt.exchange,
      lots: q("#btdLots").value || 1,
      lotMultOverride: bt.lotMultOverride,
      live: isLive, confirmLive: isLive ? "LIVE" : undefined,
      carryOvernight: !!bt.carryOvernight,
      strategy: bt.strategy,
      candleType: bt.candleType, rangeSize: bt.candleType === "RANGE" ? bt.rangeSize : undefined,
      timeframe: bt.timeframe,
      maxDailyLoss: bt.maxDailyLoss,
      maxLosingSwitches: bt.maxLosingSwitches,
      maxLosingTrades: bt.maxLosingTrades,
      maxProfitTrades: bt.maxProfitTrades,
      targetPoints: bt.targetPoints,
      targetMode: bt.targetMode,
      scalpTarget: bt.scalpTarget,
      scalpStopDay: bt.scalpStopDay,
      scalpNext: bt.scalpNext,
      dsbExitMode: bt.dsbExitMode,
      bandStep: bandStep || undefined,
      almaFastLen: bt.strategy === "ALMA_PRO_FAST" ? (almaFastLen || undefined) : undefined,
      almaBandLen: bt.strategy === "ALMA_PRO_FAST" ? (almaBandLen || undefined) : undefined,
      disableDoubleOrders: !!bt.disableDoubleOrders,
      atrSlMult: atrSlMultDeploy, hardSlRupees: bt.hardSlRupees, slDisabled: bt.slDisabled,
      bandStep2: bandStep2Deploy, dsbDualMode: bt.strategy === "DSB_DUAL" ? bt.dsbDualMode : undefined,
      dailyBiasEntryTime: bt.dailyBiasEntryTime, entryTime: bt.entryTime, dailyBiasCandle: bt.dailyBiasCandle,
      slTrail: !!bt.slTrail, atrSlTimeframe: bt.atrSlTimeframe,
      volumeFilterEnabled: !!bt.volumeFilterEnabled, volumeSmaPeriod: bt.volumeSmaPeriod,
      longCandleFilterEnabled: !!bt.longCandleFilterEnabled, longCandleAtrPeriod: bt.longCandleAtrPeriod,
      longCandleAtrMult: bt.longCandleAtrMult, longCandleCooldownCandles: bt.longCandleCooldownCandles,
      dailyHaGateEnabled: !!bt.dailyHaGateEnabled,
    };
    try {
      const res = await fetch("/api/toolbox/instrument", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { err.innerHTML = `<div class="tb-err-box">${esc(data.error || "Failed")}</div>`; btn.disabled = false; btn.textContent = "Deploy"; return; }
      tbBacktestModal.classList.remove("open");
      appendLog({ type: "SYS", text: `Started ${data.name} — ${isLive ? "LIVE" : "PAPER"} — ${bt.strategy} @ ${data.timeframe}` });
      loadToolboxList();
    } catch (e) {
      err.innerHTML = `<div class="tb-err-box">${esc(e.message)}</div>`; btn.disabled = false; btn.textContent = "Deploy";
    }
  });
}

// ── credentials modal ────────────────────────────────────────────────────
const tbCredsModal = document.getElementById("tbCredsModal");
const tbCredsBody = document.getElementById("tbCredsBody");
const tbCredsClose = document.getElementById("tbCredsClose");
document.getElementById("tbOpenCredentials").addEventListener("click", openCredentialsModal);
tbCredsClose.addEventListener("click", () => tbCredsModal.classList.remove("open"));
tbCredsModal.addEventListener("click", e => { if (e.target === tbCredsModal) tbCredsModal.classList.remove("open"); });

async function openCredentialsModal() {
  tbCredsBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbCredsModal.classList.add("open");
  try {
    const fields = await (await fetch("/api/toolbox/credentials")).json();
    tbCredsBody.innerHTML = `
      <div class="tb-form-hint" style="margin-bottom:14px">Blank = keep current value</div>
      ${fields.map(f => `
        <div class="tb-form-row">
          <div class="tb-form-label">${f.key}${f.set ? "" : " (not set)"}</div>
          <input type="text" data-cred="${f.key}" placeholder="${f.masked || "New value"}">
        </div>
      `).join("")}
      <div id="credsErrBox"></div>
      <div id="credsMsgBox"></div>
      <button class="tb-submit-btn" id="credsSubmit">Save</button>
    `;
    tbCredsBody.querySelector("#credsSubmit").addEventListener("click", async () => {
      const errBox = tbCredsBody.querySelector("#credsErrBox");
      const msgBox = tbCredsBody.querySelector("#credsMsgBox");
      errBox.innerHTML = "";
      msgBox.innerHTML = "";
      const body = {};
      tbCredsBody.querySelectorAll("input[data-cred]").forEach(inp => { if (inp.value) body[inp.dataset.cred] = inp.value; });
      const submitBtn = tbCredsBody.querySelector("#credsSubmit");
      submitBtn.disabled = true;
      submitBtn.textContent = "Saving...";
      try {
        const res = await fetch("/api/toolbox/credentials", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const data = await res.json();
        if (!res.ok) {
          errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed")}</div>`;
          submitBtn.disabled = false;
          submitBtn.textContent = "Save";
          return;
        }
        msgBox.innerHTML = data.changed > 0
          ? `<div class="tb-form-hint">Saved ${data.changed} value(s) — ${data.note}</div>`
          : `<div class="tb-form-hint">Nothing changed</div>`;
        submitBtn.disabled = false;
        submitBtn.textContent = "Save";
      } catch (err) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
        submitBtn.disabled = false;
        submitBtn.textContent = "Save";
      }
    });
  } catch (err) {
    tbCredsBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

// ── trending instruments modal ───────────────────────────────────────────
const tbTrendingModal = document.getElementById("tbTrendingModal");
const tbTrendingBody = document.getElementById("tbTrendingBody");
const tbTrendingClose = document.getElementById("tbTrendingClose");
document.getElementById("tbOpenTrending").addEventListener("click", openTrendingModal);
tbTrendingClose.addEventListener("click", () => tbTrendingModal.classList.remove("open"));
tbTrendingModal.addEventListener("click", e => { if (e.target === tbTrendingModal) tbTrendingModal.classList.remove("open"); });

let trendState = {};

function openTrendingModal() {
  trendState = { exchange: "MCX" };
  renderTrendingSetupStep();
  tbTrendingModal.classList.add("open");
}

function renderTrendingSetupStep(confirmAllNotice) {
  tbTrendingBody.innerHTML = `
    <div class="tb-form-row">
      <div class="tb-form-label">Exchange</div>
      <div class="tb-mode-choice" id="trendExchangeChoice">
        <button data-ex="MCX" class="picked paper">MCX Futures</button>
        <button data-ex="NSE">NSE Stocks</button>
      </div>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Filter (blank = scan all)</div>
      <input type="text" id="trendQuery" placeholder="e.g. ZINC, NATGAS...">
    </div>
    <div class="tb-form-hint">ADX(${14}) on daily candles, ${90}d lookback, ≥25 = trending. Rate-limited — a full scan can take a while.</div>
    ${confirmAllNotice ? `<div class="tb-warn-box">${confirmAllNotice}</div>` : ""}
    <div id="trendErrBox"></div>
    <button class="tb-submit-btn" id="trendScanBtn">Scan</button>
  `;
  const exBtns = tbTrendingBody.querySelectorAll("#trendExchangeChoice button");
  exBtns.forEach(btn => btn.addEventListener("click", () => {
    exBtns.forEach(b => b.classList.remove("picked", "paper", "live"));
    btn.classList.add("picked", btn.dataset.ex === "MCX" ? "paper" : "live");
    trendState.exchange = btn.dataset.ex;
  }));
  tbTrendingBody.querySelector("#trendScanBtn").addEventListener("click", () => runTrendingScan(false));
}

async function runTrendingScan(confirmAll) {
  const errBox = tbTrendingBody.querySelector("#trendErrBox");
  const scanBtn = tbTrendingBody.querySelector("#trendScanBtn");
  if (errBox) errBox.innerHTML = "";
  if (scanBtn) { scanBtn.disabled = true; scanBtn.textContent = "Scanning..."; }
  const q = (tbTrendingBody.querySelector("#trendQuery") || {}).value || "";
  try {
    const res = await fetch("/api/toolbox/trending/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ exchange: trendState.exchange, q, confirmAll }),
    });
    if (!res.body || !res.body.getReader) {
      // Fallback for a browser without streaming reader support — same
      // NDJSON body, just read it all at once and split by hand.
      const text = await res.text();
      handleTrendingStreamEnd(parseNdjsonLines(text), scanBtn);
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalData = null;
    let errorData = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        if (evt.type === "progress") {
          if (scanBtn) scanBtn.textContent = `Scanning... ${evt.done}/${evt.total} (${evt.underlying})`;
        } else if (evt.type === "result") {
          finalData = evt;
        } else if (evt.type === "error") {
          errorData = evt;
        }
      }
    }
    handleTrendingStreamResult(finalData, errorData, scanBtn);
  } catch (err) {
    if (errBox) errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = "Scan"; }
  }
}

function parseNdjsonLines(text) {
  let finalData = null, errorData = null;
  text.split("\n").forEach(line => {
    line = line.trim();
    if (!line) return;
    let evt;
    try { evt = JSON.parse(line); } catch { return; }
    if (evt.type === "result") finalData = evt;
    else if (evt.type === "error") errorData = evt;
  });
  return { finalData, errorData };
}

function handleTrendingStreamEnd({ finalData, errorData }, scanBtn) {
  handleTrendingStreamResult(finalData, errorData, scanBtn);
}

function handleTrendingStreamResult(finalData, errorData, scanBtn) {
  if (errorData) {
    if (errorData.requiresConfirmAll) {
      renderTrendingSetupStep(`${errorData.error} — hit scan again to confirm scanning all ${errorData.total}.`);
      // Clone-and-replace strips the default "scan" listener
      // renderTrendingSetupStep just bound, so only the confirm-all
      // handler below fires — otherwise both would run on click.
      const oldBtn = tbTrendingBody.querySelector("#trendScanBtn");
      const freshBtn = oldBtn.cloneNode(true);
      oldBtn.replaceWith(freshBtn);
      freshBtn.textContent = "Scan all anyway";
      freshBtn.addEventListener("click", () => runTrendingScan(true));
      return;
    }
    const errBox = tbTrendingBody.querySelector("#trendErrBox");
    if (errBox) errBox.innerHTML = `<div class="tb-err-box">${escHtml(errorData.error)}</div>`;
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = "Scan"; }
    return;
  }
  if (finalData) {
    renderTrendingResults(finalData);
  } else {
    const errBox = tbTrendingBody.querySelector("#trendErrBox");
    if (errBox) errBox.innerHTML = `<div class="tb-err-box">Scan ended without a result — check the server log</div>`;
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = "Scan"; }
  }
}

function renderTrendingResults(data) {
  const { scanned, exchange, trending, alreadyRunning } = data;
  let html = `<button class="tb-back-link" id="trendBack">‹ New scan</button>`;
  html += `<div class="tb-form-hint" style="margin-bottom:10px">${scanned} scanned</div>`;

  if (trending.length === 0 && alreadyRunning.length === 0) {
    html += `<div class="tb-form-hint">Nothing trending right now (ADX < 25)</div>`;
  }

  // Split by category (recommended = ADX 25–30, exhausted = ADX > 30) —
  // both groups are still trending and still deployable, this is a
  // caution label on the upper part of that band, not a second filter.
  const recommended = trending.filter(r => r.category === "recommended");
  const exhausted    = trending.filter(r => r.category === "exhausted");

  function renderRow(r) {
    const idx = trending.indexOf(r);
    return `
      <div class="tb-trend-row">
        <div class="info">${r.underlying} <span class="adx">ADX ${r.adxVal.toFixed(1)}</span><br><span style="color:var(--dim);font-size:10px">${r.symbol}</span></div>
        <button class="tb-trend-deploy-btn" data-deploy-idx="${idx}">Deploy</button>
      </div>`;
  }

  if (recommended.length > 0) {
    html += `<div class="tb-trend-group-label">Recommended (ADX 25\u201330) \u2014 not already running</div>`;
    recommended.forEach(r => { html += renderRow(r); });
  }
  if (exhausted.length > 0) {
    html += `<div class="tb-trend-group-label" style="color:var(--yellow,#ffcc4d)">Might be exhausted (ADX &gt; 30) \u2014 not already running</div>`;
    exhausted.forEach(r => { html += renderRow(r); });
  }
  if (alreadyRunning.length > 0) {
    html += `<div class="tb-trend-group-label">Trending but already running</div>`;
    alreadyRunning.forEach(r => {
      const tag = r.category === "exhausted" ? ` <span style="color:var(--yellow,#ffcc4d);font-size:9.5px">(might be exhausted)</span>` : "";
      html += `
        <div class="tb-trend-row dimmed">
          <div class="info">${r.underlying} <span class="adx">ADX ${r.adxVal.toFixed(1)}</span>${tag}<br><span style="color:var(--dim);font-size:10px">${(r.runningAs || []).join(", ")}</span></div>
        </div>`;
    });
  }

  tbTrendingBody.innerHTML = html;
  tbTrendingBody.querySelector("#trendBack").addEventListener("click", renderTrendingSetupStep);
  tbTrendingBody.querySelectorAll("[data-deploy-idx]").forEach(btn => {
    btn.addEventListener("click", () => {
      const pick = trending[Number(btn.dataset.deployIdx)];
      tbTrendingModal.classList.remove("open");
      // Reuses the Add Instrument flow, pre-filled — same start path
      // (POST /api/toolbox/instrument), not a second implementation.
      addState = { exchange };
      tbAddModal.classList.add("open");
      selectAddUnderlying(pick.underlying);
    });
  });
}

// ── market status modal ──────────────────────────────────────────────────
const tbMarketModal = document.getElementById("tbMarketModal");
const tbMarketBody = document.getElementById("tbMarketBody");
const tbMarketClose = document.getElementById("tbMarketClose");
document.getElementById("tbOpenMarketStatus").addEventListener("click", openMarketModal);
tbMarketClose.addEventListener("click", () => tbMarketModal.classList.remove("open"));
tbMarketModal.addEventListener("click", e => { if (e.target === tbMarketModal) tbMarketModal.classList.remove("open"); });

function stateClass(state) {
  if (state === "TRENDING" || state === "BREAKOUT") return "trend";
  if (state === "RANGING") return "range";
  if (state === "HIGH_VOLATILITY") return "vol";
  return "unk";
}

async function openMarketModal() {
  tbMarketBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbMarketModal.classList.add("open");
  await loadMarketStatus();
}

async function loadMarketStatus() {
  try {
    const [entries, scannerStatus] = await Promise.all([
      (await fetch("/api/toolbox/watchlist")).json(),
      (await fetch("/api/toolbox/scanner/status")).json(),
    ]);

    let html = `
      <div class="tb-scanner-bar">
        <span><span class="dot ${scannerStatus.running ? "on" : "off"}"></span>scanner ${scannerStatus.running ? "running" : "stopped"}</span>
        <span>
          <button id="marketScannerToggle">${scannerStatus.running ? "stop" : "start"} scanner</button>
        </span>
      </div>
      <div class="tb-search-row" style="margin-bottom:10px">
        <input type="text" id="marketAddInput" placeholder="Add underlying to watchlist...">
        <button id="marketAddBtn">Add</button>
      </div>
      <div id="marketAddHint" class="tb-form-hint"></div>
      <div id="marketAddPickList" class="tb-pick-list"></div>
    `;

    if (entries.length === 0) {
      html += `<div class="tb-form-hint">Watchlist is empty — add an instrument above</div>`;
    } else {
      entries.forEach(e => {
        const p = e.profile;
        const cls = stateClass(p.structure.state);
        const updated = p.updatedAt ? new Date(p.updatedAt).toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" }) : (p.unavailableReason || "No data");
        html += `
          <div class="tb-watch-row">
            <div class="tb-watch-main">
              <div class="tb-watch-inst">${e.underlying} <span style="color:var(--dim);font-size:10px">(${e.exchange})</span></div>
              <div class="tb-watch-meta">conf ${p.confidence != null ? p.confidence + "%" : "-"} · trend ${p.trend.direction}${p.trend.score != null ? " " + p.trend.score : ""} · vol ${p.volatility.state}${p.volatility.score != null ? " " + p.volatility.score : ""} · ${updated}</div>
            </div>
            <span class="tb-watch-state ${cls}">${p.structure.state}</span>
            <button class="tb-watch-remove" data-remove="${e.underlying}" title="remove">✕</button>
          </div>`;
      });
    }

    tbMarketBody.innerHTML = html;

    tbMarketBody.querySelector("#marketScannerToggle").addEventListener("click", async () => {
      const btn = tbMarketBody.querySelector("#marketScannerToggle");
      btn.disabled = true;
      try {
        await fetch(`/api/toolbox/scanner/${scannerStatus.running ? "stop" : "start"}`, { method: "POST" });
        await loadMarketStatus();
      } catch (err) {
        btn.disabled = false;
      }
    });

    tbMarketBody.querySelectorAll("[data-remove]").forEach(btn => {
      btn.addEventListener("click", async () => {
        await fetch(`/api/toolbox/watchlist/${encodeURIComponent(btn.dataset.remove)}`, { method: "DELETE" });
        loadMarketStatus();
      });
    });

    const addInput = tbMarketBody.querySelector("#marketAddInput");
    const addHint = tbMarketBody.querySelector("#marketAddHint");
    const addPickList = tbMarketBody.querySelector("#marketAddPickList");
    async function runMarketSearch() {
      addHint.textContent = "Searching...";
      addPickList.innerHTML = "";
      try {
        const q = addInput.value.trim();
        if (!q) { addHint.textContent = ""; return; }
        const data = await (await fetch(`/api/toolbox/instruments?exchange=MCX&q=${encodeURIComponent(q)}`)).json();
        const nse = await (await fetch(`/api/toolbox/instruments?exchange=NSE&q=${encodeURIComponent(q)}`)).json();
        const combined = [
          ...(data.matches || []).map(u => ({ underlying: u, exchange: "MCX" })),
          ...(nse.matches || []).map(u => ({ underlying: u, exchange: "NSE" })),
        ];
        if (combined.length === 0) { addHint.textContent = "No matches"; return; }
        addHint.textContent = `${combined.length} match(es)`;
        combined.slice(0, 30).forEach(m => {
          const btn = document.createElement("button");
          btn.className = "tb-pick-item";
          btn.textContent = `${m.underlying} (${m.exchange})`;
          btn.addEventListener("click", async () => {
            await fetch("/api/toolbox/watchlist", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ underlying: m.underlying, exchange: m.exchange }),
            });
            loadMarketStatus();
          });
          addPickList.appendChild(btn);
        });
      } catch (err) {
        addHint.textContent = `Search failed: ${escHtml(err.message)}`;
      }
    }
    tbMarketBody.querySelector("#marketAddBtn").addEventListener("click", runMarketSearch);
    addInput.addEventListener("keydown", e => { if (e.key === "Enter") runMarketSearch(); });
  } catch (err) {
    tbMarketBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

// ── roll contract modal ──────────────────────────────────────────────────
const tbRollModal = document.getElementById("tbRollModal");
const tbRollBody = document.getElementById("tbRollBody");
const tbRollClose = document.getElementById("tbRollClose");
document.getElementById("tbOpenRoll").addEventListener("click", openRollModal);
tbRollClose.addEventListener("click", () => tbRollModal.classList.remove("open"));
tbRollModal.addEventListener("click", e => { if (e.target === tbRollModal) tbRollModal.classList.remove("open"); });

async function openRollModal() {
  tbRollBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbRollModal.classList.add("open");
  await renderRollPickStep();
}

let rollPickFilter = "all"; // persists across re-renders within one modal open (e.g. after a manual-entry back-navigation)

// Categorizes a candidate purely from its `labels` strings (no extra
// server round trip needed — /api/toolbox/roll/candidates already tags
// each label with "(core leg)"/"(hedge leg)" for hedge pairs and
// "(dual hedge)"/"(gap capture)" for the two dual-account engines, see
// that route's own comment for why). Dual Hedge and Gap Capture share one
// tab ("dual hedge") since they're the same "two Kite logins, same
// underlying" shape — just a different entry trigger — rather than
// splitting into a 3rd tab for an engine that has no deploy UI here yet.
function rollCandidateCategory(c) {
  const isPair = c.labels.some(l => /\(core leg\)|\(hedge leg\)/.test(l));
  const isDual = c.labels.some(l => /\(dual hedge\)/.test(l));
  if (isPair) return "hedgepair";
  if (isDual) return "dualhedge";
  return "engine";
}

async function renderRollPickStep() {
  tbRollBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  try {
    const candidates = await (await fetch("/api/toolbox/roll/candidates")).json();
    const categorized = candidates.map(c => ({ ...c, category: rollCandidateCategory(c) }));
    const counts = {
      all: categorized.length,
      engine: categorized.filter(c => c.category === "engine").length,
      hedgepair: categorized.filter(c => c.category === "hedgepair").length,
      dualhedge: categorized.filter(c => c.category === "dualhedge").length,
    };
    const tabs = [["all", "all"], ["engine", "engines"], ["hedgepair", "hedge pairs"], ["dualhedge", "dual hedge"]];

    let html = `<div class="tb-warn-box">⚠ roll contract only applies to MCX futures — NSE equities don't expire, so they're left out of this list.</div>`;
    html += `<div class="tb-roll-tabbar">`;
    tabs.forEach(([key, label]) => {
      html += `<button class="tb-roll-tab${rollPickFilter === key ? " active" : ""}" data-roll-filter="${key}">${label} (${counts[key]})</button>`;
    });
    html += `</div>`;

    const shown = categorized.filter(c => rollPickFilter === "all" || c.category === rollPickFilter);
    if (shown.length === 0) {
      html += `<div class="tb-form-hint">${candidates.length === 0 ? "no running MCX instruments to roll" : "none in this category"}</div>`;
    } else {
      html += `<div class="tb-form-label" style="margin-bottom:8px">Select underlying to roll</div>`;
      shown.forEach(c => {
        html += `<button class="tb-pick-item" data-roll-underlying="${c.underlying}" style="width:100%;text-align:left;margin-bottom:6px">${c.underlying} <span style="color:var(--dim);font-size:10px">— used by: ${c.labels.join(", ")}</span></button>`;
      });
    }
    tbRollBody.innerHTML = html;
    tbRollBody.querySelectorAll("[data-roll-filter]").forEach(btn => {
      btn.addEventListener("click", () => { rollPickFilter = btn.dataset.rollFilter; renderRollPickStep(); });
    });
    tbRollBody.querySelectorAll("[data-roll-underlying]").forEach(btn => {
      btn.addEventListener("click", () => renderRollPreviewStep(btn.dataset.rollUnderlying));
    });
  } catch (err) {
    tbRollBody.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
  }
}

async function renderRollPreviewStep(underlying) {
  tbRollBody.innerHTML = `<div class="tb-form-hint">Resolving...</div>`;
  try {
    const preview = await (await fetch(`/api/toolbox/roll/preview/${encodeURIComponent(underlying)}`)).json();
    if (preview.error) {
      tbRollBody.innerHTML = `
        <button class="tb-back-link" id="rollBackErr">‹ Back</button>
        <div class="tb-err-box">${escHtml(preview.error)}</div>`;
      tbRollBody.querySelector("#rollBackErr").addEventListener("click", renderRollPickStep);
      return;
    }
    renderRollConfirmStep(preview);
  } catch (err) {
    tbRollBody.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
  }
}

function renderRollConfirmStep(preview) {
  const { underlying, current, next, manualEntryNeeded, siblings } = preview;
  let html = `
    <button class="tb-back-link" id="rollBack2">‹ Back to instrument list</button>
    <div class="tb-warn-box">⚠ MCX futures only — this instrument is confirmed MCX.</div>
    <div class="tb-resolved-box">
      <div>Instrument: <span class="sym">${underlying}</span></div>
      <div>current: ${current.symbol} (token ${current.token}, lot ${current.lotSize})</div>
      <div>next: ${manualEntryNeeded ? '<span style="color:var(--yellow,#ffcc4d)">Not found in instrument dump</span>' : `${next.symbol} (token ${next.token}, lot ${next.lotSize})`}</div>
    </div>
  `;

  if (manualEntryNeeded) {
    html += `
      <div class="tb-warn-box">⚠ next contract not found in the local instrument dump — enter it manually.</div>
      <div class="tb-form-row"><div class="tb-form-label">New symbol</div><input type="text" id="rollManualSymbol"></div>
      <div class="tb-form-row"><div class="tb-form-label">New token</div><input type="number" id="rollManualToken"></div>
      <div class="tb-form-row"><div class="tb-form-label">new lot size (blank = same as current, ${current.lotSize})</div><input type="number" id="rollManualLot" placeholder="${current.lotSize}"></div>
    `;
  }

  if (siblings.length > 1) {
    html += `<div class="tb-warn-box">⚠ ${siblings.length} processes run ${underlying} (${siblings.map(s => s.strategy).join(", ")}) — all of them need to restart together, or they'll end up split across two different contracts. This applies to all of them, not just the one you picked.</div>`;
  }

  html += `
    <label class="tb-form-row-inline" style="margin-bottom:14px"><input type="checkbox" id="rollRestartNow" checked><span>restart engine${siblings.length > 1 ? "s" : ""} immediately after saving the pin</span></label>
    <div id="rollErrBox"></div>
    <div id="rollResultBox"></div>
    <button class="tb-submit-btn" id="rollApplyBtn">Apply roll</button>
  `;

  tbRollBody.innerHTML = html;
  tbRollBody.querySelector("#rollBack2").addEventListener("click", renderRollPickStep);

  tbRollBody.querySelector("#rollApplyBtn").addEventListener("click", async () => {
    const errBox = tbRollBody.querySelector("#rollErrBox");
    const resultBox = tbRollBody.querySelector("#rollResultBox");
    errBox.innerHTML = "";
    resultBox.innerHTML = "";
    const btn = tbRollBody.querySelector("#rollApplyBtn");

    let manualEntry;
    if (manualEntryNeeded) {
      const symbol = tbRollBody.querySelector("#rollManualSymbol").value.trim();
      const token = tbRollBody.querySelector("#rollManualToken").value;
      const lotSize = tbRollBody.querySelector("#rollManualLot").value;
      if (!symbol || !token) {
        errBox.innerHTML = `<div class="tb-err-box">Symbol and token are required for a manual entry</div>`;
        return;
      }
      manualEntry = { symbol, token, lotSize: lotSize || undefined };
    }

    btn.disabled = true;
    btn.textContent = "Applying...";
    try {
      const res = await fetch("/api/toolbox/roll/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          underlying,
          manualEntry,
          restart: tbRollBody.querySelector("#rollRestartNow").checked,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Roll failed")}</div>`;
        btn.disabled = false;
        btn.textContent = "Apply roll";
        return;
      }
      let resultHtml = `<div class="tb-form-hint">Rolled ${data.oldSymbol} → ${data.newSymbol}${data.manual ? " (manual pin)" : ""}</div>`;
      if (data.restarted && data.restarted.length) resultHtml += `<div class="tb-form-hint">Restarted: ${data.restarted.join(", ")}</div>`;
      if (data.restartFailed && data.restartFailed.length) resultHtml += `<div class="tb-err-box">Restart failed: ${data.restartFailed.map(f => `${f.name} (${f.error})`).join(", ")}</div>`;
      if (data.note) resultHtml += `<div class="tb-warn-box">${data.note}</div>`;
      resultBox.innerHTML = resultHtml;
      btn.style.display = "none";
      loadToolboxList();
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
      btn.disabled = false;
      btn.textContent = "Apply roll";
    }
  });
}

// ── hedge pairs modal ─────────────────────────────────────────────────────
const tbHedgePairsModal = document.getElementById("tbHedgePairsModal");
const tbHedgePairsBody  = document.getElementById("tbHedgePairsBody");
const tbHedgePairsClose = document.getElementById("tbHedgePairsClose");
document.getElementById("tbOpenHedgePairs").addEventListener("click", openHedgePairsModal);
tbHedgePairsClose.addEventListener("click", () => tbHedgePairsModal.classList.remove("open"));
tbHedgePairsModal.addEventListener("click", e => { if (e.target === tbHedgePairsModal) tbHedgePairsModal.classList.remove("open"); });

let hpAddState = null; // null = showing the list; {} once "add" is opened, accumulates core/hedge picks

async function openHedgePairsModal() {
  hpAddState = null;
  tbHedgePairsBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbHedgePairsModal.classList.add("open");
  await loadHedgePairsList();
}

// Optional modules (not part of every build): which are installed, and the shared "under development" notice.
let _coreStatus = null;
async function coreHas(k) {
  if (!_coreStatus) { try { _coreStatus = await (await fetch("/api/core-status")).json(); } catch { _coreStatus = {}; } }
  return !!_coreStatus[k];
}
function underDev(container) {
  let box = container.querySelector(".under-dev");
  if (!box) { box = document.createElement("div"); box.className = "tb-form-hint under-dev"; box.style.cssText = "margin:8px 0;padding:8px 10px;border:1px solid var(--yellow,#d9a400);border-radius:6px"; container.prepend(box); }
  box.textContent = "Under development — not available in this build.";
}

async function loadHedgePairsList() {
  try {
    const [{ pairs }, allInst] = await Promise.all([
      fetch("/api/toolbox/hedgepairs").then(r => r.json()),
      fetch("/api/instruments").then(r => r.json()).catch(() => []),
    ]);
    const linkedLegs = (Array.isArray(allInst) ? allInst : []).filter(i => i.hedgeGroup);

    let html = `<div style="display:flex;gap:8px;margin-bottom:10px"><button class="tb-cli-action" id="hpAddBtn">+ Add hedge pair</button><button class="tb-cli-action" id="hpBaseLossBtn">+ Base-loss hedge (one instrument)</button><button class="tb-cli-action" id="hpBaseLossBtBtn">Backtest base-loss</button><button class="tb-cli-action" id="hpBacktestBtn">Backtest</button><button class="tb-cli-action" id="hpLinkAddBtn">+ Linked pair</button><button class="tb-cli-action" id="hpLinkBtBtn">Backtest linked</button></div>`;

    if (linkedLegs.length) {
      html += `<div class="tb-form-hint" style="margin:6px 0">Linked hedge pairs \u2014 two engines (Dual DSB + Daily or Weekly HA Bias) that drop their stops while they point in opposite directions.</div>`;
      for (const g of [...new Set(linkedLegs.map(i => i.hedgeGroup))]) {
        const legs = linkedLegs.filter(i => i.hedgeGroup === g).sort((x, y) => String(x.hedgeRole).localeCompare(String(y.hedgeRole)));
        html += `<div class="tb-watch-row"><div class="tb-watch-main"><div class="tb-watch-inst">${escHtml(g)}</div><div class="tb-watch-meta">linked hedge pair \u00b7 ${legs.length} leg(s)</div></div><button class="tb-watch-remove" data-lp-remove="${escHtml(legs.map(l => l.name).join(","))}" title="remove both legs">\u2715</button></div>`;
        legs.forEach(l => {
          html += `
          <div class="tb-watch-row" style="margin-left:14px">
            <div class="tb-watch-main">
              <div class="tb-watch-inst">leg ${escHtml(l.hedgeRole || "?")} \u00b7 ${escHtml(l.underlying)} \u00b7 ${escHtml(l.strategy === "DAILY_HA_BIAS" && l.biasPeriod === "WEEKLY" ? "WEEKLY_HA_BIAS" : l.strategy)}</div>
              <div class="tb-watch-meta">${escHtml(l.product || "")} \u00b7 ${l.live ? "LIVE" : "PAPER"} \u00b7 ${escHtml(l.status)}</div>
            </div>
            <button class="tb-cli-action" data-lp-logs="${escHtml(l.name)}" style="padding:4px 8px;font-size:11px">Logs</button>
            <button class="tb-cli-action" data-lp-toggle="${escHtml(l.name)}" data-lp-status="${escHtml(l.status)}" style="padding:4px 8px;font-size:11px">${l.status === "online" ? "stop" : "start"}</button>
          </div>`;
        });
      }
    }
    if (pairs.length === 0) {
      html += `<div class="tb-form-hint">${linkedLegs.length ? "No classic (core + hedge) pairs running" : "None running yet"}</div>`;
    } else {
      pairs.forEach(p => {
        const modeTag = p.live ? `<span style="color:var(--red,#f0616d)">LIVE</span>` : `<span style="color:var(--dim)">PAPER</span>`;
        html += `
          <div class="tb-watch-row">
            <div class="tb-watch-main">
              <div class="tb-watch-inst">${p.name}</div>
              <div class="tb-watch-meta">core ${p.coreUnderlying} (${p.coreLots} lot, ${p.carryOvernight === false ? "MIS" : "NRML"}) \u00b7 hedge ${p.hedgeUnderlying} (${p.hedgeLots} lots) \u00b7 ${p.hedgeRule === "BASE_LOSS" ? `${p.coreSide || ""} core${p.coreSymbol ? " " + escHtml(p.coreSymbol) : ""}${p.hedgeSymbol ? " \u00b7 hedge " + escHtml(p.hedgeSymbol) : ""} \u00b7 check ${p.checkMin}m` : `unwind:${p.unwindMode}`} \u00b7 ${modeTag} \u00b7 [${p.status}]</div>
            </div>
            ${p.hedgeRule === "BASE_LOSS" ? `<button class="tb-cli-action" data-hp-edit="${p.name}" style="padding:4px 8px;font-size:11px">Edit</button>` : ""}
            <button class="tb-cli-action" data-hp-logs="${p.name}" style="padding:4px 8px;font-size:11px">Logs</button>
            <button class="tb-cli-action" data-hp-toggle="${p.name}" data-hp-status="${p.status}" style="padding:4px 8px;font-size:11px">${p.status === "online" ? "stop" : "start"}</button>
            <button class="tb-watch-remove" data-hp-remove="${p.name}" title="remove">\u2715</button>
          </div>`;
      });
    }

    tbHedgePairsBody.innerHTML = html;
    // build without the optional modules: neutral button labels (the click still answers "under development")
    coreHas("hedgePair").then(ok => { const b = tbHedgePairsBody.querySelector("#hpBaseLossBtn"); if (!ok && b) b.textContent = "+ Hedge (coming soon)"; });
    coreHas("baseLossBacktest").then(ok => { const b = tbHedgePairsBody.querySelector("#hpBaseLossBtBtn"); if (!ok && b) b.textContent = "Backtest hedge (coming soon)"; });
    tbHedgePairsBody.querySelector("#hpAddBtn").addEventListener("click", async () => { if (!(await coreHas("hedgePair"))) return underDev(tbHedgePairsBody); hpAddState = { mode: "deploy" }; renderHedgePairAddCorePicker(); });
    tbHedgePairsBody.querySelector("#hpBacktestBtn").addEventListener("click", () => { hpAddState = { mode: "backtest" }; renderHedgePairAddCorePicker(); });
    tbHedgePairsBody.querySelector("#hpBaseLossBtn").addEventListener("click", async () => { if (!(await coreHas("hedgePair"))) return underDev(tbHedgePairsBody); startHpBaseLoss(); });
    tbHedgePairsBody.querySelector("#hpBaseLossBtBtn").addEventListener("click", async () => { if (!(await coreHas("baseLossBacktest"))) return underDev(tbHedgePairsBody); startHpBaseLoss("backtest"); });
    // Linked pair: pick leg A's mini contract, then leg B's (same contract = one MIS + one NRML), then the linked form.
    const startLinked = mode => {
      hpAddState = { mode, linked: true };
      renderHedgePairSearchStep("Linked pair \u2014 leg A mini contract (e.g. NATGASMINI)", ua => {
        hpAddState.core = ua;
        renderHedgePairSearchStep(`Linked pair \u2014 leg B mini contract (pick ${escHtml(ua)} again for a same-contract pair)`, ub => { hpAddState.hedge = ub; renderLinkedPairForm(); });
      });
    };
    tbHedgePairsBody.querySelector("#hpLinkAddBtn").addEventListener("click", () => startLinked("deploy"));
    tbHedgePairsBody.querySelector("#hpLinkBtBtn").addEventListener("click", () => startLinked("backtest"));
    tbHedgePairsBody.querySelectorAll("[data-lp-toggle]").forEach(btn => btn.addEventListener("click", async () => {
      btn.disabled = true;
      try { await fetch("/api/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: btn.dataset.lpToggle, action: btn.dataset.lpStatus === "online" ? "stop" : "start" }) }); } catch {}
      setTimeout(loadHedgePairsList, 1200);
    }));
    tbHedgePairsBody.querySelectorAll("[data-lp-remove]").forEach(btn => btn.addEventListener("click", async () => {
      if (!confirm("Remove both legs of this linked pair? This stops and deletes their PM2 processes.")) return;
      try { await fetch("/api/toolbox/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ names: btn.dataset.lpRemove.split(",") }) }); } catch {}
      loadHedgePairsList(); loadToolboxList();
    }));
    tbHedgePairsBody.querySelectorAll("[data-lp-logs]").forEach(btn => btn.addEventListener("click", () => openLogsModal(btn.dataset.lpLogs)));

    tbHedgePairsBody.querySelectorAll("[data-hp-toggle]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.hpToggle;
        const startingNow = btn.dataset.hpStatus !== "online";
        btn.disabled = true;
        try {
          await fetch(`/api/toolbox/hedgepairs/${startingNow ? "start" : "stop"}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
          });
          loadHedgePairsList();
        } catch (err) { btn.disabled = false; }
      });
    });
    tbHedgePairsBody.querySelectorAll("[data-hp-remove]").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!confirm(`Remove ${btn.dataset.hpRemove}? This stops and deletes the PM2 process.`)) return;
        await fetch(`/api/toolbox/hedgepairs/${encodeURIComponent(btn.dataset.hpRemove)}`, { method: "DELETE" });
        loadHedgePairsList();
      });
    });
    tbHedgePairsBody.querySelectorAll("[data-hp-edit]").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = pairs.find(x => x.name === btn.dataset.hpEdit);
        if (!d) return;
        hpAddState = { mode: "edit", rule: "BASE_LOSS", core: d.coreUnderlying, hedge: d.coreUnderlying, edit: d };
        renderHpBaseLossForm();
      });
    });
    tbHedgePairsBody.querySelectorAll("[data-hp-logs]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const data = await (await fetch(`/api/toolbox/hedgepairs/logs/${encodeURIComponent(btn.dataset.hpLogs)}`)).json();
        tbLogsTitle.textContent = btn.dataset.hpLogs;
        tbLogsBody.innerHTML = `<div class="tb-log-pane"><div class="tb-log-label">Stdout</div><pre>${ansiHtml((data.out || []).join("\n") || "(empty)")}</pre></div><div class="tb-log-pane"><div class="tb-log-label">Stderr</div><pre>${ansiHtml((data.err || []).join("\n") || "(empty)")}</pre></div>`;
        tbLogsModal.classList.add("open");
      });
    });
  } catch (err) {
    tbHedgePairsBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

// Reuses the SAME search endpoint Add Instrument/Market Status use
// (/api/toolbox/instruments?exchange=MCX&q=) — no new search endpoint,
// core and hedge are both just MCX underlyings picked from the real dump.
function renderHedgePairSearchStep(label, onPick) {
  tbHedgePairsBody.innerHTML = `
    <button class="tb-back-link" id="hpBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">${label}</div>
    <div class="tb-search-row">
      <input type="text" id="hpSearchInput" placeholder="Search underlying...">
      <button id="hpSearchBtn">Search</button>
    </div>
    <div id="hpSearchHint" class="tb-form-hint"></div>
    <div id="hpSearchPickList" class="tb-pick-list"></div>
  `;
  tbHedgePairsBody.querySelector("#hpBack").addEventListener("click", () => {
    if (hpAddState.linked) { hpAddState = null; loadHedgePairsList(); }
    else if (hpAddState.rule === "BASE_LOSS" && hpAddState.core) { startHpBaseLoss(hpAddState.mode); }
    else if (hpAddState.core) { hpAddState = { mode: hpAddState.mode }; renderHedgePairAddCorePicker(); }
    else { hpAddState = null; loadHedgePairsList(); }
  });
  const input = tbHedgePairsBody.querySelector("#hpSearchInput");
  const hint  = tbHedgePairsBody.querySelector("#hpSearchHint");
  const list  = tbHedgePairsBody.querySelector("#hpSearchPickList");
  async function runSearch() {
    const q = input.value.trim();
    hint.textContent = "Searching...";
    list.innerHTML = "";
    try {
      const data = await (await fetch(`/api/toolbox/instruments?exchange=MCX&q=${encodeURIComponent(q)}`)).json();
      const matches = data.matches || [];
      if (matches.length === 0) { hint.textContent = "No matches"; return; }
      hint.textContent = `${matches.length} match(es)`;
      matches.forEach(u => {
        const btn = document.createElement("button");
        btn.className = "tb-pick-item";
        btn.textContent = u;
        btn.addEventListener("click", () => onPick(u));
        list.appendChild(btn);
      });
    } catch (err) {
      hint.textContent = `Search failed: ${escHtml(err.message)}`;
    }
  }
  tbHedgePairsBody.querySelector("#hpSearchBtn").addEventListener("click", runSearch);
  input.addEventListener("keydown", e => { if (e.key === "Enter") runSearch(); });
  let hpT = null;
  input.addEventListener("input", () => { clearTimeout(hpT); hpT = setTimeout(runSearch, 200); });
  runSearch();
}

function renderHedgePairAddCorePicker() {
  renderHedgePairSearchStep("core underlying (full-size contract, e.g. NATURALGAS, ZINC)", u => {
    hpAddState.core = u;
    renderHedgePairAddHedgePicker();
  });
}
function renderHedgePairAddHedgePicker() {
  renderHedgePairSearchStep("hedge underlying (mini contract, e.g. NATGASMINI, ZINCMINI)", u => {
    hpAddState.hedge = u;
    // Both legs are mini contracts -> linked pair (DSB_DUAL leg + DAILY_HA_BIAS leg, stops off while they point opposite ways).
    if (HP_MINI_RE.test(hpAddState.core) && HP_MINI_RE.test(u)) { renderLinkedPairForm(); return; }
    (hpAddState.mode === "backtest" ? renderHedgePairBacktestForm : renderHedgePairAddForm)();
  });
}

// ── Linked hedge pair: two ordinary engines on mini contracts, one DSB_DUAL and one DAILY_HA_BIAS. Opposite directions = hedged =
// no stops; same direction (or the other leg flat) = stops active. Each leg is deployed through the normal add-instrument route.
const HP_MINI_RE = /MINI|^(GOLDM|SILVERM|SILVERMIC|GOLDPETAL|GOLDGUINEA)$/i;
function renderLinkedPairForm() {
  const A = hpAddState.core, B = hpAddState.hedge, same = A === B, isBt = hpAddState.mode === "backtest", today = new Date().toISOString().slice(0, 10);
  const legHtml = (id, title, und, strat, prod) => `
    <div class="tb-form-row"><div class="tb-form-label"><b>${title}</b> \u2014 ${und}</div>
      <select id="${id}Strat"><option value="DSB_DUAL" ${strat === "DSB_DUAL" ? "selected" : ""}>Dual DSB</option><option value="DAILY_HA_BIAS" ${strat === "DAILY_HA_BIAS" ? "selected" : ""}>Daily HA Bias</option><option value="WEEKLY_HA_BIAS" ${strat === "WEEKLY_HA_BIAS" ? "selected" : ""}>Weekly HA Bias</option></select>
      <select id="${id}Prod"><option value="MIS" ${prod === "MIS" ? "selected" : ""}>MIS (closed at EOD)</option><option value="NRML" ${prod === "NRML" ? "selected" : ""}>NRML (carried overnight)</option><option value="NRML_EOD">NRML, close at EOD</option></select>
      <input type="number" id="${id}Lots" min="1" step="1" value="1" placeholder="lots">
      <input type="number" id="${id}LotMult" min="1" step="any" placeholder="lot multiplier (only if required)">
      <div id="${id}HaRow" style="display:${strat === "DSB_DUAL" ? "none" : ""}">
        <div class="tb-form-label" style="margin-top:8px">HA bias candle (daily or weekly, per the strategy above)</div>
        <select id="${id}HaCandle"><option value="PREVIOUS">PREVIOUS \u2014 last completed candle (default)</option><option value="CURRENT">CURRENT \u2014 today's / this week's forming candle</option></select>
      </div>
      <div id="${id}DsbRow" style="display:${strat === "DSB_DUAL" ? "" : "none"}">
        <div class="tb-form-label" style="margin-top:8px">Dual DSB values (blank = engine default)</div>
        <input type="number" id="${id}Dsb1" min="0" step="any" placeholder="DSB 1 step">
        <input type="number" id="${id}Dsb2" min="0" step="any" placeholder="DSB 2 step">
        <select id="${id}DsbMode"><option value="">DSB 1 flip: hold (default)</option><option value="HOLD">HOLD \u2014 hold until both disagree / stop</option><option value="EXIT">EXIT \u2014 exit when DSB 1 flips</option><option value="DISAGREE">DISAGREE \u2014 exit when the pair no longer agrees</option></select>
      </div>
    </div>`;
  tbHedgePairsBody.innerHTML = `
    <button class="tb-back-link" id="hpBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Both legs are mini contracts \u2192 <b>linked hedge pair</b>. Each leg runs its own strategy. While the two legs are in <b>opposite</b> directions they hedge each other and <b>no stop-loss</b> is held; when both point the <b>same</b> way (or the other leg is flat) the stop-loss is active, recomputed fresh.${same ? " Same contract on both legs: one must be MIS and the other NRML." : ""}</div>
    <div class="tb-form-row"><div class="tb-form-label">Pair name (letters, digits, _ -)</div><input type="text" id="lpName" value="${(A + (same ? "" : B) + "Link").replace(/[^A-Za-z0-9_-]/g, "")}"></div>
    ${legHtml("lpA", "Leg A", A, "DSB_DUAL", "MIS")}
    ${legHtml("lpB", "Leg B", B, "DAILY_HA_BIAS", same ? "NRML" : "MIS")}
    ${isBt ? `
    <div class="tb-form-row"><div class="tb-form-label">Timeframe (both legs)</div><select id="lpTf"><option>5m</option><option selected>15m</option><option>30m</option><option>1h</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">From</div><input type="date" id="lpFrom"></div>
    <div class="tb-form-row"><div class="tb-form-label">To</div><input type="date" id="lpTo" value="${today}"></div>` : `
    <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="lpLive"><span>Go LIVE (real orders on both legs) \u2014 unchecked = paper</span></label></div>`}
    <div id="lpErrBox"></div>
    <button class="tb-submit-btn" id="lpSubmit">${isBt ? "Run linked backtest" : "Start linked pair"}</button>
    <div id="lpResult"></div>`;
  const q = sel => tbHedgePairsBody.querySelector(sel);
  const err = m => { q("#lpErrBox").innerHTML = `<div class="tb-err-box">${escHtml(m)}</div>`; };
  // keep the two legs on different strategies (and, on the same contract, different products) as the user edits
  const other = v => (v === "DSB_DUAL" ? "DAILY_HA_BIAS" : "DSB_DUAL"), otherProd = v => (v === "MIS" ? "NRML" : "MIS");
  const syncDsb = () => ["lpA", "lpB"].forEach(id => { const dsb = q(`#${id}Strat`).value === "DSB_DUAL"; q(`#${id}DsbRow`).style.display = dsb ? "" : "none"; q(`#${id}HaRow`).style.display = dsb ? "none" : ""; });
  // one leg is always Dual DSB, the other a HA bias (daily or weekly): picking DSB on one leg makes the other a HA bias, keeping its daily/weekly choice
  const setOther = (me, you) => { const v = q(`#${me}Strat`).value; if (v === "DSB_DUAL") { if (q(`#${you}Strat`).value === "DSB_DUAL") q(`#${you}Strat`).value = "DAILY_HA_BIAS"; } else q(`#${you}Strat`).value = "DSB_DUAL"; syncDsb(); };
  q("#lpAStrat").addEventListener("change", () => setOther("lpA", "lpB"));
  q("#lpBStrat").addEventListener("change", () => setOther("lpB", "lpA"));
  if (same) {
    q("#lpAProd").addEventListener("change", () => { const v = q("#lpAProd").value; q("#lpBProd").value = v === "MIS" ? "NRML" : "MIS"; });
    q("#lpBProd").addEventListener("change", () => { const v = q("#lpBProd").value; q("#lpAProd").value = v === "MIS" ? "NRML" : "MIS"; });
  }
  q("#hpBack").addEventListener("click", () => { if (hpAddState && hpAddState.linked) { hpAddState = null; loadHedgePairsList(); } else renderHedgePairAddHedgePicker(); });
  async function runLinkedBacktest(legs, group) {
    q("#lpResult").innerHTML = ""; q("#lpErrBox").innerHTML = "";
    if (!q("#lpFrom").value || !q("#lpTo").value) return err("Pick a from and to date");
    const btn = q("#lpSubmit"); btn.disabled = true; btn.textContent = "Running...";
    try {
      const tf = q("#lpTf").value;
      const res = await fetch("/api/toolbox/backtest/linked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        pairName: group, from: q("#lpFrom").value, to: q("#lpTo").value,
        legs: legs.map(l => {
          const { hedgeGroup, hedgeRole, bandStep, ...rest } = l.body;   // backtests take DSB 1 as an engine parameter, DSB 2 / mode as body fields (same as the instrument backtest form)
          return { ...rest, timeframe: tf, ...(bandStep ? { params: { BAND_STEP_DEFAULT: bandStep } } : {}) };
        }) }) });
      const data = await res.json();
      if (!res.ok) err(data.error || "backtest failed");
      else {
        const f = (x, d = 2) => (x === null || x === undefined || !Number.isFinite(Number(x))) ? "\u2014" : Number(x).toFixed(d);
        const row = (l, m) => `<tr><td>${escHtml(l)}</td><td>${m.trades}</td><td>${f(m.winRate * 100, 1)}%</td><td>${f(m.netPnL)}</td><td>${f(m.maxDrawdown)}</td></tr>`;
        const h = data.hedge || {};
        q("#lpResult").innerHTML = `
          <table class="tb-table" style="width:100%;margin-top:10px"><tr><th></th><th>Trades</th><th>Win</th><th>Net \u20b9</th><th>Max DD</th></tr>
          ${row("Combined", data.summary)}${(data.legs || []).map(l => row(`Leg ${l.role} \u00b7 ${l.label}`, l.metrics)).join("")}</table>
          <div class="tb-form-hint" style="margin:8px 0">Hedged (opposite directions, no stop) ${f(h.hedgedPct, 1)}% of candles \u00b7 ${h.hedgeEvents || 0} hedge / ${h.unhedgeEvents || 0} unhedge transitions \u00b7 ${h.hedgedDays || 0} day(s)</div>
          <div style="margin:8px 0"><a href="${data.reportUrl}" target="_blank">Open report</a> \u00b7 <a href="${data.jsonUrl}" target="_blank">JSON</a> \u00b7 <a href="#" id="lpLogToggle">Show log</a></div>
          <pre id="lpLogBody" style="display:none;max-height:300px;overflow:auto">${escHtml((data.logLines || []).join("\n"))}</pre>`;
        const tg = q("#lpLogToggle"), lb = q("#lpLogBody");
        tg.addEventListener("click", e => { e.preventDefault(); const o = lb.style.display === "none"; lb.style.display = o ? "" : "none"; tg.textContent = o ? "Hide log" : "Show log"; });
      }
    } catch (e) { err(e.message); }
    btn.disabled = false; btn.textContent = "Run linked backtest";
  }
  q("#lpSubmit").addEventListener("click", async () => {
    const group = q("#lpName").value.trim(), live = !isBt && q("#lpLive").checked;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(group)) return err("Pair name may only contain letters, digits, _ -");
    const legs = [["A", A, "lpA"], ["B", B, "lpB"]].map(([role, und, id]) => {
      const prod = q(`#${id}Prod`).value;
      const sv = q(`#${id}Strat`).value, isHa = sv !== "DSB_DUAL";   // WEEKLY_HA_BIAS is DAILY_HA_BIAS with biasPeriod WEEKLY
      return { role, body: { underlying: und, exchange: "MCX", strategy: isHa ? "DAILY_HA_BIAS" : "DSB_DUAL", lots: q(`#${id}Lots`).value || 1,
        ...(isHa ? { dailyBiasCandle: q(`#${id}HaCandle`).value, ...(sv === "WEEKLY_HA_BIAS" ? { biasPeriod: "WEEKLY" } : {}) } : {}),
        lotMultOverride: q(`#${id}LotMult`).value || undefined,
        ...(q(`#${id}Strat`).value === "DSB_DUAL" ? { bandStep: q(`#${id}Dsb1`).value || undefined, bandStep2: q(`#${id}Dsb2`).value || undefined, dsbDualMode: q(`#${id}DsbMode`).value || undefined } : {}),
        product: prod === "NRML_EOD" ? "NRML" : prod, nrmlEod: prod === "NRML_EOD" ? "CLOSE" : (prod === "NRML" ? "CARRY" : undefined),
        hedgeGroup: group, hedgeRole: role } };
    });
    if (legs[0].body.strategy === legs[1].body.strategy) return err("The two legs must run different strategies");
    if (same && legs[0].body.product === legs[1].body.product) return err("Same contract on both legs: one must be MIS and the other NRML");
    if (isBt) return runLinkedBacktest(legs, group);
    let confirmLive; if (live) { confirmLive = prompt('This starts REAL orders on BOTH legs. Type "LIVE" to confirm:'); if (confirmLive !== "LIVE") return err("Not confirmed \u2014 not started"); }
    const btn = q("#lpSubmit"); btn.disabled = true; btn.textContent = "Starting...";
    const started = [];
    try {
      for (const l of legs) {
        const res = await fetch("/api/toolbox/instrument", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...l.body, live, confirmLive }) });
        const data = await res.json();
        if (!res.ok) throw new Error(`Leg ${l.role}: ${data.error || "failed to start"}`);
        started.push(data.name);
      }
      hpAddState = null; loadHedgePairsList(); loadToolboxList();
    } catch (e) {
      // never leave a half-started pair running: remove whichever leg did start
      if (started.length) { try { await fetch("/api/toolbox/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ names: started }) }); } catch {} }
      err(e.message + (started.length ? " \u2014 the other leg was removed" : "")); btn.disabled = false; btn.textContent = "Start linked pair";
    }
  });
}

// Contract <option>s for a hedge-pair leg: Auto (roll policy) + every listed future of the underlying.
async function hpContractOptions(underlying, asHedge) {
  const d = await (await fetch(`/api/toolbox/hedgepairs/contracts/${encodeURIComponent(underlying)}`)).json().catch(() => ({}));
  // Hedge picker: "Same as the core" is its own choice, and "current contract" is the EXPLICIT current month (never silently the core's).
  let html = asHedge
    ? `<option value="">Same contract as the core</option>${d.auto ? `<option value="${escHtml(d.auto)}">Current contract (${escHtml(d.auto)})</option>` : ""}`
    : `<option value="">Auto \u2014 current contract${d.auto ? ` (${escHtml(d.auto)})` : ""}</option>`;
  for (const c of d.contracts || []) html += `<option value="${escHtml(c.symbol)}">${escHtml(c.symbol)} \u00b7 expires ${escHtml(c.expiry)}</option>`;
  return html;
}

async function renderHedgePairAddForm() {
  const [coreOpts, hedgeOpts] = await Promise.all([hpContractOptions(hpAddState.core), hpContractOptions(hpAddState.hedge)]);
  const [coreLm, hedgeLm] = await Promise.all([
    (await fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(hpAddState.core)}`)).json().catch(() => ({})),
    (await fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(hpAddState.hedge)}`)).json().catch(() => ({})),
  ]);

  tbHedgePairsBody.innerHTML = `
    <button class="tb-back-link" id="hpBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Core: <b>${hpAddState.core}</b> (one position, side from the daily Dynamic Step Band (green long, red short), NRML, carried \u2014 never closed at EOD)<br>Hedge: <b>${hpAddState.hedge}</b> (opens when the 1h HA Dynamic Step Band flips against the core, closes when it flips back)</div>

    <div class="tb-form-row"><div class="tb-form-label">Core contract</div><select id="hpCoreSym">${coreOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge contract</div><select id="hpHedgeSym">${hedgeOpts}</select></div>
    <div class="tb-form-row">
      <div class="tb-form-label">Core lots (default 1)</div>
      <input type="number" id="hpCoreLots" min="1" step="1" value="1">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Hedge lots (default 5 \u2014 the real 5:1 contract ratio for both supported pairs)</div>
      <input type="number" id="hpHedgeLots" min="1" step="1" value="5">
    </div>
    <div class="tb-form-row" style="display:${coreLm.lotMultRequired ? "" : "none"}">
      <div class="tb-form-label">core lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span>, no context.js override on file for ${hpAddState.core}. Real contract multiplier, not broker lot_size.</div>
      <input type="number" id="hpCoreLotMult" min="1" step="any">
    </div>
    <div class="tb-form-row" style="display:${hedgeLm.lotMultRequired ? "" : "none"}">
      <div class="tb-form-label">hedge lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span>, no context.js override on file for ${hpAddState.hedge}. Real contract multiplier, not broker lot_size.</div>
      <input type="number" id="hpHedgeLotMult" min="1" step="any">
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Unwind mode</div>
      <select id="hpUnwindMode">
        <option value="HA_FLIP" selected>HA_FLIP \u2014 hedge closes when the 1h HA Dynamic Step Band flips back in the core's favor</option>
        <option value="EOD_ONLY">EOD_ONLY \u2014 hedge stays on till EOD regardless of the band</option>
      </select>
    </div>
    <div class="tb-form-row">
      <div class="tb-form-label">Core at EOD</div>
      <select id="hpCarry"><option value="true" selected>Carry overnight (NRML)</option><option value="false">Close at EOD (MIS)</option></select>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="hpLive"><span>Go LIVE (real orders on both legs) \u2014 unchecked = paper</span></label>
    </div>
    <div id="hpAddErrBox"></div>
    <button class="tb-submit-btn" id="hpAddSubmit">Start hedge pair</button>
  `;

  tbHedgePairsBody.querySelector("#hpBack").addEventListener("click", renderHedgePairAddHedgePicker);

  tbHedgePairsBody.querySelector("#hpAddSubmit").addEventListener("click", async () => {
    const errBox = tbHedgePairsBody.querySelector("#hpAddErrBox");
    const live = tbHedgePairsBody.querySelector("#hpLive").checked;
    let confirmLive;
    if (live) {
      confirmLive = prompt('This starts REAL orders on BOTH legs. Type "LIVE" to confirm:');
      if (confirmLive !== "LIVE") { errBox.innerHTML = `<div class="tb-err-box">Not confirmed \u2014 not started</div>`; return; }
    }
    const body = {
      coreUnderlying: hpAddState.core, hedgeUnderlying: hpAddState.hedge,
      coreLots: tbHedgePairsBody.querySelector("#hpCoreLots").value || 1,
      hedgeLots: tbHedgePairsBody.querySelector("#hpHedgeLots").value || 5,
      coreLotMultOverride: tbHedgePairsBody.querySelector("#hpCoreLotMult")?.value || undefined,
      hedgeLotMultOverride: tbHedgePairsBody.querySelector("#hpHedgeLotMult")?.value || undefined,
      unwindMode: tbHedgePairsBody.querySelector("#hpUnwindMode").value,
      carryOvernight: tbHedgePairsBody.querySelector("#hpCarry").value === "true",
      coreSymbol: tbHedgePairsBody.querySelector("#hpCoreSym").value || undefined,
      hedgeSymbol: tbHedgePairsBody.querySelector("#hpHedgeSym").value || undefined,
      live, confirmLive,
    };
    const btn = tbHedgePairsBody.querySelector("#hpAddSubmit");
    btn.disabled = true; btn.textContent = "Starting...";
    try {
      const res = await fetch("/api/toolbox/hedgepairs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed to start")}</div>`;
        btn.disabled = false; btn.textContent = "Start hedge pair";
        return;
      }
      hpAddState = null;
      loadHedgePairsList();
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
      btn.disabled = false; btn.textContent = "Start hedge pair";
    }
  });
}

function startHpBaseLoss(mode) {
  hpAddState = { mode: mode === "backtest" ? "backtest" : "deploy", rule: "BASE_LOSS" };
  renderHedgePairSearchStep("instrument — one account, core and hedge contracts picked next", u => { hpAddState.core = u; hpAddState.hedge = u; (hpAddState.mode === "backtest" ? renderHpBaseLossBacktestForm : renderHpBaseLossForm)(); });
}
async function renderHpBaseLossForm() {
  const u = hpAddState.core;
  const [opts, hedgeOpts, lm] = await Promise.all([hpContractOptions(u), hpContractOptions(u, true), fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(u)}`).then(r => r.json()).catch(() => ({}))]);
  tbHedgePairsBody.innerHTML = `
    <button class="tb-back-link" id="hpBack">‹ back</button>
    <div class="tb-form-hint" style="margin:8px 0"><b>${u}</b> — one account; the core and the hedge each have their own contract (same or another month).</div>
    <div class="tb-form-row"><div class="tb-form-label">Core contract (NRML)</div><select id="blSym">${opts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label" id="blHedgeLbl">Hedge contract</div><select id="blHedgeSym">${hedgeOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Core position (NRML)</div><select id="blSide"><option value="LONG">Long</option><option value="SHORT">Short</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">Lots (core and hedge)</div><input type="number" id="blLots" min="1" step="1" value="1"></div>
    <div class="tb-form-row" style="display:${lm.lotMultRequired ? "" : "none"}"><div class="tb-form-label">Lot multiplier — REQUIRED <span class="req-star" title="required">*</span>, no context.js override on file for ${u}. Real contract multiplier, not broker lot_size.</div><input type="number" id="blLotMult" min="1" step="any"></div>
    <div class="tb-form-row"><div class="tb-form-label">Check interval (minutes)</div><input type="number" id="blCheck" min="1" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Band (points)</div><input type="number" id="blBand" min="0" step="any" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Start time IST — no orders before it (blank = start as soon as engine runs)</div><input type="time" id="blStart"></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge start delay (minutes after engine start)</div><input type="number" id="blDelay" min="0" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock step (points; 0 = off)</div><input type="number" id="blCoreLock" min="0" step="5" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock check interval (minutes; 0 = every tick)</div><input type="number" id="blCoreLockCheck" min="0" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock giveback (points)</div><input type="number" id="blCoreLockGb" min="0" step="any" value="0"></div>
    <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="blHold"><span>Carry the core overnight</span></label></div>
    <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="blLive"><span id="blLiveTxt">Go LIVE (real orders) — unchecked = paper</span></label></div>
    <div id="blErrBox"></div>
    <button class="tb-submit-btn" id="blSubmit">Start hedge pair</button>`;
  const q = s => tbHedgePairsBody.querySelector(s);
  const hpEdit = hpAddState.mode === "edit" ? hpAddState.edit : null;
  q("#hpBack").addEventListener("click", () => { if (hpEdit) { hpAddState = null; loadHedgePairsList(); } else startHpBaseLoss(); });
  // The hedge's product follows its contract: another month than the core = NRML (spread margin benefit), same contract = MIS. Closed at EOD either way.
  const hpAutoSym = (q("#blHedgeSym").options[1] || {}).value || "";
  const hpRefreshHedgeLbl = () => {
    const core = q("#blSym").value || hpAutoSym, hv = q("#blHedgeSym").value;
    const other = !!hv && hv !== core;
    q("#blLiveTxt").textContent = `Go LIVE (real orders: NRML core + ${other ? "NRML" : "MIS"} hedge) \u2014 unchecked = paper`;
    q("#blHedgeLbl").textContent = other ? "Hedge contract (NRML \u2014 another month, spread margin benefit; closed at EOD)" : "Hedge contract (MIS \u2014 same contract as the core; pick another month for a margin benefit)";
  };
  q("#blSym").addEventListener("change", hpRefreshHedgeLbl); q("#blHedgeSym").addEventListener("change", hpRefreshHedgeLbl);
  hpRefreshHedgeLbl();
  if (hpEdit) {   // EDIT: prefill from the running deployment; the instrument stays fixed
    const set = (id, v) => { const el = q(id); if (el && v !== undefined && v !== null && v !== "") el.value = v; };
    set("#blSym", hpEdit.coreSymbol); set("#blHedgeSym", hpEdit.hedgeSymbol && hpEdit.hedgeSymbol !== hpEdit.coreSymbol ? hpEdit.hedgeSymbol : ""); set("#blSide", hpEdit.coreSide); set("#blLots", hpEdit.coreLots); set("#blLotMult", hpEdit.coreLotMult);
    set("#blCheck", hpEdit.checkMin); set("#blBand", hpEdit.pnlBand); set("#blCoreLock", hpEdit.coreLockStep); set("#blCoreLockGb", hpEdit.coreLockGiveback); set("#blCoreLockCheck", hpEdit.coreLockCheck); set("#blDelay", hpEdit.hedgeDelay); set("#blStart", hpEdit.entryTime);
    q("#blHold").checked = !!hpEdit.holdCore; q("#blLive").checked = !!hpEdit.live;
    hpRefreshHedgeLbl();
  q("#blSubmit").textContent = "Save & restart (the carried core is resumed, not re-entered)";
    q("#hpBack").insertAdjacentHTML("afterend", `<div class="tb-form-hint" style="margin:6px 0"><b>Editing ${escHtml(hpEdit.name)}</b> \u2014 saving restarts this engine with the new settings. An open NRML core / hedge is recovered from its journal on boot (never re-entered).</div>`);
  }
  q("#blSubmit").addEventListener("click", async () => {
    const errBox = q("#blErrBox"), live = q("#blLive").checked; let confirmLive;
    if (live) { confirmLive = prompt('This starts REAL orders (NRML core + MIS hedge). Type "LIVE" to confirm:'); if (confirmLive !== "LIVE") { errBox.innerHTML = `<div class="tb-err-box">Not confirmed — not started</div>`; return; } }
    const lots = q("#blLots").value || 1, sym = q("#blSym").value || undefined, lmv = q("#blLotMult") ? (q("#blLotMult").value || undefined) : undefined;
    const body = { coreUnderlying: u, hedgeUnderlying: u, coreLots: lots, hedgeLots: lots, coreSymbol: sym, hedgeSymbol: q("#blHedgeSym").value || undefined, coreLotMultOverride: lmv, hedgeLotMultOverride: lmv,
      carryOvernight: true, hedgeRule: "BASE_LOSS", coreSide: q("#blSide").value, checkMin: q("#blCheck").value || 5, pnlBand: q("#blBand").value || 0, holdCore: q("#blHold").checked, coreLockStep: q("#blCoreLock").value || 0, coreLockGiveback: q("#blCoreLockGb").value || 0, coreLockCheck: q("#blCoreLockCheck").value === "" ? 5 : q("#blCoreLockCheck").value, hedgeStartDelay: q("#blDelay").value === "" ? 5 : q("#blDelay").value, entryTime: q("#blStart").value || undefined, live, confirmLive, ...(hpEdit ? { editName: hpEdit.name } : {}) };
    const btn = q("#blSubmit"), btnLabel = btn.textContent; btn.disabled = true; btn.textContent = hpEdit ? "Restarting..." : "Starting...";
    try {
      const res = await fetch("/api/toolbox/hedgepairs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed to start")}</div>`; btn.disabled = false; btn.textContent = btnLabel; return; }
      hpAddState = null; loadHedgePairsList();
    } catch (err) { errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`; btn.disabled = false; btn.textContent = btnLabel; }
  });
}

async function renderHpBaseLossBacktestForm() {
  const u = hpAddState.core;
  const [opts, lm] = await Promise.all([hpContractOptions(u), fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(u)}`).then(r => r.json()).catch(() => ({}))]);
  const today = new Date().toISOString().slice(0, 10);
  const B = tbHedgePairsBody;
  B.innerHTML = `
    <button class="tb-back-link" id="bbBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Backtest \u2014 <b>${escHtml(u)}</b>, one account. NRML core on the side you pick, re-taken at the first bar of every day; opposite MIS hedge (same contract/lots) when core P&amp;L &lt; 0 at a check, closed when &gt; 0; both closed at EOD (23:15). Replayed on 5-minute bars.</div>
    <div class="tb-form-row"><div class="tb-form-label">Contract</div><select id="bbSym">${opts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Core position (NRML)</div><select id="bbSide"><option value="LONG">Long</option><option value="SHORT">Short</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">Lots (core and hedge)</div><input type="number" id="bbLots" min="1" step="1" value="1"></div>
    <div class="tb-form-row" style="display:${lm.lotMultRequired ? "" : "none"}"><div class="tb-form-label">Lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span></div><input type="number" id="bbLotMult" min="1" step="any"></div>
    <div class="tb-form-row"><div class="tb-form-label">Check core P&amp;L every N minutes</div><input type="number" id="bbCheck" min="1" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Loss band in points (0 = hedge when core P&amp;L &lt; 0)</div><input type="number" id="bbBand" min="0" step="any" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge start delay (minutes after engine start)</div><input type="number" id="bbDelay" min="0" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock step (points; 0 = off)</div><input type="number" id="bbCoreLock" min="0" step="5" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock check interval (minutes; 0 = every tick)</div><input type="number" id="bbCoreLockCheck" min="0" max="60" step="1" value="5"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock giveback (points)</div><input type="number" id="bbCoreLockGb" min="0" step="any" value="0"></div>
    <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="bbHold"><span>Carry the NRML core overnight (only the MIS hedge closes at EOD)</span></label></div>
    <div class="tb-form-row"><div class="tb-form-label">From</div><input type="date" id="bbFrom"></div>
    <div class="tb-form-row"><div class="tb-form-label">To</div><input type="date" id="bbTo" value="${today}"></div>
    <div id="bbErrBox"></div>
    <button class="tb-submit-btn" id="bbSubmit">Run backtest</button>
    <div id="bbResult"></div>`;
  const q = id => B.querySelector(id);
  q("#bbBack").addEventListener("click", () => startHpBaseLoss("backtest"));
  q("#bbSubmit").addEventListener("click", async () => {
    q("#bbErrBox").innerHTML = ""; q("#bbResult").innerHTML = "";
    if (!q("#bbFrom").value || !q("#bbTo").value) { q("#bbErrBox").innerHTML = `<div class="tb-err-box">Pick a from and to date</div>`; return; }
    const btn = q("#bbSubmit"); btn.disabled = true; btn.textContent = "Running...";
    try {
      const res = await fetch("/api/toolbox/hedgepairs/backtest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        hedgeRule: "BASE_LOSS", coreUnderlying: u, coreSide: q("#bbSide").value, coreSymbol: q("#bbSym").value || undefined, coreLots: q("#bbLots").value || 1,
        coreLotMultOverride: q("#bbLotMult") ? (q("#bbLotMult").value || undefined) : undefined, checkMin: q("#bbCheck").value || 5, pnlBand: q("#bbBand").value || 0, holdCore: q("#bbHold").checked,
        hedgeStartDelay: q("#bbDelay").value === "" ? 5 : q("#bbDelay").value, coreLockStep: q("#bbCoreLock").value || 0, coreLockGiveback: q("#bbCoreLockGb").value || 0, coreLockCheck: q("#bbCoreLockCheck").value === "" ? 5 : q("#bbCoreLockCheck").value,
        from: q("#bbFrom").value, to: q("#bbTo").value,
      }) });
      const data = await res.json();
      if (!res.ok) q("#bbErrBox").innerHTML = `<div class="tb-err-box">${escHtml(data.error || "backtest failed")}</div>`;
      else {
        const m = data.summary || {};
        const row = (l, x) => x ? `<tr><td>${l}</td><td>${x.trades}</td><td>${(x.winRate * 100).toFixed(1)}%</td><td>${Number(x.netPnL).toFixed(2)}</td></tr>` : "";
        q("#bbResult").innerHTML = `
          <table class="tb-table" style="width:100%;margin-top:10px"><tr><th></th><th>Trades</th><th>Win</th><th>Net \u20b9</th></tr>
          ${row("Combined", m.combined)}${row("Core (NRML) " + escHtml(data.core?.symbol || ""), m.core)}${row("Hedge (MIS)", m.hedge)}</table>
          <div style="margin:8px 0"><a href="${data.reportUrl}" target="_blank">Open report</a> \u00b7 <a href="${data.jsonUrl}" target="_blank">JSON</a> \u00b7 <a href="#" id="bbLogToggle">Show log</a></div>
          <pre id="bbLogBody" style="display:none;max-height:300px;overflow:auto">${escHtml((data.logLines || []).join("\n"))}</pre>`;
        const t = q("#bbLogToggle"), lb = q("#bbLogBody");
        t.addEventListener("click", e => { e.preventDefault(); const o = lb.style.display === "none"; lb.style.display = o ? "" : "none"; t.textContent = o ? "Hide log" : "Show log"; });
      }
    } catch (err) { q("#bbErrBox").innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`; }
    btn.disabled = false; btn.textContent = "Run backtest";
  });
}

// ═══════════════════════════════════════════════════════════════════════
// DUAL HEDGE — two SEPARATE Kite accounts, one LONG-only, one SHORT-only,
// same instrument/band signal. NOT the same as Hedge Pairs above (one
// account, two instruments) — see dualHedgeEngine.js's own header. Mirrors
// the Hedge Pairs modal's shape (list / add flow / logs), with one real
// difference: hedge pairs picks core+hedge UNDERLYINGS via live search;
// dual hedge picks ONE underlying that way, but LONG/SHORT are picked from
// a short, bounded list of pre-configured accounts (dropdowns, not
// search) — plus its own Users sub-view for managing those accounts.
const tbDualHedgeModal = document.getElementById("tbDualHedgeModal");
const tbDualHedgeBody  = document.getElementById("tbDualHedgeBody");
const tbDualHedgeClose = document.getElementById("tbDualHedgeClose");
document.getElementById("tbOpenDualHedge").addEventListener("click", openDualHedgeModal);
tbDualHedgeClose.addEventListener("click", () => tbDualHedgeModal.classList.remove("open"));
tbDualHedgeModal.addEventListener("click", e => { if (e.target === tbDualHedgeModal) tbDualHedgeModal.classList.remove("open"); });

let dhAddState = null; // null = showing the list; {} once "add" is opened, accumulates {underlying}

async function openDualHedgeModal() {
  dhAddState = null;
  tbDualHedgeBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  tbDualHedgeModal.classList.add("open");
  await loadDualHedgeList();
}

async function loadDualHedgeList() {
  try {
    const { deployments } = await (await fetch("/api/toolbox/dualhedge")).json();

    let html = `<div style="display:flex;gap:8px;margin-bottom:10px">
      <button class="tb-cli-action" id="dhAddBtn">+ Add deployment</button>
      <button class="tb-cli-action" id="dhBacktestBtn">Backtest</button>
      <button class="tb-cli-action" id="dhUsersBtn">Manage users</button>
    </div>`;

    if (deployments.length === 0) {
      html += `<div class="tb-form-hint">None running yet \u2014 add accounts under "manage users" first, then a deployment</div>`;
    } else {
      deployments.forEach(d => {
        const modeTag = d.live ? `<span style="color:var(--red,#f0616d)">LIVE</span>` : `<span style="color:var(--dim)">PAPER</span>`;
        html += `
          <div class="tb-watch-row">
            <div class="tb-watch-main">
              <div class="tb-watch-inst">${d.name}</div>
              <div class="tb-watch-meta">${d.underlying} \u00b7 LONG:${d.longUser} \u00b7 SHORT:${d.shortUser} \u00b7 ${d.lots} lot \u00b7 ${dualHedgeStrategyText(d)} \u00b7 ${modeTag} \u00b7 [${d.status}]</div>
            </div>
            <button class="tb-cli-action" data-dh-edit="${d.name}" style="padding:4px 8px;font-size:11px">Edit</button>
            <button class="tb-cli-action" data-dh-backtest="${d.name}" style="padding:4px 8px;font-size:11px">Backtest</button>
            <button class="tb-cli-action" data-dh-logs="${d.name}" style="padding:4px 8px;font-size:11px">Logs</button>
            <button class="tb-cli-action" data-dh-toggle="${d.name}" data-dh-status="${d.status}" style="padding:4px 8px;font-size:11px">${d.status === "online" ? "stop" : "start"}</button>
            <button class="tb-watch-remove" data-dh-remove="${d.name}" title="remove">\u2715</button>
          </div>`;
      });
    }

    tbDualHedgeBody.innerHTML = html;
    tbDualHedgeBody.querySelector("#dhAddBtn").addEventListener("click", () => { dhAddState = { mode: "deploy" }; renderDualHedgeAddUnderlyingPicker(); });
    tbDualHedgeBody.querySelector("#dhBacktestBtn").addEventListener("click", () => { dhAddState = { mode: "backtest" }; renderDualHedgeAddUnderlyingPicker(); });
    tbDualHedgeBody.querySelector("#dhUsersBtn").addEventListener("click", renderDualHedgeUsers);

    tbDualHedgeBody.querySelectorAll("[data-dh-toggle]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.dhToggle;
        const startingNow = btn.dataset.dhStatus !== "online";
        btn.disabled = true;
        try {
          await fetch(`/api/toolbox/dualhedge/${startingNow ? "start" : "stop"}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
          });
          loadDualHedgeList();
        } catch (err) { btn.disabled = false; }
      });
    });
    tbDualHedgeBody.querySelectorAll("[data-dh-remove]").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!confirm(`Remove ${btn.dataset.dhRemove}? This stops and deletes the PM2 process.`)) return;
        await fetch(`/api/toolbox/dualhedge/${encodeURIComponent(btn.dataset.dhRemove)}`, { method: "DELETE" });
        loadDualHedgeList();
      });
    });
    // Per-deployment Edit: the add form prefilled with the deployment's settings; saving re-deploys it under the same name (the engine restarts, carried positions are recovered).
    tbDualHedgeBody.querySelectorAll("[data-dh-edit]").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = deployments.find(x => x.name === btn.dataset.dhEdit);
        if (!d) return;
        dhAddState = { mode: "edit", underlying: d.underlying, edit: d };
        renderDualHedgeAddForm();
      });
    });
    // Per-deployment Backtest: opens the backtest form for that deployment's instrument, prefilled with its settings.
    tbDualHedgeBody.querySelectorAll("[data-dh-backtest]").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = deployments.find(x => x.name === btn.dataset.dhBacktest);
        if (!d) return;
        dhAddState = { mode: "backtest", underlying: d.underlying, prefill: d };
        renderDualHedgeBacktestForm();
      });
    });
    tbDualHedgeBody.querySelectorAll("[data-dh-logs]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const data = await (await fetch(`/api/toolbox/dualhedge/logs/${encodeURIComponent(btn.dataset.dhLogs)}`)).json();
        tbLogsTitle.textContent = btn.dataset.dhLogs;
        tbLogsBody.innerHTML = `<div class="tb-log-pane"><div class="tb-log-label">Stdout</div><pre>${ansiHtml((data.out || []).join("\n") || "(empty)")}</pre></div><div class="tb-log-pane"><div class="tb-log-label">Stderr</div><pre>${ansiHtml((data.err || []).join("\n") || "(empty)")}</pre></div>`;
        tbLogsModal.classList.add("open");
      });
    });
  } catch (err) {
    tbDualHedgeBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

// ─── Users sub-view — named Kite accounts (dualHedgeUsers.js), separate
// from the app's own single global account under "setup credentials".
// Token generation itself now also lives in the header's unified token
// panel (see app.js's refreshTokenStatus()/tokenAccountDescriptor()) —
// this view is still the place to ADD/REMOVE accounts and stays usable
// for generating a token too (same underlying endpoints), just not the
// only place anymore.
async function renderDualHedgeUsers() {
  tbDualHedgeBody.innerHTML = `<div class="tb-form-hint">Loading...</div>`;
  try {
    const { users } = await (await fetch("/api/toolbox/dualhedge/users")).json();
    let html = `<button class="tb-back-link" id="dhUsersBack">\u2039 back</button>
      <div class="tb-form-hint" style="margin:8px 0">Each account here is a SEPARATE Kite login \u2014 not the same as this app's own "setup credentials" account. Tokens can also be generated from the header's token panel.</div>`;

    if (users.length === 0) {
      html += `<div class="tb-form-hint">None yet</div>`;
    } else {
      users.forEach(u => {
        // "generate token" is a real <a> link (href set right after render,
        // below) so tapping it is a normal link tap \u2014 works on mobile,
        // no popup-blocker issues \u2014 same pattern as the header's own
        // unified token panel (see app.js's refreshTokenStatus()). The
        // paste-back panel underneath is the fallback/second half of that
        // same flow: Kite redirects back with a request_token this
        // account's OWN Kite app may or may not be registered to capture
        // automatically, so pasting it (or the whole redirect URL) always
        // works regardless of that registration.
        const tokenStatus = !u.hasAccessToken ? "none" : (u.tokenFresh ? "fresh" : `stale (${u.accessTokenDate || "?"})`);
        html += `
          <div class="tb-watch-row">
            <div class="tb-watch-main">
              <div class="tb-watch-inst">${u.name}</div>
              <div class="tb-watch-meta">key:${u.hasApiKey ? "set" : "MISSING"} \u00b7 secret:${u.hasApiSecret ? "set" : "MISSING"} \u00b7 token:${tokenStatus}</div>
            </div>
            <a class="tb-cli-action" id="dhTokenLink-${u.name}" data-dh-token-toggle="${u.name}" href="#" target="_blank" rel="noopener" style="padding:4px 8px;font-size:11px;text-decoration:none">Generate token</a>
            <button class="tb-watch-remove" data-dh-user-remove="${u.name}" title="remove">\u2715</button>
          </div>
          <div class="tb-form-hint" id="dhTokenPanel-${u.name}" style="display:none;margin:4px 0 12px 4px">
            <div style="margin-bottom:4px">after logging in as ${u.name}, paste the request_token (or the full redirect URL) here:</div>
            <div class="tb-search-row">
              <input type="text" id="dhTokenInput-${u.name}" placeholder="Paste request_token or redirect URL">
              <button data-dh-token-exchange="${u.name}">Exchange</button>
            </div>
            <div id="dhTokenErr-${u.name}"></div>
          </div>`;
      });
    }

    html += `
      <div class="tb-form-hint" style="margin:14px 0 6px"><b>Add a user</b></div>
      <div class="tb-form-row"><div class="tb-form-label">Name (a label, e.g. a family member's name)</div><input type="text" id="dhUserName"></div>
      <div class="tb-form-row"><div class="tb-form-label">Kite API key</div><input type="text" id="dhUserApiKey"></div>
      <div class="tb-form-row"><div class="tb-form-label">Kite API secret</div><input type="password" id="dhUserApiSecret"></div>
      <div id="dhUserAddErrBox"></div>
      <button class="tb-submit-btn" id="dhUserAddSubmit">Save user</button>
    `;

    tbDualHedgeBody.innerHTML = html;
    tbDualHedgeBody.querySelector("#dhUsersBack").addEventListener("click", loadDualHedgeList);

    // Pre-fetch each configured user's login URL and set it as the link's
    // href BEFORE any click happens (getLoginURL() is a pure local string
    // build server-side, no Kite network call, so this is cheap to do for
    // everyone up front) \u2014 exactly why the header's own unified token
    // panel does the same in refreshTokenStatus() rather than fetching on
    // click: the href has to already be real by the time the browser
    // evaluates the anchor click, or the popup-blocker-safe "just a normal
    // link" property is lost.
    users.filter(u => u.hasApiKey).forEach(async u => {
      try {
        const data = await (await fetch(`/api/toolbox/dualhedge/users/${encodeURIComponent(u.name)}/login-url`)).json();
        const link = tbDualHedgeBody.querySelector(`#dhTokenLink-${CSS.escape(u.name)}`);
        if (data.url && link) link.href = data.url;
      } catch { /* leave href as "#" \u2014 click will just toggle the paste panel, still usable */ }
    });

    tbDualHedgeBody.querySelectorAll("[data-dh-token-toggle]").forEach(link => {
      link.addEventListener("click", () => {
        // Real navigation to Kite's login page happens via the href itself
        // (target="_blank") \u2014 this handler's only job is to also reveal
        // the paste-back panel for when they come back with a token.
        const panel = tbDualHedgeBody.querySelector(`#dhTokenPanel-${CSS.escape(link.dataset.dhTokenToggle)}`);
        if (panel) panel.style.display = panel.style.display === "none" ? "" : "none";
      });
    });
    tbDualHedgeBody.querySelectorAll("[data-dh-token-exchange]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.dhTokenExchange;
        const input = tbDualHedgeBody.querySelector(`#dhTokenInput-${CSS.escape(name)}`);
        const errBox = tbDualHedgeBody.querySelector(`#dhTokenErr-${CSS.escape(name)}`);
        const val = input.value.trim();
        if (!val) return;
        btn.disabled = true; btn.textContent = "...";
        try {
          const res = await fetch("/api/toolbox/dualhedge/users/token", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, requestToken: val }),
          });
          const data = await res.json();
          if (!res.ok) { errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed")}</div>`; btn.disabled = false; btn.textContent = "Exchange"; return; }
          renderDualHedgeUsers();
        } catch (err) {
          errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
          btn.disabled = false; btn.textContent = "Exchange";
        }
      });
    });
    tbDualHedgeBody.querySelectorAll("[data-dh-user-remove]").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!confirm(`Remove ${btn.dataset.dhUserRemove} from the dual-hedge user registry? (credentials stay in .env, unused)`)) return;
        await fetch(`/api/toolbox/dualhedge/users/${encodeURIComponent(btn.dataset.dhUserRemove)}`, { method: "DELETE" });
        renderDualHedgeUsers();
      });
    });
    tbDualHedgeBody.querySelector("#dhUserAddSubmit").addEventListener("click", async () => {
      const errBox = tbDualHedgeBody.querySelector("#dhUserAddErrBox");
      const body = {
        name: tbDualHedgeBody.querySelector("#dhUserName").value.trim(),
        apiKey: tbDualHedgeBody.querySelector("#dhUserApiKey").value.trim(),
        apiSecret: tbDualHedgeBody.querySelector("#dhUserApiSecret").value.trim(),
      };
      if (!body.name || !body.apiKey || !body.apiSecret) {
        errBox.innerHTML = `<div class="tb-err-box">Name, API key and API secret are all required</div>`;
        return;
      }
      const btn = tbDualHedgeBody.querySelector("#dhUserAddSubmit");
      btn.disabled = true; btn.textContent = "Saving...";
      try {
        const res = await fetch("/api/toolbox/dualhedge/users", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!res.ok) { errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed")}</div>`; btn.disabled = false; btn.textContent = "Save user"; return; }
        renderDualHedgeUsers();
      } catch (err) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
        btn.disabled = false; btn.textContent = "Save user";
      }
    });
  } catch (err) {
    tbDualHedgeBody.innerHTML = `<div class="tb-err-box">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

// ─── Add-deployment flow: underlying via the same live search Hedge
// Pairs/Add Instrument use, then LONG/SHORT accounts via dropdowns
// (bounded, pre-configured list \u2014 no search needed there).
function renderDualHedgeAddUnderlyingPicker() {
  tbDualHedgeBody.innerHTML = `
    <button class="tb-back-link" id="dhBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Underlying (both accounts trade this same instrument, opposite directions)</div>
    <div class="tb-search-row">
      <input type="text" id="dhSearchInput" placeholder="Search underlying...">
      <button id="dhSearchBtn">Search</button>
    </div>
    <div id="dhSearchHint" class="tb-form-hint"></div>
    <div id="dhSearchPickList" class="tb-pick-list"></div>
  `;
  tbDualHedgeBody.querySelector("#dhBack").addEventListener("click", () => { dhAddState = null; loadDualHedgeList(); });
  const input = tbDualHedgeBody.querySelector("#dhSearchInput");
  const hint  = tbDualHedgeBody.querySelector("#dhSearchHint");
  const list  = tbDualHedgeBody.querySelector("#dhSearchPickList");
  async function runSearch() {
    const q = input.value.trim();
    hint.textContent = "Searching...";
    list.innerHTML = "";
    try {
      const data = await (await fetch(`/api/toolbox/instruments?exchange=MCX&q=${encodeURIComponent(q)}`)).json();
      const matches = data.matches || [];
      if (matches.length === 0) { hint.textContent = "No matches"; return; }
      hint.textContent = `${matches.length} match(es)`;
      matches.forEach(u => {
        const btn = document.createElement("button");
        btn.className = "tb-pick-item";
        btn.textContent = u;
        btn.addEventListener("click", () => { dhAddState.underlying = u; (dhAddState.mode === "backtest" ? renderDualHedgeBacktestForm : renderDualHedgeAddForm)(); });
        list.appendChild(btn);
      });
    } catch (err) {
      hint.textContent = `Search failed: ${escHtml(err.message)}`;
    }
  }
  tbDualHedgeBody.querySelector("#dhSearchBtn").addEventListener("click", runSearch);
  input.addEventListener("keydown", e => { if (e.key === "Enter") runSearch(); });
  // Show every instrument straight away and filter as you type.
  let dhT = null;
  input.addEventListener("input", () => { clearTimeout(dhT); dhT = setTimeout(runSearch, 200); });
  runSearch();
}

function dhSubmitLabel() {
  if (dhAddState && dhAddState.mode === "edit") return "Save changes & restart";
  const st = tbDualHedgeBody.querySelector("#dhStrategy").value;
  return st === "BIAS" ? "Start bias hedge" : st === "REALIZE" ? "Start realize & re-open" : st === "PRICE_MA" ? "Start hedge" : "Start dual hedge";
}

async function renderDualHedgeAddForm() {
  const contractOpts = await hpContractOptions(dhAddState.underlying);
  const [lm, usersData] = await Promise.all([
    (await fetch(`/api/toolbox/dualhedge/lotmult/${encodeURIComponent(dhAddState.underlying)}`)).json().catch(() => ({})),
    (await fetch("/api/toolbox/dualhedge/users")).json().catch(() => ({ users: [] })),
  ]);
  const readyUsers = (usersData.users || []).filter(u => u.hasApiKey && u.hasAccessToken);

  if (readyUsers.length < 2) {
    tbDualHedgeBody.innerHTML = `
      <button class="tb-back-link" id="dhBack">\u2039 back</button>
      <div class="tb-err-box" style="margin-top:8px">need at least 2 fully-configured users (API key + access token) \u2014 currently ${readyUsers.length}. Use "manage users" first.</div>
    `;
    tbDualHedgeBody.querySelector("#dhBack").addEventListener("click", () => { dhAddState = null; loadDualHedgeList(); });
    return;
  }

  const userOptions = readyUsers.map(u => `<option value="${u.name}">${u.name}</option>`).join("");

  tbDualHedgeBody.innerHTML = `
    <button class="tb-back-link" id="dhBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Underlying: <b>${dhAddState.underlying}</b></div>
    <div class="tb-form-row"><div class="tb-form-label">Strategy</div><select id="dhStrategy"><option value="DUAL">Dual hedge (band-following)</option><option value="BIAS">Bias hedge (daily DSB core + band hedge)</option><option value="REALIZE">Realize &amp; re-open (profit lock, NRML carry)</option><option value="PRICE_MA">Base-loss hedge (NRML bases + MIS hedge while a base is losing)</option></select></div>
    <div class="tb-form-hint" id="dhStrategyHint" style="margin-bottom:8px"></div>

    <div class="tb-form-row"><div class="tb-form-label">LONG account</div><select id="dhLongUser">${userOptions}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">SHORT account (must differ from LONG)</div><select id="dhShortUser">${userOptions}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Lots per leg (default 1)</div><input type="number" id="dhLots" min="1" step="1" value="1"></div>
    <div id="dhBiasOnly" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">When the daily signal flips</div><select id="dhFlip"><option value="true" selected>Flip \u2014 close core + hedge, re-open the core on the new side</option><option value="false">Hold the core (no flip)</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core account (takes the daily DSB trade)</div><select id="dhCoreAcct"><option value="AUTO">Auto \u2014 green: LONG acct, red: SHORT acct</option><option value="LONG">LONG account (either side)</option><option value="SHORT">SHORT account (either side)</option></select></div>
      <div class="tb-form-hint">The other account is always the hedge account. Signals are read from the core account's contract.</div>
      <div class="tb-form-row"><div class="tb-form-label">LONG account contract</div><select id="dhLongContract">${contractOpts}</select></div>
      <div class="tb-form-row"><div class="tb-form-label">SHORT account contract</div><select id="dhShortContract">${contractOpts}</select></div>
      <div class="tb-form-hint">Signals (daily DSB, hedge band) are read from the LONG account's contract; each account trades its own contract.</div>
      <div class="tb-form-row"><div class="tb-form-label">Core signal (daily)</div><select id="dhCoreSignal"><option value="DAILY_DSB" selected>Daily Dynamic Step Band on daily HA candles</option><option value="DAILY_HA">Previous daily HA candle colour</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge band candles</div><select id="dhBandHa"><option value="true" selected>Heikin-Ashi candles</option><option value="false">Raw candles</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core at EOD</div><select id="dhCoreEod"><option value="CARRY" selected>Carry overnight (NRML)</option><option value="CLOSE_MIS">Close at EOD (MIS)</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge unwind</div><select id="dhUnwind"><option value="BAND_FLIP">Band (DSB) favourable to the core closes the hedge</option><option value="EOD_ONLY">Hold the hedge to EOD</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Dynamic Band timeframe (hedge)</div><select id="dhBandTf"><option value="5m">5m</option><option value="15m">15m</option><option value="30m">30m</option><option value="1h" selected>1h</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core entry time IST (previous daily HA candle decides, once a day)</div><input type="time" id="dhEntryTime" value="10:00"></div>
    </div>
    <div id="dhPmaOnly" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">Base entry time IST</div><input type="time" id="dhPmaBase" value="09:15"></div>
      <div class="tb-form-row"><div class="tb-form-label">EOD close time IST (default 23:15)</div><input type="time" id="dhPmaEod" value="23:15"></div>
      <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="dhPmaCarry" checked><span>Carry overnight</span></label></div>
      <div class="tb-form-row"><div class="tb-form-label">Lock step (points; 0 = off)</div><input type="number" id="dhPmaLock" min="0" step="5" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock giveback (points)</div><input type="number" id="dhPmaLockGb" min="0" step="any" value="1"></div>
    <div class="tb-form-row"><div class="tb-form-label">Band (points)</div><input type="number" id="dhPmaBand" min="0" step="any" value="0"></div>
      <div class="tb-form-row"><div class="tb-form-label">Smoothing (samples)</div><input type="number" id="dhPmaSmooth" min="1" step="1" value="1"></div>
      <div class="tb-form-row"><div class="tb-form-label">Check interval (minutes)</div><input type="number" id="dhPmaCheck" min="1" max="60" step="1" value="1"></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge contract</div><select id="dhPmaHedgeContract"><option value="SAME" selected>Same contract as the base</option><option value="NEXT">Next month</option></select></div>
    </div>
    <div id="dhRealizeOnly" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">Realize when a leg's profit exceeds \u20b9 (default 3000) \u2014 the leg is closed, then the same side is opened again</div><input type="number" id="dhRealizeRupees" min="1" step="1" value="3000"></div>
      <div class="tb-form-row"><div class="tb-form-label">Losing-leg alert at \u20b9 down (blank = off) \u2014 Telegram "add funds" alert; the losing leg is never closed by the engine</div><input type="number" id="dhLossAlert" min="1" step="1"></div>
    </div>
    <div id="dhDualOnly">
    <div class="tb-form-row"><div class="tb-form-label">Stop type</div><select id="dhSlMode"><option value="RUPEES">Rupees (loss on the leg)</option><option value="ATR">ATR multiple from entry</option></select></div>
    <div id="dhAtrRows" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">ATR stop multiplier (blank = default)</div><input type="number" id="dhAtrMult" min="0" step="any" placeholder="Default"></div>
      <div class="tb-form-row"><div class="tb-form-label">ATR timeframe</div><select id="dhAtrTf"><option>5m</option><option>15m</option><option>30m</option><option selected>1h</option></select></div>
      <div class="tb-form-hint">A flipped leg exits once price moves this many ATRs against its entry (ATR taken at entry, fixed after). The rupee figure below is then only a backstop while ATR isn't available yet.</div>
    </div>
    <div class="tb-form-row"><div class="tb-form-label" id="dhMaxLossLabel">Stop: exit a flipped leg when loss exceeds \u20b9 (default 3000)</div><input type="number" id="dhMaxLoss" min="1" step="1" value="3000"></div>
    <div class="tb-form-row"><div class="tb-form-label">Take profit: exit a flipped leg when profit exceeds \u20b9 (default 3000)</div><input type="number" id="dhTakeProfit" min="1" step="1" value="3000"></div>
    </div>
    <div class="tb-form-row" style="display:${lm.lotMultRequired ? "" : "none"}">
      <div class="tb-form-label">lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span>, no context.js override on file for ${dhAddState.underlying}. Real contract multiplier, not broker lot_size.</div>
      <input type="number" id="dhLotMult" min="1" step="any">
    </div>
    <div class="tb-form-row" id="dhSingleContract"><div class="tb-form-label">Contract (both accounts)</div><select id="dhContract">${contractOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Band step override (blank = engine default)</div><input type="number" id="dhBandStep" min="0" step="any"></div>
    <div class="tb-form-row" id="dhBandStep2Row"><div class="tb-form-label">DSB 2 step (DUAL only): when set, both DSBs must agree before a leg enters or flips, so fewer false trades (blank = single DSB, as before)</div><input type="number" id="dhBandStep2" min="0" step="any"></div>
    <div id="dhDualOnly2">
    <div class="tb-form-row"><div class="tb-form-label">Range bar size in price points (blank = same as the band step)</div><input type="number" id="dhRangeSize" min="0" step="any"></div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="dhGap"><span>Gap capture \u2014 every order is NRML (one order for day and overnight); the algo can enter at any time</span></label>
    </div>
    </div>
    <div class="tb-form-row">
      <label class="tb-form-row-inline"><input type="checkbox" id="dhLive"><span>Go LIVE (real orders on BOTH accounts) \u2014 unchecked = paper</span></label>
    </div>
    <div id="dhAddErrBox"></div>
    <button class="tb-submit-btn" id="dhAddSubmit">Start dual hedge</button>
  `;

  const dhEdit = dhAddState && dhAddState.mode === "edit" ? dhAddState.edit : null;
  tbDualHedgeBody.querySelector("#dhBack").addEventListener("click", () => { if (dhEdit) { dhAddState = null; loadDualHedgeList(); } else renderDualHedgeAddUnderlyingPicker(); });
  const dhHints = {
    DUAL: "LONG account enters LONG only, SHORT account enters SHORT only \u2014 both carry overnight, SL only arms after that leg's own first adverse flip.",
    REALIZE: "LONG on the long account + SHORT on the short account, NRML. When a leg's profit passes the set value it is closed (realized) and the same position is opened again for overnight carry. The losing leg is left alone \u2014 add funds to that account yourself (optional Telegram alert).",
    PRICE_MA: "",
    BIAS: "The daily Dynamic Step Band (on daily HA candles) or the previous daily HA candle sets the core (green = LONG account, red = SHORT account). The OTHER account hedges when the Dynamic Band (default 1h HA is your pick below) turns against the core. The core is carried overnight (NRML) or closed at EOD (MIS) \u2014 your choice. No gap capture.",
  };
  const dhSyncStrategy = async () => {
    let st = tbDualHedgeBody.querySelector("#dhStrategy").value;
    if (st === "PRICE_MA" && !(await coreHas("priceMa"))) { tbDualHedgeBody.querySelector("#dhStrategy").value = "DUAL"; st = "DUAL"; underDev(tbDualHedgeBody); }
    tbDualHedgeBody.querySelector("#dhStrategyHint").textContent = dhHints[st];
    tbDualHedgeBody.querySelector("#dhDualOnly").style.display = st === "DUAL" ? "" : "none";
    tbDualHedgeBody.querySelector("#dhDualOnly2").style.display = st === "DUAL" ? "" : "none";
    tbDualHedgeBody.querySelector("#dhRealizeOnly").style.display = st === "REALIZE" ? "" : "none";
    const pmaSel = st === "PRICE_MA";
    tbDualHedgeBody.querySelector("#dhPmaOnly").style.display = pmaSel ? "" : "none";
    tbDualHedgeBody.querySelector("#dhBandStep2Row").style.display = pmaSel ? "none" : "";
    const bsRow = tbDualHedgeBody.querySelector("#dhBandStep")?.closest(".tb-form-row");
    if (bsRow) bsRow.style.display = (st === "REALIZE" || st === "PRICE_MA") ? "none" : "";
    tbDualHedgeBody.querySelector("#dhBiasOnly").style.display = st === "BIAS" ? "" : "none";
    tbDualHedgeBody.querySelector("#dhSingleContract").style.display = st === "BIAS" ? "none" : "";
    tbDualHedgeBody.querySelector("#dhSubmitLabelHolder")?.remove();
    tbDualHedgeBody.querySelector("#dhAddSubmit").textContent = dhSubmitLabel();
  };
  tbDualHedgeBody.querySelector("#dhStrategy").addEventListener("change", dhSyncStrategy);
  coreHas("priceMa").then(ok => { const o = tbDualHedgeBody.querySelector('#dhStrategy option[value="PRICE_MA"]'); if (!ok && o) o.textContent = "Advanced hedge (coming soon)"; });
  dhSyncStrategy();
  const dhSyncSl = () => {
    const atrMode = tbDualHedgeBody.querySelector("#dhSlMode").value === "ATR";
    tbDualHedgeBody.querySelector("#dhAtrRows").style.display = atrMode ? "" : "none";
    tbDualHedgeBody.querySelector("#dhMaxLossLabel").textContent = atrMode
      ? "Rupee backstop, used only while ATR isn't available yet (\u20b9, default 3000)"
      : "Stop: exit a flipped leg when loss exceeds \u20b9 (default 3000)";
  };
  tbDualHedgeBody.querySelector("#dhSlMode").addEventListener("change", dhSyncSl);
  dhSyncSl();
  if (dhEdit) {   // EDIT: prefill every field from the running deployment; strategy / underlying stay fixed
    const Q = id => tbDualHedgeBody.querySelector(id);
    const set = (id, v) => { const el = Q(id); if (el && v !== undefined && v !== null && v !== "") el.value = v; };
    set("#dhStrategy", dhEdit.strategy); Q("#dhStrategy").disabled = true; dhSyncStrategy();
    set("#dhLongUser", dhEdit.longUser); set("#dhShortUser", dhEdit.shortUser); set("#dhLots", dhEdit.lots); set("#dhLotMult", dhEdit.lotMult);
    set("#dhContract", dhEdit.contractSymbol); set("#dhLongContract", dhEdit.longContract); set("#dhShortContract", dhEdit.shortContract);
    set("#dhSlMode", dhEdit.slMode); dhSyncSl(); set("#dhAtrMult", dhEdit.slMode === "ATR" ? dhEdit.atrSlMult : ""); set("#dhAtrTf", dhEdit.atrTimeframe);
    set("#dhMaxLoss", dhEdit.maxLoss); set("#dhTakeProfit", dhEdit.takeProfit); set("#dhRangeSize", dhEdit.rangeSize); set("#dhBandStep", dhEdit.bandStep); set("#dhBandStep2", dhEdit.bandStep2);
    set("#dhRealizeRupees", dhEdit.realizeRupees); set("#dhLossAlert", dhEdit.lossAlertRupees);
    set("#dhCoreAcct", dhEdit.coreAccount); set("#dhFlip", dhEdit.flipCore === undefined ? "" : String(dhEdit.flipCore)); set("#dhCoreSignal", dhEdit.coreSignal);
    set("#dhBandHa", dhEdit.bandHa === undefined ? "" : String(dhEdit.bandHa)); set("#dhCoreEod", dhEdit.coreEod); set("#dhUnwind", dhEdit.unwindMode); set("#dhBandTf", dhEdit.bandTimeframe); set("#dhEntryTime", dhEdit.entryTime);
    Q("#dhGap").checked = !!dhEdit.gapCapture; Q("#dhLive").checked = !!dhEdit.live;
    if (dhEdit.strategy === "PRICE_MA") {
      set("#dhPmaBase", dhEdit.baseTime); set("#dhPmaEod", dhEdit.eodTime); set("#dhPmaBand", dhEdit.pnlBand); set("#dhPmaLock", dhEdit.lockStep); set("#dhPmaLockGb", dhEdit.lockGiveback); set("#dhPmaSmooth", dhEdit.pnlSmooth); set("#dhPmaCheck", dhEdit.checkMin);
      Q("#dhPmaCarry").checked = dhEdit.carry !== false;
      const hc = Q("#dhPmaHedgeContract");
      if (dhEdit.hedgeContract && ![...hc.options].some(o => o.value === dhEdit.hedgeContract)) hc.insertAdjacentHTML("beforeend", `<option value="${escHtml(dhEdit.hedgeContract)}">${escHtml(dhEdit.hedgeContract)}</option>`);
      set("#dhPmaHedgeContract", dhEdit.hedgeContract);
    }
    Q(".tb-form-hint").insertAdjacentHTML("beforeend", ` \u00b7 editing <b>${escHtml(dhEdit.name)}</b> \u2014 saving restarts this engine with the new settings (carried positions are recovered)`);
  }

  tbDualHedgeBody.querySelector("#dhAddSubmit").addEventListener("click", async () => {
    const errBox = tbDualHedgeBody.querySelector("#dhAddErrBox");
    const longUser  = tbDualHedgeBody.querySelector("#dhLongUser").value;
    const shortUser = tbDualHedgeBody.querySelector("#dhShortUser").value;
    if (longUser === shortUser) {
      errBox.innerHTML = `<div class="tb-err-box">LONG and SHORT must be different accounts</div>`;
      return;
    }
    const live = tbDualHedgeBody.querySelector("#dhLive").checked;
    let confirmLive;
    if (live) {
      confirmLive = prompt('This starts REAL orders on BOTH accounts. Type "LIVE" to confirm:');
      if (confirmLive !== "LIVE") { errBox.innerHTML = `<div class="tb-err-box">Not confirmed \u2014 not started</div>`; return; }
    }
    if (dhEdit && !confirm(`Save changes to ${dhEdit.name}? This restarts the engine with the new settings.`)) return;
    const body = {
      underlying: dhAddState.underlying, longUser, shortUser,
      lots: tbDualHedgeBody.querySelector("#dhLots").value || 1,
      maxLossRupees: tbDualHedgeBody.querySelector("#dhMaxLoss").value || 3000,
      slMode: tbDualHedgeBody.querySelector("#dhSlMode").value,
      atrSlMult: tbDualHedgeBody.querySelector("#dhAtrMult").value || undefined,
      atrTimeframe: tbDualHedgeBody.querySelector("#dhAtrTf").value,
      takeProfitRupees: tbDualHedgeBody.querySelector("#dhTakeProfit").value || 3000,
      rangeSize: tbDualHedgeBody.querySelector("#dhRangeSize")?.value || undefined,
      lotMultOverride: tbDualHedgeBody.querySelector("#dhLotMult")?.value || undefined,
      bandStepOverride: tbDualHedgeBody.querySelector("#dhBandStep")?.value || undefined,
      bandStep2Override: tbDualHedgeBody.querySelector("#dhStrategy").value === "DUAL" ? (tbDualHedgeBody.querySelector("#dhBandStep2")?.value || undefined) : undefined,
      contractSymbol: tbDualHedgeBody.querySelector("#dhStrategy").value !== "BIAS" ? (tbDualHedgeBody.querySelector("#dhContract").value || undefined) : undefined,
      longContract: tbDualHedgeBody.querySelector("#dhStrategy").value === "BIAS" ? (tbDualHedgeBody.querySelector("#dhLongContract").value || undefined) : undefined,
      shortContract: tbDualHedgeBody.querySelector("#dhStrategy").value === "BIAS" ? (tbDualHedgeBody.querySelector("#dhShortContract").value || undefined) : undefined,
      live, confirmLive, editName: dhEdit ? dhEdit.name : undefined,
      strategy: tbDualHedgeBody.querySelector("#dhStrategy").value,
      unwindMode: tbDualHedgeBody.querySelector("#dhUnwind").value,
      bandTimeframe: tbDualHedgeBody.querySelector("#dhBandTf").value,
      coreAccount: tbDualHedgeBody.querySelector("#dhCoreAcct").value,
      flipCore: tbDualHedgeBody.querySelector("#dhFlip").value === "true",
      coreSignal: tbDualHedgeBody.querySelector("#dhCoreSignal").value,
      bandHa: tbDualHedgeBody.querySelector("#dhBandHa").value === "true",
      coreEod: tbDualHedgeBody.querySelector("#dhCoreEod").value,
      entryTime: tbDualHedgeBody.querySelector("#dhEntryTime").value || "10:00",
      realizeRupees: tbDualHedgeBody.querySelector("#dhRealizeRupees").value || undefined,
      lossAlertRupees: tbDualHedgeBody.querySelector("#dhLossAlert").value || undefined,
      gapCapture: tbDualHedgeBody.querySelector("#dhStrategy").value === "DUAL" && tbDualHedgeBody.querySelector("#dhGap").checked,
      gcEntry: "23:20", gcExit: "23:25",
      baseTime: tbDualHedgeBody.querySelector("#dhPmaBase").value || "09:15", eodTime: tbDualHedgeBody.querySelector("#dhPmaEod").value || undefined,
      carry: tbDualHedgeBody.querySelector("#dhPmaCarry").checked, lockStep: tbDualHedgeBody.querySelector("#dhPmaLock").value || 0, lockGiveback: tbDualHedgeBody.querySelector("#dhPmaLockGb").value || 1, pnlBand: tbDualHedgeBody.querySelector("#dhPmaBand").value || 0, pnlSmooth: tbDualHedgeBody.querySelector("#dhPmaSmooth").value || 1, checkMin: tbDualHedgeBody.querySelector("#dhPmaCheck").value || 1, hedgeContract: tbDualHedgeBody.querySelector("#dhPmaHedgeContract").value,
          };
    const btn = tbDualHedgeBody.querySelector("#dhAddSubmit");
    btn.disabled = true; btn.textContent = "Starting...";
    try {
      const res = await fetch("/api/toolbox/dualhedge", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed to start")}</div>`;
        btn.disabled = false; btn.textContent = dhSubmitLabel();
        return;
      }
      dhAddState = null;
      loadDualHedgeList();
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
      btn.disabled = false; btn.textContent = dhSubmitLabel();
    }
  });
}


// ─── Hedge pair backtest — POST /api/toolbox/hedgepairs/backtest (backtestHedgePair.js).
async function renderHedgePairBacktestForm() {
  const [coreOpts, hedgeOpts] = await Promise.all([hpContractOptions(hpAddState.core), hpContractOptions(hpAddState.hedge)]);
  const [coreLm, hedgeLm] = await Promise.all([
    (await fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(hpAddState.core)}`)).json().catch(() => ({})),
    (await fetch(`/api/toolbox/hedgepairs/lotmult/${encodeURIComponent(hpAddState.hedge)}`)).json().catch(() => ({})),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const B = tbHedgePairsBody;
  B.innerHTML = `
    <button class="tb-back-link" id="hbBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Backtest \u2014 core <b>${escHtml(hpAddState.core)}</b> (side from daily DSB, carried) \u00b7 hedge <b>${escHtml(hpAddState.hedge)}</b> (1h HA Dynamic Step Band)</div>
    <div class="tb-form-row"><div class="tb-form-label">Core contract</div><select id="hbCoreSym">${coreOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge contract</div><select id="hbHedgeSym">${hedgeOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Core lots</div><input type="number" id="hbCoreLots" min="1" value="1"></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge lots (5:1 default)</div><input type="number" id="hbHedgeLots" min="1" value="5"></div>
    <div class="tb-form-row" style="display:${coreLm.lotMultRequired ? "" : "none"}"><div class="tb-form-label">core lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span></div><input type="number" id="hbCoreLotMult" min="1" step="any"></div>
    <div class="tb-form-row" style="display:${hedgeLm.lotMultRequired ? "" : "none"}"><div class="tb-form-label">hedge lot multiplier \u2014 REQUIRED <span class="req-star" title="required">*</span></div><input type="number" id="hbHedgeLotMult" min="1" step="any"></div>
    <div class="tb-form-row"><div class="tb-form-label">Unwind mode</div><select id="hbUnwind"><option value="HA_FLIP">HA_FLIP \u2014 hedge closes when the 1h HA band flips back</option><option value="EOD_ONLY">EOD_ONLY \u2014 hold to EOD</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">Core at EOD</div><select id="hbCarry"><option value="true">Carry overnight (NRML)</option><option value="false">Close at EOD (MIS)</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">From</div><input type="date" id="hbFrom"></div>
    <div class="tb-form-row"><div class="tb-form-label">To</div><input type="date" id="hbTo" value="${today}"></div>
    <div id="hbErrBox"></div>
    <button class="tb-submit-btn" id="hbSubmit">Run backtest</button>
    <div id="hbResult"></div>`;
  const q = id => B.querySelector(id);
  q("#hbBack").addEventListener("click", renderHedgePairAddHedgePicker);
  q("#hbSubmit").addEventListener("click", async () => {
    q("#hbErrBox").innerHTML = ""; q("#hbResult").innerHTML = "";
    if (!q("#hbFrom").value || !q("#hbTo").value) { q("#hbErrBox").innerHTML = `<div class="tb-err-box">Pick a from and to date</div>`; return; }
    const btn = q("#hbSubmit"); btn.disabled = true; btn.textContent = "Running...";
    try {
      const res = await fetch("/api/toolbox/hedgepairs/backtest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        coreUnderlying: hpAddState.core, hedgeUnderlying: hpAddState.hedge,
        coreLots: q("#hbCoreLots").value || 1, hedgeLots: q("#hbHedgeLots").value || 5,
        coreLotMultOverride: q("#hbCoreLotMult").value || undefined, hedgeLotMultOverride: q("#hbHedgeLotMult").value || undefined,
        unwindMode: q("#hbUnwind").value, carryOvernight: q("#hbCarry").value === "true", coreSymbol: q("#hbCoreSym").value || undefined, hedgeSymbol: q("#hbHedgeSym").value || undefined, from: q("#hbFrom").value, to: q("#hbTo").value,
      }) });
      const data = await res.json();
      if (!res.ok) q("#hbErrBox").innerHTML = `<div class="tb-err-box">${escHtml(data.error || "backtest failed")}</div>`;
      else {
        const m = data.summary || {};
        const row = (l, x) => x ? `<tr><td>${l}</td><td>${x.trades}</td><td>${(x.winRate * 100).toFixed(1)}%</td><td>${Number(x.netPnL).toFixed(2)}</td></tr>` : "";
        q("#hbResult").innerHTML = `
          <table class="tb-table" style="width:100%;margin-top:10px"><tr><th></th><th>Trades</th><th>Win</th><th>Net \u20b9</th></tr>
          ${row("Combined", m.combined)}${row("Core " + escHtml(data.core?.symbol || ""), m.core)}${row("Hedge " + escHtml(data.hedge?.symbol || ""), m.hedge)}</table>
          <div style="margin:8px 0"><a href="${data.reportUrl}" target="_blank">Open report</a> \u00b7 <a href="${data.jsonUrl}" target="_blank">JSON</a> \u00b7 <a href="#" id="hbLogToggle">Show log</a></div>
          <pre id="hbLogBody" style="display:none;max-height:300px;overflow:auto">${escHtml((data.logLines || []).join("\n"))}</pre>`;
        const t = q("#hbLogToggle"), lb = q("#hbLogBody");
        t.addEventListener("click", e => { e.preventDefault(); const o = lb.style.display === "none"; lb.style.display = o ? "" : "none"; t.textContent = o ? "Hide log" : "Show log"; });
      }
    } catch (err) { q("#hbErrBox").innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`; }
    btn.disabled = false; btn.textContent = "Run backtest";
  });
}

// ─── Backtest sub-view — POST /api/toolbox/dualhedge/backtest (backtestDualHedge.js).
async function renderDualHedgeBacktestForm() {
  const contractOpts = await hpContractOptions(dhAddState.underlying);
  const today = new Date().toISOString().slice(0, 10);
  tbDualHedgeBody.innerHTML = `
    <button class="tb-back-link" id="dbBack">\u2039 back</button>
    <div class="tb-form-hint" style="margin:8px 0">Backtest \u2014 <b>${escHtml(dhAddState.underlying)}</b> (market data only, no accounts needed)</div>
    <div class="tb-form-row"><div class="tb-form-label">Strategy</div><select id="dbStrategy"><option value="DUAL">Dual hedge (band-following)</option><option value="BIAS">Bias hedge (daily DSB core + band hedge)</option><option value="REALIZE">Realize &amp; re-open (profit lock, NRML carry)</option><option value="PRICE_MA">Base-loss hedge (NRML bases + MIS hedge while a base is losing)</option></select></div>
    <div class="tb-form-row"><div class="tb-form-label">Lots per leg</div><input type="number" id="dbLots" min="1" step="1" value="1"></div>
    <div class="tb-form-row"><div class="tb-form-label">lot multiplier (blank = context.js override)</div><input type="number" id="dbLotMult" min="0" step="any"></div>
    <div class="tb-form-row" id="dbSingleContract"><div class="tb-form-label">Contract (both accounts)</div><select id="dbContract">${contractOpts}</select></div>
    <div class="tb-form-row"><div class="tb-form-label">Band step override (blank = engine default)</div><input type="number" id="dbBandStep" min="0" step="any"></div>
    <div id="dbRealize" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">Realize when a leg's profit exceeds \u20b9 (the leg is closed, then the same side is re-opened)</div><input type="number" id="dbRealizeRupees" min="1" step="1" value="3000"></div>
      <div class="tb-form-row"><div class="tb-form-label">Losing-leg alert at \u20b9 down (blank = off; counted in the report, nothing is closed)</div><input type="number" id="dbLossAlert" min="1" step="1"></div>
    </div>
    <div id="dbPma" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">Base entry time IST</div><input type="time" id="dbPmaBase" value="09:15"></div>
      <div class="tb-form-row"><div class="tb-form-label">EOD close time IST (default 23:15)</div><input type="time" id="dbPmaEod" value="23:15"></div>
      <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="dbPmaCarry" checked><span>Carry overnight: NRML bases held constant (long in the long account, short in the short account, never closed by the engine); the hedge is MIS and is closed at EOD. Unchecked = day mode (MIS bases + NRML hedge, all flat at EOD)</span></label></div>
    <div class="tb-form-row"><div class="tb-form-label">Hedge profit lock — step in points (0 = off; 5, 10, 15 …): reaching +step locks +step minus the giveback, +2×step locks +2×step minus the giveback; the hedge closes when it falls back to the floor</div><input type="number" id="dbPmaLock" min="0" step="5" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">Lock giveback in points (default 1: step 5 → reached +5 locks +4)</div><input type="number" id="dbPmaLockGb" min="0" step="any" value="1"></div>
      <div class="tb-form-row"><div class="tb-form-label">Loss band in points (0 = hedge when base P&amp;L &lt; 0)</div><input type="number" id="dbPmaBand" min="0" step="any" value="0"></div>
      <div class="tb-form-row"><div class="tb-form-label">Smoothing (last N samples (one per check); 1 = raw)</div><input type="number" id="dbPmaSmooth" min="1" step="1" value="1"></div>
      <div class="tb-form-row"><div class="tb-form-label">Check hedge every N minutes (1 = every minute; 5 = at :00, :05 …)</div><input type="number" id="dbPmaCheck" min="1" max="60" step="1" value="1"></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge contract (Next month = the hedges trade the next expiry's own candles, so the spread/basis between the two months shows up in P&amp;L)</div><select id="dbPmaHedgeContract"><option value="SAME" selected>Same contract as the base</option><option value="NEXT">Next month</option></select></div>
    </div>
    <div id="dbDual">
      <div class="tb-form-row"><div class="tb-form-label">Signal</div><select id="dbSignal"><option value="RANGE" selected>Range bars + Dynamic Step Band (live engine)</option><option value="HA_DSB">Heikin-Ashi + Dynamic Step Band</option><option value="HA">Heikin-Ashi colour only</option></select></div>
      <div class="tb-form-row" id="dbHaRow" style="display:none"><div class="tb-form-label">HA timeframe</div><select id="dbHaTf"><option>5m</option><option>15m</option><option>30m</option><option selected>1h</option><option>1d</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Stop type</div><select id="dbSlMode"><option value="RUPEES">Rupees (loss on the leg)</option><option value="ATR">ATR multiple from entry</option></select></div>
      <div id="dbAtrRows" style="display:none">
        <div class="tb-form-row"><div class="tb-form-label">ATR stop multiplier (blank = default)</div><input type="number" id="dbAtrMult" min="0" step="any" placeholder="Default"></div>
        <div class="tb-form-row"><div class="tb-form-label">ATR timeframe</div><select id="dbAtrTf"><option>5m</option><option>15m</option><option>30m</option><option selected>1h</option></select></div>
      </div>
      <div class="tb-form-row"><div class="tb-form-label" id="dbMaxLossLabel">Stop \u20b9</div><input type="number" id="dbMaxLoss" min="1" value="3000"></div>
      <div class="tb-form-row"><div class="tb-form-label">Take profit \u20b9</div><input type="number" id="dbTakeProfit" min="1" value="3000"></div>
      <div class="tb-form-row">
        <label class="tb-form-row-inline"><input type="checkbox" id="dbGap"><span>Gap capture \u2014 every order is NRML (one order for day and overnight); the algo can enter at any time</span></label>
      </div>
    </div>
    <div id="dbBias" style="display:none">
      <div class="tb-form-row"><div class="tb-form-label">When the daily signal flips</div><select id="dbFlip"><option value="true" selected>Flip \u2014 close core + hedge, re-open the core on the new side</option><option value="false">Hold the core (no flip)</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core account (takes the daily DSB trade)</div><select id="dbCoreAcct"><option value="AUTO">Auto \u2014 green: LONG acct, red: SHORT acct</option><option value="LONG">LONG account (either side)</option><option value="SHORT">SHORT account (either side)</option></select></div>
      <div class="tb-form-hint">The other account is always the hedge account. Signals are read from the core account's contract.</div>
      <div class="tb-form-row"><div class="tb-form-label">LONG account contract</div><select id="dbLongContract">${contractOpts}</select></div>
      <div class="tb-form-row"><div class="tb-form-label">SHORT account contract</div><select id="dbShortContract">${contractOpts}</select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core signal (daily)</div><select id="dbCoreSignal"><option value="DAILY_DSB" selected>Daily Dynamic Step Band on daily HA candles</option><option value="DAILY_HA">Previous daily HA candle colour</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge band candles</div><select id="dbBandHa"><option value="true" selected>Heikin-Ashi candles</option><option value="false">Raw candles</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core at EOD</div><select id="dbCoreEod"><option value="CARRY" selected>Carry overnight (NRML)</option><option value="CLOSE_MIS">Close at EOD (MIS)</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Hedge unwind</div><select id="dbUnwind"><option value="BAND_FLIP">Band (DSB) favourable to the core closes the hedge</option><option value="EOD_ONLY">Hold to EOD</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Dynamic Band timeframe (hedge)</div><select id="dbBandTf"><option>5m</option><option>15m</option><option>30m</option><option selected>1h</option></select></div>
      <div class="tb-form-row"><div class="tb-form-label">Core entry time IST</div><input type="time" id="dbEntryTime" value="10:00"></div>
    </div>
    <div class="tb-form-row"><div class="tb-form-label">Slippage per order (price points)</div><input type="number" id="dbSlip" min="0" step="any" value="0"></div>
    <div class="tb-form-row"><div class="tb-form-label">From</div><input type="date" id="dbFrom"></div>
    <div class="tb-form-row"><div class="tb-form-label">To</div><input type="date" id="dbTo" value="${today}"></div>
    <div id="dbErrBox"></div>
    <button class="tb-submit-btn" id="dbSubmit">Run backtest</button>
    <div id="dbResult"></div>
  `;
  const q = id => tbDualHedgeBody.querySelector(id);
  q("#dbBack").addEventListener("click", () => { dhAddState = null; loadDualHedgeList(); });
  const sync = () => {
    const st = q("#dbStrategy").value, bias = st === "BIAS", realize = st === "REALIZE", pma = st === "PRICE_MA";
    q("#dbPma").style.display = pma ? "" : "none";
    q("#dbRealize").style.display = realize ? "" : "none";
    const bsRow = q("#dbBandStep").closest(".tb-form-row"); if (bsRow) bsRow.style.display = realize || pma ? "none" : "";
    q("#dbDual").style.display = bias || realize || pma ? "none" : "";
    q("#dbBias").style.display = bias ? "" : "none";
    q("#dbSingleContract").style.display = bias ? "none" : "";
    q("#dbHaRow").style.display = !bias && !realize && !pma && q("#dbSignal").value !== "RANGE" ? "" : "none";
    const atrMode = q("#dbSlMode").value === "ATR";
    q("#dbAtrRows").style.display = atrMode ? "" : "none";
    q("#dbMaxLossLabel").textContent = atrMode ? "Rupee backstop while ATR isn't available yet \u20b9" : "Stop \u20b9";
  };
  q("#dbStrategy").addEventListener("change", sync);
  q("#dbSignal").addEventListener("change", sync);
  q("#dbSlMode").addEventListener("change", sync);
  const pf = dhAddState && dhAddState.prefill;
  if (pf) {
    const set = (id, v) => { const el = q(id); if (el && v !== undefined && v !== null && v !== "") el.value = v; };
    set("#dbContract", pf.contractSymbol); set("#dbLongContract", pf.longContract); set("#dbShortContract", pf.shortContract); set("#dbStrategy", pf.strategy); set("#dbLots", pf.lots); set("#dbSlMode", pf.slMode);
    set("#dbAtrMult", pf.slMode === "ATR" ? pf.atrSlMult : ""); set("#dbAtrTf", pf.atrTimeframe);
    set("#dbMaxLoss", pf.maxLoss); set("#dbTakeProfit", pf.takeProfit);
    set("#dbRealizeRupees", pf.realizeRupees); set("#dbLossAlert", pf.lossAlertRupees);
    set("#dbCoreAcct", pf.coreAccount); set("#dbFlip", pf.flipCore === undefined ? "" : String(pf.flipCore)); set("#dbCoreSignal", pf.coreSignal); set("#dbBandHa", pf.bandHa === undefined ? "" : String(pf.bandHa)); set("#dbCoreEod", pf.coreEod); set("#dbUnwind", pf.unwindMode); set("#dbBandTf", pf.bandTimeframe); set("#dbEntryTime", pf.entryTime);
    q("#dbGap").checked = !!pf.gapCapture;
    set("#dbLotMult", pf.lotMult); set("#dbBandStep", pf.bandStep);
    if (pf.strategy === "PRICE_MA") {
      set("#dbPmaBase", pf.baseTime); set("#dbPmaEod", pf.eodTime); set("#dbPmaBand", pf.pnlBand); set("#dbPmaLock", pf.lockStep); set("#dbPmaLockGb", pf.lockGiveback); set("#dbPmaSmooth", pf.pnlSmooth); set("#dbPmaCheck", pf.checkMin);
      q("#dbPmaCarry").checked = pf.carry !== false;
      if (pf.hedgeContract === "SAME" || pf.hedgeContract === "NEXT") set("#dbPmaHedgeContract", pf.hedgeContract);
    }
    const hint = tbDualHedgeBody.querySelector(".tb-form-hint");
    if (hint) hint.insertAdjacentHTML("beforeend", ` \u00b7 prefilled from <b>${escHtml(pf.name)}</b>`);
  }
  sync();
  q("#dbSubmit").addEventListener("click", async () => {
    const errBox = q("#dbErrBox");
    errBox.innerHTML = ""; q("#dbResult").innerHTML = "";
    if (!q("#dbFrom").value || !q("#dbTo").value) { errBox.innerHTML = `<div class="tb-err-box">Pick a from and to date</div>`; return; }
    const body = {
      underlying: dhAddState.underlying, strategy: q("#dbStrategy").value,
      lots: q("#dbLots").value || 1, lotMultOverride: q("#dbLotMult").value || undefined, contractSymbol: q("#dbStrategy").value !== "BIAS" ? (q("#dbContract").value || undefined) : undefined, longContract: q("#dbStrategy").value === "BIAS" ? (q("#dbLongContract").value || undefined) : undefined, shortContract: q("#dbStrategy").value === "BIAS" ? (q("#dbShortContract").value || undefined) : undefined,
      bandStepOverride: q("#dbBandStep").value || undefined, slippagePoints: q("#dbSlip").value || 0,
      from: q("#dbFrom").value, to: q("#dbTo").value,
      signalSource: q("#dbSignal").value, haTimeframe: q("#dbHaTf").value,
      maxLoss: q("#dbMaxLoss").value, takeProfit: q("#dbTakeProfit").value,
      slMode: q("#dbSlMode").value, atrSlMult: q("#dbAtrMult").value || undefined, atrTimeframe: q("#dbAtrTf").value,
      unwindMode: q("#dbUnwind").value, bandTimeframe: q("#dbBandTf").value, entryTime: q("#dbEntryTime").value || "10:00",
      coreAccount: q("#dbCoreAcct").value, flipCore: q("#dbFlip").value === "true", coreSignal: q("#dbCoreSignal").value, bandHa: q("#dbBandHa").value === "true", coreEod: q("#dbCoreEod").value,
      realizeRupees: q("#dbRealizeRupees").value || undefined, lossAlertRupees: q("#dbLossAlert").value || undefined,
      gapCapture: q("#dbStrategy").value === "DUAL" && q("#dbGap").checked,
      gcEntry: "23:20", gcExit: "23:25",
      baseTime: q("#dbPmaBase").value || "09:15", eodTime: q("#dbPmaEod").value || undefined, carry: q("#dbPmaCarry").checked, lockStep: q("#dbPmaLock").value || 0, lockGiveback: q("#dbPmaLockGb").value || 1, pnlBand: q("#dbPmaBand").value || 0, pnlSmooth: q("#dbPmaSmooth").value || 1, checkMin: q("#dbPmaCheck").value || 1, hedgeContract: q("#dbPmaHedgeContract").value,
          };
    const btn = q("#dbSubmit");
    btn.disabled = true; btn.textContent = "Running...";
    try {
      const res = await fetch("/api/toolbox/dualhedge/backtest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) errBox.innerHTML = `<div class="tb-err-box">${escHtml(data.error || "backtest failed")}</div>`;
      else renderDualHedgeBacktestResult(data, body);
    } catch (err) {
      errBox.innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`;
    }
    btn.disabled = false; btn.textContent = "Run backtest";
  });
}

function renderDualHedgeBacktestResult(data, btBody) {
  const m = data.summary || {};
  const num = n => (n === undefined || n === null || Number.isNaN(n)) ? "\u2014" : Number(n).toFixed(2);
  const row = (label, x) => x ? `<tr><td>${label}</td><td>${x.trades}</td><td>${(x.winRate * 100).toFixed(1)}%</td><td>${num(x.netPnL)}</td></tr>` : "";
  const dd = data.mtm ? num(data.mtm.maxDrawdown) : "\u2014";
  tbDualHedgeBody.querySelector("#dbResult").innerHTML = `
    <div class="tb-form-hint" style="margin:10px 0 4px"><b>${escHtml(data.strategy)}</b> \u2014 MTM max drawdown ${dd}</div>
    <table class="tb-table" style="width:100%"><tr><th></th><th>Trades</th><th>Win</th><th>Net \u20b9</th></tr>
      ${row("Combined", m.combined)}${row("LONG acct", m.long)}${row("SHORT acct", m.short)}</table>
    <div style="margin:8px 0"><a href="${data.reportUrl}" target="_blank">Open report</a> \u00b7 <a href="${data.jsonUrl}" target="_blank">JSON</a> \u00b7 <a href="#" id="dbLogToggle">Show log</a></div>
    <pre id="dbLogBody" style="display:none;max-height:300px;overflow:auto">${escHtml((data.logLines || []).join("\n"))}</pre>
    <div id="dbDeploy"></div>`;
  renderDualHedgeBacktestDeploy(btBody);
  const t = tbDualHedgeBody.querySelector("#dbLogToggle"), body = tbDualHedgeBody.querySelector("#dbLogBody");
  t.addEventListener("click", e => { e.preventDefault(); const open = body.style.display === "none"; body.style.display = open ? "" : "none"; t.textContent = open ? "Hide log" : "Show log"; });
}

// Deploy the settings a backtest just used as a real Dual Hedge deployment
// (same POST /api/toolbox/dualhedge the Add form uses). The live engine has no
// HA signal, so for DUAL with an HA signal it deploys range bars + DSB.
async function renderDualHedgeBacktestDeploy(bt) {
  const box = tbDualHedgeBody.querySelector("#dbDeploy");
  if (!box || !bt) return;
  const usersData = await fetch("/api/toolbox/dualhedge/users").then(r => r.json()).catch(() => ({ users: [] }));
  const ready = (usersData.users || []).filter(u => u.hasApiKey && u.hasAccessToken);
  const isBias = bt.strategy === "BIAS";
  const isRealize = bt.strategy === "REALIZE";
  const haSignal = !isBias && !isRealize && bt.signalSource !== "RANGE";
  if (ready.length < 2) {
    box.innerHTML = `<div class="tb-form-hint" style="margin-top:10px">To deploy this you need at least 2 fully-configured accounts (API key + access token) \u2014 currently ${ready.length}. Use "Manage users" first.</div>`;
    return;
  }
  const opts = ready.map(u => `<option value="${escHtml(u.name)}">${escHtml(u.name)}</option>`).join("");
  box.innerHTML = `
    <div style="margin-top:12px;border-top:1px solid rgba(var(--overlay-rgb),.1);padding-top:10px">
      <div class="tb-form-hint"><b>Deploy these settings</b> \u2014 ${escHtml(bt.underlying)}, ${escHtml(bt.strategy)}, ${escHtml(bt.lots)} lot(s) per leg</div>
      ${haSignal ? `<div class="tb-err-box" style="margin:6px 0">Note: the live Dual Hedge engine has no Heikin-Ashi signal. Deploying runs range bars + Dynamic Step Band, which is not what this backtest tested.</div>` : ""}
      <div class="tb-form-row"><div class="tb-form-label">LONG account</div><select id="dbdLong">${opts}</select></div>
      <div class="tb-form-row"><div class="tb-form-label">SHORT account (must differ)</div><select id="dbdShort">${opts}</select></div>
      <div class="tb-form-row"><label class="tb-form-row-inline"><input type="checkbox" id="dbdLive"><span>Go LIVE (real orders on BOTH accounts) \u2014 unchecked = paper</span></label></div>
      <div id="dbdErr"></div>
      <button class="tb-submit-btn" id="dbdBtn">Deploy</button>
    </div>`;
  const dq = id => box.querySelector(id);
  if (ready.length > 1) dq("#dbdShort").selectedIndex = 1;
  dq("#dbdBtn").addEventListener("click", async () => {
    const longUser = dq("#dbdLong").value, shortUser = dq("#dbdShort").value;
    if (longUser === shortUser) { dq("#dbdErr").innerHTML = `<div class="tb-err-box">LONG and SHORT must be different accounts</div>`; return; }
    const live = dq("#dbdLive").checked;
    let confirmLive;
    if (live) {
      confirmLive = prompt('This starts REAL orders on BOTH accounts. Type "LIVE" to confirm:');
      if (confirmLive !== "LIVE") { dq("#dbdErr").innerHTML = `<div class="tb-err-box">Not confirmed \u2014 not started</div>`; return; }
    }
    const body = {
      underlying: bt.underlying, longUser, shortUser, lots: bt.lots || 1,
      strategy: bt.strategy, lotMultOverride: bt.lotMultOverride, bandStepOverride: bt.bandStepOverride,
      maxLossRupees: bt.maxLoss || 3000, takeProfitRupees: bt.takeProfit || 3000,
      slMode: bt.slMode, atrSlMult: bt.atrSlMult, atrTimeframe: bt.atrTimeframe,
      unwindMode: bt.unwindMode, bandTimeframe: bt.bandTimeframe, entryTime: bt.entryTime,
      flipCore: bt.flipCore, coreAccount: bt.coreAccount, coreSignal: bt.coreSignal, bandHa: bt.bandHa, coreEod: bt.coreEod, contractSymbol: bt.contractSymbol, longContract: bt.longContract, shortContract: bt.shortContract,
      realizeRupees: bt.realizeRupees, lossAlertRupees: bt.lossAlertRupees,
      gapCapture: !!bt.gapCapture, gcEntry: bt.gcEntry, gcExit: bt.gcExit, live, confirmLive,
    };
    const btn = dq("#dbdBtn"); btn.disabled = true; btn.textContent = "Deploying...";
    try {
      const res = await fetch("/api/toolbox/dualhedge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { dq("#dbdErr").innerHTML = `<div class="tb-err-box">${escHtml(data.error || "Failed to deploy")}</div>`; btn.disabled = false; btn.textContent = "Deploy"; return; }
      dhAddState = null;
      loadDualHedgeList();
    } catch (err) {
      dq("#dbdErr").innerHTML = `<div class="tb-err-box">${escHtml(err.message)}</div>`; btn.disabled = false; btn.textContent = "Deploy";
    }
  });
}

initAuth();


// ── TALGO-AI trade review tab ────────────────────────────────────────────
function aiEsc(v) { return String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
const AI_GREEN = "var(--green, #3ddc84)", AI_RED = "var(--red, #ff5c5c)", AI_AMBER = "var(--amber, #f5b942)", AI_CYAN = "var(--cyan, #5cd6ff)";
// Escapes the text, then colours signed numbers (green +, red -) and a few verdict words so a review can be skimmed.
function aiTxt(v) {
  return aiEsc(v).replace(/(?<![\w.])([+-]\d+(?:,\d{3})*(?:\.\d+)?)|\b(offset(?:ting)?|protect(?:ed|ion)|froze|limited|timely|promptly|gain(?:ed|s)?|profit(?:able)?|clean|exemplary|efficient)\b|\b(loss(?:es)?|losing|late|flip-?flop(?:ping)?|whipsaw|drawdown|unhedged|exposed|exposure|problem|costly)\b|\b(EOD(?:_FORCE)?|forced|scheduled|carried|overnight)\b/gi,
    (m, num, good, bad, note) => `<span style="color:${num ? (num[0] === "-" ? AI_RED : AI_GREEN) : good ? AI_GREEN : bad ? AI_RED : AI_AMBER}">${m}</span>`);
}
const AI_GOOD_TAGS = new Set(["good_entry", "clean_win", "normal_stop_out", "hedge_timely", "hedge_protected_loss", "clean_cycle"]);
const AI_BAD_TAGS = new Set(["late_entry", "chop_entry", "against_band_context", "revenge_trade", "overtrading", "gave_back_profit", "reversal_whipsaw", "hedge_late", "hedge_gave_back", "whipsaw_cycle", "flipflop_hedging", "hedge_closed_too_early", "unhedged_overnight"]);
function aiReviewHtml(r, pair) {
  const list = arr => arr.length ? `<ul style="margin:4px 0 0 18px;padding:0">${arr.map(x => `<li>${aiTxt(x)}</li>`).join("")}</ul>` : "";
  const lab = (t, c = AI_CYAN) => `<b style="color:${c}">${t}</b>`;
  const gradeCol = { A: AI_GREEN, B: AI_AMBER, C: AI_RED }[r.grade] || "inherit";
  const tagCol = t => AI_GOOD_TAGS.has(t) ? AI_GREEN : AI_BAD_TAGS.has(t) ? AI_RED : AI_AMBER;
  return `<div class="tb-form-hint" style="margin-top:8px;border-top:1px solid rgba(var(--overlay-rgb),.1);padding-top:8px">
    <div><button type="button" class="btn btn-ghost ai-close" style="float:right;padding:2px 10px">Close ✕</button>${lab("AI commentary")} — grade <b style="color:${gradeCol};font-size:1.15em">${aiEsc(r.grade)}</b> (decision quality, not profit)</div>
    <div style="margin-top:4px">${lab(pair ? "Hedge entry:" : "Entry:")} ${aiTxt(r.entry_assessment)}</div>
    ${r.trade_behaviour ? `<div>${lab(pair ? "Pair:" : "Behaviour:")} ${aiTxt(r.trade_behaviour)}</div>` : ""}
    <div>${lab(pair ? "Hedge exit:" : "Exit:")} ${aiTxt(r.exit_assessment)}</div>
    ${(r.evidence || []).length ? `<div style="margin-top:4px">${lab("Evidence")}${list(r.evidence)}</div>` : ""}
    ${(r.limitations || []).length ? `<div style="margin-top:4px">${lab("Limitations", AI_AMBER)}${list(r.limitations)}</div>` : ""}
    ${(r.tags && r.tags.length) ? `<div style="margin-top:4px">${r.tags.map(t => `<span class="mode-pill" style="color:${tagCol(t)};border-color:${tagCol(t)}">${aiEsc(t.replace(/_/g, " "))}</span>`).join(" ")}</div>` : ""}
    <div style="margin-top:4px">${lab("Takeaway:", gradeCol)} ${aiTxt(r.takeaway)}</div></div>`;
}
let aiSummaryDays = 7;   // default window
function aiTable(title, rows, cols) {
  if (!rows || !rows.length) return "";
  return `<div style="min-width:220px;flex:1"><div class="tb-form-hint" style="margin:6px 0 2px"><b>${aiEsc(title)}</b></div><table style="width:100%;font-size:11px;border-collapse:collapse">${rows.map(r => `<tr>${cols.map((c, i) => { const v = r[c]; const col = c === "pnl" ? (v >= 0 ? "var(--green,#3ddc84)" : "var(--red,#ff5c5c)") : "inherit"; return `<td style="padding:1px 6px 1px 0;${i ? "text-align:right;" : ""}color:${col}">${aiEsc(c === "winRate" ? v + "%" : c === "pnl" && v > 0 ? "+" + v : v)}</td>`; }).join("")}</tr>`).join("")}</table></div>`;
}
function aiNarrationHtml(n) {
  const li = a => `<ul style="margin:4px 0 0 18px;padding:0">${a.map(x => `<li>${aiEsc(x)}</li>`).join("")}</ul>`;
  return `<div class="ai-narr" style="margin-top:8px;border-top:1px solid rgba(var(--overlay-rgb),.1);padding-top:8px"><div><button type="button" class="btn btn-ghost ai-close-narr" style="float:right;padding:2px 10px">Close ✕</button><b>AI summary</b> — ${aiEsc(n.headline)}</div>
    <div style="margin-top:4px"><b>Patterns</b><ul style="margin:4px 0 0 18px;padding:0">${n.patterns.map(p => `<li>${aiEsc(p.finding)} <span class="tb-form-hint">(${aiEsc(p.evidence)})</span></li>`).join("")}</ul></div>
    <div style="margin-top:4px"><b>Limiter days:</b> ${aiEsc(n.limiter_assessment)}</div>
    <div style="margin-top:4px"><b>Worth testing</b>${li(n.suggestions)}</div>
    <div style="margin-top:4px"><b>Limitations</b>${li(n.limitations)}</div></div>`;
}
document.addEventListener("click", e => { const b = e.target.closest(".ai-close-narr"); if (b) b.closest(".ai-narr").remove(); });
async function loadAiSummary(days) {
  aiSummaryDays = days;
  const box = document.getElementById("aiSummaryBox"), status = document.getElementById("aiStatus");
  try {
    const st = await (await fetch("/api/ai/status")).json();
    status.textContent = st.autoReview ? `Auto-review on: new closed trades are reviewed within about a minute${st.lastError ? " · last error: " + st.lastError : ""} (set AI_AUTO_REVIEW=0 to turn off).` : "Auto-review off (AI_AUTO_REVIEW=0).";
  } catch { status.textContent = ""; }
  box.innerHTML = `<div class="tb-form-hint">Loading summary...</div>`;
  let data;
  try { data = await (await fetch("/api/ai/summary?days=" + days)).json(); } catch (err) { box.innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`; return; }
  if (data.error) { box.innerHTML = `<div class="tb-err-box">${aiEsc(data.error)}</div>`; return; }
  const s = data.summary, pf = s.profitFactor === null ? "-" : s.profitFactor;
  const ld = s.limiterDays.length ? `<div class="tb-form-hint" style="margin-top:6px"><b>Limiter days:</b> ${s.limiterDays.map(l => `${aiEsc(l.instrument)} ${aiEsc(l.day)} ${l.kind === "LOSING_TRADES_LIMIT" ? "losing-trade limit" : "losing-reversal limit"} (${l.detail ? l.detail.count + "/" + l.detail.max : ""}${l.dayPnl !== null ? ", day P&L " + l.dayPnl : ""})`).join(" · ")}</div>` : "";
  const g = s.aiReviewed.grades, tg = Object.entries(s.aiReviewed.tags).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ");
  box.innerHTML = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <b>Pattern summary</b>
      <select id="aiDays">${[1, 7, 30].map(d => `<option value="${d}" ${d === days ? "selected" : ""}>${d === 1 ? "today / 24h" : "last " + d + " days"}</option>`).join("")}</select>
      <button class="btn btn-ghost" id="aiNarrateBtn">Analyse patterns with AI</button></div>
    <div class="tb-form-hint" style="margin-top:6px">${s.trades} trades · win rate ${s.winRate}% · net ${s.netPnl >= 0 ? "+" : ""}${s.netPnl} · profit factor ${pf} · avg win ${s.avgWin ?? "-"} · avg loss ${s.avgLoss ?? "-"}${s.worstLosingStreakInADay.length > 1 ? ` · worst in-day losing streak ${s.worstLosingStreakInADay.length} (${aiEsc(s.worstLosingStreakInADay.instrument)} ${aiEsc(s.worstLosingStreakInADay.day)})` : ""}${s.excursion.tradesWithData ? ` · ${s.excursion.wentRedAfterBeingGreen} trades went red after being green` : ""}</div>
    <div style="display:flex;gap:16px;flex-wrap:wrap">${aiTable("By instrument", s.byInstrument, ["key", "trades", "winRate", "pnl"])}${aiTable("By exit reason", s.byExitReason, ["key", "trades", "winRate", "pnl"])}${aiTable("By entry hour (IST)", s.byEntryHourIst, ["key", "trades", "winRate", "pnl"])}${aiTable("By side", s.bySide, ["key", "trades", "winRate", "pnl"])}</div>
    ${(g.A + g.B + g.C) ? `<div class="tb-form-hint" style="margin-top:6px">AI grades: A ${g.A} · B ${g.B} · C ${g.C}${tg ? " · " + aiEsc(tg) : ""}</div>` : ""}${ld}
    <div id="aiNarration"></div>`;
  box.querySelector("#aiDays").addEventListener("change", e => loadAiSummary(Number(e.target.value)));
  const nb = box.querySelector("#aiNarrateBtn");
  nb.addEventListener("click", async () => {
    nb.disabled = true; const label = nb.textContent; nb.textContent = "Analysing...";
    const out = box.querySelector("#aiNarration");
    try {
      const res = await fetch("/api/ai/summary/narrate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ days }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Analysis failed");
      out.innerHTML = aiNarrationHtml(j.narration);
    } catch (err) { out.innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`; }
    nb.disabled = false; nb.textContent = label;
  });
}
async function loadAiPairs() {
  const box = document.getElementById("aiPairs");
  if (!box) return;
  let data;
  try { data = await (await fetch("/api/ai/pairs")).json(); } catch { box.innerHTML = ""; return; }
  const pane = document.getElementById("aiPairsPane");
  if (data.error || !data.pairs.length) { box.innerHTML = ""; if (pane) pane.style.display = "none"; return; }
  if (pane) pane.style.display = "";
  const sg = v => (v >= 0 ? "+" : "") + v, col = v => v >= 0 ? "var(--green, #3ddc84)" : "var(--red, #ff5c5c)";
  box.innerHTML = data.pairs.map((t, i) => {
    const f = t.facts, h = f.hedge, b = f.base, w = f.window;
    const when = h.exitTimeIst || "";
    return `<div class="toolbox-row" style="display:block;padding:10px 16px" data-i="${i}">
      <div><b>${aiEsc(f.pairType)}</b> · ${aiEsc(f.account)} · <span style="color:${col(h.pnlRupees)}">${f.isDual ? "trade" : "hedge"} ${sg(h.pnlRupees)}</span>${w ? ` · ${f.isDual ? "both accounts" : "pair net"} <span style="color:${col(w.pairNetDuringHedgeRupees)}">${sg(w.pairNetDuringHedgeRupees)}</span>` : ""}${w && w.twoAccountNetDuringHedgeRupees != null ? ` · two accounts <span style="color:${col(w.twoAccountNetDuringHedgeRupees)}">${sg(w.twoAccountNetDuringHedgeRupees)}</span>` : ""}</div>
      ${f.isDual ? `<div class="tb-form-hint">Opposite (${aiEsc(f.oppositeAccountName)}): ${f.opposite.length ? f.opposite.map(o => `<span style="color:${o.side === "LONG" ? "var(--green, #3ddc84)" : "var(--red, #ff5c5c)"}">${aiEsc(o.side)}</span> @${aiEsc(o.entryPrice)}${o.statusNow === "OPEN" ? " (open)" : ` → ${aiEsc(o.exitPrice)} <span style="color:${col(o.pnlRupees || 0)}">${sg(o.pnlRupees ?? 0)}</span>`}`).join(" · ") : "flat during this trade"}</div>` : b ? `<div class="tb-form-hint">Base ${aiEsc(b.side)} ${aiEsc(b.contract)} @${aiEsc(b.entryPrice)}${b.daysHeldWhenHedgeOpened ? ` (carried ${b.daysHeldWhenHedgeOpened}d)` : ""}${w ? ` · base <span style="color:${col(w.baseP_LAtHedgeOpenPoints)}">${sg(w.baseP_LAtHedgeOpenPoints)}</span> pts at hedge open → <span style="color:${col(w.baseP_LAtHedgeClosePoints)}">${sg(w.baseP_LAtHedgeClosePoints)}</span> at close` : ""}</div>` : `<div class="tb-form-hint">Base trade not found in its journal</div>`}
      ${f.oppositeAccountBase ? `<div class="tb-form-hint">Other account's base: ${aiEsc(f.oppositeAccountBase.side)} ${aiEsc(f.oppositeAccountBase.contract)} @${aiEsc(f.oppositeAccountBase.entryPrice)}${w && w.oppositeBaseMoveDuringHedgeRupees != null ? ` · moved <span style="color:${col(w.oppositeBaseMoveDuringHedgeRupees)}">${sg(w.oppositeBaseMoveDuringHedgeRupees)}</span> over this window` : ""}</div>` : ""}
      <div class="tb-form-hint">${f.isDual ? "Trade" : "Hedge"} ${aiEsc(h.side)} ${aiEsc(h.contract)} ${aiEsc(h.entryPrice)} → ${aiEsc(h.exitPrice)} (${sg(h.points)} pts) · ${h.durationMinutes ?? "?"} min · exit: ${aiEsc(h.exitReason || "")}${f.hedgeExitKind === "EOD_BASE_CARRIED" ? ` <span style="color:var(--amber, #f5b942)">(hedge closed at EOD — base still open, unhedged overnight)</span>` : ""} · ${aiEsc(when)}${w && w.hedgeOffsetOfBaseLossPct != null ? ` · offset ${w.hedgeOffsetOfBaseLossPct}% of base loss` : ""}${f.dayContext && f.dayContext.hedgeCyclesBeforeThisToday ? ` · cycle #${f.dayContext.hedgeCyclesBeforeThisToday + 1} today` : ""}</div>
      <div class="ai-review-slot">${t.review ? aiReviewHtml(t.review, true) : ""}</div>
      ${t.reviewError ? `<div class="tb-form-hint" style="color:var(--red,#ff5c5c)">Last review failed: ${aiEsc(t.reviewError)}</div>` : ""}
      <button class="btn btn-ghost ai-review-btn" style="margin-top:6px">${t.review ? "Re-run review" : "Review this pair"}</button>
    </div>`;
  }).join("");
  box.querySelectorAll(".toolbox-row").forEach(row => {
    const t = data.pairs[Number(row.dataset.i)], btn = row.querySelector(".ai-review-btn"), slot = row.querySelector(".ai-review-slot");
    slot.addEventListener("click", e => {
      if (e.target.closest(".ai-close")) slot.innerHTML = t.review ? `<button type="button" class="btn btn-ghost ai-show" style="margin-top:6px">Show review</button>` : "";
      else if (e.target.closest(".ai-show") && t.review) slot.innerHTML = aiReviewHtml(t.review, true);
    });
    btn.addEventListener("click", async () => {
      btn.disabled = true; const label = btn.textContent; btn.textContent = "Reviewing...";
      try {
        const res = await fetch("/api/ai/review-pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ journal: t.journal, id: t.id, force: !!t.review }) });
        const out = await res.json();
        if (!res.ok) throw new Error(out.error || "Review failed");
        t.review = out.review; slot.innerHTML = aiReviewHtml(out.review, true); btn.textContent = "Re-run review";
      } catch (err) { slot.innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`; btn.textContent = label; }
      btn.disabled = false;
    });
  });
}
async function loadAiTrades() {
  const box = document.getElementById("aiList");
  loadAiPairs();
  box.innerHTML = `<div class="tb-form-hint" style="padding:12px 16px">Loading...</div>`;
  let data;
  try { data = await (await fetch("/api/ai/trades")).json(); }
  catch (err) { box.innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`; return; }
  if (data.error) { box.innerHTML = `<div class="tb-err-box">${aiEsc(data.error)}</div>`; return; }
  if (!data.trades.length) { box.innerHTML = `<div class="empty-state">No closed trades yet.</div>`; return; }
  const keyNote = data.keySet ? "" : `<div class="tb-err-box" style="margin:8px 16px">Gemini API key not set — add GEMINI_API_KEY in Settings to enable reviews.</div>`;
  box.innerHTML = keyNote + data.trades.map((t, i) => {
    const f = t.facts, pnlCol = f.pnlRupees >= 0 ? "var(--green, #3ddc84)" : "var(--red, #ff5c5c)";
    const when = f.exitTime ? new Date(f.exitTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) : "";
    const exc = f.peakPnl !== null ? `peak ${f.peakPnl >= 0 ? "+" : ""}${f.peakPnl} · trough ${f.troughPnl} · ` : "";
    return `<div class="toolbox-row" style="display:block;padding:10px 16px" data-i="${i}">
      <div><b>${aiEsc(f.instrument)}</b> ${aiEsc(f.side)} · ${aiEsc(f.strategy || "")} ${aiEsc(f.timeframe || "")} · <span style="color:${pnlCol}">${f.pnlRupees >= 0 ? "+" : ""}${f.pnlRupees}</span></div>
      <div class="tb-form-hint">${aiEsc(f.entryPrice)} → ${aiEsc(f.exitPrice)} (${f.points >= 0 ? "+" : ""}${f.points} pts) · ${exc}${f.durationMinutes ?? "?"} min · exit: ${aiEsc(f.exitReason || "")} · ${aiEsc(when)}</div>
      ${f.entryContext ? `<div class="tb-form-hint">Entry ${aiEsc(f.entryContext.entryTimeIst)} IST${f.entryContext.priceVsBand ? " · " + aiEsc(f.entryContext.priceVsBand) : ""}${f.entryContext.chop != null ? " · chop " + f.entryContext.chop : ""}${f.dayContext ? " · trade #" + f.dayContext.tradeNumberToday + " today" + (f.dayContext.consecutiveLossesBefore ? " (" + f.dayContext.consecutiveLossesBefore + " losses in a row before)" : "") : ""}</div>` : ""}
      <div class="ai-review-slot">${t.review ? aiReviewHtml(t.review) : ""}</div>
      ${t.reviewError ? `<div class="tb-form-hint" style="color:var(--red,#ff5c5c)">Last review failed: ${aiEsc(t.reviewError)}</div>` : ""}
      <button class="btn btn-ghost ai-review-btn" style="margin-top:6px">${t.review ? "Re-run review" : "Review this trade"}</button>
    </div>`;
  }).join("");
  box.querySelectorAll(".toolbox-row").forEach(row => {
    const t = data.trades[Number(row.dataset.i)];
    const btn = row.querySelector(".ai-review-btn");
    const slot = row.querySelector(".ai-review-slot");
    slot.addEventListener("click", e => {
      if (e.target.closest(".ai-close")) slot.innerHTML = t.review ? `<button type="button" class="btn btn-ghost ai-show" style="margin-top:6px">Show review</button>` : "";
      else if (e.target.closest(".ai-show") && t.review) slot.innerHTML = aiReviewHtml(t.review);
    });
    btn.addEventListener("click", async () => {
      btn.disabled = true; const label = btn.textContent; btn.textContent = "Reviewing...";
      try {
        const res = await fetch("/api/ai/review", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ journal: t.journal, id: t.id, force: !!t.review }) });
        const out = await res.json();
        if (!res.ok) throw new Error(out.error || "Review failed");
        t.review = out.review;
        row.querySelector(".ai-review-slot").innerHTML = aiReviewHtml(out.review);
        btn.textContent = "Re-run review";
      } catch (err) {
        row.querySelector(".ai-review-slot").innerHTML = `<div class="tb-err-box">${aiEsc(err.message)}</div>`;
        btn.textContent = label;
      }
      btn.disabled = false;
    });
  });
}

// ── Risk Observer tab (read-only; polls /api/riskobs while visible) ─────────────────────────
let riskObsTimer = null;
function stopRiskObs() { if (riskObsTimer) { clearInterval(riskObsTimer); riskObsTimer = null; } }
function startRiskObs() { stopRiskObs(); loadRiskObs(); riskObsTimer = setInterval(loadRiskObs, 5000); }
document.getElementById("riskObsRefreshBtn").addEventListener("click", () => loadRiskObs());
const roF = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "–" : Number(v).toFixed(d));
const roDir = c => (c === "green" ? "LONG" : c === "red" ? "SHORT" : "–");
const roTs = ms => (ms ? new Date(ms).toLocaleString("en-IN", { hour12: false, timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");
const roAge = ms => (ms == null ? "–" : ms < 90000 ? Math.round(ms / 1000) + "s ago" : ms < 5400000 ? Math.round(ms / 60000) + "m ago" : (ms / 3600000).toFixed(1) + "h ago");
const roDur = ms => (!ms ? "0m" : Math.round(ms / 60000) + "m");
const roSecs = s => (s < 90 ? Math.round(s) + "s" : Math.round(s / 60) + "m");
function roBox(title, rows) {
  return `<div class="ro-box"><div class="ro-box-title">${title}</div>${rows.map(([k, v, cls]) => `<div class="ro-row"><span>${k}</span><b class="${cls || ""}">${v}</b></div>`).join("")}</div>`;
}
function roCard(inst, events) {
  const s = inst.snapshot, name = escHtml(inst.underlying || inst.name);
  if (!s) return `<div class="ro-card"><div class="ro-head"><b>${name}</b> <span class="ro-pill ro-unknown">no data yet</span></div><div class="tb-form-hint">The observer is enabled but has not reported (engine ${escHtml(inst.status || "?")}). It starts with the engine's market-data connection.</div></div>`;
  const now = Date.now(), m = s.metrics, tr = s.trend1h, o = s.obs15, fr = s.freshness;
  const stCls = "ro-" + String(s.riskState).toLowerCase();
  const hCls = "ro-h-" + String(s.health.status).toLowerCase();
  const rel = { aligned: "aligned with position", opposite: "agree AGAINST position", disagree: "disagree", undecided: "undecided" }[o.relation] || (o.agree ? "agree" : "disagree");
  const sc = (v) => (v === null || v === undefined ? "" : v >= 0 ? "dsb-pos" : "dsb-neg");
  const boxes = [
    roBox("Position", [["Instrument", name], ["Position", s.position || "FLAT"], ["Entry price", roF(s.entryPrice)], ["Unrealised P&L", m && m.pnl !== null ? "₹" + roF(m.pnl, 0) : "–", m ? sc(m.pnl) : ""]]),
    roBox("Trend authority · 1H Dual DSB", [["DSB 1", roDir(tr.c1)], ["DSB 2", roDir(tr.c2)], ["Agreement", tr.agree ? "AGREE → " + tr.dir : tr.dir === "NONE" ? "undecided" : "DISAGREE"]]),
    roBox("Risk observer · 15M Dual DSB", [["DSB 1", roDir(o.c1)], ["DSB 2", roDir(o.c2)], ["Agreement", o.agree ? "AGREE" : "DISAGREE"], ["Relation", s.position ? rel : "–"], ["Disagreement", o.disagreeCandles ? o.disagreeCandles + " candles · " + roDur(o.disagreeMs) : "none"], ["Last 15M candle", roTs(o.lastCandleTs)]]),
    roBox("Risk metrics", m ? [["MAE (candle / live)", roF(m.maeCandlePts) + " / " + roF(m.maeLivePts) + " pts"], ["MFE (candle / live)", roF(m.mfeCandlePts) + " / " + roF(m.mfeLivePts) + " pts"], ["Adverse now", roF(m.currentAdversePts) + " pts"], ["15M ATR · ratio", roF(m.atr15) + " · " + roF(m.atrRatio) + "×"], ["Adverse candles", m.adverseCandles], ["Peak unrealised", "₹" + roF(m.peakPnl, 0)], ["Giveback now / max", "₹" + roF(m.giveback, 0) + " / ₹" + roF(m.maxGiveback, 0)], ["Recovery from MAE", m.recovery === null ? "–" : Math.round(m.recovery * 100) + "%"], ["Time in state", ["NORMAL", "WATCH", "DANGER", "RECOVERY"].map(k => k.toLowerCase() + " " + roSecs(m.stateSecs[k] || 0)).join(", ")]] : [["No open position", "metrics start at entry"]]),
    roBox("Data freshness", [["Last 15M update", roTs(fr.last15mFetchOkAt) + " (" + roAge(fr.last15mFetchOkAt ? now - fr.last15mFetchOkAt : null) + ")"], ["Last 1H candle", roTs(fr.last1hCandleTs)], ["Last runtime event", roAge(fr.lastRuntimeEventAt ? now - fr.lastRuntimeEventAt : null)], ["Last observer report", roAge(inst.ageMs)]]),
  ].join("");
  const evRows = (events || []).slice(0, 25).map(e => {
    const what = e.kind === "STATE" ? `${e.from} → ${e.to}` : e.kind === "HEALTH" ? `health ${e.from ? e.from + " → " : ""}${e.to}` : e.kind.replace(/_/g, " ").toLowerCase();
    const why = e.detail && e.detail.reasons ? e.detail.reasons.join("; ") : e.detail && e.detail.reason ? e.detail.reason : e.detail && e.detail.result ? e.detail.result : e.detail && e.detail.note ? e.detail.note : "";
    return `<div class="ro-ev"><span>${roTs(e.ts)}</span><b>${escHtml(what)}</b><i>${escHtml(why)}</i></div>`;
  }).join("") || `<div class="tb-form-hint">No risk events recorded yet.</div>`;
  return `<div class="ro-card">
    <div class="ro-head"><b>${name}</b> <span class="tb-form-hint">${escHtml(s.strategy)} · ${escHtml(s.timeframe)}</span>
      <span class="ro-pill ${stCls}" title="Risk state — a monitoring label, not a trading signal">RISK ${escHtml(s.riskState)}</span>
      <span class="ro-pill ${hCls}" title="Observer health — is the 15M data trustworthy?">OBSERVER ${escHtml(s.health.status)}</span>
      <span class="ro-pill ro-shadow">SHADOW · observation only</span></div>
    ${s.health.reason ? `<div class="ro-warn">Observer health: ${escHtml(s.health.reason)}${s.riskState === "UNKNOWN" ? " — risk state is frozen (last known: " + escHtml(s.lastKnownRiskState) + ")" : ""}</div>` : ""}
    ${s.reconcileNote ? `<div class="ro-warn">Reconciliation: ${escHtml(s.reconcileNote)}</div>` : ""}
    ${s.riskState === "DANGER" ? `<div class="ro-warn ro-danger">DANGER = persistent adverse conditions on the 15M layer. The 1H Dual DSB has not reversed and the position was NOT touched; this is an alert only.</div>` : ""}
    <div class="ro-grid">${boxes}</div>
    <div class="ro-box" style="margin-top:8px"><div class="ro-box-title">Risk event timeline</div>${evRows}</div>
  </div>`;
}
async function loadRiskObs() {
  const body = document.getElementById("riskObsBody");
  try {
    const d = await (await fetch("/api/riskobs")).json();
    if (!d.instruments || !d.instruments.length) { body.innerHTML = `<div class="tb-form-hint" style="padding:16px">No instrument has the Risk Observer enabled. Turn on "Risk Observer" when adding or editing a DSB_DUAL instrument.</div>`; return; }
    const cards = [];
    for (const inst of d.instruments) {
      let events = [];
      if (inst.snapshot) { try { events = (await (await fetch("/api/riskobs/events/" + encodeURIComponent(inst.snapshot.tgPrefix))).json()).events || []; } catch { /* timeline optional */ } }
      cards.push(roCard(inst, events));
    }
    body.innerHTML = cards.join("");
  } catch (err) { body.innerHTML = `<div class="ro-warn" style="margin:12px 16px">Could not load Risk Observer data: ${escHtml(err.message)}</div>`; }
}
