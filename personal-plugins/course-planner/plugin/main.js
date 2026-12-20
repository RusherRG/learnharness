// course-planner frontend: course cards and the planner conversation
// (question cards for Frame/Grill, background research/crystallize status).
export function activate(ctx) {
	// Course tasks (Task 13), shared by the Courses view and the session side panel.
	// Done appends to tasks-done.jsonl; /korosensei approve completes it in TickTick.
	const renderTasks = (parent, groups, sig, onChange) => {
		const mk = (tag, text, at, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; at.append(n); return n; };
		parent.replaceChildren();
		if (!groups.length) { mk("p", "No open course tasks.", parent, "cp-muted"); return; }
		for (const g of groups) {
			mk("div", g.title, parent, "cp-who");
			for (const t of g.tasks) {
				const row = mk("div", undefined, parent, "cp-lesson" + (t.pendingDone ? " cp-pending-done" : ""));
				mk("span", t.title, row);
				const right = mk("span", undefined, row, "cp-actions");
				if (t.pendingDone) mk("span", "done · pending approval", right, "cp-muted");
				else if (t.status === "proposed") mk("span", "proposed · approve to add to TickTick", right, "cp-muted");
				else {
					const box = mk("span", undefined, right, "cp-btn");
					const h = ctx.ui.mountButton(box, { label: "Done", size: "sm", variant: "outline", onClick: async () => {
						h.update({ disabled: true });
						try { await ctx.call("markDone", { courseId: g.course, lesson: t.lesson }); await onChange(); }
						catch (e) { if (!sig.aborted) h.update({ disabled: false }); throw e; }
					} }, { signal: sig });
				}
			}
		}
		mk("p", "Synced at the Mon/Fri review · approve in Claude Code", parent, "cp-muted");
	};
	ctx.registerView({ id: "courses", name: "Courses", mount(container, signal) {
		let alive = !signal.aborted, selected = null, current = null, sending = false;
		let model, thinkingLevel, draft = "", composer, pollTimer = null;
		signal.addEventListener("abort", () => { alive = false; }, { once: true });
		container.classList.add("course-planner");
		const el = (tag, text, parent = container, cls) => {
			const n = document.createElement(tag);
			if (text !== undefined) n.textContent = text;
			if (cls) n.className = cls;
			parent.append(n);
			return n;
		};
		el("h1", "Courses");
		const rootLine = el("p", "", container, "cp-muted");
		const error = el("p", "", container, "cp-error"); error.setAttribute("role", "alert");
		// Defined before any widget below wires it into a handler (const has no hoisting).
		const guarded = (fn) => async (...args) => {
			error.textContent = "";
			if (!alive) return;
			try { await fn(...args); } catch (e) { if (alive) error.textContent = e instanceof Error ? e.message : String(e); }
		};
		// ---- private routes (guarded by the fork's tests/personal-*.test.ts); browser-side only ----
		const api = async (method, url, body) => {
			const res = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
			const data = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${data.error ?? ""}`.trim());
			return data;
		};
		// Each course's sessions live in one top-level sidebar folder. create-folder is not
		// idempotent, so the id is stored in the backend; a stale id (folder deleted by hand)
		// falls back to adopting a folder with the course's name, then to creating one.
		const folderLocks = new Map(); // courseId -> in-flight promise (double-click guard)
		const ensureCourseFolder = (courseId) => {
			if (folderLocks.has(courseId)) return folderLocks.get(courseId);
			const p = (async () => {
				const { folderId, name } = await ctx.call("folderFor", { courseId });
				const { organization } = await api("GET", "/api/graph/sources");
				if (folderId && organization.folders.some((f) => f.id === folderId)) return folderId;
				const adopt = organization.folders.find((f) => f.parentId === null && f.name === name);
				const id = adopt ? adopt.id : (await api("POST", "/api/graph/sources", { action: "create-folder", name, parentId: null })).createdFolderId;
				await ctx.call("setFolder", { courseId, folderId: id });
				return id;
			})().finally(() => folderLocks.delete(courseId));
			folderLocks.set(courseId, p);
			return p;
		};
		const fileSession = async (chatId, courseId, title) => {
			if (title) await api("PUT", `/api/chats/${encodeURIComponent(chatId)}`, { title });
			const parentId = await ensureCourseFolder(courseId);
			await api("POST", "/api/graph/sources", { action: "move", kind: "source", id: chatId, parentId });
			await ctx.call("filed", { chatId });
		};
		// Planner sessions are queued by their write_brief; file them on the next refresh.
		let filing = false;
		const fileQueued = async () => {
			if (filing || !alive) return;
			filing = true;
			try {
				for (const q of await ctx.call("toFile")) {
					try { await fileSession(q.chatId, q.courseId, q.title); }
					catch (e) { if (alive) error.textContent = `Could not file a session into its course folder: ${e instanceof Error ? e.message : String(e)}`; }
				}
			} finally { filing = false; }
		};
		const list = el("div", undefined, container, "cp-courses");
		el("h2", "Tasks");
		const tasksBox = el("div", undefined, container, "cp-tasks");
		el("h2", "Mock interview");
		el("p", "System design, scored against the senior IC bar, untimed. A fresh problem each time; the debrief records a scorecard and one drill in learning/interview-prep.", container, "cp-muted");
		const mockRow = el("div", undefined, container, "cp-row");
		const mocksBox = el("div", undefined, container, "cp-tasks");
		// Prototype: plan inside a native session, so questions use the session's own cards.
		el("h2", "Plan in a session (prototype)");
		const sessionRow = el("div", undefined, container, "cp-row");
		let request = "";
		const reqBox = el("div", undefined, sessionRow);
		const reqInput = ctx.ui.mountInput(reqBox, { label: "Topic or plan.md path", value: "", placeholder: "LLM fundamentals   or   /home/.../plan.md --tasks 16,17",
			onChange: (v) => { request = v; reqInput.update({ value: v }); startBtn.update({ disabled: !v.trim() }); } }, { signal });
		const btnBox = el("div", undefined, sessionRow);
		// One way to start any course session: create it (private POST /api/chats),
		// link it in the backend, then open it with the public openSession.
		// With a courseId the session is filed into that course's folder first, before it
		// opens (moving before openSession may let the sidebar show it filed at once).
		const openNewSession = async (title, bindOp, bindArgs, courseId) => {
			const { id } = await api("POST", "/api/chats", { title });
			await ctx.call(bindOp, { ...bindArgs, chatId: id });
			if (courseId) await fileSession(id, courseId);
			ctx.app.openSession(id);
		};
		// Host button that disables itself while its action runs.
		const hostButton = (parent, label, fn, sig, extra = {}) => {
			const box = el("span", undefined, parent, "cp-btn");
			const h = ctx.ui.mountButton(box, { label, size: "sm", ...extra, onClick: guarded(async () => {
				h.update({ disabled: true });
				try { await fn(); } finally { if (alive && !sig.aborted) h.update({ disabled: false }); }
			}) }, { signal: sig });
			return h;
		};
		const startBtn = ctx.ui.mountButton(btnBox, { label: "Start planning session", disabled: true, onClick: guarded(async () => {
			const topic = request.trim();
			startBtn.update({ disabled: true });
			await openNewSession(`Plan: ${topic}`, "bindPlanner", { request: topic.startsWith("plan ") ? topic : `plan ${topic}` });
		}) }, { signal });
		el("p", "Opens a normal session in planning mode. Send any first message (e.g. \"start\") to begin.", container, "cp-muted");

		el("h2", "Planner");
		el("p", "Start with \"<topic>\" or \"/path/to/plan.md --tasks 16,17\". Pick a model, then send. The planner asks questions here; research and the lesson plan run in the background with the signed-in Claude Code.", container, "cp-muted");
		const controls = el("div", undefined, container, "cp-row");
		let agentOptions = [];
		const NO_AGENTS = [{ value: "", label: "No planner conversations yet" }];
		const createBox = el("span", undefined, controls);
		const pickBox = el("span", undefined, controls);
		const status = el("p", "", container, "cp-muted");
		const jobsLine = el("div", undefined, container, "cp-jobs");
		const transcript = el("div", undefined, container, "cp-transcript");
		const pending = el("div", undefined, container, "cp-pending");
		const composerBox = el("div");

		// ---- courses ----
		let cardsCtl = null; // aborted on each re-render, disposing the cards' widgets
		const loadCourses = guarded(async () => {
			const [data, jobs, lessonSessions] = await Promise.all([ctx.call("courses"), ctx.call("jobs"), ctx.call("lessonSessions")]);
			if (!alive) return;
			rootLine.textContent = data.error ? `${data.error}: ${data.root}` : data.root;
			cardsCtl?.abort(); cardsCtl = new AbortController();
			const sig = cardsCtl.signal;
			list.replaceChildren();
			for (const c of data.courses) {
				const card = el("div", undefined, list, "cp-card");
				el("strong", c.title, card);
				el("span", ` · ${c.kind ?? "topic"} · ${c.stage === "active" ? "active" : "planning: " + c.stage}`, card, "cp-muted");
				const job = [...jobs].reverse().find((j) => j.courseId === c.id);
				if (job && (job.status === "running" || c.stage !== "active")) el("div", `${job.kind}: ${job.status}${job.status === "running" ? " (started " + new Date(job.startedAt).toLocaleTimeString() + ")" : ""}`, card, "cp-muted");
				if (c.lessons.length) el("div", c.next ? `Next: ${c.next.id} — ${c.next.title} (${c.next.status})` : "All lessons passed", card);
				if (c.stage === "active") lessonRows(card, c, lessonSessions.filter((s) => s.course === c.id && s.exists), sig);
				const resume = { research: `Resume planning course ${c.id}. Research is running or done; if research/report.md exists, continue to Grill.`,
					grill: `Resume planning course ${c.id}. Research is done; continue to Grill.`,
					confirm: `Resume planning course ${c.id}. The plan is written; continue to Confirm.` }[c.stage];
				if (resume) {
					const actions = el("div", undefined, card, "cp-actions");
					const researching = job?.status === "running";
					hostButton(actions, researching ? "Research still running…" : "Continue planning in a session",
						() => openNewSession(`Plan: ${c.title} (continue)`, "bindPlanner", { request: resume }), sig, { disabled: researching });
				}
			}
			if (!data.courses.length && !data.error) el("p", "No courses yet.", list, "cp-muted");
			renderTasks(tasksBox, await ctx.call("tasks"), sig, () => loadCourses());
			mockRow.replaceChildren(); mocksBox.replaceChildren();
			hostButton(mockRow, "Start a system design mock", () => openNewSession("Mock: system design", "bindInterview", {}, "interview-prep"), sig);
			for (const m of await ctx.call("interviews")) el("div", `${m.date} · ${m.problem} · ${m.score}`, mocksBox, "cp-muted");
			jobsLine.replaceChildren();
			for (const j of jobs.filter((x) => x.status !== "succeeded").slice(-3)) {
				const row = el("div", `${j.kind} · ${j.courseId} · ${j.status}`, jobsLine);
				if (j.status === "failed" && j.tail) el("pre", j.tail.slice(-600), row, "cp-tail");
			}
			const running = jobs.some((j) => j.status === "running");
			if (running && !pollTimer) pollTimer = setInterval(() => void loadCourses(), 15_000);
			if (!running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
			void fileQueued();
		});

		// ---- lessons: start a seeded session, finish with a reference sheet ----
		// Every lesson gets buttons: Start (or Revisit once passed); with a linked
		// session also Open, Mark taught, Mark passed and New session.
		const lessonRows = (card, c, sessions, sig) => {
			const rows = el("div", undefined, card, "cp-lessons");
			for (const l of c.lessons) {
				const row = el("div", undefined, rows, "cp-lesson");
				el("span", `${l.id} — ${l.title}`, row);
				el("span", ` · ${l.status}`, row, "cp-muted");
				const linked = sessions.filter((s) => s.lesson === l.id).at(-1);
				const actions = el("span", undefined, row, "cp-actions");
				const start = async () => {
					const { title } = await ctx.call("lessonTitle", { courseId: c.id, lessonId: l.id });
					await openNewSession(title, "bindLesson", { courseId: c.id, lessonId: l.id }, c.id);
				};
				const isNext = c.next?.id === l.id;
				if (linked) {
					hostButton(actions, "Open", async () => ctx.app.openSession(linked.chatId), sig);
					hostButton(actions, "Mark taught", () => finish(linked, false), sig, { variant: "outline" });
					hostButton(actions, "Mark passed", () => finish(linked, true), sig, { variant: "outline" });
					hostButton(actions, "New session", start, sig, { variant: "ghost" });
				} else {
					hostButton(actions, l.status.startsWith("passed") ? "Revisit" : `Start ${l.id}`, start, sig, { variant: isNext ? "default" : "outline" });
				}
			}
		};
		const finish = async (linked, passed) => {
			status.textContent = `Writing the ${linked.lesson} reference sheet…`;
			const r = await ctx.call("finishLesson", { chatId: linked.chatId, passed });
			status.textContent = `${linked.lesson}: ${r.status} · ${r.sheet}`;
			await loadCourses();
		};

		// ---- planner conversation ----
		// Question cards and the transcript use the host's own widgets: mountOptionList
		// and mountAnsweredOptions are the session question card's option rows,
		// mountMarkdown is the host Markdown renderer.
		const LETTERS = "ABCD";
		const textOf = (m) => typeof m.content === "string" ? m.content
			: (m.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim();
		const markdown = (parent, text, sig) => { const box = el("div", undefined, parent, "cp-md"); ctx.ui.mountMarkdown(box, { text }, { signal: sig }); };
		let transcriptCtl = null, pendingCtl = null;

		const renderTranscript = (snap) => {
			transcriptCtl?.abort(); transcriptCtl = new AbortController();
			const sig = transcriptCtl.signal;
			transcript.replaceChildren();
			const answers = new Map(snap.messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId, textOf(m)]));
			for (const m of [...snap.messages, ...(snap.partial ? [snap.partial] : [])]) {
				if (m.role === "user") {
					const row = el("div", undefined, transcript, "cp-turn cp-you");
					el("div", "You", row, "cp-who"); markdown(row, textOf(m), sig);
				} else if (m.role === "assistant") {
					const t = textOf(m);
					if (t) { const row = el("div", undefined, transcript, "cp-turn"); el("div", "Planner", row, "cp-who"); markdown(row, t, sig); }
					for (const part of m.content ?? []) {
						if (part.type !== "toolCall") continue;
						if (part.name === "ask" && answers.has(part.id)) answeredCard(part.arguments ?? {}, answers.get(part.id), sig);
						else if (part.name !== "ask") el("div", `· ${part.name.replaceAll("_", " ")}`, transcript, "cp-muted");
					}
				}
			}
			transcript.scrollTop = transcript.scrollHeight;
		};

		const answeredCard = (args, answer, sig) => {
			const card = el("div", undefined, transcript, "cp-question cp-answered");
			markdown(card, args.question ?? "", sig);
			const opts = args.options ?? [];
			const hit = opts.findIndex((o) => answer === o || answer.startsWith(o + " — "));
			if (opts.length) {
				const box = el("div", undefined, card);
				ctx.ui.mountAnsweredOptions(box, { label: "Answer", options: opts.map((o, i) => ({ key: String(i), label: o, letter: LETTERS[i], selected: i === hit })) }, { signal: sig });
			}
			const note = hit >= 0 ? answer.slice(opts[hit].length).replace(/^ — /, "") : answer;
			if (note) markdown(card, `**Your answer:** ${note}`, sig);
		};

		const renderPending = (snap) => {
			const key = JSON.stringify(snap.pending.map((p) => p.toolCallId));
			if (pending.dataset.calls === key) return; // keep in-progress answers across refreshes
			pending.dataset.calls = key;
			pendingCtl?.abort(); pendingCtl = new AbortController();
			const sig = pendingCtl.signal;
			pending.replaceChildren();
			for (const call of snap.pending) {
				const args = call.input ?? {};
				const opts = args.options ?? [];
				let chosen = [], note = "";
				const card = el("div", undefined, pending, "cp-question");
				markdown(card, args.question ?? call.toolName, sig);
				let list = null, area, button;
				const ready = () => (opts.length ? chosen.length > 0 || note.trim() : note.trim());
				const sync = () => button.update({ disabled: !ready() });
				if (opts.length) {
					const box = el("div", undefined, card);
					list = ctx.ui.mountOptionList(box, {
						label: args.question ?? "Options", mode: "single", selected: chosen,
						options: opts.map((o, i) => ({ key: String(i), label: o, letter: LETTERS[i], ...(i === 0 ? { description: "Recommended" } : {}) })),
						onChange: (next) => { chosen = [...next]; list.update({ selected: chosen }); sync(); },
					}, { signal: sig });
				}
				const areaBox = el("div", undefined, card);
				area = ctx.ui.mountTextarea(areaBox, {
					label: opts.length ? "Add a note or your own answer (optional)" : "Your answer", value: note, rows: 3,
					placeholder: opts.length ? "Optional" : "Type your answer", onChange: (v) => { note = v; area.update({ value: note }); sync(); },
				}, { signal: sig });
				const buttonBox = el("div", undefined, card);
				button = ctx.ui.mountButton(buttonBox, {
					label: "Submit", disabled: true,
					onClick: guarded(async () => {
						const pickedLabel = chosen.length ? opts[Number(chosen[0])] : "";
						const value = pickedLabel && note.trim() ? `${pickedLabel} — ${note.trim()}` : (pickedLabel || note.trim());
						button.update({ disabled: true }); list?.update({ disabled: true });
						show(await ctx.call("answer", { id: selected, toolCallId: call.toolCallId, answer: value, requestId: crypto.randomUUID() }));
					}),
				}, { signal: sig });
			}
		};

		const show = (snap) => {
			if (!alive || snap.id !== selected) return;
			current = snap;
			status.textContent = snap.status + (snap.error ? ": " + snap.error : "");
			renderTranscript(snap);
			renderPending(snap);
			syncComposer();
		};
		let refreshing = false;
		const refresh = guarded(async () => {
			if (!selected || refreshing) return;
			refreshing = true;
			try { const id = selected; const snap = await ctx.call("get", { id }); if (id === selected) show(snap); }
			finally { refreshing = false; }
		});
		const loadAgents = guarded(async (preferred) => {
			const agents = await ctx.call("agents");
			if (!alive) return;
			agentOptions = agents.map((a) => ({ value: a.id, label: `${a.id.slice(0, 8)} · ${a.status}` }));
			selected = preferred ?? selected ?? agents.at(-1)?.id ?? null;
			// The host requires value to match an option, so an empty list shows a placeholder.
			pick.update(agentOptions.length ? { options: agentOptions, value: selected, disabled: false } : { options: NO_AGENTS, value: "", disabled: true });
			if (selected) await refresh();
			else { status.textContent = "Pick a model and create a planner conversation."; syncComposer(); }
		});
		ctx.ui.mountButton(createBox, { label: "New planner conversation", size: "sm", onClick: guarded(async () => {
			if (!model) throw new Error("Choose a configured model first");
			const snap = await ctx.call("create", { model: { ...model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) } });
			await loadAgents(snap.id);
		}) }, { signal });
		const pick = ctx.ui.mountSelect(pickBox, { label: "Planner conversation", value: "", options: NO_AGENTS, disabled: true,
			onChange: (v) => { selected = v; pick.update({ value: v }); pending.dataset.calls = ""; void refresh(); } }, { signal });

		const props = () => ({
			composer: {
				value: draft,
				onChange: (v) => { draft = v; syncComposer(); },
				onSend: () => void submit(),
				busy: sending || current?.status === "running",
				onStop: guarded(async () => { if (selected) { await ctx.call("abort", { id: selected }); await refresh(); } }),
				// A first message creates the conversation, so a picked model is enough.
				canSend: (!!selected || !!model) && !!draft.trim() && !sending && current?.status !== "running" && !current?.pending?.length,
				placeholder: "plan <topic>   or   plan /home/.../plan.md --tasks 16,17",
			},
			model: { value: model, onChange: (v) => { model = v; thinkingLevel = undefined; syncComposer(); } },
			thinking: { model, value: thinkingLevel, onChange: (v) => { thinkingLevel = v; syncComposer(); } },
			dictation: { onTranscript: (t) => { draft += (draft ? " " : "") + t; syncComposer(); } },
		});
		const syncComposer = () => { if (alive) composer?.update(props()); };
		const submit = guarded(async () => {
			if (!props().composer.canSend) return;
			if (!selected) {
				const snap = await ctx.call("create", { model: { ...model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) } });
				await loadAgents(snap.id);
			}
			const id = selected, typed = draft.trim();
			const first = !current?.messages?.length;
			const t = first && !typed.startsWith("plan ") ? `plan ${typed}` : typed;
			sending = true; syncComposer();
			try {
				const snap = await ctx.call("send", { id, text: t, requestId: crypto.randomUUID() });
				if (alive && selected === id) { draft = ""; show(snap); }
			} finally { sending = false; syncComposer(); }
		});
		composer = ctx.ui.mountStandardComposer(composerBox, props(), { signal });

		const offN = ctx.onNotification((ev) => {
			if (ev.topic === "agents-changed") void refresh();
			if (ev.topic === "courses-changed" || ev.topic === "jobs-changed") void loadCourses();
		});
		const offR = ctx.onResync(() => { void loadCourses(); void loadAgents(); });
		void loadCourses();
		void loadAgents();
		return () => {
			alive = false;
			if (pollTimer) clearInterval(pollTimer);
			composer.dispose(); offN(); offR();
			container.replaceChildren(); container.classList.remove("course-planner");
		};
	} });
	const tasksPanel = ctx.registerSidePanel({ id: "course-tasks", title: "Course tasks", mount(container) {
		container.classList.add("course-planner");
		let ctl = null;
		const load = async () => {
			ctl?.abort(); ctl = new AbortController();
			const box = document.createElement("div"); container.replaceChildren(box);
			renderTasks(box, await ctx.call("tasks"), ctl.signal, load);
		};
		void load();
		const off = ctx.onNotification((ev) => { if (ev.topic === "courses-changed") void load(); });
		return () => { ctl?.abort(); off(); container.replaceChildren(); };
	} });
	ctx.registerAction({ id: "tasks", name: "Course tasks", run: () => { tasksPanel.open(); } });
	ctx.placeAction({ id: "session-tasks", actionId: "tasks", location: "top-bar", sessions: ["teaching"] });
	ctx.registerAction({ id: "open", name: "Open courses", run: () => ctx.app.openView("courses") });
	ctx.placeAction({ id: "sidebar-open", actionId: "open", location: "sidebar" });
}
