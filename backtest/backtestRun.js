// backtestRun.js — orchestrates one full backtest end-to-end. This is the
// exact same wiring pattern proven out manually earlier: real strategy
// factory + backtestLedger/backtestBroker/backtestCandleFeed/backtestSL +
// UNMODIFIED state.js/sl.js/positions.js, driven by a replay loop instead
// of candlePoll's live tick/poll cycle.
"use strict";
const { isBeforeEntryTime } = require("../gates/entryTimeGate");

const { STRATEGIES, STRATEGY_INFO } = require("../strategies/strategies");
const customStrategyDb            = require("../strategies/customStrategyDb");
const { createCustomStrategy }    = require("../strategies/customStrategyRuntime");
const { createBacktestLedger }    = require("./backtestLedger");
const { createBacktestBroker }    = require("./backtestBroker");
const { createBacktestCandleFeed } = require("./backtestCandleFeed");
const { createBacktestSL }        = require("./backtestSL");
const { createState }             = require("../core/state");
const { createSLStore }           = require("../core/sl");
const { createTargetStore }       = require("../core/target");
const positions                    = require("../core/positions");
const engineConfigDefaults        = require("../core/engineConfig");
const { computeMetrics }          = require("./backtestMetrics");
const { buildReport, saveReport, describeSettings } = require("./backtestReport");
const { evaluateHtf } = require("../gates/htfGate");
const { fetchHistoricalCandles, fetchDailyCandles } = require("../data/historicalFetch");
const { toHAAlways: toHA, setHaPassthrough } = require("../indicators/indicators");
const { resolveCandleMode, normalizeCandleType, CANDLE_LABEL, overrideWarning } = require("../indicators/candleType");
const { buildSeries } = require("./backtestCandleType");
const c = require("../utils/c");

// runBacktest({
//   strategyKey,      // e.g. "ALMA_BAND", or a name saved in custom_strategies.db
//   strategyLabel,    // display label for the report (STRATEGY_INFO's .label)
//   context,          // resolved instrument context — needs at minimum
//                     // { name/tgPrefix, token, symbol, exchange, lots, lotMult }
//                     // from the SAME resolution path Add Instrument uses
//   timeframe,        // "5m" | "15m" | "30m" | "1h"
//   from, to,         // Date objects — the historical range to replay
//   params = {},      // strategy-specific engineConfig overrides (ALMA_LEN etc.)
//   kc,                // authenticated KiteConnect instance, for the historical fetch
//   progress,         // optional (processed, total) => void, called every 100 candles
// })
// Candle type (RAW | HA | RANGE, see candleType.js): optional `candleType` / `rangeSize` on the args;
// unset = the strategy's native type (legacy behaviour). A non-native choice overrides the strategy.
async function runBacktest(args) {
    const mode = resolveCandleMode(args.strategyKey, args.candleType);
    setHaPassthrough(mode.haPassthrough);   // engine-process switch; backtests run one at a time per call
    try { return await runBacktestInner(args, mode); }
    finally { setHaPassthrough(false); }
}

async function runBacktestInner({ strategyKey, strategyLabel, context, timeframe, from, to, params = {}, kc, progress, rangeSize, pairSync = null }, mode) {
    // Same fallback signals.js's createSignals() uses live: a key not in
    // the hardcoded STRATEGIES registry might be a user-built strategy
    // saved via the toolbox/webdash wizard (customStrategyDb) — only an
    // error if it's missing from BOTH. This is what closes the
    // "custom strategies aren't wired to backtesting" gap (talgo-x.md).
    let factory = STRATEGIES[strategyKey];
    let customSpec = null;
    if (!factory) {
        customSpec = await customStrategyDb.getStrategyByName(strategyKey);
        if (!customSpec) {
            throw new Error(`runBacktest: unknown strategy "${strategyKey}" (not in STRATEGIES [${Object.keys(STRATEGIES).join(", ")}], and no custom_strategies row by that name)`);
        }
        if (!customSpec.entryLong && !customSpec.entryShort) {
            throw new Error(`runBacktest: custom strategy "${strategyKey}" has no entry conditions saved yet — finish it in the builder before backtesting`);
        }
        factory = createCustomStrategy(customSpec);
    }

    // A backtest never places real orders and never uses the trend-following
    // gates in a way that depends on wall-clock trading-window state beyond
    // what the injected clock already handles — LIVE_ORDERS forced off is
    // the one override that's non-negotiable here, everything else in
    // `params` is the strategy's own tunable knobs (ALMA_LEN, DPI_EFF_THRESH,
    // etc.), applied as a plain override on top of the real defaults.
    if (params.strategyParams) context.strategyParams = params.strategyParams;   // strategy-specific settings (strategyParams.js)
    const engineConfig = Object.assign({}, engineConfigDefaults, params, {
        LIVE_ORDERS: false,
        ENGINE_ENABLED: true,
        BACKTEST: true,
    });

    // Fetch extra calendar days BEFORE the requested `from` so the strategy's
    // indicator warmup (~25 candles for both current strategies) happens
    // against real prior data instead of eating into the range the person
    // actually asked to see results for — this is exactly what live does by
    // backfilling history on boot before it starts trading "for real."
    // 10 calendar days comfortably covers every current strategy's
    // candle-based warmup at any supported timeframe (even 1h, worst case),
    // including weekends/holidays in between. Trades opened during this
    // lookback window are filtered out of the final report below — they're
    // warmup context, not something the person asked to backtest.
    const WARMUP_LOOKBACK_DAYS = timeframe === "1d" ? 150 : 10;   // daily bars: ~100 trading days of warmup
    let fetchFrom = new Date(from.getTime() - WARMUP_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    const rawTimeCandles = await fetchHistoricalCandles({ kc, token: context.token, timeframe, from: fetchFrom, to });
    // "Max history": the requested range can start long before the contract has any data. Start the window at the first candle
    // that actually exists, so everything downstream (range bars, daily bars, report dates) only covers real data.
    if (rawTimeCandles.length && rawTimeCandles[0].date > fetchFrom) {
        const firstMs = new Date(rawTimeCandles[0].date).getTime();
        if (firstMs - fetchFrom.getTime() > 3 * 24 * 60 * 60 * 1000) {
            fetchFrom = new Date(firstMs);
            if (from.getTime() < firstMs) from = new Date(firstMs);
        }
    }
    if (rawTimeCandles.length === 0) {
        throw new Error("runBacktest: no historical candles returned for this range — check the date range and market holidays");
    }
    const series = await buildSeries({ view: mode.view, rawCandles: rawTimeCandles, kc, token: context.token, from: fetchFrom, to, rangeSize, atrLen: engineConfig.ST_ATR_LEN });
    const historicalCandles = series.candles;
    if (historicalCandles.length === 0) {
        throw new Error("runBacktest: no candles in the chosen candle type for this range");
    }
    context.candleType = mode.type;
    if (series.rangeSize) context.rangeSize = series.rangeSize;
    const candleWarning = overrideWarning(strategyKey, mode.type);
    console.log(c.dim(`  Candle type: ${CANDLE_LABEL[mode.type]}${series.rangeSize ? ` (range ${series.rangeSize})` : ""} — ${historicalCandles.length} bars`));
    if (candleWarning) console.log(c.yellow(`  ⚠ ${candleWarning}`));

    // Daily engines hold positions across days (live forces carry-overnight for 1d, see engine.js).
    if (timeframe === "1d" || (STRATEGY_INFO[strategyKey] || {}).forceCarry) context.carryOvernight = true;
    if ((STRATEGY_INFO[strategyKey] || {}).ownGates) { context.dailyHaGateEnabled = false; context.entryTimeHour = null; context.entryTimeMinute = null; context.targetNoCooldown = true; }   // same policy as engine.js applyOwnGatesPolicy
    const state   = createState();
    // pairSync (backtestLinkedPair.js): this run is one leg of a linked hedge pair — stops are suppressed while the legs are opposite.
    const slStore = createSLStore({ isDisabled: () => !!context.slDisabled, isSuppressed: () => !!(pairSync && pairSync.hedged()) });
    // Every strategy's exit paths now unconditionally call
    // targetStore.clearTarget()/.setTarget() (added this session's universal
    // tick-monitored profit target) — factory() crashes without one.
    // createTargetStore() is the same dependency-free factory candlePoll.js
    // uses live, so setTarget()/clearTarget()/getTarget() all work correctly
    // as in-memory state here too.
    //
    // Known scope limit, unchanged from the earlier MA_SLOPE_SCALP-only
    // version of this gap: nothing in the replay loop below checks the
    // target against each bar's OHLC (no backtestTarget.js equivalent to
    // backtestSL.js exists yet), so a target that WAS armed would silently
    // never trigger a take-profit exit in a backtest. This is a non-issue
    // for now — buildContext() defaults context.targetPoints to null, and
    // neither the CLI's backtest flow nor webdash's /api/toolbox/backtest
    // exposes a way to set it — so target stays un-armed and this store's
    // job here is purely to stop the crash. Needs the bar-level check
    // adding before backtesting can be trusted for a strategy run WITH a
    // target configured.
    const targetStore = createTargetStore();
    const feed    = createBacktestCandleFeed(historicalCandles);

    // clock reads whichever candle the replay loop is currently on — this
    // is what makes canEnter()'s trading-window check and every trade
    // timestamp reflect backtest time instead of wall-clock time.
    let currentCandle = null;
    const clock = { now: () => currentCandle ? new Date(currentCandle.date) : new Date() };

    // MCX transaction costs (brokerage, CTT, exchange/SEBI/GST/stamp + slippage) -> NET pnl. Default ON for strategies flagged
    // costsDefault in STRATEGY_INFO (the newer ones); params.BT_COSTS true/false overrides for any strategy. Existing
    // strategies keep their historical gross numbers unless you ask for costs.
    const costsOn = params.BT_COSTS !== undefined ? params.BT_COSTS === true || params.BT_COSTS === "true"
                  : !!(STRATEGY_INFO[strategyKey] && STRATEGY_INFO[strategyKey].costsDefault) && context.exchange === "MCX";   // MCX charge model: off by default for NSE (index spot / equities)
    const costModel = costsOn ? { lotMult: context.lotMult, tickSize: context.tickSize,
        rates: {
            ...(params.BT_SLIPPAGE_TICKS !== undefined ? { slippageTicks: Number(params.BT_SLIPPAGE_TICKS) } : {}),
            ...(params.BT_COST_PER_TRADE !== undefined ? { flatPerTrade: Number(params.BT_COST_PER_TRADE) } : {}) } } : null;
    const ledger = createBacktestLedger({ clock, costModel });
    const broker = createBacktestBroker();
    // Silent — telegram.js's real fallback (when unconfigured) console.logs
    // every message, which would spam stdout across a year-long replay.
    const tg = () => {};
    const lifecycle = { isShutdown: () => false };

    const positionsClose      = (price, reason) => positions.close(context, state, ledger, tg, price, reason);
    const positionsUnrealised = (price) => positions.unrealised(context, state, price);

    const slCheck = createBacktestSL({ context, engineConfig, state, slStore, targetStore, orders: broker, positionsClose, db: ledger, tg, candles: feed });

    // htfGate.js fetches LIVE data from Kite on a timer — meaningless
    // replaying a backdated candle feed, and backtests have no live
    // connection to fetch from anyway. Stub that never blocks, so this
    // gate simply doesn't affect backtest results rather than crashing on
    // a missing dependency or firing on stale/wrong data.
    // The gate now reads the instrument's OWN timeframe candles (see htfGate.js), so it replays point-in-time
    // from the candle buffer exactly like live: chop below the limit and (optionally) price still inside the ALMA band.
    const htf = {
        isBlocked: async () => {
            return false;   // HTF gate removed
            // eslint-disable-next-line no-unreachable
            if (context.htfGateEnabled === false) return false;
            const src = feed.getSourceCandles ? feed.getSourceCandles() : feed.getRawCandles();
            return evaluateHtf(src.slice(-200), context, engineConfig);
        },
    };

    // dailyHaGate.js — UNLIKE htfGate.js above, this one CAN be given real
    // backtest parity: "previous completed daily HA candle" is a plain
    // historical-data question, not a live-only concept, so the whole
    // daily series over the backtest range is fetched once upfront and
    // looked up against the replay's own clock (same "day key" lookup
    // backtestHedgePair.js already does) — no live Kite connection needed
    // beyond the same historical fetch this file already makes.
    const weeklyHa = require("../strategies/weeklyHa");
    // Weekly HA Bias chains Heikin-Ashi over weekly bars, so it wants ~17 weeks of daily history before the first replay day.
    // Strategies that decide on RAW daily bars (STRATEGY_INFO[key].dailyBars, e.g. TREND_DONCHIAN_VT) need up to ~200 channel days + ATR
    // history before the first replay day.
    const needsDailyBars = !!(STRATEGY_INFO[strategyKey] && STRATEGY_INFO[strategyKey].dailyBars);
    const dailyFrom = needsDailyBars ? new Date(Math.min(fetchFrom.getTime(), from.getTime() - 420 * 24 * 60 * 60 * 1000))
                    : context.biasPeriod === "WEEKLY" ? new Date(Math.min(fetchFrom.getTime(), from.getTime() - 120 * 24 * 60 * 60 * 1000)) : fetchFrom;
    const dailyRaw = await fetchDailyCandles({ kc, token: context.token, from: dailyFrom, to });
    // Drop the still-forming last bar — same no-lookahead convention every
    // other candle consumer here follows. Harmless if `to` is in the past
    // and every fetched day is already closed.
    const dailyHaSorted = toHA(dailyRaw.slice(0, -1)).map(bar => {
        const istMs = bar.date.getTime() + (5.5 * 60 * 60 * 1000);
        return {
            dayKey: new Date(istMs).toISOString().split("T")[0],
            color: bar.close > bar.open ? "green" : bar.close < bar.open ? "red" : null,
            date: bar.date, open: bar.open, close: bar.close, high: bar.high, low: bar.low,
        };
    });
    let dailyPtr = 0;
    function priorDailyBar(dayKey) {
        while (dailyPtr + 1 < dailyHaSorted.length && dailyHaSorted[dailyPtr + 1].dayKey < dayKey) dailyPtr++;
        const candidate = dailyHaSorted[dailyPtr];
        return (candidate && candidate.dayKey < dayKey) ? candidate : null;
    }
    function priorDailyColor(dayKey) {
        const candidate = priorDailyBar(dayKey);
        return candidate ? candidate.color : null;
    }
    const dailyHa = {
        // The previous completed daily HA candle as of the replay clock, same shape as
        // haCandleReader.js's getLatest() — DAILY_HA_BIAS reads its side from this in a
        // backtest instead of fetching today's live candle (see createDailyHaBiasStrategy).
        getLatest: async () => {
            const dayKey = new Date(clock.now().getTime() + 5.5 * 60 * 60 * 1000).toISOString().split("T")[0];
            if (context.biasPeriod === "WEEKLY") return weeklyHa.latestCompletedWeekly(dailyRaw, dayKey);   // Weekly HA Bias: last completed Mon-Sun HA candle as of the replay day
            const bar = priorDailyBar(dayKey);
            return bar ? { color: bar.color, date: bar.date, open: bar.open, close: bar.close, high: bar.high, low: bar.low } : null;
        },
        getWeekSoFar: async () => weeklyHa.weekSoFar(dailyRaw, new Date(clock.now().getTime() + 5.5 * 60 * 60 * 1000).toISOString().split("T")[0]),
        lastBlockReason: null,   // "entry-time" | "daily-ha", same as the live gate (blockReport + held replay entry read it)
        lastBlockDetail: null,
        isBlocked: async function (side) {
            this.lastBlockReason = null; this.lastBlockDetail = null;
            if (timeframe !== "1d" && isBeforeEntryTime(context, clock.now())) {   // universal entry-time gate (meaningless on daily bars, which carry no time of day)
                this.lastBlockReason = "entry-time";
                this.lastBlockDetail = `ENTRY-TIME gate — no new entries before ${String(context.entryTimeHour).padStart(2, "0")}:${String(context.entryTimeMinute ?? 0).padStart(2, "0")} IST`;
                return true;
            }
            if (context.dailyHaGateEnabled === false) return false;
            const now = clock.now();
            const dayKey = new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().split("T")[0];
            const color = priorDailyColor(dayKey);
            if (!color) return false; // no prior daily read yet, or a doji — fails safe
            const blockedByColor = (color === "green" && side === "SHORT") || (color === "red" && side === "LONG");
            if (blockedByColor) { this.lastBlockReason = "daily-ha"; this.lastBlockDetail = `DAILY HA gate — previous completed daily HA candle is ${color}, ${side} not allowed`; }
            return blockedByColor;
        },
    };

    const strategy = factory({
        context, engineConfig, state, db: ledger, candles: feed, slStore, targetStore,
        orders: broker, positionsClose, positionsUnrealised, lifecycle, tg, clock, htf, dailyHa,
        // Completed raw daily bars AS OF THE REPLAY CLOCK (bars dated before the replay's IST day) — no look-ahead.
        dailyBars: { getCompleted: async () => {
            const dayKey = new Date(clock.now().getTime() + 5.5 * 3600000).toISOString().split("T")[0];
            return dailyRaw.filter(b => new Date(new Date(b.date).getTime() + 5.5 * 3600000).toISOString().split("T")[0] < dayKey);
        } },
    });

    await strategy.initSignals(); // ledger.loadPosition() always resolves null — always starts flat
    if (pairSync) pairSync.attach({ state, slStore, strategy });

    // Mirrors lifecycle.js's live EOD force-close (context.eodHour/eodMinute,
    // default 23:15) — same reason it exists live: MIS positions must not
    // carry overnight, and each day's PnL gets realized at EOD, not carried
    // as an open position into the next day's replay.
    //
    // Live gets this "no more decisions after EOD" property for free —
    // lifecycle.js calls process.exit() shortly after force-closing, so the
    // process is simply dead for the rest of the day. A backtest replay is
    // one continuous loop across many days, so it needs an explicit
    // blackout: once EOD fires for a day, processCandle() is skipped
    // entirely for any remaining candles that day (MCX often still has a
    // few candles trading between 23:15 and end-of-session ~23:30) —
    // otherwise a fresh entry could open in that window with nothing left
    // to close it before the loop rolls into the next day's 9:15 candle.
    // The blackout lifts the moment a new calendar day's candle arrives.
    //
    // IMPORTANT: uses an explicit UTC+5:30 offset, NOT candleDate.getHours()
    // — .getHours() reads the Node PROCESS's local timezone, not IST. On a
    // server not explicitly set to Asia/Kolkata (this sandbox defaults to
    // UTC, for instance), .getHours() would silently read the wrong hour
    // and this check would never fire — confirmed by testing it broken
    // exactly that way before this fix. candlePoll.js already has to do
    // this same explicit conversion for its own slot-boundary math, for
    // the identical reason.
    function istParts(date) {
        const istMs = date.getTime() + (5.5 * 60 * 60 * 1000);
        const ist = new Date(istMs);
        return { hours: ist.getUTCHours(), minutes: ist.getUTCMinutes() };
    }
    let lastEodDate     = null;
    let postEodBlackout = false;
    let lastSeenDay     = null;   // tracks day rollover for the state.pnl reset below, independent of the EOD blackout's own day-tracking
    // Daily loss floor / session target ceiling — mirrors
    // candlePoll.js's checkDailyLoss()/checkSessionTarget() exactly
    // (same force-close-then-quit-for-the-day shape as EOD above), just
    // evaluated once per completed candle here instead of per live tick
    // (a backtest has no ticks — the candle close is the natural analog,
    // same as slCheck.checkSL below). Reset at day rollover alongside
    // the EOD blackout, since "quit for the day" is exactly what both
    // of these already mean live too (candlePoll.js calls process.exit(0),
    // and PM2 doesn't relaunch until the next trading day).
    let circuitBreakerBlackout = false;
    let circuitBreakerDate     = null;

    let processed = 0;
    const targetDoneDays = [];   // days ended early by a fixed/adaptive target hit with day net >= 0
    while (feed.hasNext()) {
        currentCandle = feed.advance();

        const candleDate = new Date(currentCandle.date);
        const dayKey = candleDate.toISOString().split("T")[0];

        // New calendar day — reset the session PnL accumulator. Live gets
        // this for free: lifecycle.js exits the process after EOD, and
        // tomorrow's boot reloads state.pnl from db.getRealizedPnlToday()
        // (today's trades only, by date). A backtest replay never restarts
        // — it's one continuous loop across the whole range — so without
        // this, state.pnl (a plain += accumulator, see positions.js) just
        // keeps growing across every day in the range instead of each day
        // starting fresh, same as it would running live.
        if (dayKey !== lastSeenDay) {
            state.pnl  = 0;
            lastSeenDay = dayKey;

            // Same reasoning as state.pnl above, extended to
            // DYNAMIC_MID_COLOR's one-time-per-boot history-replay flag
            // (see strategies.js's processCandle): live gets a fresh
            // replay-and-possibly-enter EVERY trading morning for free,
            // because lifecycle.js's EOD handler calls process.exit(0)
            // and PM2 relaunches the process fresh at next boot — this
            // backtest replay is one continuous loop with no such
            // restart, so without resetting the flag here it would only
            // ever replay once, at the very start of the whole range,
            // instead of once per simulated day like live actually does.
            // Harmless no-op for every other strategy (they never set
            // this field).
            // Daily bars: every bar is a new calendar day, but a daily engine is NOT restarted each morning
            // with a fresh boot replay — it replays once (first bar) and then follows real transitions.
            if (timeframe !== "1d") state.historyReplayed = false;

            // Same "--- NAME  date/time ---" header engine.js prints once
            // at live boot — printed here on EVERY day the replay crosses,
            // purely as a visual barrier in the console output. A
            // multi-month backtest is one long, undifferentiated stream of
            // per-candle log lines otherwise; this is the same reason the
            // request for this came from watching that live header and
            // wanting the same "day starts here" cue in a replay.
            console.log();
            console.log(c.bold(`--- ${(context.name || context.tgPrefix || "").padEnd(12)} ${candleDate.toLocaleString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })} ---`));
        }

        // New calendar day — lift yesterday's blackout(s) so the strategy
        // can make decisions again starting from this candle.
        if (postEodBlackout && dayKey !== lastEodDate) {
            postEodBlackout = false;
        }
        if (circuitBreakerBlackout && dayKey !== circuitBreakerDate) {
            circuitBreakerBlackout = false;
        }

        let pairSynced = false;
        if (!postEodBlackout && !circuitBreakerBlackout) {
            const targetHit = await slCheck.checkTarget(currentCandle);   // target on the carried position, before this candle's own signal
            // Fixed/adaptive target hit — same rule as live (candlePoll.js): done for the day only if the day's net is >= 0.
            if (targetHit === "DAY_TARGET") {
                if (state.pnl >= 0) {
                    circuitBreakerBlackout = true;
                    circuitBreakerDate     = dayKey;
                    targetDoneDays.push(dayKey);
                    console.log(c.bold(`*** TARGET HIT — DAY NET +${state.pnl.toFixed(2)} — COOLDOWN, DONE FOR THE DAY ***`));
                } else {
                    console.log(c.yellow(`*** TARGET HIT — day net ${state.pnl.toFixed(2)}, still recovering — continuing ***`));
                }
            }
            // ownGates strategies (HOURLY_HA_SCALP, TREND_DONCHIAN_VT) decide at a candle's CLOSE. Intrabar order for them: target, then stop (worst
            // case: a stop touched in the same candle wins) on the position carried INTO this candle, THEN the candle-close decision. A position opened
            // at this close is never stop-checked against this same candle (its high/low pre-date the entry). Other strategies keep their old order.
            const ownGates = !!(STRATEGY_INFO[strategyKey] || {}).ownGates;
            if (ownGates) await slCheck.checkSL(currentCandle);
            await strategy.processCandle(currentCandle);
            if (pairSync) { pairSynced = true; await pairSync.afterSignal(currentCandle); }   // legs agree on hedged/aligned BEFORE this candle's stop check
            if (!ownGates) await slCheck.checkSL(currentCandle);

            // Daily loss floor — realized P&L only, same as live.
            if (context.maxDailyLoss && state.pnl <= -context.maxDailyLoss) {
                circuitBreakerBlackout = true;
                circuitBreakerDate     = dayKey;
                console.log(c.red(`*** MAX DAILY LOSS BREACHED — day net ${state.pnl.toFixed(0)}, floor -₹${context.maxDailyLoss} — FORCE CLOSING, DAY OVER ***`));
                if (state.position) {
                    await positionsClose(currentCandle.close, "MAX_DAILY_LOSS");
                    slStore.clearTrail();
                }
            }
            // Session target ceiling — realized + current open position's
            // unrealised, same combined-total reasoning as candlePoll.js's
            // checkSessionTarget(). Mutually exclusive in practice with
            // the daily-loss check firing the same candle (one is a floor,
            // the other a ceiling), but check independently anyway, same
            // as live does.
            if (!circuitBreakerBlackout && context.sessionTargetRupees) {
                const combined = state.pnl + (state.position ? positionsUnrealised(currentCandle.close) : 0);
                if (combined >= context.sessionTargetRupees) {
                    circuitBreakerBlackout = true;
                    circuitBreakerDate     = dayKey;
                    console.log(c.bold(`*** SESSION TARGET REACHED — day total ${combined.toFixed(0)}, ceiling +₹${context.sessionTargetRupees} — FORCE CLOSING, DAY OVER ***`));
                    if (state.position) {
                        await positionsClose(currentCandle.close, "SESSION_TARGET");
                        slStore.clearTrail();
                    }
                }
            }
        }

        if (pairSync && !pairSynced) await pairSync.afterSignal(currentCandle);
        const { hours, minutes } = istParts(candleDate);
        const pastEod = hours > context.eodHour || (hours === context.eodHour && minutes >= context.eodMinute);

        if (pastEod && !postEodBlackout) {
            postEodBlackout = true;
            lastEodDate     = dayKey;
            if (state.position && context.carryOvernight) {
                // Matches lifecycle.js's live EOD handler exactly: carry-
                // overnight leaves the position, SL trail, and target
                // as-is — no exit placed. The position simply persists
                // across the day-boundary in this continuous replay loop,
                // the same practical effect live gets from initSignals()
                // resuming an unclosed position on next boot.
                console.log(c.yellow(`EOD  [${context.tgPrefix}] carrying ${state.position}@${state.entryPrice} overnight — no exit placed`));
            } else if (state.position) {
                await positionsClose(currentCandle.close, "EOD_FORCE");
                slStore.clearTrail();
            }
        }

        processed++;
        if (progress && processed % 100 === 0) progress(processed, feed.totalCandles());
    }
    if (progress) progress(processed, feed.totalCandles());

    // Mark-to-market close anything still open at the end of the range —
    // standard practice so the report reflects a complete, closed trade set
    // rather than an unrealized position with no exit recorded.
    if (state.position) {
        const lastClose = historicalCandles[historicalCandles.length - 1].close;
        await positionsClose(lastClose, "BACKTEST_END");
    }

    // Everything before `from` was warmup lookback, not part of what was
    // actually requested — a trade opened during it (however unlikely,
    // given how short the lookback window is relative to a real backtest
    // range) doesn't belong in the report the person asked for.
    const allTrades = ledger.getAllTrades();
    let trades      = allTrades.filter(t => new Date(t.entry_time) >= from);
    if (timeframe === "1d") {
        // Daily warmup is months long, so the strategy is usually already in a position when the requested
        // window opens (always-in-market strategies especially). Dropping that trade made short daily ranges
        // look like "no entries". Count it from the window start instead: entry = close of the last bar before
        // `from`, so only the P&L earned inside the window is reported.
        const before = historicalCandles.filter(cd => new Date(cd.date) < from);
        const anchor = before.length ? before[before.length - 1].close : null;
        if (anchor !== null) {
            const carried = allTrades
                .filter(t => new Date(t.entry_time) < from && t.exit_time && new Date(t.exit_time) >= from)
                .map(t => {
                    const dir = t.side === "LONG" ? 1 : -1;
                    return { ...t, entry_price: anchor, entry_time: from.toISOString(), carriedIn: true,
                             pnl: (t.exit_price - anchor) * dir * context.lotMult * context.lots };
                });
            trades = [...carried, ...trades];
        }
    }
    const metrics   = computeMetrics(trades);

    // Losing-reversal limiter stats, restricted to the requested window (warmup days are replayed too).
    let losingSwitch = null;
    if (context.maxLosingSwitchesPerDay || context.maxLosingTradesPerDay || context.maxProfitTradesPerDay || context.scalpStopForDay) {
        const st = state.losingSwitchStats || { losingDays: [], blockedDays: [], exhaustedDays: [], tradeLimitDays: [], tradeBlockedDays: [] };
        const fromDay = new Date(from.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
        const inWin = d => d >= fromDay;
        losingSwitch = {
            max: Number(context.maxLosingSwitchesPerDay) || null,
            maxTrades: Number(context.maxLosingTradesPerDay) || null,
            maxProfitTrades: Number(context.maxProfitTradesPerDay) || null,
            profitLimitDays: (st.profitLimitDays || []).filter(inWin).length,
            profitBlocked: (st.profitBlockedDays || []).filter(inWin).length,
            tradeLimitDays: (st.tradeLimitDays || []).filter(inWin).length,
            tradeBlocked: (st.tradeBlockedDays || []).filter(inWin).length,
            scalpStopDays: context.scalpStopForDay ? (st.scalpStopDays || []).filter(inWin).length : null,
            losingReversals: st.losingDays.filter(inWin).length,
            blockedReversals: st.blockedDays.filter(inWin).length,
            daysExhausted: st.exhaustedDays.filter(inWin).length,
        };
        if (losingSwitch.max) console.log(`[DSB] Losing-reversal limit ${losingSwitch.max}/day: ${losingSwitch.losingReversals} losing reversals, ${losingSwitch.blockedReversals} blocked, ${losingSwitch.daysExhausted} day(s) exhausted`);
        if (losingSwitch.scalpStopDays !== null) console.log(`[DSB] Scalp target hit on ${losingSwitch.scalpStopDays} day(s) — done for the day each time`);
        if (losingSwitch.maxProfitTrades) console.log(`[DSB] Profitable-trade limit ${losingSwitch.maxProfitTrades}/day: reached on ${losingSwitch.profitLimitDays} day(s), ${losingSwitch.profitBlocked} entries blocked`);
        if (losingSwitch.maxTrades) console.log(`[DSB] Losing-trade limit ${losingSwitch.maxTrades}/day: reached on ${losingSwitch.tradeLimitDays} day(s), ${losingSwitch.tradeBlocked} entries blocked`);
    }

    const report = buildReport({
        strategyKey, strategyLabel,
        underlying: context.name || context.tgPrefix,
        timeframe, from, to, params,
        metrics, trades, runAt: new Date(),
        settings: describeSettings(context, engineConfig, { candleType: mode && mode.type, rangeSize }),
    });

    if (losingSwitch) report.losingSwitch = losingSwitch;
    if (context.targetPoints || context.targetMode === "adaptive") {
        const fromDay = new Date(from.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
        report.targetCooldownDays = targetDoneDays.filter(d => d >= fromDay).length;
        console.log(`[TARGET] ${context.targetPoints ? "Fixed " + context.targetPoints + " pts" : "Adaptive"} target — day ended early (cooldown) on ${report.targetCooldownDays} day(s)`);
    }
    const paths = saveReport(report);
    return { report, paths };
}

module.exports = { runBacktest };
