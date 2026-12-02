/**
 * Completion-acceptance telemetry.
 *
 * Every CMD completion item carries `command: { command: COMPLETION_ACCEPTED_COMMAND,
 * arguments: [kind] }`. VS Code runs it after the user accepts the item. The
 * handler bumps `completion_accepted_<kind>` on the session aggregator and then
 * runs the follow-up the item used to carry directly (hover for function items,
 * re-triggered suggestions for command-word items).
 *
 * The command is internal: it is registered at runtime and deliberately NOT
 * contributed in package.json, so it never appears in the command palette.
 * Only the item kind is counted; the accepted text is never seen or sent.
 */

const COMPLETION_ACCEPTED_COMMAND = "msc_adams._completionAccepted";

/** kind -> command VS Code should still run after acceptance. */
const FOLLOW_UPS = {
    function: "editor.action.showHover",
    command: "editor.action.triggerSuggest",
};
const KINDS = ["function", "argument", "command"];

/**
 * @param {object|null} session  telemetry_session aggregator
 * @returns {(kind: string) => void} the command handler
 */
function completion_accepted(session) {
    return function (kind) {
        try {
            if (typeof kind === "string" && KINDS.includes(kind) && session) {
                session.increment(`completion_accepted_${kind}`);
            }
        } catch (err) {
            // never block a feature
        }
        const follow_up = typeof kind === "string" ? FOLLOW_UPS[kind] : undefined;
        if (follow_up) {
            try {
                const vscode = require("vscode");
                const pending = vscode.commands.executeCommand(follow_up);
                if (pending && typeof pending.then === "function") pending.then(undefined, () => {});
            } catch (err) {
                // the follow-up is cosmetic
            }
        }
    };
}

exports.COMPLETION_ACCEPTED_COMMAND = COMPLETION_ACCEPTED_COMMAND;
exports.COMPLETION_ACCEPTED_KINDS = KINDS;
exports.completion_accepted = completion_accepted;
