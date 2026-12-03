// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
/**
 * Tests for src/cmd_lsp_diagnostics.ts.js (pure logic; no Adams, no vscode API).
 */

const assert = require("assert");
const diag = require("../src/cmd_lsp_diagnostics.ts.js");

function make_exists(set) {
    return (p) => set.includes(p);
}

suite("cmd_lsp_diagnostics: classify_error", () => {
    const cases = [
        ["spawn_enoent", new Error("spawn python ENOENT"), {}],
        ["spawn_enoent", "Launching server using command python failed. Error: spawn python ENOENT", {}],
        ["spawn_einval", new Error("spawn EINVAL"), {}],
        ["spawn_other", new Error("spawn UNKNOWN"), {}],
        ["spawn_other", "Launching server using command python failed.", {}],
        ["connection_disposed", new Error("Pending response rejected since connection got disposed"), {}],
        ["epipe", new Error("write EPIPE"), {}],
        ["stream_destroyed", new Error("Cannot call write after a stream was destroyed"), {}],
        ["server_exit", new Error("Pending response rejected since connection got disposed"), { exit_code: 1 }],
        [
            "import_error",
            new Error("Pending response rejected since connection got disposed"),
            { stderr_text: "Traceback...\nModuleNotFoundError: No module named 'pygls'", exit_code: 1 },
        ],
        ["import_error", new Error("x"), { stderr_text: "ImportError: cannot import name" }],
        [
            "python_too_old",
            new Error("Pending response rejected since connection got disposed"),
            {
                stderr_text: "ImportError: boom",
                exit_code: 1,
                probe: { python_probe_result: "ok", python_meets_min: "false" },
            },
        ],
        ["unknown", new Error("something else"), {}],
        ["unknown", undefined, {}],
        ["unknown", null, {}],
        ["unknown", 42, {}],
        ["unknown", {}, undefined],
    ];
    cases.forEach(([expected, err, ctx], i) => {
        test(`case ${i}: ${expected}`, () => {
            const got = diag.classify_error(err, ctx);
            assert.strictEqual(got, expected);
            assert.ok(diag.ERROR_CATEGORIES.includes(got));
        });
    });

    test("uses error.code + syscall for node spawn errors", () => {
        const err = Object.assign(new Error("boom"), { code: "ENOENT", syscall: "spawn" });
        assert.strictEqual(diag.classify_error(err, {}), "spawn_enoent");
    });

    test("a probe that passed does not mask a real category", () => {
        const got = diag.classify_error(new Error("write EPIPE"), {
            probe: { python_probe_result: "ok", python_meets_min: "true" },
        });
        assert.strictEqual(got, "epipe");
    });
});

suite("cmd_lsp_diagnostics: error_message_of / sanitize_message", () => {
    test("never returns the literal 'undefined'", () => {
        assert.notStrictEqual(diag.error_message_of(undefined), "undefined");
        assert.notStrictEqual(diag.error_message_of(null), "null");
        assert.notStrictEqual(diag.error_message_of({}), "undefined");
        assert.notStrictEqual(diag.error_message_of(new Error("")), "");
    });

    test("uses err.message for Errors and String(err) for strings", () => {
        assert.strictEqual(diag.error_message_of(new Error("write EPIPE")), "write EPIPE");
        assert.strictEqual(diag.error_message_of("spawn python ENOENT"), "spawn python ENOENT");
    });

    test("strips the interpreter path the library embeds", () => {
        const msg = diag.sanitize_message(
            "Launching server using command C:\\Users\\jdoe\\AppData\\Local\\Programs\\Python\\python.exe failed. Error: spawn C:\\Users\\jdoe\\AppData\\python.exe ENOENT",
        );
        assert.ok(!msg.includes("jdoe"), msg);
        assert.ok(!msg.includes("C:\\"), msg);
    });

    test("strips posix, UNC and home paths", () => {
        for (const raw of [
            "failed /home/jdoe/.venv/bin/python bad",
            "failed \\\\server\\share\\jdoe\\python.exe bad",
            "failed ~/bin/python bad",
            "failed 'D:/work/jdoe/python.exe' bad",
        ]) {
            const msg = diag.sanitize_message(raw);
            assert.ok(!/jdoe|server|work/.test(msg), `${raw} -> ${msg}`);
        }
    });

    test("keeps plain library messages intact and truncates long ones", () => {
        assert.strictEqual(
            diag.sanitize_message("Pending response rejected since connection got disposed"),
            "Pending response rejected since connection got disposed",
        );
        assert.strictEqual(diag.sanitize_message("x".repeat(1000)).length, 200);
    });
});

suite("cmd_lsp_diagnostics: build_probe_result", () => {
    test("3 10 4 CPython -> 3.10.4, meets_min false", () => {
        const r = diag.build_probe_result(null, "3 10 4 CPython\r\n", false);
        assert.strictEqual(r.python_version, "3.10.4");
        assert.strictEqual(r.python_probe_result, "ok");
        assert.strictEqual(r.python_meets_min, "false");
        assert.strictEqual(r.python_implementation, "CPython");
    });

    test("3.11.0, 3.14.2 and 4.0.0 meet the minimum", () => {
        for (const out of ["3 11 0 CPython", "3 14 2 PyPy", "4 0 0 CPython"]) {
            assert.strictEqual(diag.build_probe_result(null, out, false).python_meets_min, "true", out);
        }
    });

    test("ENOENT -> not_found, version none", () => {
        const r = diag.build_probe_result(Object.assign(new Error("x"), { code: "ENOENT" }), "", false);
        assert.strictEqual(r.python_probe_result, "not_found");
        assert.strictEqual(r.python_version, "none");
        assert.strictEqual(r.python_meets_min, "unknown");
    });

    test("failure on a WindowsApps alias -> store_alias", () => {
        const r = diag.build_probe_result(Object.assign(new Error("x"), { code: "ENOENT" }), "", true);
        assert.strictEqual(r.python_probe_result, "store_alias");
    });

    test("exit code 9009 -> store_alias", () => {
        const r = diag.build_probe_result(Object.assign(new Error("x"), { code: 9009 }), "", false);
        assert.strictEqual(r.python_probe_result, "store_alias");
    });

    test("other numeric exit -> nonzero_exit", () => {
        const r = diag.build_probe_result(Object.assign(new Error("x"), { code: 1 }), "", false);
        assert.strictEqual(r.python_probe_result, "nonzero_exit");
    });

    test("killed (timeout) -> timeout", () => {
        const r = diag.build_probe_result(
            Object.assign(new Error("x"), { killed: true, signal: "SIGTERM" }),
            "",
            false,
        );
        assert.strictEqual(r.python_probe_result, "timeout");
    });

    test("EACCES and garbage stdout -> error", () => {
        assert.strictEqual(
            diag.build_probe_result(Object.assign(new Error("x"), { code: "EACCES" }), "", false)
                .python_probe_result,
            "error",
        );
        assert.strictEqual(diag.build_probe_result(null, "hello", false).python_probe_result, "error");
        assert.strictEqual(diag.build_probe_result(null, "", false).python_probe_result, "error");
    });
});

suite("cmd_lsp_diagnostics: classify_path_kind", () => {
    test("bare name", () => {
        assert.strictEqual(diag.classify_path_kind("python"), "bare_name");
        assert.strictEqual(diag.classify_path_kind("python3.12"), "bare_name");
        assert.strictEqual(diag.classify_path_kind(""), "bare_name");
        assert.strictEqual(diag.classify_path_kind(undefined), "bare_name");
    });

    test("absolute path without markers", () => {
        const none = make_exists([]);
        assert.strictEqual(diag.classify_path_kind("C:\\Python311\\python.exe", none), "absolute");
        assert.strictEqual(diag.classify_path_kind("/usr/bin/python3", none), "absolute");
    });

    test("venv: pyvenv.cfg one level above the interpreter dir (Windows + posix)", () => {
        assert.strictEqual(
            diag.classify_path_kind(
                "C:\\proj\\.venv\\Scripts\\python.exe",
                make_exists(["C:\\proj\\.venv\\pyvenv.cfg"]),
            ),
            "venv",
        );
        assert.strictEqual(
            diag.classify_path_kind(
                "/home/u/proj/.venv/bin/python",
                make_exists(["/home/u/proj/.venv/pyvenv.cfg"]),
            ),
            "venv",
        );
    });

    test("conda: conda-meta next to the interpreter or one level up", () => {
        assert.strictEqual(
            diag.classify_path_kind(
                "C:\\miniconda3\\envs\\x\\python.exe",
                make_exists(["C:\\miniconda3\\envs\\x\\conda-meta"]),
            ),
            "conda",
        );
        assert.strictEqual(
            diag.classify_path_kind(
                "/opt/conda/envs/x/bin/python",
                make_exists(["/opt/conda/envs/x/conda-meta"]),
            ),
            "conda",
        );
    });

    test("fs errors never throw", () => {
        const throwing = () => {
            throw new Error("EPERM");
        };
        assert.strictEqual(diag.classify_path_kind("C:\\a\\b\\python.exe", throwing), "absolute");
    });
});

suite("cmd_lsp_diagnostics: probe_python", () => {
    test("runs execFile with the probe code and a 5 s timeout, and reports the version", (done) => {
        let seen = null;
        diag.probe_python(
            "python",
            (r) => {
                try {
                    assert.strictEqual(seen.args[0], "-c");
                    assert.ok(seen.args[1].includes("sys.version_info"));
                    assert.strictEqual(seen.opts.timeout, 5000);
                    assert.strictEqual(r.path_kind, "bare_name");
                    assert.strictEqual(r.python_version, "3.10.4");
                    assert.strictEqual(r.python_meets_min, "false");
                    done();
                } catch (e) {
                    done(e);
                }
            },
            {
                platform: "linux",
                exec_file: (cmd, args, opts, cb) => {
                    seen = { cmd, args, opts };
                    cb(null, "3 10 4 CPython\n", "");
                },
            },
        );
    });

    test("WindowsApps alias on PATH + failing exec -> store_alias", (done) => {
        diag.probe_python(
            "python",
            (r) => {
                try {
                    assert.strictEqual(r.python_probe_result, "store_alias");
                    assert.strictEqual(r.path_kind, "bare_name");
                    done();
                } catch (e) {
                    done(e);
                }
            },
            {
                platform: "win32",
                env_path: "C:\\Windows;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps",
                exists_sync: make_exists([]),
                list_dir: (dir) => (dir.endsWith("WindowsApps") ? ["python.exe", "python3.exe"] : []),
                exec_file: (cmd, args, opts, cb) =>
                    cb(Object.assign(new Error("x"), { code: 1 }), "", ""),
            },
        );
    });

    test("timeout from execFile is reported as timeout", (done) => {
        diag.probe_python(
            "python",
            (r) => {
                try {
                    assert.strictEqual(r.python_probe_result, "timeout");
                    done();
                } catch (e) {
                    done(e);
                }
            },
            {
                platform: "linux",
                exec_file: (cmd, args, opts, cb) =>
                    cb(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), "", ""),
            },
        );
    });

    test("a synchronous throw from execFile still calls done exactly once", () => {
        let calls = 0;
        diag.probe_python(
            "python",
            () => {
                calls++;
            },
            {
                platform: "linux",
                exec_file: () => {
                    throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
                },
            },
        );
        assert.strictEqual(calls, 1);
    });

    test("done is called once even if exec_file calls back twice", () => {
        let calls = 0;
        diag.probe_python(
            "python",
            () => {
                calls++;
            },
            {
                platform: "linux",
                exec_file: (c, a, o, cb) => {
                    cb(null, "3 12 0 CPython", "");
                    cb(null, "3 12 0 CPython", "");
                },
            },
        );
        assert.strictEqual(calls, 1);
    });

    test("probe_properties has exactly the documented keys (no path)", () => {
        const props = diag.probe_properties({
            path_kind: "absolute",
            python_version: "3.12.1",
            python_probe_result: "ok",
            python_meets_min: "true",
            python_implementation: "CPython",
        });
        assert.deepStrictEqual(Object.keys(props).sort(), [
            "path_kind",
            "python_implementation",
            "python_meets_min",
            "python_probe_result",
            "python_version",
        ]);
    });

    test("probe_needs_user_action", () => {
        assert.ok(diag.probe_needs_user_action({ python_probe_result: "not_found" }));
        assert.ok(diag.probe_needs_user_action({ python_probe_result: "store_alias" }));
        assert.ok(
            diag.probe_needs_user_action({ python_probe_result: "ok", python_meets_min: "false" }),
        );
        assert.ok(
            !diag.probe_needs_user_action({ python_probe_result: "ok", python_meets_min: "true" }),
        );
        assert.ok(!diag.probe_needs_user_action({ python_probe_result: "timeout" }));
        assert.ok(!diag.probe_needs_user_action(null));
    });

    test("describe_python_problem names the version", () => {
        const msg = diag.describe_python_problem({
            python_probe_result: "ok",
            python_meets_min: "false",
            python_version: "3.10.4",
        });
        assert.ok(msg.includes("3.10.4") && msg.includes("3.11"));
    });
});

suite("cmd_lsp_diagnostics: capturing channel", () => {
    test("forwards to the inner channel and captures text + exit code", () => {
        const lines = [];
        const inner = {
            appendLine: (l) => lines.push(l),
            append: (l) => lines.push(l),
            show: () => lines.push("shown"),
        };
        let seen_code = null;
        const ch = diag.make_capturing_channel(inner, (c) => (seen_code = c));
        ch.append("ModuleNotFoundError: x\n");
        ch.appendLine("[Error - 1:00:00 PM] Server process exited with code 1.");
        ch.show(true);
        ch.dispose(); // must not dispose the shared channel
        assert.strictEqual(lines.length, 3);
        assert.ok(ch.get_text().includes("ModuleNotFoundError"));
        assert.strictEqual(ch.get_exit_code(), 1);
        assert.strictEqual(seen_code, 1);
    });

    test("capture is bounded", () => {
        const ch = diag.make_capturing_channel({ append: () => {} });
        for (let i = 0; i < 1000; i++) {
            ch.append("y".repeat(100));
        }
        assert.ok(ch.get_text().length <= 8192);
    });

    test("extract_exit_code", () => {
        assert.strictEqual(diag.extract_exit_code("Server process exited with code 9009."), 9009);
        assert.strictEqual(diag.extract_exit_code("nothing"), null);
        assert.strictEqual(diag.extract_exit_code(undefined), null);
    });

    test("LogOutputChannel methods are forwarded and error/warn/info are captured", () => {
        const calls = [];
        const listeners = [];
        const inner = { name: "Adams CMD Language Server", logLevel: 2 };
        for (const m of ["error", "warn", "info", "debug", "trace", "append", "appendLine", "replace", "clear", "show", "hide"]) {
            inner[m] = (...args) => calls.push([m, ...args]);
        }
        inner.onDidChangeLogLevel = (l) => {
            listeners.push(l);
            return { dispose() {} };
        };
        let seen_code = null;
        const ch = diag.make_capturing_channel(inner, (c) => (seen_code = c));
        ch.error("ModuleNotFoundError: No module named 'pygls'");
        ch.error("Server process exited with code 1.");
        ch.warn("careful");
        ch.info("hello");
        ch.debug("dbg-noise");
        ch.trace("trace-noise");
        ch.replace("r");
        ch.clear();
        ch.hide();
        assert.deepStrictEqual(
            calls.map((c) => c[0]),
            ["error", "error", "warn", "info", "debug", "trace", "replace", "clear", "hide"],
        );
        assert.strictEqual(ch.name, "Adams CMD Language Server");
        assert.strictEqual(ch.logLevel, 2);
        ch.onDidChangeLogLevel(() => {});
        assert.strictEqual(listeners.length, 1);
        const text = ch.get_text();
        assert.ok(text.includes("pygls") && text.includes("careful") && text.includes("hello"));
        assert.ok(!text.includes("dbg-noise") && !text.includes("trace-noise"));
        assert.strictEqual(ch.get_exit_code(), 1);
        assert.strictEqual(seen_code, 1);
    });

    test("level methods fall back to appendLine on a plain OutputChannel; level defaults are safe", () => {
        const lines = [];
        const ch = diag.make_capturing_channel({ appendLine: (l) => lines.push(l) });
        ch.error("e");
        ch.trace("t");
        assert.deepStrictEqual(lines, ["e", "t"]);
        assert.strictEqual(ch.logLevel, 3);
        const sub = ch.onDidChangeLogLevel(() => {});
        assert.strictEqual(typeof sub.dispose, "function");
        assert.doesNotThrow(() => ch.error("x") && ch.warn("y"));
    });

    test("level methods are safe with no inner channel", () => {
        const ch = diag.make_capturing_channel(undefined);
        assert.doesNotThrow(() => {
            ch.error("a");
            ch.info("b");
            ch.show();
            ch.onDidChangeLogLevel(() => {}).dispose();
        });
        assert.strictEqual(ch.name, "Adams CMD Language Server");
    });

    test("dispose never disposes the shared inner channel", () => {
        let disposed = false;
        const ch = diag.make_capturing_channel({ dispose: () => (disposed = true) });
        ch.dispose();
        assert.strictEqual(disposed, false);
    });
});

suite("cmd_lsp_diagnostics: make_error_handler / is_running", () => {
    const lc = {
        ErrorAction: { Continue: 1, Shutdown: 2 },
        CloseAction: { DoNotRestart: 1, Restart: 2 },
    };

    test("never restarts a server that has not finished starting", () => {
        const h = diag.make_error_handler(() => false, lc);
        for (let i = 0; i < 10; i++) {
            const r = h.closed();
            assert.strictEqual(r.action, lc.CloseAction.DoNotRestart);
            assert.strictEqual(r.handled, true);
        }
    });

    test("after a successful start: restarts on crash, gives up after max_restarts + 1 in 3 minutes", () => {
        const h = diag.make_error_handler(() => true, lc, 2);
        assert.strictEqual(h.closed().action, lc.CloseAction.Restart);
        assert.strictEqual(h.closed().action, lc.CloseAction.Restart);
        const third = h.closed();
        assert.strictEqual(third.action, lc.CloseAction.DoNotRestart);
        assert.ok(/crashed 3 times/.test(third.message));
    });

    test("error(): continue for the first 3 errors, then shut down", () => {
        const h = diag.make_error_handler(() => true, lc);
        assert.strictEqual(h.error(new Error("x"), undefined, 1).action, lc.ErrorAction.Continue);
        assert.strictEqual(h.error(new Error("x"), undefined, 3).action, lc.ErrorAction.Continue);
        assert.strictEqual(h.error(new Error("x"), undefined, 4).action, lc.ErrorAction.Shutdown);
        assert.strictEqual(h.error(new Error("x"), undefined, undefined).action, lc.ErrorAction.Shutdown);
    });

    test("is_running: Running only; state-less doubles count as running", () => {
        const State = { Stopped: 1, Running: 2, Starting: 3 };
        assert.strictEqual(diag.is_running({ state: 2 }, State), true);
        assert.strictEqual(diag.is_running({ state: 1 }, State), false);
        assert.strictEqual(diag.is_running({ state: 3 }, State), false);
        assert.strictEqual(diag.is_running({}, State), true);
    });
});

