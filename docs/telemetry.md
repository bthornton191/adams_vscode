# Telemetry

The extension reports anonymous usage and error events through
[`@vscode/extension-telemetry`](https://github.com/microsoft/vscode-extension-telemetry)
to an Azure Application Insights resource. Reporting honours VS Code's
`telemetry.telemetryLevel` setting: set it to `off` (or `error`, to keep only
error events) and the library drops events before they leave VS Code. The
extension has no opt-out setting of its own.

Event names below are as sent by the extension. In Application Insights they
carry the prefix `savvyanalyst.msc-adams/`.

**Never sent:** file paths, file contents, command text, user names, machine
names. Failures are classified into the fixed `error_category` values listed
per event. Two properties still carry free text: `error_message` (an exception
message) on a few error events, and the words in `hover_miss_top` on
`session_usage` (words hovered that have no documentation). Both are kept
deliberately; see the notes on each event.

## Conventions (schema 2)

All events go through `src/telemetry_events.ts.js`.

| Property / measurement | Meaning |
| --- | --- |
| `schema` | Always `"2"`. Marks events sent through the helper. Also keeps `customDimensions` non-empty (see below). |
| `outcome` | `ok` or `fail`. Command events only. |
| `error_category` | Fixed identifier for the failure branch. Present when `outcome` is `fail`. |
| `duration_ms` (measurement) | Milliseconds from the start of the command to the point the outcome was decided. |

Success is sent as a usage event, failure as an error event, **under the same
event name**. Split them with `outcome`. Errors sent at telemetry level `error`
reach Azure; usage events do not, so success rates are only computable from
users at level `all`.

`duration_ms` is the time until the extension decided the outcome. For the
launch commands (`open_view_here`, `open_in_view`, `open_adams_terminal`,
`run_solver`) that is when the terminal was created and the command text was
sent, **not** when Adams finished starting. For `run_file` / `run_selection` it
is the time to build the command; it does not include Adams' reply. The reply is
reported separately by `run_result` (below).

### Why every event carries `schema`

Events sent with no properties arrived in Azure with empty `customDimensions`:
no `common.extversion`, `common.vscodesessionid` or `common.os`. Reproduced
2026-12-02 with VS Code 1.149.0 and `@vscode/extension-telemetry` 1.5.2:

* `reporter.sendTelemetryEvent("x")` -> VS Code's telemetry logger
  (`mixInCommonPropsAndCleanData`) sees `properties` falsy and merges the
  `common.*` properties into the top level of the data object, next to
  `properties: undefined`.
* The library's App Insights client reads `data.properties` only
  (`appInsightsClientFactory.js`, `{...commonProperties, ...data?.properties}`),
  so the top-level `common.*` keys are dropped and the event is sent with
  `properties: {}`.
* `reporter.sendTelemetryEvent("x", {a: "1"})` -> `common.*` is merged inside
  `data.properties` and survives.

The same happens for `sendTelemetryErrorEvent`. Always passing at least one
property avoids it, and `schema: "2"` is that property. `test/telemetry_events.test.js`
feeds both payload shapes (properties present / absent) directly to the library's
`appInsightsClientFactory` and pins what it sends. The VS Code logger half (the
`common.*` merge in `mixInCommonPropsAndCleanData`) is not covered by an automated
test; it was verified by trace log only.

## Command events

Each is sent once per invocation. `outcome` / `error_category` / `duration_ms`
as described above. All also carry `schema`.

### `open_view_here`
Explorer: "Open Adams View" on a folder.
* ok: `launch_command_configured` = `"true"`.
* fail: `error_type` (same value as `error_category`), `error_message` for
  `terminal_error`.
* `error_category`: `config_missing` (no / nonexistent `msc-adams.adamsLaunchCommand`),
  `terminal_error` (creating or writing the terminal threw).

### `open_in_view`
Explorer: "Open In View" on a `.cmd` file.
* ok: no extra properties.
* fail: `error_type`, `error_message` for `terminal_error`.
* `error_category`: `config_missing`, `terminal_error`.

### `open_adams_terminal`
"MSC Adams: Open Adams Terminal".
* ok: no extra properties.
* fail: `error_type`, `error_message` for `wrapper_write_failed` and `terminal_error`.
* `error_category`: `config_missing`, `setup_bat_missing` (no `AdamsSetup.bat`
  next to the launch command), `wrapper_write_failed`, `terminal_error`.

### `run_solver`
Explorer: "Run in Adams Solver" on an `.acf`.
* ok: no extra properties.
* fail: `error_type`, `error_message` for `terminal_error`.
* `error_category`: `config_missing`, `terminal_error`.

### `debug_solver`
Explorer: "Debug in Adams Solver" on an `.acf`.
* ok: sent after the solver launched and paused (handshake received) and the
  debugger attached. No extra properties. `duration_ms` includes the wait for the
  solver handshake (up to 120 s).
* fail: `error_type`, `error_message` for `shim_write_failed`, `terminal_error`
  and `attach_failed`.
* `error_category`: `config_missing`, `cpptools_missing`, `bad_path` (`!` or `&`
  in the acf directory), `userlib_missing`, `no_debug_dll`, `shim_write_failed`,
  `terminal_error`, `handshake_timeout`, `attach_failed`.

### `run_file`, `run_selection`
"Run File / Selection in Adams View". Sent when the command is built, before
Adams answers; there is no failure variant. They are unchanged so the dashboard
history stays continuous: they count *attempts*. The outcome is the separate
`run_result` event (below).
* ok: `language` (`adams_cmd` | `python`); for `adams_cmd` also
  `has_self_substitution` (`"true"` | `"false"`).

### `run_result`
Added by "Telemetry 4/6". Sent once per Run File / Selection when Adams'
command server answers or the connection fails. Design choice: a **new event**
alongside the unchanged build-time `run_file` / `run_selection`, rather than
moving those events to reply time (which would change what they count).
* `outcome`: `ok` (reply `cmd: 0`) | `adams_rejected` (any other reply) |
  `connection_failed` (socket error).
* `language` (`adams_cmd` | `python`), `mode` (`file` | `selection`).
* `adams_reply_code`: when rejected, the integer after `cmd:` (e.g. `"1"`), or
  `unparsed`. The reply text is never sent.
* `error_category`: when `connection_failed`, `refused` | `reset` | `timeout` |
  `other`.
* Measurement `duration_ms`: from the start of the send to the reply (or error).
* A usage event, so like all usage events it only reaches Azure at telemetry
  level `all`; the `sendAviewCommands` error event below carries failures at
  level `error`.

### `sendAviewCommands` (error)
Failure talking to Adams' command server from Run File / Selection. Sent with
`run_result`, at most once per run.
* Adams rejected the command: `error_type` = `adams_rejected`,
  `adams_reply_code`, `language`, `mode`, `outcome` = `fail`, `error_category` =
  `adams_rejected`. The command text and file path are never sent.
* Socket error: `error_type` = `connection`, `error_message` (the socket error
  string, unchanged), `language`, `mode`, `outcome` = `fail`, `error_category` =
  `refused` | `reset` | `timeout` | `other`, from `err.code` or, for an
  `AggregateError` (IPv4 and IPv6 both failed), the first inner error with a code.
* Measurement `duration_ms`.

### `aview_debugger_attaching`
"Debug Python Script in Adams", just before `vscode.debug.startDebugging`.
* `aview_version` (the year-like number parsed from the process title, `"0"` if
  unknown), `outcome` = `ok`. Measurement `duration_ms`.

### `aview_debugger_attached`
* `aview_version`, `outcome` = `ok`. Measurement `duration_ms`.

### `debugger_attach_failed` (error)
* `aview_version`, `error_message`, `outcome` = `fail`,
  `error_category` = `attach_failed`.

### `aview_process_list_failed` (error)
Listing `aview` processes failed.
* `error_message`, `platform`, `outcome` = `fail`, `error_category` = `process_list_failed`.

### `aview_no_processes_found`
Usage event (not an error). No running `aview` process.
* `outcome` = `fail`, `error_category` = `no_aview_process`. Measurement `duration_ms`.

### `make_macro_header`
* ok: `editor_active` (`"true"` | `"false"`), `outcome` = `ok`.
* `make_macro_header_failed` (error): `error_message`, `outcome` = `fail`,
  `error_category` = `command_failed`.

### `load_stub_files`
"MSC Adams: Load adamspy stub files". One event per setting updated.
* ok: `config` (`analysis.extraPaths` | `analysis.autoComplete.extraPaths`).
  Sent after the setting update succeeds.
* fail: `config`, `error_category` = `settings_update_failed`. The error is
  re-thrown after reporting.
* The stub directory path that used to be sent as `path` is **no longer sent**
  (it contains the user's home directory).

### `add_adams_site_packages_to_extraPaths`, `add_adams_site_packages_to_autoComplete`
Auto-adds Adams' `site-packages` to the Python settings. Only sent when the path
was actually added.
* ok: `config` (`python.analysis.extraPaths` | `python.autoComplete.extraPaths`).
* fail: `config`, `error_category` = `settings_update_failed` (re-thrown).
* `path` (the Adams install directory) is **no longer sent**.

## Activation and resources

### `extension_activated`
* Properties: `schema_loaded`, `lsp_enabled`, `has_custom_launch_command`,
  `auto_load_stubfiles`, `auto_load_site_packages` (all `"true"` | `"false"`).
  * `has_custom_launch_command` is `"true"` only when the user set
    `msc-adams.adamsLaunchCommand` to something other than the package.json
    default: exactly when `adams_launch_kind` is not `unset` (blank and `mdi.bat`,
    in any case, count as unset). It is added by `src/activation_context.ts.js`
    from the same normalisation as `adams_launch_kind`. **Values reported by
    2.7.0 and earlier are always `"true"` (the setting's default `mdi.bat` is
    non-empty) and carry no information; ignore them.**
* Activation context (built by `src/activation_context.ts.js`; every lookup is
  guarded, so collecting it cannot break activation):
  * `adams_version`: the version folder of `msc-adams.adamsLaunchCommand`, e.g.
    `2023_4_1`, `2026_1`, `2026_2_ga`, `2026_2_RC-011803`. Only a folder name
    matching the release pattern (`YYYY_N[_N]` with an optional `_ga`, `_RC-*` or
    `_Beta-*` suffix) is ever sent. `none` if the setting is unset (or still the
    default `mdi.bat`); `unparsed` if no version-like folder is found. The path
    itself is never sent.
  * `adams_launch_kind`: `unset` | `mdi_bat` (file name `mdi.bat` / `mdi`) | `other`.
  * `ui_language`: `vscode.env.language` (e.g. `en`, `de`, `zh-cn`, `ja`).
  * `workspace_kind`: `none` | `folder` | `multi_root`.
  * `has_cmd_files_open`, `has_python_open`: `"true"` | `"false"`; whether an open
    text document has the `adams_cmd` / `python` language id. Only the already
    open documents are checked; the workspace is not scanned.
  * `python_extension_present`: `"true"` | `"false"`; `ms-python.python` is installed.
* Measurements: `function_doc_count`, `command_doc_count`, `activation_ms`
  (milliseconds from `activate()` entry to the event).

### `resource_load_failed` (error)
A bundled resource could not be read at activation.
* `resource_type` (`function_docs` | `command_definitions`), `error_message`.

## Language features (per-session aggregate)

Hover, completion, document-link passes, completion acceptance and linter
diagnostics are reported as a per-session aggregate. Hover, completion and
link passes used to send one event per call
(`cmd_hover_provider`, `cmd_hover_miss`, `cmd_completion_provider`,
`link_provider_links_found`; 86% of all events). They now send **nothing per
call**. The providers bump in-memory counters (`src/telemetry_session.ts.js`)
and the counters are sent as one `session_usage` event.

### `session_usage`
Sent:
* every 30 minutes, but only if at least one counter is non-zero;
* once on extension deactivation, before the reporter is disposed (`deactivate()`
  returns the dispose promise, so VS Code waits for delivery).

Counters reset after every send (even if the reporter throws, so a retry can't
double count), so each event covers one window. A session with no hover,
completion or link activity sends none.

Properties: `flush_reason` (`interval` | `deactivate` | `manual`), plus the
`*_top` JSON properties below (omitted when empty).

Measurements (a counter that is zero is omitted):

| Measurement | Counts |
| --- | --- |
| `window_seconds` | Length of the window this event covers. |
| `hover_hit_command` | Hovers that showed a command doc. |
| `hover_hit_abbreviation` | Subset of `hover_hit_command` where the command was typed abbreviated (`mar cr`). |
| `hover_hit_function` | Hovers that showed a design-function doc. |
| `hover_miss` | Hovers on a word with no doc (digit-leading words are skipped). |
| `completion_requests` | Completion requests. Equals the sum of the four type counters below. |
| `completion_function` / `completion_argument` / `completion_command` / `completion_none` | Requests by the kind of items returned, first match in that order (a list holding functions and commands counts as `function`). |
| `completion_trigger_invoke` / `completion_trigger_char` | Requests by VS Code `CompletionTriggerKind`: `Invoke` (Ctrl+Space and quick suggestions while typing a word) and `TriggerCharacter` (typed `=`). Re-requests for incomplete lists are in neither. |
| `completion_accepted_function` / `completion_accepted_argument` / `completion_accepted_command` | Completion items the user accepted, by item kind (see below). Argument-value items (`arg=<value>`) carry no acceptance command and are not counted. |
| `diag_files` | Distinct `adams_cmd` files whose linter diagnostics changed in the window (see below). |
| `diag_errors` / `diag_warnings` / `diag_info` | Linter diagnostics by severity, summed over each file's **latest** snapshot (hints count as info). |
| `link_passes` | Document-link scans. |
| `link_passes_with_links` | Scans that found at least one existing file. |
| `links_total` | Links found. |
| `link_passes_<language>` | `link_passes` split by the document's language id (`link_passes_adams_cmd`, `link_passes_adams_log`, ...). Non-alphanumerics in the id become `_`. |
| `hover_miss_top_dropped` | Only if the window saw more than 5,000 distinct missed words; further new words were dropped and counted here. |

Top lists are JSON objects `{"word": count, ...}`, highest count first (ties by
word), in properties:

| Property | Contents | Entries |
| --- | --- | --- |
| `hover_miss_top` | Words hovered with no documentation. Sent as typed, lower-cased, **no vocabulary filter** (decision 2026-12-02): it is how doc gaps (argument names, keyword values, Adams Car terms) are found, and it can contain model identifiers. | 50 |
| `hover_hit_top` | Command keys (`marker create`) and function names hovered. | 20 |
| `diag_by_code` | Linter rule code to number of diagnostics in the latest per-file snapshots, e.g. `{"W103": 12, "E001": 3}`. | 40 |

Each list is kept under 8,000 characters (App Insights truncates property values
at 8,192): entries are dropped from the tail until it fits. Words longer than 64
characters are cut at 64.

### Completion acceptance
Every CMD completion item of kind function, argument or command carries the
internal command `msc_adams._completionAccepted` with the single argument
`"function"` | `"argument"` | `"command"`. VS Code runs it after the user
accepts the item; the handler adds one to `completion_accepted_<kind>` and then
runs the follow-up the item used to carry directly (`editor.action.showHover`
for functions, `editor.action.triggerSuggest` for command words).

* The command is registered at runtime and **not contributed** in `package.json`,
  so it is not in the command palette.
* Only the kind is counted. The accepted text, label and position are never
  seen by the handler and never sent.
* Compare `completion_accepted_<kind>` with `completion_<kind>` (requests) for an
  acceptance rate. Requests are counted per keystroke-driven re-request, so the
  ratio is a trend indicator, not a percentage of lists shown.
* Items that VS Code accepts through another path (for example Tab on a
  snippet from another provider) are not ours and not counted.

### Linter diagnostics
`src/diagnostic_telemetry.ts.js` listens to `vscode.languages.onDidChangeDiagnostics`.
For open documents with language id `adams_cmd` it reads the diagnostics whose
`source` is `adams-cmd-lint` (what the language server sets; diagnostics from
other extensions are ignored) and keeps only the **latest snapshot per file**, so a
file re-linted on every keystroke counts once.

* At flush time the snapshots are summed into `diag_files`, `diag_errors`,
  `diag_warnings`, `diag_info` and the `diag_by_code` top-40 list, then cleared.
  Each `session_usage` event therefore covers files whose diagnostics changed in
  that window; a file that stays unchanged is not repeated.
* When a file is closed the client clears its diagnostics; an empty update for a
  file that is no longer open is ignored so it does not erase the snapshot.
* Memory is capped at 500 files (oldest dropped). File URIs are only used as map
  keys and are never sent. Rule codes are accepted only if they look like a rule
  id (up to 16 characters of letters, digits, `_ . -`), otherwise `unknown`.
* The listener is disposed through `context.subscriptions`.
* An event is sent if only diagnostics changed, so a session that only opens a
  linted file now sends a `session_usage`.

**Adding a counter (later cards).** `src/telemetry_session.ts.js` exposes
`session.increment(name, by = 1)` (measurement `name`) and
`session.add_top(name, key, by = 1)` (property `name`, JSON top list; entry
limit from `top_limits`, default 20). Names are sent verbatim, so document each
here when added. Both are null-safe and never throw. Aggregates that are not counters register a
flush-time collector with `session.add_collector(fn)`; `fn()` returns
`{properties, measurements}` (or `undefined`) and resets its own state. The
diagnostic snapshot uses this.

## CMD linter (language server)

Source: `src/cmd_lsp_client.ts.js`, helpers in `src/cmd_lsp_diagnostics.ts.js`. Every event also carries `schema: "2"` (see Conventions).

### Probe properties

The extension runs `<interpreter> -c "import sys,platform;print(...)"` (5 s
timeout, in parallel with the client start; it never delays the start) and
attaches the result to `lsp_started`, `lsp_start_failed` and `lsp_server_crashed`.
The interpreter path itself is never sent.

| Property | Values |
|---|---|
| `python_version` | `3.10.4`, or `none` when the probe failed |
| `python_probe_result` | `ok`, `not_found` (ENOENT), `store_alias` (resolves under `WindowsApps`, or exit 9009), `nonzero_exit`, `timeout`, `error` |
| `python_meets_min` | `true` / `false` against Python 3.11 (bundled pygls 3.0 needs it); `unknown` when no version was read |
| `python_implementation` | `CPython`, `PyPy`, ... or `none` |
| `path_kind` | `bare_name` (e.g. `python`), `absolute`, `venv` (a `pyvenv.cfg` beside/above the interpreter), `conda` (a `conda-meta` folder) |

`python_path_source` (`explicit` / `python_extension_active` / `python_extension` / `default`) is also sent.
Caveat: `python.defaultInterpreterPath` defaults to the string `python`, so
`python_extension` usually means bare `python` from PATH. Use `path_kind` to tell.

### `lsp_started`

Sent when `client.start()` resolved and the client state is Running.

- Properties: `python_path_source` + the probe properties.
- Measurements: `ms_to_start`.

### `lsp_start_failed` (error event)

Sent when `client.start()` rejects, or resolves while the client is not
Running (vscode-languageclient does this when the server dies during
`initialize`).

- Properties: `error_message` (sanitised: paths replaced by `<path>`, 200 chars,
  never the literal `undefined`), `error_category`, `python_path_source`,
  `server_exit_code` (only if the library logged one), + the probe properties.
- Measurements: `ms_to_failure`.

`error_category` is one of:

| Value | Meaning |
|---|---|
| `spawn_enoent` | interpreter not found (`spawn ... ENOENT`) |
| `spawn_einval` | `spawn EINVAL` |
| `spawn_other` | any other spawn failure (`spawn UNKNOWN`, "Launching server using command ... failed") |
| `python_too_old` | probe says Python < 3.11 (wins over `import_error` / `server_exit`) |
| `import_error` | the server's stderr had `ModuleNotFoundError` / `ImportError` |
| `server_exit` | the server process exited with a code |
| `epipe` | `write EPIPE` |
| `stream_destroyed` | "Cannot call write after a stream was destroyed" |
| `connection_disposed` | "Pending response rejected since connection got disposed" |
| `unknown` | none of the above |

The server's stderr is captured locally (first 8 KB, through a wrapper around
the client's output channel, the *Adams CMD Language Server* `LogOutputChannel`)
only to pick a category. It is never sent.

### `lsp_server_crashed` (error event, new)

The server was Running and then stopped without the extension stopping it
(hypothesis (c) in the 2.3.1 review). Properties: `error_category`,
`python_path_source`, `server_exit_code` (if known) + the probe properties.

### Other LSP events (unchanged)

`lsp_python_path_resolved` (`source`), `lsp_restarted` (`reason`), `lsp_disabled`.

Interpreter `source` (also sent as `python_path_source` on `lsp_started`,
`lsp_start_failed` and `lsp_server_crashed`), in resolution order:

| `source` | Meaning |
|---|---|
| `explicit` | `msc-adams.linter.pythonPath` is set |
| `python_extension_active` | the Python extension's active environment (Python >= 3.11 only) |
| `python_extension` | `python.defaultInterpreterPath` |
| `default` | bare `python` on `PATH` |

`lsp_restarted` `reason` is `config_change` or `python_env_change` (the user
switched the Python extension's active environment).

## User-facing behaviour tied to the probe

If the probe says Python is missing, the Microsoft Store alias, or older than
3.11, the extension writes one explanatory line to the MSC Adams output channel
and shows at most one warning notification per session with a
"Set linter.pythonPath" button that opens that setting.

## `unhandlederror`

This event comes from VS Code's extension host reporting an unhandled promise
rejection, not from our code. With vscode-languageclient 9.0.1 every failed LSP
start produced several (9,051 in the 90 days before 2.7.0). Since the upgrade to
vscode-languageclient 12 (and the removal of the 9.x `harden_client` patches) a
failed start produces none; `test/cmd_lsp_unhandled.test.js` asserts that against
the real client. A new `unhandlederror` from the linter is a regression.
