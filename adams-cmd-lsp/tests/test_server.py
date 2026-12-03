"""Tests for adams_cmd_lsp.server module.

These tests exercise the helper functions (_to_lsp_diagnostic, _validate_document)
without starting a live LSP server, since an LSP event loop is not available in unit
test context.
"""

import pytest
import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


# Guard: skip entire module if pygls/lsprotocol are not installed
try:
    from pygls.lsp.server import LanguageServer  # noqa: F401
    from lsprotocol import types
    _PYGLS_AVAILABLE = True
except ImportError:
    _PYGLS_AVAILABLE = False

pytestmark = pytest.mark.skipif(
    not _PYGLS_AVAILABLE,
    reason="pygls / lsprotocol not installed",
)

if _PYGLS_AVAILABLE:
    from adams_cmd_lsp import server as srv
    from adams_cmd_lsp.diagnostics import Diagnostic, Severity
    from adams_cmd_lsp.schema import Schema


# ---------------------------------------------------------------------------
# _to_lsp_diagnostic
# ---------------------------------------------------------------------------

def test_to_lsp_diagnostic_error():
    d = Diagnostic(
        line=2, column=4, end_line=2, end_column=10,
        code="E001", message="Unknown command: 'foo'",
        severity=Severity.ERROR,
    )
    lsp_d = srv._to_lsp_diagnostic(d)
    assert lsp_d.range.start.line == 2
    assert lsp_d.range.start.character == 4
    assert lsp_d.range.end.line == 2
    assert lsp_d.range.end.character == 10
    assert lsp_d.message == "Unknown command: 'foo'"
    assert lsp_d.code == "E001"
    assert lsp_d.severity == types.DiagnosticSeverity.Error
    assert lsp_d.source == "adams-cmd-lint"


def test_to_lsp_diagnostic_warning():
    d = Diagnostic(
        line=0, column=0, end_line=0, end_column=3,
        code="W005", message="Object name omitted",
        severity=Severity.WARNING,
    )
    lsp_d = srv._to_lsp_diagnostic(d)
    assert lsp_d.severity == types.DiagnosticSeverity.Warning


def test_to_lsp_diagnostic_info():
    d = Diagnostic(
        line=1, column=0, end_line=1, end_column=5,
        code="I006", message="Manual adams_id",
        severity=Severity.INFO,
    )
    lsp_d = srv._to_lsp_diagnostic(d)
    assert lsp_d.severity == types.DiagnosticSeverity.Information


# ---------------------------------------------------------------------------
# _validate_document (unit test: patch publish_diagnostics)
# ---------------------------------------------------------------------------

def test_validate_document_clean(monkeypatch):
    """Clean CMD text should publish an empty diagnostics list."""
    published = []

    def mock_publish(params):
        published.append(params)

    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)

    # Ensure schema is loaded
    srv._schema = Schema.load()

    srv._validate_document("file:///test.cmd", "model create model_name = my_model\n")
    assert len(published) == 1
    params = published[0]
    assert params.uri == "file:///test.cmd"
    # Valid command should produce no LSP error diagnostics
    errors = [d for d in params.diagnostics if d.severity == types.DiagnosticSeverity.Error]
    assert errors == []


def test_validate_document_with_error(monkeypatch):
    """Unknown command should publish at least one error diagnostic."""
    published = []

    def mock_publish(params):
        published.append(params)

    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)
    srv._schema = Schema.load()

    srv._validate_document("file:///test.cmd", "not_a_real_command foo=bar\n")
    assert len(published) == 1
    params = published[0]
    codes = [d.code for d in params.diagnostics]
    assert "E001" in codes


def test_validate_document_swallows_lint_exception(monkeypatch):
    """If lint_text raises, _validate_document should publish [] and not crash."""
    published = []

    def mock_publish(params):
        published.append(params)

    def mock_lint(*args, **kwargs):
        raise RuntimeError("unexpected lint error")

    def mock_log(msg):
        pass

    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)
    monkeypatch.setattr(srv.server, "window_log_message", mock_log)
    monkeypatch.setattr(srv, "lint_text", mock_lint)

    srv._validate_document("file:///test.cmd", "anything\n")
    assert len(published) == 1
    params = published[0]
    assert params.diagnostics == []


# ---------------------------------------------------------------------------
# Severity mapping completeness
# ---------------------------------------------------------------------------

def test_severity_map_covers_all_severities():
    """_SEVERITY_MAP should map all Severity enum members."""
    for sev in Severity:
        assert sev in srv._SEVERITY_MAP, f"Severity.{sev.name} missing from _SEVERITY_MAP"


# ---------------------------------------------------------------------------
# did_close — must clear diagnostics via text_document_publish_diagnostics
# ---------------------------------------------------------------------------

def test_did_close_clears_diagnostics(monkeypatch):
    """Closing a document must publish an empty diagnostics list.

    In pygls 2.x the method is text_document_publish_diagnostics(), NOT the
    pygls 1.x server.publish_diagnostics() shortcut.  This test guards against
    regression to the old API (which raises AttributeError at runtime).
    """
    published = []

    def mock_publish(params):
        published.append(params)

    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)

    close_params = types.DidCloseTextDocumentParams(
        text_document=types.TextDocumentIdentifier(uri="file:///test.cmd")
    )
    srv.did_close(close_params)

    assert len(published) == 1, "did_close must publish diagnostics exactly once"
    params = published[0]
    assert params.uri == "file:///test.cmd"
    assert params.diagnostics == [], (
        f"did_close must publish empty diagnostics list, got: {params.diagnostics}"
    )


# ---------------------------------------------------------------------------
# _uri_to_path
# ---------------------------------------------------------------------------

def test_uri_to_path_linux():
    """Linux file:// URI should strip the scheme."""
    path = srv._uri_to_path("file:///home/user/project/tool.mac")
    assert path == "/home/user/project/tool.mac"


def test_uri_to_path_windows_style():
    """Windows-style file:// URI (leading /C:/) should strip the leading slash."""
    path = srv._uri_to_path("file:///C:/Users/user/project/tool.mac")
    # On Windows the function strips the leading '/'
    import os
    if os.name == "nt":
        assert path == "C:/Users/user/project/tool.mac"
    else:
        # On non-Windows, the leading slash is retained (function is OS-aware)
        assert "C:/Users" in path


def test_uri_to_path_encoded_spaces():
    """URL-encoded spaces in path should be decoded."""
    path = srv._uri_to_path("file:///home/user/my%20project/tool.mac")
    assert "my project" in path


# ---------------------------------------------------------------------------
# _get_eval_object_at_position
# ---------------------------------------------------------------------------

if _PYGLS_AVAILABLE:
    from adams_cmd_lsp.parser import parse as _parse_cmd
    from adams_cmd_lsp.schema import Schema as _Schema


def _make_stmts(text):
    """Parse text and resolve command keys for use in position tests."""
    schema = _Schema.load()
    stmts = _parse_cmd(text)
    for stmt in stmts:
        if (not stmt.resolved_command_key and stmt.command_key
                and not stmt.is_comment and not stmt.is_blank
                and not stmt.is_control_flow):
            resolved, _ = schema.resolve_command_key(stmt.command_key.split())
            if resolved:
                stmt.resolved_command_key = resolved
    return stmts


def test_get_eval_object_at_position_finds_name_in_eval():
    """Cursor inside a dot-path name inside eval() returns the name and span."""
    # "variable create variable_name = .m.v1 real_value = 0.0"  line 0
    # "part modify rigid_body mass_properties part_name=.m.p mass=(eval(.m.v1))"  line 1
    text = (
        "variable create variable_name = .m.v1 real_value = 0.0\n"
        "part modify rigid_body mass_properties part_name=.m.p mass=(eval(.m.v1))\n"
    )
    stmts = _make_stmts(text)
    # Find the column of ".m.v1" on line 1
    line1 = text.splitlines()[1]
    dot_col = line1.index("(eval(") + len("(eval(")  # column of the dot in .m.v1
    result = srv._get_eval_object_at_position(stmts, line=1, character=dot_col)
    assert result is not None, "Should find object name inside eval()"
    kind, name, v_line, v_col, v_end_col = result
    assert kind == "reference"
    assert name == ".m.v1"
    assert v_line == 1
    assert v_col == dot_col
    assert v_end_col == dot_col + len(".m.v1")


def test_get_eval_object_at_position_returns_none_outside_eval():
    """Cursor on a plain arg value (no eval) returns None."""
    text = "variable create variable_name = .m.v1 real_value = 0.0\n"
    stmts = _make_stmts(text)
    # Cursor on ".m.v1" — this is a new_object arg without eval
    line0 = text.splitlines()[0]
    dot_col = line0.index(".m.v1")
    result = srv._get_eval_object_at_position(stmts, line=0, character=dot_col)
    assert result is None, "_get_eval_object_at_position must not match non-eval values"


def test_get_eval_object_at_position_compound_expression():
    """Cursor on the second name in a compound eval picks the right name."""
    text = (
        "part modify rigid_body mass_properties part_name=.m.p "
        "ixx=(eval(.m.arm_mass * .m.arm1_len**2 / 12.0))\n"
    )
    stmts = _make_stmts(text)
    line0 = text.splitlines()[0]
    col = line0.index(".m.arm1_len")
    result = srv._get_eval_object_at_position(stmts, line=0, character=col)
    assert result is not None
    kind, name, v_line, v_col, v_end_col = result
    assert name == ".m.arm1_len"


def test_get_eval_object_at_position_returns_none_for_wrong_line():
    """Cursor on a different line returns None even if that line is inside the statement."""
    text = (
        "part modify rigid_body mass_properties &\n"
        "   part_name = .m.p &\n"
        "   mass = (eval(.m.arm_mass))\n"
    )
    stmts = _make_stmts(text)
    # Cursor on line 0 (the command line, not the eval line)
    result = srv._get_eval_object_at_position(stmts, line=0, character=5)
    assert result is None


# ---------------------------------------------------------------------------
# _refresh_macro_file
# ---------------------------------------------------------------------------

def test_refresh_macro_file_registers_macro(tmp_path):
    """Saving a .mac file with !USER_ENTERED_COMMAND updates the registry."""
    from adams_cmd_lsp.macros import MacroRegistry
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm tool\n!$model:t=model\n", encoding="utf-8")
    uri = mac_path.as_uri()

    srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert srv._macro_registry.has_command("cdm tool")


def test_refresh_macro_file_non_mac_ignored(tmp_path):
    """Saving a non-macro file (wrong name pattern) should not touch the registry."""
    from adams_cmd_lsp.macros import MacroRegistry
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text("some text\n", encoding="utf-8")
    uri = txt_path.as_uri()

    # Registry should remain empty
    srv._refresh_macro_file(uri, "some text\n")
    assert len(srv._macro_registry) == 0


def test_refresh_macro_file_returns_true_when_registered(tmp_path):
    """_refresh_macro_file returns True when a macro was added to the registry."""
    from adams_cmd_lsp.macros import MacroRegistry
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND my tool\n", encoding="utf-8")
    uri = mac_path.as_uri()

    result = srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert result is True
    assert srv._macro_registry.has_command("my tool")


def test_refresh_macro_file_returns_false_when_no_match(tmp_path):
    """_refresh_macro_file returns False when the file does not match macro patterns."""
    from adams_cmd_lsp.macros import MacroRegistry
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text("!USER_ENTERED_COMMAND my tool\n", encoding="utf-8")
    uri = txt_path.as_uri()

    result = srv._refresh_macro_file(uri, txt_path.read_text(encoding="utf-8"))
    assert result is False


def test_refresh_macro_file_no_registry():
    """_refresh_macro_file should be a no-op when _macro_registry is None."""
    srv._macro_registry = None
    # Should not raise and should return False
    result = srv._refresh_macro_file("file:///some/file.mac", "!USER_ENTERED_COMMAND foo\n")
    assert result is False


def test_refresh_macro_file_no_command(tmp_path):
    """A .mac file with no !USER_ENTERED_COMMAND should not add to registry.

    Returns True (file matched pattern, processed without error) even when
    no command is registered — callers may still re-lint speculatively.
    """
    from adams_cmd_lsp.macros import MacroRegistry
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]

    mac_path = tmp_path / "plain.mac"
    mac_path.write_text("! just a plain macro\npart create\n", encoding="utf-8")
    uri = mac_path.as_uri()

    result = srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert len(srv._macro_registry) == 0
    assert result is True  # matched pattern and processed without error


# ---------------------------------------------------------------------------
# _validate_document passes macro_registry to lint_text
# ---------------------------------------------------------------------------

def test_validate_document_passes_macro_registry(monkeypatch):
    """_validate_document must forward _macro_registry to lint_text when scanning enabled."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    received_registry = []

    def mock_lint_text(text, schema=None, min_severity=None, macro_registry=None, show_macro_hint=True, ude_registry=None):
        received_registry.append(macro_registry)
        return []

    def mock_publish(params):
        pass

    monkeypatch.setattr(srv, "lint_text", mock_lint_text)
    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm tool", parameters={}))
    srv._macro_registry = reg
    srv._scan_workspace_macros = True  # scanning must be enabled for registry to be forwarded
    srv._schema = Schema.load()

    srv._validate_document("file:///test.cmd", "cdm tool\n")
    assert len(received_registry) == 1
    assert received_registry[0] is reg


def test_validate_document_passes_none_registry_when_scan_disabled(monkeypatch):
    """_validate_document must pass macro_registry=None when scanning is disabled.

    This ensures that E001 messages include the scanWorkspaceMacros hint
    even though the server always maintains an internal MacroRegistry instance.
    """
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    received_registry = []

    def mock_lint_text(text, schema=None, min_severity=None, macro_registry=None, show_macro_hint=True, ude_registry=None):
        received_registry.append(macro_registry)
        return []

    def mock_publish(params):
        pass

    monkeypatch.setattr(srv, "lint_text", mock_lint_text)
    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm tool", parameters={}))
    srv._macro_registry = reg
    srv._scan_workspace_macros = False  # scanning disabled
    srv._schema = Schema.load()

    srv._validate_document("file:///test.cmd", "cdm tool\n")
    assert len(received_registry) == 1
    assert received_registry[0] is None, (
        "When scanning is disabled, lint_text must receive macro_registry=None "
        "so that E001 hints are not suppressed"
    )


# ---------------------------------------------------------------------------
# _refresh_macro_file — pattern matching correctness (Fix 1 regression tests)
# ---------------------------------------------------------------------------

def test_refresh_macro_file_macros_star_pattern_excludes_outside(tmp_path):
    """A file outside the 'macros/' dir must NOT be re-parsed when pattern is 'macros/*'."""
    from adams_cmd_lsp.macros import MacroRegistry

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["macros/*"]
    # Set workspace root so the full relative-path matching is used
    srv._workspace_roots = [str(tmp_path)]

    # File is in tmp_path directly — NOT inside tmp_path/macros/
    outside = tmp_path / "tool.mac"
    outside.write_text("!USER_ENTERED_COMMAND cdm tool\n", encoding="utf-8")
    uri = outside.as_uri()

    srv._refresh_macro_file(uri, outside.read_text(encoding="utf-8"))
    # Should NOT be registered because the file doesn't match "macros/*"
    assert len(srv._macro_registry) == 0


def test_refresh_macro_file_star_star_mac_pattern_excludes_py(tmp_path):
    """A .py file must NOT be re-parsed when pattern is '**/*.mac'."""
    from adams_cmd_lsp.macros import MacroRegistry

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = [str(tmp_path)]

    py_file = tmp_path / "helper.py"
    py_file.write_text("# just a Python file\n", encoding="utf-8")
    uri = py_file.as_uri()

    srv._refresh_macro_file(uri, py_file.read_text(encoding="utf-8"))
    assert len(srv._macro_registry) == 0


def test_refresh_macro_file_macros_star_pattern_includes_inside(tmp_path):
    """A .mac file INSIDE 'macros/' dir MUST be re-parsed when pattern is 'macros/*'."""
    from adams_cmd_lsp.macros import MacroRegistry

    macros_dir = tmp_path / "macros"
    macros_dir.mkdir()
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["macros/*"]
    srv._workspace_roots = [str(tmp_path)]

    mac_file = macros_dir / "tool.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm tool\n", encoding="utf-8")
    uri = mac_file.as_uri()

    srv._refresh_macro_file(uri, mac_file.read_text(encoding="utf-8"))
    assert srv._macro_registry.has_command("cdm tool")


# ---------------------------------------------------------------------------
# _refresh_macro_file — fallback filename matching (no workspace roots)
# ---------------------------------------------------------------------------

def test_refresh_macro_file_no_workspace_roots_fallback_matches_mac(tmp_path):
    """When workspace roots are empty, **/*.mac pattern falls back to filename matching."""
    from adams_cmd_lsp.macros import MacroRegistry

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = []  # no roots — triggers fallback path

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm fallback_find\n", encoding="utf-8")
    uri = mac_path.as_uri()

    srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert srv._macro_registry.has_command("cdm fallback_find"), (
        "Fallback filename matching should register .mac files when workspace roots are empty"
    )


def test_refresh_macro_file_no_workspace_roots_bare_star_not_matched(tmp_path):
    """When workspace roots are empty, patterns ending in bare '*' must NOT match.

    'macros/*' has last segment '*' — this would match every file, so the
    fallback logic skips it to avoid false positive macro registrations.
    """
    from adams_cmd_lsp.macros import MacroRegistry

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["macros/*"]  # last segment is bare "*"
    srv._workspace_roots = []

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm bare_star_cmd\n", encoding="utf-8")
    uri = mac_path.as_uri()

    srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert len(srv._macro_registry) == 0, (
        "Pattern 'macros/*' (bare '*' last segment) must not match via filename fallback"
    )


# ---------------------------------------------------------------------------
# _refresh_macro_file — silent exception handling (G5)
# ---------------------------------------------------------------------------

def test_refresh_macro_file_parse_exception_swallowed(tmp_path, monkeypatch):
    """_refresh_macro_file must not propagate exceptions from parse_macro_file."""
    from adams_cmd_lsp.macros import MacroRegistry

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = [str(tmp_path)]

    def exploding_parse(text, source_file=""):
        raise RuntimeError("Simulated parse failure")

    monkeypatch.setattr(srv, "parse_macro_file", exploding_parse)

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm boom\n", encoding="utf-8")
    uri = mac_path.as_uri()

    # Must not raise even though parse_macro_file throws
    srv._refresh_macro_file(uri, mac_path.read_text(encoding="utf-8"))
    assert len(srv._macro_registry) == 0


def test_refresh_macro_file_parse_exception_unregisters_and_returns_true(tmp_path, monkeypatch):
    """_refresh_macro_file returns True and removes the macro when parse_macro_file raises.

    unregister_by_file runs before parse_macro_file; if parsing then throws the
    macro is gone from the registry.  True is returned so callers still re-lint
    other open documents (which need to reflect the removal).
    """
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    macros_dir = tmp_path / "macros"
    macros_dir.mkdir()
    mac_path = macros_dir / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm boom\n", encoding="utf-8")

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = [str(tmp_path)]

    # Pre-register the macro so we can verify it is removed on parse failure
    srv._macro_registry.register(MacroDefinition(command="cdm boom", parameters={}, source_file=str(mac_path)))
    assert srv._macro_registry.has_command("cdm boom")

    def exploding_parse(text, source_file=""):
        raise RuntimeError("Simulated parse failure")

    monkeypatch.setattr(srv, "parse_macro_file", exploding_parse)

    result = srv._refresh_macro_file(mac_path.as_uri(), mac_path.read_text(encoding="utf-8"))
    # Macro should be unregistered (unregister_by_file ran before parse failed)
    assert not srv._macro_registry.has_command("cdm boom")
    # True so callers know to re-lint
    assert result is True


# ---------------------------------------------------------------------------
# _refresh_macro_file — command change documents design limitation (G9)
# ---------------------------------------------------------------------------

def test_refresh_macro_file_old_command_removed_after_change(tmp_path):
    """When a .mac file's command changes, the old command key is removed from the registry.

    _refresh_macro_file calls unregister_by_file before re-parsing so that stale
    entries from the same file do not accumulate in the registry.
    """
    from adams_cmd_lsp.macros import MacroRegistry

    macros_dir = tmp_path / "macros"
    macros_dir.mkdir()
    mac_file = macros_dir / "tool.mac"

    mac_file.write_text("!USER_ENTERED_COMMAND cdm old_cmd\n", encoding="utf-8")
    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = [str(tmp_path)]

    srv._refresh_macro_file(mac_file.as_uri(), mac_file.read_text(encoding="utf-8"))
    assert srv._macro_registry.has_command("cdm old_cmd")

    # Simulate re-save with different command
    new_content = "!USER_ENTERED_COMMAND cdm new_cmd\n"
    srv._refresh_macro_file(mac_file.as_uri(), new_content)

    assert srv._macro_registry.has_command("cdm new_cmd"), (
        "New command should be registered after re-save"
    )
    assert not srv._macro_registry.has_command("cdm old_cmd"), (
        "Old command should be removed after re-save with a different command key"
    )


# ---------------------------------------------------------------------------
# _refresh_ude_file
# ---------------------------------------------------------------------------

_UDE_CMD_TEXT = (
    "ude create definition "
    "definition_name=.lib.my_ude "
    "parameters=$model.damprat\n"
)


def test_refresh_ude_file_registers_ude(tmp_path):
    """Saving a .cmd file with a ude create definition updates the registry."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []  # fallback filename-matching, mirrors macro test pattern
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    cmd_path = tmp_path / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    srv._refresh_ude_file(cmd_path.as_uri(), _UDE_CMD_TEXT)
    assert srv._ude_registry.lookup(".lib.my_ude") is not None


def test_refresh_ude_file_non_cmd_ignored(tmp_path):
    """A file that does not match UDE patterns leaves the registry untouched."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    srv._refresh_ude_file(txt_path.as_uri(), _UDE_CMD_TEXT)
    assert len(srv._ude_registry) == 0


def test_refresh_ude_file_returns_true_when_registered(tmp_path):
    """_refresh_ude_file returns True when a UDE was added to the registry."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []  # empty roots → fallback filename-only matching
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    cmd_path = tmp_path / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    result = srv._refresh_ude_file(cmd_path.as_uri(), _UDE_CMD_TEXT)
    assert result is True


def test_refresh_ude_file_returns_false_when_no_match(tmp_path):
    """_refresh_ude_file returns False when the file doesn't match UDE patterns."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    result = srv._refresh_ude_file(txt_path.as_uri(), _UDE_CMD_TEXT)
    assert result is False


def test_refresh_ude_file_no_registry():
    """_refresh_ude_file must be a no-op when _ude_registry is None."""
    srv._ude_registry = None
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    result = srv._refresh_ude_file("file:///some/defs.cmd", _UDE_CMD_TEXT)
    assert result is False


def test_refresh_ude_file_scanning_disabled(tmp_path):
    """_refresh_ude_file must be a no-op when _scan_workspace_macros is False."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []
    srv._scan_workspace_macros = False
    srv._schema = Schema.load()

    cmd_path = tmp_path / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    result = srv._refresh_ude_file(cmd_path.as_uri(), _UDE_CMD_TEXT)
    assert result is False
    assert len(srv._ude_registry) == 0


def test_refresh_ude_file_old_definition_removed_after_change(tmp_path):
    """When a .cmd file's UDE definition changes, the old entry is removed."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []  # empty roots → fallback filename-only matching
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    cmd_path = tmp_path / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    srv._refresh_ude_file(cmd_path.as_uri(), _UDE_CMD_TEXT)
    assert srv._ude_registry.lookup(".lib.my_ude") is not None

    # Simulate re-save with a different definition name
    new_text = (
        "ude create definition "
        "definition_name=.lib.new_ude "
        "parameters=$model.stiffness\n"
    )
    srv._refresh_ude_file(cmd_path.as_uri(), new_text)

    assert srv._ude_registry.lookup(".lib.new_ude") is not None, (
        "New definition should be registered after re-save"
    )
    assert srv._ude_registry.lookup(".lib.my_ude") is None, (
        "Old definition should be removed after re-save"
    )


def test_refresh_ude_file_path_normalization(tmp_path):
    """_refresh_ude_file must use resolved paths so unregister works after initial scan.

    scan_ude_files stores resolved paths (str(path.resolve())); _refresh_ude_file
    receives a URI which may produce a non-resolved string.  The resolved path
    step ensures the unregister lookup doesn't miss a stale entry.
    """
    from adams_cmd_lsp.ude import UdeRegistry, UdeDefinition, UdeParameter
    # Use a subdirectory so **/*.cmd matches via workspace-root relative path
    subdir = tmp_path / "udes"
    subdir.mkdir()
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = [str(tmp_path)]
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    cmd_path = subdir / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    # Pre-register with the resolved path (as scan_ude_files would)
    resolved_path = str(cmd_path.resolve())
    defn = UdeDefinition(
        definition_name=".lib.my_ude",
        parameters={"damprat": UdeParameter(name="damprat", category="parameter")},
        source_file=resolved_path,
        line=1,
    )
    srv._ude_registry.register(defn)
    assert srv._ude_registry.lookup(".lib.my_ude") is not None

    # Simulate a re-save (URI-based, may not be pre-resolved) with empty content
    srv._refresh_ude_file(cmd_path.as_uri(), "! no UDE definitions here\n")
    # Must have been unregistered despite potential path format difference
    assert srv._ude_registry.lookup(".lib.my_ude") is None


def test_refresh_ude_file_no_workspace_roots_fallback(tmp_path):
    """When workspace roots are empty, **/*.cmd pattern falls back to filename matching."""
    from adams_cmd_lsp.ude import UdeRegistry
    srv._ude_registry = UdeRegistry()
    srv._ude_patterns = ["**/*.cmd"]
    srv._workspace_roots = []
    srv._scan_workspace_macros = True
    srv._schema = Schema.load()

    cmd_path = tmp_path / "defs.cmd"
    cmd_path.write_text(_UDE_CMD_TEXT, encoding="utf-8")

    srv._refresh_ude_file(cmd_path.as_uri(), _UDE_CMD_TEXT)
    assert srv._ude_registry.lookup(".lib.my_ude") is not None


# ---------------------------------------------------------------------------
# did_open — macro registration on open (regression: ref→def and E001)
# ---------------------------------------------------------------------------

def test_did_open_registers_macro_file(tmp_path, monkeypatch):
    """did_open registers .mac file in registry and re-lints other open documents.

    Regression: _refresh_macro_file was not called from did_open, so opening
    test.mac in the editor did not populate the registry.  Ctrl+Click from a
    call site (ref→def) would return nothing and E001 was raised for macro calls.
    """
    from adams_cmd_lsp.macros import MacroRegistry
    import types as python_types

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = []  # fallback filename-matching path
    srv._schema = Schema.load()

    mac_path = tmp_path / "custom.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND custom command\n", encoding="utf-8")
    mac_uri = mac_path.as_uri()

    caller_uri = "file:///caller.cmd"

    # Track which URIs are validated via text_document_publish_diagnostics
    validated_uris = []

    mock_workspace = python_types.SimpleNamespace(
        get_text_document=lambda u: python_types.SimpleNamespace(
            source=mac_path.read_text(encoding="utf-8") if u == mac_uri else "custom command\n",
            uri=u,
        ),
        text_documents={
            mac_uri: python_types.SimpleNamespace(
                source="!USER_ENTERED_COMMAND custom command\n", uri=mac_uri
            ),
            caller_uri: python_types.SimpleNamespace(
                source="custom command\n", uri=caller_uri
            ),
        },
        folders={},
    )
    mock_server = python_types.SimpleNamespace(
        workspace=mock_workspace,
        text_document_publish_diagnostics=lambda params: validated_uris.append(params.uri),
    )
    monkeypatch.setattr(srv, "server", mock_server)

    params = types.DidOpenTextDocumentParams(
        text_document=types.TextDocumentItem(
            uri=mac_uri,
            language_id="adams_cmd",
            version=1,
            text="!USER_ENTERED_COMMAND custom command\n",
        )
    )

    srv.did_open(params)

    # Registry must be updated because did_open now calls _refresh_macro_file
    assert srv._macro_registry.has_command("custom command"), (
        "did_open must register macro files so ref→def navigation and E001 suppression work"
    )
    # Caller file must be re-linted so its E001 clears immediately
    assert caller_uri in validated_uris, (
        "did_open must re-lint other open documents after registering a new macro"
    )
    # The mac file itself must not be re-linted by the loop (only once at the top)
    assert validated_uris.count(mac_uri) == 1, (
        "did_open must not re-lint the opened mac file a second time in the re-lint loop"
    )


# ---------------------------------------------------------------------------
# did_save — macro registration re-lint (mirrors did_open behaviour)
# ---------------------------------------------------------------------------

def test_did_save_relints_other_documents(tmp_path, monkeypatch):
    """did_save re-lints other open documents when a .mac file is saved.

    Mirrors the did_open behaviour: saving a .mac file updates the registry
    and re-lints callers so E001 clears immediately.
    """
    from adams_cmd_lsp.macros import MacroRegistry
    import types as python_types

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._workspace_roots = []  # fallback filename-matching path
    srv._schema = Schema.load()

    mac_path = tmp_path / "custom.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND custom command\n", encoding="utf-8")
    mac_uri = mac_path.as_uri()

    caller_uri = "file:///caller.cmd"
    validated_uris = []

    mac_doc = python_types.SimpleNamespace(
        source="!USER_ENTERED_COMMAND custom command\n", uri=mac_uri
    )
    caller_doc = python_types.SimpleNamespace(source="custom command\n", uri=caller_uri)

    mock_workspace = python_types.SimpleNamespace(
        get_text_document=lambda u: mac_doc if u == mac_uri else caller_doc,
        text_documents={mac_uri: mac_doc, caller_uri: caller_doc},
        folders={},
    )
    mock_server = python_types.SimpleNamespace(
        workspace=mock_workspace,
        text_document_publish_diagnostics=lambda params: validated_uris.append(params.uri),
    )
    monkeypatch.setattr(srv, "server", mock_server)

    params = types.DidSaveTextDocumentParams(
        text_document=types.TextDocumentIdentifier(uri=mac_uri),
    )

    srv.did_save(params)

    assert srv._macro_registry.has_command("custom command"), (
        "did_save must register macro files so ref→def navigation works"
    )
    assert caller_uri in validated_uris, (
        "did_save must re-lint other open documents after registering a macro"
    )
    assert validated_uris.count(mac_uri) == 1, (
        "did_save must not re-lint the saved mac file a second time in the re-lint loop"
    )


def test_did_open_nonmacro_does_not_relint_others(tmp_path, monkeypatch):
    """did_open must not re-lint other documents when a non-macro file is opened."""
    from adams_cmd_lsp.macros import MacroRegistry
    import types as python_types

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._ude_registry = None  # disable UDE refresh so only macro logic is exercised
    srv._workspace_roots = []
    srv._schema = Schema.load()

    cmd_path = tmp_path / "script.cmd"
    cmd_path.write_text("model create model_name=.m\n", encoding="utf-8")
    cmd_uri = cmd_path.as_uri()

    caller_uri = "file:///other.cmd"
    validated_uris = []

    mock_workspace = python_types.SimpleNamespace(
        get_text_document=lambda u: python_types.SimpleNamespace(
            source=cmd_path.read_text(encoding="utf-8"), uri=u
        ),
        text_documents={
            cmd_uri: python_types.SimpleNamespace(source="model create model_name=.m\n", uri=cmd_uri),
            caller_uri: python_types.SimpleNamespace(source="model create model_name=.m\n", uri=caller_uri),
        },
        folders={},
    )
    monkeypatch.setattr(srv, "server", python_types.SimpleNamespace(
        workspace=mock_workspace,
        text_document_publish_diagnostics=lambda params: validated_uris.append(params.uri),
    ))

    params = types.DidOpenTextDocumentParams(
        text_document=types.TextDocumentItem(
            uri=cmd_uri,
            language_id="adams_cmd",
            version=1,
            text="model create model_name=.m\n",
        )
    )

    srv.did_open(params)

    assert caller_uri not in validated_uris, (
        "did_open must not re-lint other documents when the opened file is not a macro"
    )


def test_did_save_nonmacro_does_not_relint_others(tmp_path, monkeypatch):
    """did_save must not re-lint other documents when a non-macro file is saved."""
    from adams_cmd_lsp.macros import MacroRegistry
    import types as python_types

    srv._macro_registry = MacroRegistry()
    srv._macro_patterns = ["**/*.mac"]
    srv._ude_registry = None  # disable UDE refresh so only macro logic is exercised
    srv._workspace_roots = []
    srv._schema = Schema.load()

    cmd_path = tmp_path / "script.cmd"
    cmd_path.write_text("model create model_name=.m\n", encoding="utf-8")
    cmd_uri = cmd_path.as_uri()

    caller_uri = "file:///other.cmd"
    validated_uris = []

    cmd_doc = python_types.SimpleNamespace(source="model create model_name=.m\n", uri=cmd_uri)
    caller_doc = python_types.SimpleNamespace(source="model create model_name=.m\n", uri=caller_uri)

    mock_workspace = python_types.SimpleNamespace(
        get_text_document=lambda u: cmd_doc,
        text_documents={cmd_uri: cmd_doc, caller_uri: caller_doc},
        folders={},
    )
    monkeypatch.setattr(srv, "server", python_types.SimpleNamespace(
        workspace=mock_workspace,
        text_document_publish_diagnostics=lambda params: validated_uris.append(params.uri),
    ))

    params = types.DidSaveTextDocumentParams(
        text_document=types.TextDocumentIdentifier(uri=cmd_uri),
    )

    srv.did_save(params)

    assert caller_uri not in validated_uris, (
        "did_save must not re-lint other documents when the saved file is not a macro"
    )


# ---------------------------------------------------------------------------
# on_initialized — workspace scanning lifecycle (G2)
# ---------------------------------------------------------------------------

def _make_mock_server(workspace_path):
    """Return a mock server object whose workspace has a single folder."""
    import types as python_types
    from pathlib import Path
    folder = python_types.SimpleNamespace(uri=Path(workspace_path).as_uri())
    mock_workspace = python_types.SimpleNamespace(folders={"workspace": folder})
    return python_types.SimpleNamespace(
        workspace=mock_workspace,
        window_log_message=lambda params: None,
    )


def test_on_initialized_stores_workspace_roots_when_scan_disabled(tmp_path, monkeypatch):
    """on_initialized must populate _workspace_roots even when scanning is disabled."""
    from adams_cmd_lsp.macros import MacroRegistry
    from pathlib import Path

    monkeypatch.setattr(srv, "server", _make_mock_server(tmp_path))

    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    srv.on_initialized(types.InitializedParams())

    assert len(srv._workspace_roots) == 1
    assert Path(srv._workspace_roots[0]) == tmp_path


# ---------------------------------------------------------------------------
# _path_to_uri
# ---------------------------------------------------------------------------

def test_path_to_uri_posix():
    """Posix paths produce a file:// URI with forward slashes."""
    import platform
    if platform.system() == "Windows":
        pytest.skip("Posix path test skipped on Windows")
    uri = srv._path_to_uri("/home/user/project/model.cmd")
    assert uri == "file:///home/user/project/model.cmd"


def test_path_to_uri_windows_style(monkeypatch):
    """Windows-style paths produce a file:///C:/ URI."""
    import os as _os
    from pathlib import PureWindowsPath
    monkeypatch.setattr(_os, "name", "nt")
    # os.name == "nt" alone makes Path() raise on posix (Python 3.11 tries to
    # build a WindowsPath), so swap in the pure class too.
    monkeypatch.setattr(srv, "Path", PureWindowsPath)
    uri = srv._path_to_uri("C:/Users/ben/project/model.cmd")
    assert uri.startswith("file:///C:")
    assert "model.cmd" in uri


def test_path_to_uri_with_spaces():
    """Spaces in the path are percent-encoded."""
    import platform
    if platform.system() == "Windows":
        pytest.skip("Posix path test skipped on Windows")
    uri = srv._path_to_uri("/home/my user/project/model.cmd")
    assert "%20" in uri


def test_path_to_uri_roundtrip(tmp_path):
    """_path_to_uri followed by _uri_to_path must recover the original path."""
    path = str(tmp_path / "test.cmd")
    uri = srv._path_to_uri(path)
    recovered = srv._uri_to_path(uri)
    # Normalise separators for comparison
    from pathlib import Path
    assert Path(recovered) == Path(path)


# ---------------------------------------------------------------------------
# _get_command_key_at_position
# ---------------------------------------------------------------------------

def test_get_command_key_at_position_builtin_returns_none():
    """Built-in commands should never be identified as macros."""
    srv._schema = Schema.load()
    srv._macro_registry = None
    text = "model create model_name=my_model\n"
    result = srv._get_command_key_at_position(text, 0, "file:///test.cmd")
    assert result is None


def test_get_command_key_at_position_comment_returns_none():
    srv._schema = Schema.load()
    srv._macro_registry = None
    text = "! this is a comment\n"
    result = srv._get_command_key_at_position(text, 0, "file:///test.cmd")
    assert result is None


def test_get_command_key_at_position_blank_returns_none():
    srv._schema = Schema.load()
    srv._macro_registry = None
    text = "\n"
    result = srv._get_command_key_at_position(text, 0, "file:///test.cmd")
    assert result is None


def test_get_command_key_at_position_registry_macro(tmp_path):
    """Cursor on a known macro invocation returns ('registry', key, macro_def)."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    mac_file = tmp_path / "wear.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={},
        source_file=str(mac_file),
        line=0,
    ))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    text = "cdm wear part_name=p1\n"
    result = srv._get_command_key_at_position(text, 0, "file:///test.cmd")
    assert result is not None
    origin, key, macro_def, origin_range = result
    assert origin == "registry"
    assert key == "cdm wear"
    assert macro_def.source_file == str(mac_file)
    assert origin_range == (0, 0, len("cdm wear"))


def test_get_command_key_at_position_definition_site(tmp_path):
    """Cursor on !USER_ENTERED_COMMAND line returns ('definition_site', ...)."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={},
                                 source_file="/wear.mac", line=0))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    result = srv._get_command_key_at_position(text, 0, "file:///wear.mac")
    assert result is not None
    origin, key, _macro_def, origin_range = result
    assert origin == "definition_site"
    assert key == "cdm wear"
    assert origin_range == (0, len("!USER_ENTERED_COMMAND "), len("!USER_ENTERED_COMMAND cdm wear"))


# ---------------------------------------------------------------------------
# goto_definition
# ---------------------------------------------------------------------------

def _make_mock_doc(text, uri):
    """Return a mock document object for monkeypatching server.workspace."""
    import types as python_types
    doc = python_types.SimpleNamespace(source=text, uri=uri)
    workspace = python_types.SimpleNamespace(
        get_text_document=lambda u: doc,
        folders={},
    )
    mock_srv = python_types.SimpleNamespace(workspace=workspace)
    return mock_srv


def test_goto_definition_builtin_returns_none(monkeypatch):
    """goto_definition returns None for built-in commands."""
    uri = "file:///test.cmd"
    text = "model create model_name=m\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.goto_definition(params)
    assert result is None


def test_goto_definition_registry_macro(tmp_path, monkeypatch):
    """goto_definition returns a LocationLink pointing to the .mac file."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    mac_file = tmp_path / "wear.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={},
        source_file=str(mac_file),
        line=0,
    ))
    uri = "file:///test.cmd"
    text = "cdm wear part_name=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.goto_definition(params)
    assert result is not None
    assert len(result) == 1
    link = result[0]
    assert link.target_selection_range.start.line == 0
    assert "wear.mac" in link.target_uri
    # originSelectionRange should cover the full "cdm wear" command key
    assert link.origin_selection_range.start.character == 0
    assert link.origin_selection_range.end.character == len("cdm wear")


def test_goto_definition_definition_site_no_refs_returns_none(monkeypatch):
    """goto_definition on a !USER_ENTERED_COMMAND line with no refs returns None."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.references import MacroIndex
    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._macro_index = MacroIndex()  # empty — no call sites
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.goto_definition(params)
    assert result is None


def test_goto_definition_definition_site_returns_references(monkeypatch):
    """goto_definition on a !USER_ENTERED_COMMAND line returns LocationLinks to call sites."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.references import MacroIndex, MacroReference
    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._macro_index = MacroIndex()
    # Seed a call site in an imaginary caller file
    caller_path = "/caller.cmd"
    srv._macro_index.update_file(caller_path, [
        MacroReference(command_key="cdm wear", line=5, column=0, end_column=8),
    ])
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.goto_definition(params)
    assert result is not None
    assert len(result) == 1
    link = result[0]
    assert "caller" in link.target_uri
    assert link.target_range.start.line == 5
    # originSelectionRange covers "cdm wear" after "!USER_ENTERED_COMMAND "
    assert link.origin_selection_range.start.character == len("!USER_ENTERED_COMMAND ")


def test_goto_definition_inline_macro(monkeypatch):
    """goto_definition for an inline macro create returns a LocationLink to its definition line."""
    from adams_cmd_lsp.macros import MacroRegistry
    uri = "file:///setup.cmd"
    text = (
        "macro create macro_name=cdm_wear user_entered_command=\"cdm wear\"\n"
        "model create model_name=m\n"
        "cdm wear part_name=p1\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()  # empty — inline only
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=2, character=0),  # cursor on "cdm wear"
    )
    result = srv.goto_definition(params)
    assert result is not None
    assert len(result) == 1
    link = result[0]
    assert link.target_selection_range.start.line == 0  # points to macro create line
    # originSelectionRange should cover "cdm wear" on line 2
    assert link.origin_selection_range.start.line == 2
    assert link.origin_selection_range.start.character == 0
    assert link.origin_selection_range.end.character == len("cdm wear")


def test_goto_definition_indented_command(monkeypatch):
    """origin_selection_range must account for leading whitespace."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear", parameters={}, source_file="/wear.mac", line=0,
    ))
    uri = "file:///test.cmd"
    text = "    cdm wear part_name=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=4),
    )
    result = srv.goto_definition(params)
    assert result is not None
    assert len(result) == 1
    link = result[0]
    assert link.origin_selection_range.start.character == 4
    assert link.origin_selection_range.end.character == 4 + len("cdm wear")


# ---------------------------------------------------------------------------
# hover
# ---------------------------------------------------------------------------

def test_hover_registry_macro_with_description(monkeypatch):
    """Hover on a registry macro invocation returns Markdown with description."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={},
        source_file="/wear.mac",
        line=0,
        description="Compute wear on a contact pair",
    ))
    uri = "file:///test.cmd"
    text = "cdm wear part_name=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is not None
    assert result.contents.kind == types.MarkupKind.Markdown
    assert "# cdm wear" in result.contents.value
    assert "Compute wear on a contact pair" in result.contents.value
    # Range should cover the "cdm wear" span
    assert result.range.start.character == 0
    assert result.range.end.character == len("cdm wear")


def test_hover_registry_macro_no_description(monkeypatch):
    """Hover on a registry macro with no description returns command name only."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm tool",
        parameters={},
        source_file="/tool.mac",
        line=0,
        description=None,
    ))
    uri = "file:///test.cmd"
    text = "cdm tool\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is not None
    assert result.contents.value == "# cdm tool"


def test_hover_builtin_command_returns_none(monkeypatch):
    """Hover on a built-in command returns None (defers to JS hover provider)."""
    uri = "file:///test.cmd"
    text = "model create model_name=m\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is None


def test_hover_non_command_line_returns_none(monkeypatch):
    """Hover on a comment or blank line returns None."""
    uri = "file:///test.cmd"
    text = "! this is a comment\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is None


def test_hover_definition_site_returns_none(monkeypatch):
    """Hover on a !USER_ENTERED_COMMAND line returns None."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={},
        source_file="/wear.mac",
        line=0,
        description="Some description",
    ))
    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is None


def test_hover_inline_macro_with_description(monkeypatch):
    """Hover on an inline macro invocation returns its description."""
    from adams_cmd_lsp.macros import MacroRegistry
    uri = "file:///setup.cmd"
    text = (
        'macro create macro_name=cdm_wear user_entered_command="cdm wear" '
        'help_string="Inline help text"\n'
        "cdm wear part_name=p1\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()  # empty — inline only
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=1, character=0),  # cursor on "cdm wear" invocation
    )
    result = srv.hover(params)
    assert result is not None
    assert "# cdm wear" in result.contents.value
    assert "Inline help text" in result.contents.value


def test_hover_macro_with_parameters_shows_param_list(monkeypatch):
    """Hover on a macro invocation includes a Parameters section with type/default/docstring."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition, MacroParameter
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={
            "part": MacroParameter(
                name="part",
                type_str="part",
                default=None,
                docstring="The part to analyse",
            ),
            "iterations": MacroParameter(
                name="iterations",
                type_str="integer",
                default="3",
                docstring=None,
            ),
        },
        source_file="/wear.mac",
        line=0,
        description="Compute wear on a contact pair",
    ))
    uri = "file:///test.cmd"
    text = "cdm wear part=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is not None
    md = result.contents.value
    assert "# cdm wear" in md
    assert "Compute wear on a contact pair" in md
    assert "**Parameters:**" in md
    assert "`part`" in md
    assert "*(part)*" in md
    assert "The part to analyse" in md
    assert "`iterations`" in md
    assert "*(integer)*" in md
    assert "default: `3`" in md


def test_hover_macro_with_no_parameters_has_no_param_section(monkeypatch):
    """Hover on a macro with no parameters shows no Parameters section."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm tool",
        parameters={},
        source_file="/tool.mac",
        line=0,
        description="Does something",
    ))
    uri = "file:///test.cmd"
    text = "cdm tool\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
    )
    result = srv.hover(params)
    assert result is not None
    assert "**Parameters:**" not in result.contents.value


def test_hover_argument_name_returns_param_info(monkeypatch):
    """Hovering an argument name at a macro invocation returns that param's info."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition, MacroParameter
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={
            "part": MacroParameter(
                name="part",
                type_str="part",
                default=None,
                docstring="The part to analyse",
            ),
        },
        source_file="/wear.mac",
        line=0,
        description="Compute wear",
    ))
    uri = "file:///test.cmd"
    text = "cdm wear part=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    # Cursor on 'part' argument name (column 9)
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=9),
    )
    result = srv.hover(params)
    assert result is not None
    md = result.contents.value
    assert "`part`" in md
    assert "*(part)*" in md
    assert "The part to analyse" in md
    # Range should cover only the argument name token
    assert result.range.start.character == 9
    assert result.range.end.character == 9 + len("part")


def test_hover_abbreviated_argument_name_resolves(monkeypatch):
    """Hovering an abbreviated argument name resolves to the canonical parameter."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition, MacroParameter
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={
            "iterations": MacroParameter(
                name="iterations",
                type_str="integer",
                default="3",
                docstring="Number of wear iterations",
            ),
        },
        source_file="/wear.mac",
        line=0,
        description=None,
    ))
    uri = "file:///test.cmd"
    text = "cdm wear iter=5\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    # 'iter' is an abbreviation of 'iterations' — cursor on column 9
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=9),
    )
    result = srv.hover(params)
    assert result is not None
    md = result.contents.value
    assert "`iterations`" in md
    assert "Number of wear iterations" in md


def test_hover_unknown_argument_name_falls_through_to_command(monkeypatch):
    """Hovering an unknown argument name falls through to command-level hover."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition, MacroParameter
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={
            "part": MacroParameter(name="part", type_str="part"),
        },
        source_file="/wear.mac",
        line=0,
        description="Compute wear",
    ))
    uri = "file:///test.cmd"
    text = "cdm wear unknown_arg=x\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    # Cursor on 'unknown_arg' argument name (column 9)
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=9),
    )
    result = srv.hover(params)
    # Falls through to command hover
    assert result is not None
    assert "# cdm wear" in result.contents.value


def test_hover_cursor_on_argument_value_returns_command_hover(monkeypatch):
    """Hovering the value of an argument (past the '=') returns command-level hover."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition, MacroParameter
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="cdm wear",
        parameters={
            "part": MacroParameter(name="part", type_str="part", docstring="The part"),
        },
        source_file="/wear.mac",
        line=0,
        description="Compute wear",
    ))
    uri = "file:///test.cmd"
    text = "cdm wear part=p1\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    # Cursor on 'p1' value (column 14 — past '=')
    params = types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=14),
    )
    result = srv.hover(params)
    # Falls through to command hover (value is not an argument name hit)
    assert result is not None
    assert "# cdm wear" in result.contents.value


# ---------------------------------------------------------------------------
# find_references
# ---------------------------------------------------------------------------

def test_find_references_unknown_command_returns_empty(monkeypatch):
    """find_references returns [] when cursor is on a built-in."""
    from adams_cmd_lsp.references import MacroIndex
    uri = "file:///test.cmd"
    text = "model create model_name=m\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._macro_index = MacroIndex()
    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    assert result == []


def test_find_references_returns_indexed_locations(tmp_path, monkeypatch):
    """find_references queries the persistent index and returns all locations."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    from adams_cmd_lsp.references import MacroIndex, MacroReference

    mac_file = tmp_path / "wear.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={},
                                 source_file=str(mac_file), line=0))

    idx = MacroIndex()
    ref_a = MacroReference(command_key="cdm wear", line=2, column=0, end_column=8)
    ref_b = MacroReference(command_key="cdm wear", line=5, column=0, end_column=8)
    idx.update_file(str(tmp_path / "a.cmd"), [ref_a])
    idx.update_file(str(tmp_path / "b.cmd"), [ref_b])

    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    srv._macro_index = idx

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    assert len(result) == 2
    lines = {loc.range.start.line for loc in result}
    assert 2 in lines
    assert 5 in lines


def test_find_references_include_declaration(tmp_path, monkeypatch):
    """include_declaration=True adds the definition site to the results."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    from adams_cmd_lsp.references import MacroIndex, MacroReference

    mac_file = tmp_path / "wear.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={},
                                 source_file=str(mac_file), line=0))

    idx = MacroIndex()
    ref = MacroReference(command_key="cdm wear", line=1, column=0, end_column=8)
    idx.update_file(str(tmp_path / "use.cmd"), [ref])

    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    srv._macro_index = idx

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    # Should include both the usage (line 1) and the declaration (line 0 in mac_file)
    assert len(result) == 2
    decl_locs = [loc for loc in result if "wear.mac" in loc.uri]
    assert len(decl_locs) == 1
    assert decl_locs[0].range.start.line == 0


# ---------------------------------------------------------------------------
# MacroRegistry.unregister_by_file
# ---------------------------------------------------------------------------

def test_unregister_by_file_removes_entry(tmp_path):
    """unregister_by_file must remove all commands registered from the given file."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={}, source_file="/wear.mac"))
    reg.register(MacroDefinition(command="cdm other", parameters={}, source_file="/other.mac"))

    reg.unregister_by_file("/wear.mac")

    assert not reg.has_command("cdm wear"), "Command from deleted file should be removed"
    assert reg.has_command("cdm other"), "Command from other file should remain"


def test_unregister_by_file_clears_mtime(tmp_path):
    """unregister_by_file must clear the mtime cache so the file is re-parsed next scan."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    mac_path = tmp_path / "wear.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={}, source_file=str(mac_path)))
    reg._record_mtime(str(mac_path))
    assert not reg.needs_refresh(str(mac_path)), "Precondition: mtime is cached"

    reg.unregister_by_file(str(mac_path))

    assert reg.needs_refresh(str(mac_path)), "After unregister_by_file mtime should be cleared"


def test_unregister_by_file_multiple_commands_same_file(tmp_path):
    """unregister_by_file removes ALL commands from a file (edge case: multi-command files)."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cmd one", parameters={}, source_file="/multi.mac"))
    reg.register(MacroDefinition(command="cmd two", parameters={}, source_file="/multi.mac"))
    reg.register(MacroDefinition(command="cmd three", parameters={}, source_file="/other.mac"))

    reg.unregister_by_file("/multi.mac")

    assert not reg.has_command("cmd one")
    assert not reg.has_command("cmd two")
    assert reg.has_command("cmd three"), "Command from other file must remain"


def test_unregister_by_file_noop_when_not_registered():
    """unregister_by_file is a no-op when the path is not in the registry."""
    from adams_cmd_lsp.macros import MacroRegistry

    reg = MacroRegistry()
    # Must not raise when the path is not registered
    reg.unregister_by_file("/nonexistent.mac")
    assert len(reg) == 0


def test_unregister_by_file_normalizes_path_separators():
    """unregister_by_file must match paths regardless of separator style.

    On Windows, source_file values from workspace scan use backslashes while
    paths from _uri_to_path() use forward slashes. Both must compare equal.
    """
    import platform
    if platform.system() != "Windows":
        pytest.skip("Separator normalization test is Windows-specific")

    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    reg = MacroRegistry()
    # Register with OS-native backslash path (as scan_macro_files would)
    reg.register(MacroDefinition(
        command="cdm sep_test",
        parameters={},
        source_file=r"C:\Users\project\tool.mac",
    ))

    # Unregister using forward-slash path (as _uri_to_path returns)
    reg.unregister_by_file("C:/Users/project/tool.mac")

    assert not reg.has_command("cdm sep_test"), (
        "unregister_by_file must remove entry when paths differ only in separator style"
    )


# ---------------------------------------------------------------------------
# did_change_configuration
# ---------------------------------------------------------------------------

def _make_mock_server_with_docs(docs=None):
    """Return a mock server with a workspace containing the given open documents.

    *docs* is a dict ``{uri: text}``.  Each value is wrapped in a SimpleNamespace
    with a ``.source`` attribute, matching the pygls TextDocument interface.
    """
    import types as python_types
    docs = docs or {}
    text_docs = {
        uri: python_types.SimpleNamespace(source=text)
        for uri, text in docs.items()
    }
    mock_workspace = python_types.SimpleNamespace(
        text_documents=text_docs,
        folders={},
    )
    return python_types.SimpleNamespace(workspace=mock_workspace)


def test_did_change_configuration_updates_scan_flag(monkeypatch):
    """did_change_configuration must update _scan_workspace_macros from settings."""
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"scanWorkspaceMacros": True}}}
    )
    srv.did_change_configuration(params)

    assert srv._scan_workspace_macros is True


def test_did_change_configuration_updates_macro_patterns(monkeypatch):
    """did_change_configuration must update _macro_patterns from settings."""
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_patterns = ["**/*.mac"]
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"macroPaths": ["macros/*.mac", "tools/*.mac"]}}}
    )
    srv.did_change_configuration(params)

    assert srv._macro_patterns == ["macros/*.mac", "tools/*.mac"]


def test_did_change_configuration_updates_ignore_patterns(monkeypatch):
    """did_change_configuration must update _macro_ignore_patterns from settings."""
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_ignore_patterns = []
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"macroIgnorePaths": ["**/test/**"]}}}
    )
    srv.did_change_configuration(params)

    assert srv._macro_ignore_patterns == ["**/test/**"]


def test_did_change_configuration_updates_show_macro_hint(monkeypatch):
    """did_change_configuration must update _macro_show_hint from settings."""
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_show_hint = True
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"showMacroHint": False}}}
    )
    srv.did_change_configuration(params)

    assert srv._macro_show_hint is False


def test_did_change_configuration_triggers_rescan_when_scan_enabled(tmp_path, monkeypatch):
    """Enabling scanWorkspaceMacros via config should trigger a workspace re-scan."""
    from adams_cmd_lsp.macros import MacroRegistry

    mac_file = tmp_path / "new_tool.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm config_scan\n", encoding="utf-8")

    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = False
    srv._macro_patterns = ["**/*.mac"]
    srv._macro_ignore_patterns = []
    srv._workspace_roots = [str(tmp_path)]

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"scanWorkspaceMacros": True}}}
    )
    srv.did_change_configuration(params)

    assert srv._macro_registry.has_command("cdm config_scan"), (
        "Enabling scanWorkspaceMacros should trigger a workspace scan"
    )


def test_did_change_configuration_no_rescan_when_scan_already_enabled_no_pattern_change(
    tmp_path, monkeypatch
):
    """No rescan when scan was already on and patterns haven't changed."""
    from adams_cmd_lsp.macros import MacroRegistry

    rescan_calls = []
    original_scan = srv.scan_macro_files

    def counting_scan(*args, **kwargs):
        rescan_calls.append(1)
        return original_scan(*args, **kwargs)

    monkeypatch.setattr(srv, "scan_macro_files", counting_scan)
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = True   # already enabled
    srv._macro_patterns = ["**/*.mac"]
    srv._macro_ignore_patterns = []
    srv._workspace_roots = [str(tmp_path)]

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"showMacroHint": False}}}  # unrelated change
    )
    srv.did_change_configuration(params)

    assert len(rescan_calls) == 0, "No rescan should occur when scan was already on and patterns didn't change"


def test_did_change_configuration_revalidates_open_docs(monkeypatch):
    """did_change_configuration must re-lint all open documents after the update."""
    from adams_cmd_lsp.macros import MacroRegistry

    validated_uris = []

    def mock_validate(uri, text):
        validated_uris.append(uri)

    monkeypatch.setattr(srv, "_validate_document", mock_validate)
    monkeypatch.setattr(
        srv, "server",
        _make_mock_server_with_docs({
            "file:///a.cmd": "model create\n",
            "file:///b.cmd": "marker create\n",
        })
    )
    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"showMacroHint": False}}}
    )
    srv.did_change_configuration(params)

    assert set(validated_uris) == {"file:///a.cmd", "file:///b.cmd"}, (
        "did_change_configuration must re-validate all open documents"
    )


def test_did_change_configuration_empty_settings_is_noop(monkeypatch):
    """did_change_configuration with empty settings payload must not crash."""
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    # Should not raise
    srv.did_change_configuration(types.DidChangeConfigurationParams(settings={}))
    srv.did_change_configuration(types.DidChangeConfigurationParams(settings=None))


def test_did_change_configuration_empty_macro_paths_falls_back_to_default(monkeypatch):
    """Setting macroPaths to [] in config must fall back to DEFAULT_MACRO_PATTERNS."""
    from adams_cmd_lsp.macros import DEFAULT_MACRO_PATTERNS

    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_patterns = ["custom/*.mac"]
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    params = types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"macroPaths": []}}}
    )
    srv.did_change_configuration(params)

    assert srv._macro_patterns == DEFAULT_MACRO_PATTERNS, (
        "Empty macroPaths list should fall back to DEFAULT_MACRO_PATTERNS, not leave old value"
    )


# ---------------------------------------------------------------------------
# did_change_watched_files
# ---------------------------------------------------------------------------

def test_did_change_watched_files_created_registers_macro(tmp_path, monkeypatch):
    """A Created file event must parse and register the macro."""
    from adams_cmd_lsp.macros import MacroRegistry

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm watched_create\n", encoding="utf-8")

    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = MacroRegistry()

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Created),
        ]
    )
    srv.did_change_watched_files(params)

    assert srv._macro_registry.has_command("cdm watched_create"), (
        "Created file event should register the macro command"
    )


def test_did_change_watched_files_changed_updates_macro(tmp_path, monkeypatch):
    """A Changed file event must re-parse and update the macro registry."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm watched_updated\n", encoding="utf-8")

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm watched_old", parameters={},
                                 source_file=str(mac_path)))
    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = reg

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Changed),
        ]
    )
    srv.did_change_watched_files(params)

    assert srv._macro_registry.has_command("cdm watched_updated"), (
        "Changed file event should register the new command"
    )
    # Old command from this file should be removed by unregister_by_file
    assert not srv._macro_registry.has_command("cdm watched_old"), (
        "Old command from a changed file should be removed"
    )


def test_did_change_watched_files_deleted_removes_macro(tmp_path, monkeypatch):
    """A Deleted file event must remove the macro from the registry."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    mac_path = tmp_path / "gone.mac"

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm deleted_cmd", parameters={},
                                 source_file=str(mac_path)))
    assert reg.has_command("cdm deleted_cmd"), "Precondition: macro is registered"

    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = reg

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Deleted),
        ]
    )
    srv.did_change_watched_files(params)

    assert not srv._macro_registry.has_command("cdm deleted_cmd"), (
        "Deleted file event should remove the macro command"
    )


def test_did_change_watched_files_revalidates_even_when_file_unreadable(tmp_path, monkeypatch):
    """Re-validation must fire even when the new file content cannot be read.

    When a Changed event fires but the file on disk is gone/unreadable, the
    handler still calls unregister_by_file (which modifies the registry) and
    must therefore re-validate open documents even though changed is set before
    the OSError is raised.
    """
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    validated_uris = []
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: validated_uris.append(u))

    mac_path = tmp_path / "gone.mac"
    # File does NOT exist on disk — Path.read_text() will raise OSError
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm stale", parameters={},
                                 source_file=str(mac_path)))
    monkeypatch.setattr(
        srv, "server",
        _make_mock_server_with_docs({"file:///open.cmd": "cdm stale\n"}),
    )
    srv._macro_registry = reg

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Changed),
        ]
    )
    srv.did_change_watched_files(params)

    assert not reg.has_command("cdm stale"), (
        "unregister_by_file must still remove the stale entry even when file read fails"
    )
    assert "file:///open.cmd" in validated_uris, (
        "Re-validation must fire even when the new file content cannot be read"
    )


def test_did_change_watched_files_no_registry_is_noop(tmp_path, monkeypatch):
    """did_change_watched_files must be a no-op when _macro_registry is None."""
    srv._macro_registry = None
    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm some_cmd\n", encoding="utf-8")
    # Must not raise
    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Created),
        ]
    )
    srv.did_change_watched_files(params)


def test_did_change_watched_files_revalidates_open_docs(tmp_path, monkeypatch):
    """did_change_watched_files must re-lint open documents when registry changes."""
    from adams_cmd_lsp.macros import MacroRegistry

    validated_uris = []

    def mock_validate(uri, text):
        validated_uris.append(uri)

    mac_path = tmp_path / "tool.mac"
    mac_path.write_text("!USER_ENTERED_COMMAND cdm revalidate\n", encoding="utf-8")

    monkeypatch.setattr(srv, "_validate_document", mock_validate)
    monkeypatch.setattr(
        srv, "server",
        _make_mock_server_with_docs({"file:///consumer.cmd": "cdm revalidate\n"}),
    )
    srv._macro_registry = MacroRegistry()

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Created),
        ]
    )
    srv.did_change_watched_files(params)

    assert "file:///consumer.cmd" in validated_uris, (
        "did_change_watched_files should re-validate open documents after a registry change"
    )


def test_did_change_watched_files_changed_removes_command_when_no_user_entered_command(
    tmp_path, monkeypatch
):
    """If an updated .mac file no longer has !USER_ENTERED_COMMAND, its entry must be removed."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition

    mac_path = tmp_path / "tool.mac"
    # Write the file WITHOUT a USER_ENTERED_COMMAND header
    mac_path.write_text("! plain macro with no command header\npart create\n", encoding="utf-8")

    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm stale", parameters={},
                                 source_file=str(mac_path)))
    assert reg.has_command("cdm stale"), "Precondition: stale entry exists"

    monkeypatch.setattr(srv, "server", _make_mock_server_with_docs())
    srv._macro_registry = reg

    params = types.DidChangeWatchedFilesParams(
        changes=[
            types.FileEvent(uri=mac_path.as_uri(), type=types.FileChangeType.Changed),
        ]
    )
    srv.did_change_watched_files(params)

    assert not reg.has_command("cdm stale"), (
        "Stale entry should be removed when the file no longer has !USER_ENTERED_COMMAND"
    )


def test_find_references_no_references_in_index(tmp_path, monkeypatch):
    """find_references returns empty list when no invocations are indexed."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    from adams_cmd_lsp.references import MacroIndex

    mac_file = tmp_path / "wear.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm wear\n", encoding="utf-8")
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={},
                                 source_file=str(mac_file), line=0))

    uri = "file:///wear.mac"
    text = "!USER_ENTERED_COMMAND cdm wear\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    srv._macro_index = MacroIndex()  # empty index

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=0),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    assert result == []


def test_on_initialized_scans_workspace_when_enabled(tmp_path, monkeypatch):
    """on_initialized must scan for macros when _scan_workspace_macros=True."""
    from adams_cmd_lsp.macros import MacroRegistry

    mac_file = tmp_path / "tool.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm init_scan\n", encoding="utf-8")

    monkeypatch.setattr(srv, "server", _make_mock_server(tmp_path))

    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = True
    srv._macro_patterns = ["**/*.mac"]
    srv._macro_ignore_patterns = []
    srv._workspace_roots = []

    srv.on_initialized(types.InitializedParams())

    assert srv._macro_registry.has_command("cdm init_scan"), (
        "on_initialized should scan and register macros when scan is enabled"
    )


def test_on_initialized_logs_discovered_macros(tmp_path, monkeypatch):
    """on_initialized must log the list of discovered macros to the output panel."""
    from adams_cmd_lsp.macros import MacroRegistry

    (tmp_path / "tool.mac").write_text("!USER_ENTERED_COMMAND cdm log_test\n", encoding="utf-8")
    (tmp_path / "other.mac").write_text("!USER_ENTERED_COMMAND cdm log_other\n", encoding="utf-8")

    log_messages = []
    mock_server = _make_mock_server(tmp_path)
    mock_server.window_log_message = lambda params: log_messages.append(params.message)
    monkeypatch.setattr(srv, "server", mock_server)

    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = True
    srv._macro_patterns = ["**/*.mac"]
    srv._macro_ignore_patterns = []
    srv._workspace_roots = []

    srv.on_initialized(types.InitializedParams())

    combined = "\n".join(log_messages)
    assert "cdm log_test" in combined, "Log should mention discovered macro commands"
    assert "cdm log_other" in combined, "Log should mention all discovered macro commands"
    assert "macro(s) discovered" in combined, "Log should include discovery count"


def test_on_initialized_no_scan_when_disabled(tmp_path, monkeypatch):
    """on_initialized must NOT scan for macros when _scan_workspace_macros=False."""
    from adams_cmd_lsp.macros import MacroRegistry

    mac_file = tmp_path / "tool.mac"
    mac_file.write_text("!USER_ENTERED_COMMAND cdm should_not_find\n", encoding="utf-8")

    monkeypatch.setattr(srv, "server", _make_mock_server(tmp_path))

    srv._macro_registry = MacroRegistry()
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    srv.on_initialized(types.InitializedParams())

    assert not srv._macro_registry.has_command("cdm should_not_find"), (
        "Scan should not happen when _scan_workspace_macros=False"
    )


# ---------------------------------------------------------------------------
# _validate_document — show_macro_hint forwarding (G3)
# ---------------------------------------------------------------------------

def test_validate_document_forwards_show_macro_hint(monkeypatch):
    """_validate_document must forward _macro_show_hint=False to lint_text."""
    received_hints = []

    def mock_lint_text(text, schema=None, min_severity=None, macro_registry=None, show_macro_hint=True, ude_registry=None):
        received_hints.append(show_macro_hint)
        return []

    def mock_publish(params):
        pass

    monkeypatch.setattr(srv, "lint_text", mock_lint_text)
    monkeypatch.setattr(srv.server, "text_document_publish_diagnostics", mock_publish)

    srv._macro_show_hint = False  # non-default value to verify it is forwarded
    srv._schema = Schema.load()

    srv._validate_document("file:///test.cmd", "model create\n")
    assert received_hints == [False], (
        f"show_macro_hint should be forwarded as False, got: {received_hints}"
    )


# ---------------------------------------------------------------------------
# on_initialized — _build_index_for_workspace call-count regression
# ---------------------------------------------------------------------------

def test_on_initialized_calls_build_index_exactly_once_scan_disabled(tmp_path, monkeypatch):
    """_build_index_for_workspace must be called exactly once when scan is OFF."""
    from adams_cmd_lsp.macros import MacroRegistry

    call_count = []

    def fake_build(paths):
        call_count.append(paths)

    monkeypatch.setattr(srv, "server", _make_mock_server(tmp_path))
    monkeypatch.setattr(srv, "_build_index_for_workspace", fake_build)
    monkeypatch.setattr(srv, "_macro_registry", MacroRegistry())
    monkeypatch.setattr(srv, "_scan_workspace_macros", False)
    monkeypatch.setattr(srv, "_macro_patterns", ["**/*.mac"])
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_workspace_roots", [])
    monkeypatch.setattr(srv, "_background_scans", True)  # as in the real server

    srv.on_initialized(types.InitializedParams())
    assert srv.wait_for_workspace_scan(timeout=10)

    assert len(call_count) == 1, (
        f"_build_index_for_workspace should be called exactly once, got {len(call_count)}"
    )
    from pathlib import Path
    assert [Path(p) for p in call_count[0]] == [tmp_path], (
        f"_build_index_for_workspace should receive the workspace path, got {call_count[0]}"
    )


def test_on_initialized_calls_build_index_exactly_once_scan_enabled(tmp_path, monkeypatch):
    """_build_index_for_workspace must be called exactly once when scan is ON."""
    from adams_cmd_lsp.macros import MacroRegistry

    call_count = []

    def fake_build(paths):
        call_count.append(paths)

    monkeypatch.setattr(srv, "server", _make_mock_server(tmp_path))
    monkeypatch.setattr(srv, "_build_index_for_workspace", fake_build)
    monkeypatch.setattr(srv, "_macro_registry", MacroRegistry())
    monkeypatch.setattr(srv, "_scan_workspace_macros", True)
    monkeypatch.setattr(srv, "_macro_patterns", ["**/*.mac"])
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_workspace_roots", [])
    monkeypatch.setattr(srv, "_background_scans", True)  # as in the real server

    srv.on_initialized(types.InitializedParams())
    assert srv.wait_for_workspace_scan(timeout=10)

    assert len(call_count) == 1, (
        f"_build_index_for_workspace should be called exactly once, got {len(call_count)}"
    )
    from pathlib import Path
    assert [Path(p) for p in call_count[0]] == [tmp_path], (
        f"_build_index_for_workspace should receive the workspace path, got {call_count[0]}"
    )


# ---------------------------------------------------------------------------
# main() — _macro_index reinitialization regression
# ---------------------------------------------------------------------------

def test_main_reinitializes_macro_index(monkeypatch):
    """main() must replace _macro_index with a fresh MacroIndex, discarding stale data.

    All module-level globals mutated by main() are restored through monkeypatch so that
    this test does not leak state into subsequent tests.
    """
    import sys
    from adams_cmd_lsp.references import MacroIndex, MacroReference

    # Capture originals via monkeypatch so teardown restores them automatically
    monkeypatch.setattr(srv, "_schema", srv._schema)
    monkeypatch.setattr(srv, "_macro_registry", srv._macro_registry)
    monkeypatch.setattr(srv, "_macro_index", MacroIndex())
    monkeypatch.setattr(srv, "_macro_patterns", list(srv._macro_patterns))
    monkeypatch.setattr(srv, "_macro_ignore_patterns", list(srv._macro_ignore_patterns))
    monkeypatch.setattr(srv, "_scan_workspace_macros", srv._scan_workspace_macros)
    monkeypatch.setattr(srv, "_macro_show_hint", srv._macro_show_hint)
    monkeypatch.setattr(srv, "_workspace_roots", list(srv._workspace_roots))

    # Populate the index with stale data
    stale_ref = MacroReference(command_key="stale cmd", line=0, column=0, end_column=9)
    srv._macro_index.update_file("/old/file.cmd", [stale_ref])
    assert srv._macro_index.total_references() > 0, "Precondition: index has stale data"

    # Stub out server startup and argparse argv so main() returns without blocking
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp"])
    monkeypatch.setattr(srv.server, "start_io", lambda: None)

    srv.main()

    assert isinstance(srv._macro_index, MacroIndex), "_macro_index should be a MacroIndex"
    assert srv._macro_index.total_references() == 0, (
        "main() should reset _macro_index to an empty state"
    )


# ---------------------------------------------------------------------------
# main() — cancel-warning logging filter
# ---------------------------------------------------------------------------

@pytest.fixture
def _main_with_stubbed_startup(monkeypatch):
    """Call main() with server startup stubbed out and restore logger filters afterward."""
    import logging
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp"])
    monkeypatch.setattr(srv.server, "start_io", lambda: None)
    srv.main()
    logger = logging.getLogger("pygls.protocol.json_rpc")
    yield logger
    logger.filters = [f for f in logger.filters if type(f).__name__ != "_SuppressCancelWarning"]


def test_cancel_warning_filter_suppresses_matching_message(_main_with_stubbed_startup):
    """_SuppressCancelWarning.filter() must return False for cancel-notification messages."""
    import logging
    logger = _main_with_stubbed_startup

    cancel_filters = [f for f in logger.filters if type(f).__name__ == "_SuppressCancelWarning"]
    assert cancel_filters, "main() should have installed a _SuppressCancelWarning filter"

    flt = cancel_filters[0]
    record = logging.LogRecord(
        name="pygls.protocol.json_rpc",
        level=logging.WARNING,
        pathname="",
        lineno=0,
        msg='Cancel notification for unknown message id "%s"',
        args=("42",),
        exc_info=None,
    )
    assert flt.filter(record) is False, (
        "filter() should suppress 'Cancel notification for unknown message id' warnings"
    )


def test_cancel_warning_filter_passes_other_messages(_main_with_stubbed_startup):
    """_SuppressCancelWarning.filter() must return True for unrelated log records."""
    import logging
    logger = _main_with_stubbed_startup

    cancel_filters = [f for f in logger.filters if type(f).__name__ == "_SuppressCancelWarning"]
    assert cancel_filters, "Precondition: filter must be installed"

    flt = cancel_filters[0]
    record = logging.LogRecord(
        name="pygls.protocol.json_rpc",
        level=logging.WARNING,
        pathname="",
        lineno=0,
        msg="Ignoring notification for unknown method %r",
        args=("someMethod",),
        exc_info=None,
    )
    assert flt.filter(record) is True, (
        "filter() should pass through unrelated log records"
    )


# ---------------------------------------------------------------------------
# _update_doc_cache / _get_doc_cache
# ---------------------------------------------------------------------------

def test_update_doc_cache_populates_symbols():
    """_update_doc_cache must populate the cache with a SymbolTable."""
    from adams_cmd_lsp.symbols import SymbolTable
    srv._schema = Schema.load()
    uri = "file:///test_cache.cmd"
    srv._doc_cache.pop(uri, None)
    text = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
    srv._update_doc_cache(uri, text)
    cached = srv._doc_cache.get(uri)
    assert cached is not None
    statements, symbols = cached
    assert isinstance(symbols, SymbolTable)
    assert symbols.has(".m.p.mkr1")


def test_update_doc_cache_noop_without_schema():
    """_update_doc_cache must be a no-op when _schema is None."""
    srv._schema = None
    uri = "file:///nocache.cmd"
    srv._doc_cache.pop(uri, None)
    srv._update_doc_cache(uri, "model create model_name=m\n")
    assert uri not in srv._doc_cache


def test_get_doc_cache_builds_on_demand():
    """_get_doc_cache must build and return the cache when text is supplied."""
    srv._schema = Schema.load()
    uri = "file:///demand.cmd"
    srv._doc_cache.pop(uri, None)
    text = "part create rigid_body name_and_position part_name = .m.P1\n"
    statements, symbols = srv._get_doc_cache(uri, text)
    assert statements is not None
    assert symbols is not None
    assert symbols.has(".m.P1")


def test_get_doc_cache_returns_none_without_text():
    """_get_doc_cache returns (None, None) when no text is supplied and cache is empty."""
    srv._schema = Schema.load()
    uri = "file:///no_text.cmd"
    srv._doc_cache.pop(uri, None)
    stmts, syms = srv._get_doc_cache(uri)
    assert stmts is None
    assert syms is None


# ---------------------------------------------------------------------------
# _get_object_at_position
# ---------------------------------------------------------------------------

def test_get_object_at_position_on_definition():
    """Cursor on a new_object arg value must return 'definition'."""
    srv._schema = Schema.load()
    text = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    from adams_cmd_lsp.symbols import build_symbol_table
    stmts = _parse(text)
    _resolve_command_keys(stmts, srv._schema)
    symbols = build_symbol_table(stmts, srv._schema)
    # ".m.p.mkr1" appears at some column on line 0 — scan the text to find it
    col = text.index(".m.p.mkr1")
    result = srv._get_object_at_position(stmts, srv._schema, symbols, 0, col)
    assert result is not None
    kind, name, v_line, v_col, v_end_col = result
    assert kind == "definition"
    assert name == ".m.p.mkr1"


def test_get_object_at_position_on_reference():
    """Cursor on an existing_object arg value must return 'reference'."""
    srv._schema = Schema.load()
    text = "constraint create joint fixed joint_name=.m.f1 i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    from adams_cmd_lsp.symbols import build_symbol_table
    stmts = _parse(text)
    _resolve_command_keys(stmts, srv._schema)
    symbols = build_symbol_table(stmts, srv._schema)
    col = text.index(".m.p.mkr1")
    result = srv._get_object_at_position(stmts, srv._schema, symbols, 0, col)
    assert result is not None
    kind, name, v_line, v_col, v_end_col = result
    assert kind == "reference"
    assert name == ".m.p.mkr1"


def test_get_object_at_position_out_of_range():
    """Cursor not on any arg value must return None."""
    srv._schema = Schema.load()
    text = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    from adams_cmd_lsp.symbols import build_symbol_table
    stmts = _parse(text)
    _resolve_command_keys(stmts, srv._schema)
    symbols = build_symbol_table(stmts, srv._schema)
    # Column 0 is on "marker" — the command keyword, not a value
    result = srv._get_object_at_position(stmts, srv._schema, symbols, 0, 0)
    assert result is None


def test_get_object_at_position_skips_eval():
    """Cursor on an eval() value must return None."""
    srv._schema = Schema.load()
    text = "marker create marker_name = (eval(.m.p // '.cm')) location = 0,0,0\n"
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    from adams_cmd_lsp.symbols import build_symbol_table
    stmts = _parse(text)
    _resolve_command_keys(stmts, srv._schema)
    symbols = build_symbol_table(stmts, srv._schema)
    col = text.index("(eval")
    result = srv._get_object_at_position(stmts, srv._schema, symbols, 0, col)
    assert result is None


# ---------------------------------------------------------------------------
# goto_definition — Adams object navigation
# ---------------------------------------------------------------------------

def test_goto_definition_jumps_to_marker_definition(monkeypatch):
    """Ctrl+clicking a marker reference must navigate to the create command."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    # Cursor on ".m.p.mkr1" in the i_marker= argument on line 1
    col = text.splitlines()[1].index(".m.p.mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=1, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate to the marker definition"
    assert len(result) == 1
    link = result[0]
    assert link.target_uri == uri
    assert link.target_selection_range.start.line == 0  # marker create is on line 0
    # originSelectionRange must cover the value text
    assert link.origin_selection_range.start.line == 1
    assert link.origin_selection_range.start.character == col


def test_goto_definition_leaf_name_fallback(monkeypatch):
    """Navigating from a leaf-only reference must resolve via leaf-name lookup."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    # leaf name "mkr1" is used as i_marker (without full path)
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=mkr1 j_marker=.m.ground.cm\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    col = text.splitlines()[1].index("mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=1, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Leaf-name lookup must resolve mkr1 to .m.p.mkr1 definition"
    link = result[0]
    assert link.target_selection_range.start.line == 0


def test_goto_definition_on_definition_no_refs_returns_none(monkeypatch):
    """Ctrl+clicking a definition with no references must return None."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    # Only a definition, no existing_object references to it
    text = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    col = text.index(".m.p.mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col),
    )
    result = srv.goto_definition(params)
    assert result is None, "No references exist, so goto_definition should return None"


def test_goto_definition_on_definition_returns_references(monkeypatch):
    """Ctrl+clicking a definition with references must navigate to those references."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    # Cursor on the definition value (marker_name= arg on line 0)
    col = text.splitlines()[0].index(".m.p.mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Definition with references should navigate to them"
    target_lines = [link.target_range.start.line for link in result]
    # The i_marker reference is on line 1; definition line (0) must not appear
    assert 1 in target_lines, f"Expected reference on line 1, got: {target_lines}"
    assert 0 not in target_lines, "Definition site must not appear in reference results"


def test_goto_definition_on_definition_cross_file_references(monkeypatch, tmp_path):
    """Ctrl+clicking a definition must include cross-file references from _object_index."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex, IndexedReference

    uri = "file:///file_a.cmd"
    # Current file: only the definition
    text_a = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"

    # Other file: references the marker
    other_path = str(tmp_path / "file_b.cmd")
    (tmp_path / "file_b.cmd").write_text(
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(srv, "server", _make_mock_doc(text_a, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._object_index.update_file(
        other_path,
        [],
        [IndexedReference(
            name=".m.p.mkr1", object_type="Marker",
            line=0, column=0, end_column=10,
            source_file=other_path,
        )],
    )
    srv._doc_cache.pop(uri, None)

    col = text_a.index(".m.p.mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Expected cross-file reference LocationLink"
    cross_uris = [link.target_uri for link in result if "file_b" in link.target_uri]
    assert len(cross_uris) >= 1, f"Expected a LocationLink pointing to file_b, got: {[l.target_uri for l in result]}"


# ---------------------------------------------------------------------------
# find_references — Adams object navigation
# ---------------------------------------------------------------------------

def test_find_references_finds_marker_usages(monkeypatch):
    """find_references on a marker create must return all usage sites."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.references import MacroIndex
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._macro_index = MacroIndex()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    # Cursor on ".m.p.mkr1" in the marker_name= argument (definition site, line 0)
    col = text.splitlines()[0].index(".m.p.mkr1")
    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    # Must include the i_marker reference on line 1
    ref_lines = [loc.range.start.line for loc in result]
    assert 1 in ref_lines, f"Expected reference on line 1, got lines: {ref_lines}"


def test_find_references_include_declaration_for_object(monkeypatch):
    """include_declaration=True must also return the object's definition location."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.references import MacroIndex
    from adams_cmd_lsp.object_index import ObjectIndex
    uri = "file:///model.cmd"
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._macro_index = MacroIndex()
    srv._object_index = ObjectIndex()
    srv._doc_cache.pop(uri, None)

    col = text.splitlines()[0].index(".m.p.mkr1")
    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    ref_lines = [loc.range.start.line for loc in result]
    # Must include both the definition (line 0) and the usage (line 1)
    assert 0 in ref_lines, "include_declaration=True must add the definition location"
    assert 1 in ref_lines, "Reference on line 1 must still be included"


# ---------------------------------------------------------------------------
# document_symbol
# ---------------------------------------------------------------------------

def test_document_symbol_returns_created_objects(monkeypatch):
    """document_symbol must return a SymbolInformation for each created object."""
    uri = "file:///model.cmd"
    text = (
        "model create model_name = my_model\n"
        "part create rigid_body name_and_position part_name = my_model.PART_1\n"
        "marker create marker_name = my_model.PART_1.CM location = 0,0,0\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._doc_cache.pop(uri, None)

    params = types.DocumentSymbolParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
    )
    result = srv.document_symbol(params)
    assert len(result) > 0, "Expected at least one symbol"
    names = [s.name for s in result]
    assert any("PART_1" in n for n in names)
    assert any("CM" in n for n in names)
    # Builtins must be excluded
    assert not any(n.lower().lstrip('.') == "ground" for n in names)


def test_document_symbol_correct_kinds(monkeypatch):
    """document_symbol must use correct SymbolKind for Part and Marker."""
    uri = "file:///model.cmd"
    text = (
        "part create rigid_body name_and_position part_name = .m.P1\n"
        "marker create marker_name = .m.P1.CM location = 0,0,0\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._doc_cache.pop(uri, None)

    params = types.DocumentSymbolParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
    )
    result = srv.document_symbol(params)
    by_name = {s.name: s for s in result}

    part_sym = by_name.get(".m.P1") or by_name.get("m.P1")
    marker_sym = by_name.get(".m.P1.CM") or by_name.get("m.P1.CM")

    if part_sym:
        assert part_sym.kind == types.SymbolKind.Class
    if marker_sym:
        assert marker_sym.kind == types.SymbolKind.Field


def test_document_symbol_empty_file(monkeypatch):
    """document_symbol must return empty list for a comment-only file."""
    uri = "file:///empty.cmd"
    text = "! just a comment\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._doc_cache.pop(uri, None)

    params = types.DocumentSymbolParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
    )
    result = srv.document_symbol(params)
    # Only builtins in the table — document_symbol must exclude them
    assert result == []


# ---------------------------------------------------------------------------
# _refresh_object_index_for_file — direct tests
# ---------------------------------------------------------------------------

def test_refresh_object_index_for_file_indexes_definitions():
    """_refresh_object_index_for_file must index definitions into _object_index."""
    from adams_cmd_lsp.object_index import ObjectIndex
    srv._schema = Schema.load()
    srv._object_index = ObjectIndex()
    text = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
    # Use a synthetic path; no real file needed
    srv._refresh_object_index_for_file("file:///synth.cmd", text)
    defs = srv._object_index.get_definitions(".m.p.mkr1")
    assert len(defs) == 1, f"Expected 1 definition, got {len(defs)}"
    assert defs[0].object_type == "Marker"


def test_refresh_object_index_for_file_indexes_references():
    """_refresh_object_index_for_file must also index reference sites."""
    from adams_cmd_lsp.object_index import ObjectIndex
    srv._schema = Schema.load()
    srv._object_index = ObjectIndex()
    text = (
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )
    srv._refresh_object_index_for_file("file:///synth.cmd", text)
    refs = srv._object_index.get_references(".m.p.mkr1")
    assert len(refs) == 1, f"Expected 1 reference, got {len(refs)}"


def test_refresh_object_index_for_file_noop_without_schema():
    """_refresh_object_index_for_file must be a no-op when _schema is None."""
    from adams_cmd_lsp.object_index import ObjectIndex
    srv._schema = None
    srv._object_index = ObjectIndex()
    srv._refresh_object_index_for_file(
        "file:///synth.cmd", "marker create marker_name = .m.p.mkr1\n"
    )
    assert srv._object_index.total_definitions() == 0


# ---------------------------------------------------------------------------
# Cross-file Go to Definition and Find All References
# ---------------------------------------------------------------------------

def test_goto_definition_cross_file(monkeypatch, tmp_path):
    """goto_definition must navigate to a definition stored in _object_index (cross-file)."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.object_index import ObjectIndex, IndexedDefinition

    # "current" file: only a reference to .m.p.mkr1
    uri_a = "file:///file_a.cmd"
    text_a = (
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n"
    )

    # "other" file where .m.p.mkr1 was defined (stored in the object index)
    other_path = str(tmp_path / "file_b.cmd")
    (tmp_path / "file_b.cmd").write_text(
        "marker create marker_name = .m.p.mkr1 location = 0,0,0\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(srv, "server", _make_mock_doc(text_a, uri_a))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._object_index = ObjectIndex()
    srv._object_index.update_file(
        other_path,
        [IndexedDefinition(name=".m.p.mkr1", object_type="Marker", line=0, source_file=other_path)],
        [],
    )
    srv._doc_cache.pop(uri_a, None)

    col = text_a.index(".m.p.mkr1")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri_a),
        position=types.Position(line=0, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Expected cross-file LocationLink"
    assert len(result) == 1
    link = result[0]
    # target must point to the OTHER file, not the current one
    assert "file_a" not in link.target_uri
    assert "file_b" in link.target_uri
    assert link.target_selection_range.start.line == 0


def test_find_references_cross_file(monkeypatch, tmp_path):
    """find_references must include references stored in _object_index (cross-file)."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.references import MacroIndex
    from adams_cmd_lsp.object_index import ObjectIndex, IndexedReference

    # "current" file: the definition site
    uri_a = "file:///file_a.cmd"
    text_a = "marker create marker_name = .m.p.mkr1 location = 0,0,0\n"

    # "other" file that references the marker (stored in object index)
    other_path = str(tmp_path / "file_b.cmd")
    (tmp_path / "file_b.cmd").write_text(
        "constraint create joint fixed joint_name=.m.f1 "
        "i_marker=.m.p.mkr1 j_marker=.m.ground.cm\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(srv, "server", _make_mock_doc(text_a, uri_a))
    srv._schema = Schema.load()
    srv._macro_registry = MacroRegistry()
    srv._macro_index = MacroIndex()
    srv._object_index = ObjectIndex()
    srv._object_index.update_file(
        other_path,
        [],
        [IndexedReference(
            name=".m.p.mkr1", object_type="Marker",
            line=0, column=0, end_column=10,
            source_file=other_path,
        )],
    )
    srv._doc_cache.pop(uri_a, None)

    # cursor on the definition (.m.p.mkr1 in marker_name=)
    col = text_a.index(".m.p.mkr1")
    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri_a),
        position=types.Position(line=0, character=col),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    # Must include the cross-file reference from file_b
    cross_uris = [loc.uri for loc in result if "file_b" in loc.uri]
    assert len(cross_uris) >= 1, (
        f"Expected at least one cross-file reference in file_b, got uris: {[l.uri for l in result]}"
    )


# ---------------------------------------------------------------------------
# $variable navigation helpers (unit tests)
# ---------------------------------------------------------------------------

def test_get_dollar_var_at_position_basic():
    """_get_dollar_var_at_position returns the $var token when cursor is within it."""
    line_text = "var set var=$_self.model obj=.m"
    result = srv._get_dollar_var_at_position(line_text, 12)  # cursor on '$'
    assert result is not None
    token, col, end_col = result
    assert token == "$_self.model"
    assert line_text[col:end_col] == "$_self.model"


def test_get_dollar_var_at_position_mid_token():
    """Cursor in the middle of the $var token is still matched."""
    line_text = "var set var=$_self.model obj=.m"
    # cursor at 'l' in 'model'
    result = srv._get_dollar_var_at_position(line_text, 20)
    assert result is not None
    token, _, _ = result
    assert token == "$_self.model"


def test_get_dollar_var_at_position_with_attribute_chain():
    """$var followed by attribute access still returns the full token."""
    line_text = "(eval($_self.model.object_value.name))"
    result = srv._get_dollar_var_at_position(line_text, 6)
    assert result is not None
    token, col, end_col = result
    assert token == "$_self.model.object_value.name"


def test_get_dollar_var_at_position_no_dollar():
    """Returns None when cursor is not within a $variable token."""
    result = srv._get_dollar_var_at_position("model create model_name=.m", 10)
    assert result is None


# ---------------------------------------------------------------------------
# _get_dollar_var_segment_at_position unit tests
# ---------------------------------------------------------------------------

def test_get_dollar_var_segment_first_segment():
    """Cursor on the first segment ('$model') returns only that segment's span."""
    line_text = "mass=(eval($model.arm2_len))"
    col = line_text.index("$model")
    result = srv._get_dollar_var_segment_at_position(line_text, col)
    assert result is not None
    full_token, seg_col, seg_end_col, tok_col, tok_end_col = result
    assert full_token == "$model.arm2_len"
    assert line_text[seg_col:seg_end_col] == "$model"
    assert line_text[tok_col:tok_end_col] == "$model.arm2_len"


def test_get_dollar_var_segment_second_segment():
    """Cursor on 'arm2_len' inside '$model.arm2_len' returns only that segment."""
    line_text = "mass=(eval($model.arm2_len))"
    col = line_text.index("arm2_len")
    result = srv._get_dollar_var_segment_at_position(line_text, col)
    assert result is not None
    full_token, seg_col, seg_end_col, tok_col, tok_end_col = result
    assert full_token == "$model.arm2_len"
    assert line_text[seg_col:seg_end_col] == "arm2_len"
    assert line_text[tok_col:tok_end_col] == "$model.arm2_len"


def test_get_dollar_var_segment_three_part_token():
    """Three-segment token '$_self.model.name' — cursor on middle segment."""
    line_text = "x=(eval($_self.model.name))"
    col = line_text.index("model")
    result = srv._get_dollar_var_segment_at_position(line_text, col)
    assert result is not None
    full_token, seg_col, seg_end_col, tok_col, tok_end_col = result
    assert full_token == "$_self.model.name"
    assert line_text[seg_col:seg_end_col] == "model"


def test_get_dollar_var_segment_no_dot():
    """Single-segment token '$model' — cursor on the only segment."""
    line_text = "part_name=$model"
    col = line_text.index("$model")
    result = srv._get_dollar_var_segment_at_position(line_text, col)
    assert result is not None
    full_token, seg_col, seg_end_col, tok_col, tok_end_col = result
    assert full_token == "$model"
    assert line_text[seg_col:seg_end_col] == "$model"
    assert seg_col == tok_col
    assert seg_end_col == tok_end_col


def test_get_dollar_var_segment_returns_none_outside_token():
    """Returns None when cursor is not within any $variable token."""
    result = srv._get_dollar_var_segment_at_position("model create", 5)
    assert result is None


def test_find_variable_references_in_text():
    """_find_variable_references_in_text finds all occurrences of the var."""
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.py_str)), (eval($_self.model.name))\n"
    )
    results = srv._find_variable_references_in_text(text, "$_self.model")
    lines = [r[0] for r in results]
    # Should appear on line 0 (definition) and line 2 (inside eval)
    assert 0 in lines
    assert 2 in lines


def test_find_variable_references_no_false_positive_longer_name():
    """$_self.model must not match $_self.model_name."""
    text = "var set var=$_self.model_name str=x\nvar set var=$_self.model obj=.m\n"
    results = srv._find_variable_references_in_text(text, "$_self.model")
    cols_per_line = {r[0]: r[1] for r in results}
    # Line 0 should NOT be a match (it's $_self.model_name)
    assert 0 not in cols_per_line
    # Line 1 IS a match
    assert 1 in cols_per_line


# ---------------------------------------------------------------------------
# $variable goto_definition (integration tests)
# ---------------------------------------------------------------------------

def test_goto_definition_dollar_var_reference_jumps_to_def(monkeypatch):
    """Ctrl+Click on 'model' segment in $_self.model.name navigates to var set definition."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    # Cursor on 'model' segment in $_self.model.name (inside the eval expression)
    line2_text = text.splitlines()[2]
    col = line2_text.index("$_self.model")  # first occurrence is inside str=(eval(...))

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=2, character=col + 7),  # on 'model' segment
    )
    result = srv.goto_definition(params)
    assert result is not None and len(result) == 1, (
        f"Expected exactly 1 LocationLink, got: {result}"
    )
    link = result[0]
    # target should be line 0 (var set var=$_self.model)
    assert link.target_range.start.line == 0, (
        f"Expected target line 0 (definition), got line {link.target_range.start.line}"
    )


def test_goto_definition_dollar_var_definition_site_returns_references(monkeypatch):
    """Ctrl+Click on var set var=$var definition site returns references."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    # Cursor on $_self.model in its var set definition (line 0)
    col = text.splitlines()[0].index("$_self.model")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 2),
    )
    result = srv.goto_definition(params)
    # Should return the reference on line 2
    assert result is not None and len(result) >= 1, (
        f"Expected references from definition site, got: {result}"
    )
    target_lines = {link.target_range.start.line for link in result}
    assert 2 in target_lines, f"Expected reference on line 2, got lines {target_lines}"


def test_goto_definition_dollar_var_undefined_returns_none(monkeypatch):
    """Ctrl+Click on undeclared $variable returns None."""
    uri = "file:///test.cmd"
    text = "var set var=$_self.py_str str=(eval($_self.undeclared))\n"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    col = text.index("$_self.undeclared")
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 3),
    )
    result = srv.goto_definition(params)
    assert result is None


# ---------------------------------------------------------------------------
# $variable find_references (integration tests)
# ---------------------------------------------------------------------------

def test_find_references_dollar_var_from_reference(monkeypatch):
    """Shift+F12 on a $variable reference returns all occurrences."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    line2_text = text.splitlines()[2]
    col = line2_text.index("$_self.model")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=2, character=col + 7),  # on 'model' segment
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    lines = [loc.range.start.line for loc in result]
    assert 0 in lines, "Expected definition line 0 to be included with include_declaration=True"
    assert 2 in lines, "Expected line 2 as a reference"


def test_find_references_dollar_var_from_definition_site(monkeypatch):
    """Shift+F12 on variable_name def site returns all references."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    col = text.splitlines()[0].index("$_self.model")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 2),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    lines = [loc.range.start.line for loc in result]
    assert 2 in lines, f"Expected reference on line 2, got {lines}"


# ---------------------------------------------------------------------------
# Boundary / edge-case tests (guard off-by-one, null arg.value, etc.)
# ---------------------------------------------------------------------------

def test_get_dollar_var_at_position_cursor_just_past_end():
    """Cursor one character past the token end must NOT match."""
    line_text = "var set var=$_self.model obj=.m"
    # '$_self.model' starts at 12, len=12, so exclusive end = 24
    result = srv._get_dollar_var_at_position(line_text, 24)
    assert result is None, f"Should be None (cursor at exclusive end), got {result}"


def test_get_dollar_var_at_position_cursor_at_last_char():
    """Cursor on the last character of the token IS within the token."""
    line_text = "var set var=$_self.model obj=.m"
    # '$_self.model' occupies [12, 24), last char index = 23
    result = srv._get_dollar_var_at_position(line_text, 23)
    assert result is not None
    token, _, _ = result
    assert token == "$_self.model"


def test_find_variable_def_at_position_cursor_just_past_end():
    """Cursor one position past the variable_name arg end must return None."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = "var set var=$_self.model obj=.demo_model\n"
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    col = text.index("$_self.model")
    val_len = len("$_self.model")
    result = srv._find_variable_def_at_position(stmts, schema, 0, col + val_len)
    assert result is None, f"Cursor past end should return None, got {result}"


def test_find_variable_def_at_position_cursor_at_last_char():
    """Cursor on the last character of the variable_name arg IS valid."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = "var set var=$_self.model obj=.demo_model\n"
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    col = text.index("$_self.model")
    val_len = len("$_self.model")
    result = srv._find_variable_def_at_position(stmts, schema, 0, col + val_len - 1)
    assert result is not None
    var_name, _, _, _ = result
    assert var_name == "$_self.model"


def test_find_variable_definition_null_arg_value():
    """_find_variable_definition_in_statements handles None arg.value gracefully."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = "var set var=$_self.model obj=.demo_model\n"
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    # Inject a statement with a None-value argument to simulate malformed CMD
    for stmt in stmts:
        for arg in stmt.arguments:
            original = arg.value
            arg.value = None  # force the null path
            try:
                # Must not raise AttributeError; injected arg has None value so no match
                result = srv._find_variable_definition_in_statements(stmts, schema, "$_self.model")
                assert result is None, f"Null arg.value should cause a miss, got {result}"
            finally:
                arg.value = original  # restore
            break
        break


def test_find_variable_definition_prefix_reduction_three_parts():
    """_find_variable_definition_in_statements reduces a 3-part chain correctly."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = "var set var=$_self.model obj=.demo_model\n"
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    # Token '$_self.model.object_value.name' — only '$_self.model' is defined
    result = srv._find_variable_definition_in_statements(stmts, schema, "$_self.model.object_value.name")
    assert result is not None, "Should find definition via prefix reduction"
    matched_name, def_line, _, _ = result
    assert matched_name == "$_self.model"
    assert def_line == 0


# ---------------------------------------------------------------------------
# include_declaration=True tests (no duplicate location)
# ---------------------------------------------------------------------------

def test_find_references_dollar_var_include_declaration_no_duplicates(monkeypatch):
    """include_declaration=True must not produce duplicate locations."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    col = text.splitlines()[0].index("$_self.model")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 2),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    # All (line, char) pairs must be unique — no duplicates
    positions = [(loc.range.start.line, loc.range.start.character) for loc in result]
    assert len(positions) == len(set(positions)), (
        f"Duplicate locations found: {positions}"
    )
    lines = [loc.range.start.line for loc in result]
    assert 0 in lines  # declaration is included (it's an occurrence of $var)
    assert 2 in lines  # reference in eval()


def test_find_references_dollar_var_from_reference_include_declaration_no_duplicates(monkeypatch):
    """include_declaration=True from a reference site must not duplicate any location."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    line2_text = text.splitlines()[2]
    col = line2_text.index("$_self.model")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=2, character=col + 2),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    positions = [(loc.range.start.line, loc.range.start.character) for loc in result]
    assert len(positions) == len(set(positions)), (
        f"Duplicate locations found: {positions}"
    )


def test_find_references_dollar_var_exclude_declaration(monkeypatch):
    """include_declaration=False excludes the definition; True includes it."""
    uri = "file:///test.cmd"
    text = (
        "var set var=$_self.model obj=.demo_model\n"
        "\n"
        "var set var=$_self.py_str str=(eval($_self.model.name))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._doc_cache.pop(uri, None)

    col = text.splitlines()[0].index("$_self.model")

    # include_declaration=False: definition (line 0) must not appear
    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 2),
        context=types.ReferenceContext(include_declaration=False),
    )
    result = srv.find_references(params)
    lines = [loc.range.start.line for loc in result]
    def_col = col
    def_positions = [
        (loc.range.start.line, loc.range.start.character)
        for loc in result
        if loc.range.start.line == 0 and loc.range.start.character == def_col
    ]
    assert def_positions == [], (
        f"include_declaration=False: definition should be excluded, got {def_positions}"
    )
    assert 2 in lines, f"include_declaration=False: ref on line 2 missing from {lines}"

    # include_declaration=True: definition (line 0) MUST appear, no duplicates
    srv._doc_cache.pop(uri, None)
    params_incl = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=col + 2),
        context=types.ReferenceContext(include_declaration=True),
    )
    result_incl = srv.find_references(params_incl)
    lines_incl = [loc.range.start.line for loc in result_incl]
    positions_incl = [
        (loc.range.start.line, loc.range.start.character) for loc in result_incl
    ]
    assert len(positions_incl) == len(set(positions_incl)), (
        f"include_declaration=True: duplicates found: {positions_incl}"
    )
    assert 0 in lines_incl, "include_declaration=True: definition line 0 missing"
    assert 2 in lines_incl, "include_declaration=True: ref on line 2 missing"


# ---------------------------------------------------------------------------
# _find_variable_definition_in_statements — variable create
# ---------------------------------------------------------------------------

def test_find_variable_definition_finds_variable_create():
    """_find_variable_definition_in_statements matches 'variable create' commands."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    # Only a 'variable create' command — no 'variable set'
    text = "variable create variable_name=$model.arm1_len real_value=300.0\n"
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    result = srv._find_variable_definition_in_statements(stmts, schema, "$model.arm1_len")
    assert result is not None, "Should find definition in 'variable create'"
    matched_name, def_line, _, _ = result
    assert matched_name == "$model.arm1_len"
    assert def_line == 0


def test_find_variable_definition_prefers_variable_create_over_shorter_prefix():
    """Exact match in 'variable create' wins over a shorter prefix in 'variable set'."""
    from adams_cmd_lsp.parser import parse as _parse
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = (
        "variable set variable_name=$model obj=.m\n"
        "variable create variable_name=$model.arm1_len real_value=300.0\n"
    )
    schema = Schema.load()
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    result = srv._find_variable_definition_in_statements(stmts, schema, "$model.arm1_len")
    assert result is not None
    matched_name, def_line, _, _ = result
    # The exact match on line 1 must be preferred over the shorter '$model' prefix on line 0
    assert matched_name == "$model.arm1_len"
    assert def_line == 1


# ---------------------------------------------------------------------------
# _extract_eval_object_names — $ prefix skip
# ---------------------------------------------------------------------------

def test_extract_eval_object_names_skips_dollar_var_suffix():
    """Dot-paths that are suffixes of $var tokens must not be returned."""
    from adams_cmd_lsp.symbols import _extract_eval_object_names
    # '$model.arm1_len' — the regex would naively match '.arm1_len' as a name;
    # the fix must suppress it because the preceding text is '$model'.
    value = "(eval($model.arm1_len * 0.5))"
    result = _extract_eval_object_names(value, 0, 0)
    names = [r[0] for r in result]
    assert ".arm1_len" not in names, (
        "'.arm1_len' should be skipped because it is a $var suffix"
    )


def test_extract_eval_object_names_keeps_standalone_dot_path():
    """Standalone dot-paths (not preceded by $) are still returned."""
    from adams_cmd_lsp.symbols import _extract_eval_object_names
    value = "(eval(.model.arm1_len * 0.5))"
    result = _extract_eval_object_names(value, 0, 0)
    names = [r[0] for r in result]
    assert ".model.arm1_len" in names, "Standalone dot-path must still be returned"


def test_extract_eval_object_names_mixed():
    """Mixed expression: $var.suffix is skipped, standalone path is kept."""
    from adams_cmd_lsp.symbols import _extract_eval_object_names
    value = "(eval($model.arm1_len + .model.arm2_len))"
    result = _extract_eval_object_names(value, 0, 0)
    names = [r[0] for r in result]
    # The $model.arm1_len suffix '.arm1_len' must be suppressed
    assert ".arm1_len" not in names
    # The standalone .model.arm2_len must be present
    assert ".model.arm2_len" in names


# ---------------------------------------------------------------------------
# _resolve_segment_at_cursor
# ---------------------------------------------------------------------------

def test_resolve_segment_at_cursor_last_segment():
    """Cursor on the last segment returns the full path and segment span."""
    # name='.model_1.part_1.marker_2', val_start=0
    # '.marker_2' starts at index 15 in the string
    name = ".model_1.part_1.marker_2"
    val_start = 0
    character = 17  # inside 'marker_2' (after the dot at 15)
    partial, col_s, col_e = srv._resolve_segment_at_cursor(name, val_start, character)
    assert partial == ".model_1.part_1.marker_2"
    assert col_s == 15  # dot of '.marker_2' is at val_start + 15


def test_resolve_segment_at_cursor_cursor_on_dot_returns_full_name():
    """Cursor on a dot separator returns the full name unchanged (dot is not clickable)."""
    name = ".model_1.part_1.marker_2"
    val_start = 0
    # character=8 is exactly the dot before 'part_1' — should NOT resolve to a segment
    character = 8
    partial, col_s, col_e = srv._resolve_segment_at_cursor(name, val_start, character)
    # Dot is not a hit — fallback returns full name
    assert partial == name


def test_resolve_segment_at_cursor_middle_segment():
    """Cursor on a middle segment returns the partial path up to that segment."""
    # '.model_1.part_1.marker_2': '.part_1' starts at index 8
    name = ".model_1.part_1.marker_2"
    val_start = 0
    character = 10  # inside 'part_1' (after the dot at index 8)
    partial, col_s, col_e = srv._resolve_segment_at_cursor(name, val_start, character)
    assert partial == ".model_1.part_1"
    assert col_s == 8  # dot of '.part_1' is at val_start + 8
    assert col_e == 15


def test_resolve_segment_at_cursor_first_segment():
    """Cursor on the first segment returns only that partial path."""
    name = ".model_1.part_1.marker_2"
    val_start = 5  # the value starts at col 5 in the document
    character = 7  # inside 'model_1' (col 5 is the dot, col 6 is 'm', col 7 is 'o')
    partial, col_s, col_e = srv._resolve_segment_at_cursor(name, val_start, character)
    assert partial == ".model_1"
    assert col_s == 5  # dot of '.model_1' is at val_start=5


def test_resolve_segment_at_cursor_non_dotted_name():
    """Names without a leading dot are handled correctly."""
    # "model_1.part_1": 'model_1' is at val_start=0, 'part_1' starts at val_start+8
    name = "model_1.part_1"
    val_start = 0
    character = 1  # inside 'model_1' (not at index 0, since index 0 is outside hit region)
    partial, col_s, col_e = srv._resolve_segment_at_cursor(name, val_start, character)
    assert partial.endswith("model_1")
    # col_s must be >= 0 (no negative column values for non-dotted names)
    assert col_s >= 0, f"col_s must be non-negative, got {col_s}"
    assert col_e > col_s
    assert col_s == 0   # first segment of non-dotted name starts at val_start=0
    assert col_e == 7   # 'model_1' is 7 chars


# ---------------------------------------------------------------------------
# _get_paren_object_at_position
# ---------------------------------------------------------------------------

def test_get_paren_object_at_position_finds_name():
    """(.model.part.marker.location_global) resolves to an object name at cursor."""
    from adams_cmd_lsp.symbols import build_symbol_table
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = (
        "model create model_name=.m\n"
        "part create rigid_body name_and_position part_name=.m.p\n"
        "marker create marker_name=.m.p.mkr\n"
        "marker create marker_name=.m.p.mkr2 "
        "location=(.m.p.mkr.location_global)\n"
    )
    schema = Schema.load()
    from adams_cmd_lsp.parser import parse as _parse
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    symbols = build_symbol_table(stmts, schema)

    line3 = text.splitlines()[3]
    # Cursor inside '.m.p.mkr.location_global' in the location arg — find the occurrence
    # inside the parenthesized expression (skip the first ".m.p.mkr" in marker_name=)
    paren_start = line3.index("(.m.p.mkr") + 1  # column of the dot in ".m.p.mkr.location_global"
    result = srv._get_paren_object_at_position(stmts, symbols, line=3, character=paren_start + 4)
    assert result is not None, "Should find object in parenthesized expression"
    kind, name, v_line, v_col, v_end_col = result
    assert kind == "reference"
    # The returned name should be '.m.p.mkr' (the last registered object before .location_global)
    assert ".m.p" in name


def test_get_paren_object_at_position_returns_none_outside_paren():
    """Non-parenthesized values are not matched."""
    from adams_cmd_lsp.symbols import build_symbol_table
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = "marker create marker_name=.m.p.mkr location=0,0,0\n"
    schema = Schema.load()
    from adams_cmd_lsp.parser import parse as _parse
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    symbols = build_symbol_table(stmts, schema)
    result = srv._get_paren_object_at_position(stmts, symbols, line=0, character=3)
    assert result is None


def test_get_paren_object_at_position_ignores_eval_expressions():
    """Values containing eval() are not matched (handled by _get_eval_object_at_position)."""
    from adams_cmd_lsp.symbols import build_symbol_table
    from adams_cmd_lsp.object_index import _resolve_command_keys
    text = (
        "variable create variable_name=.m.v real_value=300\n"
        "marker create marker_name=.m.p.mkr location=(eval(.m.v, 0, 0))\n"
    )
    schema = Schema.load()
    from adams_cmd_lsp.parser import parse as _parse
    stmts = _parse(text)
    _resolve_command_keys(stmts, schema)
    symbols = build_symbol_table(stmts, schema)
    line1 = text.splitlines()[1]
    col = line1.index(".m.v")
    result = srv._get_paren_object_at_position(stmts, symbols, line=1, character=col)
    assert result is None, "eval() expressions should not be matched by _get_paren_object_at_position"


# ---------------------------------------------------------------------------
# goto_definition — per-segment navigation
# ---------------------------------------------------------------------------

def test_goto_definition_per_segment_navigates_to_model(monkeypatch):
    """Ctrl+Click on 'model_1' segment in a full path navigates to the model definition."""
    uri = "file:///test.cmd"
    text = (
        "model create model_name=.model_1\n"
        "part create rigid_body name_and_position part_name=.model_1.part_1\n"
        "marker create marker_name=.model_1.part_1.marker_1\n"
        "marker create marker_name=.model_1.part_1.marker_2 "
        "location=0,0,0\n"
        "geometry create shape block block_name=.model_1.part_1.box_1 "
        "corner_marker=.model_1.part_1.marker_1 diag_corner_coords=1,1,1\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._doc_cache.pop(uri, None)

    # Cursor on 'model_1' in the corner_marker arg on the last line
    last_line = text.splitlines()[4]
    col = last_line.index("corner_marker=") + len("corner_marker=") + 1  # inside 'model_1'

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate to model definition"
    assert len(result) == 1
    link = result[0]
    # Target must be line 0 (the model create)
    assert link.target_range.start.line == 0


def test_goto_definition_per_segment_navigates_to_part(monkeypatch):
    """Ctrl+Click on 'part_1' segment navigates to the part create line."""
    uri = "file:///test.cmd"
    text = (
        "model create model_name=.model_1\n"
        "part create rigid_body name_and_position part_name=.model_1.part_1\n"
        "marker create marker_name=.model_1.part_1.marker_1\n"
        "geometry create shape block block_name=.model_1.part_1.box_1 "
        "corner_marker=.model_1.part_1.marker_1 diag_corner_coords=1,1,1\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._doc_cache.pop(uri, None)

    last_line = text.splitlines()[3]
    cm_val_start = last_line.index("corner_marker=") + len("corner_marker=")
    # column inside 'part_1' within '.model_1.part_1.marker_1'
    # '.model_1' is 8 chars, so 'part_1' starts at cm_val_start + 9
    col = cm_val_start + 9 + 1  # a character inside 'part_1'

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=3, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate to part definition"
    assert len(result) == 1
    link = result[0]
    assert link.target_range.start.line == 1


# ---------------------------------------------------------------------------
# goto_definition — $variable in variable create
# ---------------------------------------------------------------------------

def test_goto_definition_dollar_var_in_variable_create(monkeypatch):
    """goto_definition on a $var in the variable_name arg of 'variable create' works."""
    uri = "file:///test.mac"
    text = (
        "!USER_ENTERED_COMMAND demo_macro\n"
        "!$model:t=model,d=.m\n"
        "!END_OF_PARAMETERS\n"
        "variable create variable_name=$model.arm1_len real_value=300.0\n"
        "marker create marker_name=$model.part.mkr location=(eval($model.arm1_len,0,0))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)

    # Cursor on '$model.arm1_len' in the eval on line 4
    line4 = text.splitlines()[4]
    col = line4.index("$model.arm1_len")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=col + 7),
    )
    result = srv.goto_definition(params)
    # Should navigate to line 3 (variable create) not to the !$model header
    assert result is not None, "Should navigate to variable create definition"
    assert len(result) == 1
    link = result[0]
    assert link.target_range.start.line == 3, (
        f"Expected line 3 (variable create), got line {link.target_range.start.line}"
    )


def test_goto_definition_dollar_var_origin_selection_is_segment(monkeypatch):
    """origin_selection_range is limited to the cursor's segment, not the full token.

    When the cursor is on 'arm1_len' in '$model.arm1_len', the underline
    (origin_selection_range) should cover only 'arm1_len', not '$model.arm1_len'.
    """
    uri = "file:///test.mac"
    text = (
        "!USER_ENTERED_COMMAND demo_macro\n"
        "!$model:t=model,d=.m\n"
        "!END_OF_PARAMETERS\n"
        "variable create variable_name=$model.arm1_len real_value=300.0\n"
        "marker create marker_name=$model.part.mkr location=(eval($model.arm1_len,0,0))\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)

    line4 = text.splitlines()[4]

    # -- case 1: cursor on 'arm1_len' (second segment) --
    tok_start = line4.index("$model.arm1_len")
    # '$model.' is 7 chars; cursor lands on 'a' in 'arm1_len'
    seg2_cursor = tok_start + 7

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=seg2_cursor),
    )
    result = srv.goto_definition(params)
    assert result is not None and len(result) == 1
    link = result[0]
    osr = link.origin_selection_range
    underlined = line4[osr.start.character:osr.end.character]
    assert underlined == "arm1_len", (
        f"Expected underline 'arm1_len', got '{underlined}'"
    )

    # -- case 2: cursor on '$model' (first segment) --
    seg1_cursor = tok_start  # on the '$'

    params2 = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=seg1_cursor),
    )
    result2 = srv.goto_definition(params2)
    assert result2 is not None and len(result2) == 1
    link2 = result2[0]
    osr2 = link2.origin_selection_range
    underlined2 = line4[osr2.start.character:osr2.end.character]
    assert underlined2 == "$model", (
        f"Expected underline '$model', got '{underlined2}'"
    )


def test_goto_definition_dollar_var_macro_param_fallback_segment_underline(monkeypatch):
    """origin_selection_range is segment-only in the macro param fallback branch.

    When a $variable token is only defined as a macro parameter header comment
    (no variable create/set), goto_definition should fall back to the macro
    param definition and still underline only the segment under the cursor.
    """
    uri = "file:///test.mac"
    # NOTE: no 'variable create' for $model — only the !$model header param.
    text = (
        "!USER_ENTERED_COMMAND demo_macro\n"
        "!$model:t=model,d=.m\n"
        "!END_OF_PARAMETERS\n"
        "marker create marker_name=$model.part.mkr location=0,0,0\n"
    )
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)

    line3 = text.splitlines()[3]
    tok_start = line3.index("$model.part.mkr")

    # Cursor on '$model' (first segment) — fallback should find !$model header
    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=3, character=tok_start),
    )
    result = srv.goto_definition(params)
    assert result is not None and len(result) == 1, "Should navigate to macro param definition"
    link = result[0]
    # Target must be line 1 (the !$model header line)
    assert link.target_range.start.line == 1, (
        f"Expected macro param line 1, got {link.target_range.start.line}"
    )
    # origin_selection_range must cover only '$model', not '$model.part.mkr'
    osr = link.origin_selection_range
    underlined = line3[osr.start.character:osr.end.character]
    assert underlined == "$model", (
        f"Expected underline '$model', got '{underlined}'"
    )


# ---------------------------------------------------------------------------
# Segment-aware resolution: cursor prefix determines navigation target
# ---------------------------------------------------------------------------

# Shared fixture for multi-segment resolution tests.
_SEGMENT_RESOLUTION_TEXT = (
    "!USER_ENTERED_COMMAND demo\n"                       # line 0
    "!$model:t=model,d=.m\n"                             # line 1
    "!$arm2_name:t=string,d=arm2\n"                      # line 2
    "!END_OF_PARAMETERS\n"                               # line 3
    "variable create variable_name=$model.arm1_len real_value=300.0\n"  # line 4
    "variable create variable_name=$model.arm2_len real_value=300.0\n"  # line 5
    "variable create variable_name=$model.arm_mass real_value=0.5\n"    # line 6
    "marker create marker_name=$model.$arm2_name.spring_J "
    "location=(eval($model.arm1_len + $model.arm2_len * 0.5)), 0, 0\n"  # line 7
)


def _setup_segment_resolution(monkeypatch, uri="file:///test.mac"):
    """Set up server state for segment resolution tests."""
    monkeypatch.setattr(srv, "server", _make_mock_doc(_SEGMENT_RESOLUTION_TEXT, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)
    return uri


def test_goto_def_dollar_model_in_dollar_model_dot_arm2_len(monkeypatch):
    """Cursor on '$model' in '$model.arm2_len' should navigate to !$model param, not variable."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    # Find '$model.arm2_len' in the eval on line 7
    tok_start = line7.index("$model.arm2_len")
    # Cursor on '$model' (first segment)
    col = tok_start  # on the '$'

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate somewhere for $model"
    link = result[0]
    # Must navigate to line 1 (!$model param), NOT line 5 (variable create)
    assert link.target_range.start.line == 1, (
        f"Expected !$model on line 1, got line {link.target_range.start.line}"
    )


def test_goto_def_arm2_len_in_dollar_model_dot_arm2_len(monkeypatch):
    """Cursor on 'arm2_len' in '$model.arm2_len' should navigate to variable create."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    tok_start = line7.index("$model.arm2_len")
    # Cursor on 'arm2_len' — offset past '$model.' (7 chars)
    col = tok_start + 7

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate to variable definition"
    link = result[0]
    # Must navigate to line 5 (variable create variable_name=$model.arm2_len)
    assert link.target_range.start.line == 5, (
        f"Expected variable create on line 5, got line {link.target_range.start.line}"
    )


def test_goto_def_spring_J_does_not_link_to_arm2_name(monkeypatch):
    """Cursor on 'spring_J' in '$model.$arm2_name.spring_J' must NOT link to $arm2_name."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    # 'spring_J' in the marker_name value
    col = line7.index("spring_J")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
    )
    result = srv.goto_definition(params)
    # spring_J is a literal suffix — should NOT navigate to !$arm2_name (line 2)
    if result is not None:
        for link in result:
            assert link.target_range.start.line != 2, (
                "spring_J incorrectly navigated to !$arm2_name definition"
            )


def test_goto_def_literal_suffix_pivot_I_does_not_link_to_variable(monkeypatch):
    """Cursor on 'pivot_I' in '$model.$arm1_name.pivot_I' must NOT link to $arm1_name.

    'pivot_I' is a literal object name suffix, not a $variable reference.
    The $variable handler must skip it because cursor_prefix='pivot_I' (no '$').
    """
    text = (
        "!USER_ENTERED_COMMAND demo\n"                       # line 0
        "!$model:t=model,d=.m\n"                             # line 1
        "!$arm1_name:t=string,d=arm1\n"                      # line 2
        "!END_OF_PARAMETERS\n"                               # line 3
        "marker create marker_name=$model.$arm1_name.pivot_I "
        "location=0, 0, 0\n"                                 # line 4
        "joint create joint_name=$model.pivot "
        "i_marker=$model.$arm1_name.pivot_I\n"               # line 5
    )
    uri = "file:///test_pivot.mac"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)

    line5 = text.splitlines()[5]
    # Cursor on 'pivot_I' in i_marker=$model.$arm1_name.pivot_I
    col = line5.rindex("pivot_I")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=5, character=col),
    )
    result = srv.goto_definition(params)
    # pivot_I is a literal suffix — must NOT navigate to !$arm1_name (line 2)
    if result is not None:
        for link in result:
            assert link.target_range.start.line != 2, (
                "pivot_I incorrectly navigated to !$arm1_name definition"
            )


def test_find_references_literal_suffix_does_not_resolve(monkeypatch):
    """Shift+F12 on 'pivot_I' in '$model.$arm1_name.pivot_I' must NOT return
    references for $arm1_name."""
    text = (
        "!USER_ENTERED_COMMAND demo\n"                       # line 0
        "!$model:t=model,d=.m\n"                             # line 1
        "!$arm1_name:t=string,d=arm1\n"                      # line 2
        "!END_OF_PARAMETERS\n"                               # line 3
        "marker create marker_name=$model.$arm1_name.pivot_I "
        "location=0, 0, 0\n"                                 # line 4
        "joint create joint_name=$model.pivot "
        "i_marker=$model.$arm1_name.pivot_I\n"               # line 5
    )
    uri = "file:///test_pivot_refs.mac"
    monkeypatch.setattr(srv, "server", _make_mock_doc(text, uri))
    srv._schema = Schema.load()
    srv._macro_registry = None
    srv._object_index = srv.ObjectIndex()
    srv._macro_index = srv.MacroIndex()
    srv._doc_cache.pop(uri, None)

    line5 = text.splitlines()[5]
    col = line5.rindex("pivot_I")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=5, character=col),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    # Should NOT return references for $arm1_name
    if result is not None:
        ref_lines = [loc.range.start.line for loc in result]
        # Line 2 is !$arm1_name — must not appear
        assert 2 not in ref_lines, (
            "pivot_I references incorrectly included !$arm1_name definition"
        )


def test_goto_def_dollar_arm2_name_links_to_param(monkeypatch):
    """Cursor on '$arm2_name' in '$model.$arm2_name.spring_J' navigates to !$arm2_name."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    # '$arm2_name' is in '$model.$arm2_name.spring_J'
    col = line7.index("$arm2_name")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate for $arm2_name"
    link = result[0]
    assert link.target_range.start.line == 2, (
        f"Expected !$arm2_name on line 2, got line {link.target_range.start.line}"
    )


def test_goto_def_dollar_model_in_concatenated_token_links_to_param(monkeypatch):
    """Cursor on '$model' in '$model.$arm2_name.spring_J' navigates to !$model."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    # '$model' is the first part of 'marker_name=$model.$arm2_name.spring_J'
    marker_name_start = line7.index("$model.$arm2_name")
    col = marker_name_start  # on the '$'

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
    )
    result = srv.goto_definition(params)
    assert result is not None, "Should navigate for $model"
    link = result[0]
    assert link.target_range.start.line == 1, (
        f"Expected !$model on line 1, got line {link.target_range.start.line}"
    )


def test_regex_does_not_include_trailing_dot_before_dollar():
    """_DOLLAR_VAR_RE should match '$model' (no trailing dot) when followed by '.$'."""
    line_text = "$model.$arm2_name.spring_J"
    matches = [(m.group(0), m.start(), m.end()) for m in srv._DOLLAR_VAR_RE.finditer(line_text)]
    # Should produce two matches: '$model' and '$arm2_name.spring_J'
    assert len(matches) == 2, f"Expected 2 matches, got {len(matches)}: {matches}"
    assert matches[0][0] == "$model", f"First match should be '$model', got '{matches[0][0]}'"
    assert matches[1][0] == "$arm2_name.spring_J", f"Second match wrong: '{matches[1][0]}'"


def test_find_references_dollar_model_segment_finds_param_refs(monkeypatch):
    """Find References on '$model' segment should find $model param references, not $model.arm2_len."""
    uri = _setup_segment_resolution(monkeypatch)
    line7 = _SEGMENT_RESOLUTION_TEXT.splitlines()[7]
    # Cursor on '$model' in the eval part '$model.arm2_len'
    tok_start = line7.index("$model.arm2_len")
    col = tok_start

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=7, character=col),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    assert result is not None, "Should find references for $model"
    # References should be for '$model' (the macro param) — line 1 contains '!$model'
    # and line 7 uses '$model.$arm2_name...' and '$model.arm2_len', etc.
    # The key point: the reference locations should span '$model' only,
    # NOT the longer '$model.arm2_len' or '$model.arm_mass'
    ref_lines = [loc.range.start.line for loc in result]
    # Should include line 7 references to bare $model (in $model.$arm2_name)
    assert 7 in ref_lines


def test_goto_def_variable_create_definition_site_shows_references(monkeypatch):
    """Ctrl+Click on 'arm1_len' in 'variable create variable_name=$model.arm1_len'
    should return references (inverse navigation from definition site)."""
    uri = _setup_segment_resolution(monkeypatch)
    line4 = _SEGMENT_RESOLUTION_TEXT.splitlines()[4]
    # Cursor on 'arm1_len' in 'variable_name=$model.arm1_len'
    col = line4.index("arm1_len")

    params = types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=col),
    )
    result = srv.goto_definition(params)
    # Should return references to $model.arm1_len from line 7 (in the eval)
    assert result is not None, "Definition site should show references"
    target_lines = [link.target_range.start.line for link in result]
    assert 7 in target_lines, (
        f"Expected reference on line 7, got targets on lines {target_lines}"
    )


def test_find_references_variable_create_definition_site(monkeypatch):
    """Shift+F12 on 'arm1_len' in 'variable create variable_name=$model.arm1_len'
    finds references across the file."""
    uri = _setup_segment_resolution(monkeypatch)
    line4 = _SEGMENT_RESOLUTION_TEXT.splitlines()[4]
    col = line4.index("arm1_len")

    params = types.ReferenceParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=4, character=col),
        context=types.ReferenceContext(include_declaration=True),
    )
    result = srv.find_references(params)
    assert result is not None, "Should find references for $model.arm1_len"
    ref_lines = [loc.range.start.line for loc in result]
    # Line 4 is the definition, line 7 has $model.arm1_len in the eval
    assert 4 in ref_lines, f"Expected definition line 4 in refs, got {ref_lines}"
    assert 7 in ref_lines, f"Expected reference line 7 in refs, got {ref_lines}"


# ---------------------------------------------------------------------------
# _collect_cmd_files — the reference-index walk honours the user ignore paths
# ---------------------------------------------------------------------------

def _make_ignore_tree(root):
    """root/real.mac, root/sub/real.cmd, root/.worktrees/a/copy.mac, root/gen/auto.cmd"""
    (root / "sub").mkdir()
    (root / ".worktrees" / "a").mkdir(parents=True)
    (root / "gen").mkdir()
    for rel in ("real.mac", "sub/real.cmd", ".worktrees/a/copy.mac", "gen/auto.cmd"):
        (root / rel).write_text("model create model_name = m\n", encoding="utf-8")


def _rel_names(root, paths):
    return sorted(p.relative_to(root).as_posix() for p in paths)


def test_collect_cmd_files_no_ignore_patterns_unchanged(tmp_path, monkeypatch):
    """With no user ignore patterns the walk finds every .cmd/.mac outside DEFAULT_IGNORE_DIRS."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert found == [".worktrees/a/copy.mac", "gen/auto.cmd", "real.mac", "sub/real.cmd"]


def test_collect_cmd_files_honours_macro_ignore_paths(tmp_path, monkeypatch):
    """--macro-ignore-paths '.worktrees/*' keeps the index walk out of .worktrees."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees/*"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert ".worktrees/a/copy.mac" not in found
    assert "real.mac" in found and "sub/real.cmd" in found


def test_collect_cmd_files_honours_ude_ignore_paths(tmp_path, monkeypatch):
    """--ude-ignore-paths patterns also apply (the index covers .cmd and .mac alike)."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", ["gen/**"])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert "gen/auto.cmd" not in found
    assert ".worktrees/a/copy.mac" in found


def test_collect_cmd_files_prunes_ignored_dirs_without_descending(tmp_path, monkeypatch):
    """An ignored directory is pruned during the walk, not filtered afterwards.

    Big ignored trees (dozens of git worktrees) otherwise cost a full walk at startup.
    """
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees/*"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [])
    visited = []
    real_walk = os.walk

    def spy_walk(top, *a, **k):
        for dirpath, dirnames, filenames in real_walk(top, *a, **k):
            visited.append(os.path.relpath(dirpath, tmp_path).replace("\\", "/"))
            yield dirpath, dirnames, filenames

    monkeypatch.setattr(srv.os, "walk", spy_walk)
    srv._collect_cmd_files([str(tmp_path)])
    assert not any(v == ".worktrees/a" or v.startswith(".worktrees/a/") for v in visited), visited


def test_collect_cmd_files_file_pattern_does_not_prune_dir(tmp_path, monkeypatch):
    """A file-only pattern ('**/*_gen.cmd') drops matching files without pruning their folder."""
    _make_ignore_tree(tmp_path)
    (tmp_path / "sub" / "x_gen.cmd").write_text("model create model_name = m\n", encoding="utf-8")
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", ["**/*_gen.cmd"])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert "sub/x_gen.cmd" not in found
    assert "sub/real.cmd" in found


def test_collect_cmd_files_bare_name_pattern_does_not_prune(tmp_path, monkeypatch):
    """A pattern naming a folder without a trailing glob ('gen') matches no file in the
    macro/UDE scanners (they fnmatch the file's relative path), so the index must not
    prune that folder either."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", ["gen", "gen/", "gen?", "gen[!x]"])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert "gen/auto.cmd" in found


def test_collect_cmd_files_file_skips_are_per_extension(tmp_path, monkeypatch):
    """File-level skips stay scoped: macro ignore patterns only drop .mac files and UDE
    ignore patterns only drop .cmd files (a catch-all used to switch one scan off must not
    empty the shared reference index of the other type)."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", ["**.cmd"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", ["**.mac"])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert found == [".worktrees/a/copy.mac", "gen/auto.cmd", "real.mac", "sub/real.cmd"]
    monkeypatch.setattr(srv, "_macro_ignore_patterns", ["**.mac"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", ["**.cmd"])
    assert srv._collect_cmd_files([str(tmp_path)]) == []


def test_collect_cmd_files_backslash_pattern(tmp_path, monkeypatch):
    """Windows-style patterns ('.worktrees\\*') prune the same as forward slashes."""
    _make_ignore_tree(tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees\\*"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [])
    found = _rel_names(tmp_path, srv._collect_cmd_files([str(tmp_path)]))
    assert ".worktrees/a/copy.mac" not in found


# ---------------------------------------------------------------------------
# Background workspace scan — startup must not block request handlers
# ---------------------------------------------------------------------------

def _make_scan_server(workspace_path, docs=None, logs=None):
    """Mock server: one workspace folder, optional open documents, captured log messages."""
    import types as python_types
    from pathlib import Path
    folder = python_types.SimpleNamespace(uri=Path(workspace_path).as_uri())
    text_docs = {u: python_types.SimpleNamespace(source=t) for u, t in (docs or {}).items()}
    ws = python_types.SimpleNamespace(folders={"workspace": folder}, text_documents=text_docs)
    sink = logs if logs is not None else []
    return python_types.SimpleNamespace(
        workspace=ws, window_log_message=lambda params: sink.append(params.message)
    )


@pytest.fixture
def scan_state(monkeypatch):
    """Isolate every global the workspace scan reads or swaps."""
    from adams_cmd_lsp.macros import MacroRegistry
    from adams_cmd_lsp.ude import UdeRegistry
    from adams_cmd_lsp.references import MacroIndex
    from adams_cmd_lsp.object_index import ObjectIndex
    monkeypatch.setattr(srv, "_schema", Schema.load())
    monkeypatch.setattr(srv, "_macro_registry", MacroRegistry())
    monkeypatch.setattr(srv, "_ude_registry", UdeRegistry())
    monkeypatch.setattr(srv, "_macro_index", MacroIndex())
    monkeypatch.setattr(srv, "_object_index", ObjectIndex())
    monkeypatch.setattr(srv, "_scan_workspace_macros", True)
    monkeypatch.setattr(srv, "_macro_patterns", ["**/*.mac"])
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [])
    monkeypatch.setattr(srv, "_ude_patterns", ["**/*.cmd"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [])
    monkeypatch.setattr(srv, "_workspace_roots", [])
    monkeypatch.setattr(srv, "_main_loop", None)
    monkeypatch.setattr(srv, "_background_scans", False)
    yield
    assert srv.wait_for_workspace_scan(timeout=10), "scan thread left running"


def test_background_scans_off_by_default_for_library_use():
    """A fresh import scans inline (deterministic library/test use)."""
    import subprocess
    out = subprocess.run(
        [sys.executable, "-c", "import adams_cmd_lsp.server as s; print(s._background_scans)"],
        capture_output=True, text=True, timeout=120,
        cwd=os.path.join(os.path.dirname(__file__), ".."),
    )
    assert out.stdout.strip() == "False", out.stderr


def test_main_turns_background_scans_on(monkeypatch, scan_state):
    """The real server entry point scans in the background."""
    import types as python_types
    seen = []
    monkeypatch.setattr(srv, "_macro_show_hint", True)
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp", "--stdio"])
    monkeypatch.setattr(
        srv, "server", python_types.SimpleNamespace(start_io=lambda: seen.append(srv._background_scans))
    )
    srv.main()
    assert seen == [True]


def test_on_initialized_returns_before_background_scan_finishes(tmp_path, monkeypatch, scan_state):
    """With background scans on, on_initialized returns at once; the index builds off-thread."""
    import threading
    release = threading.Event()
    started = threading.Event()
    calls = []

    def slow_build(paths):
        started.set()
        release.wait(10)
        calls.append(threading.current_thread().name)

    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))
    monkeypatch.setattr(srv, "_build_index_for_workspace", slow_build)
    monkeypatch.setattr(srv, "_background_scans", True)

    srv.on_initialized(types.InitializedParams())
    assert started.wait(5), "scan thread never started"
    assert calls == [], "on_initialized must not wait for the index"
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert len(calls) == 1 and calls[0] != threading.main_thread().name


def test_workspace_scans_are_serialized(tmp_path, monkeypatch, scan_state):
    """A second scan (e.g. a settings change) waits for the running one instead of racing it."""
    import threading
    import time
    active = [0]
    peak = [0]
    lock = threading.Lock()

    def tracking_build(paths):
        with lock:
            active[0] += 1
            peak[0] = max(peak[0], active[0])
        time.sleep(0.2)
        with lock:
            active[0] -= 1

    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))
    monkeypatch.setattr(srv, "_build_index_for_workspace", tracking_build)
    monkeypatch.setattr(srv, "_background_scans", True)
    srv._start_workspace_scan([str(tmp_path)])
    srv._start_workspace_scan([str(tmp_path)])
    assert srv.wait_for_workspace_scan(timeout=10)
    assert peak[0] == 1


def test_macro_scan_swaps_in_fresh_registry_and_keeps_live_entries(tmp_path, monkeypatch, scan_state):
    """The scan builds a new registry off-thread and swaps it in (handlers never see a
    half-filled dict), keeping macros registered before the scan from other sources."""
    from adams_cmd_lsp.macros import MacroDefinition
    (tmp_path / "tool.mac").write_text("!USER_ENTERED_COMMAND cdm disk_tool\n", encoding="utf-8")
    live = srv._macro_registry
    live.register(MacroDefinition(command="cli macro", parameters={}, source_file="C:/elsewhere/cli.mac"))
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))

    srv._start_workspace_scan([str(tmp_path)], build_index=False)

    assert srv._macro_registry is not live, "registry must be swapped, not mutated in place"
    assert srv._macro_registry.has_command("cdm disk_tool")
    assert srv._macro_registry.has_command("cli macro")


def test_scan_reapplies_open_buffers_and_revalidates(tmp_path, monkeypatch, scan_state):
    """Open documents win over disk after the swap, and every open document is re-linted
    so early false E001s (incomplete registry) are corrected."""
    (tmp_path / "m").mkdir()  # _refresh_macro_file fnmatches '**/*.mac': needs a folder
    mac = tmp_path / "m" / "tool.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm disk_name\n", encoding="utf-8")
    uri = mac.as_uri()
    other = "file:///C:/x/other.cmd"
    docs = {uri: "!USER_ENTERED_COMMAND cdm buffer_name\n", other: "cdm buffer_name\n"}
    validated = []
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: validated.append(u))
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path, docs))
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])

    srv._start_workspace_scan([str(tmp_path)], build_index=False)

    assert srv._macro_registry.has_command("cdm buffer_name")
    assert not srv._macro_registry.has_command("cdm disk_name")
    assert set(validated) == {uri, other}


def test_index_swap_keeps_files_indexed_meanwhile(tmp_path, monkeypatch, scan_state):
    """The reference index is rebuilt into fresh objects and swapped; entries for files
    the walk did not cover (e.g. an open document outside the workspace) survive."""
    (tmp_path / "a.cmd").write_text("part create rigid_body name_and_position part_name = .m.p1\n",
                                    encoding="utf-8")
    outside = "C:/elsewhere/out.cmd"
    srv._object_index.update_file(outside, [], [])
    srv._macro_index.update_file(outside, [])
    old_obj, old_mac = srv._object_index, srv._macro_index
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))

    srv._build_index_for_workspace([str(tmp_path)])

    assert srv._object_index is not old_obj and srv._macro_index is not old_mac
    assert outside in srv._object_index._defs_by_file
    assert outside in srv._macro_index._refs_by_file
    assert srv._object_index.get_definitions(".m.p1")


def test_scan_results_are_installed_on_the_event_loop_thread(tmp_path, monkeypatch, scan_state):
    """Swaps, log messages and diagnostics run on the server's loop thread, never on the
    scan thread, so handlers can't observe a registry mid-change and stdout isn't shared."""
    import asyncio
    import threading
    loop = asyncio.new_event_loop()
    t = threading.Thread(target=loop.run_forever, name="fake-pygls-loop", daemon=True)
    t.start()
    try:
        seen = []
        monkeypatch.setattr(srv, "_main_loop", loop)
        assert srv._run_on_main(lambda: seen.append(threading.current_thread().name) or 7) == 7
        assert seen == ["fake-pygls-loop"]

        logs_threads = []
        server = _make_scan_server(tmp_path)
        server.window_log_message = lambda p: logs_threads.append(threading.current_thread().name)
        monkeypatch.setattr(srv, "server", server)
        monkeypatch.setattr(srv, "_background_scans", True)
        (tmp_path / "t.mac").write_text("!USER_ENTERED_COMMAND cdm t\n", encoding="utf-8")
        srv._start_workspace_scan([str(tmp_path)])
        assert srv.wait_for_workspace_scan(timeout=20)
        assert logs_threads and set(logs_threads) == {"fake-pygls-loop"}
        assert srv._macro_registry.has_command("cdm t")
    finally:
        loop.call_soon_threadsafe(loop.stop)
        t.join(5)
        loop.close()



def _block_first_install(monkeypatch):
    """Make the first _run_on_main call (the scan's swap) wait until released."""
    import threading
    started, release = threading.Event(), threading.Event()
    real = srv._run_on_main
    state = {"first": True}

    def blocking(fn):
        if state["first"]:
            state["first"] = False
            started.set()
            assert release.wait(10)
        return real(fn)

    monkeypatch.setattr(srv, "_run_on_main", blocking)
    return started, release


def _watched(*events):
    return types.DidChangeWatchedFilesParams(
        changes=[types.FileEvent(uri=p.as_uri(), type=t) for p, t in events]
    )


def test_registry_swap_honours_files_deleted_or_changed_mid_scan(tmp_path, monkeypatch, scan_state):
    """A .mac deleted after the scan read it is not resurrected; a changed one is not stale."""
    (tmp_path / "m").mkdir()
    gone, changed = tmp_path / "m" / "gone.mac", tmp_path / "m" / "changed.mac"
    gone.write_text("!USER_ENTERED_COMMAND cdm gone\n", encoding="utf-8")
    changed.write_text("!USER_ENTERED_COMMAND cdm old_name\n", encoding="utf-8")
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: None)
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])
    monkeypatch.setattr(srv, "_background_scans", True)
    started, release = _block_first_install(monkeypatch)

    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    gone.unlink()
    changed.write_text("!USER_ENTERED_COMMAND cdm new_name\n", encoding="utf-8")
    srv.did_change_watched_files(_watched(
        (gone, types.FileChangeType.Deleted), (changed, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)

    reg = srv._macro_registry
    assert not reg.has_command("cdm gone")
    assert not reg.has_command("cdm old_name")
    assert reg.has_command("cdm new_name")


def test_ude_swap_honours_file_deleted_mid_scan(tmp_path, monkeypatch, scan_state):
    """A UDE definition file deleted mid-scan is not resurrected by the swap."""
    ude = tmp_path / "u" / "defs.cmd"
    ude.parent.mkdir()
    ude.write_text("ude create definition definition_name=.lib.gone_ude parameters=$model.k\n",
                   encoding="utf-8")
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: None)
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])
    monkeypatch.setattr(srv, "_background_scans", True)
    started, release = _block_first_install(monkeypatch)

    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    ude.unlink()
    srv.did_change_watched_files(_watched((ude, types.FileChangeType.Deleted)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.gone_ude") is None


def test_index_swap_honours_files_deleted_or_changed_mid_scan(tmp_path, monkeypatch, scan_state):
    """Reference/object index: no definitions into a deleted file, no stale definitions."""
    gone, changed = tmp_path / "gone.cmd", tmp_path / "changed.cmd"
    mk = "part create rigid_body name_and_position part_name = {}\n"
    gone.write_text(mk.format(".m.pa"), encoding="utf-8")
    changed.write_text(mk.format(".m.pb"), encoding="utf-8")
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path))
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: None)
    monkeypatch.setattr(srv, "_background_scans", True)
    started, release = _block_first_install(monkeypatch)

    srv._start_workspace_scan([str(tmp_path)], scan_macros=False)
    assert started.wait(10)
    gone.unlink()
    changed.write_text(mk.format(".m.pc"), encoding="utf-8")
    srv.did_change_watched_files(_watched(
        (gone, types.FileChangeType.Deleted), (changed, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)

    assert srv._object_index.get_definitions(".m.pa") == []
    assert srv._object_index.get_definitions(".m.pb") == []
    assert srv._object_index.get_definitions(".m.pc")
    assert not any(os.path.basename(f) == "gone.cmd" for f in srv._macro_index.all_files())


def test_registries_are_installed_before_the_reference_index_is_built(tmp_path, monkeypatch, scan_state):
    """Macro/UDE registries (cheap) go live first so open docs lose false E001s quickly;
    the slow reference index follows as a second step."""
    (tmp_path / "t.mac").write_text("!USER_ENTERED_COMMAND cdm early\n", encoding="utf-8")
    order = []
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path, {"file:///C:/x/a.cmd": "cdm early\n"}))
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: order.append("relint"))
    monkeypatch.setattr(
        srv, "_build_index_for_workspace",
        lambda paths: order.append(("index", srv._macro_registry.has_command("cdm early"))),
    )
    srv._start_workspace_scan([str(tmp_path)])
    assert order == ["relint", ("index", True)]


def test_run_on_main_drops_work_when_loop_not_running():
    """With a captured loop that is stopped or closed (shutdown), work is dropped, not run
    on the scan thread."""
    import asyncio
    called = []
    loop = asyncio.new_event_loop()
    try:
        orig = srv._main_loop
        srv._main_loop = loop
        assert srv._run_on_main(lambda: called.append(1) or 5) is None
        loop.close()
        assert srv._run_on_main(lambda: called.append(2) or 5) is None
    finally:
        srv._main_loop = orig
        if not loop.is_closed():
            loop.close()
    assert called == []
    if srv._main_loop is None:  # no loop captured: library use runs inline
        assert srv._run_on_main(lambda: 9) == 9


def test_raising_scan_logs_warning_and_server_stays_usable(tmp_path, monkeypatch, scan_state):
    """A scan that raises logs a warning, clears the in-flight state, and a later scan works."""
    logs = []
    monkeypatch.setattr(srv, "server", _make_scan_server(tmp_path, logs=logs))
    monkeypatch.setattr(srv, "_background_scans", True)
    monkeypatch.setattr(srv, "_scan_workspace_macros", False)
    real_build = srv._build_index_for_workspace

    def boom(paths):
        raise RuntimeError("disk on fire")

    monkeypatch.setattr(srv, "_build_index_for_workspace", boom)
    srv._start_workspace_scan([str(tmp_path)])
    assert srv.wait_for_workspace_scan(timeout=10)
    assert any("workspace scan failed" in m and "disk on fire" in m for m in logs), logs
    assert srv._scan_dirty is None

    (tmp_path / "a.cmd").write_text("part create rigid_body name_and_position part_name = .m.ok\n",
                                    encoding="utf-8")
    monkeypatch.setattr(srv, "_build_index_for_workspace", real_build)
    srv._start_workspace_scan([str(tmp_path)])
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._object_index.get_definitions(".m.ok")



# ---------------------------------------------------------------------------
# Dirty-path re-sync: root-level files, open buffers, ignores, phase boundaries
# ---------------------------------------------------------------------------

def _block_nth_install(monkeypatch, n=1):
    """Block the n-th _run_on_main call (1 = registry install, 2 = index swap)."""
    import threading
    started, release = threading.Event(), threading.Event()
    real = srv._run_on_main
    count = [0]

    def blocking(fn):
        count[0] += 1
        if count[0] == n:
            started.set()
            assert release.wait(10)
        return real(fn)

    monkeypatch.setattr(srv, "_run_on_main", blocking)
    return started, release


def _scan_env(monkeypatch, tmp_path, docs=None):
    """Background mode, a mock server whose open docs can be added mid-test."""
    import types as python_types
    server = _make_scan_server(tmp_path, docs)
    server.workspace.get_text_document = lambda u: server.workspace.text_documents[u]
    monkeypatch.setattr(srv, "server", server)
    monkeypatch.setattr(srv, "_validate_document", lambda u, t: None)
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])
    monkeypatch.setattr(srv, "_background_scans", True)

    def open_doc(path, text):
        server.workspace.text_documents[path.as_uri()] = python_types.SimpleNamespace(source=text)
        srv.did_open(types.DidOpenTextDocumentParams(text_document=types.TextDocumentItem(
            uri=path.as_uri(), language_id="adams_cmd", version=1, text=text)))

    return server, open_doc


_UDE = "ude create definition definition_name=.lib.{} parameters=$model.k\n"


def test_root_level_mac_changed_mid_scan_is_kept(tmp_path, monkeypatch, scan_state):
    """'**/*.mac' covers a root-level file in the dirty re-read too (no lost definitions)."""
    mac = tmp_path / "root.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm root_old\n", encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    mac.write_text("!USER_ENTERED_COMMAND cdm root_new\n", encoding="utf-8")
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm root_new")
    assert not srv._macro_registry.has_command("cdm root_old")


def test_root_level_mac_opened_mid_scan_buffer_wins(tmp_path, monkeypatch, scan_state):
    """A root-level .mac opened mid-scan with an unsaved buffer: the buffer wins."""
    mac = tmp_path / "root.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm on_disk\n", encoding="utf-8")
    _, open_doc = _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    open_doc(mac, "!USER_ENTERED_COMMAND cdm in_buffer\n")
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm in_buffer")
    assert not srv._macro_registry.has_command("cdm on_disk")


def test_root_level_ude_changed_mid_scan_is_kept(tmp_path, monkeypatch, scan_state):
    """'**/*.cmd' covers a root-level UDE file in the dirty re-read."""
    cmd = tmp_path / "defs.cmd"
    cmd.write_text(_UDE.format("old_ude"), encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    cmd.write_text(_UDE.format("new_ude"), encoding="utf-8")
    srv.did_change_watched_files(_watched((cmd, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.new_ude") is not None
    assert srv._ude_registry.lookup(".lib.old_ude") is None


def test_root_level_ude_opened_mid_scan_buffer_wins(tmp_path, monkeypatch, scan_state):
    cmd = tmp_path / "defs.cmd"
    cmd.write_text(_UDE.format("disk_ude"), encoding="utf-8")
    _, open_doc = _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    open_doc(cmd, _UDE.format("buffer_ude"))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.buffer_ude") is not None
    assert srv._ude_registry.lookup(".lib.disk_ude") is None


def test_did_save_root_level_mac_outside_scan_registers(tmp_path, monkeypatch, scan_state):
    """did_save of a root-level .mac matches '**/*.mac' (pathlib semantics, not fnmatch)."""
    import types as python_types
    mac = tmp_path / "root.mac"
    text = "!USER_ENTERED_COMMAND cdm saved_root\n"
    mac.write_text(text, encoding="utf-8")
    server, _ = _scan_env(monkeypatch, tmp_path)
    server.workspace.text_documents[mac.as_uri()] = python_types.SimpleNamespace(source=text)
    srv.did_save(types.DidSaveTextDocumentParams(
        text_document=types.TextDocumentIdentifier(uri=mac.as_uri())))
    assert srv._macro_registry.has_command("cdm saved_root")


def test_did_save_mid_scan_unsaved_buffer_wins(tmp_path, monkeypatch, scan_state):
    """did_save mid-scan where the buffer differs from disk: the buffer wins after the swap."""
    import types as python_types
    (tmp_path / "m").mkdir()
    mac = tmp_path / "m" / "s.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm disk_save\n", encoding="utf-8")
    server, _ = _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    server.workspace.text_documents[mac.as_uri()] = python_types.SimpleNamespace(
        source="!USER_ENTERED_COMMAND cdm buffer_save\n")
    srv.did_save(types.DidSaveTextDocumentParams(
        text_document=types.TextDocumentIdentifier(uri=mac.as_uri())))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm buffer_save")
    assert not srv._macro_registry.has_command("cdm disk_save")


def test_dirty_path_in_ignored_folder_is_not_registered(tmp_path, monkeypatch, scan_state):
    """A dirty path the ignore settings cover stays out, as it would in the scan."""
    (tmp_path / ".worktrees" / "a").mkdir(parents=True)
    wmac = tmp_path / ".worktrees" / "a" / "w.mac"
    wcmd = tmp_path / ".worktrees" / "a" / "w.cmd"
    _scan_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees/*"])
    monkeypatch.setattr(srv, "_ude_ignore_patterns", [".worktrees/*"])
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    wmac.write_text("!USER_ENTERED_COMMAND cdm ignored\n", encoding="utf-8")
    wcmd.write_text(_UDE.format("ignored_ude"), encoding="utf-8")
    srv.did_change_watched_files(_watched(
        (wmac, types.FileChangeType.Created), (wcmd, types.FileChangeType.Created)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert not srv._macro_registry.has_command("cdm ignored")
    assert srv._ude_registry.lookup(".lib.ignored_ude") is None


def test_deleted_event_for_open_buffer_keeps_buffer_live_handler(tmp_path, monkeypatch, scan_state):
    """Outside a scan: a Deleted event for a file still open keeps the buffer's macro."""
    import types as python_types
    (tmp_path / "m").mkdir()
    mac = tmp_path / "m" / "o.mac"
    text = "!USER_ENTERED_COMMAND cdm open_kept\n"
    mac.write_text(text, encoding="utf-8")
    server, _ = _scan_env(monkeypatch, tmp_path)
    server.workspace.text_documents[mac.as_uri()] = python_types.SimpleNamespace(source=text)
    srv._refresh_macro_file(mac.as_uri(), text)
    mac.unlink()
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Deleted)))
    assert srv._macro_registry.has_command("cdm open_kept")


def test_deleted_event_for_open_buffer_keeps_buffer_at_swap(tmp_path, monkeypatch, scan_state):
    """Mid-scan: same rule at the swap — the open buffer wins over the deletion."""
    import types as python_types
    (tmp_path / "m").mkdir()
    mac = tmp_path / "m" / "o.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm open_disk\n", encoding="utf-8")
    server, _ = _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    server.workspace.text_documents[mac.as_uri()] = python_types.SimpleNamespace(
        source="!USER_ENTERED_COMMAND cdm open_buf\n")
    mac.unlink()
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Deleted)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm open_buf")
    assert not srv._macro_registry.has_command("cdm open_disk")


def test_event_between_registry_install_and_index_swap(tmp_path, monkeypatch, scan_state):
    """A deletion after phase 1 (registries live) but before phase 2 (index swap) is
    honoured by both."""
    (tmp_path / "m").mkdir()
    mac = tmp_path / "m" / "late.mac"
    cmd = tmp_path / "late.cmd"
    mac.write_text("!USER_ENTERED_COMMAND cdm late\n", encoding="utf-8")
    cmd.write_text("part create rigid_body name_and_position part_name = .m.late\n", encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch, n=2)
    srv._start_workspace_scan([str(tmp_path)])
    assert started.wait(10)
    assert srv._macro_registry.has_command("cdm late")  # phase 1 installed
    mac.unlink()
    cmd.unlink()
    srv.did_change_watched_files(_watched(
        (mac, types.FileChangeType.Deleted), (cmd, types.FileChangeType.Deleted)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert not srv._macro_registry.has_command("cdm late")
    assert srv._object_index.get_definitions(".m.late") == []


def test_back_to_back_scans_reset_dirty_set(tmp_path, monkeypatch, scan_state):
    """Each scan starts with an empty dirty set; it is cleared when the scan ends."""
    mac = tmp_path / "x.mac"
    mac.write_text("!USER_ENTERED_COMMAND cdm x\n", encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    started, release = _block_nth_install(monkeypatch)
    gen0 = srv._scan_generation
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started.wait(10)
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Changed)))
    assert srv._scan_dirty
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._scan_dirty is None

    started2, release2 = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert started2.wait(10)
    assert srv._scan_dirty == {}
    assert srv._scan_generation == gen0 + 2
    release2.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._scan_dirty is None



# ---------------------------------------------------------------------------
# Closing a file that was deleted while open removes its entries (no ghosts)
# ---------------------------------------------------------------------------

def _open_close_env(monkeypatch, tmp_path):
    server, open_doc = _scan_env(monkeypatch, tmp_path)

    def close_doc(path):
        server.workspace.text_documents.pop(path.as_uri(), None)  # pygls removes it first
        srv.did_close(types.DidCloseTextDocumentParams(
            text_document=types.TextDocumentIdentifier(uri=path.as_uri())))

    monkeypatch.setattr(server, "text_document_publish_diagnostics", lambda p: None, raising=False)
    return server, open_doc, close_doc


_GHOST_MAC = "!USER_ENTERED_COMMAND cdm b\npart create rigid_body name_and_position part_name = .m.ghost\n"


def _assert_no_ghost(path):
    assert not srv._macro_registry.has_command("cdm b")
    assert srv._object_index.get_definitions(".m.ghost") == []
    norm = os.path.normcase(str(path))
    assert not any(os.path.normcase(f) == norm for f in srv._macro_index.all_files())


def test_close_after_delete_while_open_removes_entries(tmp_path, monkeypatch, scan_state):
    """Delete while open keeps entries (buffer wins); closing the buffer drops them."""
    mac = tmp_path / "r.mac"
    mac.write_text(_GHOST_MAC, encoding="utf-8")
    _, open_doc, close_doc = _open_close_env(monkeypatch, tmp_path)
    open_doc(mac, _GHOST_MAC)
    mac.unlink()
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Deleted)))
    assert srv._macro_registry.has_command("cdm b")  # still open: buffer wins
    close_doc(mac)
    _assert_no_ghost(mac)


def test_close_after_delete_removes_ude(tmp_path, monkeypatch, scan_state):
    cmd = tmp_path / "defs.cmd"
    cmd.write_text(_UDE.format("ghost_ude"), encoding="utf-8")
    _, open_doc, close_doc = _open_close_env(monkeypatch, tmp_path)
    open_doc(cmd, _UDE.format("ghost_ude"))
    assert srv._ude_registry.lookup(".lib.ghost_ude") is not None
    cmd.unlink()
    srv.did_change_watched_files(_watched((cmd, types.FileChangeType.Deleted)))
    close_doc(cmd)
    assert srv._ude_registry.lookup(".lib.ghost_ude") is None


def test_close_of_existing_file_keeps_entries(tmp_path, monkeypatch, scan_state):
    """Closing a file that still exists on disk leaves its entries alone."""
    mac = tmp_path / "r.mac"
    mac.write_text(_GHOST_MAC, encoding="utf-8")
    _, open_doc, close_doc = _open_close_env(monkeypatch, tmp_path)
    open_doc(mac, _GHOST_MAC)
    close_doc(mac)
    assert srv._macro_registry.has_command("cdm b")


def test_close_after_delete_during_blocked_scan_no_ghost_after_swap(tmp_path, monkeypatch, scan_state):
    """Delete + close while a scan is blocked before its swaps: the swap must not bring it back."""
    mac = tmp_path / "r.mac"
    mac.write_text(_GHOST_MAC, encoding="utf-8")
    _, open_doc, close_doc = _open_close_env(monkeypatch, tmp_path)
    open_doc(mac, _GHOST_MAC)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)])
    assert started.wait(10)
    mac.unlink()
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Deleted)))
    close_doc(mac)
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    _assert_no_ghost(mac)


def test_close_after_delete_then_full_rescan_no_ghost(tmp_path, monkeypatch, scan_state):
    """After delete + close, a later full scan does not carry a stale live entry over."""
    mac = tmp_path / "r.mac"
    mac.write_text(_GHOST_MAC, encoding="utf-8")
    _, open_doc, close_doc = _open_close_env(monkeypatch, tmp_path)
    open_doc(mac, _GHOST_MAC)
    mac.unlink()
    srv.did_change_watched_files(_watched((mac, types.FileChangeType.Deleted)))
    close_doc(mac)
    srv._start_workspace_scan([str(tmp_path)])
    assert srv.wait_for_workspace_scan(timeout=10)
    _assert_no_ghost(mac)


@pytest.mark.parametrize("rel", [".worktrees/a/w.mac", "notes/x.txt.mac.bak"])
def test_watched_changed_event_respects_patterns_and_ignores(tmp_path, monkeypatch, scan_state, rel):
    """Outside a scan, Created/Changed go through the same match/ignore rules as did_save."""
    p = tmp_path / rel
    p.parent.mkdir(parents=True)
    p.write_text("!USER_ENTERED_COMMAND cdm should_not_register\n", encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees/*"])
    srv.did_change_watched_files(_watched((p, types.FileChangeType.Changed)))
    assert not srv._macro_registry.has_command("cdm should_not_register")


def test_watched_changed_event_refreshes_ude(tmp_path, monkeypatch, scan_state):
    """A Changed event on a UDE .cmd updates the UDE registry too."""
    cmd = tmp_path / "defs.cmd"
    cmd.write_text(_UDE.format("w_old"), encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    srv._refresh_ude_file(cmd.as_uri(), cmd.read_text(encoding="utf-8"))
    cmd.write_text(_UDE.format("w_new"), encoding="utf-8")
    srv.did_change_watched_files(_watched((cmd, types.FileChangeType.Changed)))
    assert srv._ude_registry.lookup(".lib.w_new") is not None
    assert srv._ude_registry.lookup(".lib.w_old") is None


def test_watched_deleted_event_removes_ude_and_index_entries(tmp_path, monkeypatch, scan_state):
    """Deleting a closed file (no scan running) drops its UDEs and every index entry,
    including walk-indexed keys whose separators differ from the URI-derived path."""
    cmd = tmp_path / "defs.cmd"
    text = _UDE.format("del_ude") + "part create rigid_body name_and_position part_name = .m.del\n"
    cmd.write_text(text, encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    srv._start_workspace_scan([str(tmp_path)])
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.del_ude") is not None
    assert srv._object_index.get_definitions(".m.del")
    cmd.unlink()
    srv.did_change_watched_files(_watched((cmd, types.FileChangeType.Deleted)))
    assert srv._ude_registry.lookup(".lib.del_ude") is None
    assert srv._object_index.get_definitions(".m.del") == []
    norm = os.path.normcase(str(cmd))
    assert not any(os.path.normcase(f) == norm for f in srv._macro_index.all_files())


def test_index_swap_does_not_index_ignored_file_saved_mid_scan(tmp_path, monkeypatch, scan_state):
    """A file under an ignored folder that changes during the walk stays out of the index."""
    ign = tmp_path / ".worktrees" / "w" / "x.cmd"
    ign.parent.mkdir(parents=True)
    keep = tmp_path / "keep.cmd"
    mk = "part create rigid_body name_and_position part_name = {}\n"
    ign.write_text(mk.format(".m.ign_old"), encoding="utf-8")
    keep.write_text(mk.format(".m.keep_old"), encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_macro_ignore_patterns", [".worktrees/*"])
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(tmp_path)], scan_macros=False)
    assert started.wait(10)
    ign.write_text(mk.format(".m.ign_new"), encoding="utf-8")
    keep.write_text(mk.format(".m.keep_new"), encoding="utf-8")
    srv.did_change_watched_files(_watched(
        (ign, types.FileChangeType.Changed), (keep, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._object_index.get_definitions(".m.ign_new") == []
    assert srv._object_index.get_definitions(".m.ign_old") == []
    assert srv._object_index.get_definitions(".m.keep_new")
    assert srv._object_index.get_definitions(".m.keep_old") == []


def test_index_swap_keeps_outside_root_file_changed_mid_scan(tmp_path, monkeypatch, scan_state):
    """A file outside every workspace root that changes mid-walk is re-read, not dropped."""
    ws, outside_dir = tmp_path / "ws", tmp_path / "elsewhere"
    ws.mkdir()
    outside_dir.mkdir()
    outside = outside_dir / "o.cmd"
    mk = "part create rigid_body name_and_position part_name = {}\n"
    outside.write_text(mk.format(".m.out_old"), encoding="utf-8")
    _scan_env(monkeypatch, ws)
    started, release = _block_nth_install(monkeypatch)
    srv._start_workspace_scan([str(ws)], scan_macros=False)
    assert started.wait(10)
    outside.write_text(mk.format(".m.out_new"), encoding="utf-8")
    srv.did_change_watched_files(_watched((outside, types.FileChangeType.Changed)))
    release.set()
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._object_index.get_definitions(".m.out_new")
    assert srv._object_index.get_definitions(".m.out_old") == []


def test_enabling_scan_via_config_also_scans_udes(tmp_path, monkeypatch, scan_state):
    """Turning scanWorkspaceMacros on at runtime loads workspace UDEs too (startup skipped them)."""
    (tmp_path / "defs.cmd").write_text(_UDE.format("late_ude"), encoding="utf-8")
    (tmp_path / "t.mac").write_text("!USER_ENTERED_COMMAND cdm late\n", encoding="utf-8")
    _scan_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_scan_workspace_macros", False)
    srv.did_change_configuration(types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"scanWorkspaceMacros": True}}}))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm late")
    assert srv._ude_registry.lookup(".lib.late_ude") is not None


def test_matches_scan_nested_roots_tries_every_root(tmp_path, monkeypatch):
    """With nested workspace roots, an ignore hit under one root must not hide a file
    another root legitimately scans (scan_macro_files works per root)."""
    sub = tmp_path / "sub"
    sub.mkdir()
    f = sub / "n.mac"
    f.write_text("!USER_ENTERED_COMMAND cdm nested\n", encoding="utf-8")
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path), str(sub)])
    assert srv._matches_scan(str(f), ["**/*.mac"], ["sub/*"]) is True
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])
    assert srv._matches_scan(str(f), ["**/*.mac"], ["sub/*"]) is False


# ---------------------------------------------------------------------------
# linter.severity (msc-adams.linter.severity)
# ---------------------------------------------------------------------------

# One error (E001 unknown command) plus one warning (W103 dangling '&' at EOF).
_MIXED_SEVERITY_TEXT = "not_a_real_command foo = bar\nmodel create model_name = m &\n"


def _capture_publish(monkeypatch):
    published = []
    monkeypatch.setattr(
        srv.server, "text_document_publish_diagnostics", lambda p: published.append(p)
    )
    return published


def _lsp_severities(params):
    return {d.severity for d in params.diagnostics}


@pytest.fixture
def _reset_min_severity():
    saved = srv._min_severity
    yield
    srv._min_severity = saved


def test_validate_document_default_severity_reports_all(monkeypatch, _reset_min_severity):
    published = _capture_publish(monkeypatch)
    srv._schema = Schema.load()
    srv._min_severity = "info"
    srv._validate_document("file:///sev.cmd", _MIXED_SEVERITY_TEXT)
    sev = _lsp_severities(published[0])
    assert types.DiagnosticSeverity.Error in sev
    assert types.DiagnosticSeverity.Warning in sev


def test_validate_document_honours_min_severity_error(monkeypatch, _reset_min_severity):
    published = _capture_publish(monkeypatch)
    srv._schema = Schema.load()
    srv._min_severity = "error"
    srv._validate_document("file:///sev.cmd", _MIXED_SEVERITY_TEXT)
    sev = _lsp_severities(published[0])
    assert sev == {types.DiagnosticSeverity.Error}


def test_main_severity_arg_sets_min_severity(monkeypatch, _reset_min_severity):
    """`--severity error` on the command line sets the module global and filters output."""
    monkeypatch.setattr(srv.server, "start_io", lambda: None)
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp", "--severity", "error"])
    srv.main()
    assert srv._min_severity == "error"

    published = _capture_publish(monkeypatch)
    srv._validate_document("file:///sev.cmd", _MIXED_SEVERITY_TEXT)
    sev = _lsp_severities(published[0])
    assert sev == {types.DiagnosticSeverity.Error}


def test_main_severity_default_is_info(monkeypatch, _reset_min_severity):
    monkeypatch.setattr(srv.server, "start_io", lambda: None)
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp"])
    srv._min_severity = "error"
    srv.main()
    assert srv._min_severity == "info"


def test_main_rejects_invalid_severity(monkeypatch, _reset_min_severity):
    monkeypatch.setattr(srv.server, "start_io", lambda: None)
    monkeypatch.setattr(sys, "argv", ["adams-cmd-lsp", "--severity", "bogus"])
    with pytest.raises(SystemExit):
        srv.main()


def _open_doc_server(monkeypatch, uri, text):
    """Mock server whose workspace holds one open doc and which records publishes."""
    import types as python_types
    published = []
    mock_server = python_types.SimpleNamespace(
        workspace=python_types.SimpleNamespace(
            text_documents={uri: python_types.SimpleNamespace(source=text)},
            folders={},
        ),
        text_document_publish_diagnostics=lambda p: published.append(p),
    )
    monkeypatch.setattr(srv, "server", mock_server)
    return published


def test_did_change_configuration_severity_applies_live(monkeypatch, _reset_min_severity):
    """Changing linter.severity re-lints open docs and drops warnings, no restart."""
    uri = "file:///sev.cmd"
    published = _open_doc_server(monkeypatch, uri, _MIXED_SEVERITY_TEXT)
    srv._schema = Schema.load()
    srv._min_severity = "info"
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    srv._validate_document(uri, _MIXED_SEVERITY_TEXT)
    assert types.DiagnosticSeverity.Warning in _lsp_severities(published[-1])

    srv.did_change_configuration(types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"severity": "error"}}}
    ))
    assert srv._min_severity == "error"
    assert _lsp_severities(published[-1]) == {types.DiagnosticSeverity.Error}

    # And back to info: warnings return.
    srv.did_change_configuration(types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"severity": "info"}}}
    ))
    assert types.DiagnosticSeverity.Warning in _lsp_severities(published[-1])


@pytest.mark.parametrize("bad", ["bogus", "", "ERROR", None, 3, ["error"], {"a": 1}])
def test_did_change_configuration_invalid_severity_ignored(monkeypatch, _reset_min_severity, bad):
    uri = "file:///sev.cmd"
    _open_doc_server(monkeypatch, uri, _MIXED_SEVERITY_TEXT)
    srv._schema = Schema.load()
    srv._min_severity = "warning"
    srv._scan_workspace_macros = False
    srv._workspace_roots = []

    srv.did_change_configuration(types.DidChangeConfigurationParams(
        settings={"msc-adams": {"linter": {"severity": bad}}}
    ))
    assert srv._min_severity == "warning"



# ---------------------------------------------------------------------------
# did_change_configuration: live udePaths / udeIgnorePaths / macroIgnorePaths,
# replace-mode rescans, no rescan for restart keys (macroPaths)
# ---------------------------------------------------------------------------

_UDE_INSTANCE_DOC = (
    "assembly create instance definition_name=.lib.cfg_ude instance_name=.m.i1\n"
    "variable modify variable_name=.m.i1.k real_value=1\n"
)


def _cfg(**linter):
    return types.DidChangeConfigurationParams(settings={"msc-adams": {"linter": linter}})


def _cfg_env(monkeypatch, tmp_path, docs=None):
    """Mock server recording published diagnostic codes; spy on _start_workspace_scan."""
    published = {}
    server = _make_scan_server(tmp_path, docs)
    server.text_document_publish_diagnostics = (
        lambda p: published.__setitem__(p.uri, [d.code for d in p.diagnostics])
    )
    monkeypatch.setattr(srv, "server", server)
    monkeypatch.setattr(srv, "_workspace_roots", [str(tmp_path)])
    calls = []
    real = srv._start_workspace_scan

    def spy(paths, **kw):
        calls.append(kw)
        return real(paths, **kw)

    monkeypatch.setattr(srv, "_start_workspace_scan", spy)
    return published, calls


def _write_ude(path, name="cfg_ude"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_UDE.format(name), encoding="utf-8")


def test_udepaths_change_triggers_one_ude_scan_and_clears_diagnostic(tmp_path, monkeypatch, scan_state):
    _write_ude(tmp_path / "ud" / "defs.cmd")
    uri = "file:///C:/x/open.cmd"
    published, calls = _cfg_env(monkeypatch, tmp_path, {uri: _UDE_INSTANCE_DOC})
    monkeypatch.setattr(srv, "_ude_patterns", ["nothing/*.cmd"])
    srv._validate_document(uri, _UDE_INSTANCE_DOC)
    assert "I202" in published[uri]  # UDE unknown: instance child unresolved

    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)

    assert len(calls) == 1 and calls[0]["scan_udes"] is True
    assert calls[0]["replace"] is True and calls[0]["build_index"] is False
    assert srv._ude_registry.lookup(".lib.cfg_ude") is not None
    assert "I202" not in published[uri]


def test_removing_ude_pattern_removes_registered_ude(tmp_path, monkeypatch, scan_state):
    _write_ude(tmp_path / "ud" / "defs.cmd")
    _cfg_env(monkeypatch, tmp_path)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.cfg_ude") is not None
    srv.did_change_configuration(_cfg(udePaths=["other/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.cfg_ude") is None


def test_adding_ude_ignore_removes_registered_ude(tmp_path, monkeypatch, scan_state):
    _write_ude(tmp_path / "ud" / "defs.cmd")
    _cfg_env(monkeypatch, tmp_path)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.cfg_ude") is not None
    srv.did_change_configuration(_cfg(udeIgnorePaths=["ud/*"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.cfg_ude") is None


def test_adding_macro_ignore_removes_registered_macro(tmp_path, monkeypatch, scan_state):
    (tmp_path / "m").mkdir()
    (tmp_path / "m" / "t.mac").write_text("!USER_ENTERED_COMMAND cdm gone_soon\n", encoding="utf-8")
    _cfg_env(monkeypatch, tmp_path)
    srv._start_workspace_scan([str(tmp_path)], build_index=False)
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_registry.has_command("cdm gone_soon")
    srv.did_change_configuration(_cfg(macroIgnorePaths=["m/*"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert not srv._macro_registry.has_command("cdm gone_soon")


def test_config_rescan_keeps_open_buffer_definitions(tmp_path, monkeypatch, scan_state):
    """Replace drops disk-only entries, but a matching open buffer is re-applied."""
    on_disk = tmp_path / "ud" / "defs.cmd"
    _write_ude(on_disk)
    other = tmp_path / "ud" / "buf.cmd"
    other.write_text("! placeholder\n", encoding="utf-8")
    _cfg_env(monkeypatch, tmp_path, {other.as_uri(): _UDE.format("buffer_ude")})
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.buffer_ude") is not None
    assert srv._ude_registry.lookup(".lib.cfg_ude") is not None
    srv.did_change_configuration(_cfg(udeIgnorePaths=["ud/defs.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_registry.lookup(".lib.buffer_ude") is not None
    assert srv._ude_registry.lookup(".lib.cfg_ude") is None


def test_ignore_change_rebuilds_reference_index(tmp_path, monkeypatch, scan_state):
    (tmp_path / "skip").mkdir()
    (tmp_path / "skip" / "a.mac").write_text("!USER_ENTERED_COMMAND cdm idx_mac\n", encoding="utf-8")
    (tmp_path / "skip" / "b.cmd").write_text(
        "part create rigid_body name_and_position part_name = .m.idx_part\n", encoding="utf-8")
    (tmp_path / "keep.cmd").write_text(
        "part create rigid_body name_and_position part_name = .m.keep_part\n", encoding="utf-8")
    _, calls = _cfg_env(monkeypatch, tmp_path)
    srv._build_index_for_workspace([str(tmp_path)])
    assert srv._object_index.get_definitions(".m.idx_part")
    assert any(f.endswith("a.mac") for f in srv._macro_index.all_files())

    srv.did_change_configuration(_cfg(udeIgnorePaths=["skip/*"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert calls[-1]["build_index"] is True
    assert srv._object_index.get_definitions(".m.idx_part") == []
    assert srv._object_index.get_definitions(".m.keep_part")

    # macroIgnorePaths takes the same path (the index drops ignored .mac files)
    srv.did_change_configuration(_cfg(udeIgnorePaths=[]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert any(f.endswith("a.mac") for f in srv._macro_index.all_files())
    srv.did_change_configuration(_cfg(macroIgnorePaths=["skip/*"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert calls[-1]["build_index"] is True
    assert not any(f.endswith("a.mac") for f in srv._macro_index.all_files())


def test_ude_paths_only_change_does_not_rebuild_index(tmp_path, monkeypatch, scan_state):
    _, calls = _cfg_env(monkeypatch, tmp_path)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert len(calls) == 1 and calls[0]["build_index"] is False


def test_empty_ude_paths_falls_back_to_defaults(tmp_path, monkeypatch, scan_state):
    from adams_cmd_lsp.ude import DEFAULT_UDE_PATTERNS
    _write_ude(tmp_path / "defs.cmd")
    _cfg_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_ude_patterns", ["nothing/*.cmd"])
    srv.did_change_configuration(_cfg(udePaths=[]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_patterns == list(DEFAULT_UDE_PATTERNS)
    assert srv._ude_registry.lookup(".lib.cfg_ude") is not None


def test_ude_change_with_scan_disabled_does_not_scan_udes(tmp_path, monkeypatch, scan_state):
    """UDE scanning stays gated on scanWorkspaceMacros: patterns are stored, nothing scanned."""
    _write_ude(tmp_path / "ud" / "defs.cmd")
    _, calls = _cfg_env(monkeypatch, tmp_path)
    monkeypatch.setattr(srv, "_scan_workspace_macros", False)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._ude_patterns == ["ud/*.cmd"]
    assert len(srv._ude_registry) == 0
    assert calls == []


def test_macro_paths_change_skips_live_rescan(tmp_path, monkeypatch, scan_state):
    """macroPaths is a client restart key; rescanning on the doomed server is wasted work."""
    (tmp_path / "m").mkdir()
    (tmp_path / "m" / "t.mac").write_text("!USER_ENTERED_COMMAND cdm via_paths\n", encoding="utf-8")
    _, calls = _cfg_env(monkeypatch, tmp_path)
    srv.did_change_configuration(_cfg(macroPaths=["m/*.mac"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    assert srv._macro_patterns == ["m/*.mac"]
    assert calls == []


def test_repeated_identical_ude_paths_does_not_rescan(tmp_path, monkeypatch, scan_state):
    _, calls = _cfg_env(monkeypatch, tmp_path)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"]))
    assert srv.wait_for_workspace_scan(timeout=10)
    srv.did_change_configuration(_cfg(udePaths=["ud/*.cmd"], showMacroHint=False))
    assert len(calls) == 1


def test_get_command_key_at_position_registry_macro_extra_whitespace(tmp_path):
    """A double-spaced macro call resolves to the macro; the range spans the source text."""
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="cdm wear", parameters={}, source_file=str(tmp_path / "w.mac")))
    srv._schema = Schema.load()
    srv._macro_registry = reg
    text = "  cdm   wear part_name=p1\n"
    result = srv._get_command_key_at_position(text, 0, "file:///test.cmd")
    assert result is not None
    origin, key, _macro_def, origin_range = result
    assert origin == "registry"
    assert key == "cdm wear"
    assert origin_range == (0, 2, len("  cdm   wear"))


# ---------------------------------------------------------------------------
# Adams product commands (schema product layer)
# ---------------------------------------------------------------------------

def _product_schema():
    from adams_cmd_lsp.schema import build_command_tree
    core = Schema.load(product_path=False)
    data = {"commands": dict(core._core_commands), "command_tree": core._tree}
    products = {"commands": {
        "amachinery gear settings": {"product": "Adams Machinery", "args": {
            "units": {"type": "string", "macro_type": "list(mm,m)", "default": "mm", "min_prefix": 1},
            "precision": {"type": "integer", "macro_type": "integer", "min_prefix": 1},
        }},
    }}
    assert build_command_tree  # imported for symmetry with the schema module
    return Schema(data, products)


def test_get_command_key_at_position_product_command():
    srv._schema = _product_schema()
    srv._macro_registry = None
    result = srv._get_command_key_at_position("am gear set units=mm\n", 0, "file:///t.cmd")
    assert result is not None
    origin, key, macro_def, origin_range = result
    assert origin == "product"
    assert key == "amachinery gear settings"
    assert set(macro_def.parameters) == {"units", "precision"}
    assert origin_range == (0, 0, len("am gear set"))


def test_get_command_key_at_position_product_prefers_workspace_macro():
    from adams_cmd_lsp.macros import MacroRegistry, MacroDefinition
    reg = MacroRegistry()
    reg.register(MacroDefinition(command="amachinery gear settings", parameters={}, source_file="/src/s.cmd"))
    srv._schema = _product_schema()
    srv._macro_registry = reg
    origin, key, macro_def, _ = srv._get_command_key_at_position(
        "amachinery gear settings\n", 0, "file:///t.cmd")
    assert origin == "registry"
    assert macro_def.source_file == "/src/s.cmd"


def test_hover_product_command(monkeypatch):
    uri = "file:///test.cmd"
    monkeypatch.setattr(srv, "server", _make_mock_doc("amachinery gear settings units=mm\n", uri))
    srv._schema = _product_schema()
    srv._macro_registry = None
    result = srv.hover(types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=2),
    ))
    assert result is not None
    assert "# amachinery gear settings" in result.contents.value
    assert "Adams Machinery command" in result.contents.value
    assert "`units`" in result.contents.value


def test_goto_definition_product_command_without_source_returns_none(monkeypatch):
    uri = "file:///test.cmd"
    monkeypatch.setattr(srv, "server", _make_mock_doc("amachinery gear settings\n", uri))
    srv._schema = _product_schema()
    srv._macro_registry = None
    result = srv.goto_definition(types.DefinitionParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=2),
    ))
    assert not result


def test_hover_core_command_still_returns_none(monkeypatch):
    uri = "file:///test.cmd"
    monkeypatch.setattr(srv, "server", _make_mock_doc("marker create marker_name=.m.p.mk\n", uri))
    srv._schema = _product_schema()
    srv._macro_registry = None
    result = srv.hover(types.HoverParams(
        text_document=types.TextDocumentIdentifier(uri=uri),
        position=types.Position(line=0, character=2),
    ))
    assert result is None


def test_product_macro_def_cache_is_per_schema():
    """Two schemas defining the same product key with different args don't share a cached view."""
    core = Schema.load(product_path=False)
    data = {"commands": dict(core._core_commands), "command_tree": core._tree}
    a = Schema(data, {"commands": {"foo bar": {"product": "Adams Car", "args": {"x": {"type": "string"}}}}})
    b = Schema(data, {"commands": {"foo bar": {"product": "Adams Car", "args": {"y": {"type": "string"}}}}})
    srv._macro_registry = None
    srv._schema = a
    assert set(srv._product_macro_def("foo bar").parameters) == {"x"}
    srv._schema = b
    assert set(srv._product_macro_def("foo bar").parameters) == {"y"}
