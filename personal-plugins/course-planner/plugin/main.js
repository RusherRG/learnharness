// course-planner frontend: a tabbed Courses view (courses with a detail pane, planning
// in native sessions filed into course folders, tasks, mock interviews), read-only.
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
	// Sessions this plugin bound (lesson, planner, mock): the Course action is enabled on them.
	let bound = new Set();
	const loadBound = async () => { bound = new Set(await ctx.call("boundChats")); ctx.refreshActions(); };
	ctx.registerView({ id: "courses", name: "Courses", mount(container, signal) {
		let alive = !signal.aborted, pollTimer = null;
		signal.addEventListener("abort", () => { alive = false; }, { once: true });
		container.classList.add("course-planner");
		const el = (tag, text, parent = container, cls) => {
			const n = document.createElement(tag);
			if (text !== undefined) n.textContent = text;
			if (cls) n.className = cls;
			parent.append(n);
			return n;
		};
		const rootLine = el("p", "", container, "cp-muted");
		const error = el("p", "", container, "cp-error"); error.setAttribute("role", "alert");
		const status = el("p", "", container, "cp-muted");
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
		// One way to start any course session: create it (private POST /api/chats),
		// link it in the backend, then open it with the public openSession.
		// With a courseId the session is filed into that course's folder before it opens.
		const openNewSession = async (title, bindOp, bindArgs, courseId) => {
			const { id } = await api("POST", "/api/chats", { title });
			await ctx.call(bindOp, { ...bindArgs, chatId: id });
			await loadBound();
			if (courseId) await fileSession(id, courseId);
			ctx.app.openSession(id);
		};

		// ---- widget helpers ----
		// Host button that disables itself while its action runs.
		const hostButton = (parent, label, fn, sig, extra = {}) => {
			const box = el("span", undefined, parent, "cp-btn");
			const h = ctx.ui.mountButton(box, { label, size: "sm", ...extra, onClick: guarded(async () => {
				h.update({ disabled: true });
				try { await fn(); } finally { if (alive && !sig.aborted) h.update({ disabled: false }); }
			}) }, { signal: sig });
			return h;
		};
		const badge = (parent, text, color, sig) =>
			ctx.ui.mountBadge(el("span", undefined, parent, "cp-badge"), color ? { text, color } : { text }, { signal: sig });
		// Disclosures are controlled; their open state is kept per key across re-renders.
		const openState = new Map();
		const disclosure = (parent, label, content, sig, key, initial = false) => {
			const box = el("div", undefined, parent, "cp-disclosure");
			const h = ctx.ui.mountDisclosure(box, { label, expanded: openState.get(key) ?? initial, content,
				onChange: (v) => { openState.set(key, v); h.update({ expanded: v }); } }, { signal: sig });
			return h;
		};
		const markdownBox = (parent, text, sig) => ctx.ui.mountMarkdown(el("div", undefined, parent, "cp-md"), { text }, { signal: sig });
		// A course file behind a disclosure: read (allowlisted by the backend) only when opened.
		const fileSection = (parent, label, courseId, name, sig) => disclosure(parent, label, (inner, s) => {
			el("p", "Loading…", inner, "cp-muted");
			void ctx.call("readCourseFile", { courseId, name }).then((f) => {
				if (s.aborted) return;
				inner.replaceChildren();
				markdownBox(inner, f.text + (f.truncated ? "\n\n*…truncated at 512 KiB*" : ""), s);
			}).catch((e) => {
				if (s.aborted) return;
				inner.replaceChildren();
				el("p", e instanceof Error ? e.message : String(e), inner, "cp-error");
			});
		}, sig, `file:${courseId}/${name}`);

		// ---- tabs ----
		const TABS = [["courses", "Courses"], ["plan", "Plan"], ["tasks", "Tasks"], ["mocks", "Mock interviews"]];
		let tab = "courses";
		const tabBox = el("div", undefined, container, "cp-tabs");
		const panes = Object.fromEntries(TABS.map(([id]) => [id, el("div", undefined, container, "cp-pane")]));
		const tabOptions = (openTasks) => TABS.map(([value, label]) => ({ value, label: value === "tasks" && openTasks ? `${label} (${openTasks})` : label }));
		const tabs = ctx.ui.mountSegmentedControl(tabBox, { label: "Section", value: tab, options: tabOptions(0), onChange: (v) => showTab(v) }, { signal });
		const showTab = (id) => { tab = id; tabs.update({ value: id }); for (const [k, p] of Object.entries(panes)) p.hidden = k !== id; };
		showTab(tab);

		// Everything the panes render from; replaced as a whole by refreshAll.
		let state = { data: { courses: [] }, jobs: [], lessonSessions: [], planners: [], taskGroups: [], mocks: [] };
		const lastJob = (courseId) => [...state.jobs].reverse().find((j) => j.courseId === courseId);
		const BADGE = { success: "var(--lh-success)", warning: "var(--lh-warning)", error: "var(--lh-error)" };
		const jobBadge = (parent, job, sig) => {
			if (job) badge(parent, `${job.kind} ${job.status}`, job.status === "running" ? BADGE.warning : job.status === "failed" ? BADGE.error : undefined, sig);
		};
		const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
		// Continue reopens the course's own planning session; New session starts over
		// from the resume prompt (the old one is gone or drifted).
		const RESUME = {
			research: (id) => `Resume planning course ${id}. Research is running or done; if research/report.md exists, continue to Grill.`,
			grill: (id) => `Resume planning course ${id}. Research is done; continue to Grill.`,
			confirm: (id) => `Resume planning course ${id}. The plan is written; continue to Confirm.`,
		};
		const planningButtons = (parent, c, sig) => {
			const resume = RESUME[c.stage]?.(c.id);
			if (!resume) return;
			const researching = lastJob(c.id)?.status === "running";
			const live = state.planners.filter((p) => p.courseId === c.id && p.exists).at(-1);
			const actions = el("span", undefined, parent, "cp-actions");
			if (live) hostButton(actions, researching ? "Research still running…" : "Continue", async () => ctx.app.openSession(live.chatId), sig, { disabled: researching });
			hostButton(actions, "New session",
				() => openNewSession(`Plan: ${c.title} (continue)`, "bindPlanner", { request: resume, courseId: c.id }, c.id), sig,
				{ variant: live ? "ghost" : "default", disabled: researching });
		};

		// ---- courses tab: grouped list + detail pane ----
		panes.courses.classList.add("cp-split");
		const courseList = el("div", undefined, panes.courses, "cp-list");
		const detail = el("div", undefined, panes.courses, "cp-detail");
		const GROUPS = ["In progress", "Active", "Planning", "Paused / Done"];
		const groupOf = (c) => (["paused", "done"].includes(c.status) ? "Paused / Done" : c.stage !== "active" ? "Planning" : c.started ? "In progress" : "Active");
		const ordered = () => GROUPS.flatMap((g) => state.data.courses.filter((c) => groupOf(c) === g));
		let selected = null, focusLesson = null, listCtl = null, detailCtl = null, detailKey = "";
		const renderList = () => {
			listCtl?.abort(); listCtl = new AbortController();
			const sig = listCtl.signal;
			courseList.replaceChildren();
			for (const g of GROUPS) {
				const members = state.data.courses.filter((c) => groupOf(c) === g);
				if (!members.length) continue;
				el("div", g, courseList, "cp-group");
				for (const c of members) {
					const row = el("div", undefined, courseList, "cp-course-row");
					hostButton(row, c.title, () => selectCourse(c.id), sig, { variant: c.id === selected ? "secondary" : "ghost", title: c.title });
					const badges = el("span", undefined, row, "cp-badges");
					badge(badges, c.stage === "active" ? `${c.passed}/${c.total} passed` : c.stage, undefined, sig);
					if (lastJob(c.id)?.status === "running") badge(badges, "running", BADGE.warning, sig);
				}
			}
			if (!state.data.courses.length && !state.data.error) el("p", "No courses yet. Plan one in the Plan tab.", courseList, "cp-muted");
		};
		const selectCourse = async (courseId, lessonId) => {
			selected = courseId; focusLesson = lessonId ?? null;
			if (lessonId) openState.set(`lesson:${courseId}:${lessonId}`, true);
			renderList();
			await renderDetail(true);
		};
		const lessonMarkdown = (l) => [
			`**Goal:** ${l.goal || "—"}`, `**Prerequisites:** ${l.prerequisites || "—"}`,
			`**Sources:**\n${l.sources.length ? l.sources.map((s) => `- ${s.replace(/^(\d+)\. /, "[$1] ")}`).join("\n") : "—"}`,
			`**Check:** ${l.check || "—"}`, ...(l.planTask && l.planTask !== "none" ? [`**Plan task:** ${l.planTask}`] : []),
		].join("\n\n");
		// Every lesson gets buttons: Start (or Revisit once passed); with a linked
		// session also Open, Mark taught, Mark passed and New session.
		const lessonActions = (parent, c, l, sessions, sig) => {
			const linked = sessions.filter((s) => s.lesson === l.id).at(-1);
			const actions = el("span", undefined, parent, "cp-actions");
			const start = async () => {
				const { title } = await ctx.call("lessonTitle", { courseId: c.id, lessonId: l.id });
				await openNewSession(title, "bindLesson", { courseId: c.id, lessonId: l.id }, c.id);
			};
			if (linked) {
				hostButton(actions, "Open", async () => ctx.app.openSession(linked.chatId), sig);
				hostButton(actions, "Mark taught", () => finish(linked, false), sig, { variant: "outline" });
				hostButton(actions, "Mark passed", () => finish(linked, true), sig, { variant: "outline" });
				hostButton(actions, "New session", start, sig, { variant: "ghost" });
			} else {
				hostButton(actions, l.status.startsWith("passed") ? "Revisit" : `Start ${l.id}`, start, sig, { variant: c.next?.id === l.id ? "default" : "outline" });
			}
		};
		const finish = async (linked, passed) => {
			status.textContent = `Writing the ${linked.lesson} reference sheet…`;
			const r = await ctx.call("finishLesson", { chatId: linked.chatId, passed });
			status.textContent = `${linked.lesson}: ${r.status} · ${r.sheet}`;
			await refreshAll();
		};
		// Re-render only when something the pane shows changed (or on a new selection),
		// so the 15 s poll during a job doesn't collapse or reload open sections.
		const renderDetail = async (force = false) => {
			const c = state.data.courses.find((x) => x.id === selected);
			const sessions = state.lessonSessions.filter((s) => s.course === selected && s.exists);
			const planners = state.planners.filter((p) => p.courseId === selected && p.exists);
			const key = JSON.stringify([c, lastJob(selected), sessions, planners]);
			if (!force && key === detailKey) return;
			detailKey = key;
			detailCtl?.abort(); detailCtl = new AbortController();
			const sig = detailCtl.signal;
			if (!c) { detail.replaceChildren(); return; }
			const d = await ctx.call("courseDetail", { courseId: c.id });
			if (sig.aborted || !alive) return;
			detail.replaceChildren();
			el("h2", d.title, detail);
			const meta = el("div", undefined, detail, "cp-row");
			el("span", [d.kind, d.status, d.project && [d.project.repo, d.project.tasks.length ? `tasks ${d.project.tasks.join(", ")}` : ""].filter(Boolean).join(" · ")].filter(Boolean).join(" · "), meta, "cp-muted");
			if (d.mission) markdownBox(el("div", undefined, detail, "cp-mission"), d.mission, sig);
			if (c.stage !== "active") {
				const row = el("div", undefined, detail, "cp-row");
				badge(row, `planning: ${c.stage}`, undefined, sig);
				jobBadge(row, lastJob(c.id), sig);
				planningButtons(row, c, sig);
			} else {
				el("div", c.next ? `Next: ${c.next.id} — ${c.next.title}` : "All lessons passed", detail, "cp-muted");
				const list = el("div", undefined, detail, "cp-lessons");
				for (const l of d.lessons) {
					const card = el("div", undefined, list, "cp-lesson-card");
					const row = el("div", undefined, card, "cp-lesson");
					el("span", `${l.id} — ${l.title}`, row, "cp-lesson-title");
					badge(row, l.status || "todo", l.status.startsWith("passed") ? BADGE.success : undefined, sig);
					lessonActions(row, c, l, sessions, sig);
					disclosure(card, "Details", (inner, s) => {
						markdownBox(inner, lessonMarkdown(l), s);
						if (l.sheet) fileSection(inner, "Reference sheet", c.id, `lessons/${l.sheet}`, s);
					}, sig, `lesson:${c.id}:${l.id}`, l.id === (focusLesson ?? c.next?.id));
				}
			}
			const files = el("div", undefined, detail, "cp-files");
			if (d.files.brief) fileSection(files, "Brief", c.id, "brief.md", sig);
			if (d.files.report) fileSection(files, "Research report", c.id, "research/report.md", sig);
			if (c.stage !== "active") return;
			for (const f of d.files.proposals) fileSection(files, `Proposals · ${f.replace(/\.md$/, "")}`, c.id, `proposals/${f}`, sig);
			const all = [...sessions.map((s) => ({ label: `${s.lesson} lesson`, ...s })), ...planners.map((p) => ({ label: "Planning", ...p }))]
				.sort((a, b) => String(b.at).localeCompare(String(a.at)));
			if (all.length) disclosure(files, `Sessions (${all.length})`, (inner, s) => {
				for (const x of all) {
					const row = el("div", undefined, inner, "cp-row");
					el("span", `${x.label} · ${when(x.at)}`, row);
					hostButton(row, "Open", async () => ctx.app.openSession(x.chatId), s, { variant: "outline" });
				}
			}, sig, `sessions:${c.id}`);
		};

		// ---- plan tab ----
		// Planning runs in a native session, so its questions use the session's own cards.
		el("h2", "New course", panes.plan);
		const sessionRow = el("div", undefined, panes.plan, "cp-row");
		let request = "";
		const reqInput = ctx.ui.mountInput(el("div", undefined, sessionRow, "cp-grow"), { label: "Topic or plan.md path", value: "", placeholder: "LLM fundamentals   or   /home/.../plan.md --tasks 16,17",
			onChange: (v) => { request = v; reqInput.update({ value: v }); startBtn.update({ disabled: !v.trim() }); } }, { signal });
		const startBtn = ctx.ui.mountButton(el("div", undefined, sessionRow), { label: "Start planning session", disabled: true, onClick: guarded(async () => {
			const topic = request.trim();
			startBtn.update({ disabled: true });
			await openNewSession(`Plan: ${topic}`, "bindPlanner", { request: topic.startsWith("plan ") ? topic : `plan ${topic}` });
		}) }, { signal });
		el("p", "Opens a normal session in planning mode. Send any first message (e.g. \"start\") to begin. Research and the lesson plan run in the background with the signed-in Claude Code; when the job finishes, Continue reopens the same session.", panes.plan, "cp-muted");
		const planLists = el("div", undefined, panes.plan, "cp-plan-lists");
		const renderPlan = (sig) => {
			planLists.replaceChildren();
			const section = (title, items, empty, row) => {
				el("h2", title, planLists);
				if (!items.length) { el("p", empty, planLists, "cp-muted"); return; }
				const box = el("div", undefined, planLists, "cp-lessons");
				for (const x of items) row(el("div", undefined, box, "cp-lesson-card"), x);
			};
			section("Being planned", state.data.courses.filter((c) => c.stage !== "active"), "Nothing being planned.", (card, c) => {
				const row = el("div", undefined, card, "cp-lesson");
				el("strong", c.title, row);
				badge(row, c.stage, undefined, sig);
				const job = lastJob(c.id);
				jobBadge(row, job, sig);
				planningButtons(row, c, sig);
				if (job?.status === "failed" && job.tail) disclosure(card, "Log", (inner) => { el("pre", job.tail.slice(-600), inner, "cp-tail"); }, sig, `log:${job.id}`);
			});
			section("Not yet a course", state.planners.filter((p) => p.courseId === null && p.exists), "No planning sessions waiting for a brief.", (card, p) => {
				const row = el("div", undefined, card, "cp-lesson");
				el("span", `Plan: ${p.request.replace(/^plan /, "").slice(0, 80)} · framing`, row);
				el("span", when(p.at), row, "cp-muted");
				hostButton(el("span", undefined, row, "cp-actions"), "Open", async () => ctx.app.openSession(p.chatId), sig);
			});
			const planned = new Map();
			for (const p of state.planners) if (p.courseId && (!planned.has(p.courseId) || p.at > planned.get(p.courseId).at)) planned.set(p.courseId, p);
			const activated = state.data.courses.filter((c) => c.stage === "active" && planned.has(c.id))
				.sort((a, b) => String(planned.get(b.id).at).localeCompare(String(planned.get(a.id).at))).slice(0, 5);
			section("Recently activated", activated, "No course planned here has been activated yet.", (card, c) => {
				const row = el("div", undefined, card, "cp-lesson");
				el("strong", c.title, row);
				const actions = el("span", undefined, row, "cp-actions");
				const p = planned.get(c.id);
				if (p.exists) hostButton(actions, "Open plan session", async () => ctx.app.openSession(p.chatId), sig, { variant: "outline" });
				hostButton(actions, "View course", async () => { showTab("courses"); await selectCourse(c.id); }, sig);
			});
		};

		// ---- tasks tab ----
		const tasksBox = el("div", undefined, panes.tasks, "cp-tasks");

		// ---- mocks tab ----
		el("p", "System design, scored against the senior IC bar, untimed. A fresh problem each time; the debrief records a scorecard and one drill in learning/interview-prep.", panes.mocks, "cp-muted");
		hostButton(el("div", undefined, panes.mocks, "cp-row"), "Start a system design mock", () => openNewSession("Mock: system design", "bindInterview", {}, "interview-prep"), signal);
		const mocksBox = el("div", undefined, panes.mocks, "cp-lessons");
		const renderMocks = (sig) => {
			mocksBox.replaceChildren();
			if (!state.mocks.length) { el("p", "No mocks yet.", mocksBox, "cp-muted"); return; }
			for (const m of state.mocks) {
				const card = el("div", undefined, mocksBox, "cp-lesson-card");
				const row = el("div", undefined, card, "cp-lesson");
				el("span", `${m.date} · ${m.problem}`, row);
				if (m.score) badge(row, m.score, undefined, sig);
				if (m.exists) hostButton(el("span", undefined, row, "cp-actions"), "Open", async () => ctx.app.openSession(m.chatId), sig, { variant: "outline" });
				if (m.scorecard) fileSection(card, "Scorecard", "interview-prep", `scorecards/${m.scorecard}`, sig);
			}
			fileSection(mocksBox, "Standing weaknesses", "interview-prep", "weaknesses.md", sig);
		};

		// ---- focus hint from the Course top-bar action (openView takes no parameters) ----
		const applyFocus = (f) => {
			if (!f) return;
			showTab(f.tab);
			if (!f.courseId) return;
			selected = f.courseId; focusLesson = f.lessonId ?? null;
			if (f.lessonId) openState.set(`lesson:${f.courseId}:${f.lessonId}`, true);
			detailKey = "";
		};
		const takeFocusNow = guarded(async () => {
			const f = await ctx.call("takeFocus");
			if (!alive || !f) return;
			applyFocus(f); renderList(); await renderDetail(true);
		});

		// ---- refresh ----
		let firstLoad = true;
		let paneCtl = null; // aborted on each re-render, disposing the panes' widgets
		const refreshAll = guarded(async () => {
			const [data, jobs, lessonSessions, planners, taskGroups, mocks] = await Promise.all(
				["courses", "jobs", "lessonSessions", "plannerSessions", "tasks", "mocks"].map((op) => ctx.call(op)));
			if (!alive) return;
			state = { data, jobs, lessonSessions, planners, taskGroups, mocks };
			rootLine.textContent = data.error ? `${data.error}: ${data.root}` : data.root;
			if (firstLoad) { firstLoad = false; const f = await ctx.call("takeFocus"); if (!alive) return; applyFocus(f); }
			if (!data.courses.some((c) => c.id === selected)) selected = ordered()[0]?.id ?? null;
			paneCtl?.abort(); paneCtl = new AbortController();
			const sig = paneCtl.signal;
			renderList(); renderPlan(sig); renderMocks(sig);
			renderTasks(tasksBox, taskGroups, sig, () => refreshAll());
			tabs.update({ options: tabOptions(taskGroups.flatMap((g) => g.tasks).filter((t) => t.status === "open" && !t.pendingDone).length) });
			const running = jobs.some((j) => j.status === "running");
			if (running && !pollTimer) pollTimer = setInterval(() => void refreshAll(), 15_000);
			if (!running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
			void fileQueued();
			await renderDetail();
		});

		const offN = ctx.onNotification((ev) => {
			if (ev.topic === "courses-changed" || ev.topic === "jobs-changed") void refreshAll();
			if (ev.topic === "focus-changed") void takeFocusNow();
		});
		const offR = ctx.onResync(() => { void refreshAll(); });
		void refreshAll();
		// ---- cleanup ----
		return () => {
			alive = false;
			if (pollTimer) clearInterval(pollTimer);
			offN(); offR();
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
	// "Course" in a bound session's top bar: open the view on that session's course
	// (lesson expanded), its planning entry, or the mocks. Disabled on other sessions.
	ctx.registerAction({ id: "course", name: "Course",
		disabled: (c) => !(c.surface === "session" && bound.has(c.sessionId)),
		run: async (c) => { if (c.surface !== "session") return; await ctx.call("focusFor", { chatId: c.sessionId }); ctx.app.openView("courses"); } });
	ctx.placeAction({ id: "session-course", actionId: "course", location: "top-bar", sessions: ["teaching"] });
	void loadBound();
	ctx.onNotification((ev) => { if (ev.topic === "courses-changed") void loadBound(); });
	ctx.onResync(() => { void loadBound(); });
}
