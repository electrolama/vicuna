window.createSessionUI = (root, sessionId, hooks) => {
  "use strict";

  const scoped = (selector) => selector.replace(/#([\w-]+)/g, '[data-local-id="$1"]');
  const $ = (selector) => root.querySelector(scoped(selector));
  const $$ = (selector) => [...root.querySelectorAll(scoped(selector))];
  let disposed = false;
  const lifetime = new AbortController();
  const encoder = new TextEncoder();
  const storageKey = sessionId === "1" ? "vicuna.settings.v1" : `vicuna.session.${hooks.instanceId}.${sessionId}`;
  const preferences = sessionId === "1" ? "localStorage" : "sessionStorage";
  let connectionId = "disconnected";
  let changingConnection = false;
  const maxMonitorLines = 5000;
  const maxHexRows = 5000;

  const elements = {
    shell: $(".app-shell"),
    port: $("#portSelect"), refresh: $("#refreshPorts"), baud: $("#baudSelect"),
    customBaud: $("#customBaudInput"), customBaudField: $("#customBaudField"),
    connect: $("#connectButton"), connectLabel: $(".connect-label"), stream: $("#streamStatus"),
    hardware: $("#hardwareSelect"), hardwarePanel: $("#hardwarePanel"), hardwareDescription: $("#hardwareDescription"),
    settingsButton: $("#serialSettingsButton"), settingsPopover: $("#serialPopover"),
    dataBits: $("#dataBits"), parity: $("#parity"), stopBits: $("#stopBits"), framing: $("#framingSummary"), framingInline: $("#framingInline"),
    timestamps: $("#timestampsToggle"), ansi: $("#ansiToggle"), autoscroll: $("#autoscrollToggle"), theme: $("#themeButton"),
    clear: $("#clearButton"), export: $("#exportButton"), more: $("#moreButton"), linePopover: $("#linePopover"),
    sendBreak: $("#breakButton"), localEcho: $("#localEchoToggle"), resetBuffers: $("#resetBuffersButton"),
    terminal: $("#terminal"), terminalEmpty: $("#terminalEmpty"), terminalSize: $("#terminalSize"),
    terminalSizeCommand: $("#terminalSizeCommand"), copyTerminalSize: $("#copyTerminalSize"),
    appVersion: $("#appVersion"), appBuild: $("#appBuild"),
    monitor: $("#monitorOutput"), hex: $("#hexOutput"), workspace: $(".workspace"),
    sendInput: $("#sendInput"), lineEnding: $("#lineEnding"), send: $("#sendButton"),
    toast: $("#toastRegion")
  };

  let settings = loadSettings();
  let applyingSettings = false;
  let activeView = settings.view || "terminal";
  let sendMode = settings.sendMode || "text";
  let backendAvailable = true;
  let connected = false;
  let focused = !root.hidden;
  let refreshingPorts = false;
  let portsSignature = null;
  let signals = { connected: false, available: false, dtr: false, rts: false, cts: false, dsr: false, ri: false, dcd: false };
  let monitorEntries = [];
  let monitorPending = { rx: null, tx: null };
  let hexRows = [];
  let hexOffsets = { rx: 0, tx: 0 };
  let logRenderPending = false;
  const monitorDecoders = { rx: new TextDecoder(), tx: new TextDecoder() };
  const trailingCR = { rx: false, tx: false };

  const ansiPalettes = {
    dark: [
      "#1b2028", "#e66571", "#62c989", "#dfbc62", "#5fa9ea", "#b98be1", "#59c7ca", "#cbd2db",
      "#65707f", "#ff7b86", "#74e39c", "#f3d276", "#77bdff", "#d19af8", "#6ce2e5", "#f4f6f8"
    ],
    light: [
      "#000000", "#cd3131", "#008000", "#795e26", "#0451a5", "#af00db", "#008080", "#6a737d",
      "#5a5a5a", "#e51400", "#16c60c", "#b89500", "#007acc", "#c586c0", "#00a2a2", "#1f1f1f"
    ]
  };
  let ansiPalette = ansiPalettes.dark;

  class TerminalEmulator {
    constructor(container) {
      if (typeof Terminal !== "function" || !globalThis.FitAddon?.FitAddon) {
        throw new Error("xterm.js failed to load");
      }
      this.container = container;
      this.fitAddon = new globalThis.FitAddon.FitAddon();
      this.instance = new Terminal({
        convertEol: false,
        cursorBlink: true,
        cursorStyle: "block",
        disableStdin: true,
        drawBoldTextInBrightColors: true,
        fontFamily: '"Cascadia Code", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
        fontSize: 13,
        lineHeight: 1.35,
        macOptionIsMeta: true,
        minimumContrastRatio: 1,
        scrollback: 5000,
        windowOptions: {
          getCellSizePixels: true,
          getWinSizeChars: true,
          getWinSizePixels: true
        }
      });
      this.instance.loadAddon(this.fitAddon);
      this.instance.open(container);
      this.instance.onResize(({ cols, rows }) => this.updateGeometry(cols, rows));
      this.inputBound = false;
      this.resizeQueued = false;
      this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.resize()) : null;
      this.resizeObserver?.observe(container);
      this.setTheme(settings.theme || "dark", settings.ansi !== false);
      this.updateGeometry(this.instance.cols, this.instance.rows);
    }

    bindInput() {
      if (this.inputBound) return;
      this.inputBound = true;
      this.instance.onData((data) => queueDirect(data));
      this.instance.onBinary((data) => queueDirectBytes(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff)));
    }

    writeBytes(bytes) {
      const viewport = this.instance.buffer.active.viewportY;
      this.instance.write(bytes, () => {
        if (elements.autoscroll.checked) this.instance.scrollToBottom();
        else this.instance.scrollToLine(viewport);
      });
    }

    resize() {
      if (this.resizeQueued || !this.container.clientWidth || !this.container.clientHeight) return;
      this.resizeQueued = true;
      requestAnimationFrame(() => {
        this.resizeQueued = false;
        if (disposed || !this.container.clientWidth || !this.container.clientHeight) return;
        this.fitAddon.fit();
        this.updateGeometry(this.instance.cols, this.instance.rows);
      });
    }

    updateGeometry(cols, rows) {
      if (!elements.terminalSize || !elements.terminalSizeCommand) return;
      elements.terminalSize.textContent = `${cols} × ${rows}`;
      elements.terminalSizeCommand.textContent = `stty rows ${rows} cols ${cols}`;
    }

    setTheme(theme, colorsEnabled) {
      const light = theme === "light";
      const palette = ansiPalettes[light ? "light" : "dark"];
      const foreground = light ? "#1f1f1f" : "#d4d4d4";
      const background = light ? "#ffffff" : "#181818";
      const colors = colorsEnabled ? palette : Array(16).fill(foreground);
      this.instance.options.theme = {
        foreground,
        background,
        cursor: light ? "#16825d" : "#8affca",
        cursorAccent: background,
        selectionBackground: light ? "#0066b840" : "#4daafc40",
        black: colors[0], red: colors[1], green: colors[2], yellow: colors[3],
        blue: colors[4], magenta: colors[5], cyan: colors[6], white: colors[7],
        brightBlack: colors[8], brightRed: colors[9], brightGreen: colors[10], brightYellow: colors[11],
        brightBlue: colors[12], brightMagenta: colors[13], brightCyan: colors[14], brightWhite: colors[15]
      };
    }

    setInputEnabled(enabled) { this.instance.options.disableStdin = !enabled; }
    focus() { this.instance.focus(); }

    clearDisplay() {
      this.instance.reset();
      this.instance.clear();
    }

    dump() {
      const buffer = this.instance.buffer.active;
      const output = [];
      let logicalLine = "";
      for (let row = 0; row < buffer.length; row++) {
        const line = buffer.getLine(row);
        if (!line) continue;
        const text = line.translateToString(true);
        if (line.isWrapped) logicalLine += text;
        else {
          if (row > 0) output.push(logicalLine.trimEnd());
          logicalLine = text;
        }
      }
      output.push(logicalLine.trimEnd());
      return output.join("\n").replace(/\n+$/, "");
    }
  }

  const terminal = new TerminalEmulator(elements.terminal);

  class HardwareModule {
    constructor(id, label) { this.id = id; this.label = label; this.description = ""; }
    updateDefinition(definition) {
      this.label = definition.label || this.label;
      this.description = definition.description || "";
    }
    async setControl(control, value) {
      await api("hardware/control", { method: "POST", body: JSON.stringify({ module: this.id, control, value }) });
    }
    indicator(name, label, alarm = false, assertedLabel = "HIGH", clearLabel = "LOW") {
      const known = connected && signals.available;
      const active = known && Boolean(signals[name]);
      const state = !known ? "unknown" : active ? (alarm ? "alarm" : "active") : "";
      const level = known ? (active ? assertedLabel : clearLabel) : "—";
      const title = !connected ? `${label}: disconnected` : !signals.available ? `${label}: unavailable` : `${label}: ${level}`;
      return `<span class="hardware-indicator ${state}" title="${escapeHTML(title)}"><i></i><strong>${escapeHTML(label)}</strong><b>${escapeHTML(level)}</b></span>`;
    }
    toggle(control, label, value, assertedLabel = "HIGH", clearLabel = "LOW") {
      const level = value ? assertedLabel : clearLabel;
      return `<button class="hardware-toggle ${value ? "active" : ""}" data-control="${control}" aria-pressed="${value}" title="${escapeHTML(`${label}: ${level}`)}"><i></i><strong>${escapeHTML(label)}</strong><b>${escapeHTML(level)}</b></button>`;
    }
  }

  // The baseline module leaves the modem-control lines in their standard form.
  class GenericRS232Module extends HardwareModule {
    constructor() { super("generic-rs232", "Generic RS232"); }
    connectionSignals() { return { dtr: Boolean(settings.dtr), rts: Boolean(settings.rts) }; }
    render() {
      const dtr = connected ? signals.dtr : Boolean(settings.dtr), rts = connected ? signals.rts : Boolean(settings.rts);
      elements.hardwarePanel.innerHTML = this.toggle("dtr", "DTR", dtr) + this.toggle("rts", "RTS", rts) +
        this.indicator("cts", "CTS") + this.indicator("dsr", "DSR") + this.indicator("ri", "RI") + this.indicator("dcd", "DCD");
    }
    async toggleControl(control) {
      if (control !== "dtr" && control !== "rts") return;
      const current = connected ? Boolean(signals[control]) : Boolean(settings[control]);
      const value = !current;
      if (connected) await this.setControl(control, value);
      settings[control] = value;
      if (connected) signals[control] = value;
    }
  }

  // pt1 is a worked example of assigning device-specific meaning to those lines.
  class PT1Module extends HardwareModule {
    constructor() { super("pt1", "pt1"); }
    connectionSignals() { return { dtr: !Boolean(settings.pt1Vbus), rts: false }; }
    render() {
      const vbus = connected ? !signals.dtr : Boolean(settings.pt1Vbus);
      elements.hardwarePanel.innerHTML = this.toggle("vbus", "VBUS", vbus, "ON", "OFF") + this.indicator("ri", "Overcurrent", true, "FAULT", "CLEAR");
    }
    async toggleControl(control) {
      if (control !== "vbus") return;
      const current = connected ? !signals.dtr : Boolean(settings.pt1Vbus);
      const value = !current;
      if (connected) await this.setControl(control, value);
      settings.pt1Vbus = value;
      if (connected) signals.dtr = !value;
    }
  }

  const hardwareModules = new Map();
  function registerHardwareModule(module) {
    if (hardwareModules.has(module.id)) throw new Error(`Duplicate browser hardware module: ${module.id}`);
    hardwareModules.set(module.id, module);
  }
  registerHardwareModule(new GenericRS232Module());
  registerHardwareModule(new PT1Module());

  function activeHardwareModule() { return hardwareModules.get(elements.hardware.value) || hardwareModules.get("generic-rs232"); }

  function renderHardwarePanel() {
    const module = activeHardwareModule();
    elements.hardwarePanel.setAttribute("aria-label", `${module.label} hardware controls`);
    elements.hardwarePanel.dataset.module = module.id;
    elements.hardwareDescription.textContent = module.description;
    module.render();
  }

  function loadHardwareModules() {
    const { modules } = hooks.hardware;
    const selected = settings.hardware || elements.hardware.value;
    elements.hardware.innerHTML = "";
    for (const definition of modules) {
      const module = hardwareModules.get(definition.id);
      if (!module) {
        console.warn(`No browser implementation registered for hardware module: ${definition.id}`);
        continue;
      }
      module.updateDefinition(definition);
      const option = new Option(module.label, module.id);
      option.title = module.description;
      elements.hardware.add(option);
    }
    if ([...elements.hardware.options].some((option) => option.value === selected)) elements.hardware.value = selected;
    renderHardwarePanel();
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function loadSettings() {
    const defaults = { theme: "dark", baud: 115200, dataBits: 8, parity: "none", stopBits: "1", timestamps: true, ansi: true, autoscroll: true, localEcho: false, lineEnding: "crlf", hardware: "generic-rs232", dtr: true, rts: true, pt1Vbus: false, view: "terminal", sendMode: "text" };
    try { return { ...defaults, ...JSON.parse(window[preferences].getItem(storageKey) || "{}") }; }
    catch { return defaults; }
  }

  function applyDeploymentConfig(config) {
    if (!config || !config.configured) return;
    const serial = config.serial || {};
    settings = {
      ...settings,
      theme: config.theme,
      hardware: config.hardware,
      port: serial.port || "",
      baud: Number(serial.baud),
      dataBits: Number(serial.dataBits),
      parity: serial.parity,
      stopBits: serial.stopBits,
      dtr: Boolean(serial.dtr),
      rts: Boolean(serial.rts),
      pt1Vbus: config.hardware === "pt1" ? !Boolean(serial.dtr) : false
    };
    if (config.mode === "embedded") {
      settings.view = "monitor";
      settings.timestamps = true;
    } else {
      settings.view = "terminal";
      settings.ansi = true;
    }
  }

  function saveSettings() {
    if (applyingSettings) return;
    settings = {
      ...settings, port: elements.port.value || settings.port || "", baud: currentBaud(), dataBits: Number(elements.dataBits.value),
      parity: elements.parity.value, stopBits: elements.stopBits.value, timestamps: elements.timestamps.checked,
      ansi: elements.ansi.checked, autoscroll: elements.autoscroll.checked, localEcho: elements.localEcho.checked,
      lineEnding: elements.lineEnding.value, hardware: elements.hardware.value,
      view: activeView, sendMode
    };
    try { window[preferences].setItem(storageKey, JSON.stringify(settings)); } catch { /* Browser storage is optional. */ }
  }

  function applySavedSettings() {
    applyingSettings = true;
    setBaud(settings.baud);
    elements.dataBits.value = settings.dataBits;
    elements.parity.value = settings.parity;
    elements.stopBits.value = settings.stopBits;
    elements.timestamps.checked = settings.timestamps;
    elements.ansi.checked = settings.ansi;
    elements.autoscroll.checked = settings.autoscroll;
    elements.localEcho.checked = settings.localEcho;
    elements.lineEnding.value = settings.lineEnding;
    if (hardwareModules.has(settings.hardware)) elements.hardware.value = settings.hardware;
    applyTheme(settings.theme);
    updateTimestampClass(); updateFramingSummary(); setView(activeView); setSendMode(sendMode); renderHardwarePanel();
    applyingSettings = false;
  }

  function currentBaud() {
    return elements.baud.value === "custom" ? Number(elements.customBaud.value) : Number(elements.baud.value);
  }

  function setBaud(value) {
    const normalized = String(Number(value) || 115200);
    const preset = [...elements.baud.options].some((option) => option.value === normalized);
    elements.baud.value = preset ? normalized : "custom";
    if (!preset) elements.customBaud.value = normalized;
    elements.customBaudField.hidden = preset;
  }

  function applyTheme(theme) {
    settings.theme = theme === "light" ? "light" : "dark";
    ansiPalette = ansiPalettes[settings.theme];

    terminal.setTheme(settings.theme, elements.ansi.checked);
    const light = settings.theme === "light";
    elements.theme.querySelector("span").textContent = light ? "Light" : "Dark";
    elements.theme.title = light ? "Switch to dark theme" : "Switch to light theme";
    elements.theme.setAttribute("aria-label", elements.theme.title);
  }

  async function api(path, options = {}) {
    if (disposed) throw new Error("Session closed");
    const url = path === "ports" ? "/api/ports" : `/api/sessions/${sessionId}/${path}`;
    const headers = { "Content-Type": "application/json", "X-Vicuna-Instance": hooks.instanceId };
    if (options.method === "POST") headers["X-Vicuna-Connection"] = connectionId;
    let response;
    try {
      response = await fetch(url, {
        ...options,
        signal: lifetime.signal,
        headers
      });
    } catch (error) {
      if (!disposed) hooks.unavailable();
      throw error;
    }
    const payload = await response.json().catch(() => ({}));
    if (disposed) throw new Error("Session closed");
    if (["send", "control", "hardware/control"].includes(path) && headers["X-Vicuna-Connection"] !== connectionId) throw new Error("Connection changed");
    if (!response.ok) throw new Error(payload.error || `${response.status} ${response.statusText}`);
    return payload;
  }

  let ports = [];
  function renderPorts() {
    const owners = hooks.portOwners();
    const signature = JSON.stringify([ports, owners, connected, settings.port]);
    if (signature === portsSignature) return;
    portsSignature = signature;
    const selected = connected ? settings.port : elements.port.value || settings.port;
    elements.port.innerHTML = "";
    if (!ports.length && !connected) elements.port.add(new Option("No ports found", ""));
    for (const port of ports) {
      const owner = owners[port.name];
      const details = [port.product, port.usb && port.vid && port.pid ? `${port.vid}:${port.pid}` : ""].filter(Boolean).join(" · ");
      const suffix = owner ? `In use by ${owner}` : details;
      const option = new Option(suffix ? `${port.name} — ${suffix}` : port.name, port.name);
      option.disabled = Boolean(owner);
      elements.port.add(option);
    }
    const preferred = [...elements.port.options].find((option) => option.value === selected && !option.disabled);
    if (preferred) elements.port.value = preferred.value;
    else if (connected) {
      elements.port.add(new Option(settings.port, settings.port));
      elements.port.value = settings.port;
    } else if (ports.length) {
      const free = ports.find((port) => !owners[port.name]);
      if (free && !selected) elements.port.value = free.name;
      else {
        elements.port.add(new Option(free ? "Choose a port" : "No free ports", ""), 0);
        elements.port.value = "";
      }
    }
    updateConnectionControls();
  }

  async function refreshPorts(reportErrors = true) {
    if (!backendAvailable || refreshingPorts || connected) return;
    refreshingPorts = true;
    elements.refresh.disabled = true;
    try {
      ports = (await api("ports")).ports;
      renderPorts();
    } catch (error) { if (reportErrors) toast(error.message, true); }
    finally { refreshingPorts = false; if (!disposed) updateConnectionControls(); }
  }

  function loadBuildInformation() {
    const information = hooks.about;
    elements.appVersion.textContent = information.version;
    elements.appBuild.textContent = information.build;
    elements.appBuild.title = information.build;
  }

  async function toggleConnection() {
    if (changingConnection || !backendAvailable) return;
    changingConnection = true;
    updateConnectionControls();
    try {
      if (connected) {
        cancelInput();
        await api("disconnect", { method: "POST", body: "{}" });
      } else {
        const module = activeHardwareModule();
        const config = {
          port: elements.port.value, baud: currentBaud(), dataBits: Number(elements.dataBits.value),
          parity: elements.parity.value, stopBits: elements.stopBits.value, ...module.connectionSignals()
        };
        saveSettings();
        await api(`connect?hardware=${encodeURIComponent(module.id)}`, { method: "POST", body: JSON.stringify(config) });
      }
      // The stream is authoritative. A delayed HTTP response can already be stale.
    } catch (error) { toast(error.message, true); }
    finally { changingConnection = false; if (!disposed) updateConnectionControls(); }
  }

  function applyStatus(status) {
    const nextId = status.connectionId || "disconnected";
    if (nextId !== connectionId) {
      cancelInput();
      resetMonitorInput(true);
      connectionId = nextId;
      signals = { available: false };
    }
    const wasConnected = connected;
    connected = Boolean(status.connected);
    updateConnectionControls();
    if (connected && status.config) {
      settings = { ...settings, ...status.config };
      if (hardwareModules.has(status.hardware)) {
        settings.hardware = status.hardware;
        elements.hardware.value = status.hardware;
      }
      if (settings.hardware === "pt1") settings.pt1Vbus = !status.config.dtr;
      elements.port.value = status.config.port;
      setBaud(status.config.baud);
      elements.dataBits.value = status.config.dataBits;
      elements.parity.value = status.config.parity;
      elements.stopBits.value = status.config.stopBits;
      updateFramingSummary();
      signals = { ...signals, connected: true, dtr: status.config.dtr, rts: status.config.rts };
      elements.terminalEmpty.hidden = true;
      if (!wasConnected && !root.hidden) {
        toast(`Connected to ${status.config.port} at ${status.config.baud} baud`);
        if (focused && activeView === "terminal") terminal.focus();
      }
    } else if (wasConnected) {
      cancelInput();
      signals = { connected: false, available: false, dtr: false, rts: false, cts: false, dsr: false, ri: false, dcd: false };
      toast(status.error ? `Serial link closed: ${status.error}` : "Serial port disconnected", Boolean(status.error));
      refreshPorts(false);
    }
    hooks.status(status);
    renderPorts();
    renderHardwarePanel();
  }

  function updateConnectionControls() {
    elements.connect.classList.toggle("connected", connected);
    elements.connectLabel.textContent = connected ? "Disconnect" : "Connect";
    const locked = !backendAvailable || changingConnection;
    elements.send.disabled = locked || !connected;
    elements.sendInput.disabled = locked || !connected;
    elements.port.disabled = locked || connected;
    elements.baud.disabled = locked || connected;
    elements.customBaud.disabled = locked || connected;
    elements.refresh.disabled = locked || connected || refreshingPorts;
    elements.settingsButton.disabled = locked || connected;
    elements.hardware.disabled = locked || connected;
    terminal.setInputEnabled(focused && !locked && connected);
    elements.connect.disabled = locked || (!connected && !elements.port.value);
  }

  function setBackendAvailable(available) {
    backendAvailable = available;
    elements.shell.inert = !available;
    elements.stream.className = available ? "stream-status online" : "stream-status offline";
    elements.stream.innerHTML = available ? "<i></i> UI link" : "<i></i> Reconnecting";
    if (!available) cancelInput();
    updateConnectionControls();
  }

  function applySignals(value) {
    signals = { ...signals, ...value };
    renderHardwarePanel();
  }

  function receiveEvent(value) {
    if (disposed) return;
    if (value.type === "status" && value.status) applyStatus(value.status);
    if (value.type === "signals" && value.signals) applySignals(value.signals);
    if (value.type === "data" && value.data) receiveData(value.direction, base64Bytes(value.data), new Date(value.time));
  }

  function base64Bytes(value) {
    const binary = atob(value), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesBase64(bytes) {
    let binary = "";
    for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    return btoa(binary);
  }

  function receiveData(direction, bytes, time) {
    elements.terminalEmpty.hidden = true;
    if (direction === "rx" || elements.localEcho.checked) terminal.writeBytes(bytes, direction);
    appendMonitor(direction, bytes, time);
    appendHex(direction, bytes, time);
    scheduleLogRender();
  }

  function appendMonitor(direction, bytes, time) {
    let text = monitorDecoders[direction].decode(bytes, { stream: true });
    let pending = monitorPending[direction];
    if (!pending) pending = { time, direction, text: "" };
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const continuation = trailingCR[direction] && char === "\n";
      trailingCR[direction] = char === "\r";
      if (continuation) continue;
      if (char === "\r" || char === "\n") {
        monitorEntries.push(pending);
        pending = { time, direction, text: "" };
      } else {
        pending.text += char;
        if (pending.text.length >= 8192) { monitorEntries.push(pending); pending = { time, direction, text: "" }; }
      }
    }
    // A new line gets the time of its first byte, even across read boundaries.
    monitorPending[direction] = pending.text ? pending : null;
    if (monitorEntries.length > maxMonitorLines) monitorEntries.splice(0, monitorEntries.length - maxMonitorLines);
  }

  function resetMonitorInput(keepHistory) {
    for (const direction of ["rx", "tx"]) {
      const pending = monitorPending[direction];
      const tail = monitorDecoders[direction].decode();
      if (keepHistory && pending) monitorEntries.push({ ...pending, text: pending.text + tail });
      monitorPending[direction] = null;
      trailingCR[direction] = false;
    }
    if (monitorEntries.length > maxMonitorLines) monitorEntries.splice(0, monitorEntries.length - maxMonitorLines);
  }

  function appendHex(direction, bytes, time) {
    for (let start = 0; start < bytes.length; start += 16) {
      const data = bytes.slice(start, start + 16);
      hexRows.push({ time, direction, offset: hexOffsets[direction], data });
      hexOffsets[direction] += data.length;
    }
    if (hexRows.length > maxHexRows) hexRows.splice(0, hexRows.length - maxHexRows);
  }

  function scheduleLogRender() {
    if (logRenderPending || activeView === "terminal" || root.hidden || disposed) return;
    logRenderPending = true;
    setTimeout(() => { logRenderPending = false; renderActiveLog(); }, 50);
  }

  function renderActiveLog() {
    if (root.hidden || disposed) return;
    if (activeView === "monitor") renderMonitor();
    if (activeView === "hex") renderHex();
  }

  function renderMonitor() {
    const rows = monitorEntries.slice(-1500);
    for (const pending of Object.values(monitorPending)) if (pending && pending.text) rows.push(pending);
    if (!rows.length) { elements.monitor.innerHTML = '<div class="empty-log">Decoded serial text will appear here.</div>'; return; }
    elements.monitor.innerHTML = rows.map((entry) => `<div class="monitor-row ${entry.direction}"><span class="time-cell">${formatTime(entry.time)}</span><span class="direction-cell ${entry.direction}">${entry.direction.toUpperCase()}</span><span class="monitor-text">${renderMonitorText(entry.text)}</span></div>`).join("");
    follow(elements.monitor.parentElement);
  }

  function renderMonitorText(text) {
    if (elements.ansi.checked) return ansiTextHTML(text);
    return escapeHTML(visibleControls(stripANSI(text)));
  }

  function ansiTextHTML(text) {
    let result = "", last = 0, attr = { fg: null, bg: null, bold: false }, regex = /\x1b\[([0-9;]*)m/g, match;
    const span = (value) => {
      if (!value) return "";
      const style = [attr.fg && `color:${attr.fg}`, attr.bg && `background:${attr.bg}`, attr.bold && "font-weight:700"].filter(Boolean).join(";");
      const escaped = escapeHTML(visibleControls(value));
      return style ? `<span style="${style}">${escaped}</span>` : escaped;
    };
    while ((match = regex.exec(text))) {
      result += span(stripANSI(text.slice(last, match.index)));
      const codes = match[1] ? match[1].split(";").map(Number) : [0];
      for (const code of codes) {
        if (code === 0) attr = { fg: null, bg: null, bold: false };
        else if (code === 1) attr.bold = true;
        else if (code === 22) attr.bold = false;
        else if (code >= 30 && code <= 37) attr.fg = ansiPalette[code - 30];
        else if (code >= 90 && code <= 97) attr.fg = ansiPalette[code - 90 + 8];
        else if (code === 39) attr.fg = null;
        else if (code >= 40 && code <= 47) attr.bg = ansiPalette[code - 40];
        else if (code === 49) attr.bg = null;
      }
      last = regex.lastIndex;
    }
    result += span(stripANSI(text.slice(last)));
    return result;
  }

  function stripANSI(text) { return text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)?|.)/g, ""); }
  function visibleControls(text) {
    return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (char) => char === "\x7f" ? "␡" : String.fromCodePoint(0x2400 + char.charCodeAt(0)));
  }

  function renderHex() {
    if (!hexRows.length) { elements.hex.innerHTML = '<div class="empty-log">Binary-safe serial data will appear here.</div>'; return; }
    elements.hex.innerHTML = hexRows.slice(-1500).map((row) => {
      const bytes = [...row.data], first = bytes.slice(0, 8).map(hexByte).join(" "), second = bytes.slice(8).map(hexByte).join(" ");
      const hex = `<span>${first}</span>  <span>${second}</span>`;
      const ascii = bytes.map((byte) => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ".").join("");
      return `<div class="hex-row ${row.direction}"><span class="time-cell">${formatTime(row.time)}</span><span class="direction-cell ${row.direction}">${row.direction.toUpperCase()}</span><span class="offset-cell">${row.offset.toString(16).toUpperCase().padStart(8,"0")}</span><span class="byte-cell">${hex}</span><span class="ascii-cell">${escapeHTML(ascii)}</span></div>`;
    }).join("");
    follow(elements.hex.parentElement);
  }

  function hexByte(value) { return value.toString(16).toUpperCase().padStart(2, "0"); }
  function formatTime(value) {
    const date = value instanceof Date ? value : new Date(value);
    return `${date.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })}.${String(date.getMilliseconds()).padStart(3,"0")}`;
  }
  function follow(node) { if (elements.autoscroll.checked && activeView !== "terminal") node.scrollTop = node.scrollHeight; }

  async function sendComposer() {
    const draft = elements.sendInput.value;
    let data = draft;
    if (!focused || !data || !connected || changingConnection || !backendAvailable) return;
    if (sendMode === "text") data += ({ crlf: "\r\n", lf: "\n", cr: "\r", none: "" })[elements.lineEnding.value];
    try {
      await api("send", { method: "POST", body: JSON.stringify({ encoding: sendMode, data }) });
      if (elements.sendInput.value === draft) elements.sendInput.value = "";
    } catch (error) { toast(error.message, true); }
  }

  let directChunks = [], directTimer = null;
  function cancelInput() {
    clearTimeout(directTimer);
    directTimer = null;
    directChunks = [];
  }
  function queueDirect(text) {
    if (!text) return;
    queueDirectBytes(encoder.encode(text));
  }
  function queueDirectBytes(bytes) {
    if (!focused || !backendAvailable || !connected || changingConnection || disposed || !bytes.length) return;
    directChunks.push(bytes);
    if (!directTimer) directTimer = setTimeout(flushDirect, 8);
  }
  async function flushDirect() {
    directTimer = null;
    if (disposed || !backendAvailable || !connected) { directChunks = []; return; }
    const size = directChunks.reduce((sum, chunk) => sum + chunk.length, 0), bytes = new Uint8Array(size);
    let offset = 0; for (const chunk of directChunks) { bytes.set(chunk, offset); offset += chunk.length; }
    directChunks = [];
    try { await api("send", { method: "POST", body: JSON.stringify({ encoding: "base64", data: bytesBase64(bytes) }) }); }
    catch (error) { toast(error.message, true); }
  }

  function setView(view) {
    activeView = ["terminal", "monitor", "hex"].includes(view) ? view : "terminal";
    $$(".view-tab").forEach((tab) => { const active = tab.dataset.view === activeView; tab.classList.toggle("active", active); tab.setAttribute("aria-selected", String(active)); });
    $$(".console-view").forEach((panel) => { const active = panel.dataset.localId === `${activeView}View`; panel.classList.toggle("active", active); panel.hidden = !active; });
    saveSettings();
    if (activeView === "terminal") { terminal.resize(); if (focused && connected) terminal.focus(); }
    else renderActiveLog();
  }

  function setSendMode(mode) {
    sendMode = mode === "hex" ? "hex" : "text";
    $$(".send-mode").forEach((button) => button.classList.toggle("active", button.dataset.mode === sendMode));
    elements.sendInput.placeholder = sendMode === "hex" ? "e.g. 55 AA 00 FF" : "Type a command…";
    elements.lineEnding.closest("label").style.display = sendMode === "hex" ? "none" : "flex";
    saveSettings();
  }

  function updateTimestampClass() { elements.workspace.classList.toggle("timestamps-off", !elements.timestamps.checked); }
  function updateFramingSummary() {
    const parity = elements.parity.value === "none" ? "no parity" : `${elements.parity.value} parity`;
    elements.framing.textContent = `${elements.dataBits.value} data bits · ${parity} · ${elements.stopBits.value} stop bit${elements.stopBits.value === "1" ? "" : "s"}`;
    const parityCode = elements.parity.value === "none" ? "N" : elements.parity.value[0].toUpperCase();
    elements.framingInline.textContent = `${elements.dataBits.value}-${parityCode}-${elements.stopBits.value}`;
  }

  function positionPopover(button, popover) {
    const rect = button.getBoundingClientRect();
    popover.hidden = false;
    const width = popover.offsetWidth;
    popover.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - popover.offsetHeight - 8))}px`;
    popover.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))}px`;
    button.setAttribute("aria-expanded", "true");
  }

  function togglePopover(button, popover) {
    const wasHidden = popover.hidden;
    closePopovers();
    if (wasHidden) positionPopover(button, popover);
  }
  function closePopovers() { for (const [button, popover] of [[elements.settingsButton, elements.settingsPopover], [elements.more, elements.linePopover]]) { popover.hidden = true; button.setAttribute("aria-expanded", "false"); } }

  function clearViews() {
    terminal.clearDisplay(); monitorEntries = []; resetMonitorInput(false); hexRows = []; hexOffsets = { rx: 0, tx: 0 };
    scheduleLogRender();
  }

  function exportActiveView() {
    let content, extension;
    if (activeView === "terminal") { content = terminal.dump(); extension = "txt"; }
    else if (activeView === "monitor") {
      const rows = [...monitorEntries, ...Object.values(monitorPending).filter((row) => row && row.text)];
      content = rows.map((row) => `${formatTime(row.time)} ${row.direction.toUpperCase()} ${stripANSI(row.text)}`).join("\n"); extension = "log";
    } else {
      content = hexRows.map((row) => `${formatTime(row.time)} ${row.direction.toUpperCase()} ${row.offset.toString(16).padStart(8,"0")}  ${[...row.data].map(hexByte).join(" ")}`).join("\n"); extension = "hex.txt";
    }
    const link = document.createElement("a"), blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    link.href = URL.createObjectURL(blob); link.download = `vicuna-session-${sessionId}-${activeView}-${new Date().toISOString().replace(/[:.]/g,"-")}.${extension}`; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function toast(message, error = false) {
    if (disposed) return;
    const node = document.createElement("div"); node.className = `toast${error ? " error" : ""}`; node.textContent = message;
    elements.toast.appendChild(node); setTimeout(() => node.remove(), error ? 6000 : 3200);
  }

  function bindEvents() {
    terminal.bindInput();
    elements.refresh.addEventListener("click", () => refreshPorts());
    elements.connect.addEventListener("click", toggleConnection);
    elements.port.addEventListener("change", () => { elements.connect.disabled = !elements.port.value; saveSettings(); });
    elements.hardware.addEventListener("change", () => { renderHardwarePanel(); saveSettings(); });
    elements.hardwarePanel.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-control]");
      if (!button) return;
      button.disabled = true;
      try { await activeHardwareModule().toggleControl(button.dataset.control); saveSettings(); renderHardwarePanel(); }
      catch (error) { button.disabled = false; toast(error.message, true); }
    });
    elements.baud.addEventListener("change", () => { elements.customBaudField.hidden = elements.baud.value !== "custom"; if (!elements.customBaudField.hidden) elements.customBaud.focus(); saveSettings(); });
    elements.customBaud.addEventListener("change", saveSettings);
    elements.settingsButton.addEventListener("click", (event) => { event.stopPropagation(); togglePopover(elements.settingsButton, elements.settingsPopover); });
    elements.more.addEventListener("click", (event) => { event.stopPropagation(); togglePopover(elements.more, elements.linePopover); });
    for (const input of [elements.dataBits, elements.parity, elements.stopBits]) input.addEventListener("change", () => { updateFramingSummary(); saveSettings(); });
    $$(".view-tab").forEach((tab) => tab.addEventListener("click", () => setView(tab.dataset.view)));
    $$(".send-mode").forEach((button) => button.addEventListener("click", () => setSendMode(button.dataset.mode)));
    elements.timestamps.addEventListener("change", () => { updateTimestampClass(); saveSettings(); });
    elements.ansi.addEventListener("change", () => { terminal.setTheme(settings.theme, elements.ansi.checked); scheduleLogRender(); saveSettings(); });
    elements.autoscroll.addEventListener("change", saveSettings);
    elements.theme.addEventListener("click", () => { hooks.theme(settings.theme === "dark" ? "light" : "dark"); });
    elements.localEcho.addEventListener("change", saveSettings);
    elements.lineEnding.addEventListener("change", saveSettings);
    elements.clear.addEventListener("click", clearViews);
    elements.export.addEventListener("click", exportActiveView);
    elements.send.addEventListener("click", sendComposer);
    elements.sendInput.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendComposer(); } });
    elements.terminal.addEventListener("mousedown", () => terminal.focus());
    elements.copyTerminalSize.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(elements.terminalSizeCommand.textContent); toast("stty command copied"); }
      catch { toast("Could not copy the terminal-size command", true); }
    });
    elements.sendBreak.addEventListener("click", async () => { try { await api("control", { method: "POST", body: JSON.stringify({ action: "break", durationMs: 250 }) }); toast("250 ms break sent"); } catch (error) { toast(error.message, true); } });
    elements.resetBuffers.addEventListener("click", async () => { try { await api("control", { method: "POST", body: JSON.stringify({ action: "reset-buffers" }) }); toast("Serial buffers reset"); } catch (error) { toast(error.message, true); } });
    $(".right-panel").addEventListener("click", closePopovers);
    root.addEventListener("click", (event) => { if (!event.target.closest(".popover")) closePopovers(); });
    window.addEventListener("resize", () => { closePopovers(); terminal.resize(); }, { signal: lifetime.signal });
  }

  applyDeploymentConfig(hooks.config);
  activeView = settings.view || "terminal";
  applySavedSettings(); bindEvents(); loadHardwareModules(); loadBuildInformation();
  return {
    receive: receiveEvent,
    availability: setBackendAvailable,
    refreshPorts, renderPorts,
    reveal() {
      terminal.resize();
      renderActiveLog();
    },
    activate() {
      focused = true;
      updateConnectionControls();
      refreshPorts(false);
    },
    focusTerminal() {
      if (focused && connected && activeView === "terminal") terminal.focus();
    },
    closePopovers,
    deactivate() {
      focused = false;
      closePopovers();
      updateConnectionControls();
      terminal.instance.blur?.();
    },
    theme(value) { applyTheme(value); scheduleLogRender(); },
    dispose() {
      disposed = true;
      lifetime.abort();
      cancelInput();
      terminal.resizeObserver?.disconnect();
      terminal.instance.dispose();
      try { window[preferences].removeItem(storageKey); } catch { /* Optional storage. */ }
    },
  };
};
