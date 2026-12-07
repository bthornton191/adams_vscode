const net = require("net");

// Short exchanges (queries, library bookkeeping) and exchanges that run user
// code. Adams answers a `cmd` (and a `query`) only AFTER it has finished running
// it: a `cmd file python read` of a script that sleeps 8 s is answered at 8 s
// (measured against Adams View 2026_2, 2026-12-02). Any timeout on Run
// Selection therefore also caps how long a script may run, so running code has
// no limit by default (0 = wait indefinitely); the user can opt in to one.
const DEFAULT_TIMEOUT_SECONDS = 5;

// A data reply has no terminator: it is complete after this much silence.
const IDLE_MS = 50;

// "cmd: <code>" (0 = ok, non-zero = Adams reported an error).
const CMD_REPLY = /^cmd: -?\d+\s*$/;
// "query: <type> : <count> [: <bytes>]". <bytes> is 0 except for multi-value
// numerics (4 per element).
const QUERY_DESCRIPTION = /^\s*query:\s*(\w+)\s*:\s*(\d+)\s*(?::\s*(\d+))?\s*$/;

// Dynamic port accessor so that changes to the configuration are honored without restart.
function getPort() {
    const vscode = require("vscode");
    return vscode.workspace.getConfiguration("msc-adams").get("aviewPortNumber") || 5002;
}

/**
 * Timeout for one exchange with the command server, read at call time.
 *
 * @param {boolean} [run] - true for exchanges that run user code (Run Selection, execute_cmd)
 * @returns {number} milliseconds; 0 = no timeout (run exchanges only, when
 *   `aviewRunTimeoutSeconds` is not a positive number)
 */
function getTimeoutMs(run = false) {
    const vscode = require("vscode");
    const key = run ? "aviewRunTimeoutSeconds" : "aviewTimeoutSeconds";
    const seconds = Number(vscode.workspace.getConfiguration("msc-adams").get(key));
    if (seconds > 0) {
        return seconds * 1000;
    }
    return run ? 0 : DEFAULT_TIMEOUT_SECONDS * 1000;
}

function timeout_error(timeout_ms) {
    return Object.assign(new Error(`No reply from Adams View within ${timeout_ms / 1000} s`), {
        code: "ETIMEDOUT",
    });
}

function closed_error() {
    return Object.assign(new Error("Adams View closed the connection before it replied"), {
        code: "ECONNRESET",
    });
}

/**
 * Open one exchange: a socket plus a timer. `finish` ends it exactly once
 * (destroys the socket, stops the timers, calls `callback`); every later call,
 * e.g. the 'close' event that follows our own destroy, is ignored.
 */
function begin_exchange(timeout_ms, callback) {
    const client = new net.Socket();
    const exchange = { client, idle: null, timer: null, finished: false };
    exchange.finish = function (err, result) {
        if (exchange.finished) {
            return;
        }
        exchange.finished = true;
        clearTimeout(exchange.timer);
        clearTimeout(exchange.idle);
        client.destroy();
        callback(err, result);
    };
    if (timeout_ms > 0) {
        exchange.timer = setTimeout(() => exchange.finish(timeout_error(timeout_ms)), timeout_ms);
    }
    client.on("error", (err) => exchange.finish(err));
    return exchange;
}

/**
 * Send a `cmd` request and hand back Adams' reply.
 *
 * `done(err, reply)`: `err` is set for a refused connection, a timeout or a
 * connection closed before any reply (`err.code` is the socket error code,
 * "ETIMEDOUT" for a timeout, "ECONNRESET" for an early close); otherwise
 * `reply` is the trimmed reply text, e.g. "cmd: 0". A reply other than
 * "cmd: 0" is NOT an `err`; the caller decides what a rejected command means.
 * `done` is called exactly once. The server is never required to close the
 * socket: the reply is complete as soon as it matches /^cmd: -?\d+\s*$/.
 *
 * @param {string} cmd
 * @param {{timeout_ms?: number, sent?: (err?: Error) => void}} [options] `timeout_ms: 0`
 *   waits indefinitely (the default for `cmd`, see `getTimeoutMs(true)`)
 * @param {function} [done]
 */
function send_cmd(cmd, options = {}, done = () => {}) {
    const timeout_ms = options.timeout_ms !== undefined ? options.timeout_ms : getTimeoutMs(true);
    const sent = options.sent || (() => {});
    const exchange = begin_exchange(timeout_ms, done);
    const client = exchange.client;
    let buffer = "";

    client.on("data", (chunk) => {
        buffer += chunk.toString();
        if (CMD_REPLY.test(buffer)) {
            exchange.finish(null, buffer.trim());
        }
    });
    client.on("close", () => {
        // An unparseable reply is still a reply; none at all is an early close.
        if (buffer.trim()) {
            exchange.finish(null, buffer.trim());
        } else {
            exchange.finish(closed_error());
        }
    });
    client.connect(getPort(), "localhost", () => client.write(`cmd ${cmd}`, sent));
}

/**
 * Send a `query` request and hand back the parsed value.
 *
 * Three steps on one connection: the description ("query: str : 1 : 0"), our
 * "OK", then the data line. Neither reply has a terminator. The description is
 * complete once it parses to a type and an integer count (at once when its
 * byte-count field is a final "0", after a short idle window otherwise, since a
 * multi-digit count could still be arriving). The data reply is complete after
 * a short idle window past the first data chunk, or on close.
 *
 * `done(err, data)`: see `send_cmd` for `err`.
 *
 * @param {string} exp
 * @param {{timeout_ms?: number}} [options]
 * @param {function} [done]
 */
function send_query(exp, options = {}, done = () => {}) {
    const timeout_ms = options.timeout_ms !== undefined ? options.timeout_ms : getTimeoutMs(false);
    const exchange = begin_exchange(timeout_ms, done);
    const client = exchange.client;
    let phase = "description";
    let buffer = "";
    let type_ = null;
    let num = 0;

    function finish_description() {
        const m = QUERY_DESCRIPTION.exec(buffer);
        if (phase !== "description" || !m) {
            return;
        }
        [type_, num] = parseDescription(buffer);
        phase = "data";
        buffer = "";
        client.write("OK");
    }

    client.on("data", (chunk) => {
        buffer += chunk.toString();
        clearTimeout(exchange.idle);
        if (phase === "description") {
            const m = QUERY_DESCRIPTION.exec(buffer);
            if (!m) {
                return;
            }
            if (m[3] === "0") {
                finish_description();
            } else {
                exchange.idle = setTimeout(finish_description, IDLE_MS);
            }
        } else {
            exchange.idle = setTimeout(
                () => exchange.finish(null, parseData(buffer, type_, num)),
                IDLE_MS,
            );
        }
    });
    client.on("close", () => {
        if (phase === "data" && buffer) {
            exchange.finish(null, parseData(buffer, type_, num));
        } else {
            exchange.finish(closed_error());
        }
    });
    client.connect(getPort(), "localhost", () => client.write(`query ${exp}`));
}

/**
 * Run an Adams command through the command server.
 *
 * `done(err, reply)` is called exactly once: `err` on a refused connection, a
 * timeout or an early close, otherwise `reply` ("cmd: 0" on success; a
 * rejected command is logged but is not an `err`).
 *
 * @param {string} cmd
 * @param {function} [log]
 * @param {function} [done]
 * @param {(err?: Error) => void} [sent] - called when the request has been written
 * @param {{timeout_ms?: number}} [options]
 */
function execute_cmd(cmd, log = () => {}, done = () => {}, sent = () => {}, options = {}) {
    send_cmd(cmd, { sent, timeout_ms: options.timeout_ms }, function (err, reply) {
        if (err) {
            log(`Error running command '${cmd}': ${err.toString()}`);
            done(err);
            return;
        }
        if (reply !== "cmd: 0") {
            log("Unexpected response from Adams View: " + reply);
        } else {
            log(`Command successful: '${cmd}'`);
        }
        done(undefined, reply);
    });
}

/**
 * Evaluate an Adams expression through the command server.
 *
 * `done(data)` on success, `done(undefined, err)` on a refused connection, a
 * timeout or an early close. Called exactly once.
 *
 * @param {string} exp
 * @param {function} [log]
 * @param {function} [done]
 * @param {{timeout_ms?: number}} [options]
 */
function evaluate_exp(exp, log = () => {}, done = (data, err) => {}, options = {}) {
    send_query(exp, { timeout_ms: options.timeout_ms }, function (err, data) {
        if (err) {
            log(`Error evaluating expression '${exp}': ` + err.toString());
            done(undefined, err);
            return;
        }
        done(data);
    });
}

/**
 * Parse the description response from the server
 * @param {String} response - The response from the server
 * @returns {Array} - The type and number of the data
 */
function parseDescription(response) {
    let result = response.trim().split(/[ :]+/);
    let type_ = result[1];
    let num = parseInt(result[2]);

    return [type_, num];
}

/**
 * Parse the data line of a query reply.
 *
 * Adams answers a multi-value query with a Python tuple repr, e.g. "(1, 2, 3)"
 * or "('a', 'b')". For `num > 1` such a reply is unwrapped; any other
 * multi-value reply (e.g. "1, 2, 3") is split on ", ". A single value
 * (`num <= 1`) is never unwrapped.
 * @param {String} response - The data line from the server
 * @param {String} type_ - "int", "float" or "str" (from parseDescription)
 * @param {*} num - The element count (from parseDescription)
 * @returns {*} - A value, or an array of values when `num > 1`
 */
function parseData(response, type_, num) {
    function isBoolean(val) {
        return ["on", "off", "yes", "no"].includes(val.trim().toLowerCase());
    }

    function convertType(type_, val) {
        if (type_ === "str" && isBoolean(val)) {
            // Handle boolean values
            val = ["on", "yes"].includes(val.trim().toLowerCase());
        } else if (type_ == "int") {
            // Handle integer values
            val = parseInt(val);
        } else if (type_ == "float") {
            // Handle float values
            val = parseFloat(val);
        } else if (type_ == "str") {
            // Handle string values
            val = val.trim();
        }

        return val;
    }

    /**
     * Items of a Python tuple repr of strings. Python keeps commas and
     * parentheses inside the quotes and switches to double quotes when the
     * value contains a single quote, so the tuple is never split on commas.
     * @returns {String[]|null} - null when no quoted item is found
     */
    function quotedItems(tuple) {
        const items = [];
        const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
        let m;
        while ((m = re.exec(tuple)) !== null) {
            const raw = m[1] !== undefined ? m[1] : m[2];
            items.push(raw.replace(/\\(['"\\])/g, "$1"));
        }
        return items.length > 0 ? items : null;
    }

    let data;
    if (parseInt(num) > 1) {
        const text = response.trim();
        const isTuple = text.startsWith("(") && text.endsWith(")");
        let parts;
        if (isTuple && (type_ === "int" || type_ === "float")) {
            parts = text.slice(1, -1).split(",").map((val) => val.trim());
        } else if (isTuple && type_ === "str") {
            // Quoted items are data: only the on/off/yes/no check applies.
            const items = quotedItems(text);
            if (items) {
                return items.map((val) => (isBoolean(val) ? convertType(type_, val) : val));
            }
        }
        data = (parts || response.split(", ")).map((val) => convertType(type_, val));
    } else {
        data = convertType(type_, response);
    }
    return data;
}

exports.execute_cmd = execute_cmd;
exports.evaluate_exp = evaluate_exp;
exports.send_cmd = send_cmd;
exports.send_query = send_query;
exports.getTimeoutMs = getTimeoutMs;
exports.getPort = getPort;
exports.parseDescription = parseDescription;
exports.parseData = parseData;
