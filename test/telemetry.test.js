const assert = require("assert");
const { TelemetryReporter } = require("@vscode/extension-telemetry");
const { create_reporter, connection_string } = require("../src/telemetry.ts.js");

function makeOutputChannel() {
    const lines = [];
    return { appendLine: (line) => lines.push(line), lines };
}

suite("telemetry", () => {
    test("library exports a named TelemetryReporter class (1.x API)", () => {
        // 1.x dropped the default export; a regression to `.default` would be undefined.
        assert.strictEqual(typeof TelemetryReporter, "function");
        // @ts-expect-error asserts the removed `.default` export is absent, which the typings no longer declare
        assert.strictEqual(require("@vscode/extension-telemetry").default, undefined);
    });

    test("connection string targets the adams_vscode_insights resource", () => {
        assert.ok(connection_string.includes("InstrumentationKey=d1f9c873-6ad2-4566-8fe0-d694cda7000e"));
        assert.ok(connection_string.includes("ApplicationId=b993e79b-356a-466c-b53c-e51aa41f496a"));
    });

    test("creates a real reporter with the reporter API used by the extension", async () => {
        const reporter = create_reporter();
        try {
            assert.ok(reporter instanceof TelemetryReporter);
            assert.strictEqual(typeof reporter.sendTelemetryEvent, "function");
            assert.strictEqual(typeof reporter.sendTelemetryErrorEvent, "function");
            assert.strictEqual(typeof reporter.dispose, "function");
        } finally {
            if (reporter) {
                // dispose() is async in 1.x; await it so a rejection fails this test.
                await reporter.dispose();
            }
        }
    });

    test("passes the connection string to the reporter constructor", () => {
        let received = null;
        class FakeReporter {
            constructor(cs) {
                received = cs;
            }
        }
        const reporter = create_reporter(null, FakeReporter);
        assert.ok(reporter instanceof FakeReporter);
        assert.strictEqual(received, connection_string);
    });

    test("returns null and logs when the reporter constructor throws", () => {
        const output_channel = makeOutputChannel();
        class ThrowingReporter {
            constructor() {
                throw new Error("boom");
            }
        }
        const reporter = create_reporter(output_channel, ThrowingReporter);
        assert.strictEqual(reporter, null);
        assert.strictEqual(output_channel.lines.length, 1);
        assert.ok(output_channel.lines[0].includes("Telemetry disabled"));
        assert.ok(output_channel.lines[0].includes("boom"));
    });

    test("returns null without an output channel when the constructor throws", () => {
        class ThrowingReporter {
            constructor() {
                throw new Error("boom");
            }
        }
        assert.strictEqual(create_reporter(null, ThrowingReporter), null);
    });
});
