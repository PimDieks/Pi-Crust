"use strict";
const test = require("node:test");
const assert = require("node:assert");
const L = require("../src/viewer-download-logic");
const K = require("../src/viewer-kind");
const pf = require("../src/project-files");
const pp = require("../src/project-protocol");

test("parseRange", () => {
	assert.deepStrictEqual(L.parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
	assert.deepStrictEqual(L.parseRange("bytes=500-", 1000), { start: 500, end: 999 });
	assert.deepStrictEqual(L.parseRange("bytes=-200", 1000), { start: 800, end: 999 });
	assert.deepStrictEqual(L.parseRange("bytes=900-5000", 1000), { start: 900, end: 999 });
	assert.strictEqual(L.parseRange("bytes=1000-", 1000), "invalid");
	assert.strictEqual(L.parseRange("bytes=5-2", 1000), "invalid");
	assert.strictEqual(L.parseRange("bytes=-0", 1000), "invalid");
	assert.strictEqual(L.parseRange(null, 1000), null);
	assert.strictEqual(L.parseRange("bytes=-", 1000), null);
	assert.strictEqual(L.parseRange("bytes=0-1,5-6", 1000), null);
});
test("defaultName", () => {
	assert.strictEqual(L.defaultName("docs/a/clip.mp4"), "clip.mp4");
	assert.strictEqual(L.defaultName("C:\\x\\a:b?.png"), "a_b_.png");
	assert.strictEqual(L.defaultName(".."), "download");
	assert.strictEqual(L.defaultName(""), "download");
	assert.strictEqual(L.defaultName(null, "x"), "x");
});
test("canDownload", () => {
	assert.ok(L.canDownload({ session: "project:p-1" }));
	assert.ok(!L.canDownload({ session: "web" }));
	assert.ok(!L.canDownload({ session: "project:p-1", error: { load: 1 } }));
	assert.ok(!L.canDownload(null));
});
test("video kind agrees in both kind tables", () => {
	for (const n of ["a.mp4", "A.MOV", "b.webm", "c.m4v", "x.png", "y.pdf", "z.html", "q.txt", "r.avi"]) assert.strictEqual(K.fileKind(n), pf.kindOf(n), n);
	assert.strictEqual(pf.kindOf("a.mov"), "video");
	assert.strictEqual(pf.contentTypeOf("a.mov"), "video/mp4");
	assert.ok(K.viewable("v/clip.mp4"));
	assert.ok(!K.can("video", "pick") && !K.can("video", "annotate") && K.can("video", "reload"));
	assert.match(K.reason("video", "pick"), /video/);
});
test("serve answers 206 for a range of a video", async () => {
	const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vd-")));
	fs.writeFileSync(path.join(dir, "c.mp4"), Buffer.alloc(1000, 7));
	const url = pp.toAddress(dir, "c.mp4");
	const r = await pp.serve(new Request(url, { headers: { range: "bytes=100-199" } }), dir, pf, true);
	assert.strictEqual(r.status, 206);
	assert.strictEqual(r.headers.get("content-range"), "bytes 100-199/1000");
	assert.strictEqual((await r.arrayBuffer()).byteLength, 100);
	const bad = await pp.serve(new Request(url, { headers: { range: "bytes=2000-" } }), dir, pf, true);
	assert.strictEqual(bad.status, 416);
	assert.strictEqual((await pp.serve(new Request(url), dir, pf, true)).headers.get("content-type"), "video/mp4");
	fs.rmSync(dir, { recursive: true, force: true });
});
test("screenshotName", () => {
	const d = new Date(2024, 0, 5, 9, 7, 3);
	assert.strictEqual(L.screenshotName("My page", d), "My page-screenshot-2024-01-05-090703.png");
	assert.strictEqual(L.screenshotName("pic.png", d), "pic-screenshot-2024-01-05-090703.png");
	assert.strictEqual(L.screenshotName("a/b: c?", d), "b_ c_-screenshot-2024-01-05-090703.png");
	assert.strictEqual(L.screenshotName("", d), "screenshot-2024-01-05-090703.png");
	assert.strictEqual(L.screenshotName("...", d), "screenshot-2024-01-05-090703.png");
	assert.ok(L.screenshotName("x".repeat(300), d).length < 100);
	assert.match(L.screenshotName("CON", d), /^_CON-screenshot-/);
});
