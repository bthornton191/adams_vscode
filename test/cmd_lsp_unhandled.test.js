// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
/**
 * Real vscode-languageclient: the library's own `void this.stop()` inside
 * `doInitialize` must not surface as an unhandled rejection once
 * `guard_client_stop` is applied (card t_36eecfdd, `unhandlederror` telemetry).
 *
 * Runs in the extension host (real `vscode` module). The "server" is the
 * host's own node binary exiting immediately, so the connection closes during
 * initialize, the same shape as a Python that dies on import.
 */

const assert = require("assert");
const { harden_client, make_error_handler } = require("../src/cmd_lsp_diagnostics.ts.js");

function run_failing_client(apply_guard) {
    const lc = require("vscode-languageclient/node");
    const { LanguageClient, TransportKind } = lc;
    const unhandled = [];
    const on_unhandled = (reason) => unhandled.push(String((reason && reason.message) || reason));
    process.on("unhandledRejection", on_unhandled);

    const client = new LanguageClient(
        "adams-cmd-lsp-test",
        "Adams CMD LSP test",
        {
            command: process.execPath,
            args: ["-e", "process.exit(3)"],
            transport: TransportKind.stdio,
            options: { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: "1" }) },
        },
        Object.assign(
            { outputChannel: { append() {}, appendLine() {}, show() {}, dispose() {} } },
            // production wiring: no restart of a server that never started
            apply_guard ? { errorHandler: make_error_handler(() => false, lc) } : {},
        ),
    );
    if (apply_guard) {
        harden_client(client);
    }
    return new Promise((resolve) => {
        const finish = (started) =>
            // let any stray rejection reach the process-level hook
            setTimeout(() => {
                process.removeListener("unhandledRejection", on_unhandled);
                resolve({ started, state: client.state, unhandled });
            }, 400);
        // 9.x may resolve OR reject start() when the server dies during initialize;
        // what matters is that the client never reaches Running.
        client.start().then(
            () => finish(client.state === lc.State.Running),
            () => finish(false),
        );
    });
}

suite("cmd_lsp_client unhandled rejection (real LanguageClient)", () => {
    test("harden_client + make_error_handler: server dying during initialize leaves no unhandled rejection", async function () {
        this.timeout(20000);
        const result = await run_failing_client(true);
        assert.strictEqual(result.started, false);
        assert.notStrictEqual(result.state, require("vscode-languageclient/node").State.Running);
        assert.deepStrictEqual(result.unhandled, []);
    });

    test("control (library defaults) leaks unhandled rejections: the root cause being worked around", async function () {
        this.timeout(20000);
        const result = await run_failing_client(false);
        assert.strictEqual(result.started, false);
        // If this starts failing after a vscode-languageclient upgrade, the library fixed
        // the leak: drop harden_client / make_error_handler.
        assert.ok(
            result.unhandled.length > 0,
            "expected the unpatched client to leak; library behaviour changed",
        );
    });
});
