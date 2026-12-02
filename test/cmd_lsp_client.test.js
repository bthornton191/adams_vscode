// @ts-nocheck -- this suite replaces vscode/module APIs with partial fakes (OutputChannel, WorkspaceConfiguration,
// NodeModule, read-only events); typing each fake would add ~37 per-line suppressions.
/**
 * Tests for src/cmd_lsp_client.ts.js
 *
 * Verifies module exports, file-watcher creation, and config-change restart
 * behaviour without requiring Adams View.
 */

const assert = require("assert");
const path = require("path");
const vscode = require("vscode");
const { cmd_lsp_client } = require("../src/cmd_lsp_client.ts.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockOutputChannel() {
    return { appendLine: () => {} };
}

// The Python extension is installed in the real extension host, so without this
// the interpreter lookup would be async and depend on the host's Python state.
// Tests that don't exercise interpreter selection pin it to "no Python extension".
const NO_PY_API = { get_python_api: () => undefined };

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
    // Records (id, name, serverOptions, clientOptions) for every construction.
    const calls = [];

    function FakeLanguageClient(id, name, serverOptions, clientOptions) {
        constructions++;
        instances.push(this);
        calls.push({ id, name, serverOptions, clientOptions });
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
        calls,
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
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
        assert.strictEqual(typeof lsp.start, "function");
        assert.strictEqual(typeof lsp.stop, "function");
    });

    test("stop is a no-op before start is called", () => {
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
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
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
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
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
        lsp.start(ctx);

        assert.ok(subscriptions.length >= 2,
            "start() should push the LanguageClient and the config listener to subscriptions");

        lsp.stop();
    });

    test("stop() after start() calls client.stop() and returns its promise", function(done) {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;

        const ctx = makeMockContext();
        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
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
// linter.severity — passed as a CLI arg, applied live (no restart)
// ---------------------------------------------------------------------------

suite("cmd_lsp_client linter.severity", () => {
    let saved_lc_cache;
    let saved_get_configuration;
    let saved_on_did_change;
    let config_listener;
    let severity_value;

    function setup_stubs() {
        config_listener = null;
        // linter.enabled must be truthy or _start_client returns early.
        vscode.workspace.getConfiguration = (section) => ({
            get(key) {
                if (section === "msc-adams" && key === "linter.enabled") {
                    return true;
                }
                if (section === "msc-adams" && key === "linter.severity") {
                    return severity_value;
                }
                return undefined;
            },
        });
        vscode.workspace.onDidChangeConfiguration = (listener) => {
            config_listener = listener;
            return { dispose() {} };
        };
    }

    function config_event(changed_key) {
        return {
            affectsConfiguration: (k) => k === changed_key || changed_key.startsWith(k + "."),
        };
    }

    setup(function () {
        saved_lc_cache = require.cache[LC_CACHE_KEY];
        saved_get_configuration = vscode.workspace.getConfiguration;
        saved_on_did_change = vscode.workspace.onDidChangeConfiguration;
        severity_value = undefined;
        setup_stubs();
    });

    teardown(function () {
        require.cache[LC_CACHE_KEY] = saved_lc_cache;
        vscode.workspace.getConfiguration = saved_get_configuration;
        vscode.workspace.onDidChangeConfiguration = saved_on_did_change;
    });

    ["error", "warning", "info"].forEach(function (value) {
        test(`passes --severity ${value} to the server`, function () {
            const fake = makeFakeLcModule();
            require.cache[LC_CACHE_KEY] = fake.module;
            severity_value = value;

            const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
            lsp.start(makeMockContext());

            assert.strictEqual(fake.calls.length, 1);
            const args = fake.calls[0].serverOptions.args;
            const i = args.indexOf("--severity");
            assert.ok(i >= 0, `--severity missing from ${JSON.stringify(args)}`);
            assert.strictEqual(args[i + 1], value);
            assert.strictEqual(args.indexOf("--severity", i + 1), -1, "--severity passed once");

            lsp.stop();
        });
    });

    test("omits --severity when the setting is unset or invalid", function () {
        for (const bad of [undefined, null, "", "bogus", 3]) {
            const fake = makeFakeLcModule();
            require.cache[LC_CACHE_KEY] = fake.module;
            severity_value = bad;

            const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
            lsp.start(makeMockContext());

            assert.ok(
                !fake.calls[0].serverOptions.args.includes("--severity"),
                `unexpected --severity for ${JSON.stringify(bad)}`,
            );
            lsp.stop();
        }
    });

    test("changing linter.severity does NOT construct a second client", function (done) {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;
        severity_value = "info";

        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
        lsp.start(makeMockContext());
        assert.strictEqual(fake.constructions, 1);
        assert.strictEqual(typeof config_listener, "function");

        severity_value = "error";
        config_listener(config_event("msc-adams.linter.severity"));

        // Let any (unexpected) stop().then(start) microtasks run.
        setImmediate(function () {
            setImmediate(function () {
                assert.strictEqual(
                    fake.constructions,
                    1,
                    "severity change must be applied live, not via a restart",
                );
                assert.strictEqual(fake.stop_calls, 0, "client must not be stopped");
                lsp.stop();
                done();
            });
        });
    });

    test("control: a restart-key change DOES construct a second client with the new severity", function (done) {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;
        severity_value = "info";

        const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
        lsp.start(makeMockContext());

        severity_value = "error";
        config_listener(config_event("msc-adams.linter.macroPaths"));

        setImmediate(function () {
            setImmediate(function () {
                assert.strictEqual(fake.constructions, 2);
                const args = fake.calls[1].serverOptions.args;
                assert.strictEqual(args[args.indexOf("--severity") + 1], "error");
                lsp.stop();
                done();
            });
        });
    });
});

// ---------------------------------------------------------------------------
// Restart vs live settings split
// ---------------------------------------------------------------------------

suite("cmd_lsp_client restart-key set", () => {
    const { MACRO_RESTART_KEYS } = require("../src/cmd_lsp_client.ts.js");
    const RESTART = [
        "msc-adams.linter.macroPaths",
        "msc-adams.linter.enabled",
        "msc-adams.linter.pythonPath",
    ];
    const LIVE = [
        "msc-adams.linter.udePaths",
        "msc-adams.linter.udeIgnorePaths",
        "msc-adams.linter.macroIgnorePaths",
        "msc-adams.linter.scanWorkspaceMacros",
        "msc-adams.linter.showMacroHint",
        "msc-adams.linter.severity",
    ];

    let saved_lc_cache;
    let saved_get_configuration;
    let saved_on_did_change;
    let config_listener;

    setup(function () {
        saved_lc_cache = require.cache[LC_CACHE_KEY];
        saved_get_configuration = vscode.workspace.getConfiguration;
        saved_on_did_change = vscode.workspace.onDidChangeConfiguration;
        vscode.workspace.getConfiguration = () => ({
            get: (key) => (key === "linter.enabled" ? true : undefined),
        });
        vscode.workspace.onDidChangeConfiguration = (listener) => {
            config_listener = listener;
            return { dispose() {} };
        };
    });

    teardown(function () {
        require.cache[LC_CACHE_KEY] = saved_lc_cache;
        vscode.workspace.getConfiguration = saved_get_configuration;
        vscode.workspace.onDidChangeConfiguration = saved_on_did_change;
    });

    test("MACRO_RESTART_KEYS is exactly macroPaths, enabled, pythonPath", function () {
        assert.deepStrictEqual([...MACRO_RESTART_KEYS].sort(), [...RESTART].sort());
    });

    function change(key) {
        config_listener({ affectsConfiguration: (k) => k === key || key.startsWith(k + ".") });
    }

    RESTART.forEach(function (key) {
        test(`changing ${key} restarts the client`, function (done) {
            const fake = makeFakeLcModule();
            require.cache[LC_CACHE_KEY] = fake.module;
            const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
            lsp.start(makeMockContext());
            change(key);
            setImmediate(function () {
                setImmediate(function () {
                    assert.strictEqual(fake.constructions, 2);
                    lsp.stop();
                    done();
                });
            });
        });
    });

    LIVE.forEach(function (key) {
        test(`changing ${key} does NOT restart the client`, function (done) {
            const fake = makeFakeLcModule();
            require.cache[LC_CACHE_KEY] = fake.module;
            const lsp = cmd_lsp_client(makeMockOutputChannel(), null, NO_PY_API);
            lsp.start(makeMockContext());
            change(key);
            setImmediate(function () {
                setImmediate(function () {
                    assert.strictEqual(fake.constructions, 1);
                    assert.strictEqual(fake.stop_calls, 0);
                    lsp.stop();
                    done();
                });
            });
        });
    });
});

// ---------------------------------------------------------------------------
// Interpreter selection + Python-environment change listener
// ---------------------------------------------------------------------------

suite("cmd_lsp_client python interpreter selection", () => {
    let saved_lc_cache;
    let saved_get_configuration;
    let saved_on_did_change;
    let saved_folders;
    let env_listener;
    let env_listener_disposed;
    let active_exe;
    let active_version;
    let explicit_path;
    let default_path;
    let log;
    let api;

    function make_api() {
        return {
            getActiveEnvironmentPath: () => ({ id: "x", path: active_exe }),
            resolveEnvironment: () =>
                Promise.resolve({
                    executable: { uri: { fsPath: active_exe } },
                    version: active_version,
                }),
            onDidChangeActiveEnvironmentPath: (listener) => {
                env_listener = listener;
                return { dispose() { env_listener_disposed++; } };
            },
        };
    }

    function out() {
        return { appendLine: (m) => log.push(m) };
    }

    function tick(n, fn) {
        // Let promise chains (resolve_python -> stop -> start) settle.
        if (n === 0) { return fn(); }
        setImmediate(function () { tick(n - 1, fn); });
    }

    setup(function () {
        saved_lc_cache = require.cache[LC_CACHE_KEY];
        saved_get_configuration = vscode.workspace.getConfiguration;
        saved_on_did_change = vscode.workspace.onDidChangeConfiguration;
        saved_folders = Object.getOwnPropertyDescriptor(vscode.workspace, "workspaceFolders");
        env_listener = null;
        env_listener_disposed = 0;
        active_exe = "C:\\envs\\a\\python.exe";
        active_version = { major: 3, minor: 12, micro: 1 };
        explicit_path = "";
        default_path = "";
        log = [];
        api = make_api();
        vscode.workspace.getConfiguration = (section) => ({
            get(key) {
                if (section === "msc-adams" && key === "linter.enabled") { return true; }
                if (section === "msc-adams" && key === "linter.pythonPath") { return explicit_path; }
                if (section === "python" && key === "defaultInterpreterPath") { return default_path; }
                return undefined;
            },
        });
        vscode.workspace.onDidChangeConfiguration = () => ({ dispose() {} });
    });

    teardown(function () {
        require.cache[LC_CACHE_KEY] = saved_lc_cache;
        vscode.workspace.getConfiguration = saved_get_configuration;
        vscode.workspace.onDidChangeConfiguration = saved_on_did_change;
        void saved_folders;
    });

    function new_client(fake) {
        require.cache[LC_CACHE_KEY] = fake.module;
        return cmd_lsp_client(out(), null, { get_python_api: () => api });
    }

    test("launches the server with the Python extension's active environment", function (done) {
        const fake = makeFakeLcModule();
        const lsp = new_client(fake);
        lsp.start(makeMockContext());
        tick(2, function () {
            assert.strictEqual(fake.constructions, 1);
            assert.strictEqual(fake.calls[0].serverOptions.command, "C:\\envs\\a\\python.exe");
            assert.ok(
                log.some((l) => l.includes("C:\\envs\\a\\python.exe") && l.includes("python_extension_active")),
                "chosen interpreter and source are logged: " + JSON.stringify(log),
            );
            lsp.stop();
            done();
        });
    });

    test("reports the python_extension_active telemetry source", function (done) {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;
        const events = [];
        const reporter = { sendTelemetryEvent: (n, p) => events.push([n, p]), sendTelemetryErrorEvent() {} };
        const lsp = cmd_lsp_client(out(), reporter, { get_python_api: () => api });
        lsp.start(makeMockContext());
        tick(2, function () {
            const ev = events.find((e) => e[0] === "lsp_python_path_resolved");
            assert.ok(ev, "event sent");
            assert.deepStrictEqual(ev[1], { source: "python_extension_active" });
            lsp.stop();
            done();
        });
    });

    test("explicit linter.pythonPath beats the active environment", function (done) {
        explicit_path = "C:\\mine\\python.exe";
        const fake = makeFakeLcModule();
        const lsp = new_client(fake);
        lsp.start(makeMockContext());
        tick(2, function () {
            assert.strictEqual(fake.calls[0].serverOptions.command, "C:\\mine\\python.exe");
            lsp.stop();
            done();
        });
    });

    test("an active env older than 3.11 is skipped, logged, and defaultInterpreterPath is used", function (done) {
        active_version = { major: 3, minor: 10, micro: 4 };
        default_path = "D:\\def\\python.exe";
        const fake = makeFakeLcModule();
        const lsp = new_client(fake);
        lsp.start(makeMockContext());
        tick(2, function () {
            assert.strictEqual(fake.calls[0].serverOptions.command, "D:\\def\\python.exe");
            assert.ok(log.some((l) => l.includes("3.10") && l.includes("3.11")), JSON.stringify(log));
            lsp.stop();
            done();
        });
    });

    test("no Python extension -> bare python", function () {
        const fake = makeFakeLcModule();
        require.cache[LC_CACHE_KEY] = fake.module;
        const lsp = cmd_lsp_client(out(), null, { get_python_api: () => undefined });
        lsp.start(makeMockContext());
        assert.strictEqual(fake.calls[0].serverOptions.command, "python");
        lsp.stop();
    });

    test("stop() while the interpreter is still resolving never starts a client", function (done) {
        let release;
        api.resolveEnvironment = () =>
            new Promise(function (res) {
                release = () => res({ executable: { uri: { fsPath: active_exe } }, version: active_version });
            });
        const fake = makeFakeLcModule();
        const lsp = new_client(fake);
        lsp.start(makeMockContext());
        assert.strictEqual(fake.constructions, 0, "not started while resolving");
        lsp.stop();
        release();
        tick(2, function () {
            assert.strictEqual(fake.constructions, 0, "stale resolution must not start a client");
            done();
        });
    });

    test("a restart while resolving drops the stale resolution (only one client starts)", function (done) {
        const releases = [];
        api.resolveEnvironment = () =>
            new Promise(function (res) {
                releases.push(() => res({ executable: { uri: { fsPath: active_exe } }, version: active_version }));
            });
        let cfg_listener;
        vscode.workspace.onDidChangeConfiguration = (l) => { cfg_listener = l; return { dispose() {} }; };
        const fake = makeFakeLcModule();
        const lsp = new_client(fake);
        lsp.start(makeMockContext());
        assert.strictEqual(releases.length, 1);
        cfg_listener({ affectsConfiguration: (k) => k === "msc-adams.linter.macroPaths" });
        tick(2, function () {
            assert.strictEqual(releases.length, 2, "second resolution begun by the restart");
            releases[0](); // stale
            tick(2, function () {
                assert.strictEqual(fake.constructions, 0, "stale resolution ignored");
                releases[1]();
                tick(2, function () {
                    assert.strictEqual(fake.constructions, 1);
                    lsp.stop();
                    done();
                });
            });
        });
    });

    suite("onDidChangeActiveEnvironmentPath", () => {
        function started(fake, cb) {
            const lsp = new_client(fake);
            lsp.start(makeMockContext());
            tick(2, function () { cb(lsp); });
        }

        test("subscribes, and stop() disposes the listener", function (done) {
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                assert.strictEqual(typeof env_listener, "function");
                assert.strictEqual(env_listener_disposed, 0);
                lsp.stop();
                assert.strictEqual(env_listener_disposed, 1);
                done();
            });
        });

        test("pushes the listener to context.subscriptions", function (done) {
            const fake = makeFakeLcModule();
            const ctx = makeMockContext();
            const lsp = new_client(fake);
            lsp.start(ctx);
            tick(2, function () {
                assert.ok(ctx.subscriptions.some((d) => d && typeof d.dispose === "function" && d !== fake.instances[0]));
                lsp.stop();
                done();
            });
        });

        test("switching to a different interpreter restarts the server on it", function (done) {
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                active_exe = "C:\\envs\\b\\python.exe";
                env_listener({});
                tick(4, function () {
                    assert.strictEqual(fake.constructions, 2);
                    assert.strictEqual(fake.stop_calls, 1);
                    assert.strictEqual(fake.calls[1].serverOptions.command, "C:\\envs\\b\\python.exe");
                    assert.ok(log.some((l) => l.includes("Python environment changed")), JSON.stringify(log));
                    lsp.stop();
                    done();
                });
            });
        });

        test("an event that resolves to the interpreter already in use does NOT restart", function (done) {
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                // Same exe, different spelling (Windows: case + separators).
                active_exe = process.platform === "win32" ? "c:/envs/a/python.exe" : "C:\\envs\\a\\python.exe";
                env_listener({});
                tick(4, function () {
                    assert.strictEqual(fake.constructions, 1);
                    assert.strictEqual(fake.stop_calls, 0);
                    lsp.stop();
                    done();
                });
            });
        });

        test("an event does NOT restart when linter.pythonPath is set", function (done) {
            explicit_path = "C:\\mine\\python.exe";
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                active_exe = "C:\\envs\\b\\python.exe";
                env_listener({});
                tick(4, function () {
                    assert.strictEqual(fake.constructions, 1);
                    assert.strictEqual(fake.stop_calls, 0);
                    lsp.stop();
                    done();
                });
            });
        });

        test("switching to a too-old env resolves to the in-use fallback -> no restart", function (done) {
            default_path = "C:\\envs\\a\\python.exe"; // what we start on via the chain below
            active_version = { major: 3, minor: 9 };
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                assert.strictEqual(fake.calls[0].serverOptions.command, "C:\\envs\\a\\python.exe");
                active_exe = "C:\\envs\\old\\python.exe"; // still < 3.11
                env_listener({});
                tick(4, function () {
                    assert.strictEqual(fake.constructions, 1);
                    lsp.stop();
                    done();
                });
            });
        });

        test("no listener is registered when the Python extension has no change event", function (done) {
            delete api.onDidChangeActiveEnvironmentPath;
            const fake = makeFakeLcModule();
            started(fake, function (lsp) {
                assert.strictEqual(env_listener, null);
                assert.strictEqual(fake.constructions, 1);
                lsp.stop();
                done();
            });
        });
    });
});
