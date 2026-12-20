# Architecture notes

## Views and byte handling

Terminal, Monitor, and Hex are separate views over the same bidirectional serial byte stream.

Terminal uses xterm.js for production-grade VT/ECMA-48 parsing, cursor state, alternate-screen buffers, Unicode cell widths, and viewport reflow. Monitor is intended for chronological firmware logs and can add timestamps without corrupting terminal cursor or screen-erasure sequences. Hex remains binary-safe for arbitrary protocols.

The fit addon resizes the browser-side terminal whenever its container changes. A raw UART has no PTY control channel, so Vicuña cannot deliver `TIOCSWINSZ` or `SIGWINCH` to a program on the remote machine. Vicuña responds to xterm character-size queries, allowing the remote `resize` utility to discover the current geometry, and shows an equivalent `stty rows … cols …` command in the sidebar. Full-screen programs should be started after one of those commands when the browser size has changed.

Serial data travels between the Go process and browser as base64 inside a same-origin server-sent-event stream. This preserves zero bytes and invalid UTF-8. Sends use short same-origin HTTP requests.

## Concurrency

The server owns a registry of serial sessions. Each session has its own serial manager, hardware-control binding, and event source. Operations are addressed by session ID under `/api/sessions/{id}/…`; create, list, rename, and close use `/api/sessions`. Connection attempts check port ownership atomically, and session operations are serialized with deletion so a closing session cannot reopen its port. Legacy unscoped control endpoints address only the original session (and return 404 once it is closed).

The browser uses one `/api/session-events` SSE stream for all sessions. Events carry a session ID; session-list snapshots reconcile tabs across windows and after reconnection. A server instance ID distinguishes a server restart from a temporary stream interruption. A slow subscriber is disconnected and must reconnect for a fresh snapshot; serial input is never blocked on a browser.

Each tab retains a separate UI controller and xterm instance, including its input queue, decoders, Monitor/Hex buffers, preferences, and send draft. Hidden terminals continue parsing bytes at their last size and are fitted when shown. Hidden log views defer rendering until visible. Display preferences remain browser-local and the theme is shared across tabs in the page. Connection state and session names belong to the server.

Each page arranges up to three sessions in equal columns. Only the focused pane accepts input. Queued bytes stay with their original session across focus changes. The shared sidebar mounts that session's existing controls, preserving their bindings to the session and connection. Clear and export operate on the pane where they were invoked. The browser stores pane count and sidebar visibility locally. Changing the layout never opens or closes a serial connection.

History is bounded per session (5,000 terminal scrollback lines, Monitor entries, and Hex rows). It is not recorded on the server or replayed after a refresh or stream interruption. Closing a browser keeps serial sessions alive; explicitly closing a session disconnects it everywhere and discards its browser output. On restart the server creates one disconnected session using the existing deployment defaults. Saved multi-session workspaces and unattended recording are outside this implementation.

The browser sends the server instance ID and current connection ID with device actions. A stale write, control, disconnect, or close is rejected if another window has replaced the device or the server has restarted. These IDs guard against races and do not grant access. The active hardware profile travels with the connection status. A late read or modem poll from an old connection is discarded.

While connected, a separate presence check compares the active port with the operating system's current device list. If the device disappears, Vicuña closes the stale handle and publishes a disconnected status even when a serial driver only returns read timeouts after unplugging. A failed enumeration is treated as transient and does not disconnect the device by itself. The browser also refreshes the available-port selector periodically while it is open.

If the browser loses its event stream or an API request cannot reach the backend, it replaces the application with a backend-unavailable screen and disables the stale controls. The event stream reconnects automatically; the application returns only after receiving a fresh connection status and then refreshes the port list.

## Application lifecycle

The shared application owns the HTTP listener and session registry. Shutdown cancels HTTP connections (including event streams), waits for active handlers, and then disconnects every serial device. New handlers are rejected once shutdown begins, preventing an in-flight connection request from reopening a device after Quit.

On Linux and macOS, process signals control this lifecycle. On Windows, the default launcher runs a native tray message loop on a locked OS thread; `-console` selects the signal-driven launcher. The tray provides browser/log access and Quit, handles Windows session shutdown, and recreates the notification icon after Explorer restarts. The HTTP listener is bound before the browser is opened, including when an ephemeral port is requested.

Windows tray instances use a named mutex and auto-reset event scoped to the user, session, and requested listen address. A repeat launch signals the event and exits, and the owning instance opens its actual URL. This activation mechanism is separate from the web API and works while the first instance is still starting. Tray logging uses the user's local application-data directory.

## Embedded frontend

The HTML, CSS, JavaScript, and third-party notices under `web/` are embedded into the Go executable. A deployment therefore needs only the binary and, optionally, a JSON configuration file.

## Hardware separation

The serial transport models standard output and input signals. Hardware modules provide presentation and device semantics on top of those signals. See [hardware-modules.md](hardware-modules.md) for the extension boundary.
