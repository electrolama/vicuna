const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

// Exercise the real session controller with a minimal DOM/terminal adapter.
// No serial hardware, browser packages, or wall-clock timer sleeps are needed.
function harness() {
  const terminals = [], requests = [], timers = new Map();
  let timerID = 0;
  class Element {
    constructor() {
      this.value = ""; this.checked = false; this.hidden = false;
      this.options = []; this.dataset = {}; this.style = {};
      this.classList = { toggle() {} }; this.handlers = {};
      this.clientWidth = 800; this.clientHeight = 600;
      this.parentElement = { scrollTop: 0, scrollHeight: 100 };
    }
    addEventListener(name, fn) { this.handlers[name] = fn; }
    setAttribute() {}
    querySelector() { return new Element(); }
    closest() { return new Element(); }
    appendChild() {}
    add(option) { this.options.push(option); }
    focus() {}
    remove() {}
  }
  class Terminal {
    constructor(options) { this.options = options; this.cols = 80; this.rows = 24; this.buffer = { active: { viewportY: 0 } }; this.output = []; terminals.push(this); }
    loadAddon() {} open() {} onResize() {} focus() {} scrollToBottom() {} scrollToLine() {}
    onData(fn) { this.input = fn; }
    onBinary(fn) { this.binary = fn; }
    write(bytes, done) { this.output.push(Buffer.from(bytes)); done(); }
    reset() { this.output = []; }
    clear() {}
    dispose() { this.disposed = true; }
  }
  const context = vm.createContext({
    window: { addEventListener() {} }, document: { createElement: () => new Element() },
    console, TextEncoder, TextDecoder, AbortController, Terminal,
    FitAddon: { FitAddon: class { fit() {} } },
    localStorage: { getItem() { return null; }, setItem() {} },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setTimeout(fn, delay) { const id = ++timerID; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() {},
    btoa: (data) => Buffer.from(data, "binary").toString("base64"),
    atob: (data) => Buffer.from(data, "base64").toString("binary"),
    fetch: async (path, options) => { requests.push({ path, body: JSON.parse(options.body || "{}") }); return { ok: true, json: async () => ({ ports: [] }) }; },
  });
  vm.runInContext(readFileSync(require.resolve("../web/app.js"), "utf8"), context);
  function create(id, config = {}) {
    const elements = new Map();
    const root = { hidden: false, addEventListener() {}, querySelectorAll: () => [], querySelector(selector) { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); } };
    const ui = context.window.createSessionUI(root, id, { config, hardware: { modules: [] }, about: {}, status() {}, unavailable() {}, theme() {}, portOwners() { return {}; }, instanceId: "test" });
    ui.receive({ type: "status", status: { connected: true, connectionId: `connection-${id}`, config: { port: `COM${id}`, baud: 115200, dataBits: 8, parity: "none", stopBits: "1" } } });
    return { ui, root, terminal: terminals.at(-1) };
  }
  async function flushInput() {
    for (const [id, timer] of [...timers]) { if (timer.delay === 8) { timers.delete(id); await timer.fn(); } }
  }
  return { create, requests, flushInput };
}

test("Monitor preserves line start times when CRLF spans two serial reads", () => {
  const { root, ui } = harness().create("1", {
    configured: true, mode: "embedded", hardware: "generic-rs232", theme: "dark",
    serial: { baud: 115200, dataBits: 8, parity: "none", stopBits: "1" },
  });
  for (const [text, ms] of [["first\r", 123], ["\nsecond", 456], [" line\r\n", 789]]) {
    ui.receive({ type: "data", direction: "rx", time: ms, data: Buffer.from(text).toString("base64") });
  }
  ui.reveal();
  const html = root.querySelector('[data-local-id="monitorOutput"]').innerHTML;
  assert.equal(html.match(/monitor-row/g).length, 2);
  assert.match(html, /\.123<.*first.*\.456<.*second line/);
});

const layout = { window: {} };
vm.runInNewContext(readFileSync(require.resolve("../web/layout.js"), "utf8"), layout);
const arrange = (...args) => Array.from(layout.window.arrangePanes(...args));

test("changing the pane count keeps the focused session visible", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(arrange(["b"], 3, ids, "b", "b"), ["b", "a", "c"]);
  assert.deepEqual(arrange(ids, 2, ids, "c", "c"), ["a", "c"]);
  assert.deepEqual(arrange(ids, 1, ids, "c", "c"), ["c"]);
  assert.deepEqual(arrange(ids, 3, ids, "a", "c"), ["a", "b", "c"]);
  assert.deepEqual(arrange(ids, 3, ids, "b", "d"), ["a", "d", "c"]);
  assert.deepEqual(arrange(ids, 3, ["a", "c"], "b", "c"), ["a", null, "c"]);
  assert.deepEqual(arrange(["a", null, "c"], 3, ids, "a", "d"), ["a", "d", "c"]);
});

test("opening an empty pane works in either order of the stream and POST response", () => {
  const ids = ["a", "b"];
  const before = ["a", null, null];
  const after = arrange(before, 3, ids, "a", "a");
  for (const previous of [before, after]) {
    assert.deepEqual(arrange(previous, 3, ids, "a", "b", 2), ["a", null, "b"]);
  }
  // A late response cannot grow a layout that was reduced in the meantime.
  assert.deepEqual(arrange(after, 1, ids, "a", "b", 2), ["b"]);
});

test("visible inactive terminals reject input while queued writes stay with their device", async () => {
  const h = harness(), first = h.create("1"), second = h.create("2");
  first.terminal.input("before");
  first.ui.deactivate();
  assert.equal(first.terminal.options.disableStdin, true);
  first.terminal.input("ignored");
  first.terminal.binary("ignored");
  second.terminal.input("after");
  await h.flushInput();
  assert.deepEqual(h.requests.map(r => [r.path, Buffer.from(r.body.data, "base64").toString()]), [
    ["/api/sessions/1/send", "before"], ["/api/sessions/2/send", "after"],
  ]);
  first.ui.activate();
  assert.equal(first.terminal.options.disableStdin, false);
});

test("pending input stays with its originating session when tabs switch", async () => {
  const h = harness(), first = h.create("1"), second = h.create("2");
  first.terminal.input("router\r");
  first.ui.deactivate(); first.root.hidden = true; second.root.hidden = false;
  second.terminal.binary(String.fromCharCode(0, 255, 128));
  await h.flushInput();
  assert.deepEqual(h.requests.filter((r) => r.path.endsWith("/send")), [
    { path: "/api/sessions/1/send", body: { encoding: "base64", data: Buffer.from("router\r").toString("base64") } },
    { path: "/api/sessions/2/send", body: { encoding: "base64", data: "AP+A" } },
  ]);
});

test("hidden terminals receive binary output without affecting another session", () => {
  const h = harness(), first = h.create("1"), second = h.create("2");
  first.root.hidden = true;
  first.ui.receive({ type: "data", direction: "rx", data: "AP+A", time: new Date().toISOString() });
  assert.deepEqual(first.terminal.output, [Buffer.from([0, 255, 128])]);
  assert.equal(second.terminal.output.length, 0);
});

test("replacing the connection drops queued input and refreshes the hardware profile", async () => {
  const h = harness(), session = h.create("1");
  session.terminal.input("old-device");
  session.ui.receive({ type: "status", status: {
    connected: true, connectionId: "replacement", hardware: "pt1",
    config: { port: "COM8", baud: 9600, dataBits: 8, parity: "none", stopBits: "1" },
  } });
  await h.flushInput();
  assert.equal(h.requests.length, 0);
  assert.equal(session.root.querySelector('[data-local-id="hardwareSelect"]').value, "pt1");
  assert.equal(session.root.querySelector('[data-local-id="portSelect"]').value, "COM8");
});

test("closing, disconnecting, or losing the backend cancels pending input", async () => {
  for (const action of [({ ui }) => ui.dispose(), ({ ui }) => ui.receive({ type: "status", status: { connected: false } }), ({ ui }) => ui.availability(false)]) {
    const h = harness(), session = h.create("1");
    session.terminal.input("must not be sent");
    action(session);
    await h.flushInput();
    assert.equal(h.requests.filter((r) => r.path.endsWith("/send")).length, 0);
  }
});
