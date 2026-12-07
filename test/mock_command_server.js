/**
 * Mock of the Adams View command server, for tests that must not need Adams.
 *
 * Speaks the protocol as `src/aview.ts.js` uses it. Two exchanges, each on its
 * own TCP connection, with NO terminator and NO server-side close:
 *
 *   cmd <text>     ->  "cmd: <code>"            (0 = ok, 1 = Adams reported an error)
 *   query <exp>    ->  "query: <type> : <count> : <bytes>"   (description)
 *                  <-  "OK"                      (client acknowledges)
 *                  ->  <data>                    (data line)
 *
 * Real exchanges recorded against Adams View 2023.4.1 (command_server start,
 * 2026-12-02; `>` is client -> server, `<` is server -> client):
 *
 *   > cmd model create model=rec_m          < cmd: 0
 *   > cmd bogus command here                < cmd: 1
 *   > cmd model create model=rec_m  (again) < cmd: 1
 *   > query .rec_m.name                     < query: str : 1 : 0        > OK  < rec_m
 *   > query db_exists("nope")               < query: int : 1 : 0        > OK  < 0
 *   > query 2.5                             < query: float : 1 : 0      > OK  < 2.5
 *   > query (eval(2.5*2))                   < query: float : 1 : 0      > OK  < 5.0
 *   > query (eval({1,2,3}))                 < query: int : 3 : 12       > OK  < (1, 2, 3)
 *   > query (eval({1.5,2.5}))               < query: float : 2 : 8      > OK  < (1.5, 2.5)
 *   > query (eval({"a","b"}))               < query: str : 2 : 0        > OK  < ('a', 'b')
 *   > query .rec_m.ground.m.location        < query: float : 3 : 12     > OK  < (1.5, 2.0, 3.0)
 *   > query DB_CHILDREN(.rec_m.ground, "marker")
 *                                           < query: str : 2 : 0        > OK  < ('.rec_m.ground.m1', '.rec_m.ground.m2')
 *   > query nosuchfunc(1)                   (no reply at all; the client must time out)
 *
 * Notes from the recording:
 *  - The third description field is the payload size in bytes for multi-value
 *    numerics (4 per element) and 0 otherwise.
 *  - Multi-value data is a Python tuple repr, "(1, 2, 3)". `src/aview.ts.js`
 *    parseData unwraps it (numbers: split on ","; strings: the quoted items are
 *    extracted, never split on the comma). A multi-value reply that is not a
 *    tuple, like "1, 2, 3", is still split on ", ".
 *    The mock is faithful to Adams by default. Use `rawData` to send exactly
 *    the string a test wants instead (e.g. "1, 2, 3", the form parseData
 *    documents).
 *
 * Usage (callback style, like the rest of the repo; tests wrap in Promises):
 *
 *   const mock = createMockCommandServer();
 *   suiteSetup((done) => mock.start(done));
 *   suiteTeardown((done) => mock.stop(done));
 *   setup(() => { mock.reset(); restorePort = stubAviewPort(mock.port); });
 *   teardown(() => restorePort());
 *
 * It always listens on an ephemeral port (never 5002/5003), so it cannot clash
 * with a real Adams View or another worktree's test run.
 */
const net = require("net");

const DEFAULT_BEHAVIOR = {
    // Reply code for `cmd`: a number, or a function (text) => number.
    cmdCode: 0,
    // Query results: a map exp -> { type, values } | { type, rawData } ...
    queries: {},
    // ... or a function (exp) => { type, values, rawData }. Wins over `queries`.
    query: null,
    // Used when neither `queries` nor `query` matches.
    defaultQuery: { type: "int", values: [0] },

    // --- failure hooks -------------------------------------------------------
    // Wait this long before EVERY reply (description and data separately).
    delayMs: 0,
    // Split every reply over several TCP segments:
    //   { size: 3, gapMs: 20 }          fixed chunk size
    //   { sizes: [4, 2], gapMs: 20 }    explicit chunk sizes (rest is one chunk)
    split: null,
    // "all":  read the request, never answer (a server that accepts and hangs).
    // "data": send the description, read OK, never send the data line.
    silent: null,
    // Close the socket mid-exchange:
    //   "onRequest":        close on receiving the request, no reply
    //   "afterDescription": send the description, then close without waiting for OK
    //   "midReply":         send the first half of the first reply, then close
    close: null,
};

function formatValue(type, value) {
    if (type === "float" && Number.isInteger(value)) {
        return value.toFixed(1); // Python repr: 2.0, not 2
    }
    if (type === "str") {
        return String(value);
    }
    return String(value);
}

function pyRepr(type, value) {
    if (type === "str") {
        return "'" + String(value).replace(/'/g, "\\'") + "'";
    }
    return formatValue(type, value);
}

/**
 * Build the description line and data line Adams would send.
 * @param {{type: string, values?: Array, count?: number, rawData?: string}} result
 * @returns {{description: string, data: string}}
 */
function renderQueryReply(result) {
    const type = result.type || "str";
    const values = result.values || [];
    const count = result.count !== undefined ? result.count : values.length;
    const bytes = count > 1 && (type === "int" || type === "float") ? count * 4 : 0;
    const description = `query: ${type} : ${count} : ${bytes}`;

    let data;
    if (result.rawData !== undefined) {
        data = String(result.rawData);
    } else if (values.length === 1) {
        data = formatValue(type, values[0]);
    } else {
        data = "(" + values.map((v) => pyRepr(type, v)).join(", ") + ")";
    }
    return { description, data };
}

function createMockCommandServer() {
    let behavior = { ...DEFAULT_BEHAVIOR };
    const sockets = new Set();
    const requests = [];
    let server = null;
    let port = 0;

    function sleep(ms, fn) {
        if (ms > 0) {
            setTimeout(fn, ms);
        } else {
            fn();
        }
    }

    /** Write `text` honouring the `split` hook, then call `cb`. */
    function writeReply(socket, text, cb = () => {}) {
        const split = behavior.split;
        if (!split) {
            socket.write(text, cb);
            return;
        }
        const gapMs = split.gapMs === undefined ? 20 : split.gapMs;
        const chunks = [];
        if (split.sizes) {
            let at = 0;
            for (const size of split.sizes) {
                chunks.push(text.slice(at, at + size));
                at += size;
            }
            if (at < text.length) {
                chunks.push(text.slice(at));
            }
        } else {
            const size = split.size || 1;
            for (let at = 0; at < text.length; at += size) {
                chunks.push(text.slice(at, at + size));
            }
        }
        const sendNext = (i) => {
            if (i >= chunks.length) {
                cb();
                return;
            }
            if (socket.destroyed) {
                return;
            }
            socket.write(chunks[i], () => setTimeout(() => sendNext(i + 1), gapMs));
        };
        sendNext(0);
    }

    function reply(socket, text, cb) {
        sleep(behavior.delayMs, () => {
            if (!socket.destroyed) {
                writeReply(socket, text, cb);
            }
        });
    }

    function resolveQuery(exp) {
        if (typeof behavior.query === "function") {
            const r = behavior.query(exp);
            if (r) {
                return r;
            }
        }
        if (Object.prototype.hasOwnProperty.call(behavior.queries, exp)) {
            return behavior.queries[exp];
        }
        return behavior.defaultQuery;
    }

    function handleCmd(socket, text) {
        const code =
            // @ts-expect-error cmdCode is number|function; typeof narrowing is lost through the behavior object
            typeof behavior.cmdCode === "function" ? behavior.cmdCode(text) : behavior.cmdCode;
        reply(socket, `cmd: ${code}`);
    }

    function handleQuery(socket, exp) {
        const { description, data } = renderQueryReply(resolveQuery(exp));

        if (behavior.close === "afterDescription") {
            socket.write(description, () => socket.destroy());
            return;
        }
        if (behavior.close === "midReply") {
            socket.write(description.slice(0, Math.max(1, Math.floor(description.length / 2))), () =>
                socket.destroy(),
            );
            return;
        }

        let awaitingOk = true;
        socket.removeAllListeners("data");
        socket.on("data", (chunk) => {
            const msg = chunk.toString();
            requests.push({ type: "ack", text: msg });
            if (!awaitingOk) {
                return;
            }
            if (msg.trim() !== "OK") {
                return;
            }
            awaitingOk = false;
            if (behavior.silent === "data") {
                return;
            }
            reply(socket, data);
        });
        reply(socket, description);
    }

    function onConnection(socket) {
        sockets.add(socket);
        socket.setNoDelay(true);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {}); // client resets are not test failures here
        socket.on("data", (chunk) => {
            const msg = chunk.toString();
            const space = msg.indexOf(" ");
            const verb = space === -1 ? msg : msg.slice(0, space);
            const rest = space === -1 ? "" : msg.slice(space + 1);
            requests.push({ type: verb, text: rest });

            if (behavior.close === "onRequest") {
                socket.destroy();
                return;
            }
            if (behavior.silent === "all") {
                return;
            }
            if (verb === "cmd") {
                handleCmd(socket, rest);
            } else if (verb === "query") {
                handleQuery(socket, rest);
            }
            // Anything else: Adams' behaviour is unknown; stay silent.
        });
    }

    return {
        /** Listening port (valid after start()). */
        get port() {
            return port;
        },
        /** Every request seen so far: [{ type: "cmd"|"query"|"ack"|<verb>, text }]. */
        get requests() {
            return requests;
        },
        /** Number of currently open client connections. */
        get openConnections() {
            return sockets.size;
        },

        /** Listen on an ephemeral loopback port. */
        start(done = () => {}) {
            server = net.createServer(onConnection);
            server.on("error", done);
            server.listen(0, "127.0.0.1", () => {
                port = server.address().port;
                server.removeListener("error", done);
                done();
            });
        },

        /** Close the listener and every open connection. */
        stop(done = () => {}) {
            for (const s of sockets) {
                s.destroy();
            }
            sockets.clear();
            if (!server || !server.listening) {
                done();
                return;
            }
            server.close(() => done());
        },

        /**
         * Hook: refuse connections. Closes the listener but remembers the port,
         * so clients get ECONNREFUSED. (The port could in theory be grabbed by
         * another process before resume(); acceptable for a loopback test.)
         */
        /** @param {(...args: any[]) => void} [done] */
        refuse(done = () => {}) {
            for (const s of sockets) {
                s.destroy();
            }
            sockets.clear();
            if (!server || !server.listening) {
                done();
                return;
            }
            server.close(() => done());
        },

        /** Undo refuse(): listen again on the same port. */
        /** @param {(...args: any[]) => void} [done] */
        resume(done = () => {}) {
            if (server && server.listening) {
                done();
                return;
            }
            server = net.createServer(onConnection);
            server.listen(port, "127.0.0.1", () => done());
        },

        /** Merge per-test behavior (see DEFAULT_BEHAVIOR for the options). */
        configure(partial) {
            behavior = { ...behavior, ...partial };
        },

        /** Restore default behavior and forget recorded requests. */
        reset() {
            behavior = { ...DEFAULT_BEHAVIOR, queries: {} };
            requests.length = 0;
        },
    };
}

/**
 * Get a loopback port that nothing is listening on (connections are refused).
 * Prefer mock.refuse() when you already have a mock; this is for tests that
 * only need a dead port.
 */
function getClosedPort(done) {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
        // @ts-expect-error server.address() is an AddressInfo for a TCP listener
        const p = s.address().port;
        s.close(() => done(p));
    });
}

/**
 * Point `msc-adams.aviewPortNumber` at `port` by stubbing
 * `vscode.workspace.getConfiguration`. Every other setting passes through.
 * Returns a function that restores the original; call it from teardown/finally.
 * `getPort()` in src/aview.ts.js reads the setting at call time, so the stub
 * takes effect immediately.
 */
function stubAviewPort(port) {
    const vscode = require("vscode");
    const original = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = function (section, scope) {
        const config = original.call(this, section, scope);
        if (section !== "msc-adams") {
            return config;
        }
        // WorkspaceConfiguration's own `get` is a frozen property, so a Proxy
        // cannot override it; delegate through a plain object instead.
        return {
            get: (key, defaultValue) =>
                key === "aviewPortNumber" ? port : config.get(key, defaultValue),
            has: (key) => config.has(key),
            inspect: (key) => config.inspect(key),
            update: (...args) => config.update(...args),
        };
    };
    return () => {
        vscode.workspace.getConfiguration = original;
    };
}

exports.createMockCommandServer = createMockCommandServer;
exports.getClosedPort = getClosedPort;
exports.stubAviewPort = stubAviewPort;
exports.renderQueryReply = renderQueryReply;
