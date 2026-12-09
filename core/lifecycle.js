// lifecycle.js — EOD shutdown.
//
// CHANGED:
//   - Was a module reading `./state` (FAST), `./config` (FAST_TOKEN/FAST_SYMBOL),
//     `./db`, `./sl`, `./orders`, `./candleBuilder` all as singletons at
//     module scope. Now createLifecycle({...}) takes context, engineConfig,
//     state, db, candles, slStore, orders as explicit dependencies —
//     same pattern as candlePoll.js.
//   - Dropped "Fast" naming: closeFast -> positions.close (via injected
//     positionsClose), clearFastSL -> slStore.clearTrail, fastExit -> orders.exit,
//     FAST -> state. DB engine tag "FAST" -> context.tgPrefix.
//   - Report header ("TAlgo-X NatGas Mini") now built from context.name
//     instead of a hardcoded string, so this file doesn't need editing
//     when it's reused for another instrument.
//
// CHANGED (this pass): EOD force-close used to call orders.exit() and then
//   unconditionally treat the position as closed — same state-integrity bug
//   as the exit triggers in signals.js. Unlike those, EOD can't just "retry
//   next candle" (there is no next candle), so on a failed exit order this
//   now: alerts loudly, skips positionsClose/slStore.clearTrail and the DB
//   flatten, and leaves state.position as-is so reconcile() on next boot (or
//   a manual check tonight) can catch the real broker position. Shutdown and
//   the report still proceed either way — MIS carries its own EOD square-off
//   as a backstop, this just stops the bot from lying to itself about it.
"use strict";

const c           = require("../utils/c");
const { pnlStr }  = require("./positions");
const { istParts } = require("../utils/istTime");
const { onManualExit, isRequested: manualExitRequested, stampIST } = require("../utils/manualExit");
const { emitEvent } = require("./eventBridge"); // web dashboard only, see eventBridge.js header

function createLifecycle({ context, engineConfig, state, db, candles, slStore, targetStore, orders, positionsClose, tg }) {
    let shutdownDone   = false;
    let _shutdown      = false;
    const sessionStart = Date.now();

    function isShutdown() { return _shutdown; }

    // True from the moment EOD begins, and from the EOD time itself (the check below only runs every 30s, so a
    // candle that closes exactly on the EOD time, e.g. the 23:00 close of a 1h bar, can be processed first).
    // The replay/strategy layer uses this to take NO new entries once EOD is reached.
    function eodReached(now = new Date()) {
        if (state.eodStarted || manualExitRequested()) return true;
        const { hours, minutes } = istParts(now);
        return hours === context.eodHour && minutes >= context.eodMinute;
    }

    let interval = null;

    // EOD, or an operator's MANUAL EXIT (manual = true): force close, write the final exit to the ledger, report from the DB, shut down.
    // A manual exit closes the position even under carry-overnight (an Exit means flat) and is logged as MANUAL EXIT with the time.
    async function runShutdown(manual) {
        {
            const now   = new Date();
            const price = candles.getLivePrice();
            {
                shutdownDone = true;
                state.eodStarted = true;                      // no new entries from here on (see eodReached)
                if (orders && orders.blockEntries) orders.blockEntries();
                const mins  = Math.round((Date.now() - sessionStart) / 60000);
                const today = now.toISOString().split("T")[0];

                let carriedUnreal = null;   // set only when a position is left open overnight (carry-overnight)
                console.log();
                console.log(c.dim(manual ? `MANUAL EXIT  [${context.tgPrefix}]  ${stampIST(now)}` : `EOD  [${context.tgPrefix}]  ${now.toLocaleString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })}`));

                if (state.position && !price) {
                    console.error(c.red(`${manual ? "MANUAL EXIT" : "EOD"}  no live price — force close skipped`));
                    tg(`⚠ [${context.tgPrefix}] ${manual ? "MANUAL EXIT" : "EOD"}: no live price — force close skipped, position left open`);
                } else if (state.position && context.carryOvernight && !manual) {
                    // CHANGED: carry-overnight — do NOT exit. Position, SL
                    // trail, and target are deliberately left as-is; the
                    // position row in DB already reflects this position (kept
                    // current on every entry via db.savePosition, unaffected
                    // by EOD). strategies.js's initSignals() now resumes it
                    // on the next boot even across a day boundary (see
                    // `shouldResume` there). NOTE: slStore/targetStore and any
                    // in-memory entry-reason tag (e.g. MA_SLOPE's
                    // maSlopeEntryReason) are NOT persisted to DB — same known
                    // gap as an intraday restart — so the SL trail and
                    // scalp target (if any) restart fresh from the position's
                    // entry price on next boot, not from wherever they'd
                    // trailed to tonight. Flagging, not fixing here.
                    // Unrealized P&L at the last live price (same formula as positions.js: points x lotMult x lots).
                    const dir = state.position === "LONG" ? 1 : -1;
                    carriedUnreal = (price - state.entryPrice) * dir * context.lotMult * context.lots;
                    console.log(c.yellow(`EOD  [${context.tgPrefix}] POSITION STILL OPEN — ${state.position}@${state.entryPrice}, last ${price}, unrealized ${pnlStr(carriedUnreal)} — no exit placed`));
                    tg(`🌙 [${context.tgPrefix}] Position still open overnight\n${state.position}@${state.entryPrice}  last ${price}\nUnrealized: ${pnlStr(carriedUnreal)}\nNo EOD exit placed (carry-overnight / NRML). Process stopping — start it again before 09:00.`);
                } else if (state.position) {
                    // awaitFill: true — block until FILLED (or manual-check) has
                    // logged, so it never lands after "*** SHUTDOWN ***"
                    const closed = await orders.exit(state.position, { awaitFill: true });
                    if (engineConfig.LIVE_ORDERS && closed === null) {
                        console.error(c.red(`EOD  [${context.tgPrefix}] exit order FAILED — position left open, NOT marked closed`));
                        tg(`⚠ [${context.tgPrefix}] EOD exit FAILED\nPosition still open in engine state — verify broker position manually. MIS auto square-off is the backstop.`);
                    } else {
                        await positionsClose(price, manual ? "MANUAL_EXIT" : "EOD_FORCE");   // awaited — ledger write must land before we read it back
                        slStore.clearTrail();
                        targetStore?.clearTarget();
                        db.savePosition(context.tgPrefix, context.token, context.symbol, null, 0);
                    }
                } else {
                    db.savePosition(context.tgPrefix, context.token, context.symbol, null, 0);
                }

                // Pull every trade for today straight from the DB — not RAM
                const realizedPnl  = await db.getRealizedPnlToday(context.tgPrefix);
                const dayTrades    = await db.getTradesForDate(context.tgPrefix, today);
                const closedTrades = dayTrades.filter(t => t.status === "CLOSED");
                const wins         = closedTrades.filter(t => t.pnl > 0).length;
                const winRate      = closedTrades.length ? Math.round((wins / closedTrades.length) * 100) : 0;

                console.log(c.dim(`session  ${mins}m`));
                console.log(c.dim(`  pnl : ${pnlStr(realizedPnl)}  trades: ${closedTrades.length}  winrate: ${winRate}%`));
                if (carriedUnreal !== null) console.log(c.yellow(`  open : ${state.position}@${state.entryPrice}  unrealized ${pnlStr(carriedUnreal)}  (NOT closed)`));
                console.log();
                if (manual) console.log(c.bold(state.position ? `MANUAL EXIT  [${context.tgPrefix}]  ${stampIST()}  position NOT closed (see above)` : `MANUAL EXIT  [${context.tgPrefix}]  ${stampIST()}  all positions closed`));
                _shutdown = true;   // from here nothing else may log or act: candle wrappers / watchers check isShutdown() so no line lands after the banner
                console.log(c.bold("*** SHUTDOWN ***"));

                // Web dashboard only: the underlying EXIT event (if a
                // position was actually closed above) already reached the
                // dashboard via positions.js's own emitEvent — this is a
                // separate signal that the whole SESSION is ending, not
                // just a position. Without it, a viewer watching live sees
                // the EXIT line and then nothing until the next ~30s PM2
                // status poll happens to notice the process has exited —
                // this fires immediately, right as shutdown starts, and
                // flips the card straight to offline instead of waiting.
                // positionLeftOpen flags the rare failed-exit-order branch
                // above, so the dashboard can tell "clean EOD" apart from
                // "shut down with a position still open, go check manually".
                emitEvent(context.tgPrefix, "SHUTDOWN", {
                    pnl: realizedPnl, trades: closedTrades.length, winRate,
                    positionLeftOpen: !!state.position,
                    unrealized: carriedUnreal,
                });

                let report = `TAlgo-X ${context.name}\n${today}\n\n`;
                closedTrades.forEach((t, i) => {
                    report += `Trade #${i + 1}\n${t.side}\n${t.entry_price} → ${t.exit_price}\n${pnlStr(t.pnl)}\nReason: ${t.exit_reason}\n\n`;
                });
                report += `Trades: ${closedTrades.length}  Wins: ${wins}  WinRate: ${winRate}%\nGross PnL: ${pnlStr(realizedPnl)}`;
                if (carriedUnreal !== null) report += `\n\nPOSITION STILL OPEN (not closed): ${state.position}@${state.entryPrice}\nUnrealized PnL: ${pnlStr(carriedUnreal)}\nNRML carried overnight — restart before 09:00.`;

                await tg(report);   // ensure the message is sent before the process exits
                _shutdown = true;
                if (interval) clearInterval(interval);
                setTimeout(() => process.exit(0), 2000);
            }
        }
    }

    function startLifecycle() {
        interval = setInterval(async () => {
            // EOD
            const { hours: istHour, minutes: istMinute } = istParts(new Date());
            if (istHour === context.eodHour && istMinute >= context.eodMinute && !shutdownDone) await runShutdown(false);
        }, 30000);
        // Operator Exit (WebDash button / SIGUSR2): no new entries from now, close everything, shut down like EOD.
        onManualExit(async () => {
            if (shutdownDone) return;       // EOD already running: that path flattens and exits itself
            state.eodStarted = true;
            await runShutdown(true);
        });
    }

    return { startLifecycle, isShutdown, eodReached };
}

module.exports = { createLifecycle };
