const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { openvsx_manifest, build_openvsx_vsix } = require("../scripts/make_openvsx_vsix.js");
const check = require("../scripts/check_openvsx_deps.js");

const PYLANCE = "ms-python.vscode-pylance";

/** @returns {any} */
function sample_pkg() {
    return {
        name: "msc-adams",
        publisher: "savvyanalyst",
        version: "2.7.0",
        engines: { vscode: "^1.90.0" },
        extensionDependencies: [PYLANCE, "ms-python.python", "ms-python.debugpy"],
        contributes: { commands: [{ command: "a.b", title: "A" }], configuration: { properties: { x: { type: "string" } } } },
    };
}

suite("openvsx_manifest", () => {
    test("removes Pylance and keeps python and debugpy in order", () => {
        const out = openvsx_manifest(sample_pkg());
        assert.deepStrictEqual(out.extensionDependencies, ["ms-python.python", "ms-python.debugpy"]);
    });

    test("does not mutate the input", () => {
        const pkg = sample_pkg();
        openvsx_manifest(pkg);
        assert.deepStrictEqual(pkg, sample_pkg());
    });

    test("returns a deep copy", () => {
        const pkg = sample_pkg();
        const out = openvsx_manifest(pkg);
        out.contributes.commands[0].title = "changed";
        assert.strictEqual(pkg.contributes.commands[0].title, "A");
    });

    test("all other keys are deep-equal to the input", () => {
        const pkg = sample_pkg();
        const out = openvsx_manifest(pkg);
        assert.deepStrictEqual(out.extensionDependencies, ["ms-python.python", "ms-python.debugpy"]);
        delete pkg.extensionDependencies;
        delete out.extensionDependencies;
        assert.deepStrictEqual(out, pkg);
    });

    test("without Pylance the output equals the input", () => {
        const pkg = sample_pkg();
        pkg.extensionDependencies = ["ms-python.python", "ms-python.debugpy"];
        assert.deepStrictEqual(openvsx_manifest(pkg), pkg);
    });

    test("without extensionDependencies the output equals the input", () => {
        const pkg = sample_pkg();
        delete pkg.extensionDependencies;
        assert.deepStrictEqual(openvsx_manifest(pkg), pkg);
    });

    test("the repo package.json keeps all three dependencies and the Open VSX one drops only Pylance", () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
        assert.deepStrictEqual(pkg.extensionDependencies, [PYLANCE, "ms-python.python", "ms-python.debugpy"]);
        assert.deepStrictEqual(openvsx_manifest(pkg).extensionDependencies, ["ms-python.python", "ms-python.debugpy"]);
    });
});

/** @param {string} p */
function make_writable(p) {
    fs.chmodSync(p, 0o777);
    if (fs.statSync(p).isDirectory()) {
        for (const name of fs.readdirSync(p)) {
            make_writable(path.join(p, name));
        }
    }
}

suite("build_openvsx_vsix", () => {
    /** @type {string} */
    let dir = "";
    /** @type {string} */
    let pkg_path = "";

    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "openvsx_test_"));
        pkg_path = path.join(dir, "package.json");
    });

    teardown(() => {
        // Git object files are read-only, and Windows refuses to delete them
        // unless they are made writable first.
        make_writable(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /**
     * Writes package.json with the given EOL; returns the text written (ASCII only, so bytes === latin1).
     *
     * @param {string} eol
     */
    function write_pkg(eol) {
        const text = JSON.stringify(sample_pkg(), null, 4).replace(/\n/g, eol) + eol;
        fs.writeFileSync(pkg_path, text);
        return text;
    }

    test("writes the Open VSX manifest while packaging and restores the bytes after", () => {
        const original = write_pkg("\n");
        /** @type {any} */
        let seen;
        build_openvsx_vsix({
            pkg_path,
            is_clean: () => true,
            run_package: () => {
                seen = JSON.parse(fs.readFileSync(pkg_path, "utf8"));
            },
        });
        assert.deepStrictEqual(seen.extensionDependencies, ["ms-python.python", "ms-python.debugpy"]);
        assert.strictEqual(fs.readFileSync(pkg_path, "latin1"), original);
    });

    test("restores the bytes when run_package throws, and rethrows", () => {
        const original = write_pkg("\n");
        assert.throws(
            () =>
                build_openvsx_vsix({
                    pkg_path,
                    is_clean: () => true,
                    run_package: () => {
                        throw new Error("vsce failed");
                    },
                }),
            /vsce failed/
        );
        assert.strictEqual(fs.readFileSync(pkg_path, "latin1"), original);
    });

    test("preserves CRLF in the rewritten manifest and restores it", () => {
        const original = write_pkg("\r\n");
        let during = "";
        build_openvsx_vsix({
            pkg_path,
            is_clean: () => true,
            run_package: () => {
                during = fs.readFileSync(pkg_path, "utf8");
            },
        });
        assert.ok(during.includes("\r\n"));
        assert.ok(!/[^\r]\n/.test(during), "no bare LF in a CRLF file");
        assert.ok(during.endsWith("\r\n"));
        assert.ok(!during.includes(PYLANCE));
        assert.strictEqual(fs.readFileSync(pkg_path, "latin1"), original);
    });

    test("preserves LF in the rewritten manifest", () => {
        write_pkg("\n");
        let during = "";
        build_openvsx_vsix({
            pkg_path,
            is_clean: () => true,
            run_package: () => {
                during = fs.readFileSync(pkg_path, "utf8");
            },
        });
        assert.ok(!during.includes("\r"));
    });

    test("only the dependency line differs from the original text", () => {
        const original = write_pkg("\r\n");
        let during = "";
        build_openvsx_vsix({
            pkg_path,
            is_clean: () => true,
            run_package: () => {
                during = fs.readFileSync(pkg_path, "utf8");
            },
        });
        const expected = original.replace(`        "${PYLANCE}",\r\n`, "");
        assert.strictEqual(during, expected);
    });

    test("refuses and does not call run_package when the file has uncommitted changes", () => {
        const original = write_pkg("\n");
        let called = false;
        assert.throws(
            () =>
                build_openvsx_vsix({
                    pkg_path,
                    is_clean: () => false,
                    run_package: () => {
                        called = true;
                    },
                }),
            /uncommitted changes/
        );
        assert.strictEqual(called, false);
        assert.strictEqual(fs.readFileSync(pkg_path, "latin1"), original);
    });

    test("default clean check uses git diff: a modified file in a temp repo is refused, a committed one is accepted", () => {
        const git = (...args) =>
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, stdio: "ignore" });
        write_pkg("\n");
        git("init", "-q");
        git("add", "package.json");
        git("commit", "-q", "-m", "init");

        let calls = 0;
        build_openvsx_vsix({ pkg_path, run_package: () => calls++ });
        assert.strictEqual(calls, 1);

        fs.appendFileSync(pkg_path, " ");
        assert.throws(() => build_openvsx_vsix({ pkg_path, run_package: () => calls++ }), /uncommitted changes/);
        assert.strictEqual(calls, 1);
    });
});

suite("check_openvsx_deps helpers", () => {
    const noSleep = () => Promise.resolve();

    test("dependencies_from_manifest", () => {
        assert.deepStrictEqual(check.dependencies_from_manifest(sample_pkg()), [PYLANCE, "ms-python.python", "ms-python.debugpy"]);
        assert.deepStrictEqual(check.dependencies_from_manifest({}), []);
    });

    test("classify_status: 200 present, 404 missing, others retry", () => {
        assert.strictEqual(check.classify_status(200), "present");
        assert.strictEqual(check.classify_status(404), "missing");
        assert.strictEqual(check.classify_status(500), "retry");
        assert.strictEqual(check.classify_status(503), "retry");
        assert.strictEqual(check.classify_status(429), "retry");
    });

    test("is_prerelease: true, absent, false", () => {
        const wrap = (props) => `<?xml version="1.0"?><PackageManifest><Metadata><Properties>${props}</Properties></Metadata></PackageManifest>`;
        assert.strictEqual(
            check.is_prerelease(wrap('<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0"/><Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"/>')),
            true
        );
        assert.strictEqual(check.is_prerelease(wrap('<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0"/>')), false);
        assert.strictEqual(check.is_prerelease(wrap('<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="false"/>')), false);
    });

    test("check_dependency: 200 present", async () => {
        const urls = [];
        const r = await check.check_dependency("ms-python.python", {
            fetcher: async (u) => (urls.push(u), 200),
            sleep: noSleep,
        });
        assert.strictEqual(r.state, "present");
        assert.deepStrictEqual(urls, ["https://open-vsx.org/api/ms-python/python"]);
    });

    test("check_dependency: 404 missing, no retry", async () => {
        let n = 0;
        const r = await check.check_dependency(PYLANCE, { fetcher: async () => (n++, 404), sleep: noSleep });
        assert.strictEqual(r.state, "missing");
        assert.strictEqual(n, 1);
    });

    test("check_dependency: 5xx then 200 succeeds after a retry", async () => {
        const statuses = [503, 200];
        const sleeps = [];
        const r = await check.check_dependency("ms-python.debugpy", {
            fetcher: async () => statuses.shift(),
            sleep: async (ms) => {
                sleeps.push(ms);
            },
        });
        assert.strictEqual(r.state, "present");
        assert.strictEqual(sleeps.length, 1);
    });

    test("check_dependency: network error then 200 succeeds", async () => {
        let n = 0;
        const r = await check.check_dependency("ms-python.python", {
            fetcher: async () => {
                if (n++ === 0) {
                    throw new Error("ECONNRESET");
                }
                return 200;
            },
            sleep: noSleep,
        });
        assert.strictEqual(r.state, "present");
    });

    test("check_dependency: persistent 5xx is unreachable after 3 retries with growing backoff", async () => {
        let n = 0;
        const sleeps = [];
        const r = await check.check_dependency("ms-python.python", {
            fetcher: async () => (n++, 502),
            sleep: async (ms) => {
                sleeps.push(ms);
            },
            backoff_ms: 10,
        });
        assert.strictEqual(r.state, "unreachable");
        assert.strictEqual(n, 4);
        assert.deepStrictEqual(sleeps, [10, 20, 40]);
    });
});

suite("check_openvsx_deps main", () => {
    const noSleep = () => Promise.resolve();
    const info = (deps, version = "2.7.0", prerelease = false) => ({ version, dependencies: deps, prerelease });
    /** @type {Record<string, any>} */
    const infos = {
        "openvsx.vsix": info(["ms-python.python", "ms-python.debugpy"]),
        "marketplace.vsix": info([PYLANCE, "ms-python.python", "ms-python.debugpy"]),
    };
    const read_info = (/** @type {string} */ f) => infos[f];
    const argv = (...a) => ["node", "check_openvsx_deps.js", ...a];
    /** @type {string[]} */
    let logs = [];
    /** @param {Record<string, any>} injected */
    const run = (args, injected) =>
        check.main(args, {
            sleep: noSleep,
            read_info,
            ...injected,
            log: (/** @type {string} */ l) => void logs.push(l),
            error: (/** @type {string} */ l) => void logs.push(l),
        });

    setup(() => {
        logs = [];
    });

    test("passes when all dependencies of the Open VSX VSIX resolve", async () => {
        const code = await run(argv("openvsx.vsix", "marketplace.vsix"), { fetcher: async () => 200 });
        assert.strictEqual(code, 0);
    });

    test("fails and names Pylance when the dependency is missing (the 2.7.0 failure)", async () => {
        const fetcher = async (/** @type {string} */ u) => (u.endsWith("/vscode-pylance") ? 404 : 200);
        const code = await run(argv("marketplace.vsix"), { fetcher });
        assert.strictEqual(code, 1);
        assert.ok(logs.some((l) => l.includes(PYLANCE) && l.includes("::error::")));
    });

    test("a 404 still fails with --warn-on-network-error", async () => {
        const fetcher = async (/** @type {string} */ u) => (u.endsWith("/vscode-pylance") ? 404 : 200);
        const code = await run(argv("marketplace.vsix", "--warn-on-network-error"), { fetcher });
        assert.strictEqual(code, 1);
    });

    test("unreachable fails by default and warns with --warn-on-network-error", async () => {
        const fetcher = async () => 503;
        const hard = await run(argv("openvsx.vsix"), { fetcher });
        assert.strictEqual(hard, 1);
        logs.length = 0;
        const soft = await run(argv("openvsx.vsix", "--warn-on-network-error"), { fetcher });
        assert.strictEqual(soft, 0);
        assert.ok(logs.some((l) => l.startsWith("::warning::")));
    });

    test("fails on a version mismatch between the two VSIXs", async () => {
        infos["other.vsix"] = info(["ms-python.python"], "2.7.1");
        const code = await run(argv("openvsx.vsix", "other.vsix"), { fetcher: async () => 200 });
        assert.strictEqual(code, 1);
        assert.ok(logs.some((l) => l.includes("Version mismatch")));
    });

    test("fails on a pre-release flag mismatch between the two VSIXs", async () => {
        infos["pre.vsix"] = info(["ms-python.python"], "2.7.0", true);
        const code = await run(argv("openvsx.vsix", "pre.vsix"), { fetcher: async () => 200 });
        assert.strictEqual(code, 1);
        assert.ok(logs.some((l) => l.includes("Pre-release flag mismatch")));
    });

    test("bad usage exits 2", async () => {
        assert.strictEqual(await run(argv(), {}), 2);
        assert.strictEqual(await run(argv("a", "b", "c"), {}), 2);
    });
});
