// manualExit.js — operator "Exit": close every open position, log it, shut the engine down cleanly (like EOD).
//
// WebDash (or `pm2 sendSignal SIGUSR2 <name>`) signals the engine process. Each engine registers ONE handler here;
// the handler closes whatever that engine holds (carried NRML cores included — an Exit means flat), prints the report and the
// shutdown banner, then exits 0 (PM2 does not restart a clean exit, see stop_exit_codes). Requested at most once per process.
"use strict";

const handlers = [];
let installed = false, requestedAt = null, running = false;

const stampIST = (d = new Date()) => d.toLocaleString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });
function isRequested() { return requestedAt !== null; }

async function trigger(source = "SIGUSR2") {
    if (requestedAt) return;               // one request per process; a second signal while closing is ignored
    requestedAt = new Date();
    console.log();
    console.log(`MANUAL EXIT  requested ${stampIST(requestedAt)} (${source}) — closing all positions`);
    if (running) return;
    running = true;
    for (const fn of handlers) {
        try { await fn({ at: requestedAt, stamp: stampIST(requestedAt) }); }
        catch (err) { console.error(`MANUAL EXIT handler error: ${err.message}`); }
    }
}

// fn({at, stamp}) must close everything and end the process itself (process.exit(0) after its report).
function onManualExit(fn) {
    handlers.push(fn);
    if (!installed) { installed = true; try { process.on("SIGUSR2", () => { trigger().catch(() => {}); }); } catch { /* platform without SIGUSR2 */ } }
}

module.exports = { onManualExit, isRequested, trigger, stampIST };
