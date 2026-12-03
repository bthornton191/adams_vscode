// @ts-nocheck -- this suite drives the real LanguageClient with a throwaway server process;
// typing the library's protected members and partial fakes would need per-line suppressions.
/**
 * Regression suite: the real vscode-languageclient (12.x) must not leak unhandled
 * rejections when the server fails around startup (card t_b2cf478d; this was the
 * source of the `unhandlederror` telemetry events, which 9.0.1 leaked and which
 * `harden_client` used to patch over).
 *
 * Runs in the extension host (real `vscode` module). The "server" is the host's
 * own node binary: one that exits immediately (the connection closes during
 * `initialize`, the same shape as a Python that dies on import) and one that
 * never answers (the client stays `starting`). The client is wired the way
 * production wires it: a LogOutputChannel behind `make_capturing_channel`, and
 * `make_error_handler`.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { make_capturing_channel, make_error_handler } = require("../src/cmd_lsp_diagnostics.ts.js");

const SETTLE_MS = 600;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Records every unhandledRejection for the duration of one scenario. */
function watch_unhandled() {
    const seen = [];
    const on_unhandled = (reason) => seen.push(String((reason && reason.message) || reason));
    process.on("unhandledRejection", on_unhandled);
    return {
        seen,
        // let any stray rejection reach the process-level hook before checking
        done: async () => {
            await sleep(SETTLE_MS);
            process.removeListener("unhandledRejection", on_unhandled);
            return seen;
        },
    };
}

function make_client(server_script, options) {
    const vscode = require("vscode");
    const lc = require("vscode-languageclient/node");
    const log = vscode.window.createOutputChannel("Adams CMD LSP unhandled test", { log: true });
    const capture = make_capturing_channel(log);
    const server_started = false;
    const client = new lc.LanguageClient(
        "adams-cmd-lsp-test",
        "Adams CMD LSP test",
        {
            command: process.execPath,
            args: [server_script],
            transport: lc.TransportKind.stdio,
            options: { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: "1" }) },
        },
        Object.assign(
            {
                outputChannel: capture,
                // production wiring: no restart of a server that never started
                errorHandler: make_error_handler(() => server_started, lc),
            },
            options,
        ),
    );
    created.push({ client, log });
    return { lc, client, capture, log };
}

// The host binary (Electron run as node) rejects `-e`, so the fake servers are script files.
const script_dir = fs.mkdtempSync(path.join(os.tmpdir(), "adams-lsp-unhandled-"));
const DIES = path.join(script_dir, "dies.js");
const HANGS = path.join(script_dir, "hangs.js");
fs.writeFileSync(DIES, "process.exit(3);\n");
fs.writeFileSync(HANGS, "setInterval(function () {}, 1000);\n");

/** Every client created by a test; stopped and disposed in teardown even when an assertion throws. */
const created = [];

/** start() may resolve OR reject when the server dies; the client must never reach Running. */
function start_settled(client) {
    return client.start().then(
        () => "resolved",
        () => "rejected",
    );
}

suite("cmd_lsp_client unhandled rejection (real LanguageClient)", () => {
    teardown(async function () {
        this.timeout(20000);
        for (const { client, log } of created.splice(0)) {
            try {
                await client.stop();
            } catch (e) {
                // never started / already stopped
            }
            log.dispose();
        }
    });

    suiteTeardown(() => {
        fs.rmSync(script_dir, { recursive: true, force: true });
    });

    test("server dying during initialize leaves no unhandled rejection", async function () {
        this.timeout(20000);
        const watch = watch_unhandled();
        const { lc, client, capture } = make_client(DIES);
        await start_settled(client);
        await sleep(100);
        assert.notStrictEqual(client.state, lc.State.Running);
        // the capturing channel still sees the library's exit-code log line
        assert.strictEqual(capture.get_exit_code(), 3);
        assert.deepStrictEqual(await watch.done(), []);
    });

    test("server dying during initialize with the library's default error handler leaves no unhandled rejection", async function () {
        this.timeout(30000);
        const watch = watch_unhandled();
        const { lc, client } = make_client(DIES, { errorHandler: undefined });
        await start_settled(client);
        await sleep(1500); // the default handler restarts; let the retries run out
        assert.notStrictEqual(client.state, lc.State.Running);
        try {
            await client.stop();
        } catch (e) {
            // already stopped / never started is fine
        }
        assert.deepStrictEqual(await watch.done(), []);
    });

    test("stop() during a failed start leaves no unhandled rejection", async function () {
        this.timeout(20000);
        const watch = watch_unhandled();
        const { client } = make_client(DIES);
        const started = start_settled(client);
        // stop() without a handler while the start is failing: the shape of the library's own `void this.stop()`
        client.stop().catch(() => {});
        await started;
        // and again after the failure settled
        client.stop().catch(() => {});
        void client.stop().catch(() => {});
        assert.deepStrictEqual(await watch.done(), []);
    });

    test("restart while still starting leaves no unhandled rejection", async function () {
        this.timeout(30000);
        const watch = watch_unhandled();
        const first = make_client(HANGS);
        const first_started = start_settled(first.client);
        await sleep(300); // server spawned, initialize never answered: still starting
        assert.strictEqual(first.client.state, first.lc.State.Starting);

        // what cmd_lsp_client._restart does: stop the previous client (absorbing errors), then start a new one
        await first.client.stop().catch(() => {});
        await first_started;

        const second = make_client(HANGS);
        const second_started = start_settled(second.client);
        await sleep(300);
        await second.client.stop().catch(() => {});
        await second_started;

        assert.deepStrictEqual(await watch.done(), []);
    });
});
