"use strict";
// Self-test helper of the step `viewer-download` (src/viewer-download.js): a throwaway project, files put into it by the renderer (the video
// is recorded there), a click inside the active page, and a look into the folder the stubbed Save dialog writes to. Selftest only.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8DwnwEJMCIJAgBKQwIHkPoLNQAAAABJRU5ErkJggg==", "base64");
const PDF = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R/Size 4>>\n%%EOF\n";

function register({ ipcMain, viewerDownloads, setRoot, viewerTabs }) {
	let tmp = null;
	const open = (root) => {
		viewerTabs.projectWillChange();
		setRoot(root);
		viewerTabs.projectChanged();
	};
	ipcMain.handle("viewerdl:selftest", async (_e, arg) => {
		const { op, name, data } = arg || {};
		if (op === "setup") {
			tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-crust-vdl-")));
			fs.writeFileSync(path.join(tmp, "pic.png"), PNG);
			fs.writeFileSync(path.join(tmp, "doc.pdf"), PDF);
			fs.writeFileSync(path.join(tmp, "page.html"), '<!doctype html><title>dl</title><a id="a" href="pic.png" download="from-page.png">get</a>');
			open(tmp);
			return { root: tmp };
		}
		if (op === "put") {
			fs.writeFileSync(path.join(tmp, path.basename(name)), Buffer.from(String(data), "base64"));
			return { ok: true };
		}
		if (op === "clickLink") {
			const wc = viewerTabs.activeWc();
			await wc.executeJavaScript("document.getElementById('a').click()", true);
			return { ok: true };
		}
		if (op === "eval") return viewerTabs.activeWc().executeJavaScript(String(arg.code), true);
		if (op === "saved") {
			const dir = viewerDownloads.testDir();
			return (dir ? fs.readdirSync(dir) : []).map((n) => ({ name: n, size: fs.statSync(path.join(dir, n)).size }));
		}
		if (op === "png") { // signature and size (IHDR) of a file the screenshot step saved
			const dir = viewerDownloads.testDir();
			const b = fs.readFileSync(path.join(dir, name));
			return { bytes: b.length, sig: b.subarray(0, 8).toString("hex"), w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
		}
		if (op === "size") return { size: fs.statSync(path.join(tmp, name)).size };
		if (op === "cleanup") {
			open(null);
			if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
			tmp = null;
			return { ok: true };
		}
		return { ok: false };
	});
}

module.exports = { register };
