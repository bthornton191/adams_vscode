"""Tests for the product-command layer of the schema.

Adams products (Car, Machinery, Gear AT, ...) add commands to Adams View through
macros.  The linter ships them in ``data/product_commands.json`` and treats them
as built-in commands.  Most tests use a small synthetic schema so they don't
depend on the generated data; a few smoke-test the bundled file.
"""

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from adams_cmd_lsp.linter import lint_text  # noqa: E402
from adams_cmd_lsp.macros import MacroDefinition, MacroParameter, MacroRegistry  # noqa: E402
from adams_cmd_lsp.references import index_file_text  # noqa: E402
from adams_cmd_lsp.schema import Schema, build_command_tree, _DEFAULT_PRODUCT_PATH  # noqa: E402


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _core():
    commands = {
        "marker create": {"args": {"marker_name": {"type": "new_object", "min_prefix": 1}}},
        "marker modify": {"args": {"marker_name": {"type": "existing_object", "min_prefix": 1}}},
        "macro read": {"args": {
            "macro_name": {"type": "string", "min_prefix": 3},
            "file_name": {"type": "string", "min_prefix": 1},
            "user_entered_command": {"type": "string", "min_prefix": 1},
        }},
        "material create": {"args": {"material_name": {"type": "new_object", "min_prefix": 1}}},
    }
    return {"commands": commands, "command_tree": build_command_tree(commands)}


def _products():
    return {"commands": {
        "amachinery gear settings": {"product": "amachinery", "args": {
            "units": {"type": "string", "enum_values": ["mm", "m"], "macro_type": "list(mm,m)", "min_prefix": 1},
        }},
        "amachinery gear adv_3d element tool file_info": {"product": "amachinery", "args": {
            "file_name": {"type": "string", "macro_type": "file(*.*)", "min_prefix": 1},
            "calling_var": {"type": "unknown", "macro_type": "variable", "min_prefix": 1},
        }},
        "mdi gear_at load": {"product": "gear_at", "args": {}},
        # Collides with a core command: the core definition must win.
        "marker create": {"product": "acar", "args": {"bogus": {"type": "string", "min_prefix": 1}}},
        # Shares the first keyword prefix 'ma' with core 'marker'/'macro'/'material'.
        "machinery_toolkit run": {"product": "amachinery", "args": {}},
    }}


def _schema():
    return Schema(_core(), _products())


def _codes(diags):
    return [d.code for d in diags]


# ---------------------------------------------------------------------------
# Schema layer
# ---------------------------------------------------------------------------

def test_product_command_is_known():
    s = _schema()
    assert s.has_command("amachinery gear settings")
    assert s.is_product_command("amachinery gear settings")
    assert s.get_product("amachinery gear settings") == "amachinery"


def test_core_command_wins_collision():
    s = _schema()
    assert not s.is_product_command("marker create")
    assert "bogus" not in s.get_args("marker create")
    assert s.get_product("marker create") is None


def test_product_resolves_exact_and_abbreviated():
    s = _schema()
    assert s.resolve_command_key("amachinery gear settings".split()) == ("amachinery gear settings", None)
    assert s.resolve_command_key(["am", "gear", "set"]) == ("amachinery gear settings", None)


def test_core_abbreviations_unchanged_by_products():
    """'ma' -> ambiguous among core (marker/macro/material) before and after products.

    The product tree is separate, so 'machinery_toolkit' never makes a core
    abbreviation that used to resolve stop resolving.
    """
    core_only = Schema(_core())
    with_products = _schema()
    for tokens in (["mar", "cre"], ["mac", "read"], ["mat", "cre"], ["marker", "mod"]):
        assert core_only.resolve_command_key(tokens) == with_products.resolve_command_key(tokens), tokens


def test_unknown_command_still_unresolved():
    s = _schema()
    key, err = s.resolve_command_key(["amachinery", "gear", "nonexistent"])
    assert key is None
    assert err == 2  # furthest token reached across both trees


def test_load_without_products():
    s = Schema.load(product_path=False)
    assert not list(s.product_commands())


def test_load_with_explicit_product_file(tmp_path):
    p = tmp_path / "products.json"
    p.write_text(json.dumps(_products()), encoding="utf-8")
    s = Schema.load(product_path=p)
    assert s.is_product_command("mdi gear_at load")


def test_load_caches_product_layer_but_sees_file_changes(tmp_path):
    p = tmp_path / "products.json"
    p.write_text(json.dumps({"commands": {"foo bar": {"product": "x", "args": {}}}}), encoding="utf-8")
    a = Schema.load(product_path=p)
    b = Schema.load(product_path=p)
    assert a._product_tree is b._product_tree  # shared, not rebuilt
    p.write_text(json.dumps({"commands": {"foo baz qux": {"product": "x", "args": {}}}}), encoding="utf-8")
    os.utime(p, ns=(os.stat(p).st_atime_ns, os.stat(p).st_mtime_ns + 10_000_000))
    c = Schema.load(product_path=p)
    assert c.is_product_command("foo baz qux")
    assert not c.is_product_command("foo bar")


# ---------------------------------------------------------------------------
# Linting
# ---------------------------------------------------------------------------

def test_product_command_no_e001_without_macro_scan():
    diags = lint_text("amachinery gear settings units=mm\n", schema=_schema(), macro_registry=None)
    assert "E001" not in _codes(diags)


def test_product_command_with_extra_whitespace():
    text = "amachinery gear adv_3d element  tool file_info file_name=x calling_var=y\n"
    diags = lint_text(text, schema=_schema())
    assert not diags, diags


def test_product_command_invalid_argument_e002():
    diags = lint_text("amachinery gear settings colour=red\n", schema=_schema())
    assert "E002" in _codes(diags)


def test_product_command_invalid_enum_e004():
    diags = lint_text("amachinery gear settings units=inch\n", schema=_schema())
    assert "E004" in _codes(diags)


def test_product_command_without_args_accepts_any_argument():
    """No declared parameters (header-less loader macro) -> no E002."""
    diags = lint_text("mdi gear_at load anything=1\n", schema=_schema())
    assert not diags, diags


def test_product_command_never_reports_missing_required():
    diags = lint_text("amachinery gear adv_3d element tool file_info\n", schema=_schema())
    assert "E005" not in _codes(diags)


def test_unknown_command_still_e001():
    diags = lint_text("amachinery gear nonexistent\n", schema=_schema())
    assert "E001" in _codes(diags)


def test_exact_workspace_macro_beats_abbreviated_product_command():
    """'am gear set' as an exact workspace macro must use the macro, not the product command."""
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="am gear set",
        parameters={"x": MacroParameter(name="x")},
        source_file="/ws/m.mac",
    ))
    diags = lint_text("am gear set x=1\n", schema=_schema(), macro_registry=reg)
    assert not diags, diags  # 'x' is valid for the macro, though not for the product command


# ---------------------------------------------------------------------------
# References index
# ---------------------------------------------------------------------------

def test_product_command_indexed_under_canonical_key():
    refs = index_file_text("am gear set units=mm\n", _schema())
    assert [r.command_key for r in refs] == ["amachinery gear settings"]


def test_core_command_not_indexed():
    assert index_file_text("marker create marker_name=.m.mk\n", _schema()) == []


# ---------------------------------------------------------------------------
# Bundled data smoke tests
# ---------------------------------------------------------------------------

_bundled = pytest.mark.skipif(not _DEFAULT_PRODUCT_PATH.exists(), reason="product_commands.json not generated")


@_bundled
def test_bundled_includes_amachinery_gear_commands():
    s = Schema.load()
    assert s.is_product_command("amachinery gear adv_3d element tool file_info")
    assert s.is_product_command("amachinery gear adv_3d element readv3")
    assert s.is_product_command("amachinery gear adv_3d toolkit warning")


@_bundled
def test_bundled_has_no_core_collisions_and_valid_keys():
    import re
    s = Schema.load()
    core = Schema.load(product_path=False)
    kw = re.compile(r"^[a-z][a-z0-9_]*$")
    for key in s.product_commands():
        assert not core.has_command(key), key
        assert all(kw.match(t) for t in key.split()), key


@_bundled
def test_bundled_original_report_lints_clean():
    """The amachinery modify.mac pattern from the original report lints with no E001."""
    text = (
        "amachinery gear adv_3d element readv3 instance_name = $instance_name &\n"
        "   ude_property_file = (eval($instance_name.ude_property_file))\n"
        "amachinery gear adv_3d element  tool file_info & \n"
        "   file_name=(eval($instance_name.cad_file)) &\n"
        "   calling_var=$_self.file_info_cad\n"
        "amachinery gear adv_3d toolkit warning type = error warning = \"x\"\n"
    )
    diags = lint_text(text, macro_registry=None)
    assert "E001" not in _codes(diags), diags


# ---------------------------------------------------------------------------
# Review fixes: exact-key workspace macro precedence, core-aware abbreviations,
# E001 column with extra whitespace
# ---------------------------------------------------------------------------

def test_exact_key_workspace_macro_beats_product_command():
    """Same key as a product command: E002 checks the workspace macro's params."""
    reg = MacroRegistry()
    reg.register(MacroDefinition(
        command="amachinery gear settings",
        parameters={"zzz": MacroParameter(name="zzz")},
        source_file="/src/settings.cmd",
    ))
    diags = lint_text("amachinery gear settings zzz=1\n", schema=_schema(), macro_registry=reg)
    assert not diags, diags
    diags = lint_text("amachinery gear settings units=mm\n", schema=_schema(), macro_registry=reg)
    assert "E002" in _codes(diags)  # 'units' is the product schema's, not the macro's


def test_product_abbreviation_respects_core_siblings():
    """Core 'macro' shares 'mac' with product 'machinery_toolkit'.

    In Adams all commands share one tree, so the product keyword needs 'mach'
    (4 chars), not the 1 char it would need among product keywords alone.
    """
    s = _schema()
    assert s._product_tree["children"]["machinery_toolkit"]["min_prefix"] == 4
    assert s.resolve_command_key(["mac", "run"])[0] is None
    assert s.resolve_command_key(["mach", "run"]) == ("machinery_toolkit run", None)
    assert "E001" in _codes(lint_text("mac run\n", schema=s))


def test_product_child_under_core_keyword_respects_core_children():
    """Product 'marker cleanup' sits under core 'marker' next to 'create'/'modify'."""
    core = _core()
    products = {"commands": {"marker cleanup": {"product": "Adams Car", "args": {}}}}
    s = Schema(core, products)
    node = s._product_tree["children"]["marker"]["children"]["cleanup"]
    assert node["min_prefix"] == 2  # 'c' alone collides with core 'create'
    assert s.resolve_command_key(["marker", "cl"]) == ("marker cleanup", None)
    # Core resolution is deliberately untouched: 'marker c' stays 'marker create'.
    assert s.resolve_command_key(["marker", "c"]) == ("marker create", None)


def test_e001_column_with_extra_whitespace():
    line = "marker  crate marker_name=.m.p.mk\n"
    diags = [d for d in lint_text(line, schema=_schema()) if d.code == "E001"]
    assert diags
    assert diags[0].column == line.index("crate")
    assert diags[0].end_column == line.index("crate") + len("crate")


def test_e001_column_on_continuation_line():
    text = "marker &\n    crate marker_name=.m.p.mk\n"
    diags = [d for d in lint_text(text, schema=_schema()) if d.code == "E001"]
    assert diags
    assert (diags[0].line, diags[0].column) == (1, 4)


@_bundled
def test_bundled_core_abbreviation_blocks_product_abbreviation():
    """Core 'measure' needs its full name; 'meas dis' must not reach 'measure display'."""
    s = Schema.load()
    if not s.is_product_command("measure display"):
        pytest.skip("measure display not in bundled product data")
    assert s.resolve_command_key(["meas", "dis"])[0] is None


@_bundled
def test_bundled_product_names_are_user_facing():
    s = Schema.load()
    names = {s.get_product(k) for k in s.product_commands()}
    assert all(n and n.startswith("Adams") for n in names), names
