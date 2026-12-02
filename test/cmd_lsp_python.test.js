/**
 * Tests for src/cmd_lsp_python.ts.js (language-server interpreter resolution).
 *
 * Pure logic with a stubbed Python-extension `environments` API; needs neither
 * Adams View nor a real Python extension.
 */

const assert = require("assert");
const {
    MIN_PYTHON,
    get_python_environments_api,
    meets_min_python,
    resolve_python,
    same_python_path,
} = require("../src/cmd_lsp_python.ts.js");

/** Runs resolve_python and returns a Promise of its (single) result. */
function resolve(config, api, opts) {
    return new Promise(function (resolve_done) {
        resolve_python(config, api, resolve_done, opts);
    });
}

/** Stub of the Python extension's `environments` API. */
function make_api(env_or_error, extra) {
    const calls = { active: [], resolved: [] };
    const api = {
        calls,
        getActiveEnvironmentPath(folder) {
            calls.active.push(folder);
            return { id: "env-id", path: "C:\\envs\\x" };
        },
        resolveEnvironment(ref) {
            calls.resolved.push(ref);
            return env_or_error instanceof Error
                ? Promise.reject(env_or_error)
                : Promise.resolve(env_or_error);
        },
    };
    return Object.assign(api, extra);
}

function env(exe, major, minor) {
    return {
        executable: exe === null ? {} : { uri: { fsPath: exe } },
        version: major === undefined ? undefined : { major, minor, micro: 0 },
    };
}

suite("cmd_lsp_python resolve_python", () => {
    test("MIN_PYTHON is 3.11 (pygls 3.0.0 requires >= 3.11)", () => {
        assert.deepStrictEqual(MIN_PYTHON, { major: 3, minor: 11 });
    });

    test("explicit msc-adams.linter.pythonPath wins and never queries the Python extension", async () => {
        const api = make_api(env("C:\\py\\active\\python.exe", 3, 12));
        const r = await resolve(
            { explicit_python: "C:\\mine\\python.exe", default_interpreter_path: "D:\\def\\python.exe" },
            api,
        );
        assert.deepStrictEqual(r, { path: "C:\\mine\\python.exe", source: "explicit", skipped: [] });
        assert.strictEqual(api.calls.active.length, 0);
        assert.strictEqual(api.calls.resolved.length, 0);
    });

    test("uses the Python extension's active environment (resolved from the env ref)", async () => {
        const api = make_api(env("C:\\py\\active\\python.exe", 3, 12));
        const folder = { fsPath: "C:\\ws" };
        const r = await resolve(
            { default_interpreter_path: "D:\\def\\python.exe", folder_uri: folder },
            api,
        );
        assert.strictEqual(r.path, "C:\\py\\active\\python.exe");
        assert.strictEqual(r.source, "python_extension_active");
        assert.deepStrictEqual(r.skipped, []);
        assert.deepStrictEqual(api.calls.active, [folder], "folder passed to getActiveEnvironmentPath");
        assert.deepStrictEqual(api.calls.resolved, [{ id: "env-id", path: "C:\\envs\\x" }]);
    });

    test("accepts exactly 3.11 and newer majors", async () => {
        for (const [maj, min] of [[3, 11], [3, 14], [4, 0]]) {
            const r = await resolve({}, make_api(env("/p/python", maj, min)));
            assert.strictEqual(r.source, "python_extension_active", `${maj}.${min}`);
        }
    });

    test("skips an active env older than 3.11 and falls to defaultInterpreterPath, logging why", async () => {
        for (const [maj, min] of [[3, 10], [3, 9], [2, 7]]) {
            const r = await resolve(
                { default_interpreter_path: "D:\\def\\python.exe" },
                make_api(env("C:\\old\\python.exe", maj, min)),
            );
            assert.strictEqual(r.path, "D:\\def\\python.exe");
            assert.strictEqual(r.source, "python_extension");
            assert.strictEqual(r.skipped.length, 1);
            assert.ok(r.skipped[0].includes("C:\\old\\python.exe"), r.skipped[0]);
            assert.ok(r.skipped[0].includes(`${maj}.${min}`), r.skipped[0]);
            assert.ok(r.skipped[0].includes("3.11"), r.skipped[0]);
        }
    });

    test("a too-old env with no defaultInterpreterPath falls to bare python", async () => {
        const r = await resolve({}, make_api(env("C:\\old\\python.exe", 3, 10)));
        assert.strictEqual(r.path, "python");
        assert.strictEqual(r.source, "default");
        assert.strictEqual(r.skipped.length, 1);
    });

    test("skips an env with an unknown version (cannot prove >= 3.11)", async () => {
        const r = await resolve(
            { default_interpreter_path: "D:\\def\\python.exe" },
            make_api(env("C:\\x\\python.exe")),
        );
        assert.strictEqual(r.source, "python_extension");
        assert.ok(/unknown Python version/.test(r.skipped[0]), r.skipped[0]);
    });

    test("skips an env with no executable (e.g. an env that was never created)", async () => {
        const r = await resolve({}, make_api(env(null, 3, 12)));
        assert.strictEqual(r.source, "default");
        assert.ok(/no interpreter executable/.test(r.skipped[0]), r.skipped[0]);
    });

    test("skips when resolveEnvironment resolves undefined", async () => {
        const r = await resolve({ default_interpreter_path: "D:\\d\\python.exe" }, make_api(undefined));
        assert.strictEqual(r.source, "python_extension");
        assert.strictEqual(r.skipped.length, 1);
    });

    test("resolveEnvironment rejecting falls through (no throw) and records the error", async () => {
        const r = await resolve(
            { default_interpreter_path: "D:\\def\\python.exe" },
            make_api(new Error("boom")),
        );
        assert.strictEqual(r.path, "D:\\def\\python.exe");
        assert.strictEqual(r.source, "python_extension");
        assert.ok(r.skipped[0].includes("boom"), r.skipped[0]);
    });

    test("resolveEnvironment / getActiveEnvironmentPath throwing synchronously falls through", async () => {
        const r1 = await resolve(
            {},
            {
                getActiveEnvironmentPath: () => { throw new Error("sync boom"); },
                resolveEnvironment: () => Promise.resolve(env("/p/python", 3, 12)),
            },
        );
        assert.strictEqual(r1.source, "default");
        assert.ok(r1.skipped[0].includes("sync boom"));

        const r2 = await resolve(
            {},
            {
                getActiveEnvironmentPath: () => ({ id: "x" }),
                resolveEnvironment: () => { throw new Error("sync boom 2"); },
            },
        );
        assert.strictEqual(r2.source, "default");
        assert.ok(r2.skipped[0].includes("sync boom 2"));
    });

    test("no active environment reported -> falls through without calling resolveEnvironment", async () => {
        const api = make_api(env("/p/python", 3, 12));
        api.getActiveEnvironmentPath = () => undefined;
        const r = await resolve({ default_interpreter_path: "/d/python" }, api);
        assert.strictEqual(r.source, "python_extension");
        assert.strictEqual(api.calls.resolved.length, 0);
    });

    test("a resolveEnvironment that never settles times out and falls through", async () => {
        const api = make_api(env("/p/python", 3, 12));
        api.resolveEnvironment = () => new Promise(function () {});
        const r = await resolve({ default_interpreter_path: "/d/python" }, api, { timeout_ms: 5 });
        assert.strictEqual(r.source, "python_extension");
        assert.ok(/in time/.test(r.skipped[0]), r.skipped[0]);
    });

    test("done is called exactly once even if resolution settles after the timeout", async () => {
        let calls = 0;
        let resolve_late;
        const api = make_api(null);
        api.resolveEnvironment = () => new Promise(function (res) { resolve_late = res; });
        await new Promise(function (finished) {
            resolve_python({}, api, function () { calls++; finished(); }, { timeout_ms: 1 });
        });
        // @ts-expect-error resolve_late is assigned inside the promise executor, so TS cannot see it set
        resolve_late(env("/p/python", 3, 12));
        await new Promise(function (r) { setTimeout(r, 10); });
        assert.strictEqual(calls, 1);
    });

    test("Python extension missing (api undefined) -> defaultInterpreterPath", async () => {
        const r = await resolve({ default_interpreter_path: "D:\\def\\python.exe" }, undefined);
        assert.strictEqual(r.path, "D:\\def\\python.exe");
        assert.strictEqual(r.source, "python_extension");
        assert.strictEqual(r.skipped.length, 1);
    });

    test("older Python extension (api lacks the methods) -> falls through", async () => {
        const r = await resolve({ default_interpreter_path: "/d/python" }, {});
        assert.strictEqual(r.source, "python_extension");
    });

    test("bare fallback when nothing else is available", async () => {
        const r = await resolve({}, undefined);
        assert.strictEqual(r.path, "python");
        assert.strictEqual(r.source, "default");
        const r2 = await resolve(undefined, undefined);
        assert.strictEqual(r2.path, "python");
        assert.strictEqual(r2.source, "default");
    });

    test("empty-string explicit path and defaultInterpreterPath count as unset", async () => {
        const r = await resolve({ explicit_python: "", default_interpreter_path: "" }, undefined);
        assert.strictEqual(r.source, "default");
    });
});

suite("cmd_lsp_python helpers", () => {
    test("meets_min_python", () => {
        assert.strictEqual(meets_min_python({ major: 3, minor: 11 }), true);
        assert.strictEqual(meets_min_python({ major: 3, minor: 10 }), false);
        assert.strictEqual(meets_min_python({ major: 2, minor: 99 }), false);
        assert.strictEqual(meets_min_python({ major: 4, minor: 0 }), true);
        assert.strictEqual(meets_min_python(undefined), null);
        assert.strictEqual(meets_min_python({ major: 3 }), null);
        // @ts-expect-error deliberately passes string major/minor to check malformed-version handling
        assert.strictEqual(meets_min_python({ major: "3", minor: "12" }), null);
    });

    test("get_python_environments_api guards a missing extension / missing environments", () => {
        const wrap = (ext) => ({ extensions: { getExtension: () => ext } });
        assert.strictEqual(get_python_environments_api(wrap(undefined)), undefined);
        assert.strictEqual(get_python_environments_api(wrap({})), undefined);
        assert.strictEqual(get_python_environments_api(wrap({ exports: {} })), undefined);
        assert.strictEqual(get_python_environments_api(wrap({ exports: null })), undefined);
        assert.strictEqual(get_python_environments_api(undefined), undefined);
        assert.strictEqual(
            get_python_environments_api({ extensions: { getExtension: () => { throw new Error("x"); } } }),
            undefined,
        );
        const envs = { resolveEnvironment() {} };
        assert.strictEqual(get_python_environments_api(wrap({ exports: { environments: envs } })), envs);
    });

    test("get_python_environments_api asks for ms-python.python", () => {
        let asked;
        get_python_environments_api({ extensions: { getExtension: (id) => { asked = id; } } });
        assert.strictEqual(asked, "ms-python.python");
    });

    test("same_python_path: Windows is case/separator-insensitive, POSIX is exact", () => {
        assert.ok(same_python_path("C:\\Py\\python.exe", "c:/py/python.exe", "win32"));
        assert.ok(!same_python_path("C:\\Py\\python.exe", "C:\\Py2\\python.exe", "win32"));
        assert.ok(!same_python_path("/a/Python", "/a/python", "linux"));
        assert.ok(same_python_path("/a/python", "/a/./python", "linux"));
        assert.ok(!same_python_path("/a/python", null, "linux"));
        assert.ok(same_python_path(null, null));
    });
});
