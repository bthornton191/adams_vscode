const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { getLatestAdamsVersions } = require("./utils.js");

// Fake Adams install root with a mix of release and pre-release folders.
const ROOT = path.join(__dirname, "working_directory", "adams_versions_fixture");

function makeInstalls(names) {
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const name of names) {
        fs.mkdirSync(path.join(ROOT, name, "common"), { recursive: true });
    }
}

// Any existing install path works as ADAMS_LAUNCH_COMMAND; only its grandparent folder matters.
const LAUNCH_CMD = path.win32.join(ROOT, "2023_4_1", "common", "mdi.bat");

suite("getLatestAdamsVersions", () => {
    suiteTeardown(() => {
        fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    test("picks the newest release and ignores pre-release folders", () => {
        makeInstalls([
            "2023_4_1",
            "2025_2_1",
            "2026_1",
            "2026_2_ga",
            "2026_2_RC-011803",
            "2026_2_Beta-011281",
        ]);
        const result = getLatestAdamsVersions({ ADAMS_LAUNCH_COMMAND: LAUNCH_CMD }, "win32");
        assert.strictEqual(result, path.win32.join(ROOT, "2026_1", "common", "mdi.bat"));
    });

    test("compares versions numerically, not as strings", () => {
        makeInstalls(["2026_2", "2026_10", "2026_2_1"]);
        const result = getLatestAdamsVersions({ ADAMS_LAUNCH_COMMAND: LAUNCH_CMD }, "win32");
        assert.strictEqual(result, path.win32.join(ROOT, "2026_10", "common", "mdi.bat"));
    });

    test("treats a patch release as newer than its base release", () => {
        makeInstalls(["2026_1", "2026_1_1"]);
        const result = getLatestAdamsVersions({ ADAMS_LAUNCH_COMMAND: LAUNCH_CMD }, "win32");
        assert.strictEqual(result, path.win32.join(ROOT, "2026_1_1", "common", "mdi.bat"));
    });

    test("ADAMS_TEST_LAUNCH_COMMAND overrides auto-detection", () => {
        makeInstalls(["2026_1", "2026_2"]);
        const pinned = "D:\\Adams\\2025_2_1\\common\\mdi.bat";
        const result = getLatestAdamsVersions(
            { ADAMS_TEST_LAUNCH_COMMAND: pinned, ADAMS_LAUNCH_COMMAND: LAUNCH_CMD },
            "win32",
        );
        assert.strictEqual(result, pinned);
    });

    test("returns null when only pre-release folders exist", () => {
        makeInstalls(["2026_2_ga", "2026_2_RC-011803"]);
        assert.strictEqual(
            getLatestAdamsVersions({ ADAMS_LAUNCH_COMMAND: LAUNCH_CMD }, "win32"),
            null,
        );
    });

    test("returns null when no launch command is configured", () => {
        assert.strictEqual(getLatestAdamsVersions({}, "win32"), null);
    });

    test("on Linux, goes up two folders and returns <version>/mdi", () => {
        makeInstalls(["2026_1", "2026_2", "2026_2_ga"]);
        const posixRoot = ROOT.split(path.sep).join("/");
        const result = getLatestAdamsVersions(
            { ADAMS_LAUNCH_COMMAND: `${posixRoot}/2026_1/mdi` },
            "linux",
        );
        assert.strictEqual(result, `${posixRoot}/2026_2/mdi`);
    });
});
