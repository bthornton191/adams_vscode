/**
 * Telemetry helper: the one place the extension talks to the reporter.
 *
 * Every send site goes through `send_event` / `send_error` / `start_timer()`
 * instead of calling `reporter.sendTelemetryEvent` directly. This gives:
 *
 *  - Null safety: `reporter` is optional (null when telemetry could not be
 *    constructed); a null reporter is a no-op.
 *  - Failure isolation: any error thrown by the reporter is swallowed. A
 *    telemetry failure must never block a feature.
 *  - Never-empty properties: every event carries `schema: "2"`.
 *
 *    Why: `sendTelemetryEvent(name)` (properties undefined) loses the
 *    `common.*` properties (extension version, VS Code session id, OS).
 *    VS Code's telemetry logger merges the common properties into
 *    `data.properties` only when that object is truthy; otherwise it merges
 *    them at the top level of the data object, where
 *    `@vscode/extension-telemetry`'s client never reads them (it reads
 *    `data.properties`). The event reaches Azure with empty customDimensions.
 *    Any truthy properties object avoids it. See docs/telemetry.md.
 *
 *    `schema` also marks events produced under the "outcome / duration"
 *    conventions below.
 *
 *  - `start_timer()`: `ok` / `fail` add `outcome`, `error_category` (failure
 *    only) and a `duration_ms` measurement.
 */

const SCHEMA_VERSION = "2";

/**
 * Return a new properties object that is guaranteed to be non-empty.
 * `schema` is applied last so a caller cannot override it.
 *
 * @param {object} [properties]
 * @returns {object}
 */
function with_schema(properties) {
    const out = {};
    if (properties && typeof properties === "object") {
        Object.assign(out, properties);
    }
    out.schema = SCHEMA_VERSION;
    return out;
}

/**
 * @param {object} [measurements]
 * @returns {object|undefined} the measurements, or undefined when there are none
 */
function clean_measurements(measurements) {
    if (!measurements || typeof measurements !== "object") {
        return undefined;
    }
    const out = {};
    for (const key of Object.keys(measurements)) {
        if (typeof measurements[key] === "number" && Number.isFinite(measurements[key])) {
            out[key] = measurements[key];
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Send a usage event. Never throws.
 *
 * @param {object|null} reporter
 * @param {string} name
 * @param {object} [properties]
 * @param {object} [measurements]
 * @returns {boolean} true if the reporter accepted the event
 */
function send_event(reporter, name, properties, measurements) {
    if (!reporter) return false;
    try {
        reporter.sendTelemetryEvent(name, with_schema(properties), clean_measurements(measurements));
        return true;
    } catch (err) {
        return false;
    }
}

/**
 * Send an error event. Never throws.
 *
 * @param {object|null} reporter
 * @param {string} name
 * @param {object} [properties]
 * @param {object} [measurements]
 * @returns {boolean} true if the reporter accepted the event
 */
function send_error(reporter, name, properties, measurements) {
    if (!reporter) return false;
    try {
        reporter.sendTelemetryErrorEvent(
            name,
            with_schema(properties),
            clean_measurements(measurements),
        );
        return true;
    } catch (err) {
        return false;
    }
}

/**
 * Start timing a command. The returned object reports the result:
 *
 *   const timer = start_timer();
 *   ...
 *   timer.ok(reporter, "open_view_here", { ... });
 *   timer.fail(reporter, "open_view_here", "config_missing", { ... });
 *
 * `ok` sends a usage event with `outcome: "ok"`; `fail` sends an error event
 * with `outcome: "fail"` and `error_category` (a fixed identifier, never
 * free text or a path). Both add a `duration_ms` measurement. The reserved
 * keys (`outcome`, `error_category`, `duration_ms`) override caller values.
 *
 * @param {function} [now] clock returning milliseconds (injectable for tests)
 * @returns {{ok: function, fail: function, elapsed_ms: function}}
 */
function start_timer(now = Date.now) {
    const started = now();
    const elapsed_ms = () => Math.max(0, Math.round(now() - started));
    return {
        elapsed_ms,
        ok(reporter, name, properties, measurements) {
            return send_event(
                reporter,
                name,
                Object.assign({}, properties, { outcome: "ok" }),
                Object.assign({}, measurements, { duration_ms: elapsed_ms() }),
            );
        },
        fail(reporter, name, error_category, properties, measurements) {
            return send_error(
                reporter,
                name,
                Object.assign({}, properties, {
                    outcome: "fail",
                    error_category: String(error_category),
                }),
                Object.assign({}, measurements, { duration_ms: elapsed_ms() }),
            );
        },
    };
}

exports.SCHEMA_VERSION = SCHEMA_VERSION;
exports.send_event = send_event;
exports.send_error = send_error;
exports.start_timer = start_timer;
exports.with_schema = with_schema;
