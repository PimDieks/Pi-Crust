// Pure helpers for the bundled subagent extension: which model a "tier" (cheap | standard | strong) runs on, and how the agent list
// and the delegation guidance are written for the main model. No Pi imports, so it is testable with node --test.
"use strict";

const CHEAP = /haiku|mini|flash|nano|small|lite/i;
const STRONG = /opus|(^|[-/])pro(\b|$)|-pro\b|(^|[-/])o3(?!-mini)|(^|[-/])o4(?!-mini)/i;
const STANDARD = /sonnet|gpt-5|gpt-4\.1|gpt-4o|codex/i;
const RANK = { cheap: 0, standard: 1, strong: 2 };

// Which tier an id looks like, or null when it matches none of the patterns.
function classify(id) {
	const s = String(id || "");
	if (CHEAP.test(s)) return "cheap";
	if (STRONG.test(s)) return "strong";
	if (STANDARD.test(s)) return "standard";
	return null;
}

// Numbers in an id that make up its version (dates like 20250929 are not part of it): "claude-opus-4-5" -> [4, 5], "gpt-5.2" -> [5, 2].
function versionOf(id) {
	return (String(id).match(/\d+/g) || []).filter((n) => n.length < 6).map(Number);
}
function compareVersions(a, b) {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const d = (a[i] ?? -1) - (b[i] ?? -1);
		if (d) return d;
	}
	return 0;
}

// The model id (as "provider/id") a tier should run on, or undefined = use the chat's model (no --model).
// `models`: the available (authenticated) models [{ provider, id }]; `current`: the chat's model { provider, id }.
// Only the chat model's provider is used. Cheap never picks something stronger than the chat model, strong never something cheaper.
function resolveTierModel(tier, models, current) {
	if (!RANK.hasOwnProperty(tier) || !current || !current.provider || !Array.isArray(models)) return undefined;
	const currentClass = classify(current.id);
	// The chat model is already as cheap (or as strong) as the tier asks for: stay on it.
	if (tier === "cheap" && currentClass === "cheap") return undefined;
	if (tier === "strong" && currentClass === "strong") return undefined;
	// Standard: only step down from a strong model; from a cheap or unknown one stay.
	if (tier === "standard" && currentClass !== "strong") return undefined;
	const pool = models.filter((m) => m && m.provider === current.provider && typeof m.id === "string" && classify(m.id) === tier);
	if (pool.length === 0) return undefined;
	pool.sort((a, b) => compareVersions(versionOf(b.id), versionOf(a.id)) || a.id.length - b.id.length); // newest, then the alias without a date
	const best = pool[0];
	if (best.id === current.id) return undefined;
	// Chat model of an unknown class: do not swap it for a cheap one if it might be cheaper already, only go for the tier when it is a clear class.
	if (tier === "strong" && currentClass === null) return undefined;
	return `${best.provider}/${best.id}`;
}

function oneLine(s, max) {
	const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
	return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// The agent list for the system prompt. `agents`: [{ name, source, description, model? }] (model = what it runs on, or "" for the chat's).
function formatAgentsForPrompt(agents, max = 12) {
	if (!agents || agents.length === 0) return "";
	const lines = agents.slice(0, max).map((a) => `- ${oneLine(a.name, 40)} (${a.source}, ${a.model ? oneLine(a.model, 60) : "this chat's model"}): ${oneLine(a.description, 150)}`);
	if (agents.length > max) lines.push(`- … and ${agents.length - max} more`);
	return ["Available subagents (for the subagent tool):", ...lines].join("\n");
}

const GUIDANCE = [
	"Subagent guidance (lowest precedence: the project's AGENTS.md/CLAUDE.md, skills and the user's own instructions always win over this):",
	"Delegate with the subagent tool and pick the agent per task: scout for searching, file lookup and recon; worker for routine implementation, edits and tests; reviewer for code review; planner for design and hard multi-step plans.",
	"Only use agents that are listed above.",
	"Run independent tasks in parallel; use a chain when one step's output feeds the next.",
	"Do trivial things yourself.",
	"Give each agent a self-contained brief: it does not see this conversation.",
	"Summarize the results for the user.",
].join("\n");

module.exports = { classify, resolveTierModel, formatAgentsForPrompt, oneLine, GUIDANCE };
