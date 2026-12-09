// Operator "Exit": closes the position even under carry-overnight, logs MANUAL EXIT with the time, then the shutdown banner after all is closed.
"use strict";
const assert = require("assert");
const out = []; const realLog = console.log; console.log = (...a) => out.push(a.join(" ")); console.error = (...a) => out.push(a.join(" "));
let exited = null; process.exit = code => { exited = code; };
const { createLifecycle } = require("../core/lifecycle");
const manualExit = require("../utils/manualExit");
(async () => {
    const closes = [], exits = [], saved = [];
    const state = { position: "LONG", entryPrice: 100, lots: 1, eodStarted: false };
    const context = { tgPrefix: "T", name: "Test", token: 1, symbol: "X", lotMult: 10, lots: 1, eodHour: 23, eodMinute: 30, carryOvernight: true };
    const life = createLifecycle({
        context, engineConfig: { LIVE_ORDERS: true }, state,
        db: { savePosition: (...a) => saved.push(a), getRealizedPnlToday: async () => 50, getTradesForDate: async () => [{ status: "CLOSED", pnl: 50, side: "LONG", entry_price: 100, exit_price: 105, exit_reason: "MANUAL_EXIT" }] },
        candles: { getLivePrice: () => 105 }, slStore: { clearTrail() {} }, targetStore: { clearTarget() {} },
        orders: { exit: async (side, o) => { exits.push([side, o]); return "OID"; }, blockEntries() { state.blocked = true; } },
        positionsClose: async (px, why) => { closes.push([px, why]); state.position = null; }, tg: async () => {},
    });
    life.startLifecycle();
    assert.strictEqual(life.eodReached(new Date("2026-01-01T05:00:00Z")), false, "not EOD yet");
    await manualExit.trigger("test");
    await new Promise(r => setTimeout(r, 50));
    console.log = realLog;
    const text = out.join("\n");
    assert.deepStrictEqual(exits, [["LONG", { awaitFill: true }]], "exit order placed (carry-overnight does not stop a manual exit)");
    assert.deepStrictEqual(closes, [[105, "MANUAL_EXIT"]], "closed with reason MANUAL_EXIT");
    assert.ok(state.blocked && life.eodReached(), "no new entries after the request");
    const iReq = text.indexOf("MANUAL EXIT  requested"), iDone = text.indexOf("all positions closed"), iBanner = text.indexOf("*** SHUTDOWN ***");
    assert.ok(iReq >= 0 && iDone > iReq && iBanner > iDone, "order: request line, all-closed line, then the shutdown banner:\n" + text);
    await new Promise(r => setTimeout(r, 2200));
    assert.strictEqual(exited, 0, "clean exit (PM2 does not restart code 0)");
    await manualExit.trigger("again");   // second request ignored
    console.log("PASS manual exit (standard engine)"); process.exit = () => {}; setTimeout(() => process.reallyExit(0), 0);
})().catch(e => { console.log = realLog; console.error("FAIL", e.message); process.reallyExit(1); });
