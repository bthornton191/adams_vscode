/**
 * Tests for the async helpers in test/utils.js (waitFor, evaluateExpression,
 * logLine) that the Adams suites use to fail fast instead of passing silently
 * or hanging until the mocha timeout. No Adams required: they run against
 * test/mock_command_server.js.
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { waitFor, evaluateExpression, logLine } = require("./utils.js");
const { createMockCommandServer, stubAviewPort } = require("./mock_command_server.js");

async function rejection(promise) {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    assert.fail("expected the promise to reject");
}

suite("test helpers", function () {
    this.timeout(20000);

    suite("waitFor", () => {
        test("resolves with the first truthy value", async () => {
            let calls = 0;
            const value = await waitFor(() => (++calls >= 3 ? "ready" : null), { intervalMs: 5 });
            assert.strictEqual(value, "ready");
            assert.strictEqual(calls, 3);
        });

        test("treats a throw as 'not yet' and retries", async () => {
            let calls = 0;
            const value = await waitFor(
                () => {
                    if (++calls < 3) {
                        throw new Error("not yet");
                    }
                    return 42;
                },
                { intervalMs: 5 },
            );
            assert.strictEqual(value, 42);
        });

        test("rejects at the deadline, naming the condition and the last error", async () => {
            const err = await rejection(
                waitFor(
                    () => {
                        throw new Error("boom");
                    },
                    { timeoutMs: 100, intervalMs: 10, description: "the widget" },
                ),
            );
            assert.match(err.message, /Timed out after 100 ms waiting for the widget/);
            assert.match(err.message, /boom/);
        });

        test("rejects at the deadline even when a single attempt never settles", async () => {
            const t0 = Date.now();
            const err = await rejection(
                waitFor(() => new Promise(() => {}), { timeoutMs: 150, description: "a hang" }),
            );
            assert.match(err.message, /Timed out after 150 ms waiting for a hang/);
            assert.ok(Date.now() - t0 < 5000, "should reject near the deadline");
        });
    });

    suite("against the mock command server", () => {
        const mock = createMockCommandServer();
        let restorePort;
        suiteSetup((done) => mock.start(done));
        suiteTeardown((done) => mock.stop(done));
        setup(() => {
            mock.reset();
            restorePort = stubAviewPort(mock.port);
        });
        teardown(() => restorePort());

        test("evaluateExpression resolves with the parsed result", async () => {
            mock.configure({ queries: { "db_exists('.m')": { type: "int", values: [1] } } });
            assert.strictEqual(await evaluateExpression("db_exists('.m')"), 1);
        });

        test("evaluateExpression rejects when Adams never answers", async () => {
            mock.configure({ silent: "all" });
            const err = await rejection(evaluateExpression("1", 200));
            assert.match(err.message, /No answer from Adams to query '1' within 200 ms/);
        });

        test("logLine resolves only after Adams replied to the command", async () => {
            mock.configure({ delayMs: 150 });
            const t0 = Date.now();
            await logLine("marker one");
            assert.ok(Date.now() - t0 >= 140, "must wait for the server's reply, not return at once");
            assert.strictEqual(mock.requests.length, 1);
            assert.strictEqual(mock.requests[0].type, "cmd");
            assert.match(mock.requests[0].text, /str_print\('! > marker one'\)/);
        });

        test("logLine destroys its socket", async () => {
            // Drop sockets left open by earlier tests (e.g. the silent-server one).
            await new Promise((resolve) => mock.refuse(resolve));
            await new Promise((resolve) => mock.resume(resolve));
            await logLine("marker two");
            await waitFor(() => mock.openConnections === 0, { timeoutMs: 2000, description: "socket close" });
        });

        test("logLine rejects when Adams reports an error", async () => {
            mock.configure({ cmdCode: 1 });
            const err = await rejection(logLine("marker three"));
            assert.match(err.message, /Unexpected reply to log marker 'marker three': cmd: 1/);
        });

        test("logLine rejects when Adams never answers", async () => {
            mock.configure({ silent: "all" });
            const err = await rejection(logLine("marker four", { timeoutMs: 200 }));
            assert.match(err.message, /did not acknowledge log marker 'marker four' within 200 ms/);
        });

        test("logLine rejects on a refused connection", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            try {
                const err = await rejection(logLine("marker five"));
                assert.match(err.message, /Could not send log marker 'marker five': ECONNREFUSED/);
            } finally {
                await new Promise((resolve) => mock.resume(resolve));
            }
        });

        suite("with a log file", () => {
            let logFile;
            setup(() => {
                logFile = path.join(os.tmpdir(), `logline_${process.pid}_${Date.now()}.log`);
                fs.writeFileSync(logFile, "! > marker six\n! old line\n");
            });
            teardown(() => fs.rmSync(logFile, { force: true }));

            test("waits for the marker to appear in the file, ignoring an identical stale one", async () => {
                // The mock never writes the log; simulate Adams doing it late.
                setTimeout(() => fs.appendFileSync(logFile, "! > marker six\n"), 300);
                const t0 = Date.now();
                await logLine("marker six", { logFilePath: logFile });
                assert.ok(Date.now() - t0 >= 250, "must not accept the marker that predates the call");
            });

            test("rejects when the marker never reaches the file", async () => {
                const err = await rejection(logLine("marker seven", { logFilePath: logFile, timeoutMs: 300 }));
                assert.match(err.message, /Timed out after 300 ms waiting for log marker 'marker seven'/);
            });
        });
    });
});
