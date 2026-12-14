// "Subagents" row of the model & usage popover (context-panel.js) and the palette action: an opt-in switch for Pi's subagent tool
// (settings.json `subagents`, decided per chat start in src/agents/pi/subagent-setting.js). Running chats keep what they started with;
// a chat that is restarted or resumed picks the setting up too.
"use strict";

(() => {
	let st = null; // { enabled, status: "off" | "bundled" | "own", args }
	let told = false; // "Applies to chats started from now on" after a toggle
	let failed = false; // state() failed once: no endless refresh while the panel repaints
	const isOpen = () => typeof ctxOpen !== "undefined" && ctxOpen;
	const repaint = () => isOpen() && !$("#ctx-panel")?.contains(document.activeElement) && renderContextPanel();

	async function refresh() {
		try {
			st = await crust.subagents.state();
			failed = false;
		} catch {
			failed = true;
		}
		repaint();
		return st;
	}

	// Never throws: a failed write shows an error toast and leaves the row as it was.
	async function set(on) {
		try {
			st = await crust.subagents.set(on);
			told = true;
		} catch (e) {
			toast(`Could not change Subagents: ${e?.message || e}`, "error");
		}
		if (isOpen()) renderContextPanel();
		return st;
	}

	const toggle = () =>
		set(!st?.enabled).then((r) => {
			if (r) toast(`Subagents ${r.enabled ? "on" : "off"}: applies to chats started from now on`, "info");
		});

	function note() {
		if (!st) return failed ? "Could not read the setting" : "Checking…";
		if (st.enabled && st.status === "own") return "Uses your own subagent extension";
		if (told) return "Applies to chats started from now on";
		return st.enabled ? "Agents: scout, worker, reviewer, planner" : "Let Pi hand tasks to other agents";
	}

	function parts() {
		if (!st && !failed) refresh(); // once: a failure sets `failed`, so repainting does not ask again
		const head = el("div", "ctx-head ctx-models-head");
		head.append(el("span", "ctx-title", "Subagents"));
		const row = el("div", "sa-row");
		const b = el("button", "sa-pick");
		b.type = "button";
		b.id = "subagents-toggle";
		b.setAttribute("role", "switch");
		b.setAttribute("aria-checked", String(!!st?.enabled));
		b.disabled = !st;
		const text = el("span", "subs-text");
		text.append(el("span", "ctx-label", st?.enabled ? "On" : "Off"), el("span", "subs-detail", note()));
		b.append(el("span", `subs-dot ${st?.enabled ? "connected" : "none"}`), text);
		b.onclick = () => set(!st.enabled);
		row.append(b);
		return [head, row];
	}

	window.crustSubagents = { parts, refresh, set, state: () => st };

	const prev = window.crustPaletteActions;
	window.crustPaletteActions = () => [
		...(prev?.() || []),
		...(window.agentUi?.can("extensions") === false ? [] : [{ label: `Subagents: turn ${st?.enabled ? "off" : "on"}`, desc: "applies to chats started from now on", run: toggle }]),
	];
	refresh();

	selftestSteps.push(async ({ snap, wait }) => {
		const bad = [];
		const first = await refresh();
		const was = !!first?.enabled;
		const check = async (on) => {
			await set(on);
			openContextPanel();
			await wait(200);
			const btn = $("#subagents-toggle");
			const checked = btn?.getAttribute("aria-checked");
			const noteText = btn?.querySelector(".subs-detail")?.textContent || "";
			const s = await crust.subagents.state();
			const wantStatus = on ? (s.status === "own" ? "own" : "bundled") : "off";
			if (checked !== String(on)) bad.push(`row aria-checked=${checked} want ${on}`);
			if (s.enabled !== on || s.status !== wantStatus) bad.push(`state ${JSON.stringify(s)} want enabled=${on} status=${wantStatus}`);
			if (s.args !== (s.status === "bundled" ? 2 : 0)) bad.push(`args ${s.args} for status ${s.status}`);
			if (on && s.status === "own" ? !/own subagent extension/.test(noteText) : !/started from now on/.test(noteText)) bad.push(`note "${noteText}"`);
			await snap(`subagents-${on ? "on" : "off"}`);
			closeContextPanel();
		};
		await check(true);
		// The palette action flips it back.
		const action = window.crustPaletteActions().find((x) => /^Subagents: turn/.test(x.label));
		if (!action || !/turn off/.test(action.label)) bad.push(`palette label ${action?.label}`);
		else {
			await action.run();
			await wait(100);
			const s = await crust.subagents.state();
			if (s.enabled) bad.push("palette action did not turn it off");
		}
		await check(false);
		await set(was);
		console.error(`SELFTEST subagents: row, state and palette action -> ${bad.length ? "MISMATCH " + bad.join("; ") : "OK"}`);
	}, "subagents");
})();
