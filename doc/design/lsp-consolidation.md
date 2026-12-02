# Design: consolidate CMD hover and completion into the LSP

Status: **proposal, no implementation.** Ben decides whether to proceed.
Baseline: `origin/release/next` @ `938b3ee` (includes PR #35, which rewrote
`cmd_lsp_client.ts.js`), 2026-12-02. Card: t_541d2ccb.
All `file:line` references are against that commit. `server.py` is cited in
today's 3015-line layout (the refactor is deferred).

Paths: `src/…` is the extension; `lsp/…` abbreviates `adams-cmd-lsp/adams_cmd_lsp/…`;
`lsp-tests/…` is `adams-cmd-lsp/tests/…`.

---

## 0. Summary

* Built-in command hover/completion is implemented only in two JS providers
  (632 lines) plus 1470 lines of JS tests. The LSP explicitly returns nothing
  for built-ins and defers to JS (§1.2).
* The JS side contains a **second copy of the command parser and the
  abbreviation resolver** (ported from Python, then diverged). The divergence is
  already visible in behavior: single-quoted values, `!` inside parentheses and
  whitespace-before-comma values behave differently in JS and Python (§2).
* The JS side also reads a **different command universe** than the LSP:
  `structured.json` (1144 commands) vs `command_schema.json` (1246). 43 commands
  have different argument lists and 63 argument-value lists differ (§2.3).
* Resources can reach the LSP three ways (§1.4). Recommendation: pass a
  resource directory via `initializationOptions` first; keep pip package-data
  for a later, separate step if a non-VS Code consumer appears.
* Migration is 9 independently shippable steps, ~14 dev-days ±50% (§4). Each
  step can be released while the JS providers still work. The JS providers
  stay registered until the final step, gated per feature (§3.1).
* Five decisions need Ben before step 1 (§5). The biggest: today hover and
  completion work with **no Python interpreter**; after consolidation they will
  not unless a JS fallback is kept.

---

## 1. Feature matrix: today

### 1.1 What the JS providers do

Registered in `src/extension.ts.js` for `{scheme:"file", language:"adams_cmd"}`:
hover at `:149-161`, completion at `:163-176` (extra trigger character `=` at `:174`).

| # | Feature | JS implementation | Data |
|---|---|---|---|
| H1 | Design-function hover | `cmd_hover_provider.ts.js:181-191` — word lowercased (`:113`), looked up in a `Map`; miss → telemetry only (`:193-195`) | `resources/adams_design_functions/*.md`, loaded at activation `extension.ts.js:37-58` (384 files; function name = filename stem, `:44`) |
| H2 | Built-in command hover | `cmd_hover_provider.ts.js:119-178` — joins `&` continuation lines (`:14-28`), strips arg=value pairs (`:123`), resolves abbreviations through `command_tree` (`:129-150`), falls back to exact match without a schema (`:151-162`). Shows doc only if the hovered word is one of the command tokens (`:140`, `:156`) | `command_docs` map `extension.ts.js:105-125` from `resources/adams_view_commands/command_docs/*.md` (1145 files; filename normalized by stripping `_`/space, `:111`); `command_tree` and `commands` from `command_schema.json` (`:130-147`) |
| H3 | Command beats function on name clash | `:176-177` — command recognised but no doc → `undefined`, never falls through to H1 | — |
| H4 | Comment / numeric guards | inline `!` comment: `:107-111` (plain `indexOf("!")`); digit-leading word: `:117` | — |
| C1 | Function-name completion | `cmd_completion_provider.ts.js:162-172` — prefix match on word at cursor, `Function` kind, `editor.action.showHover` follow-up command (`:167`). Suppressed in arg-name context (`:158-160`) | same function docs map |
| C2 | Command-word completion | `:239-263` — first (non-continuation) line only (`:142-143`); case-sensitive `startsWith` (`:241`); offers next word of each matching key; follow-up `editor.action.triggerSuggest` (`:250-253`) | `structured.json` keys, `extension.ts.js:82-92` |
| C3 | Argument-name completion | `:174-213` — handles continuation lines (`:306-328`), partial arg names (`:98-112`), already-used args (`:178-181`), abbreviation via `command_tree` (`:117-139`). Label has a leading space unless a partial is typed (`:197-201`). Whole command doc is attached to each item (`:192`, `:208-210`) | `structured.json` (key → arg list) |
| C4 | Argument-value completion | `:215-237` — `arg=`/`arg=partial`, enum values from `argument_options.json` | `argument_options.json` (552 commands, 1717 arg/value lists) |
| C5 | `!`-line suppression | `:82-89` — returns `[]` for every line whose first non-blank char is `!` (comments, `!$param`, `!END_OF_PARAMETERS`); the LSP owns those lines | — |
| T | Telemetry | `cmd_hover_provider` / `cmd_hover_miss` (`cmd_hover_provider.ts.js:168`, `:184`, `:194`); `cmd_completion_provider` with counts (`cmd_completion_provider.ts.js:266-297`); `extension_activated` carries `schema_loaded`, `function_doc_count`, `command_doc_count` (`extension.ts.js:318`, `:327-328`) | — |

Note: `AGENTS.md` says `structured.json` **and** `unstructured.json` are loaded at
activation. Only `structured.json` and `argument_options.json` are loaded
(`extension.ts.js:86-92`); `unstructured.json` has no reader in `src/`, `test/`,
`lsp/` or `scripts/` (grep, 2026-12-02).

### 1.2 What the LSP does

Handlers in `lsp/server.py`; the client is `src/cmd_lsp_client.ts.js`.

| # | Feature | LSP implementation |
|---|---|---|
| L-H1 | Macro hover (workspace registry + inline `macro create/read`) | `hover()` `server.py:1514-1603`; command-level (`:1578-1603`) and invocation-site argument hover (`:1543-1576`) |
| L-H2 | Built-in hover | **none.** `_get_command_key_at_position` returns `None` when the schema resolves the command (`server.py:939-942`); `hover()` returns `None` (`:1533-1539`). Docstring defers to JS (`:1521`) |
| L-C1 | Macro command / argument / value completion | `completion()` `server.py:1790-2062`, context from `_get_completion_context` `:1652-1783`. Macro-parameter `list(a,b)` values (`:1695-1707`, `:2028-2057`) |
| L-C2 | Built-in completion | **none.** `_get_completion_context` returns `None` for a resolved built-in (`:1719-1721`); value completion only runs when the command did *not* resolve (`:1697-1707`). Docstrings defer to JS (`:1664`, `:1797-1799`) |
| L-C3 | `$param` completion (works inside built-ins too) | `:1814-1863`; test `lsp-tests/test_completion.py:720` |
| L-C4 | `!$param:t=…` definition-line completion | `:1865-1929` (JS returns `[]` there, `cmd_completion_provider.ts.js:87-89`) |
| L-C5 | Command-prefix completion for macros, case-insensitive | `:1943` lowercases the prefix |
| L-O | Other features not in scope here | diagnostics (`:671-695`), go-to-definition (`:1201`), references (`:2065`), document symbols (`:2266`), semantic tokens (`:2302`, built-in + macro keywords `:2323-2327`) |

**Correction to the card text:** the card says the LSP handles "macros, UDEs and
arguments" for hover/completion. UDEs are not used by hover or completion:
`_ude_registry` is read only by diagnostics (`server.py:679`) and its own
refresh/scan code (`:1035-1066`, `:2563`, `:2735-2740`, `:2807-2865`).

Server inputs today: all configuration arrives as CLI args built in
`cmd_lsp_client.ts.js:166-202` and parsed in `server.py:1091-1166`; settings
change live through `did_change_configuration` (`server.py:2434-2522`), which
reads only the `msc-adams.linter.*` sub-tree (`:2448-2450`). There is **no
`initialize` handler** and no use of `initializationOptions` (grep, 2026-12-02).
There is no telemetry channel from the server (no `reporter`/telemetry symbol in
`server.py`).

Client facts the design depends on:

* Document selector is the same as the JS providers': `file` scheme,
  `adams_cmd` (`cmd_lsp_client.ts.js:218`).
* `msc-adams.linter.enabled=false` means **no server process at all**
  (`cmd_lsp_client.ts.js:126-134`).
* Launch is **asynchronous**: `_start_client` first resolves the interpreter
  (`resolve_python`, `:141-146`; `src/cmd_lsp_python.ts.js:80`), then builds the
  client in `_launch_client` (`:149-266`). Order: `linter.pythonPath` →
  the Python extension's active environment (only if Python ≥ 3.11,
  `cmd_lsp_python.ts.js:19`, `:112`) → `python.defaultInterpreterPath` → bare
  `python` (`cmd_lsp_client.ts.js:136-139`, `cmd_lsp_python.ts.js:4-8`).
  The `client` field is assigned only after that resolve completes (`:228`),
  and a resolve that loses to a newer restart/stop is dropped
  (`restart_generation`, `:140-144`, `:343`).
  A failed `client.start()` is logged and swallowed (`:244-255`).
* Restart keys are `linter.macroPaths`, `linter.enabled`, `linter.pythonPath`
  (`:13-17`, applied at `:273-283`); all other settings are pushed live.
  A second restart trigger exists: a change of the Python extension's active
  environment restarts the server when `linter.pythonPath` is unset, the server
  is enabled and running, and the newly resolved interpreter differs from the
  current one (`:294-329`).

### 1.3 Shared algorithms that exist in three places

| Algorithm | Python | JS copy 1 | JS copy 2 |
|---|---|---|---|
| Token match with `min_prefix` | `lsp/schema.py:96-118` | `cmd_hover_provider.ts.js:38-55` | `cmd_completion_provider.ts.js:11-28` |
| Command-key resolve | `lsp/schema.py:58-94` | `cmd_hover_provider.ts.js:66-83` | `cmd_completion_provider.ts.js:39-56` |
| Strip `arg=value` pairs / consume value / comma tail | `lsp/parser.py:227-357`, `_extract_command_key` `:364` (section header says "ported from strip_argument_pairs in JS", `:360-361`) | — | `cmd_completion_provider.ts.js:336-417` |

The JS hover provider imports `strip_argument_pairs` from the completion
provider (`cmd_hover_provider.ts.js:2`) but re-implements the resolver.

### 1.4 Resource inventory and how it could reach the LSP

Sizes measured 2026-12-02 (bytes on disk; "zip" = deflate via Python
`zipfile`, a proxy for VSIX/wheel size):

| Resource | Files | Bytes | zip | Today's consumer |
|---|---|---|---|---|
| `resources/adams_design_functions/*.md` | 384 | 243,063 | 191,458 | JS (`extension.ts.js:37-58`) |
| `resources/adams_view_commands/command_docs/*.md` | 1145 (1 orphan: `undocumented_commands.md`) | 1,100,971 | 692,209 | JS (`:105-125`) |
| `structured.json` + `argument_options.json` | 2 | 370,239 | 42,442 | JS (`:82-92`) |
| `adams-cmd-lsp/adams_cmd_lsp/data/command_schema.json` | 1 | 1,908,455 | — | LSP (`schema.py:6`, `:15-19`) **and** JS (`extension.ts.js:130-147`) |

How the schema already reaches both sides — the precedent:

* The wheel carries it via `[tool.setuptools.package-data]` `adams_cmd_lsp = ["data/*.json"]`
  (`adams-cmd-lsp/pyproject.toml:19-20`).
* `bundle-lsp` is `rmdir … & python -m pip install --target .\bundled\libs … .\adams-cmd-lsp --upgrade`
  (`package.json:756`; `vscode:prepublish` runs it, `:754`; cmd.exe syntax, so CI is Windows).
* `.vscodeignore` excludes `adams-cmd-lsp/**` (`:31`) and `doc/**` (`:28`) but
  **not** `resources/**` or `bundled/libs` (only pip metadata/pywin32/pygments
  sub-trees are trimmed, `:40-60`). So in the VSIX the schema is present only
  under `bundled/libs/adams_cmd_lsp/data/`, and the JS hover provider handles that
  by preferring the source path and falling back to the bundled copy
  (`extension.ts.js:130-136`). `resources/` ships as-is.
* The server entry is `bundled/tool/lsp_server.py`, which prepends `bundled/libs`
  to `sys.path` (`:12-19`).

Options for docs / JSON:

| | A(i) Move into the package, `package-data` | A(ii) Copy at bundle time | B `initializationOptions` resource path | C CLI `--resources-dir` |
|---|---|---|---|---|
| Mechanism | `git mv` the doc dirs under `adams-cmd-lsp/adams_cmd_lsp/data/`; extend package-data patterns (`data/*.json` does **not** match `*.md` or sub-dirs, `pyproject.toml:20`) | node script copies `resources/**` into the package dir before `pip install` (cmd.exe-only script today, `package.json:756`) | extension passes `context.asAbsolutePath("resources")` in client options; server adds an `initialize` handler | extension adds an arg next to `--schema`-style args (`cmd_lsp_client.ts.js:166-202`, `server.py:1106-1110`) |
| Self-contained server (CLI, other editors, Nicky) | yes | yes | no — consumer must supply the path | no — same |
| Source of truth | one (moved) | two (copy is generated, gitignored) | one (unchanged) | one |
| Fresh clone runs pytest on docs | yes | no — needs a build step first | yes (path = repo `resources/`) | yes |
| Repo churn | ~1530 renames; `scripts/generate_command_docs.js:33` out-dir changes; AGENTS.md "Resources" section changes | build script + `.gitignore` | none | none |
| VSIX size during overlap | +~0.9 MB (zip) unless `resources/` docs are dropped from the VSIX | same | +0 | +0 |
| Fails how | missing pattern → silent no docs | stale copy | path wrong / spaces / remote → no docs | same as B |
| Live update | no | no | fixed at `initialize` | fixed at spawn |

**Recommendation:** B for VS Code first (carries both the resource path and the
feature list, §3.1, in one structured object, and costs no repo churn).
Resolve order in the server: `initializationOptions` → CLI `--resources-dir` →
env `ADAMS_CMD_LSP_RESOURCES` → package-data directory if present → none
(features degrade to "no docs", never an error). Revisit A(i) as its own card
when a non-VS Code consumer exists; the loader's resolve order makes that a
drop-in. Docs should be read lazily per request after a one-time directory
listing (1145 + 384 filenames) rather than eagerly: reading all 1.34 MB of
Markdown took 0.195 s in a warm single run on this machine (2026-12-02; volatile,
not benchmarked properly).

Assumption to verify in step 1: that pygls 2.x invokes a user
`@server.feature(types.INITIALIZE)` handler and exposes
`params.initialization_options`. Not checked here (pygls is not installed in the
default interpreter; `bundled/libs` is absent in this worktree).

---

## 2. Gaps and parity risks

Each item has a concrete example. "Probe" results were produced 2026-12-02 by
loading the real `src/cmd_hover_provider.ts.js` /
`src/cmd_completion_provider.ts.js` under plain `node` with a minimal
out-of-repo `vscode` stub (the AGENTS.md dev-only pattern) against the real
`command_schema.json` + `structured.json`, and the Python parser via
`adams_cmd_lsp.parser.parse`. Inputs are listed so they can be rerun.

### 2.1 Parser disagreements (JS vs Python)

| # | Case | JS today | Python today | Existing test evidence |
|---|---|---|---|---|
| P1 | Single-quoted value: `variable set variable_name=v string_value='a b' ` | `strip_argument_pairs` → `"variable set b'"` (only `"` is handled, `cmd_completion_provider.ts.js:368`); completion returns **0** items. Double-quoted equivalent returns 16 (probe) | `command_key='variable set'`, args `[variable_name, string_value]` (`parser.py:258-268`) | Python: `lsp-tests/test_parser.py:445` (`test_consume_single_quoted_string`). JS: no single-quote completion test in `test/cmd_completion_provider.test.js` |
| P2 | Quote inside a bare word: `variable set variable_name=.m."Part 1" ` | strip → `variable set 1"`; completion 0 items (probe) | args `[variable_name]` (`parser.py:292-307`) | none in either suite |
| P3 | Whitespace before comma: `comments=1 , 2 ` | strip → `variable set , 2` (probe) | consumed as a comma tail (`parser.py:325-343`) | Python: `test_parser.py:126` (`test_comma_tail_whitespace_before_comma`). JS comma tests (`cmd_completion_provider.test.js:347`, `:390`) have no space-before-comma case |
| P4 | `!` inside parentheses is NOT a comment: `if condition=(!db_exists(.m))` | hover on `db_exists` → `undefined` (probe), because the guard is plain `indexOf("!")` (`cmd_hover_provider.ts.js:107-111`) and `strip_comment` is `/\s*!.*$/` (`:15`) | `_find_comment_start` tracks parens and quotes (`parser.py:53-92`) | Python: `test_parser.py:475`, `:481`. JS: only the simple `! var init` case, `cmd_hover_provider.test.js:464` |
| P5 | Hover keyed on token text, not position | `marker create marker_name=create`, hovering the *value* `create` shows the `marker create` doc (probe) — `tokens.includes(word)` at `cmd_hover_provider.ts.js:140` | position-based: statement lookup by line (`server.py:1551-1556`), argument by column (`:1558-1562`) | JS test `cmd_hover_provider.test.js:292` only covers an argument *name* |

P1–P4 are bugs on the JS side that a consolidation fixes for free. P5 is a
behavior change; a position-based LSP hover would return nothing there.
Tracked as an intentional difference (§5, decision 4).

### 2.2 Behavior differences that are not bugs on either side

| # | Case | JS | LSP-style | Evidence |
|---|---|---|---|---|
| B1 | Case of typed command words: `MARKER ` | 0 items — `startsWith` is case-sensitive (`cmd_completion_provider.ts.js:241`; probe) | macro prefix is lowercased (`server.py:1943`) | Adams is case-insensitive; schema matching lowercases (`schema.py:101-106`) |
| B2 | Arg label spacing | label `" marker_name="` with leading space unless partial typed, no `textEdit` (`:197-207`) | `textEdit` + `filterText` with replace range (`server.py:1993-2026`) | JS test `cmd_completion_provider.test.js:535` asserts the no-leading-space rule; LSP must re-express it as a text edit |
| B3 | Re-trigger / hover follow-up commands | `completion.command` = `editor.action.showHover` / `triggerSuggest` (`:167`, `:250-253`) | LSP `CompletionItem.command` can carry the same client command id, but it is VS Code-specific and meaningless in other editors | — |
| B4 | Trigger characters | `=` (`extension.ts.js:174`) | `=`, `$`, `:` (`server.py:1788`) | Both must stay registered while ownership is split |
| B5 | Word at cursor | `getWordRangeAtPosition` (VS Code word pattern, `cmd_completion_provider.ts.js:78`, `cmd_hover_provider.ts.js:103`) | the server has no word-range service; macro code derives ranges itself (`server.py:1945-1949`) | JS tests stub the range (`cmd_hover_provider.test.js:24-27`), so they never exercise the real word pattern. LSP needs an explicit identifier regex, and `$_self` must keep resolving to `_self` (JS test `:189`, `:199`) |
| B6 | Docs rendering | `new MarkdownString(doc)` (`cmd_hover_provider.ts.js:174`) | `MarkupContent(kind=Markdown)` as in `server.py:1570-1575` | fenced ```` ```adams_cmd ```` blocks in docs rely on the language id existing in the client |

### 2.3 Two different command universes in the JS code, and a third in the LSP

The JS **hover** provider resolves against `command_schema.json` `commands`
(`extension.ts.js:158` → `cmd_hover_provider.ts.js:135`); the JS **completion**
provider resolves against `structured.json` (`extension.ts.js:168` →
`cmd_completion_provider.ts.js:120`). Counts, measured 2026-12-02:

| Fact | Number |
|---|---|
| commands in `command_schema.json` | 1246 |
| commands in `structured.json` | 1144 (all also in schema) |
| schema-only commands | 102 — control flow and helpers: `abort`, `break`, `continue`, `else`, `elseif`, `end`, `exit`, `for`, `help`, `if`, `pause`, `quit`, `reset`, `return`, `snapshot`, `stereo`, `stop`, `system`, `while`, … |
| commands whose argument list differs | 43 (25 different sets, 18 order only) |
| arg/value lists in `argument_options.json` | 1717 pairs; 1557 identical to schema `enum_values`; **63 differ**; **97 have no schema enum** (90 typed `boolean` without `enum_values`, 7 absent from schema) |
| command docs ↔ `structured.json` | 1144/1144 mapped by the normalized-name rule (`extension.ts.js:111-124`); no normalization collisions |

Concrete examples:

* `defaults units`: schema has an extra argument `axis_labels`; JS completion
  (from `structured.json`) does not offer it (probe: `false`). An LSP built on the
  schema would. Same for `panel set acf_twindow activate` (`mforce_name`).
* `assembly attributes` / `active`: `argument_options.json` gives
  `on, off, no_opinion`; schema `enum_values` adds `toggle`.
* `list_info aggregate_mass` / `brief`: `argument_options.json` gives `on, off`;
  the schema has `type: boolean` and no `enum_values`, so a schema-only LSP offers
  nothing unless it maps boolean → `on/off`.
* `break `: JS completion offers 0 arguments (not in `structured.json`); the
  schema knows `break` / `abort` (`abort` has `stop_all_commands`).

`structured.json` has no generator in `scripts/`; `generate_command_docs.js`
uses it as the filter ("Only commands that exist in structured.json",
`scripts/generate_command_docs.js:6`) and `generate_command_schema.py`
takes it as `--validate` input (`scripts/generate_command_schema.py:11`). The
schema is generated from Adams source (`:1-22` of that script). So they have
different provenance and neither is documented as authoritative. **Decision 3.**

### 2.4 Tests that pin the "defer to JS" contract

These assert today's split and must flip in the step that moves each feature:

| Test | Asserts |
|---|---|
| `lsp-tests/test_completion.py:189` `test_builtin_command_returns_none` | `_get_completion_context` is `None` for `model create model_name=` |
| `lsp-tests/test_completion.py:354` `test_no_completions_for_builtin` | `None` for `marker create ` |
| `lsp-tests/test_completion.py:449` `test_handler_returns_none_for_builtin` | `completion()` returns `None` |
| `lsp-tests/test_server.py:1414` `test_hover_builtin_command_returns_none` | `hover()` returns `None` for `model create model_name=m` |
| `test/extension_activation.test.js:77-78` | exactly 1 hover and 1 completion provider are registered |
| `lsp-tests/test_completion.py:720` `test_dollar_in_builtin_command` | `$param` completion inside a built-in — must keep working (merge, not replace) |

### 2.5 Coverage gaps in the JS tests that make a port risky

* All 69 JS tests (35 hover, 34 completion) build hand-made fixtures
  (`VIEW_COMMANDS`, `COMMAND_TREE`, `TSD_COMMANDS`, e.g.
  `cmd_hover_provider.test.js:50-115`, `cmd_completion_provider.test.js:720-760`)
  rather than the real schema, so they do not detect data drift (§2.3).
* They run only in the extension host with Adams View booted (AGENTS.md
  "How tests are actually run"), so they are slow to iterate and not runnable in
  Python CI. A port that moves the logic to Python gains Adams-free tests
  (`lsp-tests/` need no Adams).
* Telemetry shape is asserted in JS (`cmd_hover_provider.test.js:154-177`,
  `:336-352`); the LSP has no channel to produce it (§1.2).

### 2.6 Operational risks

| # | Risk | Evidence | Mitigation |
|---|---|---|---|
| R1 | Hover/completion currently work with no Python | server start failure is swallowed (`cmd_lsp_client.ts.js:244-255`); `linter.enabled=false` → no server (`:126-134`); an interpreter below 3.11 is skipped, not an error (`cmd_lsp_python.ts.js:10-12`) | JS stays as fallback until a decision (§5.1); ownership predicate requires a *running* client (§3.1) |
| R2 | Duplicate items/hovers when both providers answer | VS Code merges results from all registered providers of a kind (VS Code API behavior, not verified in this repo) | ownership is exclusive per feature (§3.1) |
| R3 | `server.py` is a collision hotspot (3015 lines; hover at `:1514`, completion at `:1790`) | refactor deferred | put new logic in new modules; only touch the two handlers, `main()` (`:1087`) and `did_change_configuration` (`:2434`) in `server.py` |
| R4 | Initial settings not guaranteed to reach the server before first request | `--severity` comment: "the arg only seeds startup" (`cmd_lsp_client.ts.js:197-198`); initial `didChangeConfiguration` delivery is not relied on anywhere | seed the feature list via `initializationOptions`; use `didChangeConfiguration` only for live changes. Verify in step 2 |
| R5 | Telemetry continuity | event names in §1.1 row T | server emits a custom notification; client forwards to the optional reporter with the same event names plus `source=lsp` |
| R6 | `extension_activated` payload depends on JS loading docs | `extension.ts.js:318`, `:327-328` | report from the server's resource-load log, or drop and document |
| R7 | Double activation cost today | docs read synchronously in `activate()` (`extension.ts.js:37-125`) | consolidation removes it from the extension host; only a gain |

---

## 3. Design

### 3.1 Feature flag: per-feature ownership

New setting (name is a proposal):

```jsonc
"msc-adams.languageServer.builtinFeatures": {
  "type": "array",
  "uniqueItems": true,
  "items": { "enum": [
    "hoverFunction", "hoverCommand",
    "completeFunction", "completeCommandWord",
    "completeArgument", "completeValue", "all"
  ] },
  "default": []        // each step may widen the default; final step: ["all"]
}
```

Semantics, **exclusive per feature**:

* Feature `F` is served by the LSP **iff** `F` is listed **and** the client is
  running. Otherwise the JS provider serves it. The JS providers stay registered
  and receive a predicate `lsp_owns(feature)` evaluated **at call time**
  (AGENTS.md: read configuration at call time). A JS provider skips the
  categories the LSP owns, so ownership can be split inside one `provideCompletionItems`
  call (functions from LSP, arguments from JS, and so on).
* "Client is running" = a new `lsp.is_running()` on the `cmd_lsp_client` return
  object (today `{ start, stop }`, `cmd_lsp_client.ts.js:349`), true only after
  `client.start()` resolves (`:235-243`) and false after stop, restart or failed
  start (`:244-255`). Interpreter resolution is async (`:141-146`) and the
  `client` field is only set in `_launch_client` (`:228`), so the predicate must
  also be false during the *starting* window (resolve + `client.start()` in
  flight) and during any restart (`_restart`, `:89-105`; python-env restart,
  `:325`). Implementation: a boolean set in the `start()` success callback and
  cleared in `_restart` / `stop` / the failure callback, guarded by
  `restart_generation` so a stale callback cannot set it. This is what makes R1
  safe: no Python, linter disabled, crashed server or restart in progress → JS
  answers, as it does today.
* Server side: a module global `_builtin_features` (default empty, so existing
  tests at §2.4 stay valid until each step flips them), seeded from
  `initializationOptions.builtinFeatures` and updated live from
  `msc-adams.languageServer.builtinFeatures` in `did_change_configuration`
  (new sub-tree beside `linter`, `server.py:2448-2450`). Because the server
  only produces built-in results for features it is told it owns, an
  `"extension"`-only user never sees duplicates.
* Standalone default (other editors): the server's own default flips to "all"
  in the final step; the extension always passes an explicit list.

Not covered by the flag, on purpose: `$param` completion (L-C3) and `!$` lines
(L-C4, C5) — already LSP-only and non-overlapping.

### 3.2 New server code layout

To avoid growing `server.py` (R3), add modules and leave two thin handler
branches:

* `lsp/builtin_docs.py` — resource resolution (§1.4 order), lazy filename →
  key map (same normalization as `extension.ts.js:111`), function docs, command docs.
* `lsp/builtin_hover.py` — H1–H4 on top of `parser.Statement` positions
  (`command_key_tokens` carry line/col, `parser.py:32`) so hover is positional (P5).
* `lsp/builtin_completion.py` — C1–C4 using `parser.parse`, `Schema.resolve_command_key`
  (`schema.py:58`) and `Schema.resolve_argument_name` (`:120`); arg/value data per
  decision 3.
* Telemetry: custom server→client notification `adams/telemetry`
  `{name, properties, measurements}`; client forwards through the optional
  reporter (reporter failure must never block, AGENTS.md "Reporter null guard").

---

## 4. Migration plan

Each step is releasable alone (flag defaults keep behavior unchanged unless
stated). Test commands: Python — `cd adams-cmd-lsp && PYTHONPATH=../bundled/libs python -m pytest -q`
(re-bundle after Python changes); JS — full `npm test` (extension host +
Adams View) or the dev-only mocha path from AGENTS.md for stub-safe suites.

Sizing method: lines of new code + tests, anchored to existing equivalents —
JS providers 632 lines, JS tests 1470, macro completion/hover in the server
~590 lines (`server.py:1514-1603`, `:1652-2062`) with 985 lines of
`test_completion.py`. Days = one developer, including review rounds. Rough:
**±50%**, no spike done.

| Step | Change | Ships / flag | Test strategy | Est. size |
|---|---|---|---|---|
| **0. Parity corpus** | Extract the cases in `test/cmd_hover_provider.test.js` and `test/cmd_completion_provider.test.js` into a shared JSON fixture (input lines, cursor, expected labels/doc keys) over the **real** schema and data; a mocha runner and a pytest runner both consume it. Record the §2.1–2.3 examples as expected-divergence entries | tests only; no behavior change | the corpus *is* the test. JS runner proves the corpus matches current JS; pytest runner is marked `xfail` per feature until its step | ~300 LOC test + fixture; **1.5 d** |
| **1. Resource plumbing** | `builtin_docs.py` + `initialize` handler reading `initializationOptions.resourcesDir`; `--resources-dir` and env fallback; extension passes `context.asAbsolutePath("resources")` (`cmd_lsp_client.ts.js:217-226`). Nothing consumes the docs yet except a startup log line (counts, for R6) | none | pytest: resolution order, missing dir, spaces/unicode in path, lazy lookup, filename normalization incl. the orphan file and the 0-collision property (§2.3); JS: client options include the path (extend `test/cmd_lsp_client.test.js`). Spike inside this step: confirm pygls `INITIALIZE` handler (§1.4) | ~150 py + ~30 js + ~150 test; **1 d** |
| **2. Flag + ownership plumbing + telemetry channel** | setting, `lsp.is_running()`, `lsp_owns(feature)` predicate passed to both JS providers, server `_builtin_features`, `didChangeConfiguration` branch, `adams/telemetry` notification + client forwarder. No feature moved | flag exists, default `[]` | JS: predicate truth table incl. client down/starting/restarting, call-time read (change setting, no restart); pytest: flag parsing, seeding from init options, live update, ignored invalid values (mirror `server.py:2480-2482` severity handling); update `test/extension_activation.test.js:63-90` only if registration changes (it does not here). Verify R4 (initial delivery) | ~100 js + ~80 py + ~200 test; **1.5 d** |
| **3. Hover** (`hoverFunction`, `hoverCommand`) | `builtin_hover.py`; abbreviation-aware, continuation-aware, positional; command beats function (H3); comment/digit guards via `_find_comment_start`; telemetry events with the JS names | flag opt-in; default stays `[]` | corpus hover cases flip from `xfail` to pass; add P4/P5 cases; update `lsp-tests/test_server.py:1414` to assert `None` only when the feature is **not** enabled and a doc when it is; keep the macro hover tests (`:1359-1700`) green; mocha test that the JS hover skips when owned | ~250 py + ~300 test; **3 d** |
| **4. Function + command-word completion** (`completeFunction`, `completeCommandWord`) | `builtin_completion.py` part 1; C5 `!` suppression stays; case-insensitive (B1); `CompletionItem.command` re-trigger (B3) | opt-in | corpus; flip `test_completion.py:354`/`:449` per flag; verify `$param` merge (`:720`) and no duplicate items with JS (R2) | ~250 py + ~250 test; **2 d** |
| **5. Argument-name completion** (`completeArgument`) | continuation lines, partial names, used args, abbreviations via `Statement`, `textEdit` replacing the leading-space hack (B2); data per decision 3 | opt-in | corpus incl. P1–P3 (now correct); the 20+ JS arg tests (`cmd_completion_provider.test.js:48-680`) ported as corpus entries; real-schema drift report for the 43 differing commands (§2.3) committed as a fixture so a reviewer sees each change | ~300 py + ~350 test; **3 d** |
| **6. Argument-value completion** (`completeValue`) | enum values; map `boolean` → `on/off`; reconcile the 63 differing and 97 missing enum lists (§2.3) | opt-in | corpus; explicit cases for `assembly attributes active`, `list_info aggregate_mass brief` | ~120 py + ~150 test; **1.5 d** |
| **7. Flip the default** | default `["all"]` shipped in a **pre-release** (`release/next` flow); telemetry compared against JS baseline for `cmd_hover_miss` and `completion_type` mix | default change only | soak with beta testers; one-line revert is "set `[]`" | **0.5 d** + soak |
| **8. Remove the JS providers** (only if decision 1 = no fallback) | delete `cmd_hover_provider.ts.js`, `cmd_completion_provider.ts.js`, the doc/`structured.json`/`argument_options.json` loading in `extension.ts.js:37-176`, the flag, and the duplicated JS tests; change `test/extension_activation.test.js:63-90`; stop shipping now-unused resources; update `AGENTS.md` (protected file — must be done in an interactive session, not by a spawned worker) | breaking for no-Python users | pytest + `npm test`; grep for dead requires | −632 src, −1470 test; **1 d** |

Total ≈ 14.5 dev-days (1.5+1+1.5+3+2+3+1.5+0.5+1), ±50%. Steps 0–2 are
infrastructure with zero user-visible change and are safe to merge first.
Steps 3–6 are independent of each other after step 2 (hover vs completion
families), so they can be parallelized or reordered; recommended order is by
user value and by parser risk (hover is smallest).

---

## 5. Decisions needed from Ben

1. **Python-less fallback.** Today a user with no usable interpreter still gets
   built-in hover/completion (R1). Keep a permanent minimal JS fallback (step 8
   never happens; the duplicated parser stays), or make the LSP a hard
   requirement for these features? Related: should `linter.enabled=false` keep
   the server running for hover/completion, with the setting only suppressing
   diagnostics?
2. **Resource delivery.** B first (recommended) vs A(i) now. A(i) is the right
   answer the day Nicky or another editor needs a self-contained server.
3. **Data source for arguments and values.** Move to `command_schema.json`
   (more commands, includes args like `axis_labels`, needs boolean→`on/off`
   mapping) or keep `structured.json` + `argument_options.json` as inputs?
   Either way the 43 + 63 + 97 differences in §2.3 need an owner.
4. **Intentional behavior changes:** positional hover (P5), case-insensitive
   command-word completion (B1), textEdit-based argument insertion (B2).
5. **Telemetry continuity:** forward server events under the existing names
   with `source=lsp` (proposed), or accept a break at the cutover.

## 6. Out of scope

Refactoring `server.py`, changing what macro hover/completion do, UDE
hover/completion (not implemented today, §1.2), snippet providers, the link
provider, and any change to the activation pop-up or `extensionDependencies`
(both fixed product decisions).
