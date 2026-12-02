const vscode = require("vscode");
const { start_timer } = require("./telemetry_events.ts.js");

function load_stub_files(context, output_channel, reporter = null) {
    return async () => {
        const timer = start_timer();
        const adams_stub_dir = context.asAbsolutePath("resources/adamspy");
        var extra_paths = vscode.workspace
            .getConfiguration("python")
            .get("analysis.extraPaths", null);
        var autocomp_paths = vscode.workspace
            .getConfiguration("python")
            .get("autoComplete.extraPaths", null);

        // =========================================================================================
        // If the stub directory is not already in the analysis.extraPaths, add it
        // =========================================================================================
        if (!extra_paths.includes(adams_stub_dir)) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Adding "${adams_stub_dir}" to python.analysis.extraPaths`
            );

            // Update the analysis.extraPaths setting
            extra_paths.push(adams_stub_dir);
            try {
                await vscode.workspace
                    .getConfiguration("python")
                    .update(
                        "analysis.extraPaths",
                        extra_paths,
                        vscode.workspace.workspaceFolders == undefined ? true : null
                    );
            } catch (err) {
                timer.fail(reporter, "load_stub_files", "settings_update_failed", {
                    config: "analysis.extraPaths",
                });
                throw err;
            }
            timer.ok(reporter, "load_stub_files", { config: "analysis.extraPaths" });
        }

        // =========================================================================================
        // If the stub directory is not already in the autoComplete.extra paths, add it
        // =========================================================================================
        if (!autocomp_paths.includes(adams_stub_dir)) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Adding "${adams_stub_dir}" to python.autoComplete.extraPaths`
            );

            // Update the autoComplete.extraPaths setting
            autocomp_paths.push(adams_stub_dir);
            try {
                await vscode.workspace
                    .getConfiguration("python")
                    .update(
                        "autoComplete.extraPaths",
                        autocomp_paths,
                        vscode.workspace.workspaceFolders == undefined ? true : null
                    );
            } catch (err) {
                timer.fail(reporter, "load_stub_files", "settings_update_failed", {
                    config: "analysis.autoComplete.extraPaths",
                });
                throw err;
            }
            timer.ok(reporter, "load_stub_files", { config: "analysis.autoComplete.extraPaths" });
        }
    };
}
exports.load_stub_files = load_stub_files;
