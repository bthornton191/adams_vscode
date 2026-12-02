/**
 * Diagnostics for the Adams CMD language server start-up.
 *
 * Pure helpers (no top-level `vscode` require, no async/await) used by
 * `cmd_lsp_client.ts.js` to:
 *   - probe the resolved Python interpreter (version / missing / Store alias),
 *   - classify a failed start into a fixed set of categories,
 *   - capture the server's stderr + exit code without ever sending them raw.
 *
 * Privacy: nothing returned for telemetry contains the interpreter path, raw
 * stderr or user/machine names. `sanitize_message` strips paths from the
 * free-text `error_message`.
 */

const MIN_PYTHON = { major: 3, minor: 11 };
const PROBE_TIMEOUT_MS = 5000;
const PROBE_CODE =
    "import sys,platform;print(sys.version_info[0],sys.version_info[1],sys.version_info[2],platform.python_implementation())";
const MAX_CAPTURE_CHARS = 8192;
const MAX_MESSAGE_CHARS = 200;

const ERROR_CATEGORIES = [
    "spawn_enoent",
    "spawn_einval",
    "spawn_other",
    "connection_disposed",
    "epipe",
    "stream_destroyed",
    "server_exit",
    "import_error",
    "python_too_old",
    "unknown",
];

/**
 * Classify how the interpreter was specified. Never returns the path.
 *
 * @param {string} python_path
 * @param {(p: string) => boolean} [exists_sync] - injectable fs.existsSync
 * @returns {"bare_name"|"absolute"|"venv"|"conda"}
 */
function classify_path_kind(python_path, exists_sync) {
    const path = require("path");
    const exists = exists_sync || require("fs").existsSync;
    const p = String(python_path === undefined || python_path === null ? "" : python_path);
    if (!p.includes("/") && !p.includes("\\")) {
        return "bare_name";
    }
    if (!path.win32.isAbsolute(p) && !path.posix.isAbsolute(p)) {
        // Relative path with a separator (e.g. ".venv/Scripts/python.exe").
        // Treated like absolute for reporting purposes.
        return "absolute";
    }
    const sep = p.includes("\\") ? path.win32 : path.posix;
    const dir = sep.dirname(p);
    const parent = sep.dirname(dir);
    const safe_exists = function (candidate) {
        try {
            return !!exists(candidate);
        } catch (e) {
            return false;
        }
    };
    if (
        safe_exists(sep.join(dir, "conda-meta")) ||
        safe_exists(sep.join(parent, "conda-meta"))
    ) {
        return "conda";
    }
    if (safe_exists(sep.join(parent, "pyvenv.cfg")) || safe_exists(sep.join(dir, "pyvenv.cfg"))) {
        return "venv";
    }
    return "absolute";
}

/**
 * Find the first PATH entry providing `name` (Windows only; used to spot the
 * Microsoft Store app-execution alias). Returns the path or null. The result
 * is used locally and never sent.
 */
function find_on_path(name, env_path, exists_sync, platform, list_dir) {
    if ((platform || process.platform) !== "win32") {
        return null;
    }
    const fs = require("fs");
    const exists = exists_sync || fs.existsSync;
    const readdir = list_dir || fs.readdirSync;
    const path = require("path");
    const entries = String(env_path || "")
        .split(";")
        .filter(Boolean);
    const candidates = /\.(exe|bat|cmd)$/i.test(name) ? [name] : [name + ".exe", name];
    for (const entry of entries) {
        for (const c of candidates) {
            const full = path.win32.join(entry.replace(/^"|"$/g, ""), c);
            try {
                if (exists(full)) {
                    return full;
                }
                // fs.existsSync is false for the Store's app-execution alias
                // (a reparse point), but the directory listing shows it.
                if (
                    is_store_alias_path(full) &&
                    readdir(entry).some((n) => String(n).toLowerCase() === c.toLowerCase())
                ) {
                    return full;
                }
            } catch (e) {
                // ignore unreadable PATH entries
            }
        }
    }
    return null;
}

function is_store_alias_path(p) {
    return typeof p === "string" && /[\\/]WindowsApps[\\/]/i.test(p);
}

/**
 * Turn the outcome of the interpreter probe into telemetry properties.
 *
 * @param {(Error & {killed?: boolean, code?: string|number})|null} err - execFile error
 * @param {string} stdout
 * @param {boolean} resolved_is_store - interpreter resolves under WindowsApps
 * @returns {{python_version: string, python_probe_result: string, python_meets_min: string, python_implementation: string}}
 */
function build_probe_result(err, stdout, resolved_is_store) {
    const none = {
        python_version: "none",
        python_meets_min: "unknown",
        python_implementation: "none",
    };
    if (!err) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z0-9_]{1,16})\s*$/.exec(String(stdout || ""));
        if (!m) {
            return Object.assign({ python_probe_result: "error" }, none);
        }
        const major = Number(m[1]);
        const minor = Number(m[2]);
        const meets =
            major > MIN_PYTHON.major || (major === MIN_PYTHON.major && minor >= MIN_PYTHON.minor);
        return {
            python_version: `${m[1]}.${m[2]}.${m[3]}`,
            python_probe_result: "ok",
            python_meets_min: meets ? "true" : "false",
            python_implementation: m[4],
        };
    }
    let result;
    if (err.killed === true || err.code === "ETIMEDOUT") {
        result = "timeout";
    } else if (err.code === 9009) {
        result = "store_alias";
    } else if (resolved_is_store) {
        result = "store_alias";
    } else if (err.code === "ENOENT") {
        result = "not_found";
    } else if (typeof err.code === "number") {
        result = "nonzero_exit";
    } else {
        result = "error";
    }
    return Object.assign({ python_probe_result: result }, none);
}

/**
 * Probe the interpreter. Callback style; never throws; calls `done` exactly once.
 *
 * Injectable (for tests and for reuse by the interpreter-resolution card):
 * `opts.exec_file`, `opts.exists_sync`, `opts.platform`, `opts.env_path`.
 *
 * @param {string} python_path
 * @param {(result: object) => void} done - gets {path_kind, python_version,
 *        python_probe_result, python_meets_min, python_implementation}
 * @param {object} [opts]
 */
function probe_python(python_path, done, opts) {
    const o = opts || {};
    const exec_file = o.exec_file || require("child_process").execFile;
    const command = String(python_path === undefined || python_path === null ? "" : python_path);
    let finished = false;
    let path_kind = "bare_name";
    let resolved_is_store = false;
    try {
        path_kind = classify_path_kind(command, o.exists_sync);
        const resolved =
            path_kind === "bare_name"
                ? find_on_path(
                      command,
                      o.env_path !== undefined ? o.env_path : process.env.PATH || process.env.Path,
                      o.exists_sync,
                      o.platform,
                      o.list_dir,
                  )
                : command;
        resolved_is_store = is_store_alias_path(resolved);
    } catch (e) {
        // classification is best-effort
    }

    function finish(err, stdout) {
        if (finished) {
            return;
        }
        finished = true;
        let result;
        try {
            result = Object.assign(
                { path_kind },
                build_probe_result(err, stdout, resolved_is_store),
            );
        } catch (e) {
            result = {
                path_kind,
                python_version: "none",
                python_probe_result: "error",
                python_meets_min: "unknown",
                python_implementation: "none",
            };
        }
        try {
            done(result);
        } catch (e) {
            // the callback must never break the caller
        }
    }

    try {
        exec_file(
            command,
            ["-c", PROBE_CODE],
            { timeout: o.timeout || PROBE_TIMEOUT_MS, windowsHide: true },
            function (err, stdout) {
                finish(err, stdout);
            },
        );
    } catch (e) {
        finish(e, "");
    }
}

/** Probe result -> flat string properties for a telemetry event. */
function probe_properties(result) {
    return {
        python_version: result.python_version,
        python_probe_result: result.python_probe_result,
        python_meets_min: result.python_meets_min,
        python_implementation: result.python_implementation,
        path_kind: result.path_kind,
    };
}

/** True when the probe shows the user needs a different interpreter. */
function probe_needs_user_action(result) {
    if (!result) {
        return false;
    }
    return (
        result.python_probe_result === "not_found" ||
        result.python_probe_result === "store_alias" ||
        (result.python_probe_result === "ok" && result.python_meets_min === "false")
    );
}

/**
 * Message for the output channel / notification when the probe shows a
 * missing or too-old interpreter. Local only (may be long; no telemetry).
 */
function describe_python_problem(result) {
    const how = "Set msc-adams.linter.pythonPath to a Python 3.11+ interpreter.";
    if (result.python_probe_result === "ok" && result.python_meets_min === "false") {
        return `The Adams CMD linter needs Python 3.11 or newer, but the configured interpreter is Python ${result.python_version}. ${how}`;
    }
    if (result.python_probe_result === "store_alias") {
        return `The Adams CMD linter could not find a working Python: 'python' resolves to the Microsoft Store alias, which is not a real install. ${how}`;
    }
    return `The Adams CMD linter could not find a Python interpreter. ${how}`;
}

/**
 * Message text for any thrown/rejected value. vscode-languageclient rejects
 * `start()` with a plain *string* for spawn failures, so `err.message` is
 * `undefined` there; never let the literal "undefined" through.
 */
function error_message_of(err) {
    let msg;
    try {
        msg = err?.message ?? String(err);
    } catch (e) {
        msg = "";
    }
    if (typeof msg !== "string" || msg === "" || msg === "undefined" || msg === "null") {
        return "unknown error";
    }
    return msg;
}

/**
 * Strip file-system paths from a free-text message (interpreter path, user
 * name in the profile path, ...) and truncate it.
 */
function sanitize_message(message) {
    let s = String(message);
    // The library embeds the interpreter path: "using command <path> failed."
    s = s.replace(/(using (?:command|runtime) ).+? (failed\.)/i, "$1<path> $2");
    // UNC, drive-letter and POSIX absolute paths (a path ends at quote/whitespace).
    s = s.replace(/\\\\[^\s'"`]+/g, "<path>");
    s = s.replace(/[A-Za-z]:[\\/][^\s'"`]*/g, "<path>");
    s = s.replace(/(^|[\s'"`(=])\/(?:[^\s'"`/]+\/)+[^\s'"`]*/g, "$1<path>");
    s = s.replace(/(^|[\s'"`(=])~[\\/][^\s'"`]*/g, "$1<path>");
    if (s.length > MAX_MESSAGE_CHARS) {
        s = s.slice(0, MAX_MESSAGE_CHARS);
    }
    return s;
}

/**
 * Classify a failed server start into the fixed ERROR_CATEGORIES set.
 *
 * @param {*} err - whatever `client.start()` rejected with (Error, string, undefined...)
 * @param {{stderr_text?: string, exit_code?: number|null, probe?: object|null}} [ctx]
 * @returns {string}
 */
function classify_error(err, ctx) {
    const c = ctx || {};
    const stderr_text = String(c.stderr_text || "");
    const message = String(err?.message ?? (typeof err === "string" ? err : ""));
    const code = typeof err?.code === "string" ? err.code : "";
    const probe = c.probe || null;

    // Python 3.11+ missing import that the bundled server needs, etc.
    // A too-old interpreter is the root cause of any import failure, so the
    // probe verdict wins over the stderr classification.
    if (
        probe &&
        probe.python_probe_result === "ok" &&
        probe.python_meets_min === "false"
    ) {
        return "python_too_old";
    }
    if (/ModuleNotFoundError|ImportError/.test(stderr_text)) {
        return "import_error";
    }
    // Node formats spawn failures as "spawn <command> ENOENT" or "spawn EINVAL".
    const spawn_match = /\bspawn\b[^\r\n]*?\b(E[A-Z]+|UNKNOWN)\b/.exec(message);
    const spawn_code = code && /^E[A-Z]+$|^UNKNOWN$/.test(code) && err?.syscall === "spawn" ? code : spawn_match && spawn_match[1];
    if (spawn_code === "ENOENT") {
        return "spawn_enoent";
    }
    if (spawn_code === "EINVAL") {
        return "spawn_einval";
    }
    if (spawn_code || /Launching server using (command|runtime)/i.test(message)) {
        return "spawn_other";
    }
    if (typeof c.exit_code === "number") {
        return "server_exit";
    }
    // Message first, then the captured log (a start() that resolved with the
    // server already dead has no useful message of its own).
    for (const h of [message, stderr_text]) {
        if (/\bEPIPE\b/.test(h) || (h === message && code === "EPIPE")) {
            return "epipe";
        }
        if (/stream was destroyed/i.test(h)) {
            return "stream_destroyed";
        }
        if (/connection got disposed/i.test(h)) {
            return "connection_disposed";
        }
    }
    return "unknown";
}

/**
 * Extract the server exit code from the library's log line
 * "Server process exited with code N." Returns null when absent.
 */
function extract_exit_code(text) {
    const m = /Server process exited with code (-?\d+)/.exec(String(text || ""));
    return m ? Number(m[1]) : null;
}

/**
 * Wrap an output channel so the first MAX_CAPTURE_CHARS of what the language
 * client writes (server stderr and its own log lines) are kept for local
 * classification. Everything is still forwarded to the real channel. The
 * captured text is never sent anywhere.
 *
 * @param {import("vscode").OutputChannel} inner
 * @param {(code: number) => void} [on_exit_code] - called when the library logs the server's exit code
 * @returns {object} OutputChannel-compatible, plus `get_text()` / `get_exit_code()`
 */
function make_capturing_channel(inner, on_exit_code) {
    let text = "";
    let exit_code = null;

    function capture(s) {
        const chunk = String(s === undefined || s === null ? "" : s);
        if (text.length < MAX_CAPTURE_CHARS) {
            text += chunk.slice(0, MAX_CAPTURE_CHARS - text.length);
        }
        const code = extract_exit_code(chunk);
        if (code !== null) {
            exit_code = code;
            if (typeof on_exit_code === "function") {
                try {
                    on_exit_code(code);
                } catch (e) {
                    // diagnostics must never break the client's logging
                }
            }
        }
    }

    function forward(name) {
        return function () {
            if (inner && typeof inner[name] === "function") {
                return inner[name].apply(inner, arguments);
            }
            return undefined;
        };
    }

    return {
        get name() {
            return inner ? inner.name : "Adams CMD Language Server";
        },
        append: function (value) {
            capture(value);
            return forward("append").apply(null, arguments);
        },
        appendLine: function (value) {
            capture(value + "\n");
            return forward("appendLine").apply(null, arguments);
        },
        replace: forward("replace"),
        clear: forward("clear"),
        show: forward("show"),
        hide: forward("hide"),
        // The shared channel outlives any one client; never dispose it here.
        dispose: function () {},
        get_text: function () {
            return text;
        },
        get_exit_code: function () {
            return exit_code;
        },
    };
}

/**
 * Make a LanguageClient's `stop()` safe to call without a handler.
 *
 * vscode-languageclient 9.0.x calls `void this.stop()` from inside
 * `doInitialize` when initialization fails. At that point the state is
 * `starting`/`startFailed`, so `shutdown()` throws "Client is not running and
 * can't be stopped" and the discarded promise rejects with no handler: the
 * extension host reports it as an unhandled rejection (the `unhandlederror`
 * telemetry event). Marking the returned promise as handled removes the
 * noise; callers that await the promise still see the rejection.
 *
 * @param {object} client
 */
function guard_client_stop(client) {
    if (!client || typeof client.stop !== "function") {
        return;
    }
    const original_stop = client.stop;
    client.stop = function () {
        const result = original_stop.apply(client, arguments);
        if (result && typeof result.catch === "function") {
            result.catch(function () {});
        }
        return result;
    };
}

/**
 * Error handler for LanguageClient that does not restart a server which never
 * finished starting.
 *
 * vscode-languageclient 9.0.x's DefaultErrorHandler answers `Restart` when the
 * server's connection closes, even while the client is still `starting`. If the
 * server dies during `initialize` (Python missing/too old, import error), the
 * library re-runs `start()` up to `max_restarts` more times; every attempt
 * strands promises that reject with "Pending response rejected since
 * connection got disposed" and the extension host reports them as unhandled
 * (the `unhandlederror` telemetry event), and each attempt re-fails the same way.
 * After a successful start the default behaviour is kept: restart on a crash,
 * give up after `max_restarts + 1` crashes in 3 minutes.
 *
 * @param {() => boolean} is_started - true once `client.start()` has resolved
 * @param {{ErrorAction: object, CloseAction: object}} lc - the library's enums
 * @param {number} [max_restarts]
 */
function make_error_handler(is_started, lc, max_restarts) {
    const max = max_restarts === undefined ? 4 : max_restarts;
    const restarts = [];
    return {
        error: function (_error, _message, count) {
            if (count && count <= 3) {
                return { action: lc.ErrorAction.Continue };
            }
            return { action: lc.ErrorAction.Shutdown };
        },
        closed: function () {
            if (!is_started()) {
                // handled: the extension reports it; no library error toast.
                return { action: lc.CloseAction.DoNotRestart, handled: true };
            }
            restarts.push(Date.now());
            if (restarts.length <= max) {
                return { action: lc.CloseAction.Restart };
            }
            const diff = restarts[restarts.length - 1] - restarts[0];
            if (diff <= 3 * 60 * 1000) {
                return {
                    action: lc.CloseAction.DoNotRestart,
                    message: `The Adams CMD Language Server crashed ${max + 1} times in the last 3 minutes. The server will not be restarted. See the output for more information.`,
                };
            }
            restarts.shift();
            return { action: lc.CloseAction.Restart };
        },
    };
}

/**
 * True when the client is actually Running. Clients without a numeric `state`
 * (test doubles) count as running.
 */
function is_running(client, State) {
    const running = State && typeof State.Running === "number" ? State.Running : 2;
    return typeof client.state !== "number" || client.state === running;
}

/**
 * Second source of `unhandlederror`: the library's own "on start" promise.
 *
 * `BaseLanguageClient.start()` creates `_onStart` via `createOnStartPromise()`,
 * and ends with `return this._onStart`. When the server's connection closes
 * during `initialize`, `handleConnectionClosed()` resets `_onStart` to
 * `undefined` first, so `start()` returns `undefined` (it RESOLVES) while the
 * original promise is rejected with "Pending response rejected since
 * connection got disposed" and nothing holds it: an unhandled rejection.
 * Marking each created promise as handled removes the noise without changing
 * what callers observe. `createOnStartPromise` is a protected library method;
 * if it is absent (library upgrade) this is a no-op.
 *
 * @param {object} client
 */
function guard_client_start_promise(client) {
    if (!client || typeof client.createOnStartPromise !== "function") {
        return;
    }
    const original = client.createOnStartPromise;
    client.createOnStartPromise = function () {
        const created = original.apply(client, arguments);
        try {
            if (Array.isArray(created) && created[0] && typeof created[0].catch === "function") {
                created[0].catch(function () {});
            }
        } catch (e) {
            // never break the client over diagnostics
        }
        return created;
    };
}

/** Apply every unhandled-rejection guard to a LanguageClient. */
function harden_client(client) {
    guard_client_stop(client);
    guard_client_start_promise(client);
}

exports.is_running = is_running;
exports.guard_client_start_promise = guard_client_start_promise;
exports.harden_client = harden_client;
exports.MIN_PYTHON = MIN_PYTHON;
exports.PROBE_TIMEOUT_MS = PROBE_TIMEOUT_MS;
exports.PROBE_CODE = PROBE_CODE;
exports.ERROR_CATEGORIES = ERROR_CATEGORIES;
exports.classify_path_kind = classify_path_kind;
exports.find_on_path = find_on_path;
exports.build_probe_result = build_probe_result;
exports.probe_python = probe_python;
exports.probe_properties = probe_properties;
exports.probe_needs_user_action = probe_needs_user_action;
exports.describe_python_problem = describe_python_problem;
exports.error_message_of = error_message_of;
exports.sanitize_message = sanitize_message;
exports.classify_error = classify_error;
exports.extract_exit_code = extract_exit_code;
exports.make_capturing_channel = make_capturing_channel;
exports.guard_client_stop = guard_client_stop;
exports.make_error_handler = make_error_handler;
