"""User-defined macro discovery for Adams CMD files.

Provides:
  - MacroParameter   — one parameter in a macro signature
  - MacroDefinition  — command/parameters extracted from a macro file
  - MacroRegistry    — in-memory lookup table for discovered macros
  - parse_macro_file — parse a single file's !USER_ENTERED_COMMAND header
  - scan_macro_globs — resolve glob patterns against a root and return file paths
  - scan_macro_files — build a MacroRegistry from roots + glob patterns
  - scan_macro_paths — legacy wrapper (directory list) kept for compat
  - extract_macros_from_statements — collect macros defined inline via
                                     'macro create' / 'macro read'
  - normalize_command_key — canonical (lower-case, single-spaced) macro key
  - DEFAULT_IGNORE_DIRS — public alias for _DEFAULT_IGNORE_DIRS (used by
                          reference indexer and other modules)
"""

import fnmatch
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterator, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------


@dataclass
class MacroParameter:
    """One parameter in a user-defined macro signature.

    All fields are optional — Adams allows `!$name` with no qualifiers,
    which defaults to a single string value with no default.
    """
    name: str
    type_str: Optional[str] = None      # raw T= qualifier, e.g. "integer", "part", "list(yes,no)"
    default: Optional[str] = None       # constant default value (D= qualifier)
    updated_default: Optional[str] = None  # updated default (UD= qualifier)
    # Numeric range constraints: keys are 'gt','ge','lt','le'
    constraints: Dict[str, str] = field(default_factory=dict)
    count: Optional[str] = None         # C= qualifier value
    docstring: Optional[str] = None     # comment lines immediately after !$param definition


@dataclass
class MacroDefinition:
    """A user-defined macro discovered from a .mac file or inline statement."""
    command: str                                    # e.g. "cdm wear"
    parameters: Dict[str, MacroParameter]           # keyed by lower-case param name
    source_file: str = ""                           # absolute path to defining file
    line: int = 0                                   # 0-based line of !USER_ENTERED_COMMAND
    description: Optional[str] = None              # help string from header or help_string= arg


def normalize_command_key(command_key: str) -> str:
    """Lower-case *command_key* and collapse every whitespace run to one space.

    Adams treats any amount of whitespace between command keywords as a single
    separator (``amachinery gear  tool`` runs the same macro as
    ``amachinery gear tool``), so every macro key is stored and looked up in
    this form.
    """
    return " ".join(command_key.lower().split())


def _compute_min_prefixes(names):
    """Return a dict mapping each name to its minimum unique prefix length.

    The shortest prefix that unambiguously identifies a name among its siblings
    is computed case-insensitively.  If a name is a prefix of another name the
    full-length is required.

    Args:
        names: iterable of sibling parameter names

    Returns:
        dict[str, int] — name → minimum unique prefix length
    """
    lower_names = [n.lower() for n in names]
    result = {}
    for i, name in enumerate(lower_names):
        for prefix_len in range(1, len(name) + 1):
            prefix = name[:prefix_len]
            conflicts = sum(
                1 for j, other in enumerate(lower_names)
                if j != i and other.startswith(prefix)
            )
            if conflicts == 0:
                result[names[i]] = prefix_len
                break
        else:
            result[names[i]] = len(name)
    return result


def resolve_macro_argument_name(macro_def: "MacroDefinition", arg_name: str) -> Optional[str]:
    """Resolve a (possibly abbreviated) argument name against a macro's parameters.

    Uses the same shortest-unique-prefix algorithm as Adams built-in commands:
    a prefix is accepted only when it is unambiguous among all sibling
    parameter names *and* at least as long as the minimum unique prefix for
    the matching parameter.

    Returns the canonical (lower-case) parameter name on success, or ``None``
    when the name is unknown, ambiguous, or shorter than the minimum prefix.
    """
    params = macro_def.parameters          # keyed by lower-case param name
    if not params:
        return None

    arg_lower = arg_name.lower()

    # Exact match takes priority
    if arg_lower in params:
        return arg_lower

    # Compute minimum prefix lengths on the fly from sibling names
    min_prefixes = _compute_min_prefixes(list(params.keys()))

    # Prefix match — must be unambiguous and at least min_prefix chars
    matches = []
    for name in params:
        min_prefix = min_prefixes.get(name, len(name))
        if len(arg_lower) >= min_prefix and name.startswith(arg_lower):
            matches.append(name)

    if len(matches) == 1:
        return matches[0]

    return None


# ---------------------------------------------------------------------------
# Parameter string parsing
# ---------------------------------------------------------------------------

# Matches $name  or  $'name'  or  $name:q1:q2...  or  $'name:q1:q2...'
# Group 1: name (possibly with qualifiers inside quotes)
# Group 2: qualifiers after bare name (outside quotes), may be None
_PARAM_BARE_RE = re.compile(
    r"\$'([^']+)'"          # $'name' or $'name:qualifiers'
    r"|"
    r"\$([A-Za-z][A-Za-z0-9_]*)"  # $name (bare)
    r"((?::[A-Za-z0-9_=.()*,\-+]+)*)",  # optional :q1:q2... after bare name
    re.IGNORECASE,
)

# Matches a comment-style parameter definition line: !$name  or  !$name:qualifiers
# Leading whitespace is stripped before matching.
_COMMENT_PARAM_RE = re.compile(
    r"^!\s*\$'([^']+)'"     # !$'name:qualifiers'
    r"|"
    r"^!\s*\$([A-Za-z][A-Za-z0-9_]*)"  # !$name
    r"((?::[A-Za-z0-9_=.()*,\-+]+)*)",  # optional :q1:q2...
    re.IGNORECASE,
)

_END_OF_PARAMETERS = re.compile(r"^\s*!?\s*END_OF_PARAMETERS\b", re.IGNORECASE)
_USER_ENTERED_COMMAND_RE = re.compile(
    r"^\s*!\s*USER_ENTERED_COMMAND\s+(.+?)\s*$", re.IGNORECASE
)

# Matches !HELP_STRING or !DESCRIPTION lines in macro headers.
# Colon after keyword is optional; at least one space must separate value text.
_HELP_STRING_RE = re.compile(
    r"^\s*!\s*(?:HELP_STRING|DESCRIPTION):?\s+(.+)$",
    re.IGNORECASE,
)

# Header keywords that terminate multi-line help string collection.
_HEADER_KEYWORD_TERM_RE = re.compile(
    r"^\s*!\s*(?:USER_ENTERED_COMMAND|MACRO[\s_]?NAME|HELP_STRING|DESCRIPTION|"
    r"AUTHOR|DATE|CREATE_PANEL|WRAP_IN_UNDO|HELP_FILE)\b",
    re.IGNORECASE,
)

# Horizontal separator comment lines: ! ----- or ! ===== etc.
_SEPARATOR_RE = re.compile(r"^\s*!\s*[-=*]{3,}\s*$")

# Comma-separated quoted string pieces in an Adams argument value.
_QUOTED_PIECES_RE = re.compile(r'"([^"]*)"' + r"|" + r"'([^']*)'")


def _parse_str_value(raw: str) -> Optional[str]:
    """Parse a raw Adams CMD string argument value into plain text.

    Handles single quoted strings (``"text"``) and comma-separated
    multi-part strings (``"Line 1", "Line 2"``), joining parts with
    newlines.  Falls back to bare-stripping for unquoted values.

    Returns ``None`` if the resulting text is blank.
    """
    raw = raw.strip()
    if not raw:
        return None
    parts = []
    for m in _QUOTED_PIECES_RE.finditer(raw):
        # group(1) = double-quoted content, group(2) = single-quoted content
        piece = m.group(1) if m.group(1) is not None else m.group(2)
        parts.append(piece)
    if parts:
        result = "\n".join(parts).strip()
        return result if result else None
    # Fallback: bare unquoted value
    result = raw.strip()
    return result if result else None


def _extract_description(lines: list, start_line: int) -> Optional[str]:
    """Scan header lines starting at *start_line* for a help/description string.

    Looks for a ``!HELP_STRING`` or ``!DESCRIPTION`` line (with optional
    colon) and collects subsequent continuation comment lines until a
    terminator is reached.

    Termination conditions (when collecting continuation lines):
    - Blank line
    - Non-comment line (doesn't start with ``!``)
    - ``!END_OF_PARAMETERS``
    - ``!$param`` (parameter definition)
    - A recognised header keyword line (``!AUTHOR``, ``!CREATE_PANEL``, etc.)
    - A separator line (``! -----``, ``! =====``, etc.)

    Returns the stripped description text, or ``None`` if absent/empty.
    """
    collected: List[str] = []
    in_help = False

    for i in range(start_line, len(lines)):
        stripped = lines[i].strip()

        if not in_help:
            # Stop scanning if we leave the header block entirely
            if _END_OF_PARAMETERS.match(stripped):
                break
            if stripped and not stripped.startswith("!"):
                break
            # Try to match the initial HELP_STRING / DESCRIPTION line
            m = _HELP_STRING_RE.match(stripped)
            if m:
                text = m.group(1).strip()
                if text:
                    collected.append(text)
                in_help = True
        else:
            # Collecting continuation lines
            if not stripped:
                break  # blank line terminates
            if not stripped.startswith("!"):
                break  # non-comment terminates
            if _END_OF_PARAMETERS.match(stripped):
                break
            if re.match(r"^\s*!\s*\$", stripped):
                break  # parameter definition terminates
            if _SEPARATOR_RE.match(stripped):
                break
            if _HEADER_KEYWORD_TERM_RE.match(stripped):
                break
            # Continuation comment line — strip leading ! and whitespace
            cont_text = stripped[1:].strip()
            if cont_text:
                collected.append(cont_text)

    if not collected:
        return None
    result = "\n".join(collected).strip()
    return result if result else None


def _parse_qualifiers(qualifier_str: str) -> MacroParameter:
    """Parse a colon-separated qualifier string into a MacroParameter (name='').

    qualifier_str is everything after the first colon, e.g.
      "t=real:ge=1:d=0"
    All keys are case-insensitive.
    """
    p = MacroParameter(name="")
    if not qualifier_str:
        return p
    # Strip a leading colon if present
    parts = qualifier_str.lstrip(":").split(":")
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if "=" not in part:
            continue
        key, _, val = part.partition("=")
        key = key.strip().lower()
        val = val.strip()
        if key == "t":
            p.type_str = val.lower()
        elif key == "d":
            p.default = val
        elif key == "ud":
            p.updated_default = val
        elif key in ("gt", "ge", "lt", "le"):
            p.constraints[key] = val
        elif key == "c":
            p.count = val
    return p


def _collect_param_docstring(lines: list, start: int) -> Tuple[Optional[str], int]:
    """Collect docstring comment lines starting at *start* (the line after !$param).

    Consumes consecutive ``!``-comment lines that are not:
    - another ``!$param`` definition
    - ``!END_OF_PARAMETERS``
    - a separator line (``! -----``)
    - a recognised header keyword (``!HELP_STRING``, ``!AUTHOR``, etc.)
    - a blank line
    - a non-comment line

    Returns ``(docstring_or_None, next_index)`` where *next_index* is the index
    of the first unconsumed line (so the caller's main loop can resume from there).
    """
    collected: List[str] = []
    i = start
    while i < len(lines):
        stripped = lines[i].strip()
        # Blank or non-comment line — stop
        if not stripped or not stripped.startswith("!"):
            break
        # Another !$param definition — stop (belongs to next param)
        if _COMMENT_PARAM_RE.match(stripped):
            break
        # !END_OF_PARAMETERS — stop
        if _END_OF_PARAMETERS.match(stripped):
            break
        # Separator line (! -----, ! =====, etc.) — stop
        if _SEPARATOR_RE.match(stripped):
            break
        # Recognised header keyword (HELP_STRING, AUTHOR, etc.) — stop
        if _HEADER_KEYWORD_TERM_RE.match(stripped):
            break
        # Plain comment — collect it
        text = stripped[1:].strip()
        if text:
            collected.append(text)
        i += 1

    if not collected:
        return None, i
    result = "\n".join(collected).strip()
    return (result if result else None), i


def _extract_params_from_text(text: str) -> Dict[str, MacroParameter]:
    """Scan *text* for all parameter occurrences and return {name: MacroParameter}.

    Rules (per Adams docs):
    - The FIRST occurrence of a parameter defines it.
    - Qualifiers can only appear on the first occurrence.
    - ``!$name`` in a comment is the canonical way to define parameters.
    - ``$name`` in command text (first occurrence) also works if no comment
      definition precedes it.
    - Stops at ``!END_OF_PARAMETERS`` if present.

    Docstring extraction:
    - Comment lines immediately *after* a ``!$param`` definition line are
      collected as the parameter's docstring.
    - Collection stops at the next ``!$param``, blank line, non-comment line,
      separator, ``!END_OF_PARAMETERS``, or recognised header keyword.
    """
    params: Dict[str, MacroParameter] = {}
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # Stop at !END_OF_PARAMETERS
        if _END_OF_PARAMETERS.match(stripped):
            break

        # Try comment-style definition first: !$name or !$name:qualifiers
        m = _COMMENT_PARAM_RE.match(stripped)
        if m:
            if m.group(1):
                # Quoted form: !$'name:qualifiers' or !$'name'
                inner = m.group(1)
                colon_idx = inner.find(":")
                if colon_idx >= 0:
                    pname = inner[:colon_idx].strip().lower()
                    qual_str = inner[colon_idx:]
                else:
                    pname = inner.strip().lower()
                    qual_str = ""
            else:
                # Bare form: !$name  or  !$name:qualifiers
                pname = m.group(2).lower()
                qual_str = m.group(3) or ""

            if pname and pname not in params:
                p = _parse_qualifiers(qual_str)
                p.name = pname
                # Collect docstring from the lines that follow
                docstring, i = _collect_param_docstring(lines, i + 1)
                p.docstring = docstring
                params[pname] = p
            else:
                i += 1
            continue

        # Scan the whole line for $param occurrences (including inside commands)
        for m in _PARAM_BARE_RE.finditer(line):
            if m.group(1):
                # Quoted: $'name:...' or $'name'
                inner = m.group(1)
                colon_idx = inner.find(":")
                if colon_idx >= 0:
                    pname = inner[:colon_idx].strip().lower()
                    qual_str = inner[colon_idx:]
                else:
                    pname = inner.strip().lower()
                    qual_str = ""
            else:
                pname = m.group(2).lower()
                qual_str = m.group(3) or ""

            # Skip $_self — this is the macro's own database path, not a parameter
            if pname == "_self":
                continue
            if pname and pname not in params:
                p = _parse_qualifiers(qual_str)
                p.name = pname
                # No docstring for bare $param usage in command text
                params[pname] = p

        i += 1

    return params


# ---------------------------------------------------------------------------
# Public parsing API
# ---------------------------------------------------------------------------

def parse_macro_file(text: str, source_file: str = "") -> Optional[MacroDefinition]:
    """Parse *text* for a !USER_ENTERED_COMMAND header and extract parameters.

    Returns a MacroDefinition if a USER_ENTERED_COMMAND is found, else None.

    Scanning behaviour:
    - Stops collecting parameters at !END_OF_PARAMETERS when present.
    - If !END_OF_PARAMETERS is absent, scans the entire file.
    - First occurrence of each parameter wins (qualifiers on later occurrences
      are ignored, per Adams docs).
    - Extracts a description from ``!HELP_STRING`` or ``!DESCRIPTION`` header
      lines (with optional continuation lines) between USER_ENTERED_COMMAND
      and END_OF_PARAMETERS.
    """
    command = None
    command_line = 0
    lines = text.splitlines()

    for i, line in enumerate(lines):
        m = _USER_ENTERED_COMMAND_RE.match(line)
        if m:
            command = normalize_command_key(m.group(1))
            command_line = i
            break

    if command is None:
        return None

    description = _extract_description(lines, command_line + 1)
    parameters = _extract_params_from_text(text)

    return MacroDefinition(
        command=command,
        parameters=parameters,
        source_file=source_file,
        line=command_line,
        description=description,
    )


# ---------------------------------------------------------------------------
# Macro Registry
# ---------------------------------------------------------------------------

class MacroRegistry:
    """In-memory lookup table for user-defined macro commands.

    Commands are stored lower-cased. Lookup uses exact matching only —
    callers should normalise the command key before lookup.
    """

    def __init__(self):
        self._commands: Dict[str, MacroDefinition] = {}
        # Maps absolute path → mtime at last parse, for incremental updates
        self._mtimes: Dict[str, float] = {}

    def register(self, macro_def: MacroDefinition) -> None:
        """Add *macro_def* to the registry.  Later registrations win."""
        self._commands[normalize_command_key(macro_def.command)] = macro_def

    def lookup_command(self, command_key: str) -> Optional[MacroDefinition]:
        """Return the MacroDefinition for *command_key*, or None.

        Matching is exact after lower-casing and collapsing whitespace runs,
        so ``"cdm  wear"`` finds ``"cdm wear"``.  The caller is responsible for
        passing the full command key.
        """
        return self._commands.get(normalize_command_key(command_key))

    def has_command(self, command_key: str) -> bool:
        return normalize_command_key(command_key) in self._commands

    def get_parameters(self, command_key: str) -> Optional[Dict[str, MacroParameter]]:
        macro = self.lookup_command(command_key)
        return macro.parameters if macro else None

    def items(self) -> Iterator[Tuple[str, MacroDefinition]]:
        """Iterate over (command_key, MacroDefinition) pairs."""
        return iter(self._commands.items())

    def needs_refresh(self, path: str) -> bool:
        """Return True if *path* is new or has been modified since last parse."""
        try:
            mtime = os.stat(path).st_mtime
        except OSError:
            return True
        return self._mtimes.get(path) != mtime

    def _record_mtime(self, path: str) -> None:
        """Record the current mtime for *path* after a successful parse."""
        try:
            self._mtimes[path] = os.stat(path).st_mtime
        except OSError:
            pass

    def unregister_by_file(self, path: str) -> None:
        """Remove all registry entries whose source_file matches *path*.

        Uses Path-based comparison so that equivalent paths with different
        separator styles (forward vs backslash on Windows) are treated as equal.
        Also removes the cached mtime so the file will be re-parsed next time
        the workspace scanner encounters it.
        """
        norm = Path(path)
        to_remove = [
            key for key, defn in self._commands.items()
            if Path(defn.source_file) == norm
        ]
        for key in to_remove:
            del self._commands[key]
        # Remove mtime entry under both the original and normalised form
        self._mtimes.pop(path, None)
        self._mtimes.pop(str(norm), None)

    def __len__(self) -> int:
        return len(self._commands)


# ---------------------------------------------------------------------------
# Workspace scanner
# ---------------------------------------------------------------------------

# Directories that are never interesting for macro scanning.
# Also exported as DEFAULT_IGNORE_DIRS for use by other modules (e.g. the
# reference indexer) that need the same skip-list without importing a private name.
_DEFAULT_IGNORE_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv",
    ".tox", "build", "dist", ".hg", ".svn",
}
DEFAULT_IGNORE_DIRS = _DEFAULT_IGNORE_DIRS  # public alias

# Default glob patterns for macro file discovery (relative to a workspace root)
DEFAULT_MACRO_PATTERNS = ["**/*.mac"]

# pathlib matches glob patterns case-insensitively on Windows; mirror that.
_GLOB_FLAGS = re.IGNORECASE if os.path.normcase("A") == "a" else 0
_GLOB_MAGIC_RE = re.compile(r"[*?\[]")


def glob_segment_to_regex(segment: str):
    """Compile one path *segment* of a glob pattern (``*``, ``?``, ``[...]``) to a regex.

    A segment never contains a separator, so fnmatch's translation is exactly
    pathlib's per-segment semantics (``*`` also matches a leading dot).  Matching
    is case-insensitive on Windows, like pathlib.
    """
    return re.compile(fnmatch.translate(segment), _GLOB_FLAGS)


def _glob_regexes(pattern: str):
    """Split *pattern* into segments ('**' collapsed) and their compiled regexes."""
    raw = pattern.replace("\\", "/") if os.sep == "\\" else pattern
    segs: List[str] = []
    for s in raw.split("/"):
        if s in ("", "."):
            continue
        if not (s == "**" and segs and segs[-1] == "**"):
            segs.append(s)
    return segs, [None if s == "**" else glob_segment_to_regex(s) for s in segs]


def _match_segments(parts, regexes) -> bool:
    """Match path *parts* against segment *regexes* (None = '**', zero or more parts).

    Same state machine as iter_glob_files: folders advance the states, and the
    file (last part) matches when a state at the final segment accepts it (a
    trailing '**' accepts any file, as in Python 3.13+ pathlib).
    """
    n = len(regexes)

    def closure(states):
        out = set()
        for i in states:
            out.add(i)
            while i < n and regexes[i] is None:
                i += 1
                out.add(i)
        return out

    states = {0}
    for part in parts[:-1]:
        nxt = set()
        for i in closure(states):
            if i >= n:
                continue
            if regexes[i] is None:
                nxt.add(i)
            elif i < n - 1 and regexes[i].match(part):
                nxt.add(i + 1)
        if not nxt:
            return False
        states = nxt
    fname = parts[-1]
    return any(
        i == n - 1 and (regexes[i] is None or regexes[i].match(fname))
        for i in closure(states)
    )


def glob_match(rel_path: str, pattern: str) -> bool:
    """True if the root-relative file path *rel_path* matches the glob *pattern*.

    Same pathlib semantics as :func:`iter_glob_files` (``**`` matches zero or
    more folders, so ``**/*.mac`` matches a root-level ``a.mac``; ``*`` matches
    hidden names; case-insensitive on Windows). Use this, not ``fnmatch``,
    whenever a single file must be tested against a scan pattern.
    """
    norm = pattern.replace("\\", "/") if os.sep == "\\" else pattern
    if not norm or norm.endswith("/"):
        return False
    rel = rel_path.replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts:
        return False
    _segs, regexes = _glob_regexes(norm)
    if not regexes:
        return False
    return _match_segments(parts, regexes)


def is_pruned_dir(name: str, rel_dir: str, prune_patterns) -> bool:
    """True if the scanners must not descend into the folder *rel_dir* (root-relative,
    forward slashes, no trailing slash) whose last component is *name*.

    A folder is pruned when *name* is in DEFAULT_IGNORE_DIRS, or when an ignore
    pattern ending in ``*`` matches ``"<rel_dir>/"``.  Only trailing-``*`` patterns
    prune: for those, matching ``"<rel_dir>/"`` implies matching every
    ``"<rel_dir>/<anything>"`` (fnmatch's ``*`` also matches ``/``), so pruning
    never drops a file the ignore post-filter would keep.  Callers pass the
    patterns in the same form their post-filter uses.
    """
    if name in _DEFAULT_IGNORE_DIRS:
        return True
    return any(p.endswith("*") and fnmatch.fnmatch(rel_dir + "/", p) for p in prune_patterns)


def iter_glob_files(root: str, pattern: str, prune_patterns=()) -> Iterator[Path]:
    """Yield files under *root* matching the pathlib-style glob *pattern*, pruning as it walks.

    Equivalent to ``(p for p in Path(root).glob(pattern) if p.is_file())`` but built
    on ``os.walk`` so folders covered by :func:`is_pruned_dir` are never entered
    (``Path.glob('**/...')`` walks everything and can only be filtered afterwards).
    Semantics follow pathlib: ``**`` matches zero or more folders (so ``**/*.mac``
    matches a root-level ``a.mac``), ``*`` matches hidden names, matching is
    case-insensitive on Windows, a trailing ``**`` matches files as on Python
    3.13+, and a leading run of literal segments (``macros/*.mac``) is resolved
    directly so non-recursive patterns stay cheap.
    Absolute or ``..`` patterns are delegated to ``Path.glob`` unchanged.
    """
    root_path = Path(root)
    norm = pattern.replace("\\", "/") if os.sep == "\\" else pattern
    raw = norm.split("/")
    segs = [s for s in raw if s not in ("", ".")]
    if norm.endswith("/"):
        return  # a trailing separator selects folders only (pathlib), never files
    if not segs or norm.startswith("/") or ".." in segs or Path(norm).is_absolute():
        for p in root_path.glob(pattern):
            if p.is_file():
                yield p
        return
    # Collapse runs of '**' (equivalent to one) and resolve the literal prefix.
    collapsed: List[str] = []
    for s in segs:
        if not (s == "**" and collapsed and collapsed[-1] == "**"):
            collapsed.append(s)
    segs = collapsed
    prefix: List[str] = []
    while len(segs) > 1 and not _GLOB_MAGIC_RE.search(segs[0]):
        prefix.append(segs.pop(0))
    start = root_path.joinpath(*prefix) if prefix else root_path
    if not start.is_dir():
        return
    n = len(segs)
    regexes = [None if s == "**" else glob_segment_to_regex(s) for s in segs]

    def closure(states):
        out = set()
        for i in states:
            out.add(i)
            while i < n and segs[i] == "**":
                i += 1
                out.add(i)
        return out

    prefix_rel = "/".join(prefix)
    states_by_dir = {os.path.normcase(str(start)): {0}}
    for dirpath, dirnames, filenames in os.walk(start):
        states = closure(states_by_dir.pop(os.path.normcase(dirpath), ()))
        for fname in filenames:
            for i in states:
                if i == n - 1 and (regexes[i] is None or regexes[i].match(fname)):
                    yield Path(dirpath) / fname
                    break
        rel_base = os.path.relpath(dirpath, start).replace("\\", "/")
        rel_base = prefix_rel if rel_base == "." else (
            (prefix_rel + "/" if prefix_rel else "") + rel_base)
        keep = []
        for d in dirnames:
            nxt = set()
            for i in states:
                if i >= n:
                    continue
                if regexes[i] is None:
                    nxt.add(i)          # '**' consumes this folder and stays active
                elif i < n - 1 and regexes[i].match(d):
                    nxt.add(i + 1)
            if not nxt:
                continue
            rel_dir = (rel_base + "/" if rel_base else "") + d
            if is_pruned_dir(d, rel_dir, prune_patterns):
                continue
            keep.append(d)
            states_by_dir[os.path.normcase(os.path.join(dirpath, d))] = nxt
        dirnames[:] = keep


def scan_macro_globs(
    root: str,
    patterns: Optional[List[str]] = None,
    ignore_patterns: Optional[List[str]] = None,
) -> List[Path]:
    """Resolve *patterns* against *root* and return matching file paths.

    Args:
        root:            Root directory against which patterns are resolved.
        patterns:        Glob patterns (default: [``**/*.mac``]).  Each pattern
                         is passed to ``Path.glob()``.  Non-recursive patterns
                         like ``macros/*`` avoid a full tree walk.
        ignore_patterns: User-supplied glob patterns (matched against relative
                         paths) to exclude beyond the built-in ignored dirs.
    """
    if patterns is None:
        patterns = DEFAULT_MACRO_PATTERNS
    ignore_patterns = list(ignore_patterns or [])
    root_path = Path(root)
    if not root_path.is_dir():
        return []

    seen: set = set()
    results: List[Path] = []

    for pattern in patterns:
        for abs_path in iter_glob_files(root, pattern, prune_patterns=ignore_patterns):
            if abs_path in seen:
                continue

            # Compute relative path for ignore matching
            try:
                rel = abs_path.relative_to(root_path).as_posix()
            except ValueError:
                rel = abs_path.as_posix()

            # Skip default ignored directories (any path component check)
            if any(part in _DEFAULT_IGNORE_DIRS for part in Path(rel).parts[:-1]):
                continue

            # Apply user-supplied ignore patterns
            if any(fnmatch.fnmatch(rel, pat) for pat in ignore_patterns):
                continue

            seen.add(abs_path)
            results.append(abs_path)

    return results


def scan_macro_files(
    roots: List[str],
    patterns: Optional[List[str]] = None,
    ignore_patterns: Optional[List[str]] = None,
    registry: Optional[MacroRegistry] = None,
) -> MacroRegistry:
    """Scan each root in *roots* using *patterns* and return a MacroRegistry.

    If *registry* is supplied, it is updated in-place (incremental scan).
    Files whose mtime has not changed since the last parse are skipped.

    Args:
        roots:           List of root directories to scan.
        patterns:        Glob patterns (default: [``**/*.mac``]).
        ignore_patterns: Glob patterns to exclude.
        registry:        Existing registry for incremental updates (optional).
    """
    if registry is None:
        registry = MacroRegistry()

    for root in roots:
        for abs_path in scan_macro_globs(root, patterns=patterns, ignore_patterns=ignore_patterns):
            path_str = str(abs_path)
            if not registry.needs_refresh(path_str):
                continue
            try:
                text = abs_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            macro_def = parse_macro_file(text, source_file=path_str)
            if macro_def is not None:
                registry.register(macro_def)
            # Record mtime even for files with no USER_ENTERED_COMMAND so we
            # don't re-read them on subsequent incremental scans.
            registry._record_mtime(path_str)

    return registry


# ---------------------------------------------------------------------------
# Legacy alias — kept for backward compatibility with existing callers
# ---------------------------------------------------------------------------

def scan_macro_paths(
    paths: List[str],
    ignore_patterns: Optional[List[str]] = None,
    extensions: Optional[List[str]] = None,  # retained for compat, ignored
) -> MacroRegistry:
    """Backward-compatible wrapper around scan_macro_files.

    *extensions* is accepted but ignored — use glob patterns instead.
    """
    return scan_macro_files(paths, patterns=DEFAULT_MACRO_PATTERNS, ignore_patterns=ignore_patterns)


# ---------------------------------------------------------------------------
# In-file macro extraction (from 'macro create' / 'macro read' statements)
# ---------------------------------------------------------------------------

def extract_macros_from_statements(
    statements,
    schema,
    source_file: str = "",
) -> List[MacroDefinition]:
    """Walk *statements* and collect MacroDefinitions from macro create/read.

    Handles two cases:
    1. ``macro create macro_name=foo user_entered_command="my cmd" ...``
    2. ``macro read   macro_name=bar user_entered_command="other cmd" ...``

    If ``user_entered_command`` is absent, the macro_name itself becomes the
    callable command (single-token, no spaces).

    Args:
        statements:  Parsed statements from parser.parse().
        schema:      Schema object used to resolve abbreviated argument names.
        source_file: Absolute path of the file being parsed.  When provided,
                     MacroDefinition.source_file is populated so that
                     go-to-definition can return a proper file URI.
    """
    results: List[MacroDefinition] = []
    _MACRO_CMDS = {"macro create", "macro read"}

    for stmt in statements:
        if stmt.is_comment or stmt.is_blank or stmt.is_control_flow:
            continue

        cmd_key = (stmt.resolved_command_key or stmt.command_key or "").lower()
        if cmd_key not in _MACRO_CMDS:
            continue

        arg_map = {a.name.lower(): a.value for a in stmt.arguments}

        # Resolve abbreviated argument names using schema if available
        if schema:
            resolved_map = {}
            for aname, aval in arg_map.items():
                canonical = schema.resolve_argument_name(cmd_key, aname)
                resolved_map[canonical or aname] = aval
            arg_map = resolved_map

        macro_name = arg_map.get("macro_name", "").strip().strip('"').strip("'")
        user_cmd = arg_map.get("user_entered_command", "").strip().strip('"').strip("'")
        raw_help = arg_map.get("help_string", "").strip()
        description = _parse_str_value(raw_help) if raw_help else None

        command = user_cmd if user_cmd else macro_name
        if not command:
            continue

        results.append(MacroDefinition(
            command=normalize_command_key(command),
            parameters={},          # inline macro create doesn't expose parameters
            source_file=source_file,
            line=stmt.line_start,
            description=description,
        ))

    return results
