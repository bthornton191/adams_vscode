const path = require("path");
const vscode = require("vscode");
const { create_reporter } = require("./telemetry.ts.js");
const { send_error } = require("./telemetry_events.ts.js");
const { send_extension_activated } = require("./activation_context.ts.js");
const { create_session, shutdown } = require("./telemetry_session.ts.js");
const { COMPLETION_ACCEPTED_COMMAND, completion_accepted } = require("./completion_accepted.ts.js");
const { diagnostic_telemetry } = require("./diagnostic_telemetry.ts.js");
const fs = require("fs");
const { open_in_view } = require("./open_in_view.ts");
const { open_view_here } = require("./open_view_here.ts.js");
const { load_stub_files } = require("./load_stub_files.ts");
const { run_selection } = require("./run_selection.ts.js");
const { debug_in_adams } = require("./debug_in_adams.ts");
const { make_macro_header } = require("./make_macro_header.ts");
const { cmd_completion_provider } = require("./cmd_completion_provider.ts");
const { cmd_hover_provider } = require("./cmd_hover_provider.ts");
const { link_provider } = require("./link_provider.ts.js");
const { add_adams_site_packages } = require("../src/add_adams_site_packages.ts.js");
const { cmd_lsp_client } = require("./cmd_lsp_client.ts.js");
const { open_adams_terminal, getAdamsTerminalOptions } = require("./open_adams_terminal.ts.js");
const { run_solver, debug_solver } = require("./solver.ts.js");

// Telemetry state for deactivate(): the final session_usage flush must run
// before the reporter is disposed.
let active_session = null;
let active_reporter = null;

//Create output channel
const output_channel = vscode.window.createOutputChannel("MSC Adams");

/**
 * Runs the currently selected text in Adams View.
 *
 * @param {vscode.ExtensionContext} context
 */
function activate(context, enableTelemetry = true, skipCommandRegistration = false) {
    const activation_started_at = Date.now();
    // Telemetry
    let reporter = null;
    if (enableTelemetry) {
        // Not pushed to context.subscriptions: deactivate() flushes the last
        // session_usage window and then disposes it (see shutdown()).
        reporter = create_reporter(output_channel);
    }

    // Per-session usage aggregator: hover / completion / link counters are
    // flushed as one `session_usage` event (see docs/telemetry.md).
    const session = create_session(reporter);
    active_session = session;
    active_reporter = reporter;
    if (reporter) session.start();

    // Linter diagnostics: latest snapshot per file, reported with session_usage.
    // The listener is disposed with the extension (context.subscriptions).
    context.subscriptions.push(diagnostic_telemetry(session));

    const view_functions = new Map();
    const func_dir = context.asAbsolutePath("resources/adams_design_functions");
    try {
        const func_files = fs.readdirSync(func_dir);
        for (var file of func_files) {
            if (fs.lstatSync([func_dir, file].join("/")).isFile()) {
                let text = fs.readFileSync([func_dir, file].join("/"), "utf8");
                let function_name = path.parse(file).name;
                view_functions.set(function_name, text);
            }
        }
    } catch (err) {
        output_channel.appendLine(
            `[${new Date().toLocaleTimeString()}]: Failed to load function docs: ${err.message}`,
        );
        send_error(reporter, "resource_load_failed", {
            resource_type: "function_docs",
            error_message: err.message,
        });
    }

    // ---------------------------------------------------------------------------
    // Link Provider
    // ---------------------------------------------------------------------------
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_cmd" },
        link_provider(session),
    );
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_adm" },
        link_provider(session),
    );
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_acf" },
        link_provider(session),
    );
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_msg" },
        link_provider(session),
    );
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_log" },
        link_provider(session),
    );
    vscode.languages.registerDocumentLinkProvider(
        { scheme: "file", language: "adams_to" },
        link_provider(session),
    );

    // ---------------------------------------------------------------------------
    // Completion Provider
    // ---------------------------------------------------------------------------
    let view_commands = {};
    let arg_options = {};
    try {
        const cmd_files_json = context.asAbsolutePath(
            "resources/adams_view_commands/structured.json",
        );
        view_commands = JSON.parse(fs.readFileSync(cmd_files_json));
        const arg_options_json = context.asAbsolutePath(
            "resources/adams_view_commands/argument_options.json",
        );
        arg_options = JSON.parse(fs.readFileSync(arg_options_json));
    } catch (err) {
        output_channel.appendLine(
            `[${new Date().toLocaleTimeString()}]: Failed to load command definitions: ${err.message}`,
        );
        send_error(reporter, "resource_load_failed", {
            resource_type: "command_definitions",
            error_message: err.message,
        });
    }

    const command_docs = new Map();
    const cmd_docs_dir = context.asAbsolutePath("resources/adams_view_commands/command_docs");
    if (fs.existsSync(cmd_docs_dir)) {
        // Build a normalized→key lookup so filenames like "part_create_rigid_body_name_and_position"
        // correctly resolve to command keys like "part create rigid_body name_and_position".
        // Both spaces and underscores are stripped for comparison only.
        const normalize = (s) => s.replace(/[_ ]/g, "").toLowerCase();
        const cmd_key_by_normalized = new Map();
        for (const k of Object.keys(view_commands)) {
            cmd_key_by_normalized.set(normalize(k), k);
        }
        for (const file of fs.readdirSync(cmd_docs_dir)) {
            if (file.endsWith(".md")) {
                const stem = path.parse(file).name;
                const key = cmd_key_by_normalized.get(normalize(stem));
                if (key) {
                    command_docs.set(key, fs.readFileSync(path.join(cmd_docs_dir, file), "utf8"));
                }
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Hover Provider
    // ---------------------------------------------------------------------------
    const _schema_source = context.asAbsolutePath(
        "adams-cmd-lsp/adams_cmd_lsp/data/command_schema.json",
    );
    const _schema_bundled = context.asAbsolutePath(
        "bundled/libs/adams_cmd_lsp/data/command_schema.json",
    );
    const schema_json_path = fs.existsSync(_schema_source) ? _schema_source : _schema_bundled;
    let command_tree = null;
    let schema_commands = null;
    if (fs.existsSync(schema_json_path)) {
        try {
            const schema = JSON.parse(fs.readFileSync(schema_json_path));
            command_tree = schema.command_tree || null;
            schema_commands = schema.commands || null;
        } catch (_) {
            // Schema unreadable — hover will fall back to exact-match
        }
    }

    vscode.languages.registerHoverProvider(
        { scheme: "file", language: "adams_cmd" },
        cmd_hover_provider(
            view_functions,
            view_commands,
            command_docs,
            session,
            command_tree,
            schema_commands,
        ),
    );

    vscode.languages.registerCompletionItemProvider(
        { scheme: "file", language: "adams_cmd" },
        cmd_completion_provider(
            view_functions,
            view_commands,
            arg_options,
            command_docs,
            session,
            command_tree,
        ),
        "=", // trigger value completions after arg=
    );

    // ---------------------------------------------------------------------------
    // LSP Client (Adams CMD Linter)
    // ---------------------------------------------------------------------------
    const lsp = cmd_lsp_client(output_channel, reporter);
    lsp.start(context);

    // ---------------------------------------------------------------------------
    // Commands
    // ---------------------------------------------------------------------------
    // Internal command run when a completion item is accepted. Not contributed
    // in package.json, so it is not in the command palette. Registered even when
    // skipCommandRegistration is set: completion items always reference it.
    try {
        context.subscriptions.push(
            vscode.commands.registerCommand(
                COMPLETION_ACCEPTED_COMMAND,
                completion_accepted(session),
            ),
        );
    } catch (err) {
        output_channel.appendLine(
            `[${new Date().toLocaleTimeString()}]: Failed to register completion telemetry command: ${err.message}`,
        );
    }

    if (!skipCommandRegistration) {
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "msc_adams.macros.makeHeader",
                make_macro_header(reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.openInView",
                open_in_view(context, output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.openViewHere",
                open_view_here(output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.debugInAdams",
                debug_in_adams(output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.runSelection",
                run_selection(output_channel, false, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.runFile",
                run_selection(output_channel, true, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.loadStubFiles",
                load_stub_files(context, output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.loadAdamsSitePackages",
                add_adams_site_packages(output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.openAdamsTerminal",
                open_adams_terminal(context, output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.runSolver",
                run_solver(context, output_channel, reporter),
            ),
            vscode.commands.registerCommand(
                "msc_adams.debugSolver",
                debug_solver(context, output_channel, reporter),
            ),
        );

        // Terminal Profile Provider — lets users select "Adams CMD" from
        // the terminal dropdown (+ icon) in addition to the command palette.
        try {
            context.subscriptions.push(
                vscode.window.registerTerminalProfileProvider(
                    "msc_adams.adamsTerminal",
                    {
                        provideTerminalProfile(token) {
                            try {
                                var opts = getAdamsTerminalOptions(context);
                                return new vscode.TerminalProfile(opts);
                            } catch (err) {
                                output_channel.appendLine(
                                    `[${new Date().toLocaleTimeString()}]: Failed to provide Adams terminal profile: ${err.message}`,
                                );
                                return undefined;
                            }
                        },
                    },
                ),
            );
        } catch (err) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Failed to register Adams terminal profile: ${err.message}`,
            );
        }
    }

    // Set to run whenever the loadStubFiles setting is changed
    // vscode.workspace.onDidChangeConfiguration(load_stub_files(context, output_channel));

    if (vscode.workspace.getConfiguration().get("msc-adams.runInAdams.autoLoadAdamspyStubs")) {
        vscode.commands.executeCommand("msc_adams.loadStubFiles");
    }

    // Set to run whenever the adamsLaunchCommand setting is changed
    // Store the event listener so it can be disposed later
    const configChangeListener = vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("msc-adams.adamsLaunchCommand")) {
            const config = vscode.workspace.getConfiguration("msc-adams");
            const adamsLaunchPath = config.get("adamsLaunchCommand");
            const autoLoadEnabled = config.get("runInAdams.autoLoadAdamsSitePackages", true);

            if (adamsLaunchPath && autoLoadEnabled) {
                // Check if the file exists
                try {
                    if (fs.existsSync(adamsLaunchPath)) {
                        vscode.commands.executeCommand("msc_adams.loadAdamsSitePackages");
                    } else {
                        // Log warning if file doesn't exist (but don't break tests)
                        output_channel.appendLine(
                            `[${new Date().toLocaleTimeString()}]: Warning: Adams launch path does not exist: ${adamsLaunchPath}`,
                        );
                    }
                } catch (error) {
                    // Log error but don't fail
                    output_channel.appendLine(
                        `[${new Date().toLocaleTimeString()}]: Error checking Adams launch path: ${
                            error.message
                        }`,
                    );
                }
            }
        }
    });

    // Add the event listener to subscriptions so it's properly disposed
    context.subscriptions.push(configChangeListener);

    if (
        vscode.workspace.getConfiguration("msc-adams").get("runInAdams.autoLoadAdamsSitePackages")
    ) {
        vscode.commands.executeCommand("msc_adams.loadAdamsSitePackages");
    }

    vscode.window.showInformationMessage("MSC Adams Extension Activated");
    output_channel.appendLine(`[${new Date().toLocaleTimeString()}] MSC Adams Extension Activated`);
    if (reporter) {
        const config = vscode.workspace.getConfiguration("msc-adams");
        send_extension_activated(
            reporter,
            vscode,
            activation_started_at,
            {
                schema_loaded: String(!!command_tree),
                lsp_enabled: String(!!config.get("linter.enabled")),
                has_custom_launch_command: String(!!config.get("adamsLaunchCommand")),
                auto_load_stubfiles: String(!!config.get("runInAdams.autoLoadAdamspyStubs")),
                auto_load_site_packages: String(
                    !!config.get("runInAdams.autoLoadAdamsSitePackages"),
                ),
            },
            {
                function_doc_count: view_functions.size,
                command_doc_count: command_docs.size,
            },
        );
    }
}

/**
 * Flush the last `session_usage` window, then dispose the reporter. The
 * returned promise is what VS Code awaits, so the final events are delivered.
 *
 * @returns {Promise<void>}
 */
function deactivate(context) {
    vscode.window.showInformationMessage("MSC Adams Extension Deactivated");
    const session = active_session;
    const reporter = active_reporter;
    active_session = null;
    active_reporter = null;
    return shutdown(session, reporter);
}

const command = "msc_adams.activate";
vscode.commands.registerCommand(command, () => {});

module.exports = {
    activate,
    deactivate,
};
