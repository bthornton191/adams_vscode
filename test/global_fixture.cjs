const net = require("net");
const path = require("path");
const fs = require("fs");
const { spawn, exec } = require("child_process");
// eslint-disable-next-line no-unused-vars -- pre-existing unused import
const { getPort, evaluate_exp, execute_cmd } = require("../src/aview.ts.js");
const { waitFor } = require("./utils.js");
const cwd = path.join(__dirname, "working_directory");
const pidCwd = require("pid-cwd");
const process = require("process");

const log_file = path.join(cwd, "aview.log");

async function mochaGlobalSetup() {
    if (!process.env._ADAMS_LAUNCH_COMMAND) {
        throw new Error(
            "The full test run launches Adams View but no Adams install was resolved. " +
                "Set ADAMS_TEST_LAUNCH_COMMAND to an mdi.bat (or mdi) path, or ADAMS_LAUNCH_COMMAND " +
                "to any release install's launch command. To run without Adams use `npm run test:unit`.",
        );
    }
    console.log("Start all tests.");
    await clearStaleAviewPortSetting();
    await new Promise((resolve, reject) => {
        launchAdamsIfNotRunning((err) => (err ? reject(err) : resolve()));
    });
    console.log("Global setup complete.");
}

async function mochaGlobalTeardown() {
    console.log("All tests complete.");
    await new Promise((resolve, reject) => {
        killAdamsIfRunningInDir(cwd, resolve);
    });
    console.log("Global teardown complete.");
}

/**
 * Kill all processes with a given name
 * @param {String} proc_name - The name of the process to kill
 * @param {Function} done - Callback function to be called when all processes have been killed
 */
// eslint-disable-next-line no-unused-vars -- pre-existing unused helper (kills by image name; do not call)
function killAllProcsOfName(proc_name, done = () => {}) {
    exec("tasklist", (err, stdout, stderr) => {
        let lines = stdout.split("\n");
        let matchingLines = lines.filter((line) =>
            line.toLowerCase().includes(proc_name.toLowerCase()),
        );

        if (matchingLines.length === 0) {
            console.log("No processes found with the name: " + proc_name);
        } else {
            matchingLines.forEach((line) => {
                let pid = line.split(proc_name)[1].trim().split(" ")[0];
                killProcByPid(pid);
            });
        }
    });
}

/**
 * Kill a process by its PID
 * @param {number|string} pid - The PID of the process to kill
 */
function killProcByPid(pid) {
    try {
        process.kill(Number(pid), "SIGTERM");
        console.log("Killed process with PID: " + pid);
    } catch (err) {
        console.log("Failed to kill process with PID: " + pid);
    }
}

function launchAdamsIfNotRunning(done = (err) => {}) {
    ensurePortNotHeldByOther(cwd, (err) => {
        if (err) {
            done(err);
            return;
        }
        startAdamsView((startErr) => {
            if (startErr) {
                done(startErr);
                return;
            }
            // `command_server start` is in the log, but that does not prove THIS Adams
            // got the port: if another checkout's Adams holds it, the bind failed and
            // every test would silently talk to the other Adams.
            confirmPortOwnership(cwd, done);
        });
    });
}

/**
 * Compare two directories as the same place (slashes, case on Windows, symlinks).
 * @param {String} a
 * @param {String} b
 * @returns {Boolean}
 */
function samePath(a, b) {
    function norm(p) {
        let r = path.resolve(p);
        try {
            r = fs.realpathSync.native(r);
        } catch (e) {
            // Not on disk (or not readable): compare the resolved text.
        }
        return process.platform === "win32" ? r.toLowerCase() : r;
    }
    return norm(a) === norm(b);
}

function portHeldMessage(port, otherCwd) {
    return (
        `Port ${port} is held by an Adams View running in ${otherCwd}; ` +
        "stop it or wait for that run to finish, then re-run. " +
        "Only one checkout can run the Adams suite at a time."
    );
}

/**
 * Before launching: if something already answers on the command-server port, it must
 * be an Adams View running in `dir` (a leftover of this checkout, which startAdamsView
 * restarts). Another checkout's Adams is never killed; setup fails instead of starting
 * a second Adams that cannot bind the port.
 *
 * @param {String} dir - This checkout's test working directory
 * @param {Function} done - `done(err)`; `err` is set when the port belongs to someone else
 */
function ensurePortNotHeldByOther(dir, done = (err) => {}) {
    checkIfCommandServerRunning((running) => {
        if (!running) {
            done();
            return;
        }
        getCwdOfRunningCommandServer((otherCwd, err) => {
            if (err) {
                // Cannot tell whose it is. confirmPortOwnership() fails the run after
                // launch if the new Adams did not get the port.
                console.warn(
                    `Port ${getPort()} answers but getcwd() failed (${err}); launching Adams View anyway.`,
                );
                done();
            } else if (samePath(otherCwd, dir)) {
                console.log("Command server is running. Restarting Adams View in working directory...");
                done();
            } else {
                done(new Error(portHeldMessage(getPort(), otherCwd)));
            }
        });
    });
}

/**
 * After launching: the command server on the configured port must be the Adams just
 * started in `dir`. Retries while the server comes up (the log line precedes the bind).
 *
 * @param {String} dir - The directory Adams View was launched in
 * @param {Function} done - `done(err)`
 * @param {{attempts?: number, intervalMs?: number}} [options]
 */
function confirmPortOwnership(dir, done = (err) => {}, { attempts = 20, intervalMs = 500 } = {}) {
    function attempt(n) {
        getCwdOfRunningCommandServer((serverCwd, err) => {
            if (!err) {
                if (samePath(serverCwd, dir)) {
                    done();
                } else {
                    done(new Error(portHeldMessage(getPort(), serverCwd)));
                }
                return;
            }
            if (n + 1 >= attempts) {
                done(
                    new Error(
                        `No command server answered getcwd() on port ${getPort()} after launching ` +
                            `Adams View in ${dir} (${err}). Check ${path.join(dir, "aview.log")}.`,
                    ),
                );
                return;
            }
            setTimeout(() => attempt(n + 1), intervalMs);
        });
    }
    attempt(0);
}

const ASTALE_KEY = "msc-adams.aviewPortNumber";

/**
 * Remove `msc-adams.aviewPortNumber` from a workspace settings file. The port suite
 * sets it to 5003 and resets it afterwards; a run that times out leaves 5003 behind,
 * and (the file is gitignored) every later run in the checkout then connects to 5003.
 *
 * @param {String} settingsPath - Path to a settings.json
 * @returns {Boolean} true if the setting was found and removed
 */
function removeStaleAviewPortSetting(settingsPath) {
    if (!fs.existsSync(settingsPath)) {
        return false;
    }
    const text = fs.readFileSync(settingsPath, "utf8");
    if (!text.includes(ASTALE_KEY)) {
        return false;
    }
    let out;
    try {
        const json = JSON.parse(text);
        if (!Object.prototype.hasOwnProperty.call(json, ASTALE_KEY)) {
            return false;
        }
        delete json[ASTALE_KEY];
        out = JSON.stringify(json, null, 4) + "\n";
    } catch (e) {
        // settings.json allows comments and trailing commas: edit the text instead.
        const line = new RegExp(`^[ \\t]*"msc-adams\\.aviewPortNumber"[ \\t]*:[^\\r\\n]*\\r?\\n?`, "m");
        out = text.replace(line, "");
        if (out === text) {
            return false;
        }
        // The removed entry may have been the last one, leaving a trailing comma.
        out = out.replace(/,(\s*})/, "$1");
    }
    fs.writeFileSync(settingsPath, out);
    return true;
}

/**
 * Global-setup step: drop a stale `msc-adams.aviewPortNumber` from test/.vscode and wait
 * for the already-running extension host to reload it, so getPort() (used by every
 * connection check below) is the default again.
 *
 * @param {String} [settingsPath]
 * @returns {Promise<boolean>} true if a stale setting was removed
 */
async function clearStaleAviewPortSetting(
    settingsPath = path.join(__dirname, ".vscode", "settings.json"),
) {
    if (!removeStaleAviewPortSetting(settingsPath)) {
        return false;
    }
    console.log(
        `Removed a stale ${ASTALE_KEY} from ${settingsPath} (left by an earlier run that did not finish).`,
    );
    try {
        await waitFor(() => getPort() === 5002, {
            timeoutMs: 10000,
            description: `${ASTALE_KEY} to reload as the default`,
        });
    } catch (e) {
        console.warn(`${e.message}. Continuing with port ${getPort()}.`);
    }
    return true;
}

/**
 * Check if the command server is running
 * @param {(running: boolean) => void} done - Callback function that takes a boolean as an argument
 */
function checkIfCommandServerRunning(done = (running) => {}) {
    const client = new net.Socket();
    client.on("error", function (err) {
        done(false);
    });
    client.connect(getPort(), "localhost", function () {
        client.destroy();
        done(true);
    });
}

/**
 * Get the current working directory of the command server
 * @param {(cwd: string|null, err?: Error) => void} done - Callback function that takes the current working directory as an argument
 */
// eslint-disable-next-line no-unused-vars -- pre-existing unused helper
function getCwdOfRunningCommandServer(done = (cwd, err) => {}) {
    evaluate_exp(
        "getcwd()",
        () => {},
        (result, err) => {
            if (err) {
                done(undefined, err);
                return;
            }
            done(path.resolve(result));
        },
    );
}

/**
 * Start Adams View
 * @param {Function} done - Callback function to be called when Adams View is started
 * @param {number} port - Optional port number for the command server. If not specified, uses default (5002)
 * @param {string} dir - Optional directory to start Adams View in. If not specified, uses default working directory
 */
function startAdamsView(done, port = null, dir = null) {
    const workDir = dir || cwd;
    console.log(`Starting Adams View in ${workDir}${port ? ` on port ${port}` : ""}...`);

    // Create directory if it doesn't exist
    if (!fs.existsSync(workDir)) {
        fs.mkdirSync(workDir, { recursive: true });
    }

    killAdamsIfRunningInDir(workDir, () => {
        console.log("Running aview start command...");
        fs.writeFileSync(
            path.join(workDir, "aviewBS.cmd"),
            'var set var=.mdi.tmp_int int=(eval(run_python_code("import threading")))',
        );
        fs.writeFileSync(path.join(workDir, "aview.cmd"), "command_server start");
        fs.writeFileSync(path.join(workDir, "aviewAS.cmd"), "");

        const spawnOptions = {
            cwd: workDir,
            shell: true,
        };

        // Only set ADAMS_LISTENER_PORT environment variable if port is specified
        if (port) {
            spawnOptions.env = {
                ...process.env,
                ADAMS_LISTENER_PORT: port.toString(),
            };
        }

        spawn(`"${process.env._ADAMS_LAUNCH_COMMAND}"`, ["aview", "ru-s", "i"], spawnOptions);

        // Wait for Adams View to start using polling instead of blocking
        console.log("Waiting for Adams View to start...");
        pollForAdamsViewStart(0, done, 60, 500, workDir);
    });
}

/**
 * Poll for Adams View to start by checking the log file
 * @param {number} attempts - The number of attempts so far
 * @param {Function} done - Callback function to be called when Adams View is started
 * @param {number} maxAttempts - Maximum number of attempts before giving up
 * @param {number} interval - Interval in milliseconds between attempts
 * @param {string} dir - Optional directory where Adams View is running. If not specified, uses default working directory
 */
function pollForAdamsViewStart(attempts, done, maxAttempts = 60, interval = 500, dir = null) {
    const workDir = dir || cwd;
    const logFile = path.join(workDir, "aview.log");

    if (attempts >= maxAttempts) {
        console.error(
            `Adams View failed to start after ${(maxAttempts * interval) / 1000} seconds`,
        );
        done();
        return;
    }

    // Check if the log file exists and contains the expected content
    try {
        if (
            fs.existsSync(logFile) &&
            fs.readFileSync(logFile, "utf8").includes("command_server start")
        ) {
            console.log("Adams View Started!");
            done();
            return;
        }
    } catch (error) {
        console.log(`Error checking log file: ${error.message}`);
    }

    // Schedule the next check
    setTimeout(
        () => pollForAdamsViewStart(attempts + 1, done, maxAttempts, interval, dir),
        interval,
    );
}

/**
 * Kill Adams View if it is running in the current working directory
 * @param {string|null} dir - The directory to check
 * @param {Function} done - Callback function to be called when Adams View is killed
 */
function killAdamsIfRunningInDir(dir, done = () => {}) {
    checkIfAdamsRunningInDir(dir, (pid) => {
        if (pid !== 0) {
            console.log(`There is already a running Adams View process in ${dir}. Killing it...`);
            killProcByPid(pid);
        }

        let logFile;
        if (dir === null) {
            logFile = log_file;
        } else {
            logFile = path.join(dir, "aview.log");
        }

        // Delete the log file if it exists
        console.log("Deleting log file...");
        if (fs.existsSync(logFile)) {
            function deleteLogFile() {
                if (fs.existsSync(logFile)) {
                    try {
                        fs.unlinkSync(logFile);
                        console.log("Log file deleted successfully.");
                    } catch (error) {
                        console.log("Log file is locked. Retrying in 1 second...");
                        setTimeout(deleteLogFile, 1000);
                    }
                }
            }
            deleteLogFile();
        }

        done();
    });
}

/**
 * Check if Adams View is running in the current working directory
 * @param {String} dir - The directory to check
 * @param {Function} done - Callback function that takes the PID of the running Adams View process as an argument
 */
function checkIfAdamsRunningInDir(dir, done = (pid) => {}) {
    console.log(`Checking if Adams View is running in ${dir}`);
    const proc_name = "aview.exe";
    exec("tasklist", (err, stdout, stderr) => {
        let lines = stdout.split("\n");
        let matchingLines = lines.filter((line) =>
            line.toLowerCase().includes(proc_name.toLowerCase()),
        );
        if (matchingLines.length === 0) {
            done(0);
        } else {
            matchingLines.forEach((line) => {
                let pid = parseInt(line.split(proc_name)[1].trim().split(" ")[0]);
                console.log(`- Checking PID: ${pid}...`);
                pidCwd(pid).then((cwd_) => {
                    if (path.resolve(cwd_) == path.resolve(dir)) {
                        console.log(`- Found Adams View process in ${dir} with PID: ${pid}`);
                        done(pid);
                    } else if (matchingLines.indexOf(line) === matchingLines.length - 1) {
                        console.log(`- No Adams View process found in ${dir}`);
                        done(0);
                    }
                });
            });
        }
    });
}

exports.mochaGlobalSetup = mochaGlobalSetup;
exports.mochaGlobalTeardown = mochaGlobalTeardown;
exports.startAdamsView = startAdamsView;
exports.killAdamsIfRunningInDir = killAdamsIfRunningInDir;
exports.checkIfAdamsRunningInDir = checkIfAdamsRunningInDir;
exports.ensurePortNotHeldByOther = ensurePortNotHeldByOther;
exports.confirmPortOwnership = confirmPortOwnership;
exports.removeStaleAviewPortSetting = removeStaleAviewPortSetting;
exports.clearStaleAviewPortSetting = clearStaleAviewPortSetting;
