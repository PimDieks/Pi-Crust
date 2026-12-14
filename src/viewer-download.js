// The Viewer's Download button (a copy of the open project file, through the system's Save dialog) and the notices for downloads a page
// starts (main: viewer-download-main.js). The button shows for every tab that holds a file of the project (image, PDF, video, page).
// The Save dialog is native, so no overlay of ours is involved; the result is a toast ("Saved to …" with Show in folder, or the error).
// Self-test step `viewer-download`: opens an image, a PDF and a video, checks the button, the video player and the copy.
"use strict";

(() => {
	const btn = $("#download-btn");
	let busy = false;

	const lastName = (p) => String(p || "").split(/[\\/]/).pop();
	function notice(r) {
		if (!r) return;
		if (r.ok) toast(`Saved to ${r.path}`, "success", { label: "Show in folder", onClick: () => crust.browser.showInFolder(r.path) });
		else if (!r.cancelled) toast(r.message || "Could not save the file.", "error");
	}
	async function download() {
		if (busy || btn.hidden) return null;
		busy = true;
		try {
			const r = await crust.browser.download();
			notice(r);
			return r;
		} catch (e) {
			notice({ ok: false, message: `Could not save the file: ${e?.message || e}` });
		} finally {
			busy = false;
		}
	}
	btn.addEventListener("click", download);

	crust.browser.onState((s) => {
		const a = Array.isArray(s.tabs) ? s.tabs.find((t) => t.id === s.activeId) : null;
		btn.hidden = !(a && typeof a.session === "string" && a.session.startsWith("project:") && !a.error);
	});
	crust.browser.tabs().then((s) => {
		const a = s?.tabs?.find((t) => t.id === s.activeId);
		btn.hidden = !(a && typeof a.session === "string" && a.session.startsWith("project:") && !a.error);
	});
	crust.browser.onDownloaded(notice);

	// --- selftest ----------------------------------------------------------------------------------------------------------------
	// A short clip recorded from a canvas: mp4 when this Chromium can record it (it can play it), else webm. Returns { ext, b64 }.
	async function recordClip() {
		const type = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp8", "video/webm"].find((t) => MediaRecorder.isTypeSupported(t));
		if (!type) return null;
		const c = document.createElement("canvas");
		c.width = 160;
		c.height = 90;
		const g = c.getContext("2d");
		const rec = new MediaRecorder(c.captureStream(15), { mimeType: type });
		const chunks = [];
		rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
		const done = new Promise((r) => (rec.onstop = r));
		rec.start(100);
		for (let i = 0; i < 15; i++) {
			g.fillStyle = `hsl(${i * 24},70%,50%)`;
			g.fillRect(0, 0, 160, 90);
			g.fillStyle = "#fff";
			g.fillRect(10 + i * 6, 30, 30, 30);
			await new Promise((r) => setTimeout(r, 70));
		}
		rec.stop();
		await done;
		const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
		let bin = "";
		for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
		return { ext: type.includes("mp4") ? "mp4" : "webm", b64: btoa(bin) };
	}

	selftestSteps.push(async ({ snap, wait }) => {
		const dlSelftest = (arg) => crust.selftest.viewerDownload(arg); // only in a selftest run (this step), never a global
		const bad = [];
		const check = (name, ok, extra) => {
			if (!ok) bad.push(name);
			console.error(`SELFTEST viewer-download ${name}${ok ? "" : ` -> MISMATCH ${extra === undefined ? "" : JSON.stringify(extra)}`}`);
		};
		try {
			await dlSelftest({ op: "setup" });
			const clip = await recordClip();
			check("clip recorded", !!clip, clip && clip.ext);
			if (clip) await dlSelftest({ op: "put", name: `clip.${clip.ext}`, data: clip.b64 });
			switchTab("browser");
			const open = async (rel) => {
				const r = await crust.browser.openFile({ rel });
				if (r?.tabId) await crust.browser.activateTab(r.tabId);
				await wait(1200);
				return r;
			};
			const files = [["pic.png", "image"], ["doc.pdf", "pdf"], ...(clip ? [[`clip.${clip.ext}`, "video"]] : [])];
			for (const [rel, kind] of files) {
				const r = await open(rel);
				check(`${rel} opens as ${kind}`, !!r?.ok && r.kind === kind, r);
				check(`${rel}: Download button visible`, !btn.hidden && btn.getClientRects().length > 0);
				if (kind === "video") {
					const v = await dlSelftest({ op: "eval", code: `(() => { const v = document.querySelector('video'); return v ? { ready: v.readyState, err: v.error && v.error.code, dur: v.duration, w: v.videoWidth } : null })()` });
					check("video element loads without error", !!v && v.ready >= 1 && !v.err && v.dur > 0, v);
				}
				await snap(`viewer-download-${kind}`);
				const before = (await dlSelftest({ op: "saved" })).length;
				const d = await download();
				const after = await dlSelftest({ op: "saved" });
				const orig = (await dlSelftest({ op: "size", name: rel })).size;
				const copy = after.find((f) => f.name.endsWith(lastName(rel)));
				check(`${rel}: copy saved with the same size`, !!d?.ok && after.length === before + 1 && copy && copy.size === orig, { d, after, orig });
				check(`${rel}: a toast says where`, [...document.querySelectorAll("#toasts .toast")].some((t) => /Saved to/.test(t.textContent)));
			}
			// A page's own download (link with a download attribute): goes through the same handler, here to the temp folder.
			const pageRes = await open("page.html");
			check("page.html opens", !!pageRes?.ok, pageRes);
			const got = new Promise((res) => crust.browser.onDownloaded((r) => res(r)));
			await dlSelftest({ op: "clickLink" });
			const r = await Promise.race([got, wait(5000).then(() => null)]);
			check("page download is saved through the handler", !!r?.ok && r.name.endsWith("from-page.png"), r);
		} catch (e) {
			check("step ran", false, String(e?.message || e));
		} finally {
			await dlSelftest({ op: "cleanup" }).catch(() => {});
		}
		console.error(`SELFTEST viewer-download: ${bad.length ? "-> MISMATCH " + bad.join("; ") : "ok"}`);
	});
})();
