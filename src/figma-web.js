// Pure helper: a Figma design file open in Figma web (figma.com/design/<key>/<name>?node-id=12-34, also /file/) -> its file and selected layer.
// Figma's canvas is WebGL, so the picker reads the layer from the URL, where Figma keeps it (replaceState on every selection).
"use strict";
const { parseFigmaUrl } = require("./figma-selection");
const { nodeKey } = require("./figma-match");

// -> { key, name, nodeId: "12:34" | null } | null for any other URL. A branch URL (/design/<key>/branch/<branchKey>/<name>) gives the branch key.
function figmaWebSelection(url) {
	let u;
	try {
		u = new URL(String(url));
	} catch {
		return null;
	}
	if (!/^https?:$/.test(u.protocol) || !/^(www\.)?figma\.com$/i.test(u.hostname) || !/^\/(design|file)\//.test(u.pathname)) return null;
	const f = parseFigmaUrl(u.origin + u.pathname);
	if (!f) return null;
	let { key, name } = f;
	const b = /^branch\/([A-Za-z0-9]+)(?:\/(.*))?$/.exec(name);
	if (b) {
		key = b[1];
		name = (b[2] || "").trim() || key;
	}
	return { key, name, nodeId: nodeKey(u.searchParams.get("node-id")) || null };
}

module.exports = { figmaWebSelection };
