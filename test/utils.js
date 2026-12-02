const net = require("net");
const { evaluate_exp, getPort } = require("../src/aview.ts.js");
const path = require("path");
const fs = require("fs");

/**
 * Wait until Adams View answers on the command server, retrying every 5 s
 * while the connection is refused, times out or is closed early.
 * `done` is called once, on success only.
 *
 * @param {(data?: any) => void} [done]
 */
function waitForAdamsConnection(done = () => {}) {
    evaluate_exp(
        "db_exists('.mdi')",
        () => {},
        (data, err) => {
            if (err) {
                console.log(`No answer from Adams View (${err.code || err.message}). Retrying in 5 seconds...`);
                setTimeout(waitForAdamsConnection, 5000, done);
                return;
            }
            done(data);
        },
    );
}

/**
 * Parents
 * @param {path.ParsedPath} p
 * @param {number} n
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

/**
 * Poll `fn` until it returns a truthy value, and resolve with that value.
 * `fn` may be async; a throw or a falsy result means "not yet". Rejects with a
 * descriptive error once `timeoutMs` has passed (also when a single `fn` call
 * hangs), so a broken feature fails the test instead of hitting the 300 s
 * mocha timeout.
 *
 * @param {() => any} fn
 * @param {{timeoutMs?: number, intervalMs?: number, description?: string}} [options]
 * @returns {Promise<any>}
 */
async function waitFor(fn, { timeoutMs = 30000, intervalMs = 250, description = "condition" } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = "no result yet";
    for (;;) {
        const remaining = deadline - Date.now();
        let timer;
        try {
            const value = await Promise.race([
                Promise.resolve().then(fn),
                new Promise((_, reject) => {
                    timer = setTimeout(
                        () => reject(Object.assign(new Error("attempt still pending"), { pendingAttempt: true })),
                        Math.max(remaining, 1),
                    );
                }),
            ]);
            if (value) {
                return value;
            }
            last = `last value: ${value}`;
        } catch (err) {
            // The deadline race rejects an attempt that is still running; keep
            // the more useful message from the previous attempt in that case.
            if (!(err && err.pendingAttempt)) {
                last = `last error: ${(err && err.message) || err}`;
            }
        } finally {
            clearTimeout(timer);
        }
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs} ms waiting for ${description} (${last})`);
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}

/**
 * Promise wrapper around evaluate_exp with a deadline. evaluate_exp itself
 * times out (a few seconds), but the deadline here is the one the caller asked
 * for, e.g. for a slow expression. Rejects when Adams cannot be reached or does
 * not answer.
 *
 * @param {string} exp - Adams expression
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
function evaluateExpression(exp, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`No answer from Adams to query '${exp}' within ${timeoutMs} ms`)),
            timeoutMs,
        );
        evaluate_exp(
            exp,
            () => {},
            (data, err) => {
                clearTimeout(timer);
                if (err) {
                    reject(
                        new Error(
                            err.code === "ETIMEDOUT"
                                ? `No answer from Adams to query '${exp}' within ${timeoutMs} ms`
                                : `Query '${exp}' failed: ${err.code || err.message}`,
                        ),
                    );
                } else {
                    resolve(data);
                }
            },
            { timeout_ms: timeoutMs },
        );
    });
}

/**
 * Write a marker line to the Adams log (via the command server) and resolve
 * once Adams has executed it: the command server replies after running the
 * command, and the socket is destroyed afterwards. When `logFilePath` is given,
 * also wait until the marker shows up in that file past its pre-call length,
 * so a later "last line of aview.log" assertion cannot read a stale line.
 * Rejects on a connection error, an unexpected reply or `timeoutMs`.
 *
 * @param {string} line - Marker text
 * @param {{logFilePath?: string|null, timeoutMs?: number}} [options]
 * @returns {Promise<void>}
 */
async function logLine(line = "", { logFilePath = null, timeoutMs = 15000 } = {}) {
    const sizeBefore = logFilePath && fs.existsSync(logFilePath) ? fs.statSync(logFilePath).size : 0;
    await new Promise((resolve, reject) => {
        const client = new net.Socket();
        let settled = false;
        const finish = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            client.destroy();
            err ? reject(err) : resolve();
        };
        const timer = setTimeout(
            () => finish(new Error(`Adams did not acknowledge log marker '${line}' within ${timeoutMs} ms`)),
            timeoutMs,
        );
        client.on("error", (/** @type {NodeJS.ErrnoException} */ err) =>
            finish(new Error(`Could not send log marker '${line}': ${err.code || err.message}`)),
        );
        client.connect(getPort(), "localhost", () => {
            client.once("data", (data) => {
                const reply = data.toString();
                finish(reply === "cmd: 0" ? null : new Error(`Unexpected reply to log marker '${line}': ${reply}`));
            });
            client.write(`cmd var set var=.mdi.tmpstr str=(eval(str_print('! > ${line}')))`);
        });
    });
    if (logFilePath) {
        await waitFor(
            () => {
                const size = fs.statSync(logFilePath).size;
                const text = fs.readFileSync(logFilePath, "utf8");
                // A log that shrank was restarted: read it from the top.
                return text.slice(size < sizeBefore ? 0 : sizeBefore).includes(`> ${line}`);
            },
            { timeoutMs, intervalMs: 100, description: `log marker '${line}' in ${logFilePath}` },
        );
    }
}

exports.waitForAdamsConnection = waitForAdamsConnection;
exports.waitFor = waitFor;
exports.evaluateExpression = evaluateExpression;
exports.logLine = logLine;
exports.get_parents = get_parents;
exports.getLatestAdamsVersions = getLatestAdamsVersions;
exports.listTestFiles = listTestFiles;
exports.ADAMS_SUITE_SUFFIX = ADAMS_SUITE_SUFFIX;
