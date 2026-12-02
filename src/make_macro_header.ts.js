const vscode = require("vscode");
const { start_timer } = require("./telemetry_events.ts.js");

function make_macro_header(reporter = null) {
    return () => {
        const timer = start_timer();
        try {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                vscode.commands.executeCommand(
                    "editor.action.goToLocations",
                    activeEditor.document.uri,
                    new vscode.Position(0, 0),
                );
            }
            vscode.commands.executeCommand("editor.action.insertSnippet", {
                languageId: "adams_cmd",
                name: "Macro Header",
            });
            timer.ok(reporter, "make_macro_header", {
                editor_active: String(!!activeEditor),
            });
        } catch (err) {
            timer.fail(reporter, "make_macro_header_failed", "command_failed", {
                error_message: err.message,
            });
        }
    };
}
exports.make_macro_header = make_macro_header;
