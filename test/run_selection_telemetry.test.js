// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
const net = require("net");
const assert = require("assert");
const vscode = require("vscode");
const output_channel = vscode.window.createOutputChannel("MSC Adams Testing");

// =============================================================================
// sendAviewCommands: Adams' reply and connection failures (no Adams required)
// =============================================================================

suite("sendAviewCommands telemetry", () => {
    const {
        sendAviewCommands,
        connection_error_category,
        adams_reply_code,
    } = require("../src/run_selection.ts.js");

    function makeMockReporter() {
        const calls = { telemetry: [], errors: [] };
        return {
            sendTelemetryEvent: (...args) => calls.telemetry.push(args),
            sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
            calls,
        };
    }

    /** Point the extension at `port` for the duration of one call. */
    function withPort(port, fn) {
        const originalGet = vscode.workspace.getConfiguration;
        vscode.workspace.getConfiguration = () => ({
            get: (key) => (key === "aviewPortNumber" ? port : null),
            update: () => Promise.resolve(),
        });
        return fn(() => {
            vscode.workspace.getConfiguration = originalGet;
        });
    }

    /** Start a server on an ephemeral port that answers every request with `reply`. */
    function startServer(reply, { close_after_reply = false } = {}) {
        return new Promise((resolve) => {
            const requests = [];
            const server = net.createServer((sock) => {
                sock.on("data", (d) => {
                    requests.push(d.toString());
                    // send_cmd treats text that is not "cmd: <int>" as a reply only
                    // when the server closes the socket (it never times out by default).
                    if (close_after_reply) sock.end(reply);
                    else sock.write(reply);
                });
            });
            server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, requests }));
        });
    }

    function run(port, reporter, info = { language: "python", mode: "file" }) {
        return new Promise((resolve) => {
            withPort(port, (restore) => {
                sendAviewCommands(
                    output_channel,
                    'file python read file_name = "C:/secret/path/script.py"',
                    () => {
                        restore();
                        resolve();
                    },
                    reporter,
                    info,
                );
            });
        });
    }

    function runResult(reporter) {
        return reporter.calls.telemetry.filter((c) => c[0] === "run_result");
    }

    test("reply 'cmd: 0' reports run_result outcome ok and no error event", async () => {
        const { server, port } = await startServer("cmd: 0");
        const reporter = makeMockReporter();
        try {
            await run(port, reporter, { language: "adams_cmd", mode: "selection" });
        } finally {
            server.close();
        }
        assert.strictEqual(reporter.calls.errors.length, 0);
        const results = runResult(reporter);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0][1].outcome, "ok");
        assert.strictEqual(results[0][1].language, "adams_cmd");
        assert.strictEqual(results[0][1].mode, "selection");
        assert.ok(results[0][2].duration_ms >= 0);
    });

    test("reply 'cmd: 1' reports adams_rejected with adams_reply_code 1", async () => {
        const { server, port } = await startServer("cmd: 1");
        const reporter = makeMockReporter();
        try {
            await run(port, reporter, { language: "python", mode: "file" });
        } finally {
            server.close();
        }
        assert.strictEqual(reporter.calls.errors.length, 1);
        const [name, props, measurements] = reporter.calls.errors[0];
        assert.strictEqual(name, "sendAviewCommands");
        assert.strictEqual(props.error_type, "adams_rejected");
        assert.strictEqual(props.adams_reply_code, "1");
        assert.strictEqual(props.language, "python");
        assert.strictEqual(props.mode, "file");
        assert.strictEqual(props.outcome, "fail");
        assert.strictEqual(props.error_category, "adams_rejected");
        assert.ok(measurements.duration_ms >= 0);
        // Privacy: neither the command nor the path is sent
        assert.ok(!JSON.stringify(reporter.calls).includes("secret"));
        const results = runResult(reporter);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0][1].outcome, "adams_rejected");
        assert.strictEqual(results[0][1].adams_reply_code, "1");
    });

    test("garbage reply reports adams_reply_code unparsed and never sends the reply text", async () => {
        const { server, port } = await startServer("what C:/secret/oops", { close_after_reply: true });
        const reporter = makeMockReporter();
        try {
            await run(port, reporter);
        } finally {
            server.close();
        }
        assert.strictEqual(reporter.calls.errors.length, 1);
        assert.strictEqual(reporter.calls.errors[0][1].error_type, "adams_rejected");
        assert.strictEqual(reporter.calls.errors[0][1].adams_reply_code, "unparsed");
        assert.ok(!JSON.stringify(reporter.calls).includes("secret"));
        assert.strictEqual(runResult(reporter)[0][1].outcome, "adams_rejected");
    });

    test("connection refused reports error_category refused and run_result connection_failed", async () => {
        // Grab a free port, then close the server so nothing listens on it
        const { server, port } = await startServer("cmd: 0");
        await new Promise((resolve) => server.close(resolve));
        const reporter = makeMockReporter();
        await run(port, reporter, { language: "adams_cmd", mode: "file" });
        assert.strictEqual(reporter.calls.errors.length, 1);
        const props = reporter.calls.errors[0][1];
        assert.strictEqual(reporter.calls.errors[0][0], "sendAviewCommands");
        assert.strictEqual(props.error_type, "connection");
        assert.strictEqual(props.error_category, "refused");
        assert.ok(props.error_message.length > 0);
        assert.strictEqual(props.language, "adams_cmd");
        assert.strictEqual(props.mode, "file");
        const results = runResult(reporter);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0][1].outcome, "connection_failed");
        assert.strictEqual(results[0][1].error_category, "refused");
    });

    test("a null reporter is a no-op", async () => {
        const { server, port } = await startServer("cmd: 1");
        try {
            await run(port, null);
        } finally {
            server.close();
        }
    });

    test("connection_error_category maps codes, including AggregateError inner errors", () => {
        assert.strictEqual(connection_error_category({ code: "ECONNREFUSED" }), "refused");
        assert.strictEqual(connection_error_category({ code: "ECONNRESET" }), "reset");
        assert.strictEqual(connection_error_category({ code: "ETIMEDOUT" }), "timeout");
        assert.strictEqual(connection_error_category({ code: "EACCES" }), "other");
        assert.strictEqual(connection_error_category(new Error("x")), "other");
        assert.strictEqual(connection_error_category(null), "other");
        // AggregateError has no top-level code
        const agg = new AggregateError([{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }], "");
        assert.strictEqual(connection_error_category(agg), "refused");
        assert.strictEqual(connection_error_category(new AggregateError([], "")), "other");
    });

    test("adams_reply_code parses the integer after 'cmd:'", () => {
        assert.strictEqual(adams_reply_code("cmd: 0"), "0");
        assert.strictEqual(adams_reply_code("cmd: 12"), "12");
        assert.strictEqual(adams_reply_code("cmd: -1"), "-1");
        assert.strictEqual(adams_reply_code("garbage"), "unparsed");
        assert.strictEqual(adams_reply_code(""), "unparsed");
    });
});
