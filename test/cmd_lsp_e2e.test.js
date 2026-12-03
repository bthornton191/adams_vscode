// @ts-nocheck -- drives the real extension host, real LanguageClient and real bundled server.
/**
 * End to end, no fakes: the real vscode-languageclient 12 against the real
 * bundled Adams CMD language server (card t_b2cf478d).
 *
 * 1. A working interpreter: the client reaches Running, `lsp_started` is sent
 *    and diagnostics appear on a .cmd file.
 * 2. A deliberately broken `msc-adams.linter.pythonPath`: `lsp_start_failed`
 *    with `error_category: spawn_enoent`, and no unhandled rejection.
 *
 * Needs a Python >= 3.11 on PATH and `bundled/libs` (npm run bundle-lsp); the
 * working-interpreter test skips itself when either is missing.
 */

const assert = require("assert");
const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { cmd_lsp_client } = require("../src/cmd_lsp_client.ts.js");
const { DIAGNOSTIC_SOURCE } = require("../src/diagnostic_telemetry.ts.js");

const ROOT = path.join(__dirname, "..");
const WORKDIR = path.join(__dirname, "working_directory");

function recording_reporter() {
    const calls = [];
    return {
        calls,
        sendTelemetryEvent: (name, props, meas) => calls.push({ kind: "event", name, props, meas }),
        sendTelemetryErrorEvent: (name, props, meas) => calls.push({ kind: "error", name, props, meas }),
    };
}

function wait_for(fn, timeout_ms, what) {
    const deadline = Date.now() + timeout_ms;
    return new Promise((resolve, reject) => {
        (function poll() {
            let value;
            try {
                value = fn();
            } catch (e) {
                value = undefined;
            }
            if (value) {
                resolve(value);
            } else if (Date.now() > deadline) {
                reject(new Error(`timed out waiting for ${what}`));
            } else {
                setTimeout(poll, 100);
            }
        })();
    });
}

/** First `python` on PATH that is >= 3.11 and can be run, else null. */
function find_python() {
    try {
        const out = cp
            .execFileSync("python", ["-c", "import sys; print(sys.version_info[:2] >= (3, 11))"], {
                timeout: 10000,
            })
            .toString()
            .trim();
        return out === "True" ? "python" : null;
    } catch (e) {
        return null;
    }
}

let active_lsp = null;

async function stop_linter() {
    const lsp = active_lsp;
    active_lsp = null;
    if (lsp) {
        try {
            await lsp.stop();
        } catch (e) {
            // already stopped
        }
    }
}

async function with_python_path(value, fn) {
    const config = vscode.workspace.getConfiguration("msc-adams");
    const before = config.inspect("linter.pythonPath");
    await config.update("linter.pythonPath", value, vscode.ConfigurationTarget.Global);
    try {
        await fn();
    } finally {
        // stop first: restoring the setting would otherwise trigger the extension's own restart
        await stop_linter();
        await config.update(
            "linter.pythonPath",
            before ? before.globalValue : undefined,
            vscode.ConfigurationTarget.Global,
        );
    }
}

suite("cmd_lsp_client end to end (real client + real server)", () => {
    let context;
    let unhandled;
    let on_unhandled;

    setup(() => {
        unhandled = [];
        on_unhandled = (r) => unhandled.push(String((r && r.message) || r));
        process.on("unhandledRejection", on_unhandled);
        context = { extensionPath: ROOT, subscriptions: [] };
    });

    teardown(async function () {
        this.timeout(20000);
        process.removeListener("unhandledRejection", on_unhandled);
        await stop_linter();
        // not disposing context.subscriptions: it holds the client, and VS Code's Disposable
        // drops the promise client.dispose() returns, which is the test's own unhandled rejection.
    });

    test("working interpreter: client runs, lsp_started is sent, diagnostics appear", async function () {
        this.timeout(120000);
        const python = find_python();
        if (!python || !fs.existsSync(path.join(ROOT, "bundled", "libs", "adams_cmd_lsp"))) {
            this.skip();
        }
        const file = path.join(WORKDIR, "lsp_e2e_bad.cmd");
        fs.mkdirSync(WORKDIR, { recursive: true });
        fs.writeFileSync(file, "this_is_not_an_adams_command foo=bar\n");
        const reporter = recording_reporter();
        const channels = [];
        try {
            await with_python_path(python, async () => {
                active_lsp = cmd_lsp_client({ appendLine() {} }, reporter, {
                    get_python_api: () => undefined,
                    create_log_channel: () => {
                        const c = vscode.window.createOutputChannel("Adams CMD LSP e2e", { log: true });
                        channels.push(c);
                        return c;
                    },
                });
                const doc = await vscode.workspace.openTextDocument(file);
                assert.strictEqual(doc.languageId, "adams_cmd");
                active_lsp.start(context);
                await wait_for(
                    () => reporter.calls.find((c) => c.name === "lsp_started"),
                    90000,
                    "lsp_started",
                );
                await vscode.window.showTextDocument(doc);
                const diagnostics = await wait_for(
                    () => {
                        const d = vscode.languages
                            .getDiagnostics(doc.uri)
                            .filter((x) => x.source === DIAGNOSTIC_SOURCE);
                        return d.length > 0 ? d : null;
                    },
                    60000,
                    "linter diagnostics",
                );
                assert.ok(diagnostics.length > 0);
            });
            assert.ok(!reporter.calls.some((c) => c.name === "lsp_start_failed"));
            assert.deepStrictEqual(unhandled, []);
        } finally {
            fs.rmSync(file, { force: true });
            channels.forEach((c) => c.dispose());
        }
    });

    test("broken linter.pythonPath: lsp_start_failed (spawn_enoent), no unhandled rejection", async function () {
        this.timeout(60000);
        const reporter = recording_reporter();
        const channels = [];
        await with_python_path(path.join(WORKDIR, "no_such_python", "python.exe"), async () => {
            active_lsp = cmd_lsp_client({ appendLine() {} }, reporter, {
                get_python_api: () => undefined,
                notify: () => {},
                create_log_channel: () => {
                    const c = vscode.window.createOutputChannel("Adams CMD LSP e2e", { log: true });
                    channels.push(c);
                    return c;
                },
            });
            active_lsp.start(context);
            const failed = await wait_for(
                () => reporter.calls.find((c) => c.name === "lsp_start_failed"),
                30000,
                "lsp_start_failed",
            );
            assert.strictEqual(failed.kind, "error");
            assert.strictEqual(failed.props.error_category, "spawn_enoent");
            assert.strictEqual(typeof failed.meas.ms_to_failure, "number");
            assert.ok(!reporter.calls.some((c) => c.name === "lsp_started"));
            await new Promise((r) => setTimeout(r, 800)); // let any stray rejection surface
            assert.deepStrictEqual(unhandled, []);
        });
        channels.forEach((c) => c.dispose());
    });
});
