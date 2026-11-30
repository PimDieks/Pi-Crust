// Element picker for a Figma design file in Figma web (main process). The canvas is WebGL, so there is nothing to hit-test: the person
// selects a layer in Figma, and Enter reads it from the page URL (figma-web.js). Keys are caught in main (before-input-event) so Figma
// never sees them (in Figma, Enter selects the children and Shift+Enter the parent).
"use strict";
const { figmaWebSelection } = require("./figma-web");
const { figmaUrl, attr } = require("./figma-selection");

const HINT = "pi: select a layer in Figma · Enter to add it · Shift+Enter to add and keep picking · Esc to cancel";
const BANNER = String.raw`(function (t) {
  var h = document.getElementById('__pi-figma-hint');
  if (t === null) { if (h) h.remove(); return; }
  if (!h) {
    h = document.createElement('div');
    h.id = '__pi-figma-hint';
    h.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;top:8px;left:50%;transform:translateX(-50%);background:#111;color:#fff;font:12px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.3)';
    document.documentElement.append(h);
  }
  if (h.textContent !== t) h.textContent = t;
})`;

let cancelNow = null;
const cancelFigmaPick = () => {
	if (!cancelNow) return false;
	cancelNow();
	return true;
};

const block = (key, name, nodeId) => `<figma-node url="${attr(figmaUrl(key, name, nodeId))}" file-key="${attr(key)}" node-id="${attr(nodeId)}" name="${attr(name)}" source="figma-web"></figma-node>`;

// Resolves { text, items, count, raw } (Enter), or { cancelled: true } (Esc, a tab that goes away, the second press: that one in picker.js).
function pickFigmaWeb(wc, { interval = 300, timeout = 5 * 60 * 1000 } = {}) {
	return new Promise((resolve) => {
		const start = figmaWebSelection(wc.getURL());
		const picked = [];
		let flash = "";
		let flashUntil = 0;
		let done = false;
		const show = (t) => (wc.isDestroyed() ? null : wc.executeJavaScript(`${BANNER}(${JSON.stringify(t)})`, true).catch(() => {}));
		const label = () => {
			if (Date.now() < flashUntil) return flash;
			const cur = figmaWebSelection(wc.getURL());
			const parts = [HINT];
			if (cur && cur.nodeId) parts.push(`selected ${cur.nodeId}`);
			if (picked.length) parts.push(`${picked.length} added`);
			return parts.join(" · ");
		};
		const finish = (r) => {
			if (done) return;
			done = true;
			clearInterval(timer);
			clearTimeout(limit);
			cancelNow = null;
			if (!wc.isDestroyed()) {
				wc.removeListener("before-input-event", onKey);
				wc.removeListener("did-navigate", onGone);
				wc.removeListener("destroyed", onGone);
				wc.removeListener("render-process-gone", onGone);
				show(null);
			}
			resolve(r);
		};
		const result = () => {
			if (!picked.length) return { cancelled: true };
			const items = picked.map((p) => block(p.key, p.name, p.nodeId));
			return { text: items.join("\n\n") + "\n\n", items, count: items.length, raw: picked.map((p) => ({ ...p, source: "figma-web", url: figmaUrl(p.key, p.name, p.nodeId) })) };
		};
		const onGone = () => finish(picked.length ? result() : { cancelled: true });
		const add = (sel) => {
			if (!picked.some((p) => p.key === sel.key && p.nodeId === sel.nodeId)) picked.push({ key: sel.key, name: sel.name, nodeId: sel.nodeId });
		};
		const onKey = (event, input) => {
			if (input.key !== "Enter" && input.key !== "Escape") return;
			event.preventDefault(); // Figma never sees it (keyUp too)
			if (input.type !== "keyDown" || input.isAutoRepeat) return;
			if (input.key === "Escape") return finish({ cancelled: true });
			const sel = figmaWebSelection(wc.getURL());
			if (!sel || !sel.nodeId) {
				flash = "pi: select a layer first";
				flashUntil = Date.now() + 1500;
				show(flash);
				return;
			}
			add(sel);
			if (!input.shift) return finish(result());
			flash = `pi: ${picked.length} added · select the next layer · Enter to finish · Esc to cancel`;
			flashUntil = Date.now() + 1500;
			show(flash);
		};
		const tick = () => {
			const cur = figmaWebSelection(wc.getURL());
			if (!cur || cur.key !== start.key) return onGone(); // another page or file
			show(label());
		};
		cancelNow = () => finish({ cancelled: true });
		wc.on("before-input-event", onKey);
		wc.on("did-navigate", onGone);
		wc.on("destroyed", onGone);
		wc.on("render-process-gone", onGone);
		const timer = setInterval(tick, interval);
		const limit = setTimeout(() => finish({ cancelled: true }), timeout);
		wc.focus();
		show(label());
	});
}

module.exports = { pickFigmaWeb, cancelFigmaPick, block, HINT };
