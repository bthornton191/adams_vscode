/**
 * Linter-diagnostic telemetry (per-session aggregate).
 *
 * Listens to `vscode.languages.onDidChangeDiagnostics`, keeps the LATEST
 * snapshot of the Adams CMD language server's diagnostics per document, and
 * reports them through the session aggregator at flush time, so a file that is
 * re-linted on every keystroke counts once, not once per lint.
 *
 * Reported (as part of `session_usage`):
 *   diag_files      measurement  distinct files with a snapshot this window
 *   diag_errors / diag_warnings / diag_info   measurements, summed over snapshots
 *   diag_by_code    property     JSON {"W103": n, ...}, top 40 rules
 *
 * Snapshots reset after each flush, so each `session_usage` event covers the
 * files whose diagnostics changed during that window. Memory is capped at
 * MAX_URIS snapshots (oldest dropped). Document URIs are keys only and are
 * never sent.
 */

const { top_json } = require("./telemetry_session.ts.js");

/** `source` the Adams CMD language server sets (adams-cmd-lsp server.py `_to_lsp_diagnostic`). */
const DIAGNOSTIC_SOURCE = "adams-cmd-lint";
const LANGUAGE_ID = "adams_cmd";
const MAX_URIS = 500;
const TOP_CODES = 40;

// vscode.DiagnosticSeverity values; avoids a top-level require("vscode").
const SEVERITY_ERROR = 0;
const SEVERITY_WARNING = 1;

function normalize_code(code) {
    let value = code;
    if (value && typeof value === "object") value = value.value;
    if (typeof value === "number") value = String(value);
    if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,16}$/.test(value)) return "unknown";
    return value;
}

/**
 * Pure snapshot store.
 *
 * @param {object} [options]
 * @param {number} [options.max_uris]
 */
function create_diagnostic_tracker(options = {}) {
    const max_uris = options.max_uris || MAX_URIS;
    let snapshots = new Map(); // uri key -> { codes: Map, errors, warnings, info }

    /**
     * Replace the snapshot for `key` with these diagnostics. Diagnostics whose
     * source is not the Adams CMD server are ignored.
     *
     * @param {string} key  document identity (never reported)
     * @param {Array<{source?: string, code?: any, severity?: number}>} diagnostics
     * @param {boolean} [keep_existing_when_empty] ignore an empty list for a file that is not open (the client clears diagnostics on close)
     */
    function record(key, diagnostics, keep_existing_when_empty = false) {
        try {
            const mine = (Array.isArray(diagnostics) ? diagnostics : []).filter(
                (d) => d && d.source === DIAGNOSTIC_SOURCE,
            );
            if (mine.length === 0 && keep_existing_when_empty) return;
            const snap = { codes: new Map(), errors: 0, warnings: 0, info: 0 };
            for (const d of mine) {
                const code = normalize_code(d.code);
                snap.codes.set(code, (snap.codes.get(code) || 0) + 1);
                if (d.severity === SEVERITY_ERROR) snap.errors++;
                else if (d.severity === SEVERITY_WARNING) snap.warnings++;
                else snap.info++;
            }
            snapshots.delete(key); // re-insert: Map order = recency
            snapshots.set(key, snap);
            while (snapshots.size > max_uris) {
                snapshots.delete(snapshots.keys().next().value);
            }
        } catch (err) {
            // never block a feature
        }
    }

    /**
     * @returns {{properties: object, measurements: object}|undefined}
     *          undefined when nothing was recorded; resets the store otherwise.
     */
    function collect() {
        if (snapshots.size === 0) return undefined;
        const measurements = { diag_files: snapshots.size, diag_errors: 0, diag_warnings: 0, diag_info: 0 };
        const totals = new Map();
        for (const snap of snapshots.values()) {
            measurements.diag_errors += snap.errors;
            measurements.diag_warnings += snap.warnings;
            measurements.diag_info += snap.info;
            for (const [code, n] of snap.codes) totals.set(code, (totals.get(code) || 0) + n);
        }
        snapshots = new Map();
        const properties = {};
        const json = top_json(totals, TOP_CODES);
        if (json !== undefined) properties.diag_by_code = json;
        return { properties, measurements };
    }

    return { record, collect, size: () => snapshots.size };
}

/**
 * Wire the tracker to VS Code and the session. Returns a disposable for
 * `context.subscriptions`. Never throws.
 *
 * @param {object|null} session
 * @param {object} [options]
 * @param {object} [options.vscode]  injectable for tests
 * @param {number} [options.max_uris]
 * @returns {{dispose: () => void, tracker: object}}
 */
function diagnostic_telemetry(session, options = {}) {
    const tracker = create_diagnostic_tracker({ max_uris: options.max_uris });
    let subscription = null;
    try {
        const vscode = options.vscode || require("vscode");
        if (session) session.add_collector(tracker.collect);
        subscription = vscode.languages.onDidChangeDiagnostics((event) => {
            try {
                for (const uri of (event && event.uris) || []) {
                    const open_doc = vscode.workspace.textDocuments.find(
                        (d) => d.uri.toString() === uri.toString(),
                    );
                    if (open_doc && open_doc.languageId !== LANGUAGE_ID) continue;
                    tracker.record(uri.toString(), vscode.languages.getDiagnostics(uri), !open_doc);
                }
            } catch (err) {
                // never block diagnostics
            }
        });
    } catch (err) {
        subscription = null;
    }
    return {
        tracker,
        dispose() {
            try {
                if (subscription && typeof subscription.dispose === "function") subscription.dispose();
            } catch (err) {
                // ignore
            }
            subscription = null;
        },
    };
}

exports.DIAGNOSTIC_SOURCE = DIAGNOSTIC_SOURCE;
exports.MAX_URIS = MAX_URIS;
exports.TOP_CODES = TOP_CODES;
exports.create_diagnostic_tracker = create_diagnostic_tracker;
exports.diagnostic_telemetry = diagnostic_telemetry;
