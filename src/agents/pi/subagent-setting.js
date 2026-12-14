// The "Subagents" setting (settings.json `subagents`, default false): whether a chat's Pi gets Pi Crust's bundled copy of Pi's
// subagent extension (src/pi-extension/subagent). Pure: the caller passes `exists` (a path -> boolean check), so it is testable.
// Someone's own subagent extension always wins: with one in place the bundled one is not added (two tools named "subagent" clash).
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { agentDir } = require("./subscriptions-main");

const BUNDLED = path.join(__dirname, "..", "..", "pi-extension", "subagent", "index.ts");

// Files and folders Pi auto-loads as an extension named "subagent" from one extensions folder.
const NAMES = ["subagent", "subagent.ts", "subagent.js", path.join("subagent", "index.ts"), path.join("subagent", "index.js")];

// Does the extension list in a settings object (`extensions`, `packages`: strings or { source }) mention "subagent"? Best effort.
function mentionsSubagent(settings) {
	const texts = [];
	for (const key of ["extensions", "packages"]) {
		const list = settings && settings[key];
		if (!Array.isArray(list)) continue;
		for (const e of list) texts.push(typeof e === "string" ? e : e && typeof e.source === "string" ? e.source : "");
	}
	return texts.some((t) => /subagent/i.test(t));
}

// Pi loads <cwd>/.pi/extensions and <cwd>/.pi/settings.json only for a trusted project (Pi's trust-manager.js): <agentDir>/trust.json maps
// folders to true/false, the nearest folder up the tree decides; without an entry, the user's `defaultProjectTrust` setting ("always" trusts).
// "Trust (this session only)" and a trust given by an extension are not stored anywhere we can read: such a project counts as NOT trusted here,
// so a project-only subagent extension is missed in that case (the bundled one is added next to it). Unreadable = not trusted.
function projectTrusted({ env, cwd, readFile, userSettings }) {
	let data;
	try {
		data = JSON.parse(readFile(path.join(agentDir(env), "trust.json")));
	} catch {
		data = null;
	}
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const key = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
		const entries = new Map(Object.keys(data).map((k) => [key(k), data[k]]));
		// Pi looks the folder up by its real path; a folder that cannot be resolved (or has no entry by its real path) uses the plain one.
		const starts = [];
		try {
			starts.push(fs.realpathSync.native(path.resolve(cwd)));
		} catch {
			// plain path only
		}
		starts.push(path.resolve(cwd));
		for (const start of starts) {
			for (let dir = start; ; dir = path.dirname(dir)) {
				const v = entries.get(key(dir));
				if (v === true || v === false) return v;
				if (path.dirname(dir) === dir) break;
			}
		}
	}
	return !!userSettings && userSettings.defaultProjectTrust === "always";
}

function readJson(readFile, file) {
	try {
		const v = JSON.parse(readFile(file));
		return v && typeof v === "object" ? v : null;
	} catch {
		return null; // missing or unreadable: ignore
	}
}

// The places Pi loads a user or project extension named "subagent" from (a project's only when `project` is true).
function ownCandidates({ env, cwd, project = true }) {
	const out = NAMES.map((n) => path.join(agentDir(env), "extensions", n));
	if (cwd && project) out.push(...NAMES.map((n) => path.join(cwd, ".pi", "extensions", n)));
	return out;
}

// -> { args: ["-e", file] | [], status: "off" | "bundled" | "own" }
function subagentExtensionArgs({ settings, env = process.env, cwd, exists, readFile = (f) => fs.readFileSync(f, "utf8") }) {
	if (!settings || settings.subagents !== true) return { args: [], status: "off" };
	const has = (p) => {
		try {
			return !!exists(p);
		} catch {
			return false;
		}
	};
	const userSettings = readJson(readFile, path.join(agentDir(env), "settings.json"));
	const project = !!cwd && projectTrusted({ env, cwd, readFile, userSettings });
	const own =
		ownCandidates({ env, cwd, project }).some(has) ||
		mentionsSubagent(userSettings) ||
		(project && mentionsSubagent(readJson(readFile, path.join(cwd, ".pi", "settings.json"))));
	return own ? { args: [], status: "own" } : { args: ["-e", BUNDLED], status: "bundled" };
}

module.exports = { subagentExtensionArgs, ownCandidates, mentionsSubagent, projectTrusted, BUNDLED };
