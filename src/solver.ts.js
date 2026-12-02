const path = require("path");
const fs = require("fs");
const { getAdamsTerminalOptions } = require("./open_adams_terminal.ts.js");

/**
 * Validate that the Adams launch command (mdi.bat) exists.
 * Shows an error with "Open Settings" action if not found.
 *
 * @returns {string|null}  The mdi.bat path, or null if invalid.
 */
function validateMdiBat() {
    var vscode = require("vscode");
    var mdiBat = vscode.workspace.getConfiguration("msc-adams").get("adamsLaunchCommand");

    if (!mdiBat || !fs.existsSync(mdiBat)) {
        vscode.window
            .showErrorMessage("Adams launch command not found!", "Open Settings")
            .then(function (selection) {
                if (selection === "Open Settings") {
                    vscode.commands.executeCommand(
                        "workbench.action.openSettings",
                        "msc-adams.adamsLaunchCommand",
                    );
                }
            });
        return null;
    }
    return mdiBat;
}

/**
 * Discover the user subroutine DLL to debug in a directory.
 *
 * Adams triggers its debug-launch path only when a <name>.pdb sits beside the
 * <name>.dll (see Adams source menu.f). We therefore look for .dll files that
 * have a matching .pdb (i.e. built with debug info).
 *
 * @param {string} dir  Directory to scan (typically the .acf directory)
 * @returns {string[]}  Absolute paths to .dll files that have a sibling .pdb
 */
function findDebugUserDlls(dir) {
    var results = [];
    var entries;
    try {
        entries = fs.readdirSync(dir);
    } catch (err) {
        return results;
    }
    // Build a lower-cased set of stems that have a .pdb, so matching is
    // case-insensitive (Windows filesystem).
    var pdbStems = {};
    for (var i = 0; i < entries.length; i++) {
        var ext = path.extname(entries[i]).toLowerCase();
        if (ext === ".pdb") {
            pdbStems[path.basename(entries[i], path.extname(entries[i])).toLowerCase()] = true;
        }
    }
    for (var j = 0; j < entries.length; j++) {
        var e = entries[j];
        if (path.extname(e).toLowerCase() === ".dll") {
            var stem = path.basename(e, path.extname(e)).toLowerCase();
            if (pdbStems[stem]) {
                results.push(path.join(dir, e));
            }
        }
    }
    return results;
}

/**
 * Parse the shim handshake file. The shim writes simple KEY=VALUE lines, one
 * per line. Returns a plain object of the parsed values.
 *
 * @param {string} text  Raw handshake file contents
 * @returns {{status?: string, pid?: number, solver?: string}}
 */
function parseHandshake(text) {
    var result = {};
    var lines = String(text).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var eq = line.indexOf("=");
        if (eq <= 0) continue;
        var key = line.slice(0, eq).trim().toLowerCase();
        var value = line.slice(eq + 1).trim();
        if (key === "pid") {
            var pid = parseInt(value, 10);
            if (!isNaN(pid)) result.pid = pid;
        } else if (key === "status") {
            result.status = value;
        } else if (key === "solver") {
            result.solver = value;
        }
    }
    return result;
}

/**
 * Generate the debugger shim as a `devenv.bat` inside shimDir.
 *
 * Adams' ru-user debug path (when a .pdb exists beside the user .dll) emits a
 * launch line of the form:  %MSDEV_EXE% "<install>\solver\win64\solver.exe"
 * where MSDEV_EXE is HARDCODED to `devenv` by mdi.bat (it does
 * `set MSDEV_EXE=devenv` unconditionally, so overriding it via the environment
 * does NOT work). The `devenv` command is bare (no path), so it resolves via
 * the normal command search — and a directory prepended to PATH beats the
 * Windows App Paths entry for the real Visual Studio devenv.exe. We therefore
 * name this shim `devenv.bat` and prepend its directory to PATH so Adams'
 * `devenv "solver.exe"` invocation runs OUR shim instead of Visual Studio.
 *
 * The shim starts solver.exe WITH the -pause flag (which halts the solver on
 * stdin before the simulation runs — a race-free window in which to attach a
 * debugger), records the solver PID to a handshake file, and blocks until the
 * solver exits. Because the shim runs inside the fully set-up Adams environment
 * (PATH/license/memory model resolved by mdi.bat + run_mdi.py), solver.exe has
 * everything it needs.
 *
 * @param {string} shimDir         Directory to write devenv.bat into (also the
 *                                 directory to prepend to PATH)
 * @param {string} handshakePath   Absolute path of the handshake file the shim writes
 * @returns {string}               Absolute path to the generated devenv.bat
 */
function generateSolverDebugShim(shimDir, handshakePath) {
    // %~1 is the quoted path to solver.exe passed by Adams' `devenv "..."`.
    // We append -pause so the solver halts before simulating.
    //
    // PowerShell Start-Process -PassThru gives us the PID; -NoNewWindow keeps
    // it attached to this console so its -pause getchar() reads the terminal's
    // stdin (which the extension drives with ENTER after attaching). We then
    // Wait-Process so the shim (and the adamsctl chain) stays alive until the
    // solver finishes.
    var lines = [
        "@echo off",
        "setlocal",
        'set "SOLVER_EXE=%~1"',
        'set "HANDSHAKE=' + handshakePath + '"',
        "powershell -NoProfile -ExecutionPolicy Bypass -Command " +
            '"' +
            "$ErrorActionPreference='Stop';" +
            "$p = Start-Process -FilePath $env:SOLVER_EXE -ArgumentList '-pause' -NoNewWindow -PassThru;" +
            "Set-Content -LiteralPath $env:HANDSHAKE -Value ('status=launched' + [Environment]::NewLine + 'pid=' + $p.Id + [Environment]::NewLine + 'solver=' + $env:SOLVER_EXE);" +
            "Wait-Process -Id $p.Id" +
            '"',
        "endlocal",
    ];
    if (!fs.existsSync(shimDir)) {
        fs.mkdirSync(shimDir, { recursive: true });
    }
    var shimPath = path.join(shimDir, "devenv.bat");
    fs.writeFileSync(shimPath, lines.join("\r\n"), "utf8");
    return shimPath;
}

/**
 * Factory that returns the command handler for "Run in Adams Solver".
 *
 * Right-click an .acf file in the explorer -> runs `mdi.bat ru-s <acf>`
 * in a visible Adams terminal.
 *
 * @param {object} context         VS Code ExtensionContext
 * @param {object} output_channel  VS Code OutputChannel
 * @param {object|null} reporter   Telemetry reporter (optional)
 * @returns {(...args: any[]) => any}  Command handler receiving a URI
 */
function run_solver(context, output_channel, reporter) {
    if (reporter === undefined) reporter = null;

    return function (uri) {
        var vscode = require("vscode");
        if (process.platform !== "win32") {
            vscode.window.showWarningMessage(
                "Run in Adams Solver is only available on Windows.",
            );
            return;
        }

        var mdiBat = validateMdiBat();
        if (!mdiBat) {
            if (reporter) {
                reporter.sendTelemetryErrorEvent("run_solver", {
                    error_type: "config_missing",
                });
            }
            return;
        }

        var acfDir = path.dirname(uri.fsPath);
        var acfBase = path.basename(uri.fsPath);

        output_channel.appendLine(
            "[" +
                new Date().toLocaleTimeString() +
                "]: Running solver: " +
                mdiBat +
                " ru-s " +
                acfBase,
        );
        if (reporter) reporter.sendTelemetryEvent("run_solver");

        try {
            var opts = getAdamsTerminalOptions(context);
            opts.cwd = acfDir;
            opts.name = "Adams Solver";
            var terminal = vscode.window.createTerminal(opts);
            terminal.show();
            terminal.sendText('"' + mdiBat + '" ru-s ' + acfBase, true);
        } catch (error) {
            output_channel.appendLine(
                "[" + new Date().toLocaleTimeString() + "]: error: " + error.message,
            );
            if (reporter) {
                reporter.sendTelemetryErrorEvent("run_solver", {
                    error_type: "terminal_error",
                    error_message: error.message,
                });
            }
        }
    };
}

/**
 * Poll for the shim handshake file to report a launched, paused solver.
 * Resolves with the parsed handshake ({pid, solver}) or rejects on timeout.
 *
 * @param {string} handshakePath  Path the shim writes
 * @param {number} [timeoutMs]    Max wait (default 120s — the mdi launcher chain
 *                                is slow to cold-start)
 * @param {number} [intervalMs]   Poll interval (default 500ms)
 * @returns {Promise<{status?: string, pid?: number, solver?: string}>}
 */
function waitForHandshake(handshakePath, timeoutMs, intervalMs) {
    if (timeoutMs === undefined) timeoutMs = 120000;
    if (intervalMs === undefined) intervalMs = 500;

    return new Promise(function (resolve, reject) {
        var elapsed = 0;
        var timer = setInterval(function () {
            elapsed += intervalMs;
            var hs = null;
            try {
                if (fs.existsSync(handshakePath)) {
                    hs = parseHandshake(fs.readFileSync(handshakePath, "utf8"));
                }
            } catch (err) {
                // File may be mid-write; ignore and retry.
            }
            if (hs && hs.status === "launched" && hs.pid) {
                clearInterval(timer);
                resolve(hs);
            } else if (elapsed >= timeoutMs) {
                clearInterval(timer);
                reject(new Error("Timed out waiting for the Adams solver to start"));
            }
        }, intervalMs);
    });
}

/**
 * Factory that returns the command handler for "Debug in Adams Solver".
 *
 * Right-click an .acf file in the explorer -> launches the solver through
 * Adams' own ru-user debug path (which sets up the full Adams environment) in
 * a hidden terminal. Adams' debug launch runs a bare `devenv "solver.exe"`
 * (MSDEV_EXE is hardcoded to `devenv` by mdi.bat and cannot be overridden via
 * the environment), so we intercept it by prepending a generated devenv.bat
 * shim directory to PATH. The shim starts solver.exe with -pause (halting it
 * before the simulation runs), the extension attaches the cppvsdbg debugger to
 * the paused process, then releases it. Because the solver is paused, the
 * attach is race-free.
 *
 * Requires a debug-built user DLL (a <name>.pdb beside <name>.dll), which is
 * what triggers Adams' debug-launch path.
 *
 * @param {object} context         VS Code ExtensionContext
 * @param {object} output_channel  VS Code OutputChannel
 * @param {object|null} reporter   Telemetry reporter (optional)
 * @returns {(...args: any[]) => any}  Async command handler receiving a URI
 */
function debug_solver(context, output_channel, reporter) {
    if (reporter === undefined) reporter = null;

    return async function (uri) {
        var vscode = require("vscode");

        function log(msg) {
            output_channel.appendLine("[" + new Date().toLocaleTimeString() + "]: " + msg);
        }

        if (process.platform !== "win32") {
            vscode.window.showWarningMessage(
                "Debug in Adams Solver is only available on Windows.",
            );
            return;
        }

        var mdiBat = validateMdiBat();
        if (!mdiBat) {
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "config_missing",
                });
            }
            return;
        }

        // Check that ms-vscode.cpptools is installed (provides cppvsdbg).
        var cpptoolsExt = vscode.extensions.getExtension("ms-vscode.cpptools");
        if (!cpptoolsExt) {
            vscode.window
                .showErrorMessage(
                    "The C/C++ extension (ms-vscode.cpptools) is required for solver debugging.",
                    "Install",
                )
                .then(function (selection) {
                    if (selection === "Install") {
                        vscode.commands.executeCommand(
                            "workbench.extensions.installExtension",
                            "ms-vscode.cpptools",
                        );
                    }
                });
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "cpptools_missing",
                });
            }
            return;
        }

        var acfDir = path.dirname(uri.fsPath);
        var acfBase = path.basename(uri.fsPath);

        // Adams cannot handle .acf paths containing ! or & (documented
        // restriction). Warn early rather than fail cryptically.
        if (/[!&]/.test(acfDir)) {
            vscode.window.showErrorMessage(
                "The Adams solver cannot run from a directory whose path contains " +
                    "'!' or '&'. Please move the model to a different directory.",
            );
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "bad_path",
                });
            }
            return;
        }

        // Resolve the user subroutine DLL (must have a sibling .pdb so Adams
        // takes its debug-launch path). Allow an explicit override via setting.
        var configuredLib = vscode.workspace
            .getConfiguration("msc-adams")
            .get("solver.userLib");
        var userDll;
        if (configuredLib) {
            if (!fs.existsSync(configuredLib)) {
                vscode.window.showErrorMessage(
                    "Configured solver user library not found: " + configuredLib,
                );
                if (reporter) {
                    reporter.sendTelemetryErrorEvent("debug_solver", {
                        error_type: "userlib_missing",
                    });
                }
                return;
            }
            userDll = configuredLib;
        } else {
            var candidates = findDebugUserDlls(acfDir);
            if (candidates.length === 0) {
                vscode.window.showErrorMessage(
                    "No debug-built user library found next to the .acf. Build your " +
                        "subroutine DLL with debug info (a matching .pdb must sit beside " +
                        "the .dll), or set 'msc-adams.solver.userLib'.",
                );
                if (reporter) {
                    reporter.sendTelemetryErrorEvent("debug_solver", {
                        error_type: "no_debug_dll",
                    });
                }
                return;
            } else if (candidates.length === 1) {
                userDll = candidates[0];
            } else {
                var pick = await vscode.window.showQuickPick(
                    candidates.map(function (c) {
                        return { label: path.basename(c), description: c };
                    }),
                    { placeHolder: "Select the user library (.dll) to debug" },
                );
                if (!pick) return;
                userDll = pick.description;
            }
        }

        // Generate the debugger shim (a devenv.bat) in a unique per-session
        // directory, plus a unique handshake file.
        var storageDir = context.globalStorageUri.fsPath;
        try {
            if (!fs.existsSync(storageDir)) {
                fs.mkdirSync(storageDir, { recursive: true });
            }
        } catch (err) {
            log("Failed to create storage directory: " + err.message);
        }
        // Sweep stale shim dirs / handshake files from previous sessions so they
        // don't accumulate in globalStorage over time.
        try {
            var existing = fs.readdirSync(storageDir);
            for (var s = 0; s < existing.length; s++) {
                if (/^solver_debug_(shimdir|handshake)_/.test(existing[s])) {
                    try {
                        fs.rmSync(path.join(storageDir, existing[s]), {
                            recursive: true,
                            force: true,
                        });
                    } catch (e) {
                        /* file may be in use; ignore */
                    }
                }
            }
        } catch (err) {
            /* storageDir may not exist yet; ignore */
        }

        var nonce = String(Date.now()) + "_" + String(Math.floor(Math.random() * 1e6));
        var handshakePath = path.join(storageDir, "solver_debug_handshake_" + nonce + ".txt");
        var shimDir = path.join(storageDir, "solver_debug_shimdir_" + nonce);

        try {
            generateSolverDebugShim(shimDir, handshakePath);
        } catch (err) {
            log("Failed to write solver debug shim: " + err.message);
            vscode.window.showErrorMessage(
                "Failed to prepare solver debug launcher: " + err.message,
            );
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "shim_write_failed",
                    error_message: err.message,
                });
            }
            return;
        }

        log("Debug solver: launching via ru-user with devenv shim on PATH...");
        log("User DLL: " + userDll);

        // Launch the Adams ru-user debug path in a hidden terminal. Adams
        // hardcodes MSDEV_EXE=devenv (unoverridable via env), and its debug
        // launch runs a bare `devenv "solver.exe"`. We intercept that by
        // PREPENDING our shim directory (containing devenv.bat) to PATH so our
        // devenv wins over the real Visual Studio (a PATH entry beats the App
        // Paths registry entry for a bare command).
        //
        // Do NOT set MSC_ADAMS_LIBPATH — that would make Adams take the
        // copy-and-run branch that skips the %MSDEV_EXE% debugger prefix
        // entirely (see Adams source menu.f).
        var terminal;
        try {
            var opts = getAdamsTerminalOptions(context);
            opts.cwd = acfDir;
            opts.name = "Adams Solver (Debug)";
            terminal = vscode.window.createTerminal(
                Object.assign({}, opts, { hideFromUser: true }),
            );
            // Prepend our shim directory to PATH IN THE SHELL ITSELF (via a set
            // command) rather than relying on createTerminal({env}) — that is
            // more reliable and guarantees the prepend is present in the exact
            // cmd session that runs mdi.bat and its run_mdi.py -> devenv chain,
            // so Adams' bare `devenv "solver.exe"` resolves to our devenv.bat.
            terminal.sendText('set "PATH=' + shimDir + ';%PATH%"', true);
            // Pass the full DLL path (not just the basename) so a user library
            // configured via msc-adams.solver.userLib that lives outside the
            // .acf directory is still found. The acf is referenced by basename
            // because cwd is the acf directory.
            terminal.sendText(
                '"' + mdiBat + '" ru-user "' + userDll + '" "' + acfBase + '"',
                true,
            );
        } catch (error) {
            log("error: " + error.message);
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "terminal_error",
                    error_message: error.message,
                });
            }
            return;
        }

        // Wait for the shim to report a launched, paused solver.
        log("Waiting for the solver to start (paused)...");
        var hs;
        try {
            hs = await waitForHandshake(handshakePath);
        } catch (err) {
            log(err.message);
            vscode.window.showErrorMessage(
                "Could not start the Adams solver for debugging. The solver may " +
                    "have failed to start \u2014 check the Adams terminal for errors.",
            );
            if (terminal) terminal.show();
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "handshake_timeout",
                });
            }
            return;
        }

        log("Solver started and paused (PID " + hs.pid + "). Attaching debugger...");
        if (reporter) reporter.sendTelemetryEvent("debug_solver");

        // Attach the C/C++ debugger to the paused solver process.
        try {
            await vscode.debug.startDebugging(undefined, {
                name: "Adams Solver",
                type: "cppvsdbg",
                request: "attach",
                processId: String(hs.pid),
            });
        } catch (err) {
            log("Failed to attach debugger: " + err.message);
            if (terminal) terminal.show();
            if (reporter) {
                reporter.sendTelemetryErrorEvent("debug_solver", {
                    error_type: "attach_failed",
                    error_message: err.message,
                });
            }
            return;
        }

        // Clean up the generated shim dir + handshake file once the hidden
        // terminal closes (i.e. the ru-user chain has finished). Keyed to the
        // terminal so files aren't removed while still in use.
        var cleanup = function () {
            try {
                fs.rmSync(shimDir, { recursive: true, force: true });
            } catch (e) {
                /* may still be in use; the next-session sweep will catch it */
            }
            try {
                if (fs.existsSync(handshakePath)) fs.unlinkSync(handshakePath);
            } catch (e) {
                /* ignore */
            }
        };
        try {
            var closeSub = vscode.window.onDidCloseTerminal(function (closed) {
                if (closed === terminal) {
                    cleanup();
                    if (closeSub) closeSub.dispose();
                }
            });
        } catch (e) {
            /* onDidCloseTerminal always exists in the host; ignore in stubs */
        }

        // Release the -pause hold by sending ENTER to the solver's stdin (the
        // hidden terminal). We must not resume until the debug session is
        // actually active AND breakpoints have had time to bind, otherwise a
        // fast solver run can blow past breakpoints before they are set. Wait
        // for onDidStartDebugSession (then a short settle delay), with a
        // fixed-timer fallback in case the event was already delivered.
        var released = false;
        var fallbackTimer = null;
        var release = function () {
            if (released) return;
            released = true;
            if (fallbackTimer) {
                clearTimeout(fallbackTimer);
                fallbackTimer = null;
            }
            try {
                if (terminal) terminal.sendText("", true);
                log("Released solver pause; run resuming under the debugger.");
            } catch (err) {
                log("Failed to release solver pause: " + err.message);
            }
        };
        try {
            var startSub = vscode.debug.onDidStartDebugSession(function (session) {
                if (session && session.name === "Adams Solver") {
                    // Give cppvsdbg a moment to bind breakpoints, then resume.
                    setTimeout(release, 1500);
                    if (startSub) startSub.dispose();
                }
            });
        } catch (e) {
            /* onDidStartDebugSession exists in the host; ignore in stubs */
        }
        // Fallback: if the session-start event never fires (e.g. it fired
        // before we subscribed), release after a longer safety delay.
        fallbackTimer = setTimeout(release, 4000);

        vscode.window.showInformationMessage(
            "Debugger attached to Adams Solver (PID " +
                hs.pid +
                "). Breakpoints in your subroutine source will now be hit.",
        );
    };
}

exports.run_solver = run_solver;
exports.debug_solver = debug_solver;
exports.findDebugUserDlls = findDebugUserDlls;
exports.parseHandshake = parseHandshake;
exports.generateSolverDebugShim = generateSolverDebugShim;
exports.waitForHandshake = waitForHandshake;
