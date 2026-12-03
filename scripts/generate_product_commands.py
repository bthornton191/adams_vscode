#!/usr/bin/env python3
"""Generate product_commands.json from the Adams source tree.

Adams products (Adams Car, Adams Machinery, Gear AT, Bearing AT, ...) add
commands to Adams View through macros: either a macro file whose header holds
``!USER_ENTERED_COMMAND <words>``, or a loader statement
``macro read ... file_name=... user_entered_command="<words>"``. To users these
commands behave like native Adams View commands, so the linter ships them as a
second, product layer of the command schema (see ``Schema`` in
``adams_cmd_lsp/schema.py``).

Usage:
    python scripts/generate_product_commands.py \\
        --adams-source "../Adams/source" \\
        --output "adams-cmd-lsp/adams_cmd_lsp/data/product_commands.json"

What is written per command: the command keywords, the user-facing product
name, and each parameter's name, type qualifier and default (what the Adams
Command Navigator shows any user). Macro bodies, comments, help text, source
folder names and paths are NOT written.

Commands that already exist in the core schema (command_schema.json) are
skipped: the core definition wins.
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_REPO / "adams-cmd-lsp"))

from adams_cmd_lsp.macros import (  # noqa: E402
    _compute_min_prefixes as compute_min_prefixes,
    _extract_params_from_text,
    normalize_command_key,
    parse_macro_file,
)
from adams_cmd_lsp.parser import parse  # noqa: E402
from adams_cmd_lsp.schema import Schema  # noqa: E402

# Source folder -> user-facing product name.  The folder name is never written
# to the data file: some folders are internal codenames.  Unmapped folders
# fall back to "Adams View".
_PRODUCT_NAMES = {
    "acar": "Adams Car",
    "acoustics": "Adams Acoustics",
    "adrill": "Adams Drill",
    "adriveline": "Adams Driveline",
    "aevhybrid": "Adams Car EV/Hybrid",
    "amachinery": "Adams Machinery",
    "amech": "Adams Mechatronics",
    "aride": "Adams Car Ride",
    "asimmgr": "Adams Simulation Manager",
    "atire": "Adams Tire",
    "atrike": "Adams Car Trike",
    "atruck": "Adams Car Truck",
    "axlsx": "Adams View Excel",
    "bearing_at": "Adams Bearing AT",
    "carat": "Adams Car",
    "controls": "Adams Controls",
    "cosim": "Adams Co-Simulation",
    "dur": "Adams Durability",
    "emag_at": "Adams eMag AT",
    "gear_at": "Adams Gear AT",
    "smartdriver": "Adams SmartDriver",
    "vibration": "Adams Vibration",
}


def _product_name(folder):
    return _PRODUCT_NAMES.get(folder, "Adams View")


# Folder names never scanned: example models, test fixtures and developer tools
# are not part of the shipped products.
_SKIP_DIRS = {
    ".git", "examples", "example", "test", "tests", "headless_adams_test",
    "adams_docs", "node_modules", "__pycache__",
}
_SKIP_DIR_PREFIXES = ("devtools",)

# A command keyword: Adams keywords are identifiers.
_KEYWORD_RE = re.compile(r"^[a-z][a-z0-9_]*$")

# Last quoted .cmd/.mac path fragment in a file_name= value.
_FILE_LITERAL_RE = re.compile(r"[\"']([^\"']*\.(?:cmd|mac))[\"']", re.IGNORECASE)

# Macro type qualifier -> schema argument type.  Anything not listed maps to
# "unknown" (no type checks), which covers database object types: the linter
# can't reliably know an object's type from a macro qualifier.
_REAL_TYPES = {
    "real", "length", "mass", "time", "force", "velocity", "acceleration",
    "angular_vel", "angular_accel", "stiffness", "damping", "torque",
    "pressure", "inertia", "density", "area", "volume", "angle",
}
_LIST_RE = re.compile(r"^list\((.*)\)$", re.IGNORECASE)


def _arg_def(param):
    """Map a MacroParameter to a schema argument definition."""
    t = (param.type_str or "").strip().lower()
    arg = {}
    m = _LIST_RE.match(t)
    if not t or t == "string":
        arg["type"] = "string"
    elif t == "integer":
        arg["type"] = "integer"
    elif t in _REAL_TYPES:
        arg["type"] = "real"
    elif t.startswith("file") or t.startswith("directory"):
        arg["type"] = "string"
    elif t in ("location", "orientation", "function"):
        arg["type"] = t
    elif m:
        values = [v.strip() for v in m.group(1).split(",") if v.strip()]
        arg["type"] = "string"
        if values:
            arg["enum_values"] = values
    else:
        # Database object types (model, part, variable, ...): no type checks.
        arg["type"] = "unknown"
    if param.type_str:
        arg["macro_type"] = param.type_str
    default = param.default if param.default is not None else param.updated_default
    if default is not None:
        arg["default"] = default
    # "required" is left out (= not required): a macro parameter without a
    # default is required by Adams, except database objects, which default to
    # the current object, and the qualifier alone can't tell them apart.
    return arg


def _walk(source_root):
    """Yield (abs_path, rel_posix) for every .cmd/.mac file to scan."""
    for dirpath, dirnames, filenames in os.walk(source_root):
        dirnames[:] = sorted(
            d for d in dirnames
            if d.lower() not in _SKIP_DIRS and not d.lower().startswith(_SKIP_DIR_PREFIXES)
        )
        for name in sorted(filenames):
            if name.lower().endswith((".cmd", ".mac")):
                abs_path = os.path.join(dirpath, name)
                rel = Path(abs_path).relative_to(source_root).as_posix()
                yield abs_path, rel


def _read(path):
    with open(path, "rb") as f:
        return f.read().decode("utf-8", errors="replace")


def _valid_key(key):
    return bool(key) and all(_KEYWORD_RE.match(t) for t in key.split())


def _literal(value):
    """Return the plain string of a quoted literal value, or None if dynamic."""
    v = value.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        inner = v[1:-1]
        if "$" in inner or "(" in inner or '"' in inner:
            return None
        return inner
    return None


def _resolve_target(file_value, by_suffix):
    """Find the source file a macro read's file_name= points at (by path suffix)."""
    m = list(_FILE_LITERAL_RE.finditer(file_value))
    if not m:
        return None
    frag = m[-1].group(1).replace("\\", "/").strip("/").lower()
    if not frag:
        return None
    candidates = by_suffix.get(frag.rsplit("/", 1)[-1], [])
    matches = [c for c in candidates if c[1].lower().endswith(frag)]
    if len(matches) == 1:
        return matches[0][0]
    return None


def generate(source_root, schema):
    files = list(_walk(source_root))
    by_name = {}
    for abs_path, rel in files:
        by_name.setdefault(rel.rsplit("/", 1)[-1].lower(), []).append((abs_path, rel))

    found = {}   # key -> {"product": str, "params": {name: MacroParameter}}
    stats = {"files": len(files), "headers": 0, "loader": 0, "loader_resolved": 0,
             "rejected_keys": 0, "core_collisions": 0}

    def add(key, product, params):
        key = normalize_command_key(key)
        if not _valid_key(key):
            stats["rejected_keys"] += 1
            return
        if schema.has_command(key):
            stats["core_collisions"] += 1
            return
        entry = found.setdefault(key, {"product": product, "params": {}})
        for name, p in (params or {}).items():
            entry["params"].setdefault(name, p)

    for abs_path, rel in files:
        text = _read(abs_path)
        product = rel.split("/", 1)[0]

        mdef = parse_macro_file(text, source_file=rel)
        if mdef is not None:
            stats["headers"] += 1
            add(mdef.command, product, mdef.parameters)

        if "user_entered_command" not in text.lower():
            continue
        for stmt in parse(text):
            if stmt.is_comment or stmt.is_blank or stmt.is_control_flow or not stmt.command_key:
                continue
            resolved, _ = schema.resolve_command_key(stmt.command_key.split())
            if resolved not in ("macro read", "macro create"):
                continue
            args = {}
            for a in stmt.arguments:
                canonical = schema.resolve_argument_name(resolved, a.name) or a.name
                args[canonical] = a.value
            uec = args.get("user_entered_command")
            key = _literal(uec) if uec else None
            if not key:
                continue
            stats["loader"] += 1
            params = {}
            if resolved == "macro read" and "file_name" in args:
                target = _resolve_target(args["file_name"], by_name)
                if target:
                    stats["loader_resolved"] += 1
                    params = _extract_params_from_text(_read(target))
            add(key, product, params)

    commands = {}
    for key in sorted(found):
        entry = found[key]
        arg_defs = {name: _arg_def(p) for name, p in sorted(entry["params"].items())}
        if arg_defs:
            for name, n in compute_min_prefixes(list(arg_defs)).items():
                arg_defs[name]["min_prefix"] = n
        commands[key] = {"product": _product_name(entry["product"]), "args": arg_defs}
    return commands, stats


def _dump(commands):
    """Serialise with one command per line: compact, but diffs stay readable."""
    header = [
        "Generated by scripts/generate_product_commands.py from the Adams source tree.",
        "Commands added to Adams View by Adams products (Car, Machinery, Gear AT, ...).",
        "Do not edit by hand: re-run the generator.",
    ]
    lines = ["{", f' "_comment": {json.dumps(header, ensure_ascii=False)},', ' "commands": {']
    items = [
        f"  {json.dumps(k, ensure_ascii=False)}: {json.dumps(v, ensure_ascii=False, separators=(',', ':'))}"
        for k, v in commands.items()
    ]
    lines.append(",\n".join(items))
    lines.append(" }")
    lines.append("}")
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--adams-source", required=True, help="Path to the Adams source tree (the 'source' folder)")
    ap.add_argument("--output", default=str(_REPO / "adams-cmd-lsp/adams_cmd_lsp/data/product_commands.json"))
    ap.add_argument("--schema", default=None, help="Core command_schema.json (default: bundled)")
    args = ap.parse_args()

    schema = Schema.load(args.schema, product_path=False)
    commands, stats = generate(Path(args.adams_source).resolve(), schema)

    products = {}
    for c in commands.values():
        products[c["product"]] = products.get(c["product"], 0) + 1

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(_dump(commands))
    json.loads(out_path.read_text(encoding="utf-8"))  # sanity check: valid JSON

    print(f"Scanned {stats['files']} files: {stats['headers']} macro headers, "
          f"{stats['loader']} loader statements ({stats['loader_resolved']} targets resolved).")
    print(f"Skipped: {stats['core_collisions']} core-command collisions, {stats['rejected_keys']} invalid keys.")
    print(f"Wrote {len(commands)} commands to {out_path} ({out_path.stat().st_size // 1024} KB).")
    for p, n in sorted(products.items(), key=lambda kv: -kv[1]):
        print(f"  {p:28s} {n}")


if __name__ == "__main__":
    main()
