/**
 * Fakhri & Ciciiii's Memory Chamber - SPA Controller
 * Handles routing, stats, uploads, Scrapbook, Growth Notebook, A vs B Arena, Timeline, and the Recap slideshow.
 */

// Global State
const state = {
    auth: {
        username: null,
        csrfToken: null
    },
    selectedYear: null, // Active Memory Chamber Year (e.g. 2025)
    currentTab: "dashboard", // Current tab inside the Chamber
    guardianHostNote: null,
    usherTimer: null,
    ticketTeasers: {},
    slideGuardianCache: {},
    slideExplainSeq: 0,
    pageGuardianCache: {},
    pageExplainSeq: 0,
    inflightGuardian: {},
    endpointCache: {},
    inflightRequests: {},
    wrappedGuardianTimer: null,
    stats: { message_count: 0, sender_count: 0 },
    imports: [],
    years: [],
    // Recap Stories Slideshow
    recap: {
        activeYear: null,
        currentSlide: 0,
        totalSlides: 7,
        data: null,
        interval: null,
        progressRaf: null,
        typeCompleted: true,
        letterTypingMs: 0,
        isPaused: false,
        autoScroll: true,
        programmaticScroll: false,
        scrollPauseTimer: null,
        canvas: null,
        ctx: null,
        particles: [],
        animFrame: null,
        typeInterval: null,
        resizeBound: false
    },
    // Scrapbook Bulk Queue
    scrapbook: {
        queue: [],
        memories: [],
        currentFilter: "all",
        summaryTimer: null
    }
};

const MONTH_NAMES = {
    "01": "Jan", "02": "Feb", "03": "Mar", "04": "Apr",
    "05": "May", "06": "Jun", "07": "Jul", "08": "Aug",
    "09": "Sep", "10": "Oct", "11": "Nov", "12": "Dec"
};

function startChamberAudioIfNeeded(durationMs = 1500) {
    if (!window.chamberAudio) return;
    if (window.chamberAudio.currentKey !== "chamber") {
        window.chamberAudio.play("chamber", { crossfade: true, durationMs });
    }
}

// ==========================================================================
// 0. Security Helpers (CSRF Fetch Wrapper, Auth Session, Escaping)
// ==========================================================================

const _nativeFetch = window.fetch.bind(window);
window.fetch = async function (input, init = {}) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const method = (init.method || "GET").toUpperCase();
    const isApi = url.startsWith("/api/");

    if (isApi && method !== "GET" && method !== "HEAD" && state.auth.csrfToken) {
        const headers = new Headers(init.headers || {});
        if (!headers.has("X-CSRF-Token")) {
            headers.set("X-CSRF-Token", state.auth.csrfToken);
        }
        init = { ...init, headers };
    }

    const response = await _nativeFetch(input, init);
    if (response.status === 401 && url !== "/api/auth/login") {
        window.location.replace("/login");
    } else if (response.status === 403 && url.startsWith("/api/")) {
        loadAuthSession();
    } else if (response.status === 429 && typeof showStatus === "function") {
        showStatus("Too many requests — please wait a moment and try again.", true);
    }
    return response;
};

function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

async function loadAuthSession() {
    try {
        const res = await _nativeFetch("/api/auth/me");
        if (res.status === 401) {
            window.location.replace("/login");
            return false;
        }
        if (res.ok) {
            const data = await res.json();
            state.auth.username = data.username || null;
            state.auth.csrfToken = data.csrf_token || null;
            return true;
        }
    } catch (e) {
        console.error("Session verification error:", e);
    }
    return false;
}

async function logout() {
    try {
        await fetch("/api/auth/logout", { method: "POST" });
    } catch (e) {
        // Ignore network errors during logout redirect
    }
    window.location.replace("/login");
}

// ==========================================================================
// 1. SPA Initializer & Routing + Page Guardian Guidance
// ==========================================================================

document.addEventListener("DOMContentLoaded", () => {
    initApp();
});

async function initApp() {
    const justUnlocked = sessionStorage.getItem("chamber_just_unlocked") === "1";
    const audioHandoff = window.chamberAudio ? window.chamberAudio.consumeChamberHandoff() : false;

    if (justUnlocked) {
        sessionStorage.removeItem("chamber_just_unlocked");
        const shell = document.querySelector(".app-shell");
        if (shell) shell.classList.add("cinema-fade-enter");
    }

    const authed = await loadAuthSession();
    if (!authed) return;

    const audioBtn = document.querySelector("#btn-audio-toggle");
    if (window.chamberAudio && audioBtn) {
        window.chamberAudio.bindToggleButton(audioBtn);
    }

    if (audioHandoff || justUnlocked) {
        startChamberAudioIfNeeded(1800);
    }

    // Set up SPA tabs click (inside Chamber)
    document.querySelectorAll(".nav-tab").forEach(tab => {
        tab.addEventListener("click", (e) => {
            e.preventDefault();
            const tabId = tab.getAttribute("data-tab");
            switchTab(tabId);
        });
    });

    // Exit Chamber & Sign Out buttons
    document.querySelector("#btn-exit-chamber").onclick = exitChamber;
    const logoutHeader = document.querySelector("#btn-logout-header");
    if (logoutHeader) logoutHeader.onclick = logout;
    const logoutPortal = document.querySelector("#btn-logout-portal");
    if (logoutPortal) logoutPortal.onclick = logout;

    // Handle back/forward navigation using hashchange
    window.addEventListener("hashchange", handleHashChange);

    // Initial Routing check
    handleHashChange();

    // Initialize Dashboard logic
    initDashboard();

    // Initialize Portal Guardian Usher
    initPortalUsher();

    // Initialize Scrapbook logic
    initScrapbook();

    // Initialize Arena logic
    initArena();
}

function buildPageSummary(tabId, extra = {}) {
    const year = state.selectedYear || "all years";
    switch (tabId) {
        case "dashboard":
            return {
                page: "Stats Recap",
                year,
                total_messages: extra.total_messages ?? null,
                top_sender: extra.top_sender ?? null,
                busiest_month: extra.busiest_month ?? null
            };
        case "scrapbook":
            return {
                page: "Scrapbook",
                year,
                memory_count: extra.memory_count ?? state.scrapbook.memories.length,
                active_filter: state.scrapbook.currentFilter
            };
        case "growth":
            return {
                page: "Growth Notebook",
                year
            };
        case "arena":
            return {
                page: "Our Texting Dynamics",
                year
            };
        case "timeline":
            return {
                page: "Love Timeline",
                year,
                milestone_count: extra.milestone_count ?? null
            };
        case "import":
            return {
                page: "Import & Throwbacks",
                total_messages: state.stats.message_count,
                imports_count: state.imports.length
            };
        default:
            return { page: tabId, year };
    }
}

async function fetchGuardianExplanation({ year, targetType, targetKey, summary, cacheKey, timeoutMs = 7000 }) {
    if (state.inflightGuardian[cacheKey]) {
        return state.inflightGuardian[cacheKey];
    }

    const reqPromise = (async () => {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timerId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

        try {
            const res = await fetch("/api/guardian/explain", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: controller ? controller.signal : undefined,
                body: JSON.stringify({
                    year: year || "",
                    target_type: targetType,
                    target_key: String(targetKey),
                    summary
                })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const payload = await res.json();
            return String(payload.explanation || payload.note || payload.reply || payload.text || "")
                .replace(/<think>[\s\S]*?<\/think>/gi, "")
                .replace(/^["“']+|["”']+$/g, "")
                .replace(/\s{2,}/g, " ")
                .trim();
        } finally {
            if (timerId) clearTimeout(timerId);
            delete state.inflightGuardian[cacheKey];
        }
    })();

    state.inflightGuardian[cacheKey] = reqPromise;
    return reqPromise;
}

function getInstantSlideLine(index, yr) {
    if (index === 0) {
        return `Curtain's up on ${yr}—let's see what Fakhri and Ciciiii got up to this year ♥`;
    }
    const lastIdx = (state.recap.totalSlides || 7) - 1;
    if (index === lastIdx) {
        return `*smirks playfully* End of the slideshow! Ready to step inside the chamber and inspect the details?`;
    }
    return null;
}

async function explainSlideWithGuardian(index, data) {
    const box = document.querySelector("#wrapped-guardian-note");
    const textEl = document.querySelector("#wrapped-guardian-text");
    if (!box || !textEl || !data) return;

    const seq = ++state.slideExplainSeq;
    const yr = data.year || state.recap.activeYear || "this year";
    const cacheKey = `${yr}:slide:${index}`;

    box.hidden = false;

    const instantLine = getInstantSlideLine(index, yr);
    if (instantLine) {
        renderFormattedGuardianText(textEl, instantLine, false);
        return;
    }

    if (state.slideGuardianCache[cacheKey]) {
        renderFormattedGuardianText(textEl, state.slideGuardianCache[cacheKey], false);
        return;
    }

    renderFormattedGuardianText(textEl, "Loading...", true);

    try {
        const rawReply = await fetchGuardianExplanation({
            year: yr,
            targetType: "slide",
            targetKey: String(index),
            summary: buildSlideSummary(index, data),
            cacheKey,
            timeoutMs: 7000
        });
        if (seq !== state.slideExplainSeq) return;

        const finalText = rawReply || `*tilts head softly* A closer look at slide ${index + 1} from ${yr}.`;

        state.slideGuardianCache[cacheKey] = finalText;
        renderFormattedGuardianText(textEl, finalText, false);
    } catch (err) {
        console.warn("Guardian slide explain fallback:", err);
        if (seq === state.slideExplainSeq) {
            renderFormattedGuardianText(textEl, `*tilts head softly* A closer look at this moment from ${yr}.`, false);
        }
    }
}

async function explainPageWithGuardian(tabId, extra = {}) {
    const container = document.querySelector("#guardian-host-note");
    const textEl = document.querySelector("#guardian-host-text");
    if (!container || !textEl) return;

    const seq = ++state.pageExplainSeq;
    const yr = state.selectedYear || "portal";
    const cacheKey = `${yr}:page:${tabId}`;

    container.hidden = false;

    if (state.pageGuardianCache[cacheKey]) {
        typewriteUsherText(state.pageGuardianCache[cacheKey]);
        return;
    }

    typewriteUsherText("Loading...");

    try {
        const rawReply = await fetchGuardianExplanation({
            year: state.selectedYear || "",
            targetType: "page",
            targetKey: tabId,
            summary: buildPageSummary(tabId, extra),
            cacheKey
        });
        if (seq !== state.pageExplainSeq) return;

        const finalText = rawReply || `*tilts head softly* Welcome to ${tabId}—take your time exploring.`;
        state.pageGuardianCache[cacheKey] = finalText;
        typewriteUsherText(finalText);
    } catch (err) {
        if (seq === state.pageExplainSeq) {
            typewriteUsherText(`*tilts head softly* Here's your ${tabId} view—click around whenever you're ready.`);
        }
    }
}

function handleHashChange() {
    const hash = window.location.hash.replace("#", "") || "portal";

    if (hash === "portal") {
        exitChamber(false);
    } else if (hash === "import") {
        state.selectedYear = null;
        document.querySelector("#app-nav-header").style.display = "none";
        document.querySelectorAll(".spa-tab-content").forEach(c => c.classList.remove("active"));
        document.querySelector("#tab-import").classList.add("active");

        // Load admin & flashback panels
        loadStats();
        loadNostalgia();
        explainPageWithGuardian("import");
    } else {
        const validTabs = ["dashboard", "scrapbook", "growth", "arena", "timeline"];
        if (validTabs.includes(hash)) {
            if (!state.selectedYear) {
                // Fallback to portal
                exitChamber(true);
            } else {
                switchTab(hash, false);
            }
        } else {
            exitChamber(true);
        }
    }
}

function switchTab(tabId, updateHash = true) {
    state.currentTab = tabId;

    // Toggle nav active classes
    document.querySelectorAll(".nav-tab").forEach(tab => {
        if (tab.getAttribute("data-tab") === tabId) {
            tab.classList.add("active");
        } else {
            tab.classList.remove("active");
        }
    });

    // Toggle content views
    document.querySelectorAll(".spa-tab-content").forEach(content => {
        if (content.id === `tab-${tabId}`) {
            content.classList.add("active");
        } else {
            content.classList.remove("active");
        }
    });

    // Update browser address bar hash
    if (updateHash) {
        window.location.hash = tabId;
    }

    // Trigger tab-specific page loads
    triggerTabLoad(tabId);
}

function triggerTabLoad(tabId) {
    hideStatus();
    if (tabId !== "scrapbook") {
        stopScrapbookSummary();
    }
    switch (tabId) {
        case "portal":
            state.pageExplainSeq++;
            loadAvailableYears();
            loadGuardianHostNote();
            break;
        case "dashboard":
            loadChamberStats();
            break;
        case "scrapbook":
            loadMemories();
            break;
        case "growth":
            loadGrowthNotebook();
            explainPageWithGuardian("growth");
            break;
        case "arena":
            loadArenaData();
            break;
        case "timeline":
            loadTimeline();
            break;
    }
}

// Memory Chamber Access Flow
function enterChamber(year) {
    state.selectedYear = year;
    startChamberAudioIfNeeded(1400);

    // Display navigation header
    const header = document.querySelector("#app-nav-header");
    document.querySelector("#active-chamber-title").textContent = `🔒 ${year} Memory Chamber`;
    header.style.display = "flex";

    // Hide portal tab
    document.querySelector("#tab-portal").classList.remove("active");

    // Load first tab inside the chamber
    switchTab("dashboard", true);
}

function exitChamber(updateHash = true) {
    stopScrapbookSummary();
    state.selectedYear = null;

    // Hide navigation header
    document.querySelector("#app-nav-header").style.display = "none";

    // Hide all chamber tabs
    document.querySelectorAll(".spa-tab-content").forEach(c => c.classList.remove("active"));

    // Show main landing portal tab
    document.querySelector("#tab-portal").classList.add("active");

    if (updateHash) {
        window.location.hash = "portal";
    }

    triggerTabLoad("portal");
}

// ==========================================================================
// Status Bar / Banner Helpers
// ==========================================================================

function showStatus(message, isError = false) {
    const statusBar = document.querySelector("#status-bar");
    statusBar.textContent = message;
    statusBar.classList.toggle("error", isError);
    statusBar.hidden = false;
    if (isError) {
        statusBar.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
}

function hideStatus() {
    const statusBar = document.querySelector("#status-bar");
    statusBar.hidden = true;
    statusBar.classList.remove("error");
}

function numberFormat(val) {
    return new Intl.NumberFormat().format(val || 0);
}

// ==========================================================================
// 2. DASHBOARD PORTAL CONTROLLER (Stats, Nostalgia & Tickets list)
// ==========================================================================

function initDashboard() {
    const importForm = document.querySelector("#import-form");
    const chatFileInput = document.querySelector("#chat-file");
    const fileNameDisplay = document.querySelector("#file-name");

    importForm.addEventListener("submit", importChat);
    chatFileInput.addEventListener("change", () => {
        const file = chatFileInput.files[0];
        fileNameDisplay.textContent = file ? file.name : "Choose WhatsApp .txt file";
    });
}

async function loadStats() {
    try {
        const response = await fetch("/api/stats");
        if (!response.ok) throw new Error("Could not load database statistics.");
        const data = await response.json();

        state.stats = data.stats || { message_count: 0, sender_count: 0 };
        state.imports = data.imports || [];

        // Render stats
        document.querySelector("#message-count").textContent = numberFormat(state.stats.message_count);
        document.querySelector("#sender-count").textContent = numberFormat(state.stats.sender_count);
        document.querySelector("#import-count").textContent = numberFormat(state.imports.length);

        renderImportsHistory();
    } catch (err) {
        showStatus(err.message, true);
    }
}

function renderImportsHistory() {
    const importsList = document.querySelector("#imports-list");
    importsList.replaceChildren();

    if (!state.imports.length) {
        const empty = document.createElement("p");
        empty.className = "empty-state";
        empty.textContent = "No imports yet.";
        importsList.appendChild(empty);
        return;
    }

    state.imports.forEach(item => {
        const row = document.createElement("article");
        row.className = "import-row";

        const details = document.createElement("div");
        details.className = "import-details";
        const title = document.createElement("strong");
        title.textContent = item.filename;
        const meta = document.createElement("small");
        meta.textContent = `${numberFormat(item.message_count)} messages • ${new Date(item.imported_at).toLocaleDateString()}`;
        details.append(title, meta);

        const delBtn = document.createElement("button");
        delBtn.className = "btn-delete";
        delBtn.textContent = "×";
        delBtn.title = "Remove this import";
        delBtn.onclick = () => deleteImport(item.id, item.filename);

        row.append(details, delBtn);
        importsList.appendChild(row);
    });
}

async function deleteImport(id, name) {
    if (!confirm(`Are you sure you want to delete the import "${name}" and all of its messages? This action cannot be undone.`)) {
        return;
    }

    showStatus(`Deleting import "${name}"...`);
    try {
        const response = await fetch(`/api/import/delete?id=${id}`, { method: "POST" });
        if (!response.ok) throw new Error("Could not delete the import.");

        showStatus(`Deleted import "${name}".`);
        loadStats();
    } catch (err) {
        showStatus(err.message, true);
    }
}

async function importChat(event) {
    event.preventDefault();
    const chatFileInput = document.querySelector("#chat-file");
    const file = chatFileInput.files[0];
    if (!file) {
        showStatus("Please choose a WhatsApp .txt export first.", true);
        return;
    }
    if (!file.name.toLowerCase().endsWith(".txt")) {
        showStatus("Only .txt WhatsApp export files are allowed.", true);
        return;
    }
    if (file.size > 25 * 1024 * 1024) {
        showStatus("Chat export file exceeds the 25 MB upload limit.", true);
        return;
    }

    const formData = new FormData();
    formData.append("chat_file", file);

    showStatus("Importing chat memory into database. Please wait...");
    try {
        const response = await fetch("/api/import", {
            method: "POST",
            body: formData
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not parse or import this file.");

        chatFileInput.value = "";
        document.querySelector("#file-name").textContent = "Choose WhatsApp .txt file";

        showStatus(`Imported ${data.message_count} messages from "${data.filename}" successfully!`);
        loadStats();
        loadAvailableYears();
    } catch (err) {
        showStatus(err.message, true);
    }
}

async function loadNostalgia() {
    const container = document.querySelector("#nostalgia-content");
    container.replaceChildren();

    try {
        const response = await fetch("/api/on-this-day");
        if (!response.ok) return;
        const data = await response.json();

        const formatDateShort = (ts) => {
            if (!ts) return "";
            if (ts.includes("T")) return ts.split("T")[1]?.substring(0, 5) || ts;
            const parts = ts.split(" ");
            return parts.length > 1 ? parts[1].substring(0, 5) : ts;
        };

        if (data.type === "on_this_day") {
            document.querySelector("#nostalgia-title").textContent = `On This Day ⏳`;

            const yearsKeys = Object.keys(data.memories).sort();
            if (yearsKeys.length === 0) {
                container.innerHTML = `<p class="empty-state">No specific memories today. Keep chatting to create history!</p>`;
                return;
            }

            yearsKeys.forEach(yr => {
                const yearHeader = document.createElement("h4");
                yearHeader.style.margin = "12px 0 6px 0";
                yearHeader.style.color = "var(--accent-gold)";
                yearHeader.style.fontSize = "0.95rem";
                yearHeader.textContent = `In ${yr}`;
                container.appendChild(yearHeader);

                const msgs = data.memories[yr];
                msgs.forEach(m => {
                    const bubble = document.createElement("div");
                    bubble.className = `nostalgia-bubble ${m.sender === msgs[0].sender ? "partner" : "self"}`;

                    const text = document.createElement("p");
                    text.textContent = m.text;

                    const meta = document.createElement("div");
                    meta.className = "bubble-meta";
                    meta.innerHTML = `<strong>${escapeHtml(m.sender)}</strong> <span>${escapeHtml(formatDateShort(m.sent_at))}</span>`;

                    bubble.append(text, meta);
                    container.appendChild(bubble);
                });
            });
        } else {
            document.querySelector("#nostalgia-title").textContent = `Memory Lane (Flashback) 🎲`;
            document.querySelector("#nostalgia-subtitle").textContent = "Here is a random throwback snippet from our chat log.";

            const msgs = data.messages || [];
            if (msgs.length === 0) {
                container.innerHTML = `<p class="empty-state">Import chat files to reveal memory snippets.</p>`;
                return;
            }

            msgs.forEach(m => {
                const bubble = document.createElement("div");
                bubble.className = `nostalgia-bubble ${m.sender === msgs[0].sender ? "partner" : "self"}`;

                const text = document.createElement("p");
                text.textContent = m.text;

                const meta = document.createElement("div");
                meta.className = "bubble-meta";
                meta.innerHTML = `<strong>${escapeHtml(m.sender)}</strong> <span>${escapeHtml(formatDateShort(m.sent_at))}</span>`;

                bubble.append(text, meta);
                container.appendChild(bubble);
            });
        }
    } catch (err) {
        container.innerHTML = `<p class="empty-state">Could not load throwback snippets.</p>`;
    }
}

function renderFormattedGuardianText(targetEl, rawText, withCursor = false) {
    if (!targetEl) return;
    targetEl.replaceChildren();

    const segments = String(rawText || "").split(/(\*[^*]+\*)/g);
    for (const seg of segments) {
        if (!seg) continue;
        if (seg.startsWith("*") && seg.endsWith("*") && seg.length > 2) {
            const em = document.createElement("em");
            em.textContent = seg.slice(1, -1);
            targetEl.appendChild(em);
        } else {
            targetEl.appendChild(document.createTextNode(seg));
        }
    }

    if (withCursor) {
        const cursor = document.createElement("span");
        cursor.className = "usher-cursor";
        targetEl.appendChild(cursor);
    }
}

function typewriteUsherText(rawText) {
    const container = document.querySelector("#guardian-host-note");
    const textEl = document.querySelector("#guardian-host-text");
    if (!container || !textEl) return;

    clearTimeout(state.usherTimer);
    container.hidden = false;
    textEl.replaceChildren();

    const segments = String(rawText || "").split(/(\*[^*]+\*)/g);
    const tokens = [];
    for (const seg of segments) {
        if (!seg) continue;
        const isEm = seg.startsWith("*") && seg.endsWith("*") && seg.length > 2;
        const cleanSeg = isEm ? seg.slice(1, -1) : seg;
        for (const w of cleanSeg.split(/(\s+)/)) {
            if (!w) continue;
            tokens.push({ text: w, isEm, isSpace: /^\s+$/.test(w) });
        }
    }

    const cursor = document.createElement("span");
    cursor.className = "usher-cursor";
    textEl.appendChild(cursor);

    let idx = 0;
    const step = () => {
        if (idx >= tokens.length) {
            cursor.remove();
            return;
        }
        const tok = tokens[idx++];
        if (tok.isSpace) {
            textEl.insertBefore(document.createTextNode(tok.text), cursor);
            step();
            return;
        }
        const span = document.createElement("span");
        span.className = tok.isEm ? "usher-word action-em" : "usher-word";
        span.textContent = tok.text;
        textEl.insertBefore(span, cursor);
        state.usherTimer = setTimeout(step, 34);
    };
    step();
}

function initPortalUsher() {
    const hostCard = document.querySelector("#guardian-host-note");
    const toggleBtn = document.querySelector("#btn-guardian-toggle");

    function setGuardianCollapsed(collapsed) {
        if (!hostCard || !toggleBtn) return;
        hostCard.classList.toggle("collapsed", collapsed);
        toggleBtn.textContent = collapsed ? "+" : "–";
        toggleBtn.setAttribute("aria-label", collapsed ? "Expand Guardian" : "Minimize Guardian");
        toggleBtn.title = collapsed ? "Expand" : "Minimize";
    }

    if (toggleBtn && hostCard) {
        toggleBtn.onclick = () => {
            setGuardianCollapsed(!hostCard.classList.contains("collapsed"));
        };
    }
}

async function loadGuardianHostNote() {
    const container = document.querySelector("#guardian-host-note");
    const textEl = document.querySelector("#guardian-host-text");
    if (!container || !textEl) return;

    if (state.guardianHostNote) {
        if (!textEl.textContent.trim()) {
            typewriteUsherText(state.guardianHostNote);
        } else {
            container.hidden = false;
        }
        return;
    }

    try {
        const res = await fetch("/api/guardian/host-note");
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.note) {
            state.guardianHostNote = data.note;
            typewriteUsherText(data.note);
        }
    } catch (err) {
        // Non-critical greeting; portal remains fully usable
    }
}

function cleanTeaserText(raw) {
    let text = String(raw || "")
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .trim();

    if (!text) return "";

    const lines = text
        .split(/\r?\n+/)
        .map(line => line.trim())
        .filter(Boolean);

    if (lines.length > 1 && /^(the user wants|wait,|looking carefully|let me craft|so i should|the system\/user prompt|word count)/i.test(lines[0])) {
        text = lines[lines.length - 1];
    } else if (/^(the user wants|wait,|looking carefully|let me craft|so i should)/i.test(text)) {
        const tailMatch = text.match(/(?:let me craft something like:|so i should:|final line:|teaser:)\s*(.+)$/i);
        text = tailMatch ? tailMatch[1].trim() : "";
    }

    text = text
        .replace(/^.*?word\s*count(?:\s+of\s+teaser)?\s*:\s*/i, "")
        .replace(/\s*\(\d+\)/g, "")
        .replace(/^["“']+|["”']+$/g, "")
        .replace(/^\*+|\*+$/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();

    if (!text) return "";

    return text.length > 160 ? text.slice(0, 157).trimEnd() + "..." : text;
}

async function fetchTicketTeaser(year) {
    if (state.ticketTeasers[year]) return state.ticketTeasers[year];
    try {
        const res = await fetch(`/api/guardian/teaser?year=${encodeURIComponent(year)}`);
        if (!res.ok) return null;
        const data = await res.json();
        const cleaned = cleanTeaserText(data && data.teaser);
        if (cleaned) {
            state.ticketTeasers[year] = cleaned;
            return cleaned;
        }
    } catch (err) {
        return null;
    }
    return null;
}

function showTicketTeaser(year) {
    const el = document.querySelector("#ticket-hover-teaser");
    if (!el) return;
    const cached = state.ticketTeasers[year];
    if (cached) {
        el.textContent = cached;
        el.classList.add("visible");
        return;
    }
    el.textContent = `✨ Peeking inside your ${year} ticket...`;
    el.classList.add("visible");
    fetchTicketTeaser(year).then((teaser) => {
        if (teaser && el.classList.contains("visible")) {
            el.textContent = teaser;
        } else if (!teaser && el.classList.contains("visible")) {
            el.textContent = `✨ Late-night talks, favorite words, and memories waiting inside ${year}.`;
        }
    });
}

function hideTicketTeaser() {
    const el = document.querySelector("#ticket-hover-teaser");
    if (el) el.classList.remove("visible");
}

async function loadAvailableYears() {
    const grid = document.querySelector("#recap-tickets-grid");
    grid.replaceChildren();

    try {
        const response = await fetch("/api/recap/years");
        if (!response.ok) throw new Error();
        const data = await response.json();

        state.years = data.years || [];
        if (state.years.length === 0) {
            grid.innerHTML = `<p class="empty-state">Import WhatsApp export text files to unlock year recap tickets!</p>`;
            return;
        }

        state.years.forEach(yr => {
            const ticket = document.createElement("div");
            ticket.className = "recap-ticket";
            ticket.setAttribute("role", "button");
            ticket.setAttribute("tabindex", "0");
            ticket.setAttribute("aria-label", `Open ${yr} Our Story recap`);
            ticket.innerHTML = `
                <div class="washi-tape gold-tape ticket-tape" aria-hidden="true"></div>
                <div class="ticket-stub">
                    <span class="stub-year">${escapeHtml(yr)}</span>
                    <span class="stub-code">RECAP</span>
                </div>
                <div class="ticket-notch-left" aria-hidden="true"></div>
                <div class="ticket-notch-right" aria-hidden="true"></div>
                <div class="ticket-body">
                    <div class="ticket-top">
                        <span class="ticket-tag">Admit One</span>
                        <span class="ticket-number">No. ${escapeHtml(yr)}0${Math.floor(1000 + Math.random() * 9000)}</span>
                    </div>
                    <div class="ticket-mid">
                        <h3 class="ticket-title">Our Story</h3>
                    </div>
                    <div class="ticket-bottom">
                        <span class="ticket-venue">CHAMBER OF LOVE</span>
                        <span class="ticket-action">Open Recap stories <span class="ticket-arrow">&rarr;</span></span>
                    </div>
                </div>
            `;
            ticket.addEventListener("click", () => openWrappedStories(yr));
            ticket.addEventListener("mouseenter", () => showTicketTeaser(yr));
            ticket.addEventListener("mouseleave", hideTicketTeaser);
            ticket.addEventListener("focus", () => showTicketTeaser(yr));
            ticket.addEventListener("blur", hideTicketTeaser);
            ticket.addEventListener("keydown", (e) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openWrappedStories(yr);
                }
            });
            grid.appendChild(ticket);
            fetchTicketTeaser(yr);
        });
    } catch (err) {
        grid.innerHTML = `<p class="empty-state">Could not check available year recaps.</p>`;
    }
}

// ==========================================================================
// 3. FULLSCREEN WRAPPED RECAP THEATRE ENGINE + GUARDIAN SLIDE EXPLAINER
// ==========================================================================

function buildSlideSummary(index, data) {
    if (!data) return {};
    switch (index) {
        case 0:
            return {
                slide: "Cover",
                year: data.year,
                title: "Our Journey of Chat"
            };
        case 1:
            return {
                slide: "Total Messages & Monthly Chart",
                year: data.year,
                total_messages: data.total_messages,
                monthly: data.monthly || {}
            };
        case 2: {
            let peakHour = "00";
            let peakVal = -1;
            for (const [h, count] of Object.entries(data.hourly || {})) {
                if (count > peakVal) {
                    peakVal = count;
                    peakHour = h;
                }
            }
            return {
                slide: "Peak Texting Hour",
                year: data.year,
                peak_hour: `${String(peakHour).padStart(2, "0")}:00`,
                peak_messages: Math.max(0, peakVal)
            };
        }
        case 3:
            return {
                slide: "Our Vocabulary Cloud",
                year: data.year,
                top_words: (data.top_words || []).slice(0, 10)
            };
        case 4:
            return {
                slide: "Senders Comparison",
                year: data.year,
                top_senders: data.top_senders || []
            };
        case 5:
            return {
                slide: "AI Love Letter",
                year: data.year,
                letter_excerpt: String(data.ai_recap || "").slice(0, 600)
            };
        case 6:
            return {
                slide: "Unlock Chamber Menu",
                year: data.year
            };
        default:
            return {
                slide: `Slide ${index + 1}`,
                year: data.year
            };
    }
}

async function openWrappedStories(year) {
    startChamberAudioIfNeeded(1500);
    state.recap.activeYear = year;
    state.recap.currentSlide = 0;

    const loadingLines = [
        `🎟️ Punching your ${year} ticket and dimming the cinema lights...`,
        `✨ Gathering late-night chats, favorite words, and ${year} highlights...`,
        `💖 Little Guardian is warming up the story projector for you two...`
    ];
    let lineIdx = 0;
    showStatus(loadingLines[0]);

    const loadingTimer = setInterval(() => {
        lineIdx = (lineIdx + 1) % loadingLines.length;
        showStatus(loadingLines[lineIdx]);
    }, 1300);

    try {
        const response = await fetch(`/api/recap?year=${year}`);
        clearInterval(loadingTimer);
        if (!response.ok) throw new Error("Could not construct recap summaries.");
        state.recap.data = await response.json();

        hideStatus();

        // Show modal and start slideshow
        const modal = document.querySelector("#wrapped-modal");
        modal.style.display = "flex";
        document.body.style.overflow = "hidden"; // disable body scrolling

        initStoryCanvas();
        renderProgressSlots();
        loadSlideContent(0);
        startStoriesTimer();
        if (state.recap.totalSlides > 1 && state.recap.data) {
            const yr = state.recap.data.year || year;
            const nextKey = `${yr}:slide:1`;
            if (!state.slideGuardianCache[nextKey]) {
                fetchGuardianExplanation({
                    year: yr,
                    targetType: "slide",
                    targetKey: "1",
                    summary: buildSlideSummary(1, state.recap.data),
                    cacheKey: nextKey,
                    timeoutMs: 8000
                }).then((reply) => {
                    if (reply) state.slideGuardianCache[nextKey] = reply;
                }).catch(() => { });
            }
        }

        // Bind navigation zones and arrows
        document.querySelector("#zone-prev").onclick = prevSlide;
        document.querySelector("#zone-next").onclick = nextSlide;
        document.querySelector("#btn-prev-slide").onclick = prevSlide;
        document.querySelector("#btn-next-slide").onclick = nextSlide;
        document.querySelector("#btn-close-wrapped").onclick = closeWrappedStories;
        document.querySelector("#btn-cancel-stories").onclick = closeWrappedStories;

        // Enter Chamber Menu button link inside Wrapped Slide 7
        document.querySelector("#btn-enter-chamber-hub").onclick = () => {
            closeWrappedStories();
            enterChamber(year);
        };

        // Pause auto-advance while hovering, touching, or scrolling the AI Love Letter parchment
        const parchment = document.querySelector(".ai-parchment-scroll");
        const scrollBtn = document.querySelector("#btn-scroll-letter");
        if (parchment) {
            parchment.onmouseenter = () => { state.recap.isPaused = true; };
            parchment.onmouseleave = () => { state.recap.isPaused = false; };
            parchment.ontouchstart = () => { state.recap.isPaused = true; };
            parchment.ontouchend = () => { state.recap.isPaused = false; };
            parchment.onscroll = () => {
                updateLetterScrollButton(parchment);
                if (state.recap.programmaticScroll) {
                    state.recap.programmaticScroll = false;
                    return;
                }
                const nearBottom = parchment.scrollTop + parchment.clientHeight >= parchment.scrollHeight - 16;
                state.recap.autoScroll = nearBottom;
                state.recap.isPaused = true;
                clearTimeout(state.recap.scrollPauseTimer);
                state.recap.scrollPauseTimer = setTimeout(() => {
                    if (!parchment.matches(":hover")) state.recap.isPaused = false;
                }, 2500);
            };
        }

        if (scrollBtn && parchment) {
            scrollBtn.onclick = (e) => {
                e.stopPropagation();
                const nearBottom = parchment.scrollTop + parchment.clientHeight >= parchment.scrollHeight - 16;
                state.recap.isPaused = true;
                clearTimeout(state.recap.scrollPauseTimer);
                state.recap.scrollPauseTimer = setTimeout(() => {
                    if (!parchment.matches(":hover")) state.recap.isPaused = false;
                }, 2500);

                if (nearBottom) {
                    state.recap.autoScroll = false;
                    parchment.scrollTo({ top: 0, behavior: "smooth" });
                } else {
                    parchment.scrollBy({ top: 180, behavior: "smooth" });
                }
            };
        }

        document.onkeydown = handleWrappedKeydown;
    } catch (err) {
        clearInterval(loadingTimer);
        showStatus(err.message, true);
    }
}

function closeWrappedStories() {
    clearInterval(state.recap.interval);
    cancelAnimationFrame(state.recap.progressRaf);
    clearInterval(state.recap.typeInterval);
    clearTimeout(state.recap.scrollPauseTimer);
    clearTimeout(state.wrappedGuardianTimer);
    cancelAnimationFrame(state.recap.animFrame);

    document.querySelector("#wrapped-modal").style.display = "none";
    document.body.style.overflow = ""; // enable scrolling

    document.onkeydown = null;
    state.recap.activeYear = null;
    state.recap.isPaused = false;
    state.recap.autoScroll = true;
    state.recap.typeCompleted = true;
}

function handleWrappedKeydown(e) {
    if (!state.recap.activeYear) return;
    if (e.key === "Escape") {
        closeWrappedStories();
        return;
    }
    if (e.key === "ArrowLeft") {
        prevSlide();
        return;
    }
    if (e.key === "ArrowRight") {
        nextSlide();
        return;
    }
    if (state.recap.currentSlide === 5) {
        const parchment = document.querySelector(".ai-parchment-scroll");
        if (!parchment) return;
        if (e.key === "ArrowDown" || e.key === "PageDown") {
            e.preventDefault();
            state.recap.autoScroll = false;
            parchment.scrollBy({ top: e.key === "PageDown" ? 240 : 80, behavior: "smooth" });
        } else if (e.key === "ArrowUp" || e.key === "PageUp") {
            e.preventDefault();
            state.recap.autoScroll = false;
            parchment.scrollBy({ top: e.key === "PageUp" ? -240 : -80, behavior: "smooth" });
        }
    }
}

function updateLetterScrollButton(parchment) {
    const btn = document.querySelector("#btn-scroll-letter");
    if (!btn || !parchment) return;
    const hasOverflow = parchment.scrollHeight > parchment.clientHeight + 8;
    btn.hidden = !hasOverflow;
    if (!hasOverflow) return;
    const nearBottom = parchment.scrollTop + parchment.clientHeight >= parchment.scrollHeight - 16;
    btn.textContent = nearBottom ? "↑ Top" : "↓ Scroll";
}

function initStoryCanvas() {
    const canvas = document.querySelector("#wrapped-bg-canvas");
    state.recap.canvas = canvas;
    state.recap.ctx = canvas.getContext("2d");

    const resize = () => {
        if (!state.recap.canvas) return;
        state.recap.canvas.width = window.innerWidth;
        state.recap.canvas.height = window.innerHeight;
    };
    if (!state.recap.resizeBound) {
        window.addEventListener("resize", resize);
        state.recap.resizeBound = true;
    }
    resize();

    // Populate particles
    state.recap.particles = [];
    for (let i = 0; i < 35; i++) {
        state.recap.particles.push({
            x: Math.random() * canvas.width,
            y: Math.random() * canvas.height,
            size: Math.random() * 4 + 2,
            speedY: Math.random() * -0.5 - 0.2,
            color: Math.random() > 0.5 ? "rgba(217, 30, 91, 0.25)" : "rgba(144, 12, 63, 0.25)",
            blur: Math.random() * 5
        });
    }

    animateCanvas();
}

function animateCanvas() {
    const { canvas, ctx, particles } = state.recap;
    if (!canvas) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw background cherry gradient
    const grad = ctx.createRadialGradient(canvas.width / 2, canvas.height / 2, 50, canvas.width / 2, canvas.height / 2, canvas.width);
    grad.addColorStop(0, "#220710");
    grad.addColorStop(1, "#0a0104");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Draw particles
    particles.forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.shadowBlur = p.blur;
        ctx.shadowColor = p.color;
        ctx.fillStyle = p.color;
        ctx.fill();

        p.y += p.speedY;
        if (p.y < -10) {
            p.y = canvas.height + 10;
            p.x = Math.random() * canvas.width;
        }
    });

    state.recap.animFrame = requestAnimationFrame(animateCanvas);
}

function renderProgressSlots() {
    const barsContainer = document.querySelector("#wrapped-progress-bars");
    barsContainer.replaceChildren();

    for (let i = 0; i < state.recap.totalSlides; i++) {
        const slot = document.createElement("div");
        slot.className = "progress-bar-slot";
        slot.id = `slot-${i}`;
        slot.setAttribute("role", "button");
        slot.setAttribute("aria-label", `Go to story slide ${i + 1}`);
        slot.addEventListener("click", (e) => {
            e.stopPropagation();
            state.recap.currentSlide = i;
            loadSlideContent(i);
            startStoriesTimer();
        });

        const fill = document.createElement("div");
        fill.className = "progress-bar-fill";
        slot.appendChild(fill);

        barsContainer.appendChild(slot);
    }
}

function getSlideDuration(slideIndex) {
    if (slideIndex === 0) return 7500;
    // Give the AI Love Letter full typing time + 30s reading window so it never cuts off early
    if (slideIndex === 5) return Math.max(35000, state.recap.letterTypingMs + 30000);
    if (slideIndex === state.recap.totalSlides - 1) return 15000;
    return 10000;
}

function startStoriesTimer() {
    clearInterval(state.recap.interval);
    cancelAnimationFrame(state.recap.progressRaf);

    const current = state.recap.currentSlide;
    const duration = getSlideDuration(current);
    let elapsed = 0;
    let lastTime = performance.now();

    for (let i = 0; i < state.recap.totalSlides; i++) {
        const slot = document.querySelector(`#slot-${i}`);
        const fill = slot ? slot.querySelector(".progress-bar-fill") : null;
        if (!slot || !fill) continue;

        slot.classList.remove("viewed", "active");
        if (i < current) {
            slot.classList.add("viewed");
            fill.style.transform = "scaleX(1)";
        } else if (i === current) {
            slot.classList.add("active");
            fill.style.transform = "scaleX(0)";
        } else {
            fill.style.transform = "scaleX(0)";
        }
    }

    const activeFill = document.querySelector(`#slot-${current} .progress-bar-fill`);
    const tick = (now) => {
        if (!state.recap.activeYear || state.recap.currentSlide !== current) return;
        const delta = Math.min(100, Math.max(0, now - lastTime));
        lastTime = now;

        if (!state.recap.isPaused) {
            elapsed += delta;
        }

        let progress = Math.min(1, elapsed / duration);
        // Never advance off the AI Love Letter slide before typing completes
        if (current === 5 && !state.recap.typeCompleted && progress >= 0.96) {
            progress = 0.96;
        }

        if (activeFill) {
            activeFill.style.transform = `scaleX(${progress.toFixed(4)})`;
        }

        if (progress < 1 || (current === 5 && !state.recap.typeCompleted)) {
            state.recap.progressRaf = requestAnimationFrame(tick);
        } else if (current < state.recap.totalSlides - 1) {
            nextSlide();
        }
    };

    state.recap.progressRaf = requestAnimationFrame(tick);
}

function nextSlide() {
    if (state.recap.currentSlide < state.recap.totalSlides - 1) {
        state.recap.currentSlide++;
        loadSlideContent(state.recap.currentSlide);
        startStoriesTimer();
    }
}

function prevSlide() {
    if (state.recap.currentSlide > 0) {
        state.recap.currentSlide--;
        loadSlideContent(state.recap.currentSlide);
        startStoriesTimer();
    }
}

function loadSlideContent(index) {
    clearInterval(state.recap.typeInterval);
    clearTimeout(state.recap.scrollPauseTimer);
    state.recap.isPaused = false;
    state.recap.typeCompleted = index !== 5;

    document.querySelectorAll(".story-slide").forEach(slide => {
        if (parseInt(slide.getAttribute("data-slide-index")) === index) {
            slide.classList.add("active");
        } else {
            slide.classList.remove("active");
        }
    });

    const data = state.recap.data;
    if (!data) return;

    explainSlideWithGuardian(index, data);

    switch (index) {
        case 0: // Cover
            document.querySelector("#slide-year-val").textContent = data.year;
            break;
        case 1: // Stats
            document.querySelector("#wrapped-total-msg").textContent = numberFormat(data.total_messages);
            document.querySelectorAll(".year-placeholder").forEach(el => el.textContent = data.year);
            renderWrappedMonthlyChart(data.monthly);
            break;
        case 2: // Peak hour clock
            renderWrappedClock(data.hourly);
            break;
        case 3: // Word cloud
            renderWrappedWordsCloud(data.top_words);
            break;
        case 4: // Personas
            renderWrappedPersonas(data);
            break;
        case 5: // AI letter scroll
            typewriteScrollText(data.ai_recap);
            break;
    }
}

function renderWrappedMonthlyChart(monthly = {}) {
    const container = document.querySelector("#wrapped-monthly-bars");
    container.replaceChildren();

    const maxVal = Math.max(...Object.values(monthly), 1);

    Object.keys(monthly).sort().forEach(m => {
        const count = monthly[m];
        const pct = (count / maxVal) * 100;

        const col = document.createElement("div");
        col.className = "wrapped-month-col";

        const bar = document.createElement("div");
        bar.className = "wrapped-month-bar";
        bar.style.height = "0%";
        col.append(bar);

        const label = document.createElement("span");
        label.className = "wrapped-month-label";
        label.textContent = MONTH_NAMES[m] || m;
        col.append(label);

        container.appendChild(col);
        setTimeout(() => {
            bar.style.height = `${Math.max(pct, 4)}%`;
        }, 100);
    });
}

function renderWrappedClock(hourly = {}) {
    let peakHour = "00";
    let peakVal = -1;

    for (const [h, count] of Object.entries(hourly)) {
        if (count > peakVal) {
            peakVal = count;
            peakHour = h;
        }
    }

    const hourInt = parseInt(peakHour, 10);
    const textTime = `${peakHour.padStart(2, '0')}:00`;
    document.querySelector("#wrapped-peak-hour-text").textContent = textTime;

    const hrRotation = hourInt * 30;
    document.querySelector("#clock-hand-hour").style.transform = `rotate(${hrRotation}deg)`;
    document.querySelector("#clock-hand-min").style.transform = `rotate(0deg)`;
}

function renderWrappedWordsCloud(words = []) {
    const cloud = document.querySelector("#wrapped-words-cloud");
    cloud.replaceChildren();

    if (words.length === 0) {
        cloud.innerHTML = `<p class="empty-state" style="padding-top: 100px;">No typical words found.</p>`;
        return;
    }

    const parentW = cloud.clientWidth || 360;
    const parentH = cloud.clientHeight || 240;

    const cols = 3;
    const rows = 5;
    const colW = parentW / cols;
    const rowH = parentH / rows;

    words.slice(0, cols * rows).forEach((w, idx) => {
        const span = document.createElement("span");
        span.className = "cloud-word";
        span.textContent = w.word;

        const size = Math.max(12, 24 - idx * 1.1);
        span.style.fontSize = `${size}px`;
        span.style.lineHeight = "1.15";
        span.style.whiteSpace = "nowrap";

        const colors = ["#ff85a1", "#ffccd5", "#ffbe0b", "#ffb703", "#ffffff", "#f3cbd2"];
        span.style.color = colors[idx % colors.length];

        const colIdx = idx % cols;
        const rowIdx = Math.floor(idx / cols);

        const x = colIdx * colW + colW / 2;
        const y = rowIdx * rowH + rowH / 2;

        span.style.left = `${x}px`;
        span.style.top = `${y}px`;
        span.style.transform = "translate(-50%, -50%)";

        cloud.appendChild(span);
    });
}

function renderWrappedPersonas(data) {
    const countA = data.top_senders[0]?.msg_count || 0;
    const nameA = data.top_senders[0]?.sender || "Fakhri";
    const countB = data.top_senders[1]?.msg_count || 0;
    const nameB = data.top_senders[1]?.sender || "Ciciiii";

    const avatarA = (nameA.toLowerCase().startsWith("f")) ? "🧔" : "👩";
    const avatarB = (nameB.toLowerCase().startsWith("f")) ? "🧔" : "👩";

    document.querySelector("#wrapped-sender-name-a").textContent = nameA;
    document.querySelector("#wrapped-sender-count-a").textContent = numberFormat(countA);
    document.querySelector(".wrapper-card-a .card-avatar").textContent = avatarA;

    document.querySelector("#wrapped-sender-name-b").textContent = nameB;
    document.querySelector("#wrapped-sender-count-b").textContent = numberFormat(countB);
    document.querySelector(".wrapper-card-b .card-avatar").textContent = avatarB;
}

function typewriteScrollText(rawMarkdown = "") {
    const parchment = document.querySelector(".ai-parchment-scroll");
    const textDiv = document.querySelector("#wrapped-ai-recap-text");
    textDiv.replaceChildren();

    const formattedHtml = parseGrowthMarkdown(rawMarkdown);
    textDiv.innerHTML = "";

    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = formattedHtml;
    const fullText = tempDiv.innerHTML;
    const visibleLength = (tempDiv.textContent || "").length;

    let charIndex = 0;
    const charsPerTick = 3;
    const tickMs = 15;

    clearInterval(state.recap.typeInterval);
    state.recap.typeCompleted = false;
    state.recap.autoScroll = true;
    state.recap.letterTypingMs = Math.ceil((visibleLength / charsPerTick) * tickMs);
    if (parchment) {
        state.recap.programmaticScroll = true;
        parchment.scrollTop = 0;
        updateLetterScrollButton(parchment);
    }

    if (!fullText.length) {
        state.recap.typeCompleted = true;
        return;
    }

    state.recap.typeInterval = setInterval(() => {
        if (charIndex < fullText.length) {
            let advanced = 0;
            while (charIndex < fullText.length && advanced < charsPerTick) {
                if (fullText[charIndex] === '<') {
                    const closeIndex = fullText.indexOf('>', charIndex);
                    charIndex = closeIndex !== -1 ? closeIndex + 1 : charIndex + 1;
                } else if (fullText[charIndex] === '&') {
                    const semiIndex = fullText.indexOf(';', charIndex);
                    charIndex = (semiIndex !== -1 && semiIndex - charIndex < 10) ? semiIndex + 1 : charIndex + 1;
                    advanced++;
                } else {
                    charIndex++;
                    advanced++;
                }
            }
            textDiv.innerHTML = fullText.substring(0, charIndex);
            if (parchment) {
                if (state.recap.autoScroll) {
                    state.recap.programmaticScroll = true;
                    parchment.scrollTop = parchment.scrollHeight;
                }
                updateLetterScrollButton(parchment);
            }
        } else {
            clearInterval(state.recap.typeInterval);
            state.recap.typeCompleted = true;
            if (parchment) updateLetterScrollButton(parchment);
        }
    }, tickMs);
}

// ==========================================================================
// 4. CHAMBER STATS PANEL (View detailed Year Stats inside Chamber)
// ==========================================================================

async function loadChamberStats() {
    const year = state.selectedYear;
    document.querySelector("#recap-tab-title").textContent = `${year} Stats Recap`;

    showStatus(`Loading statistical dashboard for ${year}...`);
    try {
        const response = await fetch(`/api/recap?year=${year}`);
        if (!response.ok) throw new Error("Could not retrieve stats.");
        const data = await response.json();

        renderChamberDashboard(data);
        hideStatus();
    } catch (err) {
        showStatus(err.message, true);
    }
}

function renderChamberDashboard(data) {
    // 1. Top Cards
    document.querySelector("#recap-msg-count").textContent = numberFormat(data.total_messages);

    const best = data.top_senders[0];
    document.querySelector("#recap-top-sender").textContent = best ? `${best.sender} (${numberFormat(best.msg_count)})` : "-";

    let maxMonthVal = -1;
    let busiestMonthName = "-";
    for (const [mKey, val] of Object.entries(data.monthly || {})) {
        if (val > maxMonthVal) {
            maxMonthVal = val;
            busiestMonthName = MONTH_NAMES[mKey] || mKey;
        }
    }
    document.querySelector("#recap-active-month").textContent = maxMonthVal > 0 ? `${busiestMonthName} (${numberFormat(maxMonthVal)})` : "-";

    // 2. Monthly Chart
    const mChart = document.querySelector("#recap-monthly-chart");
    if (mChart) {
        mChart.replaceChildren();
        const monthly = data.monthly || {};
        const maxMonthMsg = Math.max(...Object.values(monthly), 1);

        Object.keys(monthly).sort().forEach(m => {
            const count = monthly[m];
            const pct = (count / maxMonthMsg) * 100;

            const wrapper = document.createElement("div");
            wrapper.className = "chart-bar-wrapper";

            const bar = document.createElement("div");
            bar.className = "chart-bar";
            bar.style.height = `${Math.max(pct, 4)}%`;

            const tooltip = document.createElement("span");
            tooltip.className = "chart-tooltip";
            tooltip.textContent = `${numberFormat(count)} messages`;
            bar.appendChild(tooltip);

            const label = document.createElement("span");
            label.className = "bar-label";
            label.textContent = MONTH_NAMES[m] || m;

            wrapper.append(bar, label);
            mChart.appendChild(wrapper);
        });
    }

    // 3. Hourly Chart
    const hChart = document.querySelector("#recap-hourly-chart");
    if (hChart) {
        hChart.replaceChildren();
        const hourly = data.hourly || {};
        const maxHourMsg = Math.max(...Object.values(hourly), 1);

        Object.keys(hourly).sort().forEach(h => {
            const count = hourly[h];
            const pct = (count / maxHourMsg) * 100;

            const wrapper = document.createElement("div");
            wrapper.className = "hourly-bar-wrapper";

            const bar = document.createElement("div");
            bar.className = "hourly-bar";
            bar.style.height = `${Math.max(pct, 4)}%`;

            const tooltip = document.createElement("span");
            tooltip.className = "chart-tooltip";
            tooltip.textContent = `${h}:00 - ${numberFormat(count)} messages`;
            bar.appendChild(tooltip);

            const label = document.createElement("span");
            label.className = "bar-label";
            if (parseInt(h, 10) % 4 === 0) {
                label.textContent = `${h}h`;
            }

            wrapper.append(bar, label);
            hChart.appendChild(wrapper);
        });
    }

    // 4. Top Words List (trimmed duplicate word cloud)
    const wordsList = document.querySelector("#recap-words-list");
    if (wordsList) {
        wordsList.replaceChildren();
        (data.top_words || []).slice(0, 10).forEach((w, idx) => {
            const item = document.createElement("div");
            item.className = "ranking-item";
            item.innerHTML = `
                <div class="rank-left">
                    <span class="rank-number">#${idx + 1}</span>
                    <span class="rank-name">${escapeHtml(w.word)}</span>
                </div>
                <span class="rank-count">${numberFormat(w.count)} times</span>
            `;
            wordsList.appendChild(item);
        });
    }

    // 5. AI text summary
    document.querySelector("#recap-ai-text").innerHTML = parseGrowthMarkdown(data.ai_recap);

    explainPageWithGuardian("dashboard", {
        total_messages: data.total_messages,
        top_sender: best ? best.sender : null,
        busiest_month: maxMonthVal > 0 ? busiestMonthName : null
    });
}

// ==========================================================================
// 5. MODULE: SCRAPBOOK (Polaroid Corkboard & bulk upload file conversion)
// ==========================================================================

function initScrapbook() {
    const dropZone = document.querySelector("#scrapbook-drop-zone");
    const fileInput = document.querySelector("#scrapbook-file-input");

    dropZone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => handleFilesSelected(e.target.files));

    dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropZone.classList.add("dragover");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
    dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("dragover");
        handleFilesSelected(e.dataTransfer.files);
    });

    document.querySelector("#btn-apply-group").onclick = applyGroupDefaults;
    document.querySelector("#btn-import-all").onclick = importAllMemories;
    document.querySelector("#btn-clear-queue").onclick = clearQueue;
}

async function handleFilesSelected(files) {
    for (let file of Array.from(files)) {
        const isHeic = file.name.toLowerCase().endsWith(".heic") || file.type === "image/heic";
        const isVideo = file.type.startsWith("video/") || file.name.toLowerCase().endsWith(".mov") || file.name.toLowerCase().endsWith(".mp4");

        if (!file.type.startsWith("image/") && !isVideo && !isHeic) {
            showStatus(`Skipped "${file.name}" because it is not a supported image or video file.`, true);
            continue;
        }

        let uploadFile = file;

        if (isHeic) {
            showStatus(`Converting HEIC file "${file.name}" to JPEG...`);
            try {
                if (typeof heic2any !== 'undefined') {
                    const jpegBlob = await heic2any({
                        blob: file,
                        toType: "image/jpeg",
                        quality: 0.8
                    });
                    const singleBlob = Array.isArray(jpegBlob) ? jpegBlob[0] : jpegBlob;
                    const newFilename = file.name.replace(/\.heic$/i, ".jpg");
                    uploadFile = new File([singleBlob], newFilename, { type: "image/jpeg" });
                    showStatus(`Converted HEIC "${file.name}" successfully.`);
                }
            } catch (err) {
                console.error("HEIC conversion error:", err);
                showStatus(`Failed to convert HEIC "${file.name}". Uploading as-is.`, true);
            }
        }

        const id = Math.random().toString(36).substring(2, 9);
        const parsedMeta = extractMetadata(uploadFile);
        const previewUrl = URL.createObjectURL(uploadFile);

        const queueItem = {
            id,
            file: uploadFile,
            title: parsedMeta.title,
            date: parsedMeta.date,
            description: "",
            previewUrl,
            isVideo
        };

        state.scrapbook.queue.push(queueItem);
    }
    renderPendingQueue();
}

function extractMetadata(file) {
    const filenameNoExt = file.name.substring(0, file.name.lastIndexOf('.')) || file.name;
    let title = filenameNoExt;
    let dateStr = "";

    const isoPattern = /(\d{4})[-_](\d{2})[-_](\d{2})/;
    const dmyPattern = /(\d{2})[-_](\d{2})[-_](\d{4})/;
    const basicPattern = /\b(\d{4})(\d{2})(\d{2})\b/;

    let match = filenameNoExt.match(isoPattern);
    if (match) {
        dateStr = `${match[1]}-${match[2]}-${match[3]}`;
        title = filenameNoExt.replace(isoPattern, "");
    } else {
        match = filenameNoExt.match(dmyPattern);
        if (match) {
            dateStr = `${match[3]}-${match[2]}-${match[1]}`;
            title = filenameNoExt.replace(dmyPattern, "");
        } else {
            match = filenameNoExt.match(basicPattern);
            if (match) {
                dateStr = `${match[1]}-${match[2]}-${match[3]}`;
                title = filenameNoExt.replace(basicPattern, "");
            }
        }
    }

    title = title.replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();
    title = title ? capitalizeWords(title) : "Cozy Date Memory";

    if (!dateStr) {
        const d = new Date(file.lastModified);
        dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }

    // Force default to the selected chamber year if in a chamber
    if (state.selectedYear && !dateStr.startsWith(state.selectedYear)) {
        const d = new Date();
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        dateStr = `${state.selectedYear}-${mm}-${dd}`;
    }

    return { title, date: dateStr };
}

function capitalizeWords(str) {
    return str.split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function renderPendingQueue() {
    const container = document.querySelector("#pending-imports-container");
    const countSpan = document.querySelector("#pending-count");
    const list = document.querySelector("#pending-list");
    list.replaceChildren();

    if (state.scrapbook.queue.length === 0) {
        container.hidden = true;
        return;
    }

    container.hidden = false;
    countSpan.textContent = state.scrapbook.queue.length;

    state.scrapbook.queue.forEach((item) => {
        const card = document.createElement("div");
        card.className = "pending-card";
        card.dataset.id = item.id;

        const mediaTag = item.isVideo
            ? `<video src="${escapeHtml(item.previewUrl)}" class="pending-thumb" muted autoplay loop playsinline></video>`
            : `<img src="${escapeHtml(item.previewUrl)}" class="pending-thumb" alt="Preview">`;

        card.innerHTML = `
            ${mediaTag}
            <div class="pending-card-inputs">
                <input type="text" class="input-title" value="${escapeHtml(item.title)}" placeholder="Title" required>
                <input type="date" class="input-date" value="${escapeHtml(item.date)}" required>
                <textarea class="input-desc" placeholder="What is this memory about? (optional)">${escapeHtml(item.description)}</textarea>
            </div>
            <button class="polaroid-delete-btn" style="opacity:1;" onclick="removeFromQueue('${escapeHtml(item.id)}')">&times;</button>
        `;

        card.querySelector(".input-title").oninput = (e) => { item.title = e.target.value; };
        card.querySelector(".input-date").onchange = (e) => { item.date = e.target.value; };
        card.querySelector(".input-desc").oninput = (e) => { item.description = e.target.value; };

        list.appendChild(card);
    });
}

function removeFromQueue(id) {
    const idx = state.scrapbook.queue.findIndex(item => item.id === id);
    if (idx !== -1) {
        URL.revokeObjectURL(state.scrapbook.queue[idx].previewUrl);
        state.scrapbook.queue.splice(idx, 1);
    }
    renderPendingQueue();
}

function applyGroupDefaults() {
    const titleVal = document.querySelector("#group-title").value.trim();
    const dateVal = document.querySelector("#group-date").value;
    const descVal = document.querySelector("#group-desc").value.trim();

    state.scrapbook.queue.forEach(item => {
        if (titleVal) item.title = titleVal;
        if (dateVal) item.date = dateVal;
        if (descVal) item.description = descVal;
    });

    renderPendingQueue();
    showStatus(`Applied values to all ${state.scrapbook.queue.length} pending files!`);
}

function clearQueue() {
    state.scrapbook.queue.forEach(item => URL.revokeObjectURL(item.previewUrl));
    state.scrapbook.queue = [];
    renderPendingQueue();
    hideStatus();
}

async function importAllMemories() {
    if (state.scrapbook.queue.length === 0) return;

    const progressWrapper = document.querySelector("#upload-progress-wrapper");
    const progressBar = document.querySelector("#upload-progress-bar");
    const progressText = document.querySelector("#upload-progress-text");

    progressWrapper.hidden = false;
    progressBar.style.width = "0%";

    const items = [...state.scrapbook.queue];
    let succeeded = 0;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        progressText.textContent = `Uploading memory ${i + 1}/${items.length}: "${item.title}"...`;

        const form = new FormData();
        form.append("title", item.title);
        form.append("date", item.date);
        form.append("description", item.description);
        form.append("photo", item.file);

        try {
            const res = await fetch("/api/memories/add", { method: "POST", body: form });
            if (!res.ok) throw new Error();
            succeeded++;
            removeFromQueue(item.id);
        } catch (err) {
            console.error("Failed uploading memory slot:", item.title);
        }

        const percent = Math.round(((i + 1) / items.length) * 100);
        progressBar.style.width = `${percent}%`;
    }

    progressWrapper.hidden = true;
    showStatus(`Imported ${succeeded} memory cards successfully!`);
    loadMemories();
}

function stopScrapbookSummary() {
    if (!state.scrapbook) return;
    if (state.scrapbook.summaryTimer) {
        clearInterval(state.scrapbook.summaryTimer);
        state.scrapbook.summaryTimer = null;
    }
}

function formatMemoryDate(dateStr, options = { month: "short", day: "numeric", year: "numeric" }) {
    if (!dateStr) return "Undated";
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? dateStr : d.toLocaleDateString("en-US", options);
}

function buildScrapbookTimelineSummary(memories) {
    const yearFiltered = state.selectedYear
        ? memories.filter(m => m.date && m.date.startsWith(state.selectedYear))
        : memories;

    const sorted = [...yearFiltered].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const isVideoFile = (fn) => Boolean(fn && /\.(mov|mp4)$/i.test(fn));
    const toMediaInfo = (item) => ({
        title: item?.title || "Sweet Memory",
        dateLabel: formatMemoryDate(item?.date),
        description: (item?.description || "").trim(),
        mediaUrl: item?.photo_filename ? `/api/media/${encodeURIComponent(item.photo_filename)}` : null,
        isVideo: isVideoFile(item?.photo_filename)
    });

    const photoCount = sorted.filter(m => m.photo_filename && !isVideoFile(m.photo_filename)).length;
    const videoCount = sorted.filter(m => isVideoFile(m.photo_filename)).length;

    const distinctDates = new Set(sorted.map(m => m.date || "Undated"));
    const distinctMonths = new Set(
        sorted
            .map(m => (m.date || "").slice(0, 7))
            .filter(ym => /^\d{4}-\d{2}$/.test(ym))
    );
    const groupByMonth = distinctMonths.size > 1;

    const grouped = new Map();
    sorted.forEach(m => {
        const rawDate = m.date || "Undated";
        const key = groupByMonth && /^\d{4}-\d{2}/.test(rawDate) ? rawDate.slice(0, 7) : rawDate;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(m);
    });

    const allMilestones = Array.from(grouped.entries()).map(([key, items]) => {
        const label = groupByMonth && /^\d{4}-\d{2}$/.test(key)
            ? formatMemoryDate(`${key}-01`, { month: "long", year: "numeric" })
            : formatMemoryDate(key);

        const featuredItem =
            items.find(i => (i.description || "").trim().length > 0 && i.photo_filename) ||
            items.find(i => (i.description || "").trim().length > 0) ||
            items.find(i => i.photo_filename && !isVideoFile(i.photo_filename)) ||
            items[0];

        const thumbItem = items.find(i => i.photo_filename && !isVideoFile(i.photo_filename)) || featuredItem;

        return {
            key,
            label,
            title: featuredItem?.title || "Sweet Memory",
            description: (featuredItem?.description || "").trim(),
            count: items.length,
            thumbUrl: thumbItem?.photo_filename ? `/api/media/${encodeURIComponent(thumbItem.photo_filename)}` : null,
            isVideo: isVideoFile(thumbItem?.photo_filename),
            featured: toMediaInfo(featuredItem)
        };
    });

    // Cap milestones at 6 while preserving chronological span (earliest -> latest)
    let milestones = allMilestones;
    if (allMilestones.length > 6) {
        const picked = [];
        for (let i = 0; i < 6; i++) {
            const idx = Math.round((i * (allMilestones.length - 1)) / 5);
            picked.push(allMilestones[idx]);
        }
        milestones = picked;
    }

    const overallFeaturedRaw =
        sorted.find(m => (m.description || "").trim().length > 0 && m.photo_filename) ||
        sorted.find(m => (m.description || "").trim().length > 0) ||
        sorted[sorted.length - 1] ||
        sorted[0];

    return {
        total: sorted.length,
        photoCount,
        videoCount,
        dateCount: distinctDates.size,
        monthCount: distinctMonths.size,
        firstDate: sorted[0] ? formatMemoryDate(sorted[0].date) : "-",
        lastDate: sorted.length ? formatMemoryDate(sorted[sorted.length - 1].date) : "-",
        featuredMemory: sorted.length ? toMediaInfo(overallFeaturedRaw) : null,
        milestones
    };
}

function showScrapbookGallery() {
    stopScrapbookSummary();
    const summaryEl = document.querySelector("#scrapbook-timeline-summary");
    const mainPageEl = document.querySelector("#scrapbook-main-page");
    if (summaryEl) summaryEl.hidden = true;
    if (mainPageEl) mainPageEl.hidden = false;

    renderDateFilterPills();
    renderMemoriesGrid();
    ensureReplayTimelineButton();
}

function ensureReplayTimelineButton() {
    const filterWrapper = document.querySelector(".gallery-filter-wrapper");
    if (!filterWrapper || document.querySelector("#btn-replay-timeline")) return;

    const btn = document.createElement("button");
    btn.id = "btn-replay-timeline";
    btn.type = "button";
    btn.className = "btn-secondary";
    btn.style.cssText = "padding: 6px 14px; font-size: 0.8rem; white-space: nowrap;";
    btn.textContent = "🎞️ Replay Summary";
    btn.onclick = () => startScrapbookTimelineSummary(state.scrapbook.memories, true);
    filterWrapper.appendChild(btn);
}

function startScrapbookTimelineSummary(memories, forceReplay = false) {
    stopScrapbookSummary();
    const summary = buildScrapbookTimelineSummary(memories);

    // If no memories exist yet for this year, jump straight to empty gallery state
    if (summary.total === 0) {
        showScrapbookGallery();
        return;
    }

    const scrapbookTab = document.querySelector("#tab-scrapbook");
    const mainPageEl = document.querySelector("#scrapbook-main-page");
    const gallerySection = document.querySelector(".scrapbook-gallery-section");
    const grid = document.querySelector("#memories-grid");
    const emptyState = document.querySelector("#empty-memories-state");
    if (!scrapbookTab && !gallerySection) {
        showScrapbookGallery();
        return;
    }

    if (mainPageEl) mainPageEl.hidden = true;
    if (grid) grid.hidden = true;
    if (emptyState) emptyState.hidden = true;

    let box = document.querySelector("#scrapbook-timeline-summary");
    if (!box) {
        box = document.createElement("div");
        box.id = "scrapbook-timeline-summary";
        box.className = "panel scrapbook-summary-card";
        if (scrapbookTab) {
            scrapbookTab.prepend(box);
        } else {
            gallerySection.appendChild(box);
        }
    }

    const prefersReducedMotion = Boolean(
        window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
    const yearLabel = state.selectedYear || "All Years";
    const milestonesHtml = summary.milestones.map((m, idx) => {
        const thumbHtml = m.thumbUrl
            ? (m.isVideo
                ? `<video src="${escapeHtml(m.thumbUrl)}" muted preload="metadata"></video>`
                : `<img src="${escapeHtml(m.thumbUrl)}" alt="${escapeHtml(m.title)}">`)
            : `<span>💖</span>`;
        return `
            <button type="button" class="summary-milestone ${idx === 0 ? "active" : ""}" data-step="${idx}" aria-label="Jump to ${escapeHtml(m.label)}">
                <div class="summary-milestone-thumb">${thumbHtml}</div>
                <div class="summary-milestone-info">
                    <span class="summary-milestone-date">${escapeHtml(m.label)}</span>
                    <strong>${escapeHtml(m.title)}</strong>
                    <small>${m.count} ${m.count === 1 ? "memory" : "memories"}</small>
                </div>
            </button>
        `;
    }).join("");

    box.hidden = false;
    box.innerHTML = `
        <div class="washi-tape gold-tape"></div>
        <div class="summary-top-row">
            <div>
                <span class="widget-badge">⏳ Memory Timeline Summary • ${escapeHtml(yearLabel)}</span>
                <h3>${summary.total} Captured Moments Across ${summary.dateCount} ${summary.dateCount === 1 ? "Date" : "Dates"}</h3>
                <p class="panel-description">${escapeHtml(summary.firstDate)} &rarr; ${escapeHtml(summary.lastDate)} • ${summary.photoCount} photos, ${summary.videoCount} videos</p>
            </div>
            <div class="summary-actions">
                <div class="summary-step-controls">
                    <button type="button" id="btn-summary-prev" class="btn-secondary summary-ctrl-btn" aria-label="Previous milestone">&lsaquo; Prev</button>
                    <button type="button" id="btn-summary-pause" class="btn-secondary summary-ctrl-btn">${prefersReducedMotion ? "▶️ Play" : "⏸️ Pause"}</button>
                    <button type="button" id="btn-summary-next" class="btn-secondary summary-ctrl-btn" aria-label="Next milestone">Next &rsaquo;</button>
                </div>
                <button type="button" id="btn-enter-scrapbook" class="btn-primary">Open Scrapbook &rarr;</button>
            </div>
        </div>
        <div class="summary-progress-track">
            <div id="summary-progress-fill" class="summary-progress-fill"></div>
        </div>
        <div id="summary-featured-spotlight" class="summary-featured-spotlight"></div>
        <div class="summary-milestones-grid">
            ${milestonesHtml}
        </div>
    `;

    const steps = Math.max(summary.milestones.length, 1);
    const stepMs = 2200;
    let currentStep = 0;
    let isPaused = prefersReducedMotion;

    const renderSpotlight = () => {
        const spotEl = box.querySelector("#summary-featured-spotlight");
        if (!spotEl) return;
        const activeMilestone = summary.milestones[currentStep];
        const featured = activeMilestone?.featured || summary.featuredMemory;
        if (!featured) {
            spotEl.hidden = true;
            return;
        }
        const mediaHtml = featured.mediaUrl
            ? (featured.isVideo
                ? `<video src="${escapeHtml(featured.mediaUrl)}" muted playsinline preload="metadata"></video>`
                : `<img src="${escapeHtml(featured.mediaUrl)}" alt="${escapeHtml(featured.title)}">`)
            : `<span class="spotlight-heart">💖</span>`;
        spotEl.hidden = false;
        spotEl.innerHTML = `
            <div class="spotlight-media">${mediaHtml}</div>
            <div class="spotlight-copy">
                <span class="spotlight-eyebrow">✨ Featured Memory • ${escapeHtml(activeMilestone ? activeMilestone.label : featured.dateLabel)}</span>
                <h4>${escapeHtml(featured.title)}</h4>
                <p class="spotlight-date">${escapeHtml(featured.dateLabel)}</p>
                ${featured.description ? `<p class="spotlight-desc">${escapeHtml(featured.description)}</p>` : ""}
            </div>
        `;
    };

    const updateStep = () => {
        const pct = Math.min(100, Math.round(((currentStep + 1) / steps) * 100));
        const fill = box.querySelector("#summary-progress-fill");
        if (fill) fill.style.width = `${pct}%`;

        box.querySelectorAll(".summary-milestone").forEach((el, idx) => {
            el.classList.toggle("active", idx === currentStep);
            el.classList.toggle("visited", idx < currentStep);
        });
        renderSpotlight();
    };

    const pauseBtn = box.querySelector("#btn-summary-pause");
    const prevBtn = box.querySelector("#btn-summary-prev");
    const nextBtn = box.querySelector("#btn-summary-next");

    const scheduleAutoAdvance = () => {
        stopScrapbookSummary();
        if (isPaused) return;
        state.scrapbook.summaryTimer = setInterval(() => {
            currentStep++;
            if (currentStep >= steps) {
                showScrapbookGallery();
            } else {
                updateStep();
            }
        }, stepMs);
    };

    box.querySelector("#btn-enter-scrapbook").onclick = showScrapbookGallery;

    if (pauseBtn) {
        pauseBtn.onclick = () => {
            isPaused = !isPaused;
            pauseBtn.textContent = isPaused ? "▶️ Resume" : "⏸️ Pause";
            if (isPaused) {
                stopScrapbookSummary();
            } else {
                scheduleAutoAdvance();
            }
        };
    }

    if (prevBtn) {
        prevBtn.onclick = () => {
            currentStep = (currentStep - 1 + steps) % steps;
            updateStep();
            scheduleAutoAdvance();
        };
    }

    if (nextBtn) {
        nextBtn.onclick = () => {
            if (currentStep + 1 >= steps) {
                showScrapbookGallery();
            } else {
                currentStep++;
                updateStep();
                scheduleAutoAdvance();
            }
        };
    }

    box.querySelectorAll(".summary-milestone").forEach((el) => {
        el.onclick = () => {
            const idx = parseInt(el.getAttribute("data-step"), 10);
            if (!isNaN(idx) && idx >= 0 && idx < steps) {
                currentStep = idx;
                updateStep();
                scheduleAutoAdvance();
            }
        };
    });

    updateStep();
    if (!isPaused || forceReplay && !prefersReducedMotion) {
        scheduleAutoAdvance();
    }
}

async function loadMemories() {
    const summaryEl = document.querySelector("#scrapbook-timeline-summary");
    const mainPageEl = document.querySelector("#scrapbook-main-page");
    const grid = document.querySelector("#memories-grid");
    const loading = document.querySelector("#loading-memories");
    const emptyState = document.querySelector("#empty-memories-state");

    stopScrapbookSummary();
    if (summaryEl) summaryEl.hidden = true;
    if (mainPageEl) mainPageEl.hidden = false;
    if (loading) loading.style.display = "flex";
    if (grid) grid.hidden = true;
    if (emptyState) emptyState.hidden = true;

    try {
        const response = await fetch("/api/memories");
        if (!response.ok) throw new Error("Could not download memory cards.");
        state.scrapbook.memories = await response.json();

        if (loading) loading.style.display = "none";
        startScrapbookTimelineSummary(state.scrapbook.memories);

        if (typeof explainPageWithGuardian === "function") {
            explainPageWithGuardian("scrapbook", {
                memory_count: state.scrapbook.memories.length
            });
        }
    } catch (err) {
        if (loading) loading.style.display = "none";
        if (typeof showStatus === "function") {
            showStatus(err.message, true);
        }
    }
}

function renderDateFilterPills() {
    const container = document.querySelector("#date-pills-list");
    container.replaceChildren();

    const months = new Set();
    state.scrapbook.memories.forEach(m => {
        if (!m.date) return;

        // If inside Year Chamber, only collect months that match the selected year
        if (state.selectedYear && !m.date.startsWith(state.selectedYear)) {
            return;
        }

        const parts = m.date.split("-");
        if (parts.length >= 2) {
            months.add(`${parts[0]}-${parts[1]}`); // YYYY-MM
        }
    });

    const sortedMonths = Array.from(months).sort().reverse();

    const allPill = document.createElement("div");
    allPill.className = `date-pill ${state.scrapbook.currentFilter === "all" ? "active" : ""}`;
    allPill.textContent = state.selectedYear ? `All ${state.selectedYear} 💖` : "All Dates 💖";
    allPill.onclick = () => {
        state.scrapbook.currentFilter = "all";
        document.querySelectorAll(".date-pill").forEach(p => p.classList.remove("active"));
        allPill.classList.add("active");
        renderMemoriesGrid();
    };
    container.appendChild(allPill);

    sortedMonths.forEach(mKey => {
        const pill = document.createElement("div");
        pill.className = `date-pill ${state.scrapbook.currentFilter === mKey ? "active" : ""}`;

        const parts = mKey.split("-");
        const yr = parts[0];
        const mn = MONTH_NAMES[parts[1]] || parts[1];
        pill.textContent = `${mn} ${yr}`;

        pill.onclick = () => {
            state.scrapbook.currentFilter = mKey;
            document.querySelectorAll(".date-pill").forEach(p => p.classList.remove("active"));
            pill.classList.add("active");
            renderMemoriesGrid();
        };

        container.appendChild(pill);
    });
}

function renderMemoriesGrid() {
    const grid = document.querySelector("#memories-grid");
    const emptyState = document.querySelector("#empty-memories-state");
    grid.replaceChildren();

    let list = state.scrapbook.memories;

    // 1. Filter by Chamber Year if active
    if (state.selectedYear) {
        list = list.filter(m => m.date && m.date.startsWith(state.selectedYear));
    }

    // 2. Filter by month pill
    if (state.scrapbook.currentFilter !== "all") {
        list = list.filter(m => m.date && m.date.startsWith(state.scrapbook.currentFilter));
    }

    if (list.length === 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        return;
    }

    emptyState.hidden = true;
    grid.hidden = false;

    list.forEach((m, idx) => {
        const card = document.createElement("article");
        card.className = "polaroid-card";

        const rot = (idx % 2 === 0 ? 1 : -1) * (1 + (idx % 3));
        card.style.setProperty("--rotation", `${rot}deg`);

        const isVideo = m.photo_filename?.toLowerCase().endsWith(".mov") || m.photo_filename?.toLowerCase().endsWith(".mp4");

        let mediaTag = `<div class="empty-heart" style="padding: 60px 0; font-size:2.5rem;">❤️</div>`;
        if (m.photo_filename) {
            const url = `/api/media/${encodeURIComponent(m.photo_filename)}`;
            mediaTag = isVideo
                ? `<video src="${escapeHtml(url)}" controls preload="metadata"></video>`
                : `<img src="${escapeHtml(url)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async">`;
        }

        const dateObj = new Date(m.date);
        const formatOptions = { year: 'numeric', month: 'long', day: 'numeric' };
        const displayDate = isNaN(dateObj.getTime()) ? m.date : dateObj.toLocaleDateString('en-US', formatOptions);

        card.innerHTML = `
            <div class="polaroid-tape"></div>
            <div class="polaroid-frame">
                ${mediaTag}
            </div>
            <div class="polaroid-label">
                <h3 class="polaroid-title">${escapeHtml(m.title)}</h3>
                <div class="polaroid-date">${escapeHtml(displayDate)}</div>
                ${m.description ? `<p class="polaroid-desc">${escapeHtml(m.description)}</p>` : ""}
            </div>
            <button class="polaroid-delete-btn" title="Delete Memory" onclick="deleteMemory(${Number(m.id)})">&times;</button>
        `;

        grid.appendChild(card);
    });
}

async function deleteMemory(id) {
    if (!confirm("Are you sure you want to delete this Polaroid memory card?")) return;

    showStatus("Removing scrapbook card...");
    try {
        const res = await fetch(`/api/memories/delete?id=${id}`, { method: "POST" });
        if (!res.ok) throw new Error("Could not delete memory.");

        showStatus("Scrapbook card removed successfully.");
        loadMemories();
    } catch (err) {
        showStatus(err.message, true);
    }
}

// ==========================================================================
// 6. MODULE: GROWTH NOTEBOOK ( summarized markdown parser)
// ==========================================================================

async function fetchJsonCached(url) {
    if (Object.prototype.hasOwnProperty.call(state.endpointCache, url)) {
        return state.endpointCache[url];
    }
    if (state.inflightRequests[url]) {
        return state.inflightRequests[url];
    }
    const req = (async () => {
        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`Request failed (${response.status})`);
            const data = await response.json();
            state.endpointCache[url] = data;
            return data;
        } finally {
            delete state.inflightRequests[url];
        }
    })();
    state.inflightRequests[url] = req;
    return req;
}

async function loadGrowthNotebook() {
    const loading = document.querySelector("#growth-loading");
    const content = document.querySelector("#growth-content");
    const entries = document.querySelector("#diary-entries");

    loading.style.display = "flex";
    content.hidden = true;

    try {
        const data = await fetchJsonCached("/api/growth");

        entries.replaceChildren();

        const md = data.ai_growth || "";
        if (!md.trim()) {
            entries.textContent = "Your notebook is currently empty. Start importing your chat memory to discover relationship lessons.";
        } else {
            entries.innerHTML = parseGrowthMarkdown(md);
        }

        loading.style.display = "none";
        content.hidden = false;
    } catch (err) {
        showStatus(err.message, true);
        loading.style.display = "none";
    }
}

function parseGrowthMarkdown(markdownText) {
    if (!markdownText) return "";

    const lines = markdownText.split("\n");
    let html = "";
    let inList = false;

    for (let line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            if (inList) {
                html += "</ul>";
                inList = false;
            }
            continue;
        }

        if (trimmed.startsWith("###")) {
            if (inList) {
                html += "</ul>";
                inList = false;
            }
            const headingText = trimmed.replace(/^###\s+/, "");
            html += `<h3>${escapeHtml(headingText)}</h3>`;
            continue;
        }

        if (trimmed.startsWith("##")) {
            if (inList) {
                html += "</ul>";
                inList = false;
            }
            const headingText = trimmed.replace(/^##\s+/, "");
            html += `<h3>${escapeHtml(headingText)}</h3>`;
            continue;
        }

        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
            const content = trimmed.substring(2).trim();
            const lowerContent = content.toLowerCase();

            if (lowerContent.startsWith("**topic**") || lowerContent.startsWith("**topic:**")) {
                if (inList) {
                    html += "</ul>";
                    inList = false;
                }
                const topicText = content.replace(/^\*\*topic\*\*:\s*/i, "");
                html += `<p style="margin-bottom: 8px;"><strong>Topic:</strong> ${parseInlineMarkdown(topicText)}</p>`;
            }
            else if (lowerContent.includes("fakhri didn't like") || lowerContent.includes("fakhri did not like")) {
                if (inList) {
                    html += "</ul>";
                    inList = false;
                }
                const boldMatch = content.match(/^\*\*(.*?)\*\*:\s*(.*)/);
                if (boldMatch) {
                    html += `<p style="margin-bottom: 8px;"><strong>${escapeHtml(boldMatch[1])}:</strong> <span class="highlight-fakhri">${parseInlineMarkdown(boldMatch[2])}</span></p>`;
                } else {
                    html += `<p style="margin-bottom: 8px;"><span class="highlight-fakhri">${parseInlineMarkdown(content)}</span></p>`;
                }
            }
            else if (lowerContent.includes("ciciiii didn't like") || lowerContent.includes("ciciiii did not like")) {
                if (inList) {
                    html += "</ul>";
                    inList = false;
                }
                const boldMatch = content.match(/^\*\*(.*?)\*\*:\s*(.*)/);
                if (boldMatch) {
                    html += `<p style="margin-bottom: 8px;"><strong>${escapeHtml(boldMatch[1])}:</strong> <span class="highlight-ciciiii">${parseInlineMarkdown(boldMatch[2])}</span></p>`;
                } else {
                    html += `<p style="margin-bottom: 8px;"><span class="highlight-ciciiii">${parseInlineMarkdown(content)}</span></p>`;
                }
            }
            else if (lowerContent.includes("lesson") || lowerContent.includes("reminder") || lowerContent.includes("reminders")) {
                if (inList) {
                    html += "</ul>";
                    inList = false;
                }
                const boldMatch = content.match(/^\*\*(.*?)\*\*:\s*(.*)/);
                if (boldMatch) {
                    html += `<div class="lesson-block"><strong>${escapeHtml(boldMatch[1])}:</strong> ${parseInlineMarkdown(boldMatch[2])}</div>`;
                } else {
                    html += `<div class="lesson-block">${parseInlineMarkdown(content)}</div>`;
                }
            }
            else {
                if (!inList) {
                    html += "<ul style='margin-bottom: 14px; padding-left: 20px;'>";
                    inList = true;
                }
                html += `<li>${parseInlineMarkdown(content)}</li>`;
            }
        } else {
            if (inList) {
                html += "</ul>";
                inList = false;
            }
            html += `<p style="margin-bottom: 14px;">${parseInlineMarkdown(trimmed)}</p>`;
        }
    }

    if (inList) html += "</ul>";
    return html;
}

function parseInlineMarkdown(text) {
    return escapeHtml(text).replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
}

// ==========================================================================
// 7. MODULE: OUR TEXTING DYNAMICS (Personality & chat habit summaries)
// ==========================================================================

function initArena() {
    // No-op: Custom Word & Phrase Battle removed; dynamics load on tab open
}

async function loadArenaData() {
    const triviaBox = document.querySelector("#ai-trivia-text");
    try {
        const data = await fetchJsonCached("/api/trivia");

        triviaBox.innerHTML = parseGrowthMarkdown(data.ai_trivia || "No personality details summarized yet.");
    } catch (err) {
        triviaBox.textContent = "AI Analysis is currently offline.";
    }

    try {
        const yearQuery = state.selectedYear ? `?year=${encodeURIComponent(state.selectedYear)}` : "";
        const data = await fetchJsonCached(`/api/vs/personality${yearQuery}`);

        renderPredefinedTraits(data);
    } catch (err) {
        console.error("Could not construct personality metrics grids.");
    }

    explainPageWithGuardian("arena");
}

function renderPredefinedTraits(data) {
    const renderBarGroup = (elemId, traitA, valA, labelA, traitB, valB, labelB, desc) => {
        const container = document.querySelector(`#${elemId}`);
        if (!container) return;

        const total = valA + valB || 1;
        const pctA = Math.round((valA / total) * 100);
        const pctB = Math.round((valB / total) * 100);

        const row = document.createElement("div");
        row.className = "trait-row";
        row.innerHTML = `
            <div class="trait-label-row">
                <span>${escapeHtml(labelA)} (${valA})</span>
                <span>${escapeHtml(labelB)} (${valB})</span>
            </div>
            <div class="trait-track">
                <div class="trait-fill-a" style="width: ${pctA}%"></div>
                <div class="trait-fill-b" style="width: ${pctB}%"></div>
            </div>
            <p class="trait-summary-desc">${escapeHtml(desc)}</p>
        `;
        container.appendChild(row);
    };

    const volume = data.volume || {};
    const habitsList = document.querySelector("#habits-list");
    habitsList.replaceChildren();

    renderBarGroup("habits-list",
        "A", volume.sender_a?.msg_count || 0, `${volume.sender_a?.sender || 'Fakhri'} texts`,
        "B", volume.sender_b?.msg_count || 0, `${volume.sender_b?.sender || 'Ciciiii'} texts`,
        "Comparing the total number of chats sent by each person over the entire memory."
    );
    renderBarGroup("habits-list",
        "A", Math.round(volume.sender_a?.avg_words || 0), `${volume.sender_a?.sender || 'Fakhri'} avg length`,
        "B", Math.round(volume.sender_b?.avg_words || 0), `${volume.sender_b?.sender || 'Ciciiii'} avg length`,
        "Average word count sent per individual message bubble."
    );

    const schedule = data.schedule || {};
    const schedList = document.querySelector("#schedule-list");
    schedList.replaceChildren();

    renderBarGroup("schedule-list",
        "A", schedule.sender_a?.night_count || 0, `${schedule.sender_a?.sender || 'Fakhri'} night chats`,
        "B", schedule.sender_b?.night_count || 0, `${schedule.sender_b?.sender || 'Ciciiii'} night chats`,
        "Messages sent during late hours (10:00 PM - 5:00 AM)."
    );
    renderBarGroup("schedule-list",
        "A", schedule.sender_a?.day_count || 0, `${schedule.sender_a?.sender || 'Fakhri'} day chats`,
        "B", schedule.sender_b?.day_count || 0, `${schedule.sender_b?.sender || 'Ciciiii'} day chats`,
        "Messages sent during active day hours (5:00 AM - 10:00 PM)."
    );

    const vibe = data.vibe || {};
    const vibeList = document.querySelector("#vibe-list");
    vibeList.replaceChildren();

    renderBarGroup("vibe-list",
        "A", vibe.sender_a?.love_words || 0, `${vibe.sender_a?.sender || 'Fakhri'} says love`,
        "B", vibe.sender_b?.love_words || 0, `${vibe.sender_b?.sender || 'Ciciiii'} says love`,
        "Frequency of using sweet, caring, or loving vocabulary keywords."
    );
    renderBarGroup("vibe-list",
        "A", vibe.sender_a?.question_count || 0, `${vibe.sender_a?.sender || 'Fakhri'} asks questions`,
        "B", vibe.sender_b?.question_count || 0, `${vibe.sender_b?.sender || 'Ciciiii'} asks questions`,
        "Frequency of sending question marks (representing curiosity or checking-in)."
    );
}

// ==========================================================================
// 8. MODULE: LOVE STORY TIMELINE (milestones maps)
// ==========================================================================

async function loadTimeline() {
    const loading = document.querySelector("#timeline-loading");
    const container = document.querySelector("#timeline-container");
    const list = document.querySelector("#timeline-items");

    const timelineLine = container.querySelector(".timeline-line");

    loading.style.display = "flex";
    container.hidden = true;

    try {
        const yearQuery = state.selectedYear ? `?year=${encodeURIComponent(state.selectedYear)}` : "";
        const data = await fetchJsonCached(`/api/timeline${yearQuery}`);

        list.replaceChildren();

        let filteredItems = Array.isArray(data) ? data : [];
        // Exclude only items explicitly tagged with a different 4-digit year
        if (state.selectedYear) {
            const hasExplicitOtherYear = (d) => /\b20\d{2}\b/.test(d) && !d.includes(state.selectedYear);
            filteredItems = filteredItems.filter(item => item.date && !hasExplicitOtherYear(String(item.date)));
        }

        if (timelineLine) {
            timelineLine.hidden = filteredItems.length === 0;
        }

        if (filteredItems.length === 0) {
            list.innerHTML = `<p class="empty-state">No milestones logged for this period.</p>`;
        } else {
            filteredItems.forEach((item, idx) => {
                const node = document.createElement("div");
                node.className = `timeline-item ${idx % 2 === 0 ? "left" : "right"}`;

                const card = document.createElement("div");
                card.className = "timeline-card";

                card.innerHTML = `
                    <div class="timeline-date">${escapeHtml(item.date)}</div>
                    <h3>${escapeHtml(item.title)}</h3>
                    <div class="timeline-meta">👤 Key Person: ${escapeHtml(item.sender || "Both")}</div>
                    ${item.snippet ? `<blockquote class="timeline-snippet">“${escapeHtml(item.snippet)}”</blockquote>` : ""}
                    <p class="timeline-reflection">${escapeHtml(item.reflection)}</p>
                `;

                node.appendChild(card);
                list.appendChild(node);
            });
        }

        explainPageWithGuardian("timeline", {
            milestone_count: filteredItems.length
        });

        loading.style.display = "none";
        container.hidden = false;
    } catch (err) {
        showStatus(err.message, true);
        loading.style.display = "none";
    }
}