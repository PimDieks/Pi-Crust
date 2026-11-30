"use strict";
// Main side of the self-test step `figma-pick` (selftest only, see figma-pick-selftest.js). It answers https://www.figma.com/... on the Viewer's
// web session with a stub page (no network), and sends real key events to the active tab's page. Everything under test (the pick, the
// before-input-event keys, the banner, the IPC) is the real thing.
const { WEB_PARTITION } = require("./viewer-tabs-main");

// The stub: records the keydowns it receives; select(id) moves the URL the way Figma does (replaceState).
const PAGE = `<!doctype html><meta charset="utf-8"><title>Figma stub</title><body style="font:16px sans-serif;margin:24px"><h1>Figma stub</h1>
<script>window.__keys=[];addEventListener("keydown",function(e){window.__keys.push((e.shiftKey?"Shift+":"")+e.key)},true);
window.__select=function(id){history.replaceState(null,"",location.pathname+(id?"?node-id="+id+"&t=abc":""))}</script>`;

function register({ ipcMain, viewerTabs, session }) {
	let on = false;
	const ses = () => session.fromPartition(WEB_PARTITION);
	ipcMain.handle("figmapick:selftest", async (_e, arg) => {
		const op = arg && typeof arg === "object" ? arg.op : arg;
		if (op === "start") {
			if (!on) {
				ses().protocol.handle("https", (req) => (/^https:\/\/www\.figma\.com\/(design|file)\//.test(req.url) ? new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("not found", { status: 404 })));
				on = true;
			}
			return { ok: true };
		}
		if (op === "key") {
			const v = viewerTabs.viewOf(viewerTabs.list().activeId);
			if (!v || v.webContents.isDestroyed()) return { error: "no active view" };
			v.webContents.focus();
			const modifiers = arg.shift ? ["shift"] : [];
			v.webContents.sendInputEvent({ type: "keyDown", keyCode: arg.key, modifiers });
			v.webContents.sendInputEvent({ type: "keyUp", keyCode: arg.key, modifiers });
			return { ok: true };
		}
		if (op === "listeners") {
			const v = viewerTabs.viewOf(viewerTabs.list().activeId);
			return { count: v && !v.webContents.isDestroyed() ? v.webContents.listenerCount("before-input-event") : -1 };
		}
		if (op === "stop") {
			if (on) { try { ses().protocol.unhandle("https"); } catch { /* gone */ } on = false; }
			return { ok: true };
		}
		return { error: "unknown op" };
	});
}

module.exports = { register };
