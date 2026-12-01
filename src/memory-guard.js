// Memory guard, UI: a toast when something Pi Crust started (a dev server stack, a runaway command) uses a lot of memory, with
// "Stop it" and "Ignore". The sampling and the stopping are in memory-guard-main.js. Selftest step: memory-guard (see below).
(() => {
	if (!crust.memguard) return;
	const size = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
	const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

	function alertText(a) {
		if (a.self) return `Pi Crust's own processes use ${size(a.rssBytes)} of memory.`;
		const procs = a.procCount === 1 ? "1 process" : `${a.procCount} processes`;
		if (a.background) return `"${short(a.name)}" is running in the background (no app owns it, ${procs}) and uses ${size(a.rssBytes)} of memory.`;
		return `"${short(a.name)}" (${a.orphaned ? "left running in the background after Pi Crust started it" : "started from Pi Crust"}, ${procs}) uses ${size(a.rssBytes)} of memory.`;
	}
	const failed = () => toast("Could not stop it.", "warning");
	function stopped(r) {
		if (r?.ok && r.pids === 0) return toast("Nothing to stop.", "info");
		if (r?.ok) return toast("Stopped.", "info");
		if (r?.gone) return toast("It was already gone.", "info");
		toast(r?.error === "sample failed" ? "Could not check what is running, nothing was stopped." : "Could not stop it.", "warning");
	}
	crust.memguard.onAlert((a) => {
		if (a.self) return toast(alertText(a), "info", undefined, 15_000); // Pi Crust's own processes: nothing to stop
		toast(
			alertText(a),
			"warning",
			[
				{ label: "Stop it", onClick: () => crust.memguard.stop(a.id).then(stopped, failed) },
				{ label: "Ignore", onClick: () => crust.memguard.ignore(a.id).catch(() => {}) },
			],
			60_000,
		);
	});
	// A background job that ignored SIGTERM after 5 s: only a person's click sends SIGKILL (main re-checks what it kills).
	crust.memguard.onStuck?.((a) => {
		toast(
			`Still running: "${short(a.name)}" did not stop.`,
			"warning",
			{
				label: "Force quit",
				onClick: () =>
					crust.memguard.forceQuit(a.id).then((r) => toast(r?.ok && r.killed ? "Force quit." : r?.ok || r?.gone ? "It was already gone." : "Could not force quit it.", r?.ok || r?.gone ? "info" : "warning"), failed),
			},
			60_000,
		);
	});

	// Selftest: PI_CRUST_MEMGUARD_LIMIT_MB=50 PI_CRUST_MEMGUARD_INTERVAL_MS=2000 npm run selftest -- memory-guard
	// A detached 150 MB job (orphaned to launchd when its shell ends) -> the toast names it -> "Stop it" -> the process is gone.
	selftestSteps.push(async ({ snap, wait }) => {
		if (crust.platform === "win32") return console.error("SELFTEST memory-guard: not on Windows -> OK");
		let pid = 0;
		try {
			pid = await crust.memguard.selftestSpawn();
			if (!pid) return console.error("SELFTEST memory-guard: could not start the job -> MISMATCH");
			const toastWith = (re) => [...document.querySelectorAll("#toasts .toast")].find((t) => re.test(t.textContent));
			const waitToast = async (re, ms = 15000) => {
				for (let t = 0; t < ms && !toastWith(re); t += 250) {
					await crust.memguard.selftestSample(); // a forced sample: the timer is slow, and this also tracks the job while its shell is alive
					await wait(250);
				}
				return toastWith(re);
			};
			const first = await waitToast(/Buffer\.alloc\(150e6/);
			// The shell ends after 3 s: the job is orphaned (reparented to launchd) and must still be found, as its own group.
			await wait(3500);
			const orphan = await waitToast(/left running in the background[^]*Buffer\.alloc|Buffer\.alloc[^]*left running in the background|Buffer\.alloc[^]*running in the background \(no app owns it/);
			if (orphan) await wait(800); // the toast fades in
			if (orphan) await snap("memory-guard-toast");
			const stopBtn = orphan && [...orphan.querySelectorAll("button")].find((b) => b.textContent === "Stop it");
			const ignoreBtn = orphan && [...orphan.querySelectorAll("button")].find((b) => b.textContent === "Ignore");
			stopBtn?.click();
			let gone = false;
			for (let i = 0; i < 40 && !gone; i++) {
				await wait(250);
				gone = !(await crust.memguard.selftestAlive(pid));
			}
			console.error(`SELFTEST memory-guard: first toast=${!!first} orphan toast=${!!orphan} buttons=${!!stopBtn && !!ignoreBtn} text="${orphan ? orphan.textContent.slice(0, 120) : ""}" job gone=${gone} -> ${first && orphan && stopBtn && ignoreBtn && gone ? "OK" : "MISMATCH"}`);
			// Second job: orphaned at once, never seen as our descendant -> a background group, stopped by its toast.
			for (const t of document.querySelectorAll("#toasts .toast")) t.remove();
			const pid2 = await crust.memguard.selftestSpawn(true);
			if (pid2) {
				try {
					let bgToast = null;
					for (let t = 0; t < 15000 && !bgToast; t += 250) {
						await crust.memguard.selftestSample();
						bgToast = [...document.querySelectorAll("#toasts .toast")].find((x) => /Buffer\.alloc[^]*running in the background \(no app owns it/.test(x.textContent));
						if (!bgToast) await wait(250);
					}
					const stop2 = bgToast && [...bgToast.querySelectorAll("button")].find((b) => b.textContent === "Stop it");
					if (bgToast) await wait(800);
					if (bgToast) await snap("memory-guard-background");
					stop2?.click();
					let gone2 = false;
					for (let i = 0; i < 40 && !gone2; i++) {
						await wait(250);
						gone2 = !(await crust.memguard.selftestAlive(pid2));
					}
					console.error(`SELFTEST memory-guard: background toast=${!!bgToast} text="${bgToast ? bgToast.textContent.slice(0, 120) : ""}" job gone=${gone2} -> ${bgToast && stop2 && gone2 ? "OK" : "MISMATCH"}`);
				} finally {
					await crust.memguard.selftestKill(pid2);
				}
			} else console.error("SELFTEST memory-guard: could not start the immediate job -> MISMATCH");
		} finally {
			if (pid) await crust.memguard.selftestKill(pid);
			for (const t of document.querySelectorAll("#toasts .toast")) t.remove();
		}
	}, "memory-guard");
})();
