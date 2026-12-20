(() => {
  "use strict";
  const sessions = new Map();
  const tabs = document.querySelector("#sessionTabs");
  const workspace = document.querySelector("#sessionWorkspace");
  const panes = document.querySelector("#panes");
  const controls = document.querySelector("#controls");
  const controlTarget = document.querySelector("#controlTarget");
  const toggleControls = document.querySelector("#toggleControls");
  const layouts = document.querySelectorAll("[data-panes]");
  let visibleIds = [], paneCount = 1, collapsed = false;
  try {
    const count = Number(localStorage.getItem("vicuna.panes"));
    if ([1, 2, 3].includes(count)) paneCount = count;
    collapsed = localStorage.getItem("vicuna.controlsHidden") === "true";
  } catch { /* Optional storage. */ }
  const template = document.querySelector("#sessionTemplate");
  const addButton = document.querySelector("#addSession");
  const dialog = document.querySelector("#sessionDialog");
  let syncing = false, pendingSelection = null;
  const unavailable = document.querySelector("#backendUnavailable");
  let activeId = null, available = false, bootstrap, noticeTimer, instanceId, eventSource;
  let theme = "dark";
  try { theme = localStorage.getItem("vicuna.theme") || JSON.parse(localStorage.getItem("vicuna.settings.v1") || "{}").theme || theme; } catch { /* Optional storage. */ }

  function notice(message) {
    const node = document.querySelector("#workspaceNotice");
    node.textContent = message; node.hidden = false;
    clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { node.hidden = true; }, 6000);
  }

  async function api(path, options = {}) {
    let response;
    const headers = { "Content-Type": "application/json", ...options.headers };
    if (instanceId) headers["X-Vicuna-Instance"] = instanceId;
    try { response = await fetch(path, { ...options, headers }); }
    catch (error) { recoverBackend(); throw error; }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || response.statusText);
    return result;
  }

  function setAvailable(value) {
    available = value;
    if (!value && dialog.open) dialog.close("cancel");
    unavailable.hidden = value;
    workspace.inert = !value;
    document.querySelector(".session-bar").inert = !value;
    for (const session of sessions.values()) session.ui.availability(value);
    updateTitle();
  }

  function recoverBackend() {
    setAvailable(false);
    // A failed HTTP request may leave an otherwise open SSE stream alive.
    // Restart that stream to require a fresh snapshot before enabling controls.
    if (!eventSource || eventSource.readyState === EventSource.CONNECTING) return;
    eventSource.close();
    connectStream();
  }

  function updateTitle() {
    const session = sessions.get(activeId);
    document.title = !available ? "Vicuña — Backend unavailable" : session ? `${session.status.connected ? "✅" : "○"} ${session.name} — Vicuña` : "Vicuña";
  }

  function updateHeading(heading, session, number) {
    const port = session.status.config?.port || "";
    const parts = [["b", String(number)], ["strong", session.name], ["small", port]];
    for (const [selector, value] of parts) {
      const node = heading.querySelector(selector);
      if (node.textContent !== value) node.textContent = value;
    }
    heading.querySelector("strong").title = session.name;
    heading.querySelector("small").title = port;
  }

  function renderTabs() {
    // Keep tab DOM stable so activity and modem updates do not steal focus.
    for (const session of sessions.values()) {
      const selected = session.id === activeId;
      session.tab.classList.toggle("active", selected);
      session.tab.classList.toggle("connected", Boolean(session.status.connected));
      session.tab.classList.toggle("has-activity", session.activity);
      session.tab.classList.toggle("has-error", Boolean(session.status.error));
      session.select.setAttribute("aria-selected", String(!session.root.hidden));
      session.select.setAttribute("aria-current", String(selected));
      if (!session.root.hidden) {
        const number = visibleIds.indexOf(session.id) + 1;
        updateHeading(session.heading, session, number);
        if (selected) updateHeading(controlTarget, session, number);
      }
      session.select.tabIndex = selected ? 0 : -1;
      const port = session.status.config?.port;
      session.label.textContent = session.name;
      session.port.textContent = port || "";
      session.port.hidden = !port;
      session.rename.hidden = !selected;
      session.select.setAttribute("aria-description", [session.status.connected ? "Connected" : "Disconnected", session.activity ? "New output" : "", session.status.error].filter(Boolean).join(", "));
      session.select.title = `${session.name}: ${session.status.error || (session.status.connected ? "Connected" : "Disconnected")}${session.activity ? " · New output" : ""}. Double-click to rename.`;
      session.close.setAttribute("aria-label", `Close ${session.name}`);
    }

    document.querySelector("#emptyWorkspace").hidden = sessions.size !== 0;
    updateTitle();
  }

  function renderLayout(id, { focusTerminal = false, scrollPane = true, requestedPane = null } = {}) {
    const changed = activeId !== id;
    if (changed) sessions.get(activeId)?.ui.deactivate();
    visibleIds = window.arrangePanes(visibleIds, paneCount, [...sessions.keys()], activeId, id, requestedPane);
    activeId = id;
    workspace.hidden = !sessions.size;
    workspace.classList.toggle("split", paneCount > 1);
    panes.style.setProperty("--count", paneCount);
    for (const button of layouts) button.setAttribute("aria-pressed", String(Number(button.dataset.panes) === paneCount));
    for (const session of sessions.values()) {
      const index = visibleIds.indexOf(session.id);
      const wasHidden = session.root.hidden;
      session.root.hidden = index < 0;
      if (index < 0) continue;
      session.activity = false;
      session.root.style.gridColumn = index + 1;
      session.root.classList.toggle("focused", session.id === id);
      session.heading.setAttribute("aria-pressed", String(session.id === id));
      if (wasHidden) session.ui.reveal();
    }
    for (const [index, empty] of vacancies.entries()) empty.hidden = visibleIds[index] !== null;
    const current = sessions.get(id);
    if (changed) {
      controls.querySelector(".right-panel")?.remove();
      if (current) {
        controls.appendChild(current.sidebar);
        current.sidebar.scrollTop = 0;
        current.ui.activate();
      }
    }
    current?.ui.renderPorts();
    renderTabs();
    if (focusTerminal) current?.ui.focusTerminal();
    if (changed || focusTerminal) {
      current?.tab.scrollIntoView({ inline: "nearest", block: "nearest" });
      // Scrolling a partially visible pane on pointerdown moves the click target.
      if (scrollPane) current?.root.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }

  const vacancies = Array.from({ length: 3 }, (_, index) => {
    const empty = document.createElement("button");
    empty.hidden = true;
    empty.className = "empty-pane";
    empty.style.gridColumn = index + 1;
    empty.textContent = "+ New session";
    empty.addEventListener("click", () => createSession(index));
    panes.appendChild(empty);
    return empty;
  });

  for (const button of layouts) button.addEventListener("click", () => {
    sessions.get(activeId)?.ui.closePopovers();
    paneCount = Number(button.dataset.panes);
    try { localStorage.setItem("vicuna.panes", paneCount); } catch { /* Optional storage. */ }
    renderLayout(activeId, { focusTerminal: true });
  });

  function showControls() {
    controls.hidden = collapsed;
    toggleControls.setAttribute("aria-expanded", String(!collapsed));
    toggleControls.title = collapsed ? "Show controls for the active session" : "Hide controls";
    toggleControls.setAttribute("aria-label", toggleControls.title);
  }
  toggleControls.addEventListener("click", () => {
    sessions.get(activeId)?.ui.closePopovers();
    collapsed = !collapsed;
    try { localStorage.setItem("vicuna.controlsHidden", collapsed); } catch { /* Optional storage. */ }
    showControls();
  });
  showControls();

  function setTheme(value) {
    theme = value === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try { localStorage.setItem("vicuna.theme", theme); } catch { /* Optional storage. */ }
    for (const session of sessions.values()) session.ui.theme(theme);
  }

  function addSession(info) {
    if (sessions.has(info.id)) return sessions.get(info.id);
    const root = document.createElement("section");
    root.className = "session-panel"; root.id = `session-${info.id}`; root.hidden = true;
    root.setAttribute("role", "tabpanel"); root.setAttribute("aria-labelledby", `session-tab-${info.id}`);
    root.appendChild(template.content.cloneNode(true));
    // Unique DOM IDs preserve label associations across cloned session controls.
    for (const node of root.querySelectorAll("[id]")) {
      node.dataset.localId = node.id; node.id = `session-${info.id}-${node.id}`;
    }
    for (const node of root.querySelectorAll("[for]")) node.htmlFor = `session-${info.id}-${node.htmlFor}`;
    panes.appendChild(root);
    const tab = document.createElement("div"); tab.className = "session-tab";
    const select = document.createElement("button"); select.className = "session-select";
    select.id = `session-tab-${info.id}`; select.setAttribute("role", "tab"); select.setAttribute("aria-controls", root.id);
    const dot = document.createElement("i"); dot.className = "session-dot"; dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    const port = document.createElement("small");
    select.append(dot, label, port);
    const rename = document.createElement("button");
    rename.className = "session-rename";
    rename.title = "Rename session";
    rename.setAttribute("aria-label", "Rename session");
    rename.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16 12-12 4 4-12 12-5 1zM14 6l4 4"/></svg>';
    rename.addEventListener("click", () => renameSession(info.id));
    const close = document.createElement("button"); close.className = "session-close"; close.textContent = "×";
    tab.append(select, rename, close); tabs.appendChild(tab);
    const session = { ...info, root, tab, select, label, port, rename, close, activity: false, signalRevision: 0 };
    sessions.set(info.id, session);
    session.ui = window.createSessionUI(root, info.id, {
      ...bootstrap,
      instanceId,
      portOwners() {
        const owners = Object.create(null);
        for (const other of sessions.values()) {
          if (other !== session && other.status.connected) owners[other.status.config.port] = other.name;
        }
        return owners;
      },
      status(status) {
        session.status = status;
        if (!syncing) {
          renderTabs();
          sessions.get(activeId)?.ui.renderPorts();
        }
      },
      unavailable: recoverBackend,
      theme: setTheme,
    });
    // Keep each panel's original bindings. Only the active panel is mounted.
    session.sidebar = root.querySelector(".right-panel");
    session.sidebar.remove();
    session.heading = root.querySelector(".pane-heading");
    const focusPane = () => {
      if (activeId !== session.id && !root.hidden) renderLayout(session.id, { scrollPane: false });
    };
    root.addEventListener("pointerdown", focusPane, true);
    root.addEventListener("focusin", focusPane);
    session.heading.addEventListener("click", () => renderLayout(session.id, { focusTerminal: true }));
    session.ui.theme(theme);
    session.ui.availability(available);
    select.addEventListener("click", () => renderLayout(info.id, { focusTerminal: true }));
    select.addEventListener("dblclick", () => renameSession(info.id));
    select.addEventListener("keydown", (event) => {
      const ids = [...sessions.keys()], index = ids.indexOf(info.id);
      let next;
      if (event.key === "ArrowRight") next = ids[(index + 1) % ids.length];
      if (event.key === "ArrowLeft") next = ids[(index + ids.length - 1) % ids.length];
      if (event.key === "Home") next = ids[0];
      if (event.key === "End") next = ids.at(-1);
      if (next) { event.preventDefault(); renderLayout(next); sessions.get(next).select.focus(); }
      if (event.key === "Delete") { event.preventDefault(); closeSession(info.id); }
    });
    close.addEventListener("click", () => closeSession(info.id));
    return session;
  }

  function syncSessions(list) {
    syncing = true;
    const oldIds = [...sessions.keys()];
    const previousIndex = oldIds.indexOf(activeId);
    const ids = new Set(list.map((info) => info.id));
    for (const [id, session] of sessions) {
      if (ids.has(id)) continue;
      if (dialog.open && dialog.dataset.session === id) dialog.close("cancel");
      session.ui.dispose(); session.root.remove(); session.tab.remove(); sessions.delete(id);
    }
    for (const info of list) {
      const session = addSession(info);
      session.name = info.name;
      session.ui.receive({ type: "status", status: info.status });
      if (!available && info.status.connected) {
        const revision = ++session.signalRevision;
        api(`/api/sessions/${info.id}/signals`).then((signals) => {
          if (sessions.get(info.id) === session && revision === session.signalRevision) session.ui.receive({ type: "signals", signals });
        }).catch((error) => { if (sessions.has(info.id)) notice(error.message); });
      }
    }
    syncing = false;
    if (pendingSelection && sessions.has(pendingSelection.id)) {
      renderLayout(pendingSelection.id, { focusTerminal: true, requestedPane: pendingSelection.index });
      pendingSelection = null;
    } else if (!sessions.has(activeId)) {
      const ids = [...sessions.keys()];
      renderLayout(ids[Math.max(0, Math.min(previousIndex, ids.length - 1))] || null);
    } else {
      renderLayout(activeId);
    }
  }

  async function closeSession(id) {
    const session = sessions.get(id);
    if (!session || !available) return;
    const connection = session.status.connectionId || "disconnected";
    if (session.status.connected && !(await askSessionDialog({ id, title: `Close ${session.name}?`, message: "This disconnects the device in every browser window and discards this session’s output.", action: "Disconnect and close" }))) return;
    if (!available || sessions.get(id) !== session) return;
    try { await api(`/api/sessions/${id}`, { method: "DELETE", headers: { "X-Vicuna-Connection": connection } }); }
    catch (error) { notice(error.message); }
  }

  async function renameSession(id) {
    const session = sessions.get(id);
    if (!session || !available) return;
    const name = await askSessionDialog({ id, title: "Rename session", message: "The new name appears in every browser window.", action: "Save", value: session.name });
    if (!available || sessions.get(id) !== session || name === null || name === session.name) return;
    try { await api(`/api/sessions/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }); }
    catch (error) { notice(error.message); }
  }

  function askSessionDialog({ id, title, message, action, value }) {
    if (dialog.open) return Promise.resolve(null);
    dialog.dataset.session = id;
    const input = document.querySelector("#sessionNameInput");
    document.querySelector("#sessionDialogTitle").textContent = title;
    document.querySelector("#sessionDialogMessage").textContent = message;
    document.querySelector("#sessionDialogAccept").textContent = action;
    document.querySelector("#sessionNameLabel").hidden = value === undefined;
    input.disabled = value === undefined; input.required = value !== undefined; input.value = value || "";
    dialog.returnValue = "cancel";
    input.onkeydown = (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        dialog.querySelector("form").requestSubmit(document.querySelector("#sessionDialogAccept"));
      }
    };
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "accept" ? (value === undefined ? true : input.value) : null), { once: true });
      dialog.showModal();
      if (value !== undefined) { input.focus(); input.select(); }
    });
  }

  addButton.addEventListener("click", () => createSession());
  async function createSession(index = null) {
    if (!available || addButton.disabled) return;
    addButton.disabled = true;
    try {
      const info = await api("/api/sessions", { method: "POST", body: "{}" });
      // Only the stream creates tabs. A late POST response must not resurrect a closed session.
      if (sessions.has(info.id)) renderLayout(info.id, { focusTerminal: true, requestedPane: index });
      else pendingSelection = { id: info.id, index };
    }
    catch (error) { notice(error.message); }
    finally { addButton.disabled = false; }
  }

  function connectStream() {
    const events = new EventSource("/api/session-events");
    eventSource = events;
    events.onerror = () => {
      if (events === eventSource) setAvailable(false);
    };
    events.onmessage = ({ data }) => {
      if (events !== eventSource) return;
      const value = JSON.parse(data);
      if (value.type === "sessions") {
        if (instanceId && instanceId !== value.instanceId) {
          // Re-read deployment defaults and discard dialogs and pending input.
          location.reload();
          return;
        }
        instanceId = value.instanceId;
        syncSessions(value.sessions || []);
        if (!available) {
          setAvailable(true);
          sessions.get(activeId)?.ui.refreshPorts(false);
        }
        return;
      }
      const session = sessions.get(value.sessionId);
      if (!session) return;
      if (value.type === "signals" || value.type === "status") session.signalRevision++;
      session.ui.receive(value);
      if (value.type === "data" && session.root.hidden && !session.activity) {
        session.activity = true;
        renderTabs();
      }
    };
  }

  async function init() {
    setAvailable(false);
    try {
      const [config, hardware, about] = await Promise.all([api("/api/config"), api("/api/hardware"), api("/api/about")]);
      bootstrap = { config, hardware, about };
      if (config.configured) theme = config.theme;
      setTheme(theme);
      connectStream();
      setInterval(() => { if (available) sessions.get(activeId)?.ui.refreshPorts(false); }, 1000);
    } catch (error) { notice(error.message); setTimeout(init, 2000); }
  }
  init();
})();
