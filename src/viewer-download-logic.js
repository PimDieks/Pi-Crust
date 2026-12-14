"use strict";
const { RESERVED } = require("./project-files");
// Pure helpers for the Viewer's downloads (no Electron): the byte range of a media request, the default file name of a save, and which
// kinds of tab get a Download button.

// "bytes=0-99", "bytes=500-", "bytes=-200" against a file of `size` bytes -> { start, end } (inclusive), "invalid" when the range cannot be
// served (416), or null when there is no (usable) single range header (the whole file is sent).
function parseRange(header, size) {
	const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || ""));
	if (!m || (m[1] === "" && m[2] === "")) return null;
	const start = m[1] === "" ? Math.max(0, size - +m[2]) : +m[1];
	const end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(+m[2], size - 1);
	if (start > end || start >= size) return "invalid";
	return { start, end };
}

// A file name safe to offer in a Save dialog: the last path segment, no characters a file system refuses, never empty or only dots.
function defaultName(nameOrPath, fallback = "download") {
	// eslint-disable-next-line no-control-regex
	let last = String(nameOrPath == null ? "" : nameOrPath).split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>"|?*:]/g, "_").trim();
	last = last.slice(0, 200).replace(/[. ]+$/, ""); // Windows drops trailing dots and spaces
	if (/^\.*$/.test(last)) return fallback;
	if (RESERVED.test(last.split(".")[0].replace(/ +$/, ""))) last = `_${last}`; // a Windows device name (CON, NUL.txt, COM1...)
	return last;
}

// `<title>-screenshot-YYYY-MM-DD-HHMMSS.png` (local time); the title is cut to 60 characters and made safe like any save name.
function screenshotName(title, date = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	const stamp = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
	let base = String(title == null ? "" : title).replace(/\.[A-Za-z0-9]{1,5}$/, "").split(/[\\/]/).pop();
	base = defaultName(base, "screenshot").slice(0, 60).replace(/[. ]+$/, "");
	if (!base || base === "screenshot") return `screenshot-${stamp}.png`;
	return defaultName(`${base}-screenshot-${stamp}.png`);
}

// The Download button is for a file of the project, whatever its kind (a page too); it is not for a web address.
const canDownload = (tab) => !!tab && typeof tab.session === "string" && tab.session.startsWith("project:") && !tab.error;

module.exports = { parseRange, defaultName, screenshotName, canDownload };
