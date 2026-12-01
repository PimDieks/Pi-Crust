// Memory guard, pure logic: which processes were started from Pi Crust, how much memory each started group uses, and when to warn.
// macOS (and Linux) attribute every process Pi Crust started to Pi Crust, even detached ones (`nohup pnpm dev &`) that were
// reparented to launchd. Main side: memory-guard-main.js.
"use strict";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const REPEAT_MS = 15 * 60_000;
const GROWTH = 1.25;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "tcsh", "csh", "env", "nohup", "sudo", "time", "caffeinate"]);

// `ps -A -o pid=,ppid=,pgid=,uid=,rss=,lstart=,command=` (LC_ALL=C: lstart is "Thu Mar  5 12:34:56 2026", always five words)
// -> [{ pid, ppid, pgid, uid, rssKb, startMs, command }]
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*?)\s*$/;
function parsePs(text) {
	const out = [];
	for (const line of String(text || "").split("\n")) {
		const m = PS_LINE.exec(line);
		if (m) out.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], uid: +m[4], rssKb: +m[5], startMs: Date.parse(m[6]) || 0, command: m[7] });
	}
	return out;
}

// Likely secrets out of a command line before it is logged or shown; at most 200 characters.
function redact(command, max = 200) {
	let c = String(command || "");
	c = c.replace(/(--?[A-Za-z-]*(?:token|password|passwd|secret|key)[A-Za-z-]*)(\s+|=)(\S+)/gi, "$1$2***");
	c = c.replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Za-z0-9_]*)=(\S+)/g, "$1=***");
	return c.length > max ? `${c.slice(0, max - 1)}…` : c;
}

const baseName = (command) => {
	const w = command.trim().split(/\s+/)[0] || "";
	return w.slice(w.lastIndexOf("/") + 1);
};

// A Pi Crust Electron process (main, helpers): never stopped by the guard.
function isElectron(command, appExe) {
	if (/Pi Crust Helper|Electron Helper|Pi Crust\.app\/Contents\/MacOS\/Pi Crust/.test(command)) return true;
	if (appExe && command.includes(appExe)) return true;
	return /\/Electron(\.app\/Contents\/MacOS\/Electron)?( |$)/.test(command);
}
// The agent itself (pi, claude): stopping it would be wrong; its children are fine.
function isAgent(command) {
	const b = baseName(command);
	if (b === "pi" || b === "claude") return true;
	return /^(node|bun)$/.test(b) && /(pi-coding-agent|claude-code|claude-agent-sdk)/.test(command);
}
const isShell = (command) => SHELLS.has(baseName(command).replace(/^-/, ""));

// state: { tracked: Map<pid, { command, startMs }> } (kept across samples). Returns our processes and updates state.tracked.
function computeOurs(procs, rootPid, state) {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	const kids = new Map();
	for (const p of procs) (kids.get(p.ppid) || kids.set(p.ppid, []).get(p.ppid)).push(p);
	const ours = new Set();
	const walk = (pid) => {
		for (const k of kids.get(pid) || []) if (!ours.has(k.pid) && k.pid !== 1) (ours.add(k.pid), walk(k.pid));
	};
	if (byPid.has(rootPid)) ours.add(rootPid);
	walk(rootPid);
	// Tracked earlier (so orphans too): still alive and the same command (else the pid was reused: dropped), plus their descendants.
	for (const [pid, command] of state.tracked || []) {
		const p = byPid.get(pid);
		if (!p || p.command !== command.command || p.startMs !== command.startMs || pid === 1 || pid === rootPid) continue;
		ours.add(pid);
		walk(pid);
	}
	state.tracked = new Map([...ours].map((pid) => [pid, { command: byPid.get(pid).command, startMs: byPid.get(pid).startMs }]));
	return [...ours].map((pid) => byPid.get(pid));
}

const snapOf = (members) => new Map(members.map((m) => [m.pid, { command: m.command, startMs: m.startMs, pgid: m.pgid }]));

// Top-level groups: a process of ours whose parent is not ours (orphan), or is Pi Crust / the agent, is a group root; the group is that
// process and every tracked descendant. Electron processes, the agent and `excluded` pids (the agents' live pids) are never roots or
// members (their descendants can still be groups). A root that is a shell started by Pi Crust itself (a terminal's pty shell) is never
// stopped: the stop set is what runs under it. Biggest first.
function buildGroups(ours, { rootPid, appExe, mainPgid, excluded: ex } = {}) {
	const set = new Map(ours.map((p) => [p.pid, p]));
	const kids = new Map();
	for (const p of ours) (kids.get(p.ppid) || kids.set(p.ppid, []).get(p.ppid)).push(p);
	const excluded = (p) => p.pid === rootPid || (ex && ex.has(p.pid)) || isElectron(p.command, appExe) || isAgent(p.command);
	const groups = [];
	for (const p of ours) {
		if (excluded(p)) continue;
		const parent = set.get(p.ppid);
		if (parent && !excluded(parent)) continue;
		const members = [];
		const walk = (q, depth) => {
			members.push({ ...q, depth });
			for (const k of kids.get(q.pid) || []) if (!excluded(k)) walk(k, depth + 1);
		};
		walk(p, 0);
		const terminalShell = isShell(p.command) && p.ppid === rootPid;
		const stop = terminalShell ? members.filter((m) => m.pid !== p.pid) : members;
		if (!stop.length) continue; // an idle terminal: nothing to stop
		const named = stop.find((m) => !isShell(m.command)) || stop[0];
		groups.push({
			id: `${p.pid}:${p.command}`,
			pid: p.pid,
			pgid: p.pgid,
			rootCommand: p.command,
			name: named.command,
			rssBytes: stop.reduce((a, m) => a + m.rssKb * 1024, 0),
			procCount: stop.length,
			orphaned: p.ppid === 1 || !parent,
			terminalShell,
			pids: stop.sort((a, b) => b.depth - a.depth).map((m) => m.pid), // descendants first
			snap: snapOf(stop),
			mainPgid,
		});
	}
	return groups.sort((a, b) => b.rssBytes - a.rssBytes);
}

// Background groups: processes that nobody tracks (orphaned to launchd within milliseconds, e.g. `nohup pnpm dev &` from an agent's bash
// tool), owned by us (uid), not an app or a system service. Each plus its same-user descendants is a group. Not part of "ours".
const SYSTEM_PATH = /^(\/System\/|\/usr\/libexec\/|\/usr\/sbin\/|\/sbin\/|\/Library\/Apple\/)/;
// App bundles and frameworks (also as relative paths, e.g. Squirrel's "Contents/Frameworks/...") belong to an app, not to a dev job.
const isSystemCommand = (command) => SYSTEM_PATH.test(command.trim()) || /\.app\/|\.framework\/|^Contents\//.test(command.trim());
// Long-running user services that are meant to outlive any app: never offered for stopping (executable basename, lower case).
const SERVICE = /^(tmux|screen|mosh-server|ssh-agent|gpg-agent|.*-agent|qemu-system-.*|limactl|colima.*|lima.*|ollama|postgres|postmaster|mysqld|mariadbd|redis-server|mongod|docker|com\.docker\..*|containerd.*)$/;
function isKnownService(command) {
	const first = command.trim().split(/\s+/)[0] || "";
	const b = first.slice(first.lastIndexOf("/") + 1).replace(/^-/, "").replace(/:$/, "").toLowerCase();
	if (SERVICE.test(b)) return true;
	return /(^|\/)(tmux|screen|mosh-server|ssh-agent|gpg-agent|ollama|postgres|mysqld|mariadbd|redis-server|mongod|colima|limactl|dockerd?|containerd[\w-]*)( |:|$)/i.test(command.trim());
}
// Only a root that started after Pi Crust itself (mainStartMs) counts: something older was not started from here.
function buildBackgroundGroups(procs, ours, { uid, rootPid, appExe, mainStartMs, excluded: ex } = {}) {
	if (uid == null || !(mainStartMs > 0)) return [];
	const mine = new Set(ours.map((p) => p.pid));
	const kids = new Map();
	for (const p of procs) (kids.get(p.ppid) || kids.set(p.ppid, []).get(p.ppid)).push(p);
	const skip = (q) => q.pid === rootPid || (ex && ex.has(q.pid)) || mine.has(q.pid);
	const groups = [];
	for (const p of procs) {
		if (p.ppid !== 1 || p.pid <= 1 || p.uid !== uid || skip(p)) continue;
		if (!(p.startMs >= mainStartMs)) continue;
		if (isSystemCommand(p.command) || isElectron(p.command, appExe) || isAgent(p.command) || isKnownService(p.command)) continue;
		const members = [];
		const seen = new Set([p.pid]);
		const walk = (q, depth) => {
			members.push({ ...q, depth });
			for (const k of kids.get(q.pid) || []) {
				if (seen.has(k.pid) || skip(k) || k.uid !== uid || isElectron(k.command, appExe)) continue;
				seen.add(k.pid);
				walk(k, depth + 1);
			}
		};
		walk(p, 0);
		const named = members.find((m) => !isShell(m.command)) || members[0];
		groups.push({
			id: `${p.pid}:${p.command}`,
			pid: p.pid,
			pgid: p.pgid,
			rootCommand: p.command,
			name: named.command,
			rssBytes: members.reduce((a, m) => a + m.rssKb * 1024, 0),
			procCount: members.length,
			orphaned: true,
			background: true,
			pids: members.sort((a, b) => b.depth - a.depth).map((m) => m.pid),
			snap: snapOf(members),
		});
	}
	return groups.sort((a, b) => b.rssBytes - a.rssBytes);
}

// What Stop may signal, from a FRESH sample: only pids that are in the group and still the same process (command + start time + group id
// as when the group was built). `pgid` is set (kill the whole process group) only when every process of that group in the sample is in
// the stop set, and it is not Pi Crust's own group, 1, or Pi Crust's pid; otherwise each pid is signalled alone.
function stopPlan(g, procs, { rootPid, mainPgid, excluded: ex } = {}) {
	const pids = matchingPids(g.snap, procs, { rootPid, excluded: ex });
	const set = new Set(pids);
	const inGroup = procs.filter((p) => p.pgid === g.pgid);
	const whole = g.pgid > 1 && g.pgid !== mainPgid && g.pgid !== rootPid && inGroup.length > 0 && inGroup.every((p) => set.has(p.pid));
	return { pids, pgid: whole ? g.pgid : null };
}
// pids of `snap` (Map pid -> { command, startMs, pgid }) that are still alive in `procs` as that same process.
function matchingPids(snap, procs, { rootPid, excluded: ex } = {}) {
	const out = [];
	for (const p of procs) {
		const s = snap.get(p.pid);
		if (!s || p.pid <= 1 || p.pid === rootPid || (ex && ex.has(p.pid))) continue;
		if (p.command === s.command && p.startMs === s.startMs && p.pgid === s.pgid) out.push(p.pid);
	}
	return out;
}

// limitMb: the single-group limit in MB (selftest / env); the total limit is twice that.
function limits({ totalRamBytes, limitMb } = {}) {
	if (limitMb > 0) return { group: limitMb * MB, total: 2 * limitMb * MB };
	return { group: Math.max(8 * GB, 0.25 * totalRamBytes), total: 0.5 * totalRamBytes };
}

// state.alerted: Map<id, { rss, at }>, state.ignored: Map<id, rss>. Returns the groups to alert about, biggest first.
// totalOwnBytes: what the stoppable (own) groups use together. selfBytes: Pi Crust's own processes (main, helpers, agent): never stopped, so
// when they are what is big the answer is an info alert { id: "self", self: true } and no group.
function decideAlerts(groups, totalOwnBytes, lim, state, now = Date.now(), selfBytes = 0) {
	state.alerted ||= new Map();
	state.ignored ||= new Map();
	const live = new Set([...groups.map((g) => g.id), "self"]);
	for (const m of [state.alerted, state.ignored]) for (const id of m.keys()) if (!live.has(id)) m.delete(id);
	let hits = groups.filter((g) => g.rssBytes > lim.group);
	const own = groups.filter((g) => !g.background); // background groups only count against the single-group limit
	const sum = own.reduce((a, g) => a + g.rssBytes, 0);
	const total = Math.max(totalOwnBytes, sum);
	if (!hits.length && total > lim.total && own.length && own[0].rssBytes >= 0.25 * total) hits = [own[0]];
	if (!hits.length && selfBytes > lim.total) hits = [{ id: "self", self: true, rssBytes: selfBytes }];
	return hits.filter((g) => {
		const ig = state.ignored.get(g.id);
		if (ig != null && g.rssBytes < ig * 2) return false;
		const last = state.alerted.get(g.id);
		if (last && g.rssBytes < last.rss * GROWTH && now - last.at < REPEAT_MS) return false;
		state.alerted.set(g.id, { rss: g.rssBytes, at: now });
		return true;
	});
}
function ignoreGroup(state, id, rssBytes) {
	(state.ignored ||= new Map()).set(id, rssBytes);
}

module.exports = { parsePs, redact, computeOurs, buildGroups, buildBackgroundGroups, isSystemCommand, isKnownService, stopPlan, matchingPids, limits, decideAlerts, ignoreGroup, isElectron, isAgent, isShell, GB, MB };
