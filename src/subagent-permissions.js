// Permission modes inside subagents. The parent chat's permission-modes extension (src/pi-extension/permission-modes.ts) publishes
// `globalThis.__piCrustPermissions = { mode(), ask(request, signal) }`; the bundled subagent extension reads it, starts every child `pi`
// with the same permission extension in the parent's mode, and answers the child's approval questions through a private local socket:
//   child (no UI)  --JSONL over a unix socket / Windows named pipe-->  subagent extension  --ask()-->  parent chat's approval prompt.
// Pure helpers (framing, child args and env, answer mapping) plus the two ends of the socket. Fail closed everywhere: any error, a closed
// socket, a bad token, a reply without a valid MAC or an answer that was not offered is "no answer", and the child blocks the call.
// The child sends only STRUCTURED data (tool name + the input fields a decision reads). The parent decides again itself, with its own
// project root, and builds the question and the grant from that: nothing free-text from the child is shown or trusted.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const GLOBAL_KEY = "__piCrustPermissions";
const MAX_LINE = 1024 * 1024; // a prompt carries a whole command or path: generous, but bounded
const MAX_TITLE = 200000;
const ASK_TIMEOUT_MS = 30 * 60 * 1000; // child side: someone may be away; the parent's prompt has no timeout of its own
const MODES = ["plan", "ask-edits", "ask-commands", "trusted"];
const MODE_RANK = { plan: 0, "ask-edits": 1, "ask-commands": 2, trusted: 3 };
const modeRank = (m) => (Object.prototype.hasOwnProperty.call(MODE_RANK, m) ? MODE_RANK[m] : -1);
const SOCKET_PATH_MAX = 100; // unix socket paths are limited (104 on macOS, 108 on Linux)
const STALE_MS = 24 * 60 * 60 * 1000;

// One JSON value per line.
const frame = (obj) => JSON.stringify(obj) + "\n";

// Splits a byte stream into JSON lines. push(chunk) -> array of parsed values; a line that is not JSON, or one over MAX_LINE, sets `bad`
// (the caller then drops the connection).
class LineReader {
	constructor(max = MAX_LINE) {
		this.buf = "";
		this.max = max;
		this.bad = false;
	}
	push(chunk) {
		const out = [];
		if (this.bad) return out;
		this.buf += chunk.toString("utf8");
		let i;
		while ((i = this.buf.indexOf("\n")) >= 0) {
			const line = this.buf.slice(0, i).trim();
			this.buf = this.buf.slice(i + 1);
			if (!line) continue;
			try {
				out.push(JSON.parse(line));
			} catch {
				this.bad = true;
				return out;
			}
		}
		if (this.buf.length > this.max) this.bad = true;
		return out;
	}
}

// Where the server listens. Unix (mac, Linux): a socket in a fresh owner-only (0700) folder under the temp dir. Windows: a named pipe with a
// random name (no folder to protect; the request token below is the second lock). -> { path, dir | null }
function socketTarget({ platform = process.platform, tmpdir = os.tmpdir(), mkdtemp = (p) => fs.mkdtempSync(p) } = {}) {
	const rand = crypto.randomBytes(12).toString("hex");
	if (platform === "win32") return { path: `\\\\.\\pipe\\pi-crust-ask-${rand}`, dir: null };
	// A long TMPDIR would make the socket path too long to bind: fall back to /tmp (still a fresh 0700 folder of ours).
	const longest = path.join(tmpdir, "pi-crust-ask-XXXXXX", "s");
	const base = Buffer.byteLength(longest) > SOCKET_PATH_MAX ? "/tmp" : tmpdir;
	const dir = mkdtemp(path.join(base, "pi-crust-ask-"));
	return { path: path.join(dir, "s"), dir };
}

// Removes leftover pi-crust-ask-* folders (a crashed run) that are ours and older than a day. Best effort, never throws.
function cleanStale({ dirs = [os.tmpdir(), "/tmp"], now = Date.now(), maxAgeMs = STALE_MS, uid = typeof process.getuid === "function" ? process.getuid() : -1 } = {}) {
	let removed = 0;
	if (process.platform === "win32") return removed;
	for (const d of new Set(dirs)) {
		let names;
		try {
			names = fs.readdirSync(d);
		} catch {
			continue;
		}
		for (const n of names) {
			if (!/^pi-crust-ask-[A-Za-z0-9]+$/.test(n)) continue;
			try {
				const f = path.join(d, n);
				const st = fs.lstatSync(f);
				if (!st.isDirectory() || st.uid !== uid || now - st.mtimeMs < maxAgeMs) continue;
				fs.rmSync(f, { recursive: true, force: true });
				removed++;
			} catch {}
		}
	}
	return removed;
}

const newToken = () => crypto.randomBytes(16).toString("hex");

// Constant-time string compare.
function safeEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const x = Buffer.from(a), y = Buffer.from(b);
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// The reply's MAC: proves the answer comes from the one who knows the token (the parent), bound to this request id.
const macOf = (token, id, answer) => crypto.createHmac("sha256", String(token)).update(String(id) + "\n" + (typeof answer === "string" ? answer : "")).digest("hex");

// The extra `pi` arguments and environment for one child. `perms` is the parent's published object (or undefined: nothing is added and the
// child runs as before). The mode must be one of the four ids; anything else adds nothing here, so the caller must not start the child.
// Never forwards a mode set in the inherited environment: the parent's own value is the only source.
function childSetup({ perms, extPath, socketPath, token, projectRoot, env = {} }) {
	const out = { ...env };
	delete out.PI_CRUST_PERMISSION_MODE;
	delete out.PI_CRUST_ASK_SOCKET;
	delete out.PI_CRUST_ASK_TOKEN;
	delete out.PI_CRUST_PROJECT_ROOT;
	if (!perms || typeof perms.mode !== "function") return { args: [], env: out, ok: false };
	let mode;
	try {
		mode = perms.mode();
	} catch {
		mode = null;
	}
	if (!MODES.includes(mode) || !extPath || !socketPath || !token || typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) return { args: [], env: out, ok: false };
	out.PI_CRUST_PERMISSION_MODE = mode;
	out.PI_CRUST_ASK_SOCKET = socketPath;
	out.PI_CRUST_ASK_TOKEN = token;
	out.PI_CRUST_PROJECT_ROOT = projectRoot; // the parent chat's folder: what "inside the project" means in the child
	return { args: ["-e", extPath], env: out, ok: true };
}

// "Subagent worker: <the question>": the first line of the prompt is the question the app shows as the heading. The name is shown as
// plain [\w.-] characters, at most 40.
function promptTitle(agent, title) {
	const name = String(agent || "agent").replace(/[^\w.-]/g, "_").slice(0, 40) || "agent";
	return `Subagent ${name}: ${title}`;
}

// Only an answer that is one of the offered options counts; anything else is no answer (deny).
function mapAnswer(options, answer) {
	return typeof answer === "string" && Array.isArray(options) && options.includes(answer) ? answer : null;
}

// Validates a request from a child. -> { id, toolName, input } | null. The input must be a plain JSON object.
function parseRequest(msg, token) {
	if (!msg || typeof msg !== "object" || msg.t !== "ask" || !safeEqual(msg.token, token)) return null;
	if (typeof msg.id !== "number" && typeof msg.id !== "string") return null;
	if (typeof msg.toolName !== "string" || !msg.toolName || msg.toolName.length > 200) return null;
	const input = msg.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) return null;
	return { id: msg.id, toolName: msg.toolName, input };
}

// Parent side. Listens on a private socket for ONE child. `ask({ agent, cwd, mode, toolName, input, options? }, signal) -> Promise<{ answer, options } | undefined>`
// is the parent's approval step: it decides again (with the child's `mode` and its own project root), asks, and returns the answer with the
// options it offered. `cwd` and `mode` are what the parent started the child with, not anything the child says. Requests of one child are answered one at a time. close() (and `signal`) answer everything pending as deny
// (null), close the connections and remove the socket. Resolves to { path, token, close }.
function startAskServer({ agent, cwd, mode, ask, signal, platform = process.platform, tmpdir }) {
	return new Promise((resolve, reject) => {
		let target;
		try {
			target = socketTarget({ platform, tmpdir });
			if (target.dir) fs.chmodSync(target.dir, 0o700);
		} catch (e) {
			return reject(e);
		}
		const token = newToken();
		const conns = new Set();
		const pending = new Set(); // AbortControllers of open asks
		let closed = false;
		const server = net.createServer((sock) => {
			if (closed) return sock.destroy();
			conns.add(sock);
			const reader = new LineReader();
			let chain = Promise.resolve();
			const mine = new Set();
			const reply = (id, answer) => {
				if (!sock.destroyed) sock.write(frame({ t: "answer", id, answer, mac: macOf(token, id, answer) }));
			};
			sock.on("data", (d) => {
				const msgs = reader.push(d);
				if (reader.bad) sock.destroy();
				for (const m of msgs) {
					const req = parseRequest(m, token);
					if (!req) {
						sock.destroy(); // wrong token or shape: not our child
						return;
					}
					chain = chain.then(async () => {
						if (closed || sock.destroyed) return reply(req.id, null);
						const ctl = new AbortController();
						pending.add(ctl);
						mine.add(ctl);
						let answer = null;
						try {
							const r = await ask({ agent, cwd, mode, toolName: req.toolName, input: req.input }, ctl.signal);
							answer = ctl.signal.aborted || !r ? null : mapAnswer(r.options, r.answer);
						} catch {
							answer = null;
						} finally {
							pending.delete(ctl);
							mine.delete(ctl);
						}
						reply(req.id, answer);
					});
				}
			});
			const gone = () => {
				conns.delete(sock);
				for (const c of mine) c.abort(); // the child is gone: its open question is withdrawn
			};
			sock.on("close", gone);
			sock.on("error", () => sock.destroy());
		});
		const close = () => {
			if (closed) return;
			closed = true;
			if (signal) signal.removeEventListener("abort", close);
			for (const c of pending) c.abort();
			for (const s of conns) s.destroy();
			try {
				server.close();
			} catch {}
			if (target.dir) {
				try {
					fs.rmSync(target.dir, { recursive: true, force: true });
				} catch {}
			}
		};
		server.on("error", (e) => {
			close();
			reject(e);
		});
		server.listen(target.path, () => {
			try {
				if (target.dir) fs.chmodSync(target.path, 0o600);
			} catch (e) {
				close();
				return reject(e);
			}
			if (signal) {
				if (signal.aborted) close();
				else signal.addEventListener("abort", close, { once: true });
			}
			resolve({ path: target.path, token, close });
		});
	});
}

// Child side. Sends one question and waits. Resolves to the answer string, or undefined for ANY problem (cannot connect, socket closed,
// bad reply, timeout, aborted): the caller blocks the call.
function askOverSocket({ socketPath, token, toolName, input, options, signal, timeoutMs = ASK_TIMEOUT_MS }) {
	return new Promise((resolve) => {
		if (!socketPath || !token || (signal && signal.aborted)) return resolve(undefined);
		let done = false;
		let timer;
		const sock = net.connect(socketPath);
		const finish = (v) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			try {
				sock.destroy();
			} catch {}
			resolve(v);
		};
		const onAbort = () => finish(undefined);
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => finish(undefined), timeoutMs);
		const reader = new LineReader();
		const id = crypto.randomBytes(6).toString("hex");
		sock.on("connect", () => sock.write(frame({ t: "ask", id, token, toolName, input })));
		sock.on("data", (d) => {
			for (const m of reader.push(d)) {
				if (m && m.t === "answer" && m.id === id) {
					if (!safeEqual(m.mac, macOf(token, id, m.answer))) return finish(undefined); // not from the parent: blocked
					return finish(mapAnswer(options, m.answer) || undefined);
				}
			}
			if (reader.bad) finish(undefined);
		});
		sock.on("error", () => finish(undefined));
		sock.on("close", () => finish(undefined));
	});
}

module.exports = { GLOBAL_KEY, MODES, MODE_RANK, modeRank, macOf, safeEqual, cleanStale, frame, LineReader, socketTarget, newToken, childSetup, promptTitle, mapAnswer, parseRequest, startAskServer, askOverSocket };
