"use strict";
// Downloads from the Viewer, main process. Two ways in, and both end in the system's Save dialog (nothing is ever saved without it):
//   1. The Download button: copies the file of the active project tab (image, PDF, video, page: any file of the project) to where the person
//      picks. `saveActive()` -> { ok, path } | { ok: false, cancelled } | { ok: false, message }.
//   2. A download a page starts (a link with a download attribute, the PDF viewer's save button): `onPageDownload` is the `will-download`
//      handler of the web session and of the project sessions. It only accepts a page of a Viewer tab (the app's own hidden windows, like the
//      snapshot window, keep blocking theirs), and asks for the place with Electron's own save dialog (item.setSaveDialogOptions).
// The renderer is told with "viewer:downloaded" { ok, name, path } | { ok: false, name, message }. In a self-test (deps.selftest) the dialog is
// replaced by a temporary folder, so nothing opens and nothing outside it is written.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { defaultName, canDownload, screenshotName } = require("./viewer-download-logic");

function create(deps) {
	const files = deps.files || require("./project-files");
	const protocol = deps.protocol || require("./project-protocol");
	const saved = new Set(); // paths this module wrote: the only ones "Show in folder" reveals
	let testDir = null;
	let pending = null; // the one page download being decided or written; others are refused until it is done or cancelled
	const foldCase = process.platform === "win32" || process.platform === "darwin";
	const norm = (p) => (foldCase ? p.toLowerCase() : p);
	const realOf = (p) => (fs.realpathSync.native || fs.realpathSync)(p);
	const testPath = (name) => {
		testDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "pi-crust-dl-"));
		let p = path.join(testDir, name), n = 1;
		while (fs.existsSync(p)) p = path.join(testDir, `${n++}-${name}`);
		return p;
	};
	const downloadsFolder = () => {
		try { return deps.app.getPath("downloads"); } catch { return os.homedir(); }
	};
	const finish = (name, p) => {
		saved.add(p);
		return { ok: true, name, path: p };
	};

	// The file behind the active project tab: { file (real path), name } or null.
	function activeFile() {
		const info = deps.viewerTabs.activeInfo();
		const tab = info && { session: info.session, error: info.error };
		if (!canDownload(tab) || info.error) return null;
		let u;
		try { u = new URL(info.address); } catch { return null; }
		if (protocol.fromAddress(deps.getRoot(), info.address) == null) return null;
		const r = files.resolve(deps.getRoot(), u.pathname, "GET");
		return r && r.ok ? { file: r.file, pathname: u.pathname, name: defaultName(path.basename(r.file)) } : null;
	}

	async function saveActive() {
		const f = activeFile();
		if (!f) return { ok: false, message: "There is no file to save in this tab." };
		let dest;
		if (deps.selftest) dest = testPath(f.name);
		else {
			const r = await deps.dialog.showSaveDialog(deps.getWin(), { title: "Save a copy", defaultPath: path.join(downloadsFolder(), f.name) });
			if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
			dest = r.filePath;
		}
		// The Save dialog can stay open for a long time: check the file again now, and copy from the checked handle.
		const o = files.open(deps.getRoot(), f.pathname, "GET");
		if (!o.ok) return { ok: false, message: "The file is no longer in the project." };
		try {
			if (sameFile(dest, o)) return { ok: false, message: "That is the file itself. Pick another place." };
			await pipeline(fs.createReadStream(null, { fd: o.fd, autoClose: true }), fs.createWriteStream(dest));
			return finish(path.basename(dest), dest);
		} catch (e) {
			return { ok: false, message: `Could not save the file: ${e && e.message ? e.message : e}` };
		} finally {
			try { fs.closeSync(o.fd); } catch { /* the stream closed it */ }
		}
	}

	// Is `dest` the file behind the open handle? Real paths (so a difference in letter case or a link is seen), and the file id.
	function sameFile(dest, o) {
		const src = realOf(o.file);
		let d;
		try { d = realOf(dest); } catch { d = path.join(realOf(path.dirname(dest)), path.basename(dest)); }
		if (norm(d) === norm(src)) return true;
		try {
			const a = fs.fstatSync(o.fd, { bigint: true }), b = fs.statSync(dest, { bigint: true });
			return a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
		} catch { return false; }
	}

	// The Screenshot button: the visible area of the active tab as a PNG at device pixel ratio, saved through the Save dialog
	// (or, with `copy`, put on the clipboard). The tab is on screen when the button is, so capturePage works; offscreen-draw is for hidden views.
	async function screenshotActive({ copy = false } = {}) {
		const info = deps.viewerTabs.activeInfo();
		const wc = deps.viewerTabs.activeWc();
		if (!info || !wc || wc.isDestroyed() || info.error || !info.address) return { ok: false, message: "There is nothing to capture in this tab." };
		let img;
		try { img = await wc.capturePage(); } catch (e) { return { ok: false, message: `Could not take the screenshot: ${e && e.message ? e.message : e}` }; }
		if (!img || img.isEmpty()) return { ok: false, message: "Could not take the screenshot: the page is not drawn yet." };
		if (copy) {
			try { await deps.clipboard.write([new deps.ClipboardItem({ "image/png": new Blob([img.toPNG()], { type: "image/png" }) })]); } catch (e) { return { ok: false, message: `Could not copy the screenshot: ${e && e.message ? e.message : e}` }; }
			return { ok: true, copied: true };
		}
		const name = screenshotName(info.title || path.basename(String(info.address).split(/[?#]/)[0]));
		let dest;
		if (deps.selftest) dest = testPath(name);
		else {
			const r = await deps.dialog.showSaveDialog(deps.getWin(), { title: "Save screenshot", defaultPath: path.join(downloadsFolder(), name), filters: [{ name: "PNG image", extensions: ["png"] }] });
			if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
			dest = r.filePath;
		}
		try {
			await fs.promises.writeFile(dest, img.toPNG());
			return finish(path.basename(dest), dest);
		} catch (e) {
			return { ok: false, message: `Could not save the screenshot: ${e && e.message ? e.message : e}` };
		}
	}

	function onPageDownload(e, item, wc) {
		// Only the page of the active Viewer tab, and one download at a time.
		if (!wc || !deps.viewerTabs.ownsWc(wc) || wc !== deps.viewerTabs.activeWc() || pending) return void e.preventDefault();
		const info = deps.viewerTabs.activeInfo();
		// Opening a video tab the player cannot play navigates to the file, which the session sees as a download: no Save dialog for that.
		if (info && info.kind === "video" && item.getURL() === info.address) return void e.preventDefault();
		pending = item;
		const name = defaultName(item.getFilename());
		const tell = (r) => deps.send("viewer:downloaded", r);
		if (deps.selftest) item.setSavePath(testPath(name));
		else item.setSaveDialogOptions({ title: "Save", defaultPath: path.join(downloadsFolder(), name) });
		item.once("done", (_ev, state) => {
			pending = null;
			if (state === "cancelled") return; // the person closed the Save dialog
			const p = item.getSavePath();
			if (state === "completed" && p) tell(finish(path.basename(p), p));
			else tell({ ok: false, name, message: `Could not save ${name}.` });
		});
	}

	function register(ipcMain) {
		ipcMain.handle("viewer:download", () => saveActive());
		ipcMain.handle("viewer:screenshot", (_e, opts) => screenshotActive(opts));
		ipcMain.handle("viewer:showInFolder", (_e, p) => {
			if (typeof p !== "string" || !saved.has(p)) return false;
			if (!deps.selftest) deps.shell.showItemInFolder(p);
			return true;
		});
	}
	return { register, saveActive, onPageDownload, activeFile, testDir: () => testDir };
}

module.exports = { create };
