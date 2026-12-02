/**
 * Hardening of the Adams command-server socket code (src/aview.ts.js) and of
 * Run Selection (src/run_selection.ts.js). No Adams required: everything runs
 * against the mock command server (test/mock_command_server.js).
 *
 * Covers: refused connection, replies split over several TCP chunks, no reply
 * (timeout), reply-then-close, `done` called exactly once, `$_self` with Adams
 * down (no hang, error shown), no active editor, wrong language.
 */
const assert = require("assert");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vscode = require("vscode");
const {
    execute_cmd,
    evaluate_exp,
    send_cmd,
    getTimeoutMs,
} = require("../src/aview.ts.js");
const {
    run_selection,
    createLibIfNotExist,
    get_sub_lib_name,
    sendAviewCommands,
} = require("../src/run_selection.ts.js");
const { createMockCommandServer, getClosedPort, stubAviewPort } = require("./mock_command_server.js");

const output_channel = vscode.window.createOutputChannel("MSC Adams Hardening Testing");

/** Wait `ms`, so a second (erroneous) `done` call has time to show up. */
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/** Override settings in the msc-adams section; returns the restore function. */
function stubSettings(overrides) {
    const original = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = function (section, scope) {
        const config = original.call(this, section, scope);
        if (section !== "msc-adams") {
            return config;
        }
        return {
            get: (key, defaultValue) =>
                Object.prototype.hasOwnProperty.call(overrides, key)
                    ? overrides[key]
                    : config.get(key, defaultValue),
            has: (key) => config.has(key),
            inspect: (key) => config.inspect(key),
            update: (...args) => config.update(...args),
        };
    };
    return () => {
        vscode.workspace.getConfiguration = original;
    };
}

/** Record vscode.window.showErrorMessage calls; returns { messages, restore }. */
function captureErrors() {
    const original = vscode.window.showErrorMessage;
    const messages = [];
    vscode.window.showErrorMessage = (msg) => {
        messages.push(msg);
        return Promise.resolve(undefined);
    };
    return {
        messages,
        restore: () => {
            vscode.window.showErrorMessage = original;
        },
    };
}

function makeReporter() {
    const calls = { telemetry: [], errors: [] };
    return {
        sendTelemetryEvent: (...args) => calls.telemetry.push(args),
        sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
        calls,
    };
}

/** Promise of every `done` invocation of an evaluate_exp call, after settling. */
async function evaluate(exp, options) {
    const calls = [];
    const logs = [];
    evaluate_exp(exp, (m) => logs.push(m), (...args) => calls.push(args), options);
    await waitForCalls(calls);
    return { calls, logs };
}

async function command(cmd, options) {
    const calls = [];
    const logs = [];
    execute_cmd(cmd, (m) => logs.push(m), (...args) => calls.push(args), () => {}, options);
    await waitForCalls(calls);
    return { calls, logs };
}

/** Wait for the first call, then a settle period for stray extra calls. */
async function waitForCalls(calls, timeoutMs = 4000) {
    const t0 = Date.now();
    while (calls.length === 0) {
        if (Date.now() - t0 > timeoutMs) {
            assert.fail("done was never called (hang)");
        }
        await settle(10);
    }
    await settle();
}

/** A server that behaves as scripted by `onMessage(socket, text, state)`. */
function startServer(onMessage) {
    return new Promise((resolve) => {
        const sockets = new Set();
        const server = net.createServer((socket) => {
            sockets.add(socket);
            socket.on("error", () => {});
            socket.on("close", () => sockets.delete(socket));
            const state = {};
            socket.on("data", (chunk) => onMessage(socket, chunk.toString(), state));
        });
        server.listen(0, "127.0.0.1", () =>
            resolve({
                // @ts-expect-error server.address() is an AddressInfo for a TCP listener
                port: server.address().port,
                stop: () =>
                    new Promise((done) => {
                        sockets.forEach((s) => s.destroy());
                        server.close(() => done());
                    }),
            }),
        );
    });
}

suite("Adams command-server hardening (mock server)", function () {
    const mock = createMockCommandServer();
    let restorePort = null;
    let restoreSettings = null;
    const originalGetConfiguration = vscode.workspace.getConfiguration;
    const originalShowErrorMessage = vscode.window.showErrorMessage;

    suiteSetup((done) => mock.start(done));
    suiteTeardown((done) => mock.stop(done));
    setup(() => {
        mock.reset();
        restorePort = stubAviewPort(mock.port);
    });
    teardown(() => {
        if (restoreSettings) {
            restoreSettings();
            restoreSettings = null;
        }
        restorePort();
        assert.strictEqual(
            vscode.workspace.getConfiguration,
            originalGetConfiguration,
            "vscode.workspace.getConfiguration was left patched",
        );
        assert.strictEqual(
            vscode.window.showErrorMessage,
            originalShowErrorMessage,
            "vscode.window.showErrorMessage was left patched",
        );
    });

    suite("evaluate_exp", () => {
        test("connection refused: done(undefined, err) exactly once", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            const { calls, logs } = await evaluate("1");
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0], undefined);
            assert.ok(calls[0][1] instanceof Error);
            assert.strictEqual(logs.length, 1);
            assert.ok(logs[0].includes("Error evaluating expression '1'"), logs[0]);
            await new Promise((resolve) => mock.resume(resolve));
        });

        test("no reply at all: times out with ETIMEDOUT", async () => {
            mock.configure({ silent: "all" });
            const t0 = Date.now();
            const { calls } = await evaluate("1", { timeout_ms: 200 });
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0], undefined);
            assert.strictEqual(calls[0][1].code, "ETIMEDOUT");
            assert.ok(Date.now() - t0 < 2000, "should give up near the timeout");
        });

        test("description but no data line: times out", async () => {
            mock.configure({ silent: "data" });
            const { calls } = await evaluate("1", { timeout_ms: 300 });
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][1].code, "ETIMEDOUT");
        });

        test("socket closed on the request: early-close error, not a hang", async () => {
            mock.configure({ close: "onRequest" });
            const { calls } = await evaluate("1");
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0], undefined);
            assert.strictEqual(calls[0][1].code, "ECONNRESET");
        });

        test("socket closed after the description: early-close error", async () => {
            mock.configure({ close: "afterDescription" });
            const { calls } = await evaluate("1");
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][1].code, "ECONNRESET");
        });

        test("description closed half-way: early-close error", async () => {
            mock.configure({ close: "midReply" });
            const { calls } = await evaluate("1");
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][1].code, "ECONNRESET");
        });

        test("description split over several chunks", async () => {
            mock.configure({
                split: { size: 3, gapMs: 15 },
                queries: { n: { type: "int", values: [42] } },
            });
            const { calls } = await evaluate("n");
            assert.deepStrictEqual(calls, [[42]]);
        });

        test("data reply split over several chunks (single value)", async () => {
            mock.configure({
                split: { size: 4, gapMs: 15 },
                queries: { s: { type: "str", values: ["a_long_object_name"] } },
            });
            const { calls } = await evaluate("s");
            assert.deepStrictEqual(calls, [["a_long_object_name"]]);
        });

        test("data reply split over several chunks (multi value)", async () => {
            mock.configure({
                split: { size: 2, gapMs: 15 },
                queries: { v: { type: "int", values: [1, 2, 3], rawData: "10, 20, 30" } },
            });
            const { calls } = await evaluate("v");
            assert.deepStrictEqual(calls, [[[10, 20, 30]]]);
        });

        test("a second data chunk is not handled by a second handler", async () => {
            // Old code registered a nested 'data' handler, so a reply split in
            // two chunks called done twice (or with the tail only).
            mock.configure({
                split: { sizes: [3], gapMs: 15 },
                queries: { s: { type: "str", values: ["abcdef"] } },
            });
            const { calls } = await evaluate("s");
            assert.deepStrictEqual(calls, [["abcdef"]]);
        });

        test("reply then close: data is delivered, done once", async () => {
            const server = await startServer((socket, text, state) => {
                if (text.startsWith("query")) {
                    socket.write("query: int : 1 : 0");
                } else if (text.trim() === "OK") {
                    socket.end("7");
                }
            });
            const restore = stubAviewPort(server.port);
            try {
                const { calls } = await evaluate("x");
                assert.deepStrictEqual(calls, [[7]]);
            } finally {
                restore();
                await server.stop();
            }
        });

        test("data reply never needs the server to close", async () => {
            mock.configure({ queries: { n: { type: "int", values: [5] } } });
            const { calls } = await evaluate("n");
            assert.deepStrictEqual(calls, [[5]]);
        });

        test("a hung evaluate does not leave a socket open", async () => {
            mock.configure({ silent: "all" });
            await evaluate("1", { timeout_ms: 150 });
            const t0 = Date.now();
            while (mock.openConnections > 0 && Date.now() - t0 < 2000) {
                await settle(20);
            }
            assert.strictEqual(mock.openConnections, 0);
        });
    });

    suite("execute_cmd / send_cmd", () => {
        test("connection refused: done(err) exactly once, log shows the command", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            const { calls, logs } = await command("model create model=m");
            assert.strictEqual(calls.length, 1);
            assert.ok(calls[0][0] instanceof Error);
            assert.strictEqual(logs.length, 1);
            // The old message printed the literal text "${ cmd }".
            assert.ok(logs[0].includes("'model create model=m'"), logs[0]);
            assert.ok(!logs[0].includes("${"), logs[0]);
            await new Promise((resolve) => mock.resume(resolve));
        });

        test("success: done(undefined, 'cmd: 0') once", async () => {
            const { calls, logs } = await command("model create model=m");
            assert.deepStrictEqual(calls, [[undefined, "cmd: 0"]]);
            assert.deepStrictEqual(logs, ["Command successful: 'model create model=m'"]);
        });

        test("Adams rejecting a command is a reply, not an error", async () => {
            mock.configure({ cmdCode: 1 });
            const { calls, logs } = await command("bogus");
            assert.deepStrictEqual(calls, [[undefined, "cmd: 1"]]);
            assert.ok(logs[0].startsWith("Unexpected response from Adams View: cmd: 1"), logs[0]);
        });

        test("no reply: times out with ETIMEDOUT", async () => {
            mock.configure({ silent: "all" });
            const { calls, logs } = await command("x", { timeout_ms: 200 });
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0].code, "ETIMEDOUT");
            assert.ok(logs[0].includes("Error running command 'x'"), logs[0]);
        });

        test("reply split over several chunks is reassembled", async () => {
            mock.configure({ split: { size: 2, gapMs: 15 } });
            const { calls } = await command("x");
            assert.deepStrictEqual(calls, [[undefined, "cmd: 0"]]);
        });

        test("a reply split before the code is not mistaken for success", async () => {
            // "cmd:" alone does not match the framing regex, so the client waits
            // for the rest instead of reading it as a rejection. (A code split
            // between its own digits, "cmd: 1" + "0", cannot be told apart from
            // "cmd: 1" by the card's framing rule; Adams sends 0 or 1 in one chunk.)
            mock.configure({ cmdCode: 1, split: { sizes: [4, 2], gapMs: 15 } });
            const { calls } = await command("x");
            assert.deepStrictEqual(calls, [[undefined, "cmd: 1"]]);
        });

        test("reply then close: done once with the reply", async () => {
            const server = await startServer((socket) => socket.end("cmd: 0"));
            const restore = stubAviewPort(server.port);
            try {
                const { calls } = await command("x");
                assert.deepStrictEqual(calls, [[undefined, "cmd: 0"]]);
            } finally {
                restore();
                await server.stop();
            }
        });

        test("closed with no reply: early-close error", async () => {
            mock.configure({ close: "onRequest" });
            const { calls } = await command("x");
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0].code, "ECONNRESET");
        });

        test("slow reply inside the timeout still succeeds", async () => {
            mock.configure({ delayMs: 300 });
            const { calls } = await command("x", { timeout_ms: 3000 });
            assert.deepStrictEqual(calls, [[undefined, "cmd: 0"]]);
        });

        test("send_cmd hands back an unparseable reply instead of hanging", async () => {
            const server = await startServer((socket) => socket.end("garbage"));
            const restore = stubAviewPort(server.port);
            try {
                const calls = [];
                send_cmd("x", { timeout_ms: 2000 }, (...args) => calls.push(args));
                await waitForCalls(calls);
                assert.deepStrictEqual(calls, [[null, "garbage"]]);
            } finally {
                restore();
                await server.stop();
            }
        });
    });

    suite("timeouts are read at call time", () => {
        test("defaults", () => {
            assert.strictEqual(getTimeoutMs(false), 5000);
            assert.strictEqual(getTimeoutMs(true), 0);
        });

        test("settings are honoured without a reload; bad values fall back", () => {
            restoreSettings = stubSettings({ aviewTimeoutSeconds: 2, aviewRunTimeoutSeconds: 30 });
            assert.strictEqual(getTimeoutMs(false), 2000);
            assert.strictEqual(getTimeoutMs(true), 30000);
            restoreSettings();
            restoreSettings = stubSettings({ aviewTimeoutSeconds: 0, aviewRunTimeoutSeconds: "x" });
            assert.strictEqual(getTimeoutMs(false), 5000);
            assert.strictEqual(getTimeoutMs(true), 0);
            restoreSettings();
            for (const bad of [0, -3, "x", undefined, null]) {
                restoreSettings = stubSettings({ aviewTimeoutSeconds: bad, aviewRunTimeoutSeconds: bad });
                assert.strictEqual(getTimeoutMs(false), 5000, `short exchange, setting ${bad}`);
                assert.strictEqual(getTimeoutMs(true), 0, `run exchange, setting ${bad}`);
                restoreSettings();
            }
            restoreSettings = null;
        });

        test("the setting drives the timeout of execute_cmd", async () => {
            mock.configure({ silent: "all" });
            restoreSettings = stubSettings({ aviewRunTimeoutSeconds: 0.2 });
            const { calls } = await command("x");
            assert.strictEqual(calls[0][0].code, "ETIMEDOUT");
        });
    });

    suite("run timeout 0 (default): wait indefinitely", () => {
        /** Delays of every setTimeout armed while `fn` runs synchronously. */
        function armedTimerDelays(fn) {
            const original = global.setTimeout;
            const delays = [];
            // @ts-expect-error the setTimeout spy lacks the `__promisify__` member of typeof setTimeout
            global.setTimeout = function (cb, ms, ...rest) {
                delays.push(ms);
                return original.call(this, cb, ms, ...rest);
            };
            try {
                fn();
            } finally {
                global.setTimeout = original;
            }
            return delays;
        }

        test("getTimeoutMs(true) is 0 with the default configuration", () => {
            assert.strictEqual(getTimeoutMs(true), 0);
        });

        test("silent server: no timer is armed and done is not called after 300 ms", async () => {
            mock.configure({ silent: "all" });
            const calls = [];
            const delays = armedTimerDelays(() => {
                send_cmd("x", {}, (...args) => calls.push(args));
            });
            await settle(300);
            try {
                assert.deepStrictEqual(delays, [], "a run timeout of 0 must not arm a timer");
                assert.strictEqual(calls.length, 0, "done must not fire while Adams is running");
                assert.strictEqual(mock.openConnections, 1, "the connection stays open");
            } finally {
                // End the exchange: refuse() destroys the open socket, which
                // calls done(err) once; resume() re-opens the listener.
                await new Promise((resolve) => mock.refuse(resolve));
                await new Promise((resolve) => mock.resume(resolve));
            }
            await waitForCalls(calls);
            assert.strictEqual(calls.length, 1);
            assert.ok(calls[0][0] instanceof Error);
        });

        test("slow reply (500 ms): completes with the reply, done fires exactly once", async () => {
            mock.configure({ delayMs: 500 });
            const calls = [];
            const delays = armedTimerDelays(() => {
                send_cmd("x", {}, (...args) => calls.push(args));
            });
            await waitForCalls(calls);
            assert.deepStrictEqual(delays, [], "a run timeout of 0 must not arm a timer");
            assert.deepStrictEqual(calls, [[null, "cmd: 0"]]);
        });

        test("close mock: done(err) promptly", async () => {
            mock.configure({ close: "onRequest" });
            const t0 = Date.now();
            const calls = [];
            send_cmd("x", {}, (...args) => calls.push(args));
            await waitForCalls(calls);
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0].code, "ECONNRESET");
            assert.ok(Date.now() - t0 < 1500);
        });

        test("refuse mock: done(err) promptly", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            try {
                const t0 = Date.now();
                const calls = [];
                send_cmd("x", {}, (...args) => calls.push(args));
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(calls[0][0].code, "ECONNREFUSED");
                assert.ok(Date.now() - t0 < 1500);
            } finally {
                await new Promise((resolve) => mock.resume(resolve));
            }
        });

        test("a positive run timeout (0.2 s) still times out with ETIMEDOUT", async () => {
            mock.configure({ silent: "all" });
            restoreSettings = stubSettings({ aviewRunTimeoutSeconds: 0.2 });
            const t0 = Date.now();
            const calls = [];
            send_cmd("x", {}, (...args) => calls.push(args));
            await waitForCalls(calls);
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0][0].code, "ETIMEDOUT");
            assert.ok(Date.now() - t0 < 2000);
        });
    });

    suite("sub_lib_name", () => {
        test("get_sub_lib_name reads the setting at call time", () => {
            restoreSettings = stubSettings({ "runInAdams.substituteSelf": ".first" });
            assert.strictEqual(get_sub_lib_name(), ".first");
            restoreSettings();
            restoreSettings = stubSettings({ "runInAdams.substituteSelf": ".second" });
            assert.strictEqual(get_sub_lib_name(), ".second");
        });

        test("default is .vscode", () => {
            assert.strictEqual(get_sub_lib_name(), ".vscode");
        });
    });

    suite("createLibIfNotExist", () => {
        test("Adams down: done(err) once and the 'No connection' error is shown", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            const errors = captureErrors();
            try {
                const calls = [];
                createLibIfNotExist((...args) => calls.push(args));
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.ok(calls[0][0] instanceof Error);
                assert.strictEqual(errors.messages.length, 1);
                assert.ok(errors.messages[0].startsWith("No connection to Adams View"), errors.messages[0]);
            } finally {
                errors.restore();
                await new Promise((resolve) => mock.resume(resolve));
            }
        });

        test("Adams hangs: done(err) after the timeout, error shown", async () => {
            mock.configure({ silent: "all" });
            restoreSettings = stubSettings({ aviewTimeoutSeconds: 0.2 });
            const errors = captureErrors();
            try {
                const calls = [];
                createLibIfNotExist((...args) => calls.push(args));
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(calls[0][0].code, "ETIMEDOUT");
                assert.strictEqual(errors.messages.length, 1);
            } finally {
                errors.restore();
            }
        });

        test("library missing: creates it, done() once", async () => {
            mock.configure({ queries: { 'db_exists(".vscode")': { type: "int", values: [0] } } });
            const calls = [];
            createLibIfNotExist((...args) => calls.push(args));
            await waitForCalls(calls);
            assert.deepStrictEqual(calls, [[]]);
            assert.deepStrictEqual(
                mock.requests.filter((r) => r.type !== "ack").map((r) => `${r.type} ${r.text}`),
                ['query db_exists(".vscode")', "cmd library create library=.vscode"],
            );
        });

        test("library exists: does not create it", async () => {
            mock.configure({ queries: { 'db_exists(".vscode")': { type: "int", values: [1] } } });
            const calls = [];
            createLibIfNotExist((...args) => calls.push(args));
            await waitForCalls(calls);
            assert.deepStrictEqual(calls, [[]]);
            assert.ok(!mock.requests.some((r) => r.type === "cmd"));
        });

        test("Adams rejects 'library create': done(err), error shown", async () => {
            mock.configure({
                cmdCode: 1,
                queries: { 'db_exists(".vscode")': { type: "int", values: [0] } },
            });
            const errors = captureErrors();
            try {
                const calls = [];
                createLibIfNotExist((...args) => calls.push(args));
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.ok(calls[0][0] instanceof Error);
                assert.ok(errors.messages[0].startsWith("Unable to create a temporary library"));
            } finally {
                errors.restore();
            }
        });
    });

    suite("sendAviewCommands", () => {
        test("refused: friendly error, exactly one telemetry error event, done once", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            const errors = captureErrors();
            const reporter = makeReporter();
            try {
                const calls = [];
                sendAviewCommands(output_channel, "x", (...a) => calls.push(a), reporter);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(errors.messages.length, 1);
                assert.ok(errors.messages[0].startsWith("No connection to Adams View"));
                assert.strictEqual(reporter.calls.errors.length, 1);
                assert.strictEqual(reporter.calls.errors[0][0], "sendAviewCommands");
                assert.strictEqual(reporter.calls.errors[0][1].error_type, "connection");
            } finally {
                errors.restore();
                await new Promise((resolve) => mock.resume(resolve));
            }
        });

        test("no reply: times out, tells the user, one telemetry error event, done once", async () => {
            mock.configure({ silent: "all" });
            restoreSettings = stubSettings({ aviewRunTimeoutSeconds: 0.2 });
            const errors = captureErrors();
            const reporter = makeReporter();
            try {
                const calls = [];
                sendAviewCommands(output_channel, "x", (...a) => calls.push(a), reporter);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(errors.messages.length, 1);
                assert.ok(errors.messages[0].includes("did not reply"), errors.messages[0]);
                assert.strictEqual(reporter.calls.errors.length, 1);
                assert.strictEqual(reporter.calls.errors[0][0], "sendAviewCommands");
            } finally {
                errors.restore();
            }
        });

        test("rejected command: shows which command, done once, no connection error", async () => {
            mock.configure({ cmdCode: 1 });
            const errors = captureErrors();
            const reporter = makeReporter();
            try {
                const calls = [];
                sendAviewCommands(output_channel, "bogus cmd", (...a) => calls.push(a), reporter);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.deepStrictEqual(errors.messages, [
                    "The following command could not be run in Adams View: bogus cmd",
                ]);
                // Adams' rejection is reported (telemetry 4/6): one error event with
                // the parsed reply code, never the command text.
                assert.strictEqual(reporter.calls.errors.length, 1);
                assert.strictEqual(reporter.calls.errors[0][0], "sendAviewCommands");
                assert.strictEqual(reporter.calls.errors[0][1].error_type, "adams_rejected");
                assert.strictEqual(reporter.calls.errors[0][1].adams_reply_code, "1");
                assert.ok(!JSON.stringify(reporter.calls).includes("bogus"));
            } finally {
                errors.restore();
            }
        });

        test("success: no error shown", async () => {
            const errors = captureErrors();
            try {
                const calls = [];
                sendAviewCommands(output_channel, "ok cmd", (...a) => calls.push(a), null);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.deepStrictEqual(errors.messages, []);
                assert.deepStrictEqual(mock.requests, [{ type: "cmd", text: "ok cmd" }]);
            } finally {
                errors.restore();
            }
        });

        test("works with no reporter on a refused connection", async () => {
            await new Promise((resolve) => mock.refuse(resolve));
            const errors = captureErrors();
            try {
                const calls = [];
                sendAviewCommands(output_channel, "x", (...a) => calls.push(a));
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
            } finally {
                errors.restore();
                await new Promise((resolve) => mock.resume(resolve));
            }
        });
    });

    suite("run_selection", () => {
        const tempFiles = [];
        async function openDoc(name, content, language) {
            const file = path.join(os.tmpdir(), `hardening_${process.pid}_${name}`);
            fs.writeFileSync(file, content);
            tempFiles.push(file);
            const document = await vscode.workspace.openTextDocument(file);
            if (language && document.languageId !== language) {
                await vscode.languages.setTextDocumentLanguage(document, language);
            }
            await vscode.window.showTextDocument(document);
            return document;
        }
        function run(entire_file, reporter = null) {
            const calls = [];
            run_selection(output_channel, entire_file, reporter, (...a) => calls.push(a))();
            return calls;
        }

        suiteTeardown(async () => {
            await vscode.commands.executeCommand("workbench.action.closeAllEditors");
            for (const f of tempFiles) {
                try {
                    fs.rmSync(f, { force: true });
                } catch (e) {
                    // best effort cleanup of a scratch file
                }
            }
        });

        test("no active editor: no TypeError, error shown, done once", async () => {
            await vscode.commands.executeCommand("workbench.action.closeAllEditors");
            assert.strictEqual(vscode.window.activeTextEditor, undefined);
            const errors = captureErrors();
            try {
                const calls = run(false);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(errors.messages.length, 1);
                assert.ok(errors.messages[0].includes("no active editor"), errors.messages[0]);
                assert.strictEqual(mock.requests.length, 0);
            } finally {
                errors.restore();
            }
        });

        test("wrong language: error shown, done called once, nothing sent", async () => {
            await openDoc("notes.txt", "just text", "plaintext");
            const errors = captureErrors();
            try {
                const calls = run(true);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.deepStrictEqual(errors.messages, ["The current file is not an Adams or Python file"]);
                assert.strictEqual(mock.requests.length, 0);
            } finally {
                errors.restore();
            }
        });

        test("python file with Adams up: sends the file, done once", async () => {
            await openDoc("ok.py", "print('hi')", "python");
            const errors = captureErrors();
            try {
                const calls = run(true);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.deepStrictEqual(errors.messages, []);
                assert.strictEqual(mock.requests.length, 1);
                assert.ok(/^file python read file_name = ".*ok\.py"$/.test(mock.requests[0].text));
            } finally {
                errors.restore();
            }
        });

        test("$_self with Adams down: does not hang, shows the error, runs nothing", async () => {
            await openDoc("self.cmd", "marker create marker=$_self.m1\n", "adams_cmd");
            const deadPort = await new Promise((resolve) => getClosedPort(resolve));
            restorePort();
            restorePort = stubAviewPort(deadPort);
            const errors = captureErrors();
            const reporter = makeReporter();
            try {
                const calls = run(true, reporter);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(errors.messages.length, 1);
                assert.ok(errors.messages[0].startsWith("No connection to Adams View"), errors.messages[0]);
                // The run was skipped, so no run telemetry either.
                assert.deepStrictEqual(reporter.calls.telemetry, []);
            } finally {
                errors.restore();
            }
        });

        test("$_self with a hung Adams: gives up after the timeout", async () => {
            await openDoc("self_hang.cmd", "marker create marker=$_self.m1\n", "adams_cmd");
            mock.configure({ silent: "all" });
            restoreSettings = stubSettings({ aviewTimeoutSeconds: 0.2 });
            const errors = captureErrors();
            try {
                const calls = run(true);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(errors.messages.length, 1);
            } finally {
                errors.restore();
            }
        });

        test("$_self with Adams up: library check, create, then run", async () => {
            await openDoc("self_ok.cmd", "marker create marker=$_self.m1\n", "adams_cmd");
            const errors = captureErrors();
            try {
                const calls = run(true);
                await waitForCalls(calls);
                assert.strictEqual(calls.length, 1);
                assert.deepStrictEqual(errors.messages, []);
                const sent = mock.requests.filter((r) => r.type !== "ack");
                assert.strictEqual(sent.length, 3);
                assert.strictEqual(sent[0].type, "query");
                assert.strictEqual(sent[1].text, "library create library=.vscode");
                assert.ok(sent[2].text.startsWith("file command read file_name ="), sent[2].text);
            } finally {
                errors.restore();
            }
        });
    });
});
