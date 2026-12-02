/**
 * Tests for src/cmd_lsp_client.ts.js
 *
 * Verifies module exports, file-watcher creation, and config-change restart
 * behaviour without requiring Adams View.
 */

const assert = require("assert");
const path = require("path");
const { cmd_lsp_client } = require("../src/cmd_lsp_client.ts.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockOutputChannel() {
    return { appendLine: () => {} };
}

function makeMockContext(subscriptions) {
    return {
        // extensionPath must point to the actual repo root so the bundled
        // lsp_server.py path construction in _start_client doesn't throw.
        extensionPath: path.join(__dirname, ".."),
        subscriptions: subscriptions || [],
    };
}

// ---------------------------------------------------------------------------
// Fake LanguageClient injection via require.cache
//
// cmd_lsp_client uses dynamic require("vscode-languageclient/node") inside the
// factory body, so replacing the cache entry before calling the factory causes
// all subsequent LanguageClient constructions to use the fake.
// ---------------------------------------------------------------------------

const LC_CACHE_KEY = require.resolve("vscode-languageclient/node");

function makeFakeLcModule(stop_promise_fn) {
    let constructions = 0;
    let stop_calls = 0;
    const instances = [];

    function FakeLanguageClient() {
        constructions++;
        instances.push(this);
    }
    FakeLanguageClient.prototype.start = function() { return Promise.resolve(); };
    FakeLanguageClient.prototype.stop  = function() {
        stop_calls++;
        return stop_promise_fn ? stop_promise_fn() : Promise.resolve();
    };

    return {
        module: {
            id: LC_CACHE_KEY,
            filename: LC_CACHE_KEY,
            loaded: true,
            children: [],
            paths: [],
            exports: { LanguageClient: FakeLanguageClient, TransportKind: { stdio: 0 } },
        },
        get constructions() { return constructions; },
        get stop_calls()    { return stop_calls; },
        instances,
    };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

suite("cmd_lsp_client", () => {
    test("module exports cmd_lsp_client factory function", () => {
        assert.strictEqual(typeof cmd_lsp_client, "function");
    });

    test("factory returns object with start and stop methods", () => {
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null);
        assert.strictEqual(typeof lsp.start, "function");
        assert.strictEqual(typeof lsp.stop, "function");
    });

    test("stop is a no-op before start is called", () => {
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null);
        // Must not throw and must return undefined (no client to stop)
        const result = lsp.stop();
        assert.ok(result === undefined);
    });
});

// ---------------------------------------------------------------------------
// Generation counter — restart safety
// ---------------------------------------------------------------------------

suite("cmd_lsp_client restart generation counter", () => {
    let saved_lc_cache;

    setup(function() {
        saved_lc_cache = require.cache[LC_CACHE_KEY];
    });

    teardown(function() {
        require.cache[LC_CACHE_KEY] = saved_lc_cache;
    });

    test("start() constructs exactly one LanguageClient", function() {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;

        const ctx = makeMockContext();
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null);
        lsp.start(ctx);

        assert.strictEqual(fake.constructions, 1,
            "start() should construct exactly one LanguageClient");

        lsp.stop();
    });

    test("start() pushes client and config listener to context.subscriptions", function() {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;

        const subscriptions = [];
        const ctx = makeMockContext(subscriptions);
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null);
        lsp.start(ctx);

        assert.ok(subscriptions.length >= 2,
            "start() should push the LanguageClient and the config listener to subscriptions");

        lsp.stop();
    });

    test("stop() after start() calls client.stop() and returns its promise", function(done) {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;

        const ctx = makeMockContext();
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null);
        lsp.start(ctx);

        const result = lsp.stop();

        assert.ok(result instanceof Promise,
            "stop() should return the Promise from client.stop()");
        assert.strictEqual(fake.stop_calls, 1,
            "stop() should call client.stop() exactly once");

        result.then(function() { done(); });
    });

    test("generation counter: rapid restarts fire only one _start_client", function(done) {
        // _restart() is an internal function only reachable via the config-change
        // listener (which fires when the user edits settings). Triggering real VS Code
        // config-change events from tests would require mutating user settings, so we
        // verify the generation counter closure logic directly here.
        //
        // The production _restart() closure is:
        //   const generation = ++restart_generation;
        //   stop_promise.catch(...).then(() => {
        //       if (generation === restart_generation) { _start_client(); }
        //   });
        // This test proves that pattern is correct: only the last closure fires.
        let stop_resolvers = [];
        let restart_generation = 0;
        let start_client_calls = 0;

        function _start_client() { start_client_calls++; }

        function _restart() {
            const generation = ++restart_generation;
            // Simulate a deferred stop (the exact shape used in cmd_lsp_client)
            const deferred_stop = new Promise(function(resolve) {
                stop_resolvers.push(resolve);
            });
            deferred_stop
                .catch(function() {})
                .then(function() {
                    if (generation === restart_generation) {
                        _start_client();
                    }
                });
        }

        // Three rapid restarts before any stop resolves
        _restart();
        _restart();
        _restart();

        // Fire the first two stops — they should be stale (generation 1 and 2)
        stop_resolvers[0]();
        stop_resolvers[1]();

        // Give microtasks a chance to run
        setImmediate(function() {
            assert.strictEqual(start_client_calls, 0,
                "generations 1 and 2 should not start a client — they are stale");

            // Fire the latest stop (generation 3)
            stop_resolvers[2]();

            setImmediate(function() {
                assert.strictEqual(start_client_calls, 1,
                    "only the latest restart generation (3) should start a client");
                done();
            });
        });
    });
});


// ---------------------------------------------------------------------------
// Telemetry: lsp_started / lsp_start_failed enrichment, probe, notification
// ---------------------------------------------------------------------------

function makeRecordingReporter(opts) {
    const o = opts || {};
    const calls = [];
    return {
        calls,
        sendTelemetryEvent: (name, props, meas) => {
            if (o.throws) {
                throw new Error("reporter boom");
            }
            calls.push({ kind: "event", name, props, meas });
        },
        sendTelemetryErrorEvent: (name, props, meas) => {
            if (o.throws) {
                throw new Error("reporter boom");
            }
            calls.push({ kind: "error", name, props, meas });
        },
    };
}

function makeControllableLcModule() {
    const instances = [];
    function FakeLanguageClient(id, name, server_options, client_options) {
        this.server_options = server_options;
        this.client_options = client_options;
        this.start_deferred = {};
        this.start_promise = new Promise((resolve, reject) => {
            this.start_deferred.resolve = resolve;
            this.start_deferred.reject = reject;
        });
        instances.push(this);
    }
    FakeLanguageClient.prototype.start = function () {
        return this.start_promise;
    };
    FakeLanguageClient.prototype.stop = function () {
        return Promise.resolve();
    };
    return {
        instances,
        module: {
            id: LC_CACHE_KEY,
            filename: LC_CACHE_KEY,
            loaded: true,
            children: [],
            paths: [],
            exports: { LanguageClient: FakeLanguageClient, TransportKind: { stdio: 0 } },
        },
    };
}

const PROBE_OK_310 = {
    path_kind: "bare_name",
    python_version: "3.10.4",
    python_probe_result: "ok",
    python_meets_min: "false",
    python_implementation: "CPython",
};
const PROBE_OK_312 = Object.assign({}, PROBE_OK_310, {
    python_version: "3.12.1",
    python_meets_min: "true",
});

function tick(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms === undefined ? 5 : ms));
}

suite("cmd_lsp_client telemetry", () => {
    let saved_lc_cache;
    let lc;

    setup(function () {
        saved_lc_cache = require.cache[LC_CACHE_KEY];
        lc = makeControllableLcModule();
        require.cache[LC_CACHE_KEY] = lc.module;
    });

    teardown(function () {
        require.cache[LC_CACHE_KEY] = saved_lc_cache;
    });

    function make(reporter, probe_result) {
        const notifications = [];
        const lsp = cmd_lsp_client(makeMockOutputChannel(), reporter, {
            probe_python: (p, done) => {
                if (probe_result) {
                    done(probe_result);
                }
            },
            notify: (m) => notifications.push(m),
            exit_grace_ms: 0,
        });
        return { lsp, notifications };
    }

    test("lsp_started carries probe properties, python_path_source and ms_to_start", async () => {
        const reporter = makeRecordingReporter();
        const { lsp } = make(reporter, PROBE_OK_312);
        lsp.start(makeMockContext());
        lc.instances[0].start_deferred.resolve();
        await tick();

        const started = reporter.calls.find((c) => c.name === "lsp_started");
        assert.ok(started, "lsp_started sent");
        assert.strictEqual(started.kind, "event");
        assert.strictEqual(started.props.python_version, "3.12.1");
        assert.strictEqual(started.props.python_probe_result, "ok");
        assert.strictEqual(started.props.python_meets_min, "true");
        assert.strictEqual(started.props.path_kind, "bare_name");
        assert.ok(started.props.python_path_source);
        assert.ok(Object.keys(started.props).length > 0, "properties must never be empty");
        assert.strictEqual(typeof started.meas.ms_to_start, "number");
        lsp.stop();
    });

    test("lsp_started waits for a slow probe, and client start is not delayed by it", async () => {
        const reporter = makeRecordingReporter();
        let finish_probe;
        const lsp = cmd_lsp_client(makeMockOutputChannel(), reporter, {
            probe_python: (p, done) => {
                finish_probe = done;
            },
            notify: () => {},
            exit_grace_ms: 0,
        });
        lsp.start(makeMockContext());
        assert.strictEqual(lc.instances.length, 1, "client constructed before the probe returns");
        lc.instances[0].start_deferred.resolve();
        await tick();
        assert.strictEqual(
            reporter.calls.filter((c) => c.name === "lsp_started").length,
            0,
            "event is held until the probe completes",
        );
        finish_probe(PROBE_OK_312);
        const started = reporter.calls.find((c) => c.name === "lsp_started");
        assert.ok(started && started.props.python_version === "3.12.1");
        lsp.stop();
    });

    test("lsp_start_failed: category, message never 'undefined', ms_to_failure, no path", async () => {
        const reporter = makeRecordingReporter();
        const { lsp } = make(reporter, PROBE_OK_312);
        lsp.start(makeMockContext());
        // the library rejects with a plain string for spawn failures (err.message is undefined)
        lc.instances[0].start_deferred.reject(
            "Launching server using command C:\\Users\\jdoe\\python.exe failed. Error: spawn C:\\Users\\jdoe\\python.exe ENOENT",
        );
        await tick(20);

        const failed = reporter.calls.find((c) => c.name === "lsp_start_failed");
        assert.ok(failed, "lsp_start_failed sent");
        assert.strictEqual(failed.kind, "error");
        assert.strictEqual(failed.props.error_category, "spawn_enoent");
        assert.notStrictEqual(failed.props.error_message, "undefined");
        assert.ok(!failed.props.error_message.includes("jdoe"), failed.props.error_message);
        assert.strictEqual(failed.props.python_probe_result, "ok");
        assert.strictEqual(typeof failed.meas.ms_to_failure, "number");
        lsp.stop();
    });

    test("lsp_start_failed: undefined rejection is categorised unknown, message not 'undefined'", async () => {
        const reporter = makeRecordingReporter();
        const { lsp } = make(reporter, PROBE_OK_312);
        lsp.start(makeMockContext());
        lc.instances[0].start_deferred.reject(undefined);
        await tick(20);
        const failed = reporter.calls.find((c) => c.name === "lsp_start_failed");
        assert.strictEqual(failed.props.error_category, "unknown");
        assert.notStrictEqual(failed.props.error_message, "undefined");
        lsp.stop();
    });

    test("lsp_start_failed: stderr + exit code captured via the client's outputChannel, never sent raw", async () => {
        const reporter = makeRecordingReporter();
        const { lsp } = make(reporter, PROBE_OK_312);
        lsp.start(makeMockContext());
        const channel = lc.instances[0].client_options.outputChannel;
        channel.append(
            "Traceback (most recent call last):\n  File \"C:\\Users\\jdoe\\x.py\"\nModuleNotFoundError: No module named 'pygls'\n",
        );
        channel.appendLine("[Error - 1:00:00 PM] Server process exited with code 1.");
        lc.instances[0].start_deferred.reject(
            new Error("Pending response rejected since connection got disposed"),
        );
        await tick(20);
        const failed = reporter.calls.find((c) => c.name === "lsp_start_failed");
        assert.strictEqual(failed.props.error_category, "import_error");
        assert.strictEqual(failed.props.server_exit_code, "1");
        for (const v of Object.values(failed.props)) {
            assert.ok(!String(v).includes("jdoe"), "raw stderr must not be sent");
            assert.ok(!String(v).includes("Traceback"), "raw stderr must not be sent");
        }
        lsp.stop();
    });

    test("lsp_start_failed on Python < 3.11 is python_too_old", async () => {
        const reporter = makeRecordingReporter();
        const { lsp } = make(reporter, PROBE_OK_310);
        lsp.start(makeMockContext());
        lc.instances[0].start_deferred.reject(
            new Error("Pending response rejected since connection got disposed"),
        );
        await tick(20);
        const failed = reporter.calls.find((c) => c.name === "lsp_start_failed");
        assert.strictEqual(failed.props.error_category, "python_too_old");
        assert.strictEqual(failed.props.python_version, "3.10.4");
        lsp.stop();
    });

    test("a throwing reporter does not break start or failure handling", async () => {
        const { lsp } = make(makeRecordingReporter({ throws: true }), PROBE_OK_312);
        assert.doesNotThrow(() => lsp.start(makeMockContext()));
        lc.instances[0].start_deferred.resolve();
        await tick();

        const lsp2 = make(makeRecordingReporter({ throws: true }), PROBE_OK_312).lsp;
        assert.doesNotThrow(() => lsp2.start(makeMockContext()));
        lc.instances[1].start_deferred.reject(new Error("write EPIPE"));
        await tick(20);
        lsp.stop();
        lsp2.stop();
    });

    test("works with no reporter (null)", async () => {
        const { lsp } = make(null, PROBE_OK_312);
        assert.doesNotThrow(() => lsp.start(makeMockContext()));
        lc.instances[0].start_deferred.reject(new Error("write EPIPE"));
        await tick(20);
        lsp.stop();
    });

    test("a probe that throws synchronously does not stop the client from starting", () => {
        const lsp = cmd_lsp_client(makeMockOutputChannel(), makeRecordingReporter(), {
            probe_python: () => {
                throw new Error("probe boom");
            },
            notify: () => {},
            exit_grace_ms: 0,
        });
        assert.doesNotThrow(() => lsp.start(makeMockContext()));
        assert.strictEqual(lc.instances.length, 1);
        lsp.stop();
    });

    test("too-old Python: output-channel message and exactly one notification", () => {
        const lines = [];
        const notifications = [];
        const lsp = cmd_lsp_client({ appendLine: (l) => lines.push(l) }, null, {
            probe_python: (p, done) => done(PROBE_OK_310),
            notify: (m) => notifications.push(m),
            exit_grace_ms: 0,
        });
        lsp.start(makeMockContext());
        assert.strictEqual(notifications.length, 1);
        assert.ok(notifications[0].includes("3.10.4"));
        assert.ok(lines.some((l) => l.includes("3.11")));
        lsp.stop();
    });

    test("a healthy Python raises no notification", () => {
        const { lsp, notifications } = make(null, PROBE_OK_312);
        lsp.start(makeMockContext());
        assert.strictEqual(notifications.length, 0);
        lsp.stop();
    });
});
