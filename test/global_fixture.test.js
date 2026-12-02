/**
 * Tests for the port-ownership and stale-setting logic in test/global_fixture.cjs.
 * No Adams required: the command server is the mock from test/mock_command_server.js
 * (ephemeral port, answers getcwd() with whatever path the test configures).
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
    ensurePortNotHeldByOther,
    confirmPortOwnership,
    removeStaleAviewPortSetting,
    clearStaleAviewPortSetting,
} = require("./global_fixture.cjs");
const { createMockCommandServer, getClosedPort, stubAviewPort } = require("./mock_command_server.js");

const MY_DIR = path.join(os.tmpdir(), "adams_fixture_me", "test", "working_directory");
const OTHER_DIR = path.join(os.tmpdir(), "adams_fixture_other", "test", "working_directory");

/** Resolve with the `err` that ensurePortNotHeldByOther passes to its callback. */
function ensure(dir) {
    return new Promise((resolve) => ensurePortNotHeldByOther(dir, (err) => resolve(err)));
}

suite("global fixture: port ownership", function () {
    this.timeout(20000);

    const mock = createMockCommandServer();
    let restorePort;
    suiteSetup((done) => mock.start(done));
    suiteTeardown((done) => mock.stop(done));
    setup(() => {
        mock.reset();
        restorePort = stubAviewPort(mock.port);
    });
    teardown(() => restorePort());

    function answerCwd(dir) {
        mock.configure({ queries: { "getcwd()": { type: "str", values: [dir] } } });
    }

    async function pointAtClosedPort() {
        const closed = await new Promise((resolve) => getClosedPort(resolve));
        restorePort();
        restorePort = stubAviewPort(closed);
        return closed;
    }

    suite("ensurePortNotHeldByOther (before launch)", () => {
        test("fails with a clear error naming the port and the other cwd when another checkout holds the port", async () => {
            answerCwd(OTHER_DIR);
            const err = await ensure(MY_DIR);
            assert.ok(err instanceof Error, "expected an error");
            assert.ok(
                err.message.includes(`Port ${mock.port} is held by an Adams View running in`),
                err.message,
            );
            assert.ok(err.message.includes(path.resolve(OTHER_DIR)), err.message);
            assert.match(err.message, /stop it or wait/);
        });

        test("passes when the port is held by an Adams in this checkout's working directory", async () => {
            answerCwd(MY_DIR);
            assert.strictEqual(await ensure(MY_DIR), undefined);
        });

        test("compares paths, not text (slashes)", async () => {
            answerCwd(MY_DIR.split(path.sep).join("/"));
            assert.strictEqual(await ensure(MY_DIR), undefined);
        });

        test("passes when nothing answers on the port", async () => {
            await pointAtClosedPort();
            assert.strictEqual(await ensure(MY_DIR), undefined);
        });

        test("does not block when the server answers but getcwd() fails", async () => {
            mock.configure({ close: "onRequest" });
            assert.strictEqual(await ensure(MY_DIR), undefined);
        });
    });

    suite("confirmPortOwnership (after launch)", () => {
        const quick = { attempts: 3, intervalMs: 10 };
        const confirm = (dir) =>
            new Promise((resolve) => confirmPortOwnership(dir, (err) => resolve(err), quick));

        test("fails when the server on the port is not the Adams just launched", async () => {
            answerCwd(OTHER_DIR);
            const err = await confirm(MY_DIR);
            assert.ok(err instanceof Error, "expected an error");
            assert.ok(
                err.message.includes(`Port ${mock.port} is held by an Adams View running in`),
                err.message,
            );
            assert.ok(err.message.includes(path.resolve(OTHER_DIR)), err.message);
        });

        test("passes when the server on the port runs in the launch directory", async () => {
            answerCwd(MY_DIR);
            assert.strictEqual(await confirm(MY_DIR), undefined);
        });

        test("fails after the retries when no command server answers", async () => {
            const closed = await pointAtClosedPort();
            const t0 = Date.now();
            const err = await confirm(MY_DIR);
            assert.ok(err instanceof Error);
            assert.ok(
                err.message.includes(`No command server answered getcwd() on port ${closed}`),
                err.message,
            );
            assert.ok(Date.now() - t0 < 5000, "must give up quickly with small attempts/interval");
        });
    });
});

suite("global fixture: stale aviewPortNumber setting", function () {
    this.timeout(20000);

    let dir;
    let file;
    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "adams_fixture_settings_"));
        file = path.join(dir, "settings.json");
    });
    teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

    test("removes the setting and keeps the others", () => {
        fs.writeFileSync(
            file,
            JSON.stringify({ "msc-adams.aviewPortNumber": 5003, "editor.tabSize": 2 }, null, 4),
        );
        assert.strictEqual(removeStaleAviewPortSetting(file), true);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "editor.tabSize": 2 });
    });

    test("leaves an empty object when it was the only setting", () => {
        fs.writeFileSync(file, '{\n    "msc-adams.aviewPortNumber": 5003\n}\n');
        assert.strictEqual(removeStaleAviewPortSetting(file), true);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});
    });

    test("handles comments and trailing commas (JSONC) without dropping them", () => {
        fs.writeFileSync(
            file,
            '{\n    // keep me\n    "editor.tabSize": 2,\n    "msc-adams.aviewPortNumber": 5003,\n}\n',
        );
        assert.strictEqual(removeStaleAviewPortSetting(file), true);
        const text = fs.readFileSync(file, "utf8");
        assert.ok(!text.includes("aviewPortNumber"), text);
        assert.ok(text.includes("// keep me"), text);
        assert.ok(text.includes('"editor.tabSize": 2'), text);
    });

    test("JSONC where the stale entry is last (no trailing comma) stays valid", () => {
        fs.writeFileSync(
            file,
            '{\n    // keep me\n    "editor.tabSize": 2,\n    "msc-adams.aviewPortNumber": 5003\n}\n',
        );
        assert.strictEqual(removeStaleAviewPortSetting(file), true);
        const text = fs.readFileSync(file, "utf8");
        assert.ok(!text.includes("aviewPortNumber"), text);
        assert.ok(!/,\s*}/.test(text), text);
    });

    test("returns false and does not touch the file when the setting is absent", () => {
        const original = '{\n    "editor.tabSize": 2\n}\n';
        fs.writeFileSync(file, original);
        assert.strictEqual(removeStaleAviewPortSetting(file), false);
        assert.strictEqual(fs.readFileSync(file, "utf8"), original);
    });

    test("returns false when there is no settings file", () => {
        assert.strictEqual(removeStaleAviewPortSetting(path.join(dir, "missing.json")), false);
    });

    test("clearStaleAviewPortSetting removes a 5003 setting and reports it", async () => {
        fs.writeFileSync(file, '{ "msc-adams.aviewPortNumber": 5003 }');
        assert.strictEqual(await clearStaleAviewPortSetting(file), true);
        assert.ok(!fs.readFileSync(file, "utf8").includes("aviewPortNumber"));
        assert.strictEqual(await clearStaleAviewPortSetting(file), false);
    });
});
