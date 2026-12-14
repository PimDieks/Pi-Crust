// The Pi process driver (phase 6: moved out of main.js, same behaviour). Spawns `pi --mode rpc`, frames its JSONL output (split on
// LF only, never readline), probes until Pi answers, and stops it. Everything the app has to know goes through the sink; this file
// knows nothing about chats, windows or the renderer.
//
// Sink (all called synchronously, in the order things happen; `handle` is the child process):
//   isCurrent(handle)         false once the handle was replaced, its chat closed or the repo changed: its events are dropped
//   ready(handle, data)       Pi answered the probe; `data` is the get_state data
//   record(handle, record)    one record from Pi (the probe's own reply is never forwarded). May throw: it is reported as stderr text "Handling a record failed: <message>" (never as an unparseable record)
//   stderr(handle, text)      a chunk of stderr, or "Unparseable record: ..."
//   exit(handle, info)        info: { kind: "timeout", error } (no answer within READY_TIMEOUT_MS; the driver stops the process right after),
//                             { kind: "error", error, errorCode } (could not spawn), { kind: "exit", code, signal }
//                             Called even for a replaced handle (the app must fail its pending requests first); the app checks isCurrent itself.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { killTree } = require("../../kill-tree");
const memguard = require("../../memory-guard-main"); // exclude(pid): the guard never stops the agent itself
const { parseKeepList } = require("../../secret-env");
const { subagentExtensionArgs } = require("./subagent-setting");

const IS_WIN = process.platform === "win32";

// Pi answers nothing until asked, and runs extension session_start hooks before reading stdin, so readiness is the
// correlated reply to a repeated cheap probe (get_state), not the first byte of output.
const PROBE_ID = "__ready_probe__";
const PROBE_INTERVAL_MS = 750;
const READY_TIMEOUT_MS = 120_000;

// The four extensions the app injects (crust-context.ts reports the context breakdown and models used; crust-guard.ts asks to
// continue after every N tool calls; advisor.ts adds Anthropic's advisor tool; permission-modes.ts enforces the permission mode).
const EXTENSIONS = ["crust-context.ts", "crust-guard.ts", "advisor.ts", "permission-modes.ts"];
const EXTENSION_DIR = path.join(__dirname, "..", "..", "pi-extension");

function stop(proc) {
	if (!proc || proc.exitCode !== null) return;
	try {
		proc.stdin.end(); // orderly shutdown request
	} catch {}
	const group = () => {
		try {
			killTree(proc); // the whole group: subagents and running commands too
		} catch {}
	};
	setTimeout(() => proc.exitCode === null && group(), 1500);
	setTimeout(() => {
		if (proc.exitCode === null) {
			try {
				killTree(proc, true);
			} catch {}
		}
	}, 4500);
}

// crust-guard.ts asks to continue after every N tool calls: settings.json toolCallCheckIn, default 40, 0 = off. Passed to Pi in the environment.
function toolCheckIn(settings) {
	const n = Number(settings && settings.toolCallCheckIn);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 40;
}

// The setting commandEnvKeep (names a command may keep, default none) reaches the permission extension in PI_CRUST_ENV_KEEP as a JSON array of
// names. Only set when the list is not empty, and never taken from the inherited environment: the person's setting is the only source.
function childEnv(env, settings) {
	const out = { ...env, PI_CRUST_TOOL_CHECKIN: String(toolCheckIn(settings)) };
	delete out.PI_CRUST_ENV_KEEP;
	for (const k of ["PI_CRUST_PERMISSION_MODE", "PI_CRUST_ASK_SOCKET", "PI_CRUST_ASK_TOKEN"]) delete out[k]; // only a subagent gets these, from its parent (subagent-permissions.js)
	const keep = parseKeepList(settings && settings.commandEnvKeep);
	if (keep.length) out.PI_CRUST_ENV_KEEP = JSON.stringify(keep);
	return out;
}

// opts: { pi: { command, args }, cwd, env, settings, sessionRef? }. Returns the child process (the handle).
function start(opts, sink) {
	// The subagent tool is opt-in (settings.json subagents) and never replaces the person's own subagent extension.
	const sub = subagentExtensionArgs({ settings: opts.settings, env: opts.env, cwd: opts.cwd, exists: fs.existsSync });
	const args = ["--mode", "rpc", ...EXTENSIONS.flatMap((f) => ["-e", path.join(EXTENSION_DIR, f)]), ...sub.args];
	if (opts.sessionRef) args.push("--session", opts.sessionRef);
	const [cmd, cmdArgs] = [opts.pi.command, [...opts.pi.args, ...args]];
	// Windows: no process groups, and detached would open a console window.
	const proc = spawn(cmd, cmdArgs, { cwd: opts.cwd, env: childEnv(opts.env, opts.settings), stdio: ["pipe", "pipe", "pipe"], detached: !IS_WIN, windowsHide: true });
	const current = () => sink.isCurrent(proc);
	if (proc.pid) memguard.exclude(proc.pid);
	proc.once("exit", () => memguard.unexclude(proc.pid));
	proc.once("error", () => memguard.unexclude(proc.pid));
	let ready = false;
	const started = Date.now();
	const probe = setInterval(() => {
		if (ready || !current()) return clearInterval(probe);
		if (Date.now() - started > READY_TIMEOUT_MS) {
			clearInterval(probe);
			sink.exit(proc, { kind: "timeout", error: `Pi did not answer within ${READY_TIMEOUT_MS / 1000}s` });
			stop(proc);
			return;
		}
		if (proc.stdin.writable) proc.stdin.write(JSON.stringify({ id: PROBE_ID, type: "get_state" }) + "\n");
	}, PROBE_INTERVAL_MS);
	let buf = "";
	proc.stdout.setEncoding("utf8");
	proc.stdout.on("data", (chunk) => {
		if (!current()) return; // a replaced process
		buf += chunk;
		let nl;
		while ((nl = buf.indexOf("\n")) >= 0) {
			let line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				sink.stderr(proc, `Unparseable record: ${line.slice(0, 200)}`);
				continue;
			}
			// The callbacks are the app's code: when one throws, that is reported as what it is, never as a bad record, and the
			// lines after it are still delivered.
			try {
				if (record && record.id === PROBE_ID) {
					if (!ready) {
						ready = true;
						clearInterval(probe);
						sink.ready(proc, record.data || {});
					}
					continue;
				}
				sink.record(proc, record);
			} catch (e) {
				sink.stderr(proc, `Handling a record failed: ${e && e.message ? e.message : e}`);
			}
		}
	});
	proc.stderr.setEncoding("utf8");
	proc.stderr.on("data", (d) => {
		if (!current()) return; // a replaced process
		sink.stderr(proc, d);
	});
	proc.on("error", (e) => {
		clearInterval(probe);
		sink.exit(proc, { kind: "error", error: e.message, errorCode: e.code });
	});
	proc.on("exit", (code, signal) => {
		clearInterval(probe);
		sink.exit(proc, { kind: "exit", code, signal });
	});
	return proc;
}

// True when a record can be written (the process exists and its stdin is open).
function canSend(proc) {
	return !!proc && proc.stdin.writable;
}
// What the core may read of a handle: its pid (the worktree check) and whether it has ended.
function state(proc) {
	return { pid: proc.pid, exitCode: proc.exitCode, signalCode: proc.signalCode };
}
// Calls back once when the process ends.
function onceExit(proc, cb) {
	proc.once("exit", cb);
}
// What is left of the process tree (subagents, commands) after the process itself ended or is ending.
function killRemains(proc, { sync = false } = {}) {
	killTree(proc, true, { sync });
}
// One JSON record to Pi; false when not writable.
function send(proc, record) {
	if (!canSend(proc)) return false;
	proc.stdin.write(JSON.stringify(record) + "\n");
	return true;
}

module.exports = { start, stop, send, canSend, state, onceExit, killRemains, toolCheckIn, childEnv, PROBE_ID, PROBE_INTERVAL_MS, READY_TIMEOUT_MS };
