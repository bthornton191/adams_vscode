/**
 * Per-session usage aggregator.
 *
 * High-volume features (hover, completion, document links) used to send one
 * telemetry event per call. They now bump in-memory counters here, and the
 * counters are flushed as ONE `session_usage` event:
 *
 *  - every 30 minutes, but only when something was counted;
 *  - on `deactivate()` (`shutdown`), before the reporter is disposed;
 *  - counters reset after every flush, so each event covers one window.
 *
 * Generic API (used by the providers, and by later cards for completion
 * acceptance and linter diagnostics):
 *
 *   session.increment("hover_miss");            // measurement hover_miss += 1
 *   session.increment("links_total", n);        // measurement += n
 *   session.add_top("hover_miss_top", word);    // property hover_miss_top = {"word": count}
 *
 * Aggregates that are not counters (e.g. the latest linter-diagnostic snapshot
 * per file) register a collector:
 *
 *   session.add_collector(() => ({ properties: {...}, measurements: {...} }));
 *
 * A collector is called once per flush, must return `undefined` when it has
 * nothing to report, and must reset its own state when it returns data.
 *
 * Every method is null-safe and never throws: telemetry must never block a
 * feature. Counter names become measurement names verbatim; `add_top` names
 * become property names verbatim (JSON `{"key": count}`, highest counts first,
 * at most `top_limits[name]` entries and at most MAX_PROPERTY_CHARS characters).
 */

const { send_event } = require("./telemetry_events.ts.js");

const EVENT_NAME = "session_usage";
const FLUSH_INTERVAL_MS = 30 * 60 * 1000;

/** App Insights truncates property values at 8,192 chars; stay under 8,000. */
const MAX_PROPERTY_CHARS = 8000;
/** Keys longer than this are truncated (an Adams word is never this long). */
const MAX_KEY_CHARS = 64;
/** Distinct keys tracked per top list per window; new keys beyond it are dropped and counted. */
const MAX_DISTINCT_KEYS = 5000;

/** Entries kept per top list. Lists not named here use DEFAULT_TOP_LIMIT. */
const DEFAULT_TOP_LIMITS = { hover_miss_top: 50, hover_hit_top: 20 };
const DEFAULT_TOP_LIMIT = 20;

/**
 * Serialise the top entries of a count map as JSON `{"key": count}`.
 * Sorted by count (descending, ties by key), truncated to `limit` entries, then
 * entries are dropped from the tail until the JSON is at most `max_chars`.
 *
 * @param {Map<string, number>} counts
 * @param {number} limit
 * @param {number} [max_chars]
 * @returns {string|undefined} undefined when there are no entries
 */
function top_json(counts, limit, max_chars = MAX_PROPERTY_CHARS) {
    const entries = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, Math.max(0, limit));
    while (entries.length > 0) {
        const text = JSON.stringify(Object.fromEntries(entries));
        if (text.length <= max_chars) return text;
        entries.pop();
    }
    return undefined;
}

/**
 * @param {object|null} reporter
 * @param {object} [options]
 * @param {number} [options.interval_ms]
 * @param {function} [options.set_interval]   (fn, ms) => handle; injectable for tests
 * @param {function} [options.clear_interval] (handle) => void
 * @param {function} [options.now]            clock in ms
 * @param {object}   [options.top_limits]     name -> max entries
 * @param {number}   [options.max_property_chars]
 */
function create_session(reporter, options = {}) {
    const interval_ms = options.interval_ms || FLUSH_INTERVAL_MS;
    const set_interval = options.set_interval || setInterval;
    const clear_interval = options.clear_interval || clearInterval;
    const now = options.now || Date.now;
    const top_limits = Object.assign({}, DEFAULT_TOP_LIMITS, options.top_limits);
    const max_chars = options.max_property_chars || MAX_PROPERTY_CHARS;

    let counters = new Map();
    let tops = new Map(); // name -> Map(key -> count)
    let window_start = now();
    let timer = null;
    const collectors = [];

    function is_empty() {
        for (const v of counters.values()) {
            if (v !== 0) return false;
        }
        return tops.size === 0;
    }

    /**
     * Register a flush-time collector (see header). Never throws.
     * @param {function} fn () => ({properties?, measurements?}) | undefined
     */
    function add_collector(fn) {
        try {
            if (typeof fn === "function") collectors.push(fn);
        } catch (err) {
            // never block a feature
        }
    }

    /** Drain every collector. A throwing collector is skipped. */
    function drain_collectors() {
        const out = [];
        for (const fn of collectors) {
            try {
                const result = fn();
                if (result && typeof result === "object") out.push(result);
            } catch (err) {
                // never block a flush
            }
        }
        return out;
    }

    function increment(name, by = 1) {
        try {
            if (typeof name !== "string" || !name) return;
            if (typeof by !== "number" || !Number.isFinite(by) || by === 0) return;
            counters.set(name, (counters.get(name) || 0) + by);
        } catch (err) {
            // never block a feature
        }
    }

    function add_top(name, key, by = 1) {
        try {
            if (typeof name !== "string" || !name) return;
            if (typeof key !== "string" || !key) return;
            if (typeof by !== "number" || !Number.isFinite(by) || by <= 0) return;
            const k = key.length > MAX_KEY_CHARS ? key.slice(0, MAX_KEY_CHARS) : key;
            let counts = tops.get(name);
            if (!counts) {
                counts = new Map();
                tops.set(name, counts);
            }
            if (!counts.has(k) && counts.size >= MAX_DISTINCT_KEYS) {
                increment(`${name}_dropped`, by);
                return;
            }
            counts.set(k, (counts.get(k) || 0) + by);
        } catch (err) {
            // never block a feature
        }
    }

    /**
     * Send one `session_usage` event if anything was counted, then reset.
     * Resets even when the reporter throws: a retry would double-count.
     *
     * @param {string} [reason] `interval` | `deactivate` | `manual`
     * @returns {boolean} true if an event was accepted by the reporter
     */
    function flush(reason = "manual") {
        try {
            // Drain first: a collector resets its own state when it returns data.
            const extras = drain_collectors();
            if (is_empty() && extras.length === 0) return false;
            const measurements = {};
            for (const [name, value] of counters) {
                if (value !== 0) measurements[name] = value;
            }
            const end = now();
            measurements.window_seconds = Math.max(0, Math.round((end - window_start) / 1000));
            const properties = { flush_reason: String(reason) };
            for (const [name, counts] of tops) {
                const json = top_json(counts, top_limits[name] || DEFAULT_TOP_LIMIT, max_chars);
                if (json !== undefined) properties[name] = json;
            }
            for (const extra of extras) {
                Object.assign(measurements, extra.measurements);
                Object.assign(properties, extra.properties);
            }
            counters = new Map();
            tops = new Map();
            window_start = end;
            return send_event(reporter, EVENT_NAME, properties, measurements);
        } catch (err) {
            counters = new Map();
            tops = new Map();
            return false;
        }
    }

    /** Start the periodic flush. The timer never keeps the process alive. */
    function start() {
        try {
            if (timer !== null) return;
            window_start = now();
            timer = set_interval(() => flush("interval"), interval_ms);
            if (timer && typeof timer.unref === "function") timer.unref();
        } catch (err) {
            timer = null;
        }
    }

    function stop() {
        try {
            if (timer !== null) clear_interval(timer);
        } catch (err) {
            // ignore
        }
        timer = null;
    }

    return { increment, add_top, add_collector, flush, start, stop, is_empty };
}

/**
 * Deactivation: stop the timer, send the final `session_usage`, THEN dispose
 * the reporter (which flushes the library's queue) so the last window is
 * delivered. Never throws and never rejects.
 *
 * @param {object|null} session
 * @param {object|null} reporter
 * @returns {Promise<void>}
 */
function shutdown(session, reporter) {
    try {
        if (session) {
            session.stop();
            session.flush("deactivate");
        }
    } catch (err) {
        // never block deactivation
    }
    try {
        if (reporter && typeof reporter.dispose === "function") {
            return Promise.resolve(reporter.dispose()).then(
                () => undefined,
                () => undefined,
            );
        }
    } catch (err) {
        // never block deactivation
    }
    return Promise.resolve();
}

exports.EVENT_NAME = EVENT_NAME;
exports.FLUSH_INTERVAL_MS = FLUSH_INTERVAL_MS;
exports.MAX_PROPERTY_CHARS = MAX_PROPERTY_CHARS;
exports.create_session = create_session;
exports.shutdown = shutdown;
exports.top_json = top_json;
