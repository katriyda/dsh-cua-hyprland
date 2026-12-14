/**
 * Computer use on a Hyprland Wayland desktop.
 *
 * Cua Driver supplies pixels and synthetic input, but its window identity is
 * empty on Wayland: `list_windows` reports no pid and 0×0 bounds, so every
 * pid/window_id tool refuses. Hyprland IPC supplies that identity (addresses,
 * classes, pids, geometry, workspaces) and the tiling verbs; AT-SPI supplies
 * element addressing through the pid Hyprland reports; `grim` captures one
 * window at its exact rectangle.
 *
 * A `window` argument means window-local pixels; the tools convert them to the
 * screen coordinates the input backend takes. AT-SPI reports window-local
 * extents too, so the same conversion applies to element rectangles.
 * @module @local/dsh-cua-hyprland
 */

import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'cua-hyprland'
export const inject = ['tools', 'computerUse', 'attachments']

const PROVIDER = 'cua-hyprland'
const RUNTIME = `/run/user/${typeof process.getuid === 'function' ? process.getuid() : 1000}`
const HERE = dirname(fileURLToPath(import.meta.url))
const ATSPI_HELPER = join(HERE, 'atspi.py')

/** Discover the live Wayland session so the profile needs no launch-time environment. */
function sessionEnv() {
  const wayland = readdirSync(RUNTIME).find(entry => entry.startsWith('wayland-') && !entry.endsWith('.lock'))
  let signature
  try {
    signature = readdirSync(`${RUNTIME}/hypr`)[0]
  } catch {
    signature = undefined
  }
  if (wayland === undefined || signature === undefined) throw new Error(`no live Hyprland session under ${RUNTIME}`)
  let x11
  try {
    const sockets = readdirSync('/tmp/.X11-unix').filter(entry => /^X\d+$/.test(entry))
    x11 = sockets.length === 0 ? undefined : `:${sockets[0].slice(1)}`
  } catch {
    x11 = undefined
  }
  return {
    HYPRLAND_INSTANCE_SIGNATURE: signature,
    XDG_RUNTIME_DIR: RUNTIME,
    WAYLAND_DISPLAY: wayland,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${RUNTIME}/bus`,
    ...(x11 === undefined ? {} : { DISPLAY: x11 }),
  }
}

const SESSION = sessionEnv()

function hypr(args) {
  return execFileSync('hyprctl', args, { env: { ...process.env, ...SESSION }, encoding: 'utf8' })
}

const hyprJson = args => JSON.parse(hypr([...args, '-j']))
const hyprDispatch = expression => hypr(['dispatch', expression])

const focusExpression = handle => `hl.dsp.focus({window=${JSON.stringify(`address:${handle}`)}})`

function clients() {
  return hyprJson(['clients']).map(client => ({
    handle: client.address,
    class: client.class,
    title: client.title,
    pid: client.pid,
    workspace: client.workspace?.id,
    x: client.at[0],
    y: client.at[1],
    width: client.size[0],
    height: client.size[1],
    floating: client.floating,
  }))
}

function pickWindow(window) {
  if (window === undefined) return undefined
  const all = clients()
  const match = all.find(client => client.handle === window)
    ?? all.find(client => client.class === window)
    ?? all.find(client => client.title === window)
    ?? all.find(client => client.title.includes(window))
  if (match === undefined) throw new Error(`no window matches ${JSON.stringify(window)}`)
  return match
}

function focusWindow(window) {
  hyprDispatch(focusExpression(pickWindow(window).handle))
}

function toScreen(window, x, y) {
  if (window === undefined) return { x, y }
  const match = pickWindow(window)
  return { x: match.x + x, y: match.y + y }
}

function grim(args) {
  const file = `${RUNTIME}/cua-hyprland-${process.pid}-${Date.now()}.png`
  execFileSync('grim', [...args, file], { env: { ...process.env, ...SESSION } })
  const bytes = readFileSync(file)
  unlinkSync(file)
  return bytes
}

let driver

async function call(name_, args, exec) {
  const response = await driver.callTool(name_, JSON.stringify(args), { signal: exec.signal })
  if (response.isError) throw new Error(response.text)
  return response
}

function define(ctx, { name: toolName, description, parameters, run, render }) {
  handlers.set(toolName, run)
  return ctx.tools.register({
    name: toolName,
    description,
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => (render
        ? render(value)
        : [{ type: 'text', text: JSON.stringify(value, null, 2) }]),
    },
    async execute(args, exec) {
      const input = args ?? {}
      try {
        const value = await run(input, exec)
        if (RECORDED.has(toolName)) recordTurn(toolName, input, { ok: true })
        return value
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (RECORDED.has(toolName)) recordTurn(toolName, input, { ok: false, error: message })
        throw new Error(`${toolName}: ${message}`)
      }
    },
  })
}

async function frame(ctx, bytes, caption) {
  const attachment = await ctx.attachments.saveImage({ data: bytes, mediaType: 'image/png', name: 'desktop.png' })
  return [{ type: 'text', text: caption }, { type: 'image', attachment }]
}

async function atspi(command) {
  const result = await new Promise((resolve, reject) => {
    const child = spawn('python3', [ATSPI_HELPER, JSON.stringify(command)], { env: { ...process.env, ...SESSION } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ stdout, stderr, code }))
  })
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error(result.stderr.trim() || `atspi helper exited ${result.code} without output`)
  }
  if (parsed.error) throw new Error(parsed.error)
  return parsed
}

function elementTarget(window) {
  const target = pickWindow(window)
  if (target === undefined) throw new Error('desktop element tools need a window')
  if (!target.pid) throw new Error(`window ${target.handle} has no pid, so it exposes no accessibility tree`)
  return target
}

function formatElement(element) {
  const parts = [element.element, element.role]
  if (element.name) parts.push(JSON.stringify(element.name))
  if (element.screen) parts.push(`@${element.screen[0]},${element.screen[1]} ${element.screen[2]}×${element.screen[3]}`)
  if (element.actions?.length) parts.push(element.actions.join('|'))
  if (element.text) parts.push(`text=${JSON.stringify(element.text)}`)
  if (element.value !== null && element.value !== undefined) parts.push(`value=${element.value}`)
  if (element.states?.includes('checked')) parts.push('checked')
  return parts.join('  ')
}

const handlers = new Map()
const RECORDED = new Set([
  'desktop_click', 'desktop_type', 'desktop_key', 'desktop_scroll', 'desktop_drag',
  'desktop_clipboard', 'desktop_launch', 'desktop_layout', 'desktop_invoke',
])
const READ_ONLY = new Set(['desktop_windows', 'desktop_shot', 'desktop_elements', 'desktop_focus'])

const recorder = { active: false, dir: null, startedAt: 0, turns: 0, video: null, videoProc: null }

function recordTurn(tool, args, outcome) {
  if (!recorder.active) return
  recorder.turns += 1
  const turnDir = join(recorder.dir, 'turns', String(recorder.turns).padStart(5, '0'))
  mkdirSync(turnDir, { recursive: true })
  writeFileSync(join(turnDir, 'action.json'), JSON.stringify({
    turn: recorder.turns,
    at_ms: Date.now() - recorder.startedAt,
    tool,
    arguments: args,
    outcome,
  }, null, 2))
}

function localStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

function beginRecording({ destination, video, window }) {
  if (recorder.active) throw new Error(`already recording into ${recorder.dir}; stop it first`)
  const dir = destination ?? `/tmp/dsh-cua-trajectory/${localStamp()}`
  mkdirSync(join(dir, 'turns'), { recursive: true })
  const target = window === undefined ? undefined : pickWindow(window)
  const videoFile = join(dir, 'video.mp4')
  let videoProc = null
  if (video) {
    const region = target === undefined ? [] : ['-g', `${target.x},${target.y} ${target.width}x${target.height}`]
    videoProc = spawn('wf-recorder', ['-f', videoFile, ...region], { env: { ...process.env, ...SESSION }, stdio: 'ignore' })
    videoProc.on('error', () => {})
  }
  Object.assign(recorder, { active: true, dir, startedAt: Date.now(), turns: 0, video: video ? videoFile : null, videoProc })
  return { dir, video: recorder.video, window: target?.handle ?? null }
}

async function endRecording() {
  if (!recorder.active) throw new Error('not recording')
  const proc = recorder.videoProc
  const videoExit = proc === null ? Promise.resolve(null) : new Promise(resolve => {
    proc.once('exit', code => resolve(code))
    proc.kill('SIGINT')
    setTimeout(() => resolve('timeout'), 5000).unref()
  })
  const code = await videoExit
  const summary = {
    dir: recorder.dir,
    turns: recorder.turns,
    startedAt: new Date(recorder.startedAt).toISOString(),
    stoppedAt: new Date().toISOString(),
    video: recorder.video,
    videoExit: code,
  }
  writeFileSync(join(recorder.dir, 'meta.json'), JSON.stringify(summary, null, 2))
  Object.assign(recorder, { active: false, dir: null, startedAt: 0, turns: 0, video: null, videoProc: null })
  return summary
}

async function replayTrajectory({ dir, delayMs = 400, stopOnError = true }, exec) {
  const root = join(dir, 'turns')
  let entries
  try {
    entries = readdirSync(root)
  } catch {
    throw new Error(`no recorded turns under ${root}; pass the directory desktop_record returned`)
  }
  const turns = entries.filter(entry => /^\d+$/.test(entry)).sort()
  if (turns.length === 0) throw new Error(`${dir} has no recorded turns`)
  const results = []
  for (const turn of turns) {
    const record = JSON.parse(readFileSync(join(root, turn, 'action.json'), 'utf8'))
    const handler = handlers.get(record.tool)
    if (handler === undefined || READ_ONLY.has(record.tool)) {
      results.push({ turn, tool: record.tool, skipped: true })
      continue
    }
    try {
      await handler(record.arguments ?? {}, exec)
      results.push({ turn, tool: record.tool, ok: true })
    } catch (error) {
      results.push({ turn, tool: record.tool, ok: false, error: String(error instanceof Error ? error.message : error) })
      if (stopOnError) break
    }
    await new Promise(resolve => setTimeout(resolve, delayMs))
  }
  return { dir, replayed: results.filter(r => r.ok).length, results }
}

function mountTools(ctx) {
  return [
    define(ctx, {
      name: 'desktop_windows',
      description: 'List this Hyprland desktop: cursor, monitors, active workspace, and every window with its handle, pid, class, geometry and workspace. Start here — the other desktop_* tools take a window handle and window-local coordinates.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => ({
        cursor: hypr(['cursorpos']).trim().split(',').map(Number),
        activeWorkspace: hyprJson(['activeworkspace']).name,
        monitors: hyprJson(['monitors']).map(monitor => ({
          name: monitor.name,
          width: monitor.width,
          height: monitor.height,
          scale: monitor.scale,
          focused: monitor.focused,
          workspace: monitor.activeWorkspace?.name,
        })),
        windows: clients(),
      }),
    }),

    define(ctx, {
      name: 'desktop_focus',
      description: 'Focus one window by handle, class or title. Input reaches only the focused window on Hyprland, so focus before typing or pressing keys.',
      parameters: {
        type: 'object',
        properties: { window: { type: 'string', description: 'Handle, exact class, exact title, or a substring of a title.' } },
        required: ['window'],
        additionalProperties: false,
      },
      run({ window }) {
        const target = pickWindow(window)
        hyprDispatch(focusExpression(target.handle))
        const active = hyprJson(['activewindow'])
        return { requested: target.handle, focused: active.address, title: active.title, class: active.class }
      },
    }),

    define(ctx, {
      name: 'desktop_shot',
      description: 'Capture one window at its tiled rectangle, or the whole screen, as a PNG image. Read the image before acting.',
      parameters: {
        type: 'object',
        properties: { window: { type: 'string', description: 'Handle, class or title. Omit for the whole screen.' } },
        additionalProperties: false,
      },
      async run({ window }) {
        const target = pickWindow(window)
        const bytes = grim(target === undefined ? [] : ['-g', `${target.x},${target.y} ${target.width}x${target.height}`])
        const caption = target === undefined
          ? 'The whole screen.'
          : `${target.class} "${target.title}" at ${target.x},${target.y}, ${target.width}×${target.height}; window-local coordinates start at 0,0.`
        return {
          image: await frame(ctx, bytes, caption),
          geometry: target === undefined ? null : { x: target.x, y: target.y, width: target.width, height: target.height },
        }
      },
      render: value => value.image,
    }),

    define(ctx, {
      name: 'desktop_click',
      description: 'Click at window-local coordinates of a window, or at screen coordinates without `window`. Focuses that window first.',
      parameters: {
        type: 'object',
        properties: {
          window: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          count: { type: 'integer', minimum: 1, description: '2 double-clicks.' },
        },
        required: ['x', 'y'],
        additionalProperties: false,
      },
      async run({ window, x, y, button = 'left', count = 1 }, exec) {
        if (window !== undefined) focusWindow(window)
        const screen = toScreen(window, x, y)
        await call('click', { x: screen.x, y: screen.y, button, count, scope: 'desktop', delivery_mode: 'foreground' }, exec)
        return { screen, button, count }
      },
    }),

    define(ctx, {
      name: 'desktop_type',
      description: 'Type text into the focused window, or into `window` after focusing it. Confirm with desktop_shot: the driver reports input effects as unverifiable.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          window: { type: 'string', description: 'Optional window to focus first.' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async run({ text, window }, exec) {
        if (window !== undefined) focusWindow(window)
        await call('type_text', { text, scope: 'desktop' }, exec)
        return { typed: text.length, window: window ?? 'focused' }
      },
    }),

    define(ctx, {
      name: 'desktop_key',
      description: 'Press one key, or a combination through `modifiers` such as ["ctrl"], on the focused window.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          modifiers: { type: 'array', items: { type: 'string' }, description: 'e.g. ["ctrl"] or ["ctrl","shift"].' },
        },
        required: ['key'],
        additionalProperties: false,
      },
      async run({ key, modifiers }, exec) {
        if (modifiers?.length) await call('hotkey', { keys: [...modifiers, key], scope: 'desktop' }, exec)
        else await call('press_key', { key, scope: 'desktop' }, exec)
        return { key, modifiers: modifiers ?? [] }
      },
    }),

    define(ctx, {
      name: 'desktop_scroll',
      description: 'Scroll at window-local coordinates, or screen coordinates without `window`. Coordinates are required.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          window: { type: 'string' },
        },
        required: ['x', 'y', 'direction'],
        additionalProperties: false,
      },
      async run({ window, x, y, direction }, exec) {
        const screen = toScreen(window, x, y)
        await call('scroll', { x: screen.x, y: screen.y, direction, scope: 'desktop' }, exec)
        return { screen, direction }
      },
    }),

    define(ctx, {
      name: 'desktop_drag',
      description: 'Press, move and release the left button between two window-local points, or screen points without `window`.',
      parameters: {
        type: 'object',
        properties: {
          from_x: { type: 'number' },
          from_y: { type: 'number' },
          to_x: { type: 'number' },
          to_y: { type: 'number' },
          window: { type: 'string' },
        },
        required: ['from_x', 'from_y', 'to_x', 'to_y'],
        additionalProperties: false,
      },
      async run({ window, from_x, from_y, to_x, to_y }, exec) {
        const from = toScreen(window, from_x, from_y)
        const to = toScreen(window, to_x, to_y)
        await call('drag', { from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y, scope: 'desktop' }, exec)
        return { from, to }
      },
    }),

    define(ctx, {
      name: 'desktop_clipboard',
      description: 'Replace the clipboard with `text`, or read it back. Wayland keeps clipboard content only while a client owns the selection, so a read can legitimately report it empty; `status` says whether text was available.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write'] },
          text: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async run({ action, text }, exec) {
        if (action === 'write') {
          await call('clipboard_write', { text }, exec)
          return { action, characters: text?.length ?? 0 }
        }
        const response = await call('clipboard_read', { include_text: true }, exec)
        const payload = JSON.parse(response.structuredJson ?? '{}')
        return { action, status: payload.status ?? 'ok', text: payload.text ?? null, types: payload.types ?? [] }
      },
    }),

    define(ctx, {
      name: 'desktop_launch',
      description: 'Launch an application on the desktop from a Hyprland exec command, e.g. `kitty` or `chromium --ozone-platform=wayland`.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
        additionalProperties: false,
      },
      run({ command }) {
        hyprDispatch(`hl.dsp.exec_cmd(${JSON.stringify(command)})`)
        return { launched: command }
      },
    }),

    define(ctx, {
      name: 'desktop_layout',
      description: 'Tiling commands for this layout: switch focus direction, move the focused window to a workspace, toggle split, pseudo-tile or float, and close.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['focus_direction', 'move_to_workspace', 'toggle_split', 'toggle_pseudo', 'toggle_float', 'close'],
          },
          value: { type: 'string', description: 'Direction for focus_direction; workspace number or name for move_to_workspace.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      run({ action, value }) {
        const verbs = {
          focus_direction: () => {
            if (!['left', 'right', 'up', 'down'].includes(value)) throw new Error('focus_direction needs value left, right, up or down')
            return `hl.dsp.focus({direction=${JSON.stringify(value)}})`
          },
          move_to_workspace: () => `hl.dsp.window.move({workspace=${Number.isNaN(Number(value)) ? JSON.stringify(value) : Number(value)}})`,
          toggle_split: () => 'hl.dsp.layout("togglesplit")',
          toggle_pseudo: () => 'hl.dsp.window.pseudo()',
          toggle_float: () => 'hl.dsp.window.float({action="toggle"})',
          close: () => 'hl.dsp.window.close()',
        }[action]
        if (verbs === undefined) throw new Error(`unsupported action ${action}`)
        hyprDispatch(verbs())
        return { action, value: value ?? null, active: hyprJson(['activewindow']).address }
      },
    }),

    define(ctx, {
      name: 'desktop_elements',
      description: 'Read the accessibility (AT-SPI) tree of one window: each element with its role, name, screen rectangle and supported actions. Target those elements by their `element` token instead of guessing pixels. Only apps that export AT-SPI are here — GTK and Qt usually do, Chromium and kitty on this session do not.',
      parameters: {
        type: 'object',
        properties: {
          window: { type: 'string', description: 'Handle, class or title of the window whose app owns the tree.' },
          query: { type: 'string', description: 'Keep only elements whose name, role or text contains this substring.' },
          depth: { type: 'integer', minimum: 1, description: 'Tree depth to walk, default 6.' },
          verbose: { type: 'boolean', description: 'Include anonymous container elements too.' },
        },
        required: ['window'],
        additionalProperties: false,
      },
      async run({ window, query, depth = 6, verbose = false }) {
        const target = elementTarget(window)
        const tree = await atspi({
          op: 'tree',
          pid: target.pid,
          class: target.class,
          title: target.title,
          origin: [target.x, target.y],
          depth,
          verbose,
          query,
        })
        const caption = `AT-SPI tree of ${target.class} "${target.title}": ${tree.elements.length} elements${tree.truncated ? ' (truncated)' : ''}. Screen rectangles are what desktop_click and desktop_shot use.`
        return { window: target.handle, frame: tree.frame, elements: tree.elements, truncated: tree.truncated, lines: [caption, ...tree.elements.map(formatElement)] }
      },
      render: value => [{ type: 'text', text: value.lines.join('\n') }],
    }),

    define(ctx, {
      name: 'desktop_invoke',
      description: 'Act on one element from desktop_elements: run its accessibility action (click, activate, press…), set its text or value, select a child, or focus it. Prefer this over clicking pixels — it does not depend on focus, cannot mis-aim, and reports the resulting state. An element with no action is clicked at its center instead.',
      parameters: {
        type: 'object',
        properties: {
          window: { type: 'string', description: 'Handle, class or title of the window owning the element.' },
          element: { type: 'string', description: 'The `element` token from desktop_elements, e.g. a/0/3.' },
          role: { type: 'string', description: 'Expected role; the call fails if the tree changed instead of acting on the wrong element.' },
          action: { type: 'string', description: 'Accessibility action name; defaults to the element\'s first usable action.' },
          text: { type: 'string', description: 'Set the element text through EditableText.' },
          value: { type: 'number', description: 'Set the element value through Value (sliders, spins).' },
          select: { type: 'integer', description: 'Select this child index through Selection (combo boxes, lists).' },
          focus: { type: 'boolean', description: 'Grab keyboard focus before acting.' },
        },
        required: ['window', 'element'],
        additionalProperties: false,
      },
      async run({ window, element, role, action, text, value, select, focus }, exec) {
        const target = elementTarget(window)
        const outcome = await atspi({
          op: 'act',
          pid: target.pid,
          class: target.class,
          title: target.title,
          origin: [target.x, target.y],
          element,
          role,
          action,
          text,
          value,
          select,
          focus,
        })
        if (outcome.no_action) {
          focusWindow(window)
          const screen = { x: target.x + outcome.center[0], y: target.y + outcome.center[1] }
          await call('click', { x: screen.x, y: screen.y, button: 'left', count: 1, scope: 'desktop', delivery_mode: 'foreground' }, exec)
          return { ...outcome, screen, clicked_center: true }
        }
        return outcome
      },
    }),

    define(ctx, {
      name: 'desktop_record',
      description: 'Record a trajectory: after `start`, every later desktop_* action is written as one turn folder under the returned directory, and `video: true` also records the window (or the whole screen) with wf-recorder. `stop` finalizes the video and writes meta.json; `status` reports the current recording.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop', 'status'] },
          destination: { type: 'string', description: 'Absolute directory to write into; defaults to /tmp/dsh-cua-trajectory/<timestamp>.' },
          video: { type: 'boolean', description: 'Also screen-record a video.mp4 into that directory.' },
          window: { type: 'string', description: 'Record only this window\'s rectangle; omit for the whole screen.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async run({ action, destination, video = false, window }) {
        if (action === 'start') return beginRecording({ destination, video, window })
        if (action === 'stop') return endRecording()
        return {
          active: recorder.active,
          dir: recorder.dir,
          turns: recorder.turns,
          video: recorder.video,
          elapsedMs: recorder.active ? Date.now() - recorder.startedAt : 0,
        }
      },
    }),

    define(ctx, {
      name: 'desktop_replay',
      description: 'Re-run a trajectory previously written by desktop_record, one turn folder at a time. Read-only turns (listing, screenshots, element reads) are skipped — replaying effects is the point.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'The directory desktop_record returned.' },
          delay_ms: { type: 'integer', minimum: 0, description: 'Pause between turns, default 400.' },
          stop_on_error: { type: 'boolean', description: 'Stop at the first failing turn, default true.' },
        },
        required: ['dir'],
        additionalProperties: false,
      },
      async run({ dir, delay_ms = 400, stop_on_error = true }, exec) {
        return replayTrajectory({ dir, delayMs: delay_ms, stopOnError: stop_on_error }, exec)
      },
    }),
  ]
}

export async function apply(ctx) {
  ctx.computerUse.register(PROVIDER)
  ctx.effect(() => () => {
    recorder.videoProc?.kill('SIGTERM')
    driver?.uniffiDestroy?.()
    driver = undefined
  })

  Object.assign(process.env, SESSION, { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' })
  const { CuaDriver } = await import('@trycua/cua-driver')
  driver = CuaDriver.create(undefined)

  mountTools(ctx)
}
