/**
 * Settings that force a language-server restart because they are fixed when the
 * client is created: the file-system watchers (`synchronize.fileEvents`) are
 * built from macroPaths, and the interpreter / enabled flag decide whether and
 * how the server process is spawned.
 *
 * Deliberately NOT here (applied live by the server's did_change_configuration,
 * which also replaces its registries/index so narrowed patterns drop
 * definitions): macroIgnorePaths, scanWorkspaceMacros, udePaths, udeIgnorePaths,
 * showMacroHint, severity. The server skips its own rescan for macroPaths
 * changes because the restart it triggers re-scans from scratch.
 */
const MACRO_RESTART_KEYS = [
    "msc-adams.linter.macroPaths",
    "msc-adams.linter.enabled",
    "msc-adams.linter.pythonPath",
];

/** Name of the output channel that receives the language server's log. */
const LSP_CHANNEL_NAME = "Adams CMD Language Server";

const {
    get_python_environments_api,
    resolve_python,
    same_python_path,
} = require("./cmd_lsp_python.ts.js");

/**
 * Creates and manages the Adams CMD LSP client.
 *
 * Follows the existing codebase conventions:
 * - Plain JavaScript with CommonJS (require / exports)
 * - .ts.js file extension
 * - Dependency injection (output_channel, reporter passed as parameters)
 * - const vscode = require("vscode") inside function bodies
 *
 * @param {import("vscode").OutputChannel} output_channel
 * @param {object|null} reporter
 * @param {object} [deps] - injectable for tests:
 * @param {() => (object|undefined)} [deps.get_python_api] returns the Python
 *        extension's `environments` API (default: looked up from `vscode.extensions`).
 * @param {(path: string, done: Function) => void} [deps.probe_python] interpreter probe
 * @param {(message: string) => void} [deps.notify] replaces the warning pop-up
 * @param {number} [deps.exit_grace_ms] wait for the library to log the server exit code
 * @param {() => object} [deps.create_log_channel] creates the LogOutputChannel the
 *        client logs to (default: `vscode.window.createOutputChannel(name, { log: true })`)
 * @returns {{ start: Function, stop: Function }}
 */
function cmd_lsp_client(output_channel, reporter, deps) {
    const vscode = require("vscode");
    const path = require("path");
    const lc_module = require("vscode-languageclient/node");
    const { LanguageClient, TransportKind } = lc_module;
    const diag = require("./cmd_lsp_diagnostics.ts.js");
    const { send_event, send_error } = require("./telemetry_events.ts.js");
    const injected = deps || {};
    const get_python_api =
        injected.get_python_api || function () { return get_python_environments_api(vscode); };
    const run_probe = injected.probe_python || diag.probe_python;
    // How long to wait for the library to log the server's exit code after a
    // failed start (the 'exit' event can arrive just after start() rejects).
    const exit_grace_ms = injected.exit_grace_ms !== undefined ? injected.exit_grace_ms : 300;
    // vscode-languageclient 12 logs through a LogOutputChannel (error/warn/info/...).
    const create_log_channel =
        injected.create_log_channel ||
        function () {
            return vscode.window.createOutputChannel(LSP_CHANNEL_NAME, { log: true });
        };

    let client = null;
    /** @type {string|null} Interpreter the current client was launched with. */
    let current_python_path = null;
    /** @type {import("vscode").Disposable|null} */
    let python_env_listener = null;
    /** @type {import("vscode").FileSystemWatcher[]} */
    let macro_watchers = [];
    /** @type {import("vscode").Disposable|null} */
    let config_listener = null;
    /** @type {boolean} */
    let initial_start = true;
    /** @type {number} Incremented on every restart. Lets earlier stop callbacks bail out
     *  when a newer restart has already taken over. */
    let restart_generation = 0;
    /** @type {boolean} At most one "set linter.pythonPath" notification per session. */
    let python_notified = false;
    /** @type {import("vscode").LogOutputChannel|null} Shared by every client this factory creates. */
    let lsp_log_channel = null;
    /** Clients we stopped on purpose (so a later Stopped state is not a crash). */
    const stopping_by_us = new Set();

    function _log(message) {
        output_channel.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
    }

    function _notify_python_problem(probe) {
        const message = diag.describe_python_problem(probe);
        _log(message);
        if (python_notified) {
            return;
        }
        python_notified = true;
        try {
            if (injected.notify) {
                injected.notify(message);
                return;
            }
            const button = "Set linter.pythonPath";
            vscode.window.showWarningMessage(message, button).then(
                function (selection) {
                    if (selection === button) {
                        vscode.commands.executeCommand(
                            "workbench.action.openSettings",
                            "msc-adams.linter.pythonPath",
                        );
                    }
                },
                function () {},
            );
        } catch (e) {
            // a failed notification must not affect the linter
        }
    }

    function _create_macro_watchers(macro_paths) {
        macro_watchers.forEach((w) => w.dispose());
        macro_watchers = [];
        if (!Array.isArray(macro_paths) || macro_paths.length === 0) {
            return;
        }
        // Convert glob patterns to VS Code RelativePatterns anchored to each
        // workspace folder so that watchers respect the configured paths.
        const workspace_folders = vscode.workspace.workspaceFolders || [];
        for (const pattern of macro_paths) {
            if (workspace_folders.length > 0) {
                for (const folder of workspace_folders) {
                    macro_watchers.push(
                        vscode.workspace.createFileSystemWatcher(
                            new vscode.RelativePattern(folder, pattern),
                        ),
                    );
                }
            } else {
                // Fallback when no workspace is open
                macro_watchers.push(vscode.workspace.createFileSystemWatcher(pattern));
            }
        }
    }

    function _restart(context) {
        // Claim ownership of this restart. Any earlier stop callback that resolves
        // later will see its generation is stale and skip starting a new client.
        const generation = ++restart_generation;
        const prev_client = client;
        client = null;
        if (prev_client) {
            stopping_by_us.add(prev_client);
        }

        const stop_promise = prev_client ? prev_client.stop() : Promise.resolve();
        stop_promise
            .catch(function () {}) // absorb stop errors; restart regardless
            .then(function () {
                // Only start if no newer restart has been requested since.
                if (generation === restart_generation) {
                    _start_client(context);
                }
            });
    }

    /** Inputs for resolve_python(), read at call time so setting changes are honoured. */
    function _python_config() {
        const config = vscode.workspace.getConfiguration("msc-adams");
        const folders = vscode.workspace.workspaceFolders;
        return {
            explicit_python: config.get("linter.pythonPath"),
            default_interpreter_path: vscode.workspace
                .getConfiguration("python")
                .get("defaultInterpreterPath"),
            folder_uri: folders && folders.length > 0 ? folders[0].uri : undefined,
        };
    }

    function _start_client(context) {
        const config = vscode.workspace.getConfiguration("msc-adams");
        if (!config.get("linter.enabled")) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}] Adams CMD linter disabled (msc-adams.linter.enabled=false)`,
            );
            send_event(reporter, "lsp_disabled");
            return;
        }

        // Find the Python interpreter: msc-adams.linter.pythonPath, then the
        // Python extension's active environment (Python >= 3.11 only), then
        // python.defaultInterpreterPath, then bare "python". Resolution can be
        // async, so bail out if a newer restart/stop took over meanwhile.
        const generation = restart_generation;
        resolve_python(_python_config(), get_python_api(), function (resolution) {
            if (generation !== restart_generation) {
                return;
            }
            _launch_client(context, config, resolution);
        });
    }

    function _launch_client(context, config, resolution) {
        const python_path = resolution.path;
        const python_path_source = resolution.source;
        resolution.skipped.forEach(function (reason) {
            _log(`Skipped Python extension interpreter: ${reason}`);
        });
        _log(`Using Python interpreter ${python_path} (source: ${python_path_source})`);
        current_python_path = python_path;
        send_event(reporter, "lsp_python_path_resolved", {
            source: python_path_source,
        });

        // Probe the interpreter in parallel with the client start. The result
        // is attached to whichever lsp_* event fires next (never delays start).
        const started_at = Date.now();
        let probe_result = null;
        const probe_waiters = [];
        try {
            run_probe(python_path, function (result) {
                probe_result = result;
                try {
                    if (diag.probe_needs_user_action(result)) {
                        _notify_python_problem(result);
                    }
                } catch (e) {
                    // diagnostics must never throw into the probe callback
                }
                probe_waiters.splice(0).forEach(function (cb) {
                    cb(result);
                });
            });
        } catch (e) {
            probe_result = {
                path_kind: "bare_name",
                python_version: "none",
                python_probe_result: "error",
                python_meets_min: "unknown",
                python_implementation: "none",
            };
        }
        function with_probe(cb) {
            if (probe_result) {
                cb(probe_result);
            } else {
                probe_waiters.push(cb);
            }
        }
        if (!lsp_log_channel) {
            lsp_log_channel = create_log_channel();
            // Outlives any one client (restarts reuse it); VS Code disposes it on deactivation.
            context.subscriptions.push(lsp_log_channel);
        }
        const capture = diag.make_capturing_channel(lsp_log_channel);
        let server_started = false;

        // Launch the bundled wrapper script — no user pip-install required.
        const server_script = path.join(context.extensionPath, "bundled", "tool", "lsp_server.py");

        // Build CLI args from VS Code settings
        const server_args = [server_script];

        if (config.get("linter.scanWorkspaceMacros")) {
            server_args.push("--scan-workspace-macros");
        }

        const macro_paths = config.get("linter.macroPaths");
        if (Array.isArray(macro_paths) && macro_paths.length > 0) {
            server_args.push("--macro-paths", ...macro_paths);
        }

        const macro_ignore_paths = config.get("linter.macroIgnorePaths");
        if (Array.isArray(macro_ignore_paths) && macro_ignore_paths.length > 0) {
            server_args.push("--macro-ignore-paths", ...macro_ignore_paths);
        }

        if (config.get("linter.showMacroHint") === false) {
            server_args.push("--no-show-macro-hint");
        }

        const ude_paths = config.get("linter.udePaths");
        if (Array.isArray(ude_paths) && ude_paths.length > 0) {
            server_args.push("--ude-paths", ...ude_paths);
        }

        const ude_ignore_paths = config.get("linter.udeIgnorePaths");
        if (Array.isArray(ude_ignore_paths) && ude_ignore_paths.length > 0) {
            server_args.push("--ude-ignore-paths", ...ude_ignore_paths);
        }

        // Applied live by the server via didChangeConfiguration, so this is
        // deliberately NOT in MACRO_RESTART_KEYS; the arg only seeds startup.
        const severity = config.get("linter.severity");
        if (["error", "warning", "info"].includes(severity)) {
            server_args.push("--severity", severity);
        }

        const server_options = {
            command: python_path,
            args: server_args,
            transport: TransportKind.stdio,
        };

        // Create file-system watchers from the same patterns used for scanning.
        // The vscode-languageclient library picks these up and sends
        // workspace/didChangeWatchedFiles notifications to the server automatically.
        _create_macro_watchers(
            Array.isArray(macro_paths) && macro_paths.length > 0 ? macro_paths : ["**/*.mac"],
        );

        const client_options = {
            documentSelector: [{ scheme: "file", language: "adams_cmd" }],
            // Wrapper keeps the real LogOutputChannel output and lets us classify
            // the server's stderr locally (it is never sent as telemetry).
            outputChannel: capture,
            // Don't let the library restart a server that died during startup
            // (see make_error_handler).
            errorHandler: diag.make_error_handler(
                function () {
                    return server_started;
                },
                lc_module,
            ),
            // Synchronize settings so the server receives didChangeConfiguration
            // and file-change events are forwarded via the registered watchers.
            synchronize: {
                configurationSection: "msc-adams",
                fileEvents: macro_watchers,
            },
        };

        client = new LanguageClient(
            "adams-cmd-lsp",
            "Adams CMD Language Server",
            server_options,
            client_options,
        );

        const this_client = client;

        function on_start_failed(err) {
            const ms_to_failure = Date.now() - started_at;
            const message = diag.error_message_of(err);
            // Don't block activation on LSP failure — the server is optional
            _log(`Failed to start Adams CMD Language Server: ${message}`);
            // Give the library a moment to log "Server process exited with code N".
            const settle = capture.get_exit_code() === null ? exit_grace_ms : 0;
            setTimeout(function () {
                with_probe(function (probe) {
                    const exit_code = capture.get_exit_code();
                    const properties = {
                        error_message: diag.sanitize_message(message),
                        error_category: diag.classify_error(err, {
                            stderr_text: capture.get_text(),
                            exit_code,
                            probe,
                        }),
                        python_path_source,
                    };
                    Object.assign(properties, diag.probe_properties(probe));
                    if (exit_code !== null) {
                        properties.server_exit_code = String(exit_code);
                    }
                    send_error(reporter, "lsp_start_failed", properties, {
                        ms_to_failure,
                    });
                });
            }, settle);
        }

        this_client.start().then(
            function () {
                // start() can resolve (with undefined) when the connection closes
                // during initialize and the error handler answers DoNotRestart, so a
                // resolved promise is not proof of a running server.
                if (!diag.is_running(this_client, lc_module.State)) {
                    on_start_failed(
                        new Error(`Server stopped during startup (client state ${this_client.state})`),
                    );
                    return;
                }
                server_started = true;
                const ms_to_start = Date.now() - started_at;
                _log("Adams CMD Language Server started");
                with_probe(function (probe) {
                    send_event(
                        reporter,
                        "lsp_started",
                        Object.assign({ python_path_source }, diag.probe_properties(probe)),
                        { ms_to_start },
                    );
                });
                _watch_for_crash(this_client, python_path_source, with_probe, capture);
            },
            on_start_failed,
        );

        // Only push to subscriptions on first start so that VS Code properly
        // disposes the client on extension deactivation. Restarted clients are
        // managed manually via stop() and are not pushed again to avoid
        // accumulating stale entries in context.subscriptions.
        if (initial_start) {
            context.subscriptions.push(client);
            initial_start = false;
        }
    }

    /** Hypothesis (c): the server dies after a successful start. */
    function _watch_for_crash(watched, python_path_source, with_probe, capture) {
        if (typeof watched.onDidChangeState !== "function") {
            return;
        }
        try {
            watched.onDidChangeState(function (event) {
                // vscode-languageclient State: Stopped = 1, Running = 2
                if (event.oldState === 2 && event.newState === 1 && !stopping_by_us.has(watched)) {
                    stopping_by_us.add(watched); // report once per client
                    // Allow the "exited with code" log line to land first.
                    setTimeout(function () {
                        with_probe(function (probe) {
                            const exit_code = capture.get_exit_code();
                            const properties = Object.assign(
                                {
                                    error_category: diag.classify_error(null, {
                                        stderr_text: capture.get_text(),
                                        exit_code,
                                        probe,
                                    }),
                                    python_path_source,
                                },
                                diag.probe_properties(probe),
                            );
                            if (exit_code !== null) {
                                properties.server_exit_code = String(exit_code);
                            }
                            send_error(reporter, "lsp_server_crashed", properties);
                        });
                    }, exit_grace_ms);
                }
            });
        } catch (e) {
            // optional diagnostics only
        }
    }

    function start(context) {
        _start_client(context);

        // Settings in MACRO_RESTART_KEYS need a client restart; everything else
        // under msc-adams.linter.* reaches the server live via didChangeConfiguration.
        config_listener = vscode.workspace.onDidChangeConfiguration(function (event) {
            if (MACRO_RESTART_KEYS.some((k) => event.affectsConfiguration(k))) {
                output_channel.appendLine(
                    `[${new Date().toLocaleTimeString()}] Adams CMD linter settings changed — restarting language server`,
                );
                send_event(reporter, "lsp_restarted", { reason: "config_change" });
                _restart(context);
            }
        });
        context.subscriptions.push(config_listener);

        _watch_python_environment(context);
    }

    /**
     * Restart the server when the user switches the Python extension's active
     * environment, unless msc-adams.linter.pythonPath pins the interpreter or the
     * newly resolved interpreter is the one already in use.
     */
    function _watch_python_environment(context) {
        const api = get_python_api();
        if (!api || typeof api.onDidChangeActiveEnvironmentPath !== "function") {
            return;
        }
        python_env_listener = api.onDidChangeActiveEnvironmentPath(function () {
            const py_config = _python_config();
            if (py_config.explicit_python) {
                return; // pinned by msc-adams.linter.pythonPath
            }
            if (
                !vscode.workspace.getConfiguration("msc-adams").get("linter.enabled") ||
                !current_python_path
            ) {
                return;
            }
            const generation = restart_generation;
            resolve_python(py_config, get_python_api(), function (resolution) {
                if (generation !== restart_generation) {
                    return;
                }
                if (same_python_path(resolution.path, current_python_path)) {
                    return;
                }
                _log(
                    `Python environment changed (${current_python_path} -> ${resolution.path}, ` +
                        `source: ${resolution.source}) — restarting language server`,
                );
                send_event(reporter, "lsp_restarted", { reason: "python_env_change" });
                _restart(context);
            });
        });
        context.subscriptions.push(python_env_listener);
    }

    function stop() {
        macro_watchers.forEach((w) => w.dispose());
        macro_watchers = [];
        if (config_listener) {
            config_listener.dispose();
            config_listener = null;
        }
        if (python_env_listener) {
            python_env_listener.dispose();
            python_env_listener = null;
        }
        // Cancel any in-flight interpreter resolution so it can't start a client.
        restart_generation++;
        if (client) {
            stopping_by_us.add(client);
            return client.stop();
        }
    }

    return { start: start, stop: stop };
}

exports.cmd_lsp_client = cmd_lsp_client;
exports.MACRO_RESTART_KEYS = MACRO_RESTART_KEYS;
exports.LSP_CHANNEL_NAME = LSP_CHANNEL_NAME;
