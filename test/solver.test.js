const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    run_solver,
    debug_solver,
    findDebugUserDlls,
    parseHandshake,
    generateSolverDebugShim,
    waitForHandshake,
} = require("../src/solver.ts.js");

// Minimal fake output channel so the factories don't require the real one.
const output_channel = { appendLine: () => {} };

function makeReporter() {
    const calls = { events: [], errors: [] };
    return {
        calls,
        sendTelemetryEvent: (...args) => calls.events.push(args),
        sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
    };
}

// Create a unique temp directory for filesystem-touching tests.
function makeTmpDir() {
    const dir = path.join(os.tmpdir(), "solver_test_" + process.pid + "_" + Date.now());
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

suite("solver Test Suite", () => {
    suite("findDebugUserDlls", () => {
        test("returns a .dll that has a sibling .pdb", () => {
            const dir = makeTmpDir();
            try {
                fs.writeFileSync(path.join(dir, "subs.dll"), "");
                fs.writeFileSync(path.join(dir, "subs.pdb"), "");
                const found = findDebugUserDlls(dir);
                assert.deepStrictEqual(found, [path.join(dir, "subs.dll")]);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("ignores a .dll with no matching .pdb", () => {
            const dir = makeTmpDir();
            try {
                fs.writeFileSync(path.join(dir, "release.dll"), "");
                const found = findDebugUserDlls(dir);
                assert.deepStrictEqual(found, []);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("matches .dll/.pdb case-insensitively", () => {
            const dir = makeTmpDir();
            try {
                fs.writeFileSync(path.join(dir, "MySub.DLL"), "");
                fs.writeFileSync(path.join(dir, "mysub.pdb"), "");
                const found = findDebugUserDlls(dir);
                assert.deepStrictEqual(found, [path.join(dir, "MySub.DLL")]);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("returns multiple debug dlls when several exist", () => {
            const dir = makeTmpDir();
            try {
                fs.writeFileSync(path.join(dir, "a.dll"), "");
                fs.writeFileSync(path.join(dir, "a.pdb"), "");
                fs.writeFileSync(path.join(dir, "b.dll"), "");
                fs.writeFileSync(path.join(dir, "b.pdb"), "");
                const found = findDebugUserDlls(dir).sort();
                assert.deepStrictEqual(found, [
                    path.join(dir, "a.dll"),
                    path.join(dir, "b.dll"),
                ]);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("returns empty array for a nonexistent directory", () => {
            const found = findDebugUserDlls(path.join(os.tmpdir(), "does_not_exist_" + Date.now()));
            assert.deepStrictEqual(found, []);
        });
    });

    suite("parseHandshake", () => {
        test("parses status, pid, and solver", () => {
            const text = "status=launched\r\npid=12345\r\nsolver=C:\\a\\solver.exe";
            const hs = parseHandshake(text);
            assert.strictEqual(hs.status, "launched");
            assert.strictEqual(hs.pid, 12345);
            assert.strictEqual(hs.solver, "C:\\a\\solver.exe");
        });

        test("handles LF-only line endings", () => {
            const hs = parseHandshake("status=launched\npid=7\n");
            assert.strictEqual(hs.status, "launched");
            assert.strictEqual(hs.pid, 7);
        });

        test("ignores a non-numeric pid", () => {
            const hs = parseHandshake("status=launched\npid=notanumber");
            assert.strictEqual(hs.status, "launched");
            assert.strictEqual(hs.pid, undefined);
        });

        test("returns empty object for empty input", () => {
            assert.deepStrictEqual(parseHandshake(""), {});
        });

        test("ignores lines without an equals sign", () => {
            const hs = parseHandshake("garbage line\npid=9");
            assert.strictEqual(hs.pid, 9);
        });
    });

    suite("generateSolverDebugShim", () => {
        test("writes a devenv.bat shim that passes -pause and records the pid", () => {
            const dir = makeTmpDir();
            try {
                const shimDir = path.join(dir, "shimdir");
                const handshake = path.join(dir, "hs.txt");
                const shimPath = generateSolverDebugShim(shimDir, handshake);
                // Must be named devenv.bat so it intercepts Adams' bare `devenv`.
                assert.strictEqual(path.basename(shimPath).toLowerCase(), "devenv.bat");
                assert.ok(fs.existsSync(shimPath), "shim file should be written");
                const content = fs.readFileSync(shimPath, "utf8");
                assert.ok(/-pause/.test(content), "shim must launch solver.exe with -pause");
                assert.ok(content.indexOf(handshake) !== -1, "shim must reference the handshake path");
                assert.ok(/pid=/.test(content), "shim must write pid= to the handshake");
                assert.ok(/status=launched/.test(content), "shim must write status=launched");
                assert.ok(/%~1/.test(content), "shim must use the solver.exe path passed as %1");
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("creates the shim directory if it does not exist", () => {
            const dir = makeTmpDir();
            try {
                const shimDir = path.join(dir, "nested", "shimdir");
                const shimPath = generateSolverDebugShim(shimDir, path.join(dir, "hs.txt"));
                assert.ok(fs.existsSync(shimPath), "shim should be created in a new nested dir");
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    suite("waitForHandshake", () => {
        test("resolves when a launched handshake with a pid appears", async () => {
            const dir = makeTmpDir();
            try {
                const handshake = path.join(dir, "hs.txt");
                // Write the handshake shortly after starting the wait.
                setTimeout(() => {
                    fs.writeFileSync(handshake, "status=launched\r\npid=4321\r\n");
                }, 60);
                const hs = await waitForHandshake(handshake, 5000, 25);
                assert.strictEqual(hs.pid, 4321);
                assert.strictEqual(hs.status, "launched");
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test("rejects on timeout when no handshake appears", async () => {
            const handshake = path.join(makeTmpDir(), "never.txt");
            await assert.rejects(
                () => waitForHandshake(handshake, 60, 20),
                /Timed out waiting for the Adams solver to start/,
            );
        });
    });

    suite("run_solver", () => {
        test("returns a function", () => {
            const handler = run_solver({}, output_channel);
            assert.strictEqual(typeof handler, "function");
        });

        test("handler expects a uri argument", () => {
            const handler = run_solver({}, output_channel);
            assert.strictEqual(handler.length, 1);
        });

        test("reports outcome=fail / config_missing when the launch command is missing", () => {
            const vscode = require("vscode");
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const saved = {
                getConfiguration: vscode.workspace.getConfiguration,
                showErrorMessage: vscode.window.showErrorMessage,
            };
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.workspace.getConfiguration = () => ({ get: () => undefined });
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.window.showErrorMessage = () => ({ then() {} });
            Object.defineProperty(process, "platform", { value: "win32" });
            const reporter = makeReporter();
            try {
                run_solver({}, output_channel, reporter)({ fsPath: "C:/m/model.acf" });
            } finally {
                Object.defineProperty(process, "platform", originalPlatform);
                vscode.workspace.getConfiguration = saved.getConfiguration;
                vscode.window.showErrorMessage = saved.showErrorMessage;
            }
            assert.strictEqual(reporter.calls.errors.length, 1);
            const [name, props, measures] = reporter.calls.errors[0];
            assert.strictEqual(name, "run_solver");
            assert.strictEqual(props.error_type, "config_missing");
            assert.strictEqual(props.error_category, "config_missing");
            assert.strictEqual(props.outcome, "fail");
            assert.strictEqual(typeof measures.duration_ms, "number");
        });

        test("warns and returns early on non-Windows platforms", () => {
            const vscode = require("vscode");
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalWarn = vscode.window.showWarningMessage;
            let warned = null;
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.window.showWarningMessage = (msg) => {
                warned = msg;
            };
            Object.defineProperty(process, "platform", { value: "linux" });
            try {
                const handler = run_solver({}, output_channel);
                handler({ fsPath: "/tmp/model.acf" });
                assert.ok(
                    warned && /only available on Windows/i.test(warned),
                    "expected a Windows-only warning, got: " + warned,
                );
            } finally {
                Object.defineProperty(process, "platform", originalPlatform);
                vscode.window.showWarningMessage = originalWarn;
            }
        });
    });

    suite("debug_solver", () => {
        test("returns an async function", () => {
            const handler = debug_solver({}, output_channel);
            assert.strictEqual(typeof handler, "function");
        });

        test("handler expects a uri argument", () => {
            const handler = debug_solver({}, output_channel);
            assert.strictEqual(handler.length, 1);
        });

        test("warns and returns early on non-Windows platforms", async () => {
            const vscode = require("vscode");
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalWarn = vscode.window.showWarningMessage;
            let warned = null;
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.window.showWarningMessage = (msg) => {
                warned = msg;
            };
            Object.defineProperty(process, "platform", { value: "linux" });
            try {
                const handler = debug_solver({}, output_channel);
                await handler({ fsPath: "/tmp/model.acf" });
                assert.ok(
                    warned && /only available on Windows/i.test(warned),
                    "expected a Windows-only warning, got: " + warned,
                );
            } finally {
                Object.defineProperty(process, "platform", originalPlatform);
                vscode.window.showWarningMessage = originalWarn;
            }
        });

        // The following tests drive debug_solver past its early guards to
        // exercise specific error branches. They stub the minimal vscode
        // surface each branch touches and force win32. A real mdi.bat is
        // faked by pointing adamsLaunchCommand at an existing file.
        //
        // Helper: run debug_solver on win32 with a controlled vscode surface,
        // returning the error message shown (if any) and whether a terminal
        // was created.
        async function runDebugWithStubs(opts) {
            const vscode = require("vscode");
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const saved = {
                getConfiguration: vscode.workspace.getConfiguration,
                getExtension: vscode.extensions.getExtension,
                showErrorMessage: vscode.window.showErrorMessage,
                createTerminal: vscode.window.createTerminal,
            };
            const state = { errors: [], terminalCreated: false };

            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.workspace.getConfiguration = () => ({
                get: (key) => opts.config[key],
            });
            // cpptools present so we get past that guard.
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.extensions.getExtension = () => ({ id: "ms-vscode.cpptools" });
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.window.showErrorMessage = (msg) => {
                state.errors.push(msg);
                return { then() {} };
            };
            // @ts-expect-error test stub replaces a vscode API with a partial mock
            vscode.window.createTerminal = () => {
                state.terminalCreated = true;
                return { show() {}, sendText() {}, dispose() {} };
            };

            Object.defineProperty(process, "platform", { value: "win32" });
            try {
                const handler = debug_solver(opts.context || {}, output_channel, opts.reporter || null);
                await handler({ fsPath: opts.acfPath });
            } finally {
                Object.defineProperty(process, "platform", originalPlatform);
                vscode.workspace.getConfiguration = saved.getConfiguration;
                vscode.extensions.getExtension = saved.getExtension;
                vscode.window.showErrorMessage = saved.showErrorMessage;
                vscode.window.createTerminal = saved.createTerminal;
            }
            return state;
        }

        test("rejects an .acf directory containing '!' or '&'", async () => {
            // adamsLaunchCommand points at a real existing file so validateMdiBat passes.
            const fakeMdi = __filename;
            const state = await runDebugWithStubs({
                acfPath: path.join(os.tmpdir(), "bad!dir", "model.acf"),
                config: { adamsLaunchCommand: fakeMdi },
            });
            assert.ok(
                state.errors.some((m) => /'!' or '&'/.test(m)),
                "expected a bad-path error, got: " + JSON.stringify(state.errors),
            );
            assert.strictEqual(state.terminalCreated, false, "must not create a terminal");
        });

        test("bad path reports outcome=fail / error_category=bad_path", async () => {
            const reporter = makeReporter();
            await runDebugWithStubs({
                acfPath: path.join(os.tmpdir(), "bad!dir", "model.acf"),
                config: { adamsLaunchCommand: __filename },
                reporter,
            });
            assert.strictEqual(reporter.calls.errors.length, 1);
            const [name, props, measures] = reporter.calls.errors[0];
            assert.strictEqual(name, "debug_solver");
            assert.strictEqual(props.error_type, "bad_path");
            assert.strictEqual(props.error_category, "bad_path");
            assert.strictEqual(props.outcome, "fail");
            assert.strictEqual(typeof measures.duration_ms, "number");
            assert.strictEqual(reporter.calls.events.length, 0);
        });

        test("userLib missing reports error_category=userlib_missing without the path", async () => {
            const reporter = makeReporter();
            const missing = path.join(os.tmpdir(), "nope_" + Date.now() + ".dll");
            await runDebugWithStubs({
                acfPath: path.join(makeTmpDir(), "model.acf"),
                config: { adamsLaunchCommand: __filename, "solver.userLib": missing },
                reporter,
            });
            assert.strictEqual(reporter.calls.errors.length, 1);
            assert.strictEqual(reporter.calls.errors[0][1].error_category, "userlib_missing");
            assert.ok(
                !JSON.stringify(reporter.calls.errors[0]).includes(path.basename(missing)),
                "must not send the library path",
            );
        });

        test("errors when configured userLib does not exist", async () => {
            const fakeMdi = __filename;
            const state = await runDebugWithStubs({
                acfPath: path.join(makeTmpDir(), "model.acf"),
                config: {
                    adamsLaunchCommand: fakeMdi,
                    "solver.userLib": path.join(os.tmpdir(), "nope_" + Date.now() + ".dll"),
                },
            });
            assert.ok(
                state.errors.some((m) => /user library not found/i.test(m)),
                "expected a userlib-missing error, got: " + JSON.stringify(state.errors),
            );
            assert.strictEqual(state.terminalCreated, false, "must not create a terminal");
        });

        test("errors when no debug-built DLL is found next to the acf", async () => {
            const dir = makeTmpDir();
            try {
                // A .dll with no .pdb must NOT qualify.
                fs.writeFileSync(path.join(dir, "release.dll"), "");
                const fakeMdi = __filename;
                const state = await runDebugWithStubs({
                    acfPath: path.join(dir, "model.acf"),
                    config: { adamsLaunchCommand: fakeMdi },
                });
                assert.ok(
                    state.errors.some((m) => /No debug-built user library/i.test(m)),
                    "expected a no-debug-dll error, got: " + JSON.stringify(state.errors),
                );
                assert.strictEqual(state.terminalCreated, false, "must not create a terminal");
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});
