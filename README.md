# Tuval

**A local visual design studio and pre-code approval gate for AI coding agents.**  
Works with **Claude Code**, **OpenAI Codex**, **Antigravity**, and **omp**.

[Türkçe](README.tr.md) · [Design System (TR)](DESIGN-SYSTEM.md) · [Security Limits (TR)](docs/guvenlik-notlari.md) · [Third-Party Notices](THIRD_PARTY.md)

> **Status:** Early open-source release (`v0.1.0`, experimental). Active development; security boundaries are documented candidly below.

---

## Why Tuval?

AI coding agents often modify dozens of files before you even agree on how the product should look or behave. **Tuval** sits between the agent and your project files before a single line of code is written:

1. Instead of editing files immediately, the agent sends its plan and a multi-page HTML/CSS prototype to the local Tuval service (`tuval_plan`).
2. Tuval renders the prototype in a **separate local capture browser** using headless Chromium/Edge (agent HTML is never executed inside Tuval's own UI) and displays desktop and mobile previews.
3. You inspect pages, toggle or **lock** non-destructive **design layers**, pin visual feedback directly on the canvas, or edit component decisions.
4. Until you explicitly click **Approve and continue**, Tuval's `PreToolUse` hook denies file-write and shell tools **fail-closed**.

![Tuval Desktop Visual Design Studio](docs/images/studio-desktop.png)

---

## Core Capabilities

- **Visual Design Studio (Desktop & Mobile):** Unified 42 px header, dotted canvas, Focus mode (collapses sidebar to expand the stage), HiDPI (`2x`) Retina preview capture when `devicePixelRatio > 1.25`, icon-based mobile bottom navigation, and an overlay Tools bottom sheet that does not push the preview down.
- **Non-Destructive Design Layers & Locking:** Enable, disable, reorder, remove, or lock individual design changes. Layers are composed deterministically without extra LLM calls when possible, with conflict detection and Chromium runtime CSS override warnings.
- **Artboard, State Variants & Shared Components:** View all pages together, switch UI states (e.g., *Default* vs. *Cart open*), and inspect which pages share components such as navigation bars or footers.
- **Visual Revision Loop & Implementation Fidelity:** Send pinned notes back to the agent so it updates only the prototype before coding; after approval, compare the live implemented app against the approved design with a curtain slider.
- **Zero Runtime Dependencies & Local-First Privacy:** Runs on **Node.js `>= 22`** with no external npm packages. Binds to `127.0.0.1` and automatically adds the verified `100.64.0.0/10` Tailscale interface when Tailscale is active (disable with `--no-tailscale` or `TUVAL_TAILSCALE=0`; never binds `0.0.0.0`), using single-use `/bootstrap?key=...` browser sessions. Tuval itself sends no telemetry and makes no external model calls.

| Mobile Preview (Edge-to-Edge 2x) | Mobile Layers & Controls |
|---|---|
| ![Tuval Mobile Preview](docs/images/studio-mobile.png) | ![Tuval Mobile Layers](docs/images/studio-mobile-layers.png) |

---

## Quick Start

Requires **Node.js `>= 22`** (no `npm install` needed).

```bash
git clone https://github.com/burakaradmr/tuval.git
cd tuval

# 1) Try the interactive studio demo immediately (touches no project files):
npm run demo

# 2) Link the CLI and enable Tuval in any project:
npm link
cd /path/to/your/project
tuval
```

### Common CLI Commands

```bash
tuval                       # Marks project with .tuval, starts local service, prints one-time browser URL
tuval demo                  # Launches an interactive sample studio session
tuval doctor                # Read-only diagnostics for Node, service, browser, hooks, and MCP
tuval browser install       # Installs verified user-space Chromium without sudo
tuval kafes -- claude       # Linux: runs the agent inside a Landlock + seccomp cage
tuval status / tuval stop   # Inspect or stop the background service
tuval off                   # Disables Tuval gate in the current project
```

### Running Tests

```bash
npm test
```

Runs 390+ automated tests covering core protocol, `PreToolUse` gate security, hook bridges, layer composition, and real Chromium UI regression suites (browser tests run automatically when Chromium/Edge is detected).

---

## Security Limits (What Tuval Does and Does Not Guarantee)

Tuval is a **human approval gate**, not a standalone OS or cryptographic sandbox. Full threat model and regression coverage: [docs/guvenlik-notlari.md](docs/guvenlik-notlari.md).

- **Pre-approval blocking:** When agent hooks are installed and trusted in an enabled project (`.tuval`), `Write`, `Edit`, `MultiEdit`, `Bash`, and MCP write tools are denied **fail-closed** until approval.
- **Post-approval file scope:** When the approved plan lists `files`, file-tool writes are restricted to that file scope.
- **Shell command limit:** After a full approval, shell commands (`Bash`/`PowerShell`) cannot be statically bounded to a file list. In Git repositories, Tuval detects and reports observed out-of-plan file changes afterwards (detection, not blocking). Optional `--siki-bash` restricts shell commands to plain test commands; for OS-level write isolation, use `tuval kafes` (Linux) or a VM/container.
- **Hook transparency:** If no real `PreToolUse` signal has been received from an agent in a session, Tuval explicitly displays a *"No hook"* warning instead of claiming writes are blocked.

---

## Design System & Third-Party Attribution

Tuval's visual design system is documented in [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md). Full third-party license and attribution notices are in [THIRD_PARTY.md](THIRD_PARTY.md), covering:

- [meta/astryx](https://github.com/meta/astryx) (MIT)
- [pbakaus/impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0)
- [heydamir/unslop](https://github.com/heydamir/unslop) (CC-BY-4.0, Damir Sokolovsky)
- [nutlope/hallmark](https://github.com/nutlope/hallmark) (MIT)

## License

[MIT](LICENSE) © 2026 Burak Karademir
