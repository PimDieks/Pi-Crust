// Self-test step `figma-pick`: the 🎯 pick on a Figma design file in Figma web (src/figma-pick.js, figma-web.js, picker.js). The main side answers
// https://www.figma.com/ with a stub page whose URL changes with history.replaceState, as Figma does on a selection. Checks: the banner, Enter
// with nothing selected, Shift+Enter then Enter gives two blocks, Esc and the second press cancel, the page never gets the keys, Tweak gets an
// error, and everything is cleaned up. Run: npm run selftest -- figma-pick   (set PI_CRUST_VT_SHOTDIR for a screenshot of the banner).
"use strict";

selftestSteps.push(async () => {
	const check = (name, ok, detail) => console.error(`SELFTEST figma-pick ${name}: ${ok ? "OK" : "MISMATCH" + (detail === undefined ? "" : " (" + String(detail).slice(0, 300) + ")")}`);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const B = crust.browser;
	const F = (op) => crust.selftest.figmaPick(op);
	const T = (op) => crust.selftest.viewerTabs(op);
	const until = async (fn, ms = 5000) => {
		for (let t = 0; t < ms; t += 100) {
			if (await fn()) return true;
			await sleep(100);
		}
		return !!(await fn());
	};
	let tab = null;
	const js = async (code) => (await T({ op: "js", tab, code })).value;
	const banner = () => js("(document.getElementById('__pi-figma-hint')||{}).textContent||''");
	const keys = async () => JSON.stringify(await js("window.__keys"));
	const sel = (id) => js(`window.__select(${JSON.stringify(id)})`);
	const key = (k, shift) => F({ op: "key", key: k, shift: !!shift });
	const shot = async (name) => {
		const r = await T({ op: "shot", what: "view" });
		if (r.view) await T({ op: "saveShot", name, dataUrl: r.view });
	};
	const fin = (p) => Promise.race([p, sleep(8000).then(() => ({ timeout: true }))]); // a hung pick must not hang the step
	const nodes = (r) => (r.items || []).map((b) => (b.match(/node-id="([^"]*)"/) || [])[1]);
	try {
		await F("start");
		const before = (await B.tabs()).tabs.length;
		await B.createTab("https://www.figma.com/design/AbC123/My-File?node-id=1-2");
		await until(async () => (await B.tabs()).tabs.length > before);
		tab = (await B.tabs()).activeId;
		check("the stub loads under a figma.com URL", await until(async () => (await js("document.title")) === "Figma stub")); // otherwise the rest is meaningless
		await sleep(500);
		const startPick = () => B.pick({ figma: true });
		const listeners = async () => (await F("listeners")).count;
		const baseListeners = await listeners();

		// banner, Enter with nothing selected (the URL has node-id 1-2 at first: clear it)
		await sel(null);
		let p = startPick();
		check("banner shows the hint", await until(async () => (await banner()).includes("select a layer in Figma · Enter to add it")), await banner());
		await shot("figma-pick-banner");
		await key("Return");
		check("Enter with nothing selected flashes 'select a layer first'", await until(async () => (await banner()).includes("select a layer first")), await banner());
		await sel("12-34");
		check("the banner shows the selected node", await until(async () => (await banner()).includes("selected 12:34")), await banner());
		await key("Return", true); // Shift+Enter: add and keep picking
		check("Shift+Enter keeps picking", await until(async () => /1 added/.test(await banner())), await banner());
		await sel("56%3A78");
		await key("Return");
		let r = await fin(p);
		check("Enter finishes with both blocks in order", r.count === 2 && nodes(r).join() === "12:34,56:78", JSON.stringify(r).slice(0, 300));
		const b0 = (r.items || [])[0] || "";
		check("block shape", b0 === '<figma-node url="https://www.figma.com/design/AbC123/My-File?node-id=12-34" file-key="AbC123" node-id="12:34" name="My-File" source="figma-web"></figma-node>', b0);
		check("result has text and raw like the DOM picker", typeof r.text === "string" && r.text.startsWith("<figma-node") && r.raw?.length === 2, JSON.stringify(r.raw));
		check("banner is gone after Enter", (await banner()) === "", await banner());

		// dedupe: the same node twice -> one block
		await sel("7-8");
		p = startPick();
		await until(async () => (await banner()).includes("select a layer in Figma"));
		await key("Return", true);
		await sleep(300);
		await key("Return");
		r = await fin(p);
		check("the same node twice gives one block", r.count === 1 && nodes(r).join() === "7:8", JSON.stringify(nodes(r)));

		// Esc cancels
		p = startPick();
		await until(async () => (await banner()).includes("select a layer in Figma"));
		await key("Escape");
		r = await fin(p);
		check("Esc cancels", r.cancelled === true && !r.items, JSON.stringify(r));
		check("banner is gone after Esc", (await banner()) === "", await banner());

		// the second press cancels, with toggled
		p = startPick();
		await until(async () => (await banner()).includes("select a layer in Figma"));
		const second = await B.pick();
		r = await fin(p);
		check("the second press cancels the running pick", second.cancelled === true && second.toggled === true && r.cancelled === true, JSON.stringify({ second, r }));
		check("banner is gone after the second press", (await banner()) === "", await banner());

		// Shift+Enter then Esc: the items already added are not returned (cancel is cancel)
		check("the page never received Enter or Escape", (await keys()) === "[]", await keys());
		// after the pick, keys reach the page again
		// after the pick, keys reach the page again: no key listener is left behind (a key sent to the page itself only arrives while the
		// window has OS focus, which a background run doesn't have)
		check("after the pick no key listener is left behind", (await listeners()) === baseListeners, `${await listeners()} vs ${baseListeners}`);

		// other callers
		const tw = await B.pick({ tweak: true });
		check("Tweak on a Figma tab gives a clear error", tw.error === "Tweak works on web pages, not on a Figma file." && !tw.items, JSON.stringify(tw));
		const other = await B.pick({});
		check("any other pick on a Figma tab gives an error, not a figma result", !!other.error && !other.items, JSON.stringify(other));

		// navigating away during a pick cleans up
		p = startPick();
		await until(async () => (await banner()).includes("select a layer in Figma"));
		await B.navigate("https://www.figma.com/design/Other9/Else?node-id=3-4");
		r = await Promise.race([p, sleep(5000).then(() => "timeout")]);
		check("a navigation during the pick cancels it", r !== "timeout" && r.cancelled === true, JSON.stringify(r));
		// the picker works again afterwards (not stuck in "picking")
		await until(async () => (await js("document.title")) === "Figma stub");
		await sleep(500);
		await sel("9-9");
		p = startPick();
		await until(async () => (await banner()).includes("select a layer in Figma"));
		await key("Return");
		r = await fin(p);
		check("the picker works again after that", r.count === 1 && nodes(r).join() === "9:9" && r.items[0].includes('file-key="Other9"'), JSON.stringify(r).slice(0, 200));
	} catch (e) {
		check("no exception", false, e && e.stack ? e.stack : e);
	} finally {
		await B.pick().catch(() => {});
		if (tab) await B.closeTab(tab).catch(() => {});
		await F("stop").catch(() => {});
	}
	console.error("SELFTEST figma-pick: done");
}, "figma-pick");
