// The Viewer's "Take screenshot" button (and palette command): a PNG of the visible area of the active tab, through the Save dialog
// (main: viewer-download-main.js `screenshotActive`). Shift-click copies the image to the clipboard instead. The result is a toast
// ("Saved to …" with Show in folder, or the error); cancelling the dialog shows nothing.
// Self-test step `viewer-screenshot`: a page and an image, click the button, check the saved PNG (signature, size) and the toasts.
"use strict";

(() => {
	const btn = $("#screenshot-btn");
	let busy = false;

	async function take(copy = false) {
		if (busy || btn.hidden) return null;
		busy = true;
		try {
			const r = await crust.browser.screenshot({ copy });
			if (!r) return r;
			if (r.ok && r.copied) toast("Screenshot copied to the clipboard", "success");
			else if (r.ok) toast(`Saved to ${r.path}`, "success", { label: "Show in folder", onClick: () => crust.browser.showInFolder(r.path) });
			else if (!r.cancelled) toast(r.message || "Could not take the screenshot.", "error");
			return r;
		} catch (e) {
			toast(`Could not take the screenshot: ${e?.message || e}`, "error");
		} finally {
			busy = false;
		}
	}
	btn.addEventListener("click", (e) => take(e.shiftKey));
	window.crustViewerScreenshot = { take: () => (btn.hidden ? toast("Open a page, image or file in the Viewer first.", "error") : take(false)) };

	const show = (s) => {
		const a = Array.isArray(s?.tabs) ? s.tabs.find((t) => t.id === s.activeId) : null;
		btn.hidden = !(a && a.address && !a.error);
	};
	crust.browser.onState(show);
	crust.browser.tabs().then(show);

	// --- selftest ----------------------------------------------------------------------------------------------------------------
	selftestSteps.push(async ({ snap, wait }) => {
		const st = (arg) => crust.selftest.viewerDownload(arg);
		const bad = [];
		const check = (name, ok, extra) => {
			if (!ok) bad.push(name);
			console.error(`SELFTEST viewer-screenshot ${name}${ok ? "" : ` -> MISMATCH ${extra === undefined ? "" : JSON.stringify(extra)}`}`);
		};
		try {
			await st({ op: "setup" });
			switchTab("browser");
			for (const [rel, kind] of [["page.html", "page"], ["pic.png", "image"]]) {
				const o = await crust.browser.openFile({ rel });
				if (o?.tabId) await crust.browser.activateTab(o.tabId);
				await wait(1500);
				check(`${rel} opens`, !!o?.ok, o);
				check(`${rel}: Screenshot button visible`, !btn.hidden && btn.getClientRects().length > 0);
				await snap(`viewer-screenshot-${kind}`);
				const r = await take();
				check(`${rel}: saved`, !!r?.ok && /-screenshot-\d{4}-\d\d-\d\d-\d{6}\.png$/.test(r.name || ""), r);
				if (r?.ok) {
					const p = await st({ op: "png", name: r.name });
					check(`${rel}: PNG signature`, p.sig === "89504e470d0a1a0a", p);
					check(`${rel}: plausible size`, p.bytes > 100 && p.w >= 100 && p.h >= 100 && p.w < 10000 && p.h < 10000, p);
				}
				check(`${rel}: toast says where`, [...document.querySelectorAll("#toasts .toast")].some((t) => /Saved to .*screenshot/.test(t.textContent)));
			}
			const c = await take(true);
			check("copy to clipboard", !!c?.ok && c.copied, c);
		} catch (e) {
			check("step ran", false, String(e?.message || e));
		} finally {
			await st({ op: "cleanup" }).catch(() => {});
		}
		console.error(`SELFTEST viewer-screenshot: ${bad.length ? "-> MISMATCH " + bad.join("; ") : "ok"}`);
	});
})();
