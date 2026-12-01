(() => {
    "use strict";

    const $ = (id) => document.getElementById(id);
    const els = {
        sidebar: $("sidebar"), scrim: $("scrim"), chatList: $("chatList"),
        newChat: $("newChatBtn"), clearAll: $("clearBtn"),
        status: $("status"), statusText: $("statusText"),
        menu: $("menuBtn"), title: $("topbarTitle"),
        memoryBtn: $("memoryBtn"), noteCount: $("noteCount"), theme: $("themeBtn"),
        banner: $("banner"), scroller: $("scroller"),
        welcome: $("welcome"), welcomeSub: $("welcomeSub"), starters: $("starters"),
        thread: $("thread"), form: $("chatForm"), input: $("messageInput"), send: $("sendBtn"),
        drawer: $("drawer"), drawerClose: $("drawerClose"),
        noteForm: $("noteForm"), noteInput: $("noteInput"), notes: $("notes"),
        toast: $("toast"), model: $("modelSelect"),
    };

    const KEYS = {
        convs: "recall_conversations", notes: "recall_notes", active: "recall_active",
        theme: "recall_theme", access: "recall_access", model: "recall_model",
    };
    const MAX_NOTES = 50;
    const DEFAULT_TITLE = "New chat";

    const state = {
        conversations: [],   // [{id, title, created_at, updated_at, messages: [{role, content}]}]
        notes: [],           // [{id, content}]
        activeId: null,
        configured: true,
        providers: { gemini: { configured: false, model: "" }, huggingface: { configured: false, models: [] } },
        choice: { provider: "gemini", model: "" },
        busy: false,
        controller: null,
    };

    /* ------------------------------------------------------------------ *
     * Browser storage (memory lives here, private to this browser)
     * ------------------------------------------------------------------ */

    const store = {
        get(key) { try { return localStorage.getItem(key); } catch { return null; } },
        set(key, val) {
            try { localStorage.setItem(key, val); return true; } catch { return false; }
        },
        del(key) { try { localStorage.removeItem(key); } catch { /* unavailable */ } },
        json(key, fallback) {
            try { const v = JSON.parse(store.get(key)); return v ?? fallback; } catch { return fallback; }
        },
    };

    function persist() {
        const okC = store.set(KEYS.convs, JSON.stringify(state.conversations));
        const okN = store.set(KEYS.notes, JSON.stringify(state.notes));
        if (!okC || !okN) toast("Browser storage is full or blocked, so this chat may not be saved. Delete old chats to free space.");
    }

    function uid() {
        return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
    }
    const nowIso = () => new Date().toISOString();

    function sortConversations() {
        state.conversations.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    }
    const activeConv = () => state.conversations.find((c) => c.id === state.activeId) || null;

    function makeTitle(text) {
        const t = text.replace(/\s+/g, " ").trim();
        return t.length > 48 ? t.slice(0, 47).trimEnd() + "…" : t || DEFAULT_TITLE;
    }

    /* ------------------------------------------------------------------ *
     * Utilities
     * ------------------------------------------------------------------ */

    function esc(text) {
        return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }

    let toastTimer;
    function toast(text) {
        els.toast.textContent = text;
        els.toast.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2600);
    }

    async function getJson(path) {
        const res = await fetch(path);
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
        return body;
    }

    function nearBottom() {
        const s = els.scroller;
        return s.scrollHeight - s.scrollTop - s.clientHeight < 140;
    }
    function scrollToBottom(force = false) {
        if (force || nearBottom()) els.scroller.scrollTop = els.scroller.scrollHeight;
    }

    async function copyText(text, message = "Copied") {
        try {
            await navigator.clipboard.writeText(text);
            toast(message);
        } catch {
            toast("Couldn't copy. Select the text and copy it manually.");
        }
    }

    /* ------------------------------------------------------------------ *
     * Markdown (safe: all text is escaped before any tag is added)
     * ------------------------------------------------------------------ */

    function inline(src) {
        const codes = [];
        let s = src.replace(/`([^`\n]+)`/g, (_, c) => {
            codes.push(c);
            return `\u0000${codes.length - 1}\u0000`;
        });
        s = esc(s);
        s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
            '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
        s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
        s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1<em>$2</em>");
        s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
        return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
    }

    const RE = {
        fence: /^\s*```\s*([\w+#.-]*)\s*$/,
        heading: /^(#{1,4})\s+(.*)$/,
        hr: /^\s*([-*_])(\s*\1){2,}\s*$/,
        quote: /^\s*>\s?(.*)$/,
        list: /^(\s*)([-*+]|\d+[.)])\s+(.*)$/,
        tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
    };

    function codeBlock(lang, code) {
        const label = lang ? esc(lang) : "code";
        return `<div class="code-block"><div class="code-head"><span>${label}</span>` +
            `<button type="button" class="code-copy">Copy</button></div>` +
            `<pre><code>${esc(code)}</code></pre></div>`;
    }

    function splitRow(line) {
        let row = line.trim();
        if (row.startsWith("|")) row = row.slice(1);
        if (row.endsWith("|")) row = row.slice(0, -1);
        return row.split("|").map((c) => c.trim());
    }

    function renderList(lines) {
        const first = lines[0].match(RE.list);
        const baseIndent = first[1].replace(/\t/g, "    ").length;
        const ordered = /\d/.test(first[2]);
        const items = [];
        for (const line of lines) {
            const m = line.match(RE.list);
            const indent = m ? m[1].replace(/\t/g, "    ").length : -1;
            if (m && indent <= baseIndent) items.push({ text: m[3], children: [] });
            else if (items.length) items[items.length - 1].children.push(line);
        }
        const html = items.map((it) => {
            const nested = it.children.filter((l) => l.trim());
            const sub = nested.length && RE.list.test(nested[0]) ? renderList(nested) : "";
            const extra = nested.length && !sub ? " " + inline(nested.join(" ").trim()) : "";
            return `<li>${inline(it.text)}${extra}${sub}</li>`;
        }).join("");
        return ordered ? `<ol>${html}</ol>` : `<ul>${html}</ul>`;
    }

    function markdown(src) {
        const lines = src.replace(/\r\n/g, "\n").split("\n");
        const out = [];
        let i = 0;

        while (i < lines.length) {
            const line = lines[i];
            if (!line.trim()) { i++; continue; }

            let m = line.match(RE.fence);
            if (m) {
                const buf = [];
                i++;
                while (i < lines.length && !RE.fence.test(lines[i])) buf.push(lines[i++]);
                i++; // closing fence (absent while still streaming)
                out.push(codeBlock(m[1], buf.join("\n")));
                continue;
            }

            m = line.match(RE.heading);
            if (m) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }

            if (RE.hr.test(line)) { out.push("<hr>"); i++; continue; }

            if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
                const head = splitRow(line);
                i += 2;
                const rows = [];
                while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
                out.push('<div class="table-wrap"><table><thead><tr>' +
                    head.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>" +
                    rows.map((r) => "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") +
                    "</tbody></table></div>");
                continue;
            }

            if (RE.quote.test(line)) {
                const buf = [];
                while (i < lines.length && RE.quote.test(lines[i])) buf.push(lines[i++].match(RE.quote)[1]);
                out.push(`<blockquote>${markdown(buf.join("\n"))}</blockquote>`);
                continue;
            }

            if (RE.list.test(line)) {
                const buf = [];
                while (i < lines.length && lines[i].trim() && (RE.list.test(lines[i]) || /^\s+\S/.test(lines[i]))) buf.push(lines[i++]);
                out.push(renderList(buf));
                continue;
            }

            const buf = [];
            while (i < lines.length && lines[i].trim() && !RE.fence.test(lines[i]) && !RE.heading.test(lines[i]) &&
                !RE.list.test(lines[i]) && !RE.quote.test(lines[i]) && !RE.hr.test(lines[i])) buf.push(lines[i++]);
            out.push(`<p>${buf.map(inline).join("<br>")}</p>`);
        }
        return out.join("\n");
    }

    /* ------------------------------------------------------------------ *
     * Rendering the thread
     * ------------------------------------------------------------------ */

    const MARK = '<svg class="model-mark" viewBox="0 0 32 32" aria-hidden="true">' +
        '<circle cx="12" cy="16" r="9" fill="none" stroke="currentColor" stroke-width="2.4" opacity=".45"/>' +
        '<circle cx="20" cy="16" r="9" fill="currentColor"/></svg>';

    function showWelcome(show) {
        els.welcome.hidden = !show;
        els.thread.hidden = show;
    }

    function addUser(text) {
        const row = document.createElement("div");
        row.className = "msg user";
        const bubble = document.createElement("div");
        bubble.className = "user-bubble";
        bubble.textContent = text;
        row.appendChild(bubble);
        els.thread.appendChild(row);
        return row;
    }

    function addModel(text, { streaming = false, error = false } = {}) {
        const row = document.createElement("div");
        row.className = "msg model" + (error ? " error" : "");
        row.innerHTML = MARK + '<div class="model-body"><div class="prose"></div></div>';
        const prose = row.querySelector(".prose");
        row.dataset.raw = text;
        if (error) prose.textContent = text;
        else if (text) prose.innerHTML = markdown(text);
        if (streaming) prose.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
        els.thread.appendChild(row);
        if (!streaming && !error) attachActions(row);
        return row;
    }

    function attachActions(row) {
        if (row.querySelector(".msg-actions")) return;
        const actions = document.createElement("div");
        actions.className = "msg-actions";
        actions.innerHTML = '<button type="button" data-act="copy">Copy</button>';
        row.querySelector(".model-body").appendChild(actions);
    }

    function renderMessages(messages) {
        els.thread.innerHTML = "";
        messages.forEach((m) => (m.role === "user" ? addUser(m.content) : addModel(m.content)));
        showWelcome(messages.length === 0);
        scrollToBottom(true);
    }

    els.thread.addEventListener("click", (e) => {
        const codeBtn = e.target.closest(".code-copy");
        if (codeBtn) {
            copyText(codeBtn.closest(".code-block").querySelector("code").textContent, "Code copied");
            return;
        }
        const act = e.target.closest("[data-act='copy']");
        if (act) copyText(act.closest(".msg").dataset.raw || "", "Reply copied");
    });

    /* ------------------------------------------------------------------ *
     * Conversations (sidebar)
     * ------------------------------------------------------------------ */

    function groupLabel(iso) {
        const d = new Date(iso);
        const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
        if (d >= startOfToday) return "Today";
        const days = Math.ceil((startOfToday - d) / 86400000);
        if (days <= 1) return "Yesterday";
        if (days <= 7) return "Previous 7 days";
        if (days <= 30) return "Previous 30 days";
        return "Older";
    }

    function renderSidebar() {
        els.chatList.innerHTML = "";
        if (!state.conversations.length) {
            els.chatList.innerHTML = '<div class="list-empty">Your conversations will appear here.</div>';
            return;
        }
        let last = "";
        for (const c of state.conversations) {
            const label = groupLabel(c.updated_at);
            if (label !== last) {
                const h = document.createElement("div");
                h.className = "group-label";
                h.textContent = label;
                els.chatList.appendChild(h);
                last = label;
            }
            els.chatList.appendChild(chatItem(c));
        }
    }

    function chatItem(c) {
        const item = document.createElement("div");
        item.className = "chat-item" + (c.id === state.activeId ? " active" : "");
        item.innerHTML =
            `<button type="button" class="chat-open" title="${esc(c.title)}">${esc(c.title)}</button>` +
            `<span class="chat-tools">` +
            `<button type="button" class="tool" data-tool="rename" aria-label="Rename chat"><svg viewBox="0 0 20 20"><path d="M3.5 16.5l3.2-.7 8.4-8.4a1.9 1.9 0 0 0-2.7-2.7L4 13.1l-.5 3.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"/></svg></button>` +
            `<button type="button" class="tool" data-tool="delete" aria-label="Delete chat"><svg viewBox="0 0 20 20"><path d="M4.5 6h11M8 6V4.2h4V6m-5.2 0 .5 9.5h5.4l.5-9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg></button>` +
            `</span>`;

        item.querySelector(".chat-open").addEventListener("click", () => openConversation(c.id));

        item.querySelector("[data-tool='rename']").addEventListener("click", () => {
            const input = document.createElement("input");
            input.className = "rename-input";
            input.value = c.title;
            input.maxLength = 80;
            input.setAttribute("aria-label", "Chat title");
            item.replaceChildren(input);
            input.focus();
            input.select();
            let done = false;
            const finish = (save) => {
                if (done) return;
                done = true;
                const title = input.value.trim();
                if (save && title && title !== c.title) {
                    c.title = title.slice(0, 80);
                    persist();
                    if (c.id === state.activeId) els.title.textContent = c.title;
                }
                renderSidebar();
            };
            input.addEventListener("keydown", (e) => {
                if (e.key === "Enter") finish(true);
                if (e.key === "Escape") finish(false);
            });
            input.addEventListener("blur", () => finish(true));
        });

        const del = item.querySelector("[data-tool='delete']");
        let armed = false, timer;
        del.addEventListener("click", () => {
            if (!armed) {
                armed = true;
                del.classList.add("confirm");
                del.textContent = "Delete?";
                item.querySelector(".chat-tools").style.display = "flex";
                timer = setTimeout(renderSidebar, 3000);
                return;
            }
            clearTimeout(timer);
            if (state.busy && c.id === state.activeId) { toast("Stop the reply before deleting this chat."); return; }
            state.conversations = state.conversations.filter((x) => x.id !== c.id);
            persist();
            if (c.id === state.activeId) startNewChat(); else renderSidebar();
        });
        return item;
    }

    function openConversation(id) {
        if (state.busy) return;
        const conv = state.conversations.find((c) => c.id === id);
        if (!conv) { startNewChat(); return; }
        state.activeId = id;
        store.set(KEYS.active, id);
        els.title.textContent = conv.title;
        renderMessages(conv.messages);
        renderSidebar();
        closeSidebar();
    }

    function startNewChat() {
        if (state.busy) return;
        state.activeId = null;
        store.del(KEYS.active);
        els.title.textContent = DEFAULT_TITLE;
        els.thread.innerHTML = "";
        showWelcome(true);
        renderSidebar();
        closeSidebar();
        els.input.focus();
    }

    /* ------------------------------------------------------------------ *
     * Sending and streaming
     * ------------------------------------------------------------------ */

    function syncSendState() {
        els.send.classList.toggle("busy", state.busy);
        els.send.setAttribute("aria-label", state.busy ? "Stop generating" : "Send message");
        els.send.disabled = !state.busy && (!state.configured || !els.input.value.trim());
        els.model.disabled = state.busy;
    }

    function autoResize() {
        els.input.style.height = "auto";
        els.input.style.height = Math.min(els.input.scrollHeight, 200) + "px";
    }

    function ensureConversation() {
        let conv = activeConv();
        if (!conv) {
            const stamp = nowIso();
            conv = { id: uid(), title: DEFAULT_TITLE, created_at: stamp, updated_at: stamp, messages: [] };
            state.conversations.unshift(conv);
            state.activeId = conv.id;
            store.set(KEYS.active, conv.id);
        }
        return conv;
    }

    const REMEMBER_RE = /^\s*(?:\/remember|remember(?:\s+that)?)\s*[:,]?\s+([\s\S]+)$/i;

    function maybeSaveNote(text) {
        const m = text.match(REMEMBER_RE);
        if (!m) return false;
        return addNote(m[1], false);
    }

    function addNote(raw, announce = true) {
        const content = raw.replace(/\s+/g, " ").trim().slice(0, 300);
        if (!content) return false;
        if (state.notes.some((n) => n.content.toLowerCase() === content.toLowerCase())) return false;
        if (state.notes.length >= MAX_NOTES) {
            if (announce) toast(`Memory is full (${MAX_NOTES} notes). Delete one to add another.`);
            return false;
        }
        state.notes.push({ id: uid(), content });
        persist();
        renderNotes();
        return true;
    }

    async function postChat(messages, signal) {
        const send = (code) => fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(code ? { "X-Access-Code": code } : {}) },
            body: JSON.stringify({
                messages,
                notes: state.notes.map((n) => n.content),
                provider: state.choice.provider,
                model: state.choice.model,
            }),
            signal,
        });
        let res = await send(store.get(KEYS.access));
        if (res.status === 401) {
            const code = window.prompt("This chatbot is protected. Enter the access code:");
            if (code) {
                res = await send(code.trim());
                if (res.ok) store.set(KEYS.access, code.trim());
                else store.del(KEYS.access);
            }
        }
        return res;
    }

    async function sendMessage(raw) {
        const text = raw.trim();
        if (!text || state.busy || !state.configured) return;

        const conv = ensureConversation();
        const first = conv.messages.length === 0;
        conv.messages.push({ role: "user", content: text });
        conv.updated_at = nowIso();
        if (first || conv.title === DEFAULT_TITLE) conv.title = makeTitle(text);
        const savedNote = maybeSaveNote(text);
        sortConversations();
        persist();
        els.title.textContent = conv.title;
        renderSidebar();
        if (savedNote) toast("Saved to memory");

        showWelcome(false);
        addUser(text);
        els.input.value = "";
        autoResize();
        const row = addModel("", { streaming: true });
        scrollToBottom(true);
        state.busy = true;
        syncSendState();

        const prose = row.querySelector(".prose");
        let full = "";
        let failed = null;
        let frame = 0;
        const paint = () => {
            frame = 0;
            const stick = nearBottom();
            prose.innerHTML = markdown(full);
            prose.classList.add("cursor");
            if (stick) scrollToBottom(true);
        };

        state.controller = new AbortController();
        try {
            const res = await postChat(conv.messages, state.controller.signal);
            if (!res.ok) {
                let msg = `The server returned an error (${res.status}). If this is on Vercel, check the deployment Logs and that GEMINI_API_KEY is set.`;
                try { msg = (await res.json()).error || msg; } catch { /* keep default */ }
                throw new Error(msg);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let cut;
                while ((cut = buffer.indexOf("\n\n")) !== -1) {
                    const block = buffer.slice(0, cut);
                    buffer = buffer.slice(cut + 2);
                    if (!block.startsWith("data: ")) continue;
                    const evt = JSON.parse(block.slice(6));
                    if (evt.type === "delta") {
                        full += evt.text;
                        if (!frame) frame = requestAnimationFrame(paint);
                    } else if (evt.type === "model") {
                        state.providers.gemini.model = evt.model;
                        buildModelPicker();
                    } else if (evt.type === "error") {
                        failed = evt.message;
                    }
                }
            }
        } catch (err) {
            if (err.name !== "AbortError") failed = err.message || "Something went wrong.";
        } finally {
            if (frame) cancelAnimationFrame(frame);
            state.controller = null;
        }

        prose.classList.remove("cursor");
        if (full) {
            prose.innerHTML = markdown(full);
            row.dataset.raw = full;
            attachActions(row);
            conv.messages.push({ role: "model", content: full });
            conv.updated_at = nowIso();
            sortConversations();
            persist();
        } else {
            row.remove();
        }
        if (failed) addModel(failed, { error: true });

        state.busy = false;
        syncSendState();
        renderSidebar();
        els.input.focus();
        scrollToBottom(true);
    }

    /* ------------------------------------------------------------------ *
     * Memory notes
     * ------------------------------------------------------------------ */

    function renderNotes() {
        els.noteCount.textContent = state.notes.length;
        els.notes.innerHTML = "";
        if (!state.notes.length) {
            els.notes.innerHTML = '<li class="notes-empty">Nothing saved yet.</li>';
        }
        for (const n of state.notes) {
            const li = document.createElement("li");
            li.className = "note";
            li.innerHTML = `<p>${esc(n.content)}</p>` +
                `<button type="button" class="tool" aria-label="Delete note"><svg viewBox="0 0 20 20"><path d="M5 5l10 10M15 5 5 15" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg></button>`;
            li.querySelector("button").addEventListener("click", () => {
                state.notes = state.notes.filter((x) => x.id !== n.id);
                persist();
                renderNotes();
            });
            els.notes.appendChild(li);
        }
        const count = state.notes.length;
        els.welcomeSub.textContent = count
            ? `I'm holding ${count} ${count === 1 ? "note" : "notes"} about you, and every conversation is saved. Pick up where you left off.`
            : "Ask anything. I keep every conversation, so you can pick up where you left off.";
    }

    function openDrawer() { els.drawer.hidden = false; els.noteInput.focus(); }
    function closeDrawer() { els.drawer.hidden = true; els.memoryBtn.focus(); }

    els.noteForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (addNote(els.noteInput.value)) {
            els.noteInput.value = "";
            toast("Saved to memory");
        }
    });

    /* ------------------------------------------------------------------ *
     * Chrome: sidebar, theme, status
     * ------------------------------------------------------------------ */

    function openSidebar() { els.sidebar.classList.add("open"); els.scrim.hidden = false; }
    function closeSidebar() { els.sidebar.classList.remove("open"); els.scrim.hidden = true; }

    function shortName(id) { return id.includes("/") ? id.split("/").pop() : id; }

    function buildModelPicker() {
        const { gemini, huggingface } = state.providers;
        const options = [];
        if (gemini.configured) options.push({ provider: "gemini", model: gemini.model, label: gemini.model, group: "Google Gemini" });
        if (huggingface.configured) {
            huggingface.models.forEach((m) => options.push({ provider: "huggingface", model: m, label: shortName(m), group: "Hugging Face" }));
        }
        const saved = store.get(KEYS.model) || "";
        const key = (o) => `${o.provider}::${o.model}`;
        let pick = options.find((o) => key(o) === saved)
            || options.find((o) => o.provider === state.choice.provider && o.provider === "huggingface" && o.model === state.choice.model)
            || options.find((o) => o.provider === "gemini")
            || options[0];
        // Gemini's model name can change on fallback; keep it selected.
        if (!pick && options.length) pick = options[0];

        els.model.innerHTML = "";
        for (const group of ["Google Gemini", "Hugging Face"]) {
            const items = options.filter((o) => o.group === group);
            if (!items.length) continue;
            const og = document.createElement("optgroup");
            og.label = group;
            items.forEach((o) => {
                const opt = document.createElement("option");
                opt.value = key(o);
                opt.textContent = o.label;
                opt.title = o.model;
                og.appendChild(opt);
            });
            els.model.appendChild(og);
        }
        els.model.hidden = options.length === 0;
        if (pick) {
            els.model.value = key(pick);
            state.choice = { provider: pick.provider, model: pick.model };
            setStatus(true, `${pick.group === "Hugging Face" ? "Hugging Face" : "Gemini"} · ${shortName(pick.model)}`);
        }
    }

    els.model.addEventListener("change", () => {
        const [provider, ...rest] = els.model.value.split("::");
        state.choice = { provider, model: rest.join("::") };
        store.set(KEYS.model, els.model.value);
        const name = provider === "huggingface" ? "Hugging Face" : "Gemini";
        setStatus(true, `${name} · ${shortName(state.choice.model)}`);
        toast(`Now using ${shortName(state.choice.model)}. Your chat history carries over.`);
    });

    function showBanner(html) {
        els.banner.hidden = false;
        els.banner.innerHTML = html;
    }

    function setStatus(ok, text) {
        els.status.classList.toggle("ok", ok);
        els.status.classList.toggle("bad", !ok);
        els.statusText.textContent = text;
    }

    function currentTheme() {
        const set = document.documentElement.getAttribute("data-theme");
        if (set) return set;
        return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }

    /* ------------------------------------------------------------------ *
     * Wiring
     * ------------------------------------------------------------------ */

    els.form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (state.busy) { if (state.controller) state.controller.abort(); return; }
        sendMessage(els.input.value);
    });
    els.input.addEventListener("input", () => { autoResize(); syncSendState(); });
    els.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            if (!state.busy) sendMessage(els.input.value);
        }
    });
    els.starters.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-prompt]");
        if (btn) sendMessage(btn.dataset.prompt);
    });

    els.newChat.addEventListener("click", startNewChat);
    els.clearAll.addEventListener("click", () => {
        if (state.busy || !state.conversations.length) return;
        if (!window.confirm("Delete all chats? Your memory notes will be kept.")) return;
        state.conversations = [];
        persist();
        startNewChat();
        toast("All chats deleted");
    });

    els.menu.addEventListener("click", openSidebar);
    els.scrim.addEventListener("click", closeSidebar);
    els.memoryBtn.addEventListener("click", () => (els.drawer.hidden ? openDrawer() : closeDrawer()));
    els.drawerClose.addEventListener("click", closeDrawer);
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { if (!els.drawer.hidden) closeDrawer(); closeSidebar(); }
    });

    els.theme.addEventListener("click", () => {
        const next = currentTheme() === "dark" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", next);
        store.set(KEYS.theme, next);
    });

    async function init() {
        // Load memory from this browser.
        const convs = store.json(KEYS.convs, []);
        state.conversations = Array.isArray(convs) ? convs.filter((c) => c && c.id && Array.isArray(c.messages)) : [];
        const notes = store.json(KEYS.notes, []);
        state.notes = Array.isArray(notes) ? notes.filter((n) => n && typeof n.content === "string") : [];
        sortConversations();

        showWelcome(true);
        renderNotes();
        renderSidebar();
        autoResize();

        try {
            const health = await getJson("/api/health");
            state.providers = health.providers;
            state.configured = health.configured;
            if (health.configured) {
                buildModelPicker();
            } else {
                setStatus(false, "No API key");
                showBanner("No API key found. Set <code>GEMINI_API_KEY</code> and/or <code>HF_TOKEN</code> (in your <code>.env</code> file locally, or in Vercel's environment variables), then restart or redeploy.");
            }
        } catch (err) {
            // Keep sending enabled so the real error shows up when you try.
            setStatus(false, "Server not responding");
            showBanner("The server isn't responding (" + esc(err.message) + "). On Vercel, open the deployment's <b>Logs</b> tab to see why, and check that <code>/api/health</code> loads.");
        }
        syncSendState();

        const saved = store.get(KEYS.active);
        if (saved && state.conversations.some((c) => c.id === saved)) openConversation(saved);
        els.input.focus();
    }

    init();
})();