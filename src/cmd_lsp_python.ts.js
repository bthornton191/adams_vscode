/**
 * Picks the Python interpreter that runs the Adams CMD language server.
 *
 * Resolution order (first usable wins):
 *   1. `msc-adams.linter.pythonPath`        -> source "explicit"
 *   2. the Python extension's active env    -> source "python_extension_active"
 *   3. `python.defaultInterpreterPath`      -> source "python_extension"
 *   4. bare `python`                        -> source "default"
 *
 * The active environment is skipped (and the reason recorded in `skipped`) when
 * it is older than MIN_PYTHON, because the vendored pygls 3.x needs Python
 * >= 3.11 -- selecting a 3.9/3.10 venv must not break a server that used to work.
 *
 * Pure and injectable: the Python extension's `environments` API is passed in,
 * so tests can hand in a stub. Callback style (no async/await in src/).
 */

/** Minimum Python for the vendored language-server dependencies (pygls 3.0.0). */
const MIN_PYTHON = { major: 3, minor: 11 };

/** How long to wait for `resolveEnvironment` before giving up on the active env. */
const DEFAULT_RESOLVE_TIMEOUT_MS = 5000;

/**
 * Looks up the Python extension's `environments` API.
 * Returns undefined when the extension is missing, not activated, or too old to
 * expose `environments`.
 *
 * @param {object} vscode  the `vscode` module (or a stub with `extensions`)
 * @returns {object|undefined}
 */
function get_python_environments_api(vscode) {
    try {
        const ext = vscode && vscode.extensions && vscode.extensions.getExtension("ms-python.python");
        const exports_ = ext && ext.exports;
        return (exports_ && exports_.environments) || undefined;
    } catch (e) {
        return undefined;
    }
}

/**
 * @param {{major?: number, minor?: number}|undefined|null} version
 * @returns {boolean|null} true/false against MIN_PYTHON; null when unknown
 */
function meets_min_python(version) {
    if (!version || !Number.isInteger(version.major) || !Number.isInteger(version.minor)) {
        return null;
    }
    if (version.major !== MIN_PYTHON.major) {
        return version.major > MIN_PYTHON.major;
    }
    return version.minor >= MIN_PYTHON.minor;
}

function format_version(version) {
    if (!version || version.major === undefined) {
        return "unknown version";
    }
    return `${version.major}.${version.minor === undefined ? "?" : version.minor}`;
}

/**
 * @typedef {object} PythonResolution
 * @property {string} path     interpreter to launch
 * @property {"explicit"|"python_extension_active"|"python_extension"|"default"} source
 * @property {string[]} skipped  human-readable reasons earlier candidates were skipped
 *
 * @param {object} config
 * @param {string} [config.explicit_python]          `msc-adams.linter.pythonPath`
 * @param {string} [config.default_interpreter_path] `python.defaultInterpreterPath`
 * @param {object} [config.folder_uri]               folder the active env is looked up for
 * @param {object|undefined} python_ext_api  Python extension `environments` API (or a stub)
 * @param {(result: PythonResolution) => void} done  called exactly once
 * @param {object} [opts]
 * @param {number} [opts.timeout_ms]
 * @param {Function} [opts.set_timeout]
 * @param {Function} [opts.clear_timeout]
 */
function resolve_python(config, python_ext_api, done, opts) {
    config = config || {};
    opts = opts || {};
    const skipped = [];
    let finished = false;

    function finish(py_path, source) {
        if (finished) {
            return;
        }
        finished = true;
        done({ path: py_path, source: source, skipped: skipped });
    }

    function fall_back() {
        if (config.default_interpreter_path) {
            finish(config.default_interpreter_path, "python_extension");
        } else {
            finish("python", "default");
        }
    }

    function skip(reason) {
        skipped.push(reason);
        fall_back();
    }

    if (config.explicit_python) {
        finish(config.explicit_python, "explicit");
        return;
    }

    if (
        !python_ext_api ||
        typeof python_ext_api.getActiveEnvironmentPath !== "function" ||
        typeof python_ext_api.resolveEnvironment !== "function"
    ) {
        skip("Python extension environments API unavailable");
        return;
    }

    let env_ref;
    let pending;
    try {
        env_ref = python_ext_api.getActiveEnvironmentPath(config.folder_uri);
        if (!env_ref) {
            skip("Python extension reports no active environment");
            return;
        }
        pending = python_ext_api.resolveEnvironment(env_ref);
    } catch (e) {
        skip(`Python extension active environment lookup failed: ${e && e.message}`);
        return;
    }

    const set_timeout = opts.set_timeout || setTimeout;
    const clear_timeout = opts.clear_timeout || clearTimeout;
    const timer = set_timeout(function () {
        skip("Python extension did not resolve the active environment in time");
    }, opts.timeout_ms === undefined ? DEFAULT_RESOLVE_TIMEOUT_MS : opts.timeout_ms);

    Promise.resolve(pending).then(
        function (env) {
            clear_timeout(timer);
            if (finished) {
                return;
            }
            const exe = env && env.executable && env.executable.uri && env.executable.uri.fsPath;
            if (!exe) {
                skip("Python extension active environment has no interpreter executable");
                return;
            }
            const ok = meets_min_python(env.version);
            if (ok === null) {
                skip(`active environment ${exe} has an unknown Python version`);
                return;
            }
            if (!ok) {
                skip(
                    `active environment ${exe} is Python ${format_version(env.version)}, ` +
                        `older than the required ${MIN_PYTHON.major}.${MIN_PYTHON.minor}`,
                );
                return;
            }
            finish(exe, "python_extension_active");
        },
        function (err) {
            clear_timeout(timer);
            skip(`Python extension could not resolve the active environment: ${err && err.message}`);
        },
    );
}

/**
 * True when two interpreter paths name the same file (case-insensitive and
 * separator-insensitive on Windows).
 *
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @param {string} [platform]
 */
function same_python_path(a, b, platform) {
    if (!a || !b) {
        return a === b;
    }
    const path = require("path");
    const win = (platform || process.platform) === "win32";
    const norm = function (p) {
        const n = (win ? path.win32 : path.posix).normalize(p);
        return win ? n.toLowerCase() : n;
    };
    return norm(a) === norm(b);
}

exports.MIN_PYTHON = MIN_PYTHON;
exports.get_python_environments_api = get_python_environments_api;
exports.meets_min_python = meets_min_python;
exports.resolve_python = resolve_python;
exports.same_python_path = same_python_path;
