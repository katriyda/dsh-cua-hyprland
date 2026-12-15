# dsh-cua-hyprland

Computer use for a **Hyprland (Wayland)** desktop inside [DeepSeek Harness](https://github.com/deepseek-ai/dsh) — window identity, element addressing, screenshot, synthetic input, tiling verbs, and trajectory record/replay.

DSH ships a computer-use framework but no Linux provider, and the experimental native provider does not work on Wayland: the `@trycua/cua-driver` it embeds reports **no pid and 0×0 bounds** for every window, so all of its `pid`/`window_id` tools refuse to run. This plugin keeps that driver for pixels and input, and supplies the missing identity from Hyprland's IPC plus element addressing from AT-SPI.

```
              ┌────────────────────────────┐
 window id ───│ hyprctl clients / IPC       │── geometry, pid, class, tiling verbs
 element id ──│ AT-SPI (atspi.py + libatspi)│── roles, names, actions, values
 pixels   ────│ grim / Cua Driver           │── per-window PNG, synthetic input
 traces   ────│ wf-recorder + turn folders  │── mp4 + replayable actions
              └────────────────────────────┘
```

## Requirements

| Need | Why |
| --- | --- |
| Hyprland with the Lua dispatch API (`hl.dsp.…`) | window identity, geometry, tiling verbs |
| `grim` | per-window capture |
| `wtype` | keyboard input on Wayland (`libei` fallback needs a portal consent) |
| `at-spi2-core` + `python-gobject` | element addressing (`Atspi-2.0.typelib`) |
| `wf-recorder` | optional, only for `desktop_record` with `video: true` |
| DSH `0.3.0-rc.2` | the registry and tool APIs used here |

Anything missing only disables the feature that needs it; the tools say so instead of pretending.

## Install

Add the bundle to a DSH profile — e.g. `~/.dsh/profiles/web/package.json`:

```json
{
  "dsh": { "profile": { "bundles": ["…", "@local/dsh-cua-hyprland"] } },
  "dependencies": {
    "@local/dsh-cua-hyprland": "link:/path/to/this/repo"
  }
}
```

```sh
cd ~/.dsh/profiles/web && pnpm install
# then restart `dsh web`
```

The bundle's patch mounts the computer-use registry and this provider. The registry row carries its own id because a profile may already ship one that stays `pending` on Linux — the stock registry injects `cuaEnabled`, which only the macOS and Windows providers publish.

**Profiles that ship a cua runtime must disable it.** Shipped desktop-capable profiles carry a `cua-runtime` group whose registry never activates on Linux, yet it still claims the `computerUse` registration and the provider below then waits forever. Add this to the profile's `cordis.patch.yml`:

```yaml
- id: cua-runtime
  disabled: true
```

Measured on this setup: with the group enabled the process never loads `libcua_driver_sdk.so` (the provider never mounts); with it disabled the driver loads immediately. Do not put this row inside the bundle's own patch — profiles without a `cua-runtime` group would log `patch: entry "cua-runtime" not found` on every boot.

No launch-time environment is required: the plugin discovers the live Wayland socket, the Hyprland instance signature, the Xwayland display and the session bus under `/run/user/<uid>` itself.

## Tools

| Tool | What it does |
| --- | --- |
| `desktop_windows` | cursor, monitors, active workspace, and every window with handle, pid, class, geometry, workspace |
| `desktop_focus` | focus a window by handle, class or title (Wayland delivers input only to the focused surface) |
| `desktop_shot` | PNG of one window at its tiled rectangle, or the whole screen |
| `desktop_elements` | the window's AT-SPI tree: role, name, screen rectangle, supported actions, text and value, with stable `element` tokens |
| `desktop_invoke` | act on an element: accessibility action, set text, set value, select child, focus — or click its centre when it exposes no action |
| `desktop_click` | click at window-local coordinates |
| `desktop_type` | type text into the focused window |
| `desktop_key` | one key, or a combination via `modifiers` |
| `desktop_scroll` | scroll at window-local coordinates |
| `desktop_drag` | press, move and release between two points |
| `desktop_clipboard` | read or write the clipboard |
| `desktop_launch` | launch an app through Hyprland's exec |
| `desktop_layout` | focus direction, move to workspace, toggle split / pseudo / float, close |
| `desktop_record` | start / stop / status of trajectory recording, optionally with video |
| `desktop_replay` | re-run a recorded trajectory |

## Design notes

**Coordinates.** A `window` argument means *window-local* pixels; the tool converts to screen coordinates using the window origin from `hyprctl`. AT-SPI extents are window-local on Wayland too (a frame reports `0,0` while the window sits at `967,52`), so elements go through the same conversion and their rectangles are directly usable by the pixel tools.

**Element tokens.** `desktop_elements` returns tokens such as `a/0/3` — a child-index path from the application frame. `desktop_invoke` re-resolves the path and refuses to act when the role changed, so a stale token fails loudly instead of clicking the wrong control.

**Recording.** Each recorded action becomes one turn folder, `turns/00001/action.json`, with the tool name, its arguments and the outcome. Read-only turns are written too but skipped on replay — replaying effects is the point. Video, when enabled, is captured with `wf-recorder` over the window rectangle and finalised with `SIGINT` so the mp4 gets its moov atom.

## Known limits

- **No background input.** Wayland offers no focus-free delivery here; every input tool focuses its target first.
- **No AT-SPI for every app.** Element addressing needs the app to export accessibility. GTK apps do; Qt apps need `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`; terminals drawn with GLFW (`kitty`) export nothing; Chromium on this setup reports its internal accessibility as enabled but never registers on the at-spi bus, so browsers remain a job for a DOM-level tool (for example a Chrome DevTools MCP server).
- **Clipboard is owner-bound.** On Wayland the selection lives only as long as a client owns it, so a read may legitimately come back empty; `desktop_clipboard` reports `status` instead of failing.
- **Pinned driver.** `@trycua/cua-driver` stays at `0.28.0`. A newer `0.73.x` was tried: it produced window identity once but not reproducibly, so nothing is gained by moving off the pinned version.

## License

MIT — see [LICENSE](LICENSE).
