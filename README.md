# Vicuña

Vicuña is an extensible, browser-based serial monitor and terminal for embedded Linux consoles, microcontroller development, and general serial diagnostics. The Go server and web interface are embedded in one executable, with release builds for Linux, macOS (Intel and Apple silicon), and Windows.

## Highlights

- **Session tabs** — connect several serial devices in one window, with independent terminals, logs, settings, and hardware controls. Background tabs keep receiving output.
- **Terminal** — xterm.js-powered VT/ECMA-48 emulation with ANSI colour, correct cursor and wide-character handling, alternate-screen support, paste, navigation keys, reflow, and scrollback.
- **Monitor** — timestamped RX/TX logging with visible control characters, optional ANSI colour, and export.
- **Hex** — binary-safe 16-byte rows with RX/TX offsets, timestamps, ASCII equivalents, and export.
- **Serial controls** — port discovery, common and custom baud rates, framing options, break, buffer reset, local echo, line endings, and text or hexadecimal sending.
- **Hardware modules** — reusable interpretations of DTR, RTS, CTS, DSR, RI, and DCD for reset, bootloader, power, and other device-specific controls.
- **Deployable by default** — JSON configuration, optional password protection, light and dark themes, and a loopback-only default listener.

## Quick start

Download the appropriate binary from a GitHub Release, or build from source:

```sh
go build -trimpath -o vicuna .
./vicuna
```

On Linux and macOS, open the address printed in the log. Vicuña listens on `127.0.0.1:8080` by default and controls serial ports attached to the host running the executable.

On **Windows**, double-click the release executable. Vicuña appears in the system tray and opens your browser. Click the tray icon to reopen the interface, or right-click for **Open Vicuña**, **Open logs**, and **Quit**. Closing the browser leaves Vicuña running; **Quit** stops the server and releases the serial port. Launching the executable again with the same listen address opens the running instance.

```text
-config <path>   Load a specific JSON configuration file
-listen <addr>   Set the HTTP listen address
-version         Print the build version and exit
-console         Windows only: run in a console without the tray or browser launch
```

## Hardware modules

`Generic RS232` is the built-in baseline and default. It exposes writable DTR and RTS lines as HIGH/LOW buttons and displays CTS, DSR, RI, and DCD as read-only indicators.

Hardware modules can give those lines device-specific names and behaviour without changing the serial transport. The included [pt1](https://lab.electrolama.com/project/pt1) module adds USB power control and fault reporting, and serves as an example for building support for other hardware.

The serial port, baud rate, framing, and connection action live together in the right sidebar above the hardware-profile controls.

See [Hardware modules](docs/hardware-modules.md) for the extension contract and example.

## Session tabs and panes

Choose **+ New session** to add a device. Click the pencil on the selected tab or double-click a tab to rename it. Each session has its own Terminal, Monitor, and Hex views. Switching tabs keeps the output and send draft. Blue text marks new output on a background tab. The port selector identifies devices in use by other tabs.

Use the layout buttons at the top right to show one, two, or three sessions side by side. Click inside a pane to make it active. The blue **Active** header and the **Controls for** header show the same pane number, name, and connected port. Check that label before changing hardware settings. **Controls** hides or shows the shared panel, which moves below the panes on narrow screens.

Selecting a visible session's tab focuses its pane. Selecting a hidden session replaces the active pane. Switching to one pane keeps the active session visible. Your browser remembers the pane count and whether controls are hidden.

Disconnect keeps the output. Closing the session discards its output and releases the port. Vicuña asks for confirmation before closing a connected session.

Sessions are shared by browser windows connected to the same running server. Closing or disconnecting a session affects every window. Refreshing reattaches to existing connections, but terminal and log history exists only in that browser page and is cleared by a refresh. Closing the browser leaves serial connections running; quitting Vicuña releases all ports. Restarting starts with one disconnected session. See [Architecture notes](docs/architecture.md) for details.

## Configuration

Copy `vicuna.example.json` to `vicuna.json` and edit it for the target host. Configuration can select the serial port, baud rate, framing, operating mode, theme, hardware module, initial output states, and optional password protection.

```json
{
  "mode": "linux",
  "theme": "dark",
  "hardware": "generic-rs232",
  "password": "",
  "serial": {
    "port": "/dev/ttyUSB0",
    "baud": 115200,
    "dataBits": 8,
    "parity": "none",
    "stopBits": "1",
    "dtr": true,
    "rts": true
  }
}
```

Vicuña looks for `vicuna.json` in the working directory and beside the executable. An explicit `-config` path takes precedence. See [Configuration and security](docs/configuration.md) for every field and the network-access guidance.

## Documentation

- [Documentation index](docs/README.md)
- [Configuration and security](docs/configuration.md)
- [Deployment](docs/deployment.md)
- [Hardware modules](docs/hardware-modules.md)
- [Release process](docs/releases.md)
- [Architecture notes](docs/architecture.md)

## Development

Go 1.27 or newer is required. The browser-controller tests also use Node.js 24:

```sh
go test ./...
go vet ./...
go build -trimpath -o vicuna .
node --test tests/session-ui.test.cjs
```

For a Windows build without a console window, use `go build -trimpath -ldflags="-H windowsgui" -o vicuna.exe .`. The resulting executable still supports `-console`, `-help`, and `-version`. See [Windows deployment](docs/deployment.md#windows) for logs and troubleshooting.

Compiled files are intentionally excluded from source control. GitHub Actions runs the full verification suite on pushes and pull requests, while version tags create checksummed release binaries. See the [release process](docs/releases.md) for details.

## AI contribution

AI-assisted development tools made meaningful contributions to Vicuña's implementation, tests, interface refinement, and documentation. Project direction, review, and release decisions remain the responsibility of the human maintainers.

## Licence

Vicuña is available under the [MIT License](LICENSE). Third-party dependency licences are embedded in the executable and served at `/third-party-notices.txt`.
