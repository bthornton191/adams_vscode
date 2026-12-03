# MSC Adams VS Code Extension — Agent Instructions

## Overview
This is a VS Code extension for MSC Adams multi-body dynamics simulation software. It provides syntax highlighting, autocomplete, hover documentation, and Adams View process integration (run selection, debugging, launching Adams).

## Language & Module System
- All source files in `src/` are **plain JavaScript** using **CommonJS** (`require` / `exports.functionName`). The `.ts.js` extension is a project convention — do NOT treat them as TypeScript files and do NOT introduce TypeScript syntax, type annotations, or `import`/`export` statements.
- Always use `require()` and `exports.functionName = functionName` throughout `src/` and `test/`.

## Async Patterns
- The codebase uses **callback-based async** (Node.js socket callbacks, `done_callback` parameters). Do not introduce `async`/`await` or convert callbacks to Promises in source files.
- Tests wrap existing callbacks in `new Promise((resolve) => ...)` for compatibility with Mocha's async support — this is intentional and acceptable in `test/` only.

## Adding a Feature
1. Create a new file in `src/` that exports a single factory function: `exports.myFeature = myFeature`.
2. Wire it into `src/extension.ts.js` inside `activate()`.
3. Register any new VS Code command in `package.json` (`contributes.commands`, `contributes.menus`, and if needed, `contributes.keybindings`).
4. Add a corresponding test file in `test/` following the Mocha `suite()` / `test()` pattern.

## Code Patterns
- **Dependency injection**: pass `reporter` (telemetry), `output_channel`, and other dependencies as function parameters — never import them globally. Telemetry is always optional; never let reporting errors block execution.
- **Dynamic `vscode` require**: `const vscode = require("vscode")` inside functions (not at module top level) to honor extension reloads where needed — follow the existing pattern.
- **Configuration access**: use `vscode.workspace.getConfiguration("msc-adams").get(...)` — always read at call time (not cached at startup) so VS Code setting changes are honored without restart.

## Testing

Always add tests for new features and bug fixes. Tests should cover both expected functionality and edge cases. Follow the existing test patterns.

- Use `suite()` / `test()` (not `describe()` / `it()`).
- Use `test/utils.js` helpers (`waitForAdamsConnection`, socket helpers) rather than reimplementing connection logic.
- Place test working files under `test/working_directory/`.

### How tests are actually run

There is **one authoritative test runner**, and it always runs the **whole suite** inside a real VS Code extension host with Adams View booted. There is no supported way to run a single suite in isolation through the official runner.

Both official entry points behave identically:

- **`npm test`** → `run-tests.js` → `@vscode/test-cli`, configured by `.vscode-test.js`. It globs **all** `test/**/*.test.js`.
- **"Run Extension Tests"** launch config (F5 in `.vscode/launch.json`) → `--extensionTestsPath=test/index.js`, which globs **all** `test/**/*.test.js` via `Mocha`.

Both:

- provide the **real `vscode` module** (extension host) — not a stub,
- run `test/global_fixture.cjs` `mochaGlobalSetup()`, which **launches Adams View** in `test/working_directory/` before any test executes (and kills it in teardown),
- therefore **require a working Adams installation** to complete, even for suites that never touch Adams.

**Which Adams install the suite uses** (`getLatestAdamsVersions` in `test/utils.js`, called from `.vscode-test.js`): if `ADAMS_TEST_LAUNCH_COMMAND` is set to an `mdi.bat` (or Linux `mdi`) path, that install is used. Otherwise the newest **release** folder (e.g. `2026_1`, `2023_4_1`) next to `ADAMS_LAUNCH_COMMAND` is picked by numeric version; pre-release folders such as `2026_2_ga`, `2026_2_RC-…` and `2026_2_Beta-…` are ignored. Set `ADAMS_TEST_LAUNCH_COMMAND` to test against a specific build.

**Only one checkout can run the Adams suite at a time.** The suite needs Adams' command-server port 5002, and one suite also uses 5003. If another checkout's Adams View already owns the port (a parallel worktree, a kanban card, a scratch verify run), the global fixture fails setup within seconds with `Port 5002 is held by an Adams View running in <cwd>`. It never kills that other Adams. Wait for the other run to finish, or stop that Adams yourself if it is yours, then re-run. Don't work around the check: before it existed, a second checkout silently sent every command to the other checkout's Adams and produced false failures (`! >> var set var=.mdi.command_server...` instead of the expected log line, `read ECONNRESET`, 300 s hook timeouts). Setup also removes a stale `msc-adams.aviewPortNumber` from the gitignored `test/.vscode/settings.json`, which a timed-out port suite used to leave behind.

Consequence for new features: just drop `test/<feature>.test.js` next to the others — the `**/*.test.js` glob picks it up automatically. No runner wiring is needed. Verify your feature by running the full suite (`npm test` or the F5 launch) with Adams available. This is how the Adams-touching suites (e.g. `debug_in_adams.test.js`) and the pure-logic suites (e.g. `cmd_hover_provider.test.js`) are both verified in practice.

### Optional: fast, Adams-free iteration on pure-logic suites (dev-only)

For suites that exercise **pure logic only** (parsers, string helpers) and do not need real VS Code APIs, you *can* iterate faster outside the extension host with plain Mocha:

```
node_modules\.bin\mocha --ui tdd test/cmd_hover_provider.test.js
```

This is a **developer convenience, not the source of truth** — it is not wired into `npm test`, and it depends on a **minimal, hand-made `vscode` stub at `node_modules/vscode/index.js`**. Important caveats:

- The stub is **gitignored and NOT installed by `npm install`** (it is not an npm package). On a fresh clone it will be **absent** and must be created by hand.
- The current stub only exposes `Hover`, `MarkdownString`, and `Position`. To use this path for a suite that touches other APIs, **create/extend the stub** with the members that suite needs (e.g. `window.createOutputChannel`). Keep the source's `require("vscode")` calls **lazy (inside functions)** so importing the module for a pure-logic test does not pull in APIs the stub lacks.
- Anything that connects to Adams or drives the debugger **cannot** use this path — those must run in the extension host (see above).
- The real extension host always intercepts `require("vscode")` before reaching `node_modules`, so the stub only affects this manual Mocha CLI context and never the running extension.

**When in doubt, verify with the full `npm test` / F5 run.** The manual Mocha path is only for tightening the loop on stub-safe logic.

### Integration test failure: "test process exited unexpectedly"

When **every** test in a run (including unrelated ones) fails with `Test process exited unexpectedly` and no assertion message, this is **not a code problem**. There are two common causes:

1. **A VS Code update is waiting to be installed.** VS Code will restart the extension host mid-run and kill the test process. The fix is to install the pending update and restart VS Code before running tests again. Tell the user: *"It looks like there's a pending VS Code update. Please install it and restart VS Code, then re-run the tests."*

2. **Adams View is not running.** The global fixture (`test/global_fixture.cjs`) kills the test process if it cannot connect to Adams. Tell the user: *"Adams View does not appear to be running. Please start it and re-run the tests."*

If only a **subset** of tests fail with real assertion messages, that is a genuine code failure — investigate and fix normally.

## Resources
- `resources/adams_design_functions/*.md` — documentation for Adams functions, one file per function. These can be edited manually when documentation needs updating.
- `resources/adams_view_commands/` — Adams command definitions (`structured.json`, `unstructured.json`). Loaded at activation.
- `resources/adamspy/` — Git submodule pointing to [adams-python-stubs](https://github.com/bthornton191/adams-python-stubs) (tracks `master`). Contains `.pyi` type stubs for the Adams View Python API. Enables Python intellisense. Run `git submodule update --init` after a fresh clone.

## Build & Publish
- Build: `npx --no-install vsce package -o adams_vscode.vsix --pre-release` (task: *Build Locally*). The `vsce` binary is provided by the local `@vscode/vsce` devDependency (`node_modules/.bin/vsce`); always invoke it via `npx --no-install vsce` so it resolves the project-local version and never silently fetches the deprecated global `vsce` package. Bare `vsce` in shell tasks fails because VS Code shell tasks do not add `node_modules/.bin` to PATH.
- Publish: VS Code Marketplace via `npx --no-install vsce publish`; Open VSX via `npx ovsx publish`
- Versioning follows semver; update `CHANGELOG.md` with every meaningful change.

## Adams CMD LSP (Python Package)
The `adams-cmd-lsp/` subdirectory contains a fully implemented Python package that provides an LSP server and CLI linter for Adams CMD files. This is a separate codebase from the VS Code extension JS code.

- **Language:** Python 3.9+, standard library + `pygls>=2.0` + `lsprotocol`
- **Build backend:** `setuptools.build_meta` (in `pyproject.toml`). Requires `[tool.setuptools.package-data]` for `data/*.json`.
- **Package layout:** `adams-cmd-lsp/adams_cmd_lsp/` (source), `adams-cmd-lsp/tests/` (tests)
- **Entry points:** `adams-cmd-lsp` (LSP server), `adams-cmd-lint` (CLI linter), `python -m adams_cmd_lsp` (LSP server)
- **Schema:** `adams-cmd-lsp/adams_cmd_lsp/data/command_schema.json` — generated once from Adams source files via `scripts/generate_command_schema.py`, committed to repo
- **Product commands:** `adams-cmd-lsp/adams_cmd_lsp/data/product_commands.json` — commands Adams products (Car, Machinery, Gear AT, ...) add through macros, treated as built-in. Generated from the Adams source tree with `python scripts/generate_product_commands.py --adams-source <Adams>/source`; re-run it when the products' macros change and commit the result. `Schema` keeps them in a separate command tree that is resolved only after the core tree, so core abbreviations never change; `Schema.load(product_path=False)` loads the core layer only.
- **Tests:** `cd adams-cmd-lsp && pytest` — pure unit tests, no Adams View required
- **Integration:** The VS Code extension starts the LSP server via `src/cmd_lsp_client.ts.js` using `vscode-languageclient`. The actual Python entry point is `bundled/tool/lsp_server.py`, which bootstraps `sys.path` to include `bundled/libs/` and then runs `adams_cmd_lsp.server.main()`.
- **Bundling:** Run `npm run bundle-lsp` (or the VS Code task *Bundle LSP Dependencies*) to pip-install the package into `bundled/libs/`. This must be done after any Python source changes. The `bundled/libs/` directory is gitignored.

## Recommendations
These are areas worth paying attention to when writing or reviewing code — not hard rules, but patterns that have caused bugs or are easy to get wrong in this codebase.

- **Reporter null guard**: `reporter` defaults to `null`, so consider guarding calls with `if (reporter)` before calling `reporter.sendTelemetryEvent()` or `reporter.sendTelemetryErrorEvent()`.
- **Launching Adams View (`open_view_here.ts.js`, `open_in_view.ts.js`) — use a hidden integrated terminal, NOT `child_process`.** These invoke MSC's `mdi.bat`, whose launcher chain (`mdi.bat` → `menu.exe` → `run_mdi.py` → `os.system("call adamsctl_<RAND>.bat")`) **requires a real console** to complete; without one it fails (`adamsctl… not recognized`) and still exits 0, so the launch fails silently. The extension host is a GUI process with no console, so every `child_process` approach is console-less from its perspective: `execFile` couldn't launch the `.bat`; `spawn({detached})`/`wscript` flashed console windows and/or silently failed; and `exec` (`cmd /d /s /c`, piped I/O) silently fails too (it only *looked* fixed in the Extension Development Host, which inherits a different context). The working approach is `vscode.window.createTerminal({ shellPath: cmd.exe, cwd, hideFromUser: true })` + `terminal.sendText(...)`: the integrated terminal runs cmd in a ConPTY (a real pseudo-console), with no flashing window. Do not "fix" this back to `exec`/`execFile`/`spawn` — see CHANGELOG 2.2.4. (General rule for *other* external-process launches: prefer `execFile(file, args)` over `exec()` to avoid shell injection.)
- **`getWordRangeAtPosition()` can return `undefined`**: this happens when the cursor is at whitespace, so null-check before calling `.getText()`.
- **Config `.get()` can return `null`**: when reading array settings (e.g. `python.analysis.extraPaths`), guard before calling array methods.
- **Array comparison**: `===` / `!==` on arrays compares references, not values — use `.join()` or element-by-element comparison instead.
- **Activation-time errors**: `fs.readdirSync()`, `fs.readFileSync()`, and `JSON.parse()` on resource files can throw if the file is missing or corrupted. A try-catch here prevents crashing activation.
- **Provider disposables**: hover, completion, and link providers return a disposable — pushing it to `context.subscriptions` ensures proper cleanup on deactivation.
- **Require paths**: use the full `.ts.js` extension in `require()` calls (e.g. `require("./aview.ts.js")`); the short `.ts` form may not resolve correctly.

## Completion Protocol

After completing a feature or bug fix, follow this protocol before declaring the task done:

1. **Run tests** and confirm they pass for all changed files.
2. **If Python (adams-cmd-lsp) files were changed**, re-bundle: run the *Bundle LSP Dependencies* task (or `python -m pip install --target .\bundled\libs --no-cache-dir .\adams-cmd-lsp` from the workspace root). Without this step the extension dev host will not pick up the changes.
3. **Delegate a code review** to an explore subagent or another appropriate read-only subagent. Instruct it to load the `code-reviewer` skill and review all changed files.
4. **If the reviewer returns REQUEST CHANGES**, address every CRITICAL and WARNING finding. Report any INFO findings to the user but do not fix them unless asked.
5. **Re-run the review** after making fixes until you receive an APPROVE verdict.
6. Only declare the task complete after receiving an **APPROVE** verdict.

Do not skip the review step. Do not declare completion without an APPROVE verdict.
