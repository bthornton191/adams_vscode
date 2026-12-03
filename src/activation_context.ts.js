/**
 * Activation context for the `extension_activated` telemetry event.
 *
 * Everything here is coarse and path-free: an Adams release folder name from
 * an allowlist pattern, a launch-command kind, the UI language and a few
 * booleans. Every lookup is guarded so collecting the context can never throw
 * (and so can never break activation).
 */

const { send_event } = require("./telemetry_events.ts.js");

// Adams release folder names: 2023_4_1, 2026_1, and the pre-release builds
// 2026_2_ga, 2026_2_RC-011803, 2026_2_Beta-011281. The allowlist keeps an
// arbitrary folder name (which could be a user or project name) from ever being
// sent as the version.
const VERSION_DIR_PATTERN = /^\d{4}_\d+(?:_\d+)?(?:_(?:ga|rc[-\w]*|beta[-\w]*))?$/i;

// package.json default for msc-adams.adamsLaunchCommand: not a user choice.
const DEFAULT_LAUNCH_COMMAND = "mdi.bat";

const CMD_LANGUAGE_ID = "adams_cmd";
const PYTHON_LANGUAGE_ID = "python";
const PYTHON_EXTENSION_ID = "ms-python.python";

/**
 * Normalise the configured launch command: a non-string, blank, or the
 * package.json default counts as "unset".
 *
 * @param {*} launch_command
 * @returns {string} trimmed command, or "" when unset
 */
function normalise_launch_command(launch_command) {
    if (typeof launch_command !== "string") return "";
    const trimmed = launch_command.trim();
    if (trimmed === "" || trimmed.toLowerCase() === DEFAULT_LAUNCH_COMMAND) return "";
    return trimmed;
}

/**
 * Split a Windows or POSIX path into segments regardless of the host OS.
 *
 * @param {string} p
 * @returns {string[]}
 */
function path_segments(p) {
    return p.split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * Adams release from the version folder of the launch command.
 *
 * @param {*} launch_command - value of msc-adams.adamsLaunchCommand
 * @returns {string} the folder name (e.g. "2023_4_1", "2026_2_ga"), "none" if
 *   the command is unset, "unparsed" if no version-like folder is found. Never
 *   anything derived from the rest of the path.
 */
function parse_adams_version(launch_command) {
    const cmd = normalise_launch_command(launch_command);
    if (!cmd) return "none";
    const segments = path_segments(cmd);
    // The file name is the last segment, never a version folder. Search from
    // the end so the folder nearest the launcher wins.
    for (let i = segments.length - 2; i >= 0; i--) {
        if (VERSION_DIR_PATTERN.test(segments[i])) return segments[i];
    }
    return "unparsed";
}

/**
 * @param {*} launch_command - value of msc-adams.adamsLaunchCommand
 * @returns {"unset"|"mdi_bat"|"other"} `mdi_bat` covers Windows `mdi.bat` and
 *   the Linux `mdi` launcher.
 */
function parse_launch_kind(launch_command) {
    const cmd = normalise_launch_command(launch_command);
    if (!cmd) return "unset";
    const segments = path_segments(cmd);
    const base = (segments[segments.length - 1] || "").toLowerCase();
    return base === "mdi.bat" || base === "mdi" ? "mdi_bat" : "other";
}

/**
 * Whether the user has set a launch command of their own. Derived from the same
 * normalisation as `adams_launch_kind`, so it is `true` exactly when that kind
 * is not `unset` (the package.json default `mdi.bat` is not a user choice).
 *
 * @param {*} launch_command - value of msc-adams.adamsLaunchCommand
 * @returns {boolean}
 */
function has_custom_launch_command(launch_command) {
    return parse_launch_kind(launch_command) !== "unset";
}

/**
 * @param {*} folders - vscode.workspace.workspaceFolders
 * @returns {"none"|"folder"|"multi_root"}
 */
function parse_workspace_kind(folders) {
    if (!Array.isArray(folders) || folders.length === 0) return "none";
    return folders.length === 1 ? "folder" : "multi_root";
}

function safe(fn, fallback) {
    try {
        const value = fn();
        return value === undefined ? fallback : value;
    } catch (err) {
        return fallback;
    }
}

/**
 * Collect the activation context. Never throws.
 *
 * @param {object} vscode - the vscode module (injectable for tests)
 * @param {number} [started_at] - Date.now() at `activate()` entry
 * @param {function} [now] - clock in ms (injectable for tests)
 * @returns {{properties: object, measurements: object}}
 */
function collect_activation_context(vscode, started_at, now = Date.now) {
    // Read at call time so settings changes are honoured (AGENTS.md).
    const launch_command = safe(
        () => vscode.workspace.getConfiguration("msc-adams").get("adamsLaunchCommand"),
        undefined,
    );
    const documents = safe(() => Array.from(vscode.workspace.textDocuments || []), []);
    const has_language = (id) => documents.some((d) => safe(() => d.languageId, "") === id);

    const properties = {
        adams_version: safe(() => parse_adams_version(launch_command), "unparsed"),
        adams_launch_kind: safe(() => parse_launch_kind(launch_command), "other"),
        has_custom_launch_command: String(safe(() => has_custom_launch_command(launch_command), true)),
        ui_language: String(safe(() => vscode.env.language, "unknown") || "unknown"),
        workspace_kind: safe(
            () => parse_workspace_kind(vscode.workspace.workspaceFolders),
            "none",
        ),
        has_cmd_files_open: String(has_language(CMD_LANGUAGE_ID)),
        has_python_open: String(has_language(PYTHON_LANGUAGE_ID)),
        python_extension_present: String(
            !!safe(() => vscode.extensions.getExtension(PYTHON_EXTENSION_ID), undefined),
        ),
    };

    const measurements = {};
    if (typeof started_at === "number") {
        measurements.activation_ms = Math.max(0, Math.round(now() - started_at));
    }
    return { properties, measurements };
}

/**
 * Send `extension_activated`: the caller's own properties/measurements plus the
 * activation context. Never throws.
 *
 * @param {object|null} reporter
 * @param {object} vscode - the vscode module
 * @param {number} started_at - Date.now() at `activate()` entry
 * @param {object} [properties] - caller properties (settings flags etc.)
 * @param {object} [measurements] - caller measurements (doc counts etc.)
 * @param {function} [now] - clock in ms (injectable for tests)
 * @returns {boolean} true if the reporter accepted the event
 */
function send_extension_activated(
    reporter,
    vscode,
    started_at,
    properties,
    measurements,
    now = Date.now,
) {
    if (!reporter) return false;
    const context = collect_activation_context(vscode, started_at, now);
    return send_event(
        reporter,
        "extension_activated",
        Object.assign({}, properties, context.properties),
        Object.assign({}, measurements, context.measurements),
    );
}

exports.send_extension_activated = send_extension_activated;
exports.parse_adams_version = parse_adams_version;
exports.parse_launch_kind = parse_launch_kind;
exports.has_custom_launch_command = has_custom_launch_command;
exports.parse_workspace_kind = parse_workspace_kind;
exports.collect_activation_context = collect_activation_context;
