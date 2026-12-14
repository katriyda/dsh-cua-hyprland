#!/usr/bin/env python3
"""AT-SPI bridge for the cua-hyprland plugin.

Reads one JSON command on argv[1] and prints one JSON result on stdout.
Commands:
  {"op":"tree","pid":N,"class":"","title":"","depth":6,"verbose":false,"query":""}
  {"op":"act","pid":N,"class":"","title":"","element":"a/0/1","role":"button",
   "name":"Press me","action":"click","text":"...","value":N,"select":N,"focus":true}
"""

import json
import sys
import warnings

import gi

warnings.simplefilter("ignore")

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

INTERESTING_ROLES = {
    "frame", "dialog", "alert", "window", "menu bar", "menu", "menu item",
    "tool bar", "status bar", "tab", "page tab list", "table", "tree",
    "tree table", "list", "list box", "scroll pane", "text", "entry",
    "password text", "button", "toggle button", "check box", "radio button",
    "combo box", "slider", "spin button", "label", "link", "image",
    "progress bar", "document frame", "internal frame", "canvas",
}
ACTION_PREFERENCE = ("click", "activate", "press", "toggle", "open", "select")

PREVIEW = 80


def accessible_id(node):
    try:
        return node.get_process_id()
    except Exception:
        return -1


def role_of(node):
    try:
        return node.get_role_name()
    except Exception:
        return "?"


def name_of(node):
    for getter in ("get_name", "get_description"):
        try:
            value = getattr(node, getter)()
            if value:
                return value
        except Exception:
            continue
    return ""


def frames_of(node):
    out = []
    for i in range(min(node.get_child_count(), 64)):
        child = node.get_child_at_index(i)
        if child is not None and role_of(child) == "frame":
            out.append(child)
    return out


def find_app(cmd):
    pid = cmd.get("pid")
    desktop = Atspi.get_desktop(0)
    candidates = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        candidates.append(app)
        if pid is not None and accessible_id(app) == pid:
            return app
    klass = (cmd.get("class") or "").strip().lower()
    for app in candidates:
        if name_of(app).strip().lower() == klass and klass:
            return app
    title = (cmd.get("title") or "").strip()
    for app in candidates:
        for frame in frames_of(app):
            if title and name_of(frame) == title:
                return app
    return None


def find_frame(app, cmd):
    frames = frames_of(app)
    if not frames:
        return app
    title = (cmd.get("title") or "").strip()
    for frame in frames:
        if title and name_of(frame) == title:
            return frame
    for frame in frames:
        states = frame.get_state_set()
        if states.contains(Atspi.StateType.SHOWING) and states.contains(Atspi.StateType.VISIBLE):
            return frame
    return frames[0]


def extents(node):
    try:
        box = node.get_extents(Atspi.CoordType.WINDOW)
        if box.width <= 0 or box.height <= 0:
            box = node.get_extents(Atspi.CoordType.SCREEN)
        return [box.x, box.y, box.width, box.height]
    except Exception:
        return None


def actions_of(node):
    iface = node.get_action_iface()
    if iface is None:
        return []
    out = []
    for i in range(iface.get_n_actions()):
        try:
            label = iface.get_action_name(i) or f"action-{i}"
        except Exception:
            label = f"action-{i}"
        out.append(label)
    return out


def text_of(node):
    iface = node.get_text_iface()
    if iface is None:
        return None
    try:
        count = node.get_character_count()
        if count <= 0:
            return None
        return Atspi.Text.get_text(node, 0, min(count, PREVIEW))
    except Exception:
        return None


def value_of(node):
    iface = node.get_value_iface()
    if iface is None:
        return None
    try:
        return iface.get_current_value()
    except Exception:
        return None


def states_of(node):
    try:
        state = node.get_state_set()
    except Exception:
        return []
    flags = []
    for label in ("ENABLED", "SENSITIVE", "FOCUSABLE", "FOCUSED", "CHECKED", "SHOWING"):
        try:
            if state.contains(getattr(Atspi.StateType, label)):
                flags.append(label.lower())
        except Exception:
            pass
    return flags


def describe(node, path, frame_origin, window_origin):
    local = extents(node)
    if local is None:
        rect = None
        screen = None
    else:
        rect = local
        screen = [
            window_origin[0] + local[0] - frame_origin[0],
            window_origin[1] + local[1] - frame_origin[1],
            local[2],
            local[3],
        ]
    return {
        "element": path,
        "role": role_of(node),
        "name": name_of(node),
        "local": rect,
        "screen": screen,
        "actions": actions_of(node),
        "text": text_of(node),
        "value": value_of(node),
        "states": states_of(node),
    }


def keep(entry, verbose):
    if verbose:
        return True
    if entry["actions"] or entry["text"] or entry["value"] is not None:
        return True
    if entry["name"]:
        return True
    return entry["role"] in INTERESTING_ROLES


def walk(node, path, depth, cfg, frame_origin, window_origin, out):
    if len(out["elements"]) >= cfg["max"]:
        return
    entry = describe(node, path, frame_origin, window_origin)
    matched = cfg["query"] in " ".join(
        str(part or "") for part in (entry["name"], entry["role"], entry["text"], entry["value"])
    ).lower()
    if keep(entry, cfg["verbose"]) and (not cfg["query"] or matched):
        out["elements"].append(entry)
    if depth >= cfg["depth"]:
        return
    for i in range(min(node.get_child_count(), 64)):
        child = node.get_child_at_index(i)
        if child is None:
            continue
        walk(child, f"{path}/{i}", depth + 1, cfg, frame_origin, window_origin, out)


def resolve(root, element):
    segments = element.split("/")
    node = root
    for segment in segments[1:]:
        index = int(segment)
        node = node.get_child_at_index(index) if node is not None else None
        if node is None:
            raise ValueError(f"element path {element} no longer exists")
    return node


def do_tree(cmd):
    app = find_app(cmd)
    if app is None:
        raise ValueError("no AT-SPI application for this window's pid (the app does not export accessibility)")
    frame = find_frame(app, cmd)
    window_origin = cmd.get("origin") or [0, 0]
    frame_local = extents(frame)
    frame_origin = [frame_local[0], frame_local[1]] if frame_local else [0, 0]
    cfg = {
        "depth": int(cmd.get("depth") or 6),
        "max": int(cmd.get("max") or 120),
        "verbose": bool(cmd.get("verbose")),
        "query": (cmd.get("query") or "").strip().lower(),
    }
    out = {"app": name_of(app), "frame": name_of(frame), "frame_origin": frame_origin, "elements": []}
    walk(frame, "a", 0, cfg, frame_origin, window_origin, out)
    out["truncated"] = len(out["elements"]) >= cfg["max"]
    return out


def do_act(cmd):
    app = find_app(cmd)
    if app is None:
        raise ValueError("no AT-SPI application for this window's pid (the app does not export accessibility)")
    frame = find_frame(app, cmd)
    node = resolve(frame, cmd["element"])
    role = role_of(node)
    if cmd.get("role") and cmd["role"] != role:
        raise ValueError(f"element is now a {role}, re-read it with desktop_elements")
    result = {"element": cmd["element"], "role": role, "name": name_of(node), "did": []}

    if cmd.get("focus"):
        try:
            node.get_component_iface().grab_focus()
            result["did"].append("focus")
        except Exception as error:
            result["focus_error"] = str(error)

    if cmd.get("value") is not None:
        iface = node.get_value_iface()
        if iface is None:
            raise ValueError(f"{role} has no Value interface")
        iface.set_current_value(float(cmd["value"]))
        result["did"].append("value")
        result["value"] = value_of(node)

    if cmd.get("text") is not None:
        iface = node.get_editable_text_iface()
        if iface is None:
            raise ValueError(f"{role} has no EditableText interface")
        iface.set_text_contents(cmd["text"])
        result["did"].append("text")
        result["text"] = text_of(node)

    if cmd.get("select") is not None:
        iface = node.get_selection_iface()
        if iface is None:
            raise ValueError(f"{role} has no Selection interface")
        ok = iface.select_child(int(cmd["select"]))
        result["did"].append("select")
        result["selected_ok"] = bool(ok)

    wanted = cmd.get("action")
    if wanted is not None or not result["did"]:
        iface = node.get_action_iface()
        names = actions_of(node)
        if iface is None or not names:
            local = extents(node)
            if local is None:
                raise ValueError(f"{role} exposes no action and no geometry")
            result["no_action"] = True
            result["center"] = [local[0] + local[2] // 2, local[1] + local[3] // 2]
        else:
            if wanted is None:
                wanted = next((n for n in ACTION_PREFERENCE if n in names), names[0])
            if wanted not in names:
                raise ValueError(f"{role} actions are {names}, not {wanted}")
            index = names.index(wanted)
            ok = iface.do_action(index)
            result["did"].append(f"action:{wanted}")
            result["action_ok"] = bool(ok)

    result["states"] = states_of(node)
    result["text_after"] = text_of(node)
    result["value_after"] = value_of(node)
    return result


def main():
    command = json.loads(sys.argv[1])
    handler = {"tree": do_tree, "act": do_act}[command["op"]]
    try:
        print(json.dumps(handler(command)))
    except Exception as error:
        print(json.dumps({"error": str(error)}))
        sys.exit(1)


main()
