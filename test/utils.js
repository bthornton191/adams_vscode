const { evaluate_exp } = require("../src/aview.ts.js");
const path = require("path");
const fs = require("fs");

function waitForAdamsConnection(done = () => {}) {
    evaluate_exp(
        "db_exists('.mdi')",
        (msg) => {
            if (msg.includes("ECONNREFUSED") || msg.includes("ECONNRESET")) {
                console.log("Connection refused. Retrying in 5 second...");
                setTimeout(waitForAdamsConnection, 5000, done);
            }
        },
        done
    );
}

/**
 * Parents
 * @param {path.ParsedPath} p
 * @param {int} n
 * @returns {path.ParsedPath}
 */
function get_parents(p, n) {
    let result = p;
    for (let i = 0; i < n; i++) {
        result = path.parse(result.dir);
    }
    return result;
}

// Release install folders look like 2026_1 or 2023_4_1. Pre-release builds
// (2026_2_ga, 2026_2_RC-011803, 2026_2_Beta-011281) are excluded so the test
// Adams version never silently changes when a dev build is installed.
const RELEASE_DIR_PATTERN = /^\d+_\d+(_\d+)?$/;

function compareVersionDirs(a, b) {
    const pa = a.split("_").map(Number);
    const pb = b.split("_").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * Resolve the Adams launch command the test suite runs against.
 *
 * ADAMS_TEST_LAUNCH_COMMAND pins an exact install and wins when set.
 * Otherwise the newest *release* install next to ADAMS_LAUNCH_COMMAND is used.
 *
 * @param {object} [env] - Environment variables (defaults to process.env)
 * @param {string} [platform] - Platform (defaults to process.platform)
 * @returns {string|null} Path to mdi.bat (Windows) or mdi, or null if unresolved
 */
function getLatestAdamsVersions(env = process.env, platform = process.platform) {
    const win = platform === "win32";
    const p = win ? path.win32 : path.posix;

    if (env.ADAMS_TEST_LAUNCH_COMMAND) {
        return env.ADAMS_TEST_LAUNCH_COMMAND;
    }

    const adamsLaunchCmd = env.ADAMS_LAUNCH_COMMAND;

    if (!adamsLaunchCmd) {
        console.error("Neither ADAMS_TEST_LAUNCH_COMMAND nor ADAMS_LAUNCH_COMMAND is set.");
        return null;
    }

    // Folder holding all Adams installs (e.g. C:\Program Files\MSC.Software\Adams)
    let adams_path = adamsLaunchCmd;
    for (let i = 0; i < (win ? 3 : 2); i++) {
        adams_path = p.dirname(adams_path);
    }

    const releases = fs
        .readdirSync(adams_path)
        .filter((f) => RELEASE_DIR_PATTERN.test(f))
        .sort(compareVersionDirs);

    if (releases.length === 0) {
        console.error(`No Adams release installs found in ${adams_path}.`);
        return null;
    }

    const latest = releases[releases.length - 1];
    return win ? p.join(adams_path, latest, "common", "mdi.bat") : p.join(adams_path, latest, "mdi");
}

// Suites that need a live Adams View (command server) or a real Adams install
// are named `*.adams.test.js`. Everything else is a unit suite: it runs with no
// Adams, no ADAMS_* env vars and no global fixture (`npm run test:unit`).
const ADAMS_SUITE_SUFFIX = ".adams.test.js";

/**
 * List the test files for a run, absolute paths, sorted.
 *
 * @param {{unitOnly?: boolean}} [options] - unitOnly drops `*.adams.test.js`
 * @param {string} [dir] - Test directory (defaults to this folder)
 * @returns {string[]}
 */
function listTestFiles({ unitOnly = false } = {}, dir = __dirname) {
    return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".test.js"))
        .filter((f) => !(unitOnly && f.endsWith(ADAMS_SUITE_SUFFIX)))
        .sort()
        .map((f) => path.join(dir, f));
}

exports.waitForAdamsConnection = waitForAdamsConnection;
exports.get_parents = get_parents;
exports.getLatestAdamsVersions = getLatestAdamsVersions;
exports.listTestFiles = listTestFiles;
exports.ADAMS_SUITE_SUFFIX = ADAMS_SUITE_SUFFIX;
