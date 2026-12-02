/**
 * debug_in_adams (src/debug_in_adams.ts.js): the command handler, driven with
 * stubbed process listing and stubbed vscode APIs. No Adams, no debugger.
 *
 * Covers the version check (title -> version, the >= 2023 threading warning,
 * the "don't show again" action, the showDebuggerWarning setting), process
 * selection and the failure paths. The parsers themselves are covered in
 * debug_in_adams_process_list.test.js.
 *
 * Process listing is stubbed through child_process.execSync (the module looks
 * it up at call time); the output is built for the platform the test host runs
 * on, since debug_in_adams passes process.platform.
 */
const assert = require("assert");
const child_process = require("child_process");
const vscode = require("vscode");
const { debug_in_adams } = require("../src/debug_in_adams.ts.js");

const WARNING_PREFIX = "You may need to import the threading module";
const ATTACHED_MESSAGE = "The debugger has been attached";
const DONT_SHOW = "Don't show this message again.";

/** `ps`/`tasklist` output with one aview per [pid, version-text]. */
function listing(procs) {
    if (process.platform === "win32") {
        if (procs.length === 0) {
            return "INFO: No tasks are running which match the specified criteria.\r\n";
        }
        return procs
            .map(
                ([pid, title]) =>
                    `"aview.exe","${pid}","Console","1","412,336 K","Running","PC\\user","0:01:23","${title}"\r\n`,
            )
            .join("");
    }
    // Linux/macOS: the "title" is argv[0], the install path.
    return procs.map(([pid, title]) => ` ${pid} ${title}\n`).join("");
}

/** A title/path for Adams `version` (a string such as "2023.4.1") on this platform. */
function titleFor(version) {
    return process.platform === "win32"
        ? `Adams View ${version}`
        : `/opt/adams/${version.replace(/\./g, "_")}/aview/linux64/aview.exe`;
}

/** A title/path with no version number at all. */
function titleWithoutVersion() {
    return process.platform === "win32" ? "Adams View" : "/opt/adams/aview.exe";
}

function makeReporter() {
    const calls = { telemetry: [], errors: [] };
    return {
        sendTelemetryEvent: (...args) => calls.telemetry.push(args),
        sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
        calls,
    };
}

function makeOutput() {
    const lines = [];
    return { appendLine: (l) => lines.push(l), lines };
}

/**
 * Run the handler with everything stubbed; restores every stub in `finally`.
 *
 * @param {object} opts
 * @param {Array<[string,string]>} opts.procs  [pid, title] per running aview
 * @param {Error} [opts.execError]   make the process listing throw
 * @param {object} [opts.settings]   msc-adams overrides
 * @param {function} [opts.pick]     showQuickPick(items) => item | undefined
 * @param {Error} [opts.attachError] make startDebugging throw
 * @param {object} [opts.reporter]
 * @param {string} [opts.warningAnswer]  action the user picks on the threading warning
 * @returns {Promise<object>} what was observed
 */
async function run(opts) {
    const saved = {
        execSync: child_process.execSync,
        getConfiguration: vscode.workspace.getConfiguration,
        showQuickPick: vscode.window.showQuickPick,
        showInformationMessage: vscode.window.showInformationMessage,
        showErrorMessage: vscode.window.showErrorMessage,
        startDebugging: vscode.debug.startDebugging,
    };
    const seen = {
        info: [],
        errors: [],
        picks: [],
        attach: [],
        updates: [],
        done: 0,
        output: makeOutput(),
    };
    const settings = { showDebuggerWarning: true, debugOptions: undefined, ...(opts.settings || {}) };
    try {
        // @ts-expect-error  partial stub: always returns a Buffer, ignoring the overloads
        child_process.execSync = () => {
            if (opts.execError) {
                throw opts.execError;
            }
            return Buffer.from(listing(opts.procs));
        };
        vscode.workspace.getConfiguration = function (section, scope) {
            const config = saved.getConfiguration.call(this, section, scope);
            if (section !== "msc-adams") {
                return config;
            }
            return {
                get: (key, def) =>
                    Object.prototype.hasOwnProperty.call(settings, key)
                        ? settings[key]
                        : config.get(key, def),
                update: (...args) => {
                    seen.updates.push(args);
                    return Promise.resolve();
                },
            };
        };
        vscode.window.showQuickPick = (items, options) => {
            seen.picks.push({ items, options });
            return Promise.resolve(opts.pick ? opts.pick(items) : undefined);
        };
        vscode.window.showInformationMessage = (msg, ...rest) => {
            seen.info.push(msg);
            // The warning offers an action; answer it as the test asks.
            return Promise.resolve(msg.startsWith(WARNING_PREFIX) ? opts.warningAnswer : undefined);
        };
        vscode.window.showErrorMessage = (msg) => {
            seen.errors.push(msg);
            return Promise.resolve(undefined);
        };
        vscode.debug.startDebugging = (folder, config) => {
            seen.attach.push(config);
            if (opts.attachError) {
                return Promise.reject(opts.attachError);
            }
            return Promise.resolve(true);
        };

        const handler = debug_in_adams(seen.output, opts.reporter || null, () => {
            seen.done++;
        });
        await handler();
        // Let the .then() of the warning's action run.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return seen;
    } finally {
        child_process.execSync = saved.execSync;
        vscode.workspace.getConfiguration = saved.getConfiguration;
        vscode.window.showQuickPick = saved.showQuickPick;
        vscode.window.showInformationMessage = saved.showInformationMessage;
        vscode.window.showErrorMessage = saved.showErrorMessage;
        vscode.debug.startDebugging = saved.startDebugging;
    }
}

// The extension host also runs the language client, whose own errors can reach
// showErrorMessage while a test has it stubbed: look only at this command's.
const ours = (errors) => errors.filter((m) => m.startsWith("No aview"));
const warnings = (seen) => seen.info.filter((m) => m.startsWith(WARNING_PREFIX));

suite("debug_in_adams handler", () => {
    suite("version check", () => {
        test("2023 or newer: shows the threading warning once", async () => {
            const seen = await run({ procs: [["111", titleFor("2023.4.1")]] });
            assert.strictEqual(warnings(seen).length, 1);
            assert.ok(warnings(seen)[0].includes("issues/6"), "links to the issue");
        });
        test("2026 (newer than 2023) also warns", async () => {
            const seen = await run({ procs: [["111", titleFor("2026.2")]] });
            assert.strictEqual(warnings(seen).length, 1);
        });
        test("2022 (just below the threshold): no warning", async () => {
            const seen = await run({ procs: [["111", titleFor("2022.4")]] });
            assert.strictEqual(warnings(seen).length, 0);
        });
        test("2021: no warning, and it still attaches", async () => {
            const seen = await run({ procs: [["111", titleFor("2021.1")]] });
            assert.strictEqual(warnings(seen).length, 0);
            assert.strictEqual(seen.attach.length, 1);
        });
        test("2023: no warning when showDebuggerWarning is false", async () => {
            const seen = await run({
                procs: [["111", titleFor("2023.4.1")]],
                settings: { showDebuggerWarning: false },
            });
            assert.strictEqual(warnings(seen).length, 0);
            assert.strictEqual(seen.attach.length, 1);
        });
        test("2023: no warning when showDebuggerWarning is unset (only `true` enables it)", async () => {
            const seen = await run({
                procs: [["111", titleFor("2023.4.1")]],
                settings: { showDebuggerWarning: undefined },
            });
            assert.strictEqual(warnings(seen).length, 0);
        });
        test("no version in the title: logs it, skips the check, still attaches", async () => {
            const seen = await run({ procs: [["111", titleWithoutVersion()]] });
            assert.strictEqual(warnings(seen).length, 0);
            assert.ok(
                seen.output.lines.some((l) => l.includes("Could not find aview version")),
                seen.output.lines.join("\n"),
            );
            assert.strictEqual(seen.attach.length, 1);
        });
        test("the version is reported in telemetry as a string", async () => {
            const reporter = makeReporter();
            await run({ procs: [["111", titleFor("2023.4.1")]], reporter });
            const events = reporter.calls.telemetry.map((a) => [a[0], a[1]]);
            assert.deepStrictEqual(events, [
                ["aview_debugger_attaching", { aview_version: "2023", outcome: "ok", schema: "2" }],
                ["aview_debugger_attached", { aview_version: "2023", outcome: "ok", schema: "2" }],
            ]);
        });
        test("no version: telemetry reports \"0\"", async () => {
            const reporter = makeReporter();
            await run({ procs: [["111", titleWithoutVersion()]], reporter });
            assert.strictEqual(reporter.calls.telemetry[0][1].aview_version, "0");
        });
    });

    suite("the warning's action", () => {
        test("\"Don't show this message again.\" stores showDebuggerWarning=false globally", async () => {
            const seen = await run({
                procs: [["111", titleFor("2023.4.1")]],
                warningAnswer: DONT_SHOW,
            });
            assert.strictEqual(seen.updates.length, 1);
            assert.deepStrictEqual(seen.updates[0], [
                "showDebuggerWarning",
                false,
                vscode.ConfigurationTarget.Global,
            ]);
        });
        test("dismissing the warning leaves the setting alone", async () => {
            const seen = await run({
                procs: [["111", titleFor("2023.4.1")]],
                warningAnswer: undefined,
            });
            assert.strictEqual(seen.updates.length, 0);
        });
    });

    suite("attaching", () => {
        test("one process: attaches to its pid without asking", async () => {
            const seen = await run({ procs: [["4242", titleFor("2023.4.1")]] });
            assert.strictEqual(seen.picks.length, 0);
            assert.strictEqual(seen.attach.length, 1);
            assert.strictEqual(seen.attach[0].processId, "4242");
            assert.strictEqual(seen.attach[0].request, "attach");
            assert.strictEqual(seen.attach[0].type, "python");
            assert.strictEqual(seen.attach[0].name, "Attach to aview.exe");
        });
        test("success: confirms to the user, calls done once", async () => {
            const seen = await run({ procs: [["111", titleFor("2021.1")]] });
            assert.ok(seen.info.some((m) => m.startsWith(ATTACHED_MESSAGE)), seen.info.join("|"));
            assert.strictEqual(seen.done, 1);
        });
        test("debugOptions are merged over the default configuration", async () => {
            const seen = await run({
                procs: [["111", titleFor("2021.1")]],
                settings: { debugOptions: { justMyCode: false, name: "Mine" } },
            });
            assert.strictEqual(seen.attach[0].justMyCode, false);
            assert.strictEqual(seen.attach[0].name, "Mine");
            assert.strictEqual(seen.attach[0].processId, "111");
        });
        test("several processes: asks, and attaches to the chosen one", async () => {
            const seen = await run({
                procs: [
                    ["111", titleFor("2021.1")],
                    ["222", titleFor("2023.4.1")],
                ],
                pick: (items) => items[1],
            });
            assert.strictEqual(seen.picks.length, 1);
            assert.deepStrictEqual(
                seen.picks[0].items.map((i) => i.description),
                ["111", "222"],
            );
            assert.strictEqual(seen.attach[0].processId, "222");
            // The version check follows the CHOSEN process (2023), not the first.
            assert.strictEqual(warnings(seen).length, 1);
        });
        test("several processes: the version check uses the chosen process's title", async () => {
            const seen = await run({
                procs: [
                    ["111", titleFor("2021.1")],
                    ["222", titleFor("2023.4.1")],
                ],
                pick: (items) => items[0],
            });
            assert.strictEqual(seen.attach[0].processId, "111");
            assert.strictEqual(warnings(seen).length, 0);
        });
        test("several processes: cancelling the pick attaches nothing", async () => {
            const seen = await run({
                procs: [
                    ["111", titleFor("2021.1")],
                    ["222", titleFor("2023.4.1")],
                ],
                pick: () => undefined,
            });
            assert.strictEqual(seen.attach.length, 0);
            assert.deepStrictEqual(ours(seen.errors), []);
        });
    });

    suite("failures", () => {
        test("no aview process: error pop-up, log line, telemetry event, nothing attached", async () => {
            const reporter = makeReporter();
            const seen = await run({ procs: [], reporter });
            assert.deepStrictEqual(ours(seen.errors), ["No aview Processes Found!"]);
            assert.ok(seen.output.lines.some((l) => l.includes("No aview Processes Found!")));
            assert.deepStrictEqual(
                reporter.calls.telemetry.map((a) => a[0]),
                ["aview_no_processes_found"],
            );
            assert.strictEqual(seen.attach.length, 0);
        });
        test("process listing throws: logged, reported, nothing attached, no pop-up", async () => {
            const reporter = makeReporter();
            const seen = await run({ procs: [], execError: new Error("boom"), reporter });
            assert.ok(seen.output.lines.some((l) => l.includes("Error listing processes: boom")));
            assert.strictEqual(reporter.calls.errors.length, 1);
            assert.strictEqual(reporter.calls.errors[0][0], "aview_process_list_failed");
            assert.strictEqual(reporter.calls.errors[0][1].error_message, "boom");
            assert.strictEqual(reporter.calls.errors[0][1].platform, process.platform);
            assert.strictEqual(seen.attach.length, 0);
            assert.deepStrictEqual(ours(seen.errors), []);
        });
        test("startDebugging rejects: logged, reported with the version, done not called", async () => {
            const reporter = makeReporter();
            const seen = await run({
                procs: [["111", titleFor("2023.4.1")]],
                attachError: new Error("no debugpy"),
                reporter,
            });
            assert.ok(seen.output.lines.some((l) => l.includes("Failed to attach debugger: no debugpy")));
            assert.strictEqual(reporter.calls.errors.length, 1);
            assert.strictEqual(reporter.calls.errors[0][0], "debugger_attach_failed");
            assert.deepStrictEqual(reporter.calls.errors[0][1], {
                error_message: "no debugpy",
                aview_version: "2023",
                outcome: "fail",
                error_category: "attach_failed",
                schema: "2",
            });
            assert.ok(!seen.info.some((m) => m.startsWith(ATTACHED_MESSAGE)));
            assert.strictEqual(seen.done, 0);
        });
        test("works without a reporter (telemetry is optional)", async () => {
            const seen = await run({ procs: [], reporter: null });
            assert.deepStrictEqual(ours(seen.errors), ["No aview Processes Found!"]);
        });
    });
});
