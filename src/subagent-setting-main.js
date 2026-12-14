// The "Subagents" setting (settings.json `subagents`): state for the popover row and the palette, and the switch. It only changes what
// NEW chats start with (src/agents/pi/process.js); running chats are not restarted.
"use strict";

const fs = require("node:fs");
const { subagentExtensionArgs } = require("./agents/pi/subagent-setting");

function register(ctx) {
	const state = () => {
		const settings = ctx.readSettings();
		const r = subagentExtensionArgs({ settings, env: ctx.env, cwd: ctx.repo, exists: fs.existsSync });
		return { enabled: settings.subagents === true, status: r.status, args: r.args.length };
	};
	ctx.ipcMain.handle("subagents:state", () => state());
	ctx.ipcMain.handle("subagents:set", (_e, on) => {
		ctx.writeSettings({ subagents: on === true });
		return state();
	});
}

module.exports = { register };
