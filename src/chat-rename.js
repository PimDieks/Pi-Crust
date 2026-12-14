// Rename a chat: double-click its tab (or the palette command "Rename chat"). Pi chats save the name in the session
// (set_session_name, like /name); Claude Agent chats have no such request, so the name lives on the tab only.
"use strict";
(() => {
	let editing = null; // { chat, input } while a tab label is an input

	const tabOf = (c) => $("#chat-tabs").children[[...chats.values()].indexOf(c)];

	async function save(c, name) {
		name = name.trim().slice(0, 200);
		if (![...chats.values()].includes(c)) return; // closed while editing
		if ((c.name || "") === name) return;
		const supported = window.agentUi?.isDefault ? window.agentUi.isDefault(c) : true;
		if (supported && !name) return toast("A Pi chat needs a name", "error"); // the old name stays
		if (supported) {
			const res = await rpcTo(c, "set_session_name", { name });
			if (!res.success) toast(res.error || "Couldn't rename the chat", "error");
			else c.name = name;
		} else c.name = name; // app only: Claude Agent can't store it (an empty name sends the tab back to its first-message label)
		if (c === active) document.title = windowTitle(c);
		renderTabs();
	}

	function start(c = active) {
		if (!c || editing) return;
		const label = tabOf(c)?.querySelector(".ct-label");
		if (!label) return;
		const input = el("input", "ct-rename");
		input.type = "text";
		input.value = c.name || chatLabel(c);
		input.maxLength = 200;
		input.setAttribute("aria-label", "Chat name");
		input.placeholder = "Chat name";
		label.replaceWith(input);
		editing = { chat: c, input };
		const initial = input.value;
		let done = false;
		const finish = (commit) => {
			if (done) return;
			done = true;
			editing = null;
			const v = input.value;
			// Swap the input back in place and redraw later, so the click that ended the edit (another tab, ×) still lands.
			const back = el("span", "ct-label", chatLabel(c));
			if (input.isConnected) input.replaceWith(back);
			setTimeout(renderTabs, 0);
			if (commit && v.trim() !== initial.trim()) save(c, v);
		};
		editing.cancel = () => finish(false);
		input.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Enter") {
				e.preventDefault();
				finish(true);
			} else if (e.key === "Escape") {
				e.preventDefault();
				finish(false);
			}
		});
		input.addEventListener("blur", () => finish(true));
		["click", "dblclick", "mousedown"].forEach((t) => input.addEventListener(t, (e) => e.stopPropagation()));
		input.focus();
		input.select();
	}

	$("#chat-tabs").addEventListener("dblclick", (e) => {
		const label = e.target.closest?.(".ct-label");
		const tab = label?.closest(".chat-tab");
		if (!tab) return;
		const c = [...chats.values()][[...$("#chat-tabs").children].indexOf(tab)];
		if (c) start(c);
	});

	window.chatRename = {
		start,
		editing: () => editing && editing.chat,
		cancel: () => editing?.cancel(),
	};

	selftestSteps.push(async ({ snap, wait }) => {
		const problems = [];
		const check = (ok, what) => ok || problems.push(what);
		const c = active;
		if (!c) return console.error("SELFTEST chat-rename: no active chat, skipped");
		const tab = tabOf(c);
		check(/Double-click to rename$/.test(tab?.title || ""), "tab tooltip does not end with the rename hint");
		tab.querySelector(".ct-label").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		const input = $("#chat-tabs .ct-rename");
		check(!!input, "no input after double-click");
		if (input) {
			check(document.activeElement === input, "input not focused");
			await snap("chat-rename-edit");
			input.value = "Renamed by selftest";
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			await wait(600);
			check(tabOf(c).querySelector(".ct-label")?.textContent === "Renamed by selftest", `label is "${tabOf(c).querySelector(".ct-label")?.textContent}"`);
			const st = await rpcTo(c, "get_state");
			if (st.success) check(st.data?.sessionName === "Renamed by selftest", `session name is "${st.data?.sessionName}"`);
			await snap("chat-rename-done");
			// Escape cancels
			window.chatRename.start(c);
			const i2 = $("#chat-tabs .ct-rename");
			check(!!i2, "palette/start did not open the input");
			if (i2) {
				i2.value = "nope";
				i2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				check(tabOf(c).querySelector(".ct-label")?.textContent === "Renamed by selftest", "Escape changed the name");
			}
			// an empty name: a Pi chat keeps its name (and says so); a chat that can't store one is cleared
			window.chatRename.start(c);
			const i3 = $("#chat-tabs .ct-rename");
			if (i3) {
				i3.value = "";
				i3.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				await wait(600);
				const pi = window.agentUi?.isDefault ? window.agentUi.isDefault(c) : true;
				if (pi) check(c.name === "Renamed by selftest", `empty name changed a Pi chat: "${c.name}"`);
				else check(!c.name, `name not cleared: "${c.name}"`);
			}
			// blur without a change does not save
			window.chatRename.start(c);
			const i4 = $("#chat-tabs .ct-rename");
			if (i4) {
				const was = c.name;
				i4.dispatchEvent(new Event("blur"));
				await wait(200);
				check(c.name === was && !window.chatRename.editing(), "blur without a change changed or kept editing");
			}
		}
		console.error(`SELFTEST chat-rename: ${problems.length ? `${problems.join("; ")} -> MISMATCH` : "ok"}`);
	});
})();
