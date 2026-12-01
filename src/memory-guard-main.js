// Memory guard, main process: macOS counts everything Pi Crust starts (agents' bash commands, terminals, detached `nohup ... &` jobs
// that were reparented to launchd) as Pi Crust's memory. Every 30 s this lists the processes (async `ps`), finds the ones started from
// here, and warns the UI when one group of them (e.g. a whole `pnpm dev` stack) is huge. The pure parts are in memory-guard-logic.js.
//  - `memguard:alert` (to the UI): { id, name, command, pid, rssBytes, totalBytes, procCount, orphaned, background }
//  - memguard:stop(id)   -> { ok, gone?, pids?, error? }: a fresh sample, then SIGTERM (whole process group only when it is all ours); own groups get a verified SIGKILL after 5 s, background groups never automatically: `memguard:stuck` to the UI, which offers memguard:forceQuit(id)
//  - memguard:ignore(id) -> silences that group until it doubles
// Background groups (ppid 1, our uid, not an app or system process) are found too: see buildBackgroundGroups. Never signals Pi Crust itself, its helpers, pid 1 or anything that is not tracked. POSIX only (darwin, linux).
// Env (selftest and tuning): PI_CRUST_MEMGUARD_LIMIT_MB (single-group limit, total limit is twice that), PI_CRUST_MEMGUARD_INTERVAL_MS (selftest only).
"use strict";

const { execFile, spawn } = require("node:child_process");
const os = require("node:os");
const L = require("./memory-guard-logic");

const PS_ARGS = ["-A", "-o", "pid=,ppid=,pgid=,uid=,rss=,lstart=,command="];
const KILL_GRACE_MS = 5000;

// Live pids of the agents (Pi, the Claude engine): never a group root, never in a stop set. Their descendants can still be groups.
// Registered where the agents are spawned (src/agents/*), removed on exit.
const excluded = new Set();
const exclude = (pid) => Number.isInteger(pid) && excluded.add(pid);
const unexclude = (pid) => excluded.delete(pid);

const warned = new Set();
function warnOnce(kind, msg) {
	if (warned.has(kind)) return;
	warned.add(kind);
	console.warn(`[memguard] ${msg}`);
}

function listProcesses() {
	return new Promise((resolve) => {
		const child = execFile("ps", PS_ARGS, { maxBuffer: 16e6, timeout: 10_000, env: { ...process.env, LC_ALL: "C" } }, (err, stdout) => {
			if (err) {
				warnOnce(`ps:${err.killed ? "timeout" : err.code || "error"}`, `ps failed (${err.killed ? "timeout" : err.code || err.message}); no memory checks until it works`);
				return resolve(null);
			}
			const procs = L.parsePs(String(stdout)).filter((p) => p.pid !== child.pid); // not our own ps
			if (!procs.length) warnOnce("ps:empty", "ps gave no parsable lines; no memory checks");
			resolve(procs.length ? procs : null);
		});
	});
}

function register(ctx) {
	if (process.platform !== "darwin" && process.platform !== "linux") return;
	const state = { tracked: new Map(), alerted: new Map(), ignored: new Map() };
	let packaged = true;
	try {
		packaged = require("electron").app.isPackaged;
	} catch {}
	const limitMb = ctx.selftest || !packaged ? Number(process.env.PI_CRUST_MEMGUARD_LIMIT_MB) || 0 : 0;
	const intervalMs = Math.max(500, Number(ctx.selftest && process.env.PI_CRUST_MEMGUARD_INTERVAL_MS) || 30_000);
	let groups = [];
	let running = null;
	const pending = new Map(); // id -> snap of background groups that got SIGTERM and were still alive after the grace time

	// The one sampling path: everything that writes `state` / `groups` runs through exclusive(), one at a time.
	function exclusive(fn) {
		const p = (running || Promise.resolve()).catch(() => {}).then(fn);
		running = p;
		p.then(
			() => running === p && (running = null),
			() => running === p && (running = null),
		);
		return p;
	}

	async function sample() {
		const procs = await listProcesses();
		if (!procs) return null;
		const ours = L.computeOurs(procs, process.pid, state);
		const me = procs.find((p) => p.pid === process.pid);
		const mainPgid = me ? me.pgid : null;
		const own = L.buildGroups(ours, { rootPid: process.pid, appExe: process.execPath, mainPgid, excluded });
		const uid = typeof process.getuid === "function" ? process.getuid() : null;
		const bg = L.buildBackgroundGroups(procs, ours, { uid, rootPid: process.pid, appExe: process.execPath, mainStartMs: me ? me.startMs : 0, excluded }).map((g) => ({ ...g, mainPgid }));
		groups = [...own, ...bg];
		const stoppable = own.reduce((a, g) => a + g.rssBytes, 0);
		const totalAll = ours.reduce((a, p) => a + p.rssKb * 1024, 0);
		return { procs, groups, mainPgid, totalBytes: totalAll, stoppableBytes: stoppable, selfBytes: Math.max(0, totalAll - stoppable) };
	}

	// A sample that is still running is joined, not repeated.
	function tick() {
		if (running) return running;
		return exclusive(async () => {
			try {
				const s = await sample();
				if (!s) return;
				const lim = L.limits({ totalRamBytes: os.totalmem(), limitMb });
				for (const g of L.decideAlerts(s.groups, s.stoppableBytes, lim, state, Date.now(), s.selfBytes)) {
					if (g.self) {
						console.warn(`[memguard] Pi Crust's own processes use ${Math.round(g.rssBytes / L.MB)} MB`);
						ctx.send("memguard:alert", { id: "self", self: true, rssBytes: g.rssBytes, totalBytes: s.totalBytes });
						continue;
					}
					const alert = { id: g.id, name: L.redact(g.name), command: L.redact(g.rootCommand), pid: g.pid, rssBytes: g.rssBytes, totalBytes: s.totalBytes, procCount: g.procCount, orphaned: g.orphaned, background: !!g.background };
					console.warn(`[memguard] ${Math.round(g.rssBytes / L.MB)} MB in ${g.procCount} process(es) started from Pi Crust (pid ${g.pid}${g.background ? ", background, no app owns it" : g.orphaned ? ", orphaned" : ""}): ${alert.name}; stoppable: ${Math.round(s.stoppableBytes / L.MB)} MB`);
					ctx.send("memguard:alert", alert);
				}
			} catch (e) {
				console.warn("[memguard] sample failed:", e && e.message);
			}
		});
	}

	const alive = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (e) {
			return e.code === "EPERM";
		}
	};
	const signal = (pid, sig) => {
		try {
			process.kill(pid, sig);
		} catch {}
	};
	const opts = () => ({ rootPid: process.pid, excluded });

	// SIGKILL only what a fresh sample shows as the same process (pid + command + start time + process group as sampled).
	async function killVerified(snap) {
		const procs = await listProcesses();
		if (!procs) return { ok: false, error: "sample failed", killed: 0 };
		const pids = L.matchingPids(snap, procs, opts());
		for (const p of pids) signal(p, "SIGKILL");
		return { ok: true, killed: pids.length };
	}

	// One fresh sample, then the plan, then the signals. Never uses an older sample: when this one fails nothing is signalled.
	function stop(id) {
		return exclusive(async () => {
			const s = await sample();
			if (!s) return { ok: false, error: "sample failed" };
			const g = s.groups.find((x) => x.id === id);
			if (!g) return { ok: false, gone: true };
			const plan = L.stopPlan(g, s.procs, { rootPid: process.pid, mainPgid: s.mainPgid, excluded });
			if (!plan.pids.length) return { ok: true, pids: 0 };
			if (plan.pgid) signal(-plan.pgid, "SIGTERM");
			for (const p of plan.pids) signal(p, "SIGTERM");
			console.warn(`[memguard] stopping ${plan.pids.length} process(es) of "${L.redact(g.name, 80)}"${plan.pgid ? " (process group)" : ""}`);
			const snap = new Map(plan.pids.map((p) => [p, g.snap.get(p)]));
			const t = setTimeout(async () => {
				try {
					const procs = await listProcesses();
					if (!procs || !L.matchingPids(snap, procs, opts()).length) return;
					if (!g.background) return void (await killVerified(snap));
					// A background job gets SIGTERM only; what ignores it is the person's call (Force quit).
					pending.set(id, snap);
					ctx.send("memguard:stuck", { id, name: L.redact(g.name), command: L.redact(g.rootCommand) });
				} catch {}
			}, KILL_GRACE_MS);
			t.unref();
			return { ok: true, pids: plan.pids.length, background: !!g.background };
		});
	}

	ctx.ipcMain.handle("memguard:forceQuit", async (_e, id) => {
		const snap = pending.get(id);
		if (!snap) return { ok: false, gone: true };
		const r = await killVerified(snap);
		if (r.ok) pending.delete(id);
		return r;
	});
	ctx.ipcMain.handle("memguard:stop", (_e, id) => (typeof id === "string" ? stop(id) : { ok: false }));
	ctx.ipcMain.handle("memguard:ignore", (_e, id) => {
		const g = groups.find((x) => x.id === id);
		L.ignoreGroup(state, String(id), g ? g.rssBytes : Infinity);
		return { ok: true };
	});

	// Selftest only: a detached job that outlives its shell (so it is orphaned to launchd), a forced sample, and a clean-up.
	if (ctx.selftest) {
		ctx.ipcMain.handle("memguard:selftestSpawn", (_e, immediate) =>
			new Promise((resolve) => {
				const delay = immediate ? "" : "; sleep 3"; // immediate: orphaned at once, so no sample ever sees it as a descendant
				const script = `nohup node -e "const b=Buffer.alloc(150e6,1);setInterval(()=>b[0]++,1000)" >/dev/null 2>&1 & echo $!${delay}`;
				const c = spawn("sh", ["-c", script], { stdio: ["ignore", "pipe", "ignore"] });
				let out = "";
				c.stdout.on("data", (d) => {
					out += d;
					const m = /^(\d+)\n/.exec(out);
					if (m) resolve(Number(m[1]));
				});
				c.on("error", () => resolve(0));
			}),
		);
		ctx.ipcMain.handle("memguard:selftestSample", () => tick().then(() => true));
		ctx.ipcMain.handle("memguard:selftestAlive", (_e, pid) => alive(Number(pid)));
		ctx.ipcMain.handle("memguard:selftestKill", (_e, pid) => (signal(Number(pid), "SIGKILL"), true));
	}

	setTimeout(() => {
		tick();
		setInterval(tick, intervalMs).unref();
	}, intervalMs).unref();
}

module.exports = { register, exclude, unexclude };
