/**
 * Tests for test/mock_command_server.js (the Adams command-server mock) and,
 * through it, the happy paths of src/aview.ts.js. No Adams required.
 *
 * Each failure hook has its own test here so that suites built on the mock
 * (t_7a73f6b9 and later) can trust it.
 */
const assert = require("assert");
const net = require("net");
const vscode = require("vscode");
const { execute_cmd, evaluate_exp, getPort } = require("../src/aview.ts.js");
const {
    createMockCommandServer,
    getClosedPort,
    stubAviewPort,
    renderQueryReply,
} = require("./mock_command_server.js");

/**
 * Raw protocol client. Resolves after `waitMs` of silence (or on close/error)
 * with everything observed: chunks (with arrival times), whether the server
 * closed, and any socket error code.
 *
 * `script` is a function (client, events) called on connect; it may write.
 * `onData` is called per chunk with (text, client) so a test can answer "OK".
 *
 * @param {number} port
 * @param {{send?: string, onData?: (text: string, client: import("net").Socket) => void, waitMs?: number, expectReply?: boolean}} [options]
 */
function talk(port, { send, onData = () => {}, waitMs = 300, expectReply = true } = {}) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const result = { chunks: [], closed: false, error: null };
        const client = new net.Socket();
        let timer;
        const finish = () => {
            clearTimeout(timer);
            client.destroy();
            result.text = result.chunks.map((c) => c.text).join("");
            resolve(result);
        };
        const rearm = () => {
            clearTimeout(timer);
            // Until the first chunk, wait generously (a loaded host can be slow);
            // after it, or when silence is the expectation, use the short window.
            const wait = expectReply && result.chunks.length === 0 ? 2000 : waitMs;
            timer = setTimeout(finish, wait);
        };
        client.on("data", (d) => {
            result.chunks.push({ text: d.toString(), at: Date.now() - t0 });
            onData(d.toString(), client);
            rearm();
        });
        client.on("close", () => {
            result.closed = true;
            finish();
        });
        client.on("error", (e) => {
            // @ts-expect-error Node errors carry `code`; Error has no such property in the typings
            result.error = e.code || e.message;
            // Writing the "OK" ack to a socket the server already closed
            // surfaces as a reset before 'close'; that still means "closed".
            if (["ECONNRESET", "EPIPE"].includes(result.error)) {
                result.closed = true;
            }
            finish();
        });
        client.connect(port, "127.0.0.1", () => {
            if (send) {
                client.write(send);
            }
            rearm();
        });
    });
}

const ackOk = (text, client) => {
    if (text.startsWith("query:")) {
        client.write("OK");
    }
};

suite("mock_command_server", function () {
    const mock = createMockCommandServer();
    let restorePort = null;

    suiteSetup((done) => mock.start(done));
    suiteTeardown((done) => mock.stop(done));

    setup(() => {
        mock.reset();
    });

    teardown((done) => {
        if (restorePort) {
            restorePort();
            restorePort = null;
        }
        // A test may have called refuse(); make sure the next one can connect.
        mock.resume(done);
    });

    suite("listener", () => {
        test("listens on an ephemeral loopback port, never 5002/5003", () => {
            assert.ok(mock.port > 0);
            assert.ok(![5002, 5003].includes(mock.port), `bound ${mock.port}`);
        });
    });

    suite("renderQueryReply", () => {
        test("single values render as the bare value", () => {
            assert.deepStrictEqual(renderQueryReply({ type: "str", values: ["rec_m"] }), {
                description: "query: str : 1 : 0",
                data: "rec_m",
            });
            assert.strictEqual(renderQueryReply({ type: "float", values: [5] }).data, "5.0");
            assert.strictEqual(renderQueryReply({ type: "int", values: [7] }).data, "7");
        });

        test("multi values render as a Python tuple with Adams' byte count", () => {
            assert.deepStrictEqual(renderQueryReply({ type: "int", values: [1, 2, 3] }), {
                description: "query: int : 3 : 12",
                data: "(1, 2, 3)",
            });
            assert.deepStrictEqual(renderQueryReply({ type: "float", values: [1.5, 2.5] }), {
                description: "query: float : 2 : 8",
                data: "(1.5, 2.5)",
            });
            assert.deepStrictEqual(renderQueryReply({ type: "str", values: ["a", "b"] }), {
                description: "query: str : 2 : 0",
                data: "('a', 'b')",
            });
        });

        test("rawData overrides the rendered data line", () => {
            assert.strictEqual(
                renderQueryReply({ type: "int", values: [1, 2, 3], rawData: "1, 2, 3" }).data,
                "1, 2, 3",
            );
        });
    });

    suite("protocol", () => {
        test("cmd replies 'cmd: 0' and records the request", async () => {
            const r = await talk(mock.port, { send: "cmd model create model=m" });
            assert.strictEqual(r.text, "cmd: 0");
            assert.deepStrictEqual(mock.requests, [{ type: "cmd", text: "model create model=m" }]);
        });

        test("cmd reply code is configurable (number and function)", async () => {
            mock.configure({ cmdCode: 1 });
            assert.strictEqual((await talk(mock.port, { send: "cmd x" })).text, "cmd: 1");

            mock.configure({ cmdCode: (text) => (text.includes("bad") ? 7 : 0) });
            assert.strictEqual((await talk(mock.port, { send: "cmd bad thing" })).text, "cmd: 7");
            const good = await talk(mock.port, { send: "cmd good thing" });
            assert.strictEqual(good.text, "cmd: 0", `error=${good.error} closed=${good.closed}`);
        });

        test("query sends the description, waits for OK, then sends the data", async () => {
            mock.configure({ queries: { ".m.name": { type: "str", values: ["m"] } } });

            // Without OK, only the description arrives.
            const noAck = await talk(mock.port, { send: "query .m.name" });
            assert.strictEqual(noAck.text, "query: str : 1 : 0");

            // With OK, the data follows as a separate chunk.
            const acked = await talk(mock.port, { send: "query .m.name", onData: ackOk });
            assert.deepStrictEqual(
                acked.chunks.map((c) => c.text),
                ["query: str : 1 : 0", "m"],
            );
            assert.ok(mock.requests.some((q) => q.type === "ack" && q.text === "OK"));
        });

        test("query answers from a function and falls back to defaultQuery", async () => {
            mock.configure({
                query: (exp) => (exp === "a" ? { type: "int", values: [5] } : null),
                defaultQuery: { type: "str", values: ["dflt"] },
            });
            assert.strictEqual(
                (await talk(mock.port, { send: "query a", onData: ackOk })).text,
                "query: int : 1 : 0" + "5",
            );
            assert.strictEqual(
                (await talk(mock.port, { send: "query zzz", onData: ackOk })).text,
                "query: str : 1 : 0dflt",
            );
        });

        test("reset() restores defaults and clears recorded requests", async () => {
            mock.configure({ cmdCode: 9 });
            await talk(mock.port, { send: "cmd x" });
            mock.reset();
            assert.strictEqual(mock.requests.length, 0);
            assert.strictEqual((await talk(mock.port, { send: "cmd x" })).text, "cmd: 0");
        });
    });

    suite("failure hooks", () => {
        test("refuse(): connections get ECONNREFUSED; resume() restores service", (done) => {
            mock.refuse(async () => {
                try {
                    const refused = await talk(mock.port, { send: "cmd x" });
                    assert.strictEqual(refused.error, "ECONNREFUSED");
                    assert.strictEqual(refused.chunks.length, 0);
                    mock.resume(async () => {
                        try {
                            assert.strictEqual((await talk(mock.port, { send: "cmd x" })).text, "cmd: 0");
                            done();
                        } catch (e) {
                            done(e);
                        }
                    });
                } catch (e) {
                    done(e);
                }
            });
        });

        test("getClosedPort(): a dead port refuses connections", (done) => {
            getClosedPort(async (port) => {
                try {
                    const r = await talk(port, { send: "cmd x" });
                    assert.strictEqual(r.error, "ECONNREFUSED");
                    done();
                } catch (e) {
                    done(e);
                }
            });
        });

        test("split: a reply arrives as several TCP chunks that reassemble", async () => {
            mock.configure({ split: { size: 2, gapMs: 30 } });
            const r = await talk(mock.port, { send: "cmd x" });
            assert.ok(r.chunks.length > 1, `expected several chunks, got ${r.chunks.length}`);
            assert.strictEqual(r.text, "cmd: 0");
        });

        test("split: explicit sizes split the description mid-token", async () => {
            mock.configure({
                split: { sizes: [7, 3], gapMs: 30 },
                queries: { x: { type: "int", values: [4] } },
            });
            const r = await talk(mock.port, { send: "query x", onData: () => {} });
            assert.deepStrictEqual(
                r.chunks.map((c) => c.text),
                ["query: ", "int", " : 1 : 0"],
            );
        });

        test("delay: nothing is sent until delayMs has passed", async () => {
            mock.configure({ delayMs: 250 });
            const r = await talk(mock.port, { send: "cmd x", waitMs: 600 });
            assert.strictEqual(r.text, "cmd: 0");
            assert.ok(r.chunks[0].at >= 230, `reply came after ${r.chunks[0].at} ms`);
        });

        test("silent 'all': request is read but no reply is ever sent, socket stays open", async () => {
            mock.configure({ silent: "all" });
            const r = await talk(mock.port, { send: "cmd x", waitMs: 300, expectReply: false });
            assert.strictEqual(r.chunks.length, 0);
            assert.strictEqual(r.closed, false);
            assert.deepStrictEqual(mock.requests, [{ type: "cmd", text: "x" }]);
        });

        test("silent 'data': description is sent, data line is withheld after OK", async () => {
            mock.configure({ silent: "data" });
            const r = await talk(mock.port, { send: "query x", onData: ackOk, waitMs: 300 });
            assert.strictEqual(r.text, "query: int : 1 : 0");
            assert.strictEqual(r.closed, false);
            assert.ok(mock.requests.some((q) => q.type === "ack" && q.text === "OK"));
        });

        test("close 'onRequest': connection closes with no reply", async () => {
            mock.configure({ close: "onRequest" });
            const r = await talk(mock.port, { send: "cmd x" });
            assert.strictEqual(r.chunks.length, 0);
            assert.strictEqual(r.closed, true);
        });

        test("close 'afterDescription': description arrives, then the socket closes", async () => {
            mock.configure({ close: "afterDescription" });
            const r = await talk(mock.port, { send: "query x", onData: ackOk });
            assert.strictEqual(r.text, "query: int : 1 : 0");
            assert.strictEqual(r.closed, true);
        });

        test("close 'midReply': only half of the description arrives before the close", async () => {
            mock.configure({ close: "midReply" });
            const r = await talk(mock.port, { send: "query x", onData: ackOk });
            const full = "query: int : 1 : 0";
            assert.ok(r.text.length > 0 && r.text.length < full.length, `got "${r.text}"`);
            assert.ok(full.startsWith(r.text));
            assert.strictEqual(r.closed, true);
        });

        test("stop() destroys open connections and closes the listener", (done) => {
            const local = createMockCommandServer();
            local.start(() => {
                const c = new net.Socket();
                c.connect(local.port, "127.0.0.1", () => {
                    c.on("close", () => {
                        const probe = new net.Socket();
                        probe.on("error", (e) => {
                            try {
                                // @ts-expect-error Node errors carry `code`; Error has no such property in the typings
                                assert.strictEqual(e.code, "ECONNREFUSED");
                                done();
                            } catch (err) {
                                done(err);
                            }
                        });
                        probe.connect(local.port, "127.0.0.1");
                    });
                    local.stop();
                });
            });
        });
    });

    suite("stubAviewPort", () => {
        test("getPort() follows the stub and other settings pass through", () => {
            const cfg = () => vscode.workspace.getConfiguration("msc-adams");
            const realLaunch = cfg().get("adamsLaunchCommand");
            restorePort = stubAviewPort(mock.port);

            assert.strictEqual(getPort(), mock.port);
            assert.strictEqual(cfg().get("adamsLaunchCommand"), realLaunch);
            // Other sections are untouched.
            assert.notStrictEqual(vscode.workspace.getConfiguration("python"), undefined);
        });

        test("the restore function puts the real getConfiguration back", () => {
            const original = vscode.workspace.getConfiguration;
            const restore = stubAviewPort(mock.port);
            assert.notStrictEqual(vscode.workspace.getConfiguration, original);
            restore();
            assert.strictEqual(vscode.workspace.getConfiguration, original);
        });
    });

    suite("src/aview.ts.js against the mock (happy paths)", () => {
        setup(() => {
            restorePort = stubAviewPort(mock.port);
        });

        function runCmd(cmd) {
            return new Promise((resolve) => {
                const logs = [];
                execute_cmd(cmd, (m) => logs.push(m), () => resolve(logs));
            });
        }

        function runQuery(exp) {
            return new Promise((resolve) => evaluate_exp(exp, () => {}, resolve));
        }

        test("execute_cmd reports success on 'cmd: 0'", async () => {
            const logs = await runCmd("model create model=m");
            assert.deepStrictEqual(logs, ["Command successful: 'model create model=m'"]);
            assert.deepStrictEqual(mock.requests, [{ type: "cmd", text: "model create model=m" }]);
        });

        test("execute_cmd logs an unexpected reply on a non-zero code", async () => {
            mock.configure({ cmdCode: 1 });
            const logs = await runCmd("bogus");
            assert.strictEqual(logs.length, 1);
            assert.ok(logs[0].startsWith("Unexpected response from Adams View: cmd: 1"), logs[0]);
        });

        test("execute_cmd logs the error and still calls done when refused", (done) => {
            mock.refuse(async () => {
                try {
                    const logs = await runCmd("x");
                    assert.strictEqual(logs.length, 1);
                    // On Node >= 20 a refused `localhost` connect (::1 and 127.0.0.1)
                    // is an AggregateError, whose toString() has no ECONNREFUSED.
                    assert.ok(/ECONNREFUSED|AggregateError/.test(logs[0]), logs[0]);
                    done();
                } catch (e) {
                    done(e);
                }
            });
        });

        test("evaluate_exp returns int, float and string values", async () => {
            mock.configure({
                queries: {
                    n: { type: "int", values: [7] },
                    f: { type: "float", values: [2.5] },
                    s: { type: "str", values: ["hello"] },
                },
            });
            assert.strictEqual(await runQuery("n"), 7);
            assert.strictEqual(await runQuery("f"), 2.5);
            assert.strictEqual(await runQuery("s"), "hello");
        });

        test("evaluate_exp maps on/off/yes/no strings to booleans", async () => {
            mock.configure({ queries: { b: { type: "str", values: ["on"] } } });
            assert.strictEqual(await runQuery("b"), true);
            mock.configure({ queries: { b: { type: "str", values: ["no"] } } });
            assert.strictEqual(await runQuery("b"), false);
        });

        test("evaluate_exp unwraps the faithful default tuple repr (no rawData)", async () => {
            mock.configure({
                queries: {
                    ints: { type: "int", values: [1, 2, 3] },
                    strs: { type: "str", values: ["a", "b"] },
                },
            });
            assert.deepStrictEqual(await runQuery("ints"), [1, 2, 3]);
            assert.deepStrictEqual(await runQuery("strs"), ["a", "b"]);
        });

        test("evaluate_exp joins multi-value data on ', ' (the form parseData documents)", async () => {
            mock.configure({ queries: { v: { type: "int", values: [1, 2, 3], rawData: "1, 2, 3" } } });
            assert.deepStrictEqual(await runQuery("v"), [1, 2, 3]);
        });
    });
});
