const { TelemetryReporter } = require("@vscode/extension-telemetry");

// Connection string for Azure Application Insights (adams_vscode_insights).
// Not a secret: ingestion keys ship inside every VSIX by design.
const connection_string =
    "InstrumentationKey=d1f9c873-6ad2-4566-8fe0-d694cda7000e;IngestionEndpoint=https://eastus-8.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus.livediagnostics.monitor.azure.com/;ApplicationId=b993e79b-356a-466c-b53c-e51aa41f496a";

/**
 * Create the telemetry reporter.
 *
 * Telemetry is optional: if the reporter cannot be constructed (e.g. the
 * library's export shape changes), log it and return null so activation
 * continues without telemetry.
 *
 * @param {object} [output_channel] - Output channel for logging failures
 * @param {new (connection_string: string) => any} [Reporter] - Reporter class (injectable for tests)
 * @returns {import("@vscode/extension-telemetry").TelemetryReporter|null}
 */
function create_reporter(output_channel = null, Reporter = TelemetryReporter) {
    try {
        return new Reporter(connection_string);
    } catch (err) {
        if (output_channel) {
            output_channel.appendLine(
                `[${new Date().toLocaleTimeString()}]: Telemetry disabled, failed to create reporter: ${err.message}`,
            );
        }
        return null;
    }
}

exports.create_reporter = create_reporter;
exports.connection_string = connection_string;
