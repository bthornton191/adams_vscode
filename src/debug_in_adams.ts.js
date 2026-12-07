const child_process = require("child_process");
const { start_timer, send_event } = require("./telemetry_events.ts.js");

/**
 * Parse the output of `tasklist /fi "imagename eq aview.exe" /fo csv /nh /v` (Windows).
 * Each line is `"aview.exe","<pid>",...,"<window title>"`. Lines without commas (e.g. the
 * "INFO: No tasks are running..." message) are ignored.
 * @param {string} text
 * @returns {{pid: string, title: string}[]}
 */
function parse_tasklist_csv(text) {
    const result = [];
    for (const line of String(text).split("\r\n")) {
        const fields = line.split(",");
        if (fields.length > 1) {
            result.push({
                pid: fields[1].replace(/"/g, ""),
                title: fields[fields.length - 1].replace(/"/g, ""),
            });
        }
    }
    return result;
}

/**
 * Parse the output of `ps -eo pid=,args=` (Linux/macOS). A process is an aview process if the
 * basename of argv[0] is `aview` or `aview.exe` (the Linux binary is
 * `<install>/aview/linux64/aview.exe`). Wrappers such as `mdi`, `aviewcom` or `grep aview` do not
 * match. The title is argv[0] (the install path), which is what the version is parsed from.
 * Install paths containing whitespace are not supported (argv[0] is split on whitespace).
 * @param {string} text
 * @returns {{pid: string, title: string}[]}
 */
function parse_ps_output(text) {
    const result = [];
    for (const line of String(text).split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(\S+)/);
        if (!m) {
            continue;
        }
        const basename = m[2].split("/").pop();
        if (/^aview(\.exe)?$/.test(basename)) {
            result.push({ pid: m[1], title: m[2] });
        }
    }
    return result;
}

/**
 * List running aview processes.
 * @param {string} platform - `process.platform` value
 * @param {(cmd: string) => (string|Buffer)} exec - runs a command and returns its stdout;
 *   defaults to `child_process.execSync`. May throw.
 * @returns {{pid: string, title: string}[]}
 */
function list_aview_processes(platform, exec = (cmd) => child_process.execSync(cmd)) {
    if (platform === "win32") {
        return parse_tasklist_csv(
            exec('tasklist /fi "imagename eq aview.exe" /fo csv /nh /v').toString(),
        );
    }
    return parse_ps_output(exec("ps -eo pid=,args=").toString());
}

/**
 * Extract the aview major version (e.g. 2023) from a process title. Returns 0 if not found.
 * Windows: first number in the window title (unchanged behavior). Linux/macOS: the title is an
 * install path, so prefer a 4-digit year (`.../2023_4_1/...`) over any earlier number in it.
 * @param {string} title
 * @param {string} platform
 * @returns {number}
 */
function parse_aview_version(title, platform) {
    if (platform !== "win32") {
        const year = title.match(/(?<!\d)(20\d{2})(?!\d)/);
        if (year) {
            return parseInt(year[1]);
        }
    }
    const match = title.match(/\d+(?=(?:\.\d+)*)/);
    return match ? parseInt(match[0]) : 0;
}

function debug_in_adams(output_channel, reporter = null, done = () => {}) {
    return async () => {
        const vscode = require("vscode");
        const timer = start_timer();
        // Search running processes for aview.exe. If there are multiple, ask the user to select one and store the process id in a variable.
        /** @type {number|string} 0 until a process is chosen; the pid is a string once chosen. */
        let aview_pid = 0;
        let aview_pids = [];
        let aview_ptitles = [];
        let select_list = [];
        let aview_ptitle = "";

        // List the running aview processes (platform specific; see list_aview_processes)
        let processes = [];
        try {
            processes = list_aview_processes(process.platform);
        } catch (err) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Error listing processes: ${err.message}`,
            );
            timer.fail(reporter, "aview_process_list_failed", "process_list_failed", {
                error_message: err.message,
                platform: process.platform,
            });
            return;
        }
        for (const aview_process of processes) {
            aview_pids.push(aview_process.pid);
            aview_ptitles.push(aview_process.title);
            select_list.push({
                label: aview_process.title,
                description: aview_process.pid,
            });
        }

        // If there are no running processes, show an error message
        if (aview_pids.length == 0) {
            vscode.window.showErrorMessage("No aview Processes Found!");
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: No aview Processes Found!`,
            );
            // Stays a usage event (it was one before); not an exception.
            send_event(
                reporter,
                "aview_no_processes_found",
                { outcome: "fail", error_category: "no_aview_process" },
                { duration_ms: timer.elapsed_ms() },
            );
            return;
        }

        // If there are more than one running processes, ask the user to select one
        if (aview_pids.length > 1) {
            let selection = await vscode.window.showQuickPick(select_list, {
                placeHolder: "Select aview Process to Debug",
            });
            if (selection) {
                aview_pid = aview_pids[select_list.indexOf(selection)];
                aview_ptitle = aview_ptitles[select_list.indexOf(selection)];
            } else {
                return;
            }
        } else if (aview_pids.length == 1) {
            aview_pid = aview_pids[0];
            aview_ptitle = aview_ptitles[0];
        }

        // Get the aview version from aview_ptitle (Windows: window title; Linux: install path)
        let aview_version = parse_aview_version(aview_ptitle, process.platform);
        if (!aview_version) {
            console.log(`Could not find aview version in ${aview_ptitle}`);
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Could not find aview version in process title ${aview_ptitle}. Skipping version check.`,
            );
        }

        // If the version is 2023 or newer, warn the user and ask if they want to continue
        if (
            aview_version >= 2023 &&
            vscode.workspace.getConfiguration("msc-adams").get("showDebuggerWarning") == true
        ) {
            vscode.window
                .showInformationMessage(
                    "You may need to import the threading module before attaching the debugger. [More Info](https://github.com/bthornton191/adams_vscode/issues/6#issuecomment-2192053891)",
                    "Don't show this message again.",
                )
                .then((selection) => {
                    if (selection === "Don't show this message again.") {
                        vscode.workspace
                            .getConfiguration("msc-adams")
                            .update(
                                "showDebuggerWarning",
                                false,
                                vscode.ConfigurationTarget.Global,
                            );
                    }
                });
        }

        // Log the process
        console.log(
            `Attaching Python Debugger to aview.exe Process: ${aview_ptitle} (${aview_pid})`,
        );
        output_channel.appendLine(
            `[${new Date().toLocaleTimeString()}]: Attaching Python Debugger to aview.exe Process: ${aview_ptitle} (${aview_pid})`,
        );
        send_event(
            reporter,
            "aview_debugger_attaching",
            { aview_version: String(aview_version), outcome: "ok" },
            { duration_ms: timer.elapsed_ms() },
        );

        // Attach python debugger to selected process
        try {
            await vscode.debug.startDebugging(
                undefined,
                Object.assign(
                    {},
                    {
                        name: "Attach to aview.exe",
                        type: "python",
                        request: "attach",
                        processId: aview_pid,
                    },
                    vscode.workspace.getConfiguration("msc-adams").get("debugOptions"),
                ),
            );
        } catch (err) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Failed to attach debugger: ${err.message}`,
            );
            timer.fail(reporter, "debugger_attach_failed", "attach_failed", {
                error_message: err.message,
                aview_version: String(aview_version),
            });
            return;
        }

        vscode.window.showInformationMessage(
            "The debugger has been attached. Set a breakpoint, then run the python script in Adams",
        );

        timer.ok(reporter, "aview_debugger_attached", {
            aview_version: String(aview_version),
        });

        done();
    };
}
exports.debug_in_adams = debug_in_adams;
exports.list_aview_processes = list_aview_processes;
exports.parse_tasklist_csv = parse_tasklist_csv;
exports.parse_ps_output = parse_ps_output;
exports.parse_aview_version = parse_aview_version;
