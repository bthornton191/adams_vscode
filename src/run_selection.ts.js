const vscode = require("vscode");
const fs = require("fs");
const temp = require("temp").track();
const { send_cmd, evaluate_exp, getTimeoutMs } = require("./aview.ts.js");
const { start_timer, send_event } = require("./telemetry_events.ts.js");

/**
 * The string `$_self` is replaced with. Read at call time so a changed setting
 * is honoured without a reload.
 *
 * @returns {string}
 */
function get_sub_lib_name() {
    return vscode.workspace.getConfiguration("msc-adams").get("runInAdams.substituteSelf");
}

function show_no_connection_error() {
    vscode.window.showErrorMessage(
        "No connection to Adams View was found. " +
            "Please ensure that Adams View is open and the Command Server is running. " +
            "You can start the command server in Adams View by going to Tools>Command Server.",
    );
}

/**
 * Runs the currently selected text in Adams View.
 *
 * Returns the command handler. `done` is called exactly once when the run has
 * finished or could not start (no editor, wrong language, no connection, ...).
 *
 * @param {vscode.OutputChannel} output_channel
 * @param {boolean} entire_file
 * @param {object} reporter
 * @param {function} done
 */
function run_selection(output_channel, entire_file = false, reporter = null, done = () => {}) {
    return function () {
        // Get the currently selected text
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            vscode.window.showErrorMessage(
                "There is no active editor. Open an Adams or Python file to run it in Adams View.",
            );
            done();
            return;
        }

        if (editor.document.languageId != "adams_cmd" && editor.document.languageId != "python") {
            // If the current file is not an Adams or Python file, show an error message
            vscode.window.showErrorMessage("The current file is not an Adams or Python file");
            done();
            return;
        }

        const text = entire_file
            ? editor.document.getText()
            : editor.document.getText(editor.selection);

        function runScript() {
            let cmd;
            try {
                cmd = getAviewCommand(editor, text, entire_file, reporter);
            } catch (err) {
                output_channel.appendLine("Could not prepare the command for Adams View: " + err);
                vscode.window.showErrorMessage(
                    "Could not prepare the command for Adams View: " + err,
                );
                done();
                return;
            }
            sendAviewCommands(output_channel, cmd, done, reporter, {
                language: editor.document.languageId,
                mode: entire_file ? "file" : "selection",
            });
        }

        if (editor.document.languageId == "adams_cmd" && text.includes("$_self")) {
            createLibIfNotExist(function (err) {
                // The reason has been shown to the user; do not run a selection
                // whose $_self cannot be resolved.
                if (err) {
                    done();
                    return;
                }
                runScript();
            });
        } else {
            runScript();
        }
    };
}

/**
 * Classify a socket error into a fixed category for telemetry. Looks at
 * `err.code`, then at the inner errors of an `AggregateError` (Node's
 * connect to "localhost" fails with one when both IPv4 and IPv6 fail).
 *
 * @param {(Error & {code?: string, errors?: Array<{code?: string}>})|null} err
 * @returns {"refused"|"reset"|"timeout"|"other"}
 */
function connection_error_category(err) {
    let code = err && err.code;
    if (!code && err && Array.isArray(err.errors)) {
        const inner = err.errors.find((e) => e && e.code);
        code = inner && inner.code;
    }
    if (code === "ECONNREFUSED") return "refused";
    if (code === "ECONNRESET" || code === "ECONNABORTED") return "reset";
    if (code === "ETIMEDOUT") return "timeout";
    return "other";
}

/**
 * Parse Adams' reply to a `cmd` request ("cmd: <int>").
 *
 * @param {string} reply
 * @returns {string} the integer as a string, or "unparsed"
 */
function adams_reply_code(reply) {
    const m = /^\s*cmd:\s*(-?\d+)/.exec(reply);
    return m ? m[1] : "unparsed";
}

/**
 * Returns the command to send to Adams View and the text to send.
 *
 * @param {vscode.TextEditor} editor
 * @param {string} text
 * @param {Boolean} entire_file
 * @returns {Object}
 */
function getAviewCommand(editor, text, entire_file, reporter = null) {
    const timer = start_timer();
    let cmd;
    if (editor.document.languageId == "adams_cmd") {
        // If the current file is an Adams command file, do some formatting
        text = format_adams_cmd(text, editor.document.getText(), get_sub_lib_name());
        let temp_file = temp.openSync({ suffix: ".cmd" });
        fs.writeSync(temp_file.fd, text);
        fs.closeSync(temp_file.fd);
        cmd = `file command read file_name = "${temp_file.path}"`;
        timer.ok(reporter, entire_file ? "run_file" : "run_selection", {
            language: "adams_cmd",
            has_self_substitution: String(text.includes("$_self")),
        });
    } else if (editor.document.languageId == "python" && entire_file) {
        // If the current file is a Python file
        // Get the current file name
        let file = vscode.window.activeTextEditor.document.fileName;
        cmd = `file python read file_name = "${file}"`;
        timer.ok(reporter, "run_file", { language: "python" });
    } else if (editor.document.languageId == "python") {
        // If the current file is a Python file, do some formatting
        let temp_file = temp.openSync({ suffix: ".py" });
        fs.writeSync(temp_file.fd, text);
        fs.closeSync(temp_file.fd);
        cmd = `file python read file_name = "${temp_file.path}"`;
        timer.ok(reporter, "run_selection", { language: "python" });
    }
    return cmd;
}

/**
 * Sends the given command to Adams View and handles the response.
 *
 * Runs the command with the run timeout (`msc-adams.aviewRunTimeoutSeconds`):
 * Adams answers only after it has finished running the command. `done` is
 * called exactly once, whatever happens.
 *
 * @param {vscode.OutputChannel} output_channel
 * @param {string} cmd
 * @param {function} done
 * @param {object} reporter
 * @param {{language?: string, mode?: string}} [info] telemetry context only
 * @returns {void}
 */
function sendAviewCommands(output_channel, cmd, done, reporter = null, info = {}) {
    const timer = start_timer();
    const props = {
        language: info.language === "python" ? "python" : "adams_cmd",
        mode: info.mode === "file" ? "file" : "selection",
    };
    output_channel.appendLine(`Sending command to Adams View: ${cmd}`);
    send_cmd(cmd, {}, function (err, reply) {
        output_channel.appendLine("Connection closed");
        if (err) {
            output_channel.appendLine("Error sending command to Adams View\n" + err.toString());
            if (err.code === "ETIMEDOUT") {
                // The command may still be running. Its temporary file is left
                // in place (it is removed when VS Code exits).
                vscode.window.showErrorMessage(
                    `Adams View did not reply to the command within ${getTimeoutMs(true) / 1000} s. ` +
                        "It may still be running. You can raise msc-adams.aviewRunTimeoutSeconds " +
                        "for long-running scripts, or set it to 0 to wait indefinitely.",
                );
            } else {
                temp.cleanupSync();
                show_no_connection_error();
            }
            const category = connection_error_category(err);
            timer.fail(reporter, "sendAviewCommands", category, {
                ...props,
                error_type: "connection",
                error_message: err.toString(),
            });
            send_event(
                reporter,
                "run_result",
                { ...props, outcome: "connection_failed", error_category: category },
                { duration_ms: timer.elapsed_ms() },
            );
            done();
            return;
        }

        // If the reply is not "cmd: 0" print an error message
        if (reply !== "cmd: 0") {
            console.error("Unexpected response from Adams View: " + reply);
            vscode.window.showErrorMessage(
                `The following command could not be run in Adams View: ${cmd}`,
            );
            // Only the parsed integer is sent, never the reply text or the command.
            const code = adams_reply_code(String(reply));
            timer.fail(reporter, "sendAviewCommands", "adams_rejected", {
                ...props,
                error_type: "adams_rejected",
                adams_reply_code: code,
            });
            send_event(
                reporter,
                "run_result",
                { ...props, outcome: "adams_rejected", adams_reply_code: code },
                { duration_ms: timer.elapsed_ms() },
            );
        } else {
            timer.ok(reporter, "run_result", props);
        }
        // Delete the temporary file
        temp.cleanupSync();
        done();
    });
}

/**
 * Formats the given text as an Adams command and sends it to Adams View.
 *
 * @param {string} selected_text
 * @param {string} full_text
 * @param {string} lib_name
 */
function format_adams_cmd(selected_text, full_text, lib_name) {
    // Check the substitution value from the settings (msc-adams.runSelection.replaceSelf)
    // and replace all instances of '$_self' with the appropriate value
    let replace_self = lib_name;

    // Replace all instances of '$_self' with '.mdi'
    selected_text = selected_text.replace(/\$_self/g, () => replace_self);

    // Check if parameter substitution is enabled
    if (vscode.workspace.getConfiguration("msc-adams").get("runInAdams.substituteParams") == true) {
        // Replace all parameter references with the values from their parameter definitions
        // First, get all parameter definitions, or an empty array if there are none
        let defs = full_text.match(/^(?:!)[ \t]*(\$[a-zA-Z0-9_]*)(:.*$)?/gm) || [];

        // Then, get all parameter references
        let refs = selected_text.match(/\$('?)([A-Za-z][A-Za-z0-9_]*)\1/g) || [];

        // Make a set to store parameter references that have no definition
        let no_def = [];

        // Make a set to store parameter references that have no default value in the definition
        let no_default = [];

        // Loop over the parameter references
        for (let ref of refs) {
            // Loop over the parameter definitions
            let found = false;
            for (let def of defs) {
                // Read the name right after the '!' only (never from inside the default).
                // A definition with an invalid name (!$1p, !$) is skipped.
                const def_name = def.match(/^![ \t]*\$('?)([A-Za-z][A-Za-z0-9_]*)\1(?![A-Za-z0-9_])/);
                if (!def_name) continue;

                // If the parameter name matches the parameter definition
                if ("$" + def_name[2] == ref.replace(/'/g, "")) {
                    // If the parameter definition has a default value
                    if (def.match(/.+:d=([^:]*).*/i)) {
                        // Get the default value
                        let val = def
                            .match(/.+?:d=([^:]*).*/i)[1]
                            .trim()
                            .replace(/"/g, "")
                            .replace(/'/g, "");

                        // Replace the parameter reference with the default value
                        selected_text = selected_text.replace(ref, () => val);
                    } else {
                        // If there is no default value, add the parameter reference to the list
                        no_default.push(ref);
                    }

                    // Set found to true and break out of the loop
                    found = true;
                    break;
                }
            }

            // If the parameter reference was not found, add it to the list
            if (!found) no_def.push(ref);
        }

        // If there are any parameter references that have no definition or default value,
        // show an error message
        if (no_def.length > 0 || no_default.length > 0) {
            let msg =
                "When running a selection of a parameterized macro, any parameter references " +
                "in the selection must be defined with default values within the macro.The " +
                "following parameter references have no definition or no default value: \n";
            for (let ref of no_def) msg += ref + " (no definition)\n";
            for (let ref of no_default) msg += ref + " (no default value)\n";
            vscode.window.showErrorMessage(msg);
        }
    }
    return selected_text;
}

/**
 * Makes sure the library `$_self` is replaced with exists in Adams View.
 *
 * `done(err)`: `err` is set when the library could not be confirmed or created
 * (the user has been told why); the caller must not run anything that needs it.
 * Called exactly once.
 *
 * @param {function} done
 */
function createLibIfNotExist(done) {
    const sub_lib_name = get_sub_lib_name();
    checkIfLibExists(function (exists, err) {
        if (err) {
            show_no_connection_error();
            done(err);
        } else if (exists) {
            done();
        } else {
            createLibrary(sub_lib_name, done);
        }
    });
}

/**
 * `done(exists)`, or `done(undefined, err)` when Adams could not be asked
 * (refused connection, timeout, early close). Called exactly once.
 *
 * @param {function} done
 */
function checkIfLibExists(done) {
    const sub_lib_name = get_sub_lib_name();
    evaluate_exp(
        `db_exists("${sub_lib_name}")`,
        (msg) => console.error(`Error checking for ${sub_lib_name}: ` + msg),
        function (data, err) {
            if (err) {
                done(undefined, err);
            } else {
                done(Boolean(parseInt(data)));
            }
        },
    );
}

/**
 * `done()` when the library exists afterwards, `done(err)` otherwise (the user
 * has been told why). Called exactly once.
 *
 * @param {string} name
 * @param {function} done
 */
function createLibrary(name, done) {
    send_cmd(`library create library=${name}`, { timeout_ms: getTimeoutMs(false) }, function (err, reply) {
        if (err) {
            console.error("Error creating library: " + err.toString());
            vscode.window.showErrorMessage("Error creating library: " + err.toString());
            done(err);
        } else if (reply !== "cmd: 0") {
            console.error("Unexpected response from Adams View: " + reply);
            vscode.window.showErrorMessage(
                "Unable to create a temporary library for " + "storing references to $_self",
            );
            done(new Error("Adams View rejected 'library create': " + reply));
        } else {
            console.log(`Created a temporary library for storing references to $_self: ${name}`);
            done();
        }
    });
}

exports.run_selection = run_selection;
exports.createLibIfNotExist = createLibIfNotExist;
exports.get_sub_lib_name = get_sub_lib_name;
exports.sendAviewCommands = sendAviewCommands;
exports.format_adams_cmd = format_adams_cmd;
exports.connection_error_category = connection_error_category;
exports.adams_reply_code = adams_reply_code;
