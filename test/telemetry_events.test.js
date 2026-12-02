const assert = require("assert");
const {
    SCHEMA_VERSION,
    send_event,
    send_error,
    start_timer,
    with_schema,
} = require("../src/telemetry_events.ts.js");

function makeReporter() {
    const calls = { events: [], errors: [] };
    return {
        calls,
        sendTelemetryEvent: (...args) => calls.events.push(args),
        sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
    };
}

function throwingReporter() {
    return {
        sendTelemetryEvent: () => {
            throw new Error("reporter exploded");
        },
        sendTelemetryErrorEvent: () => {
            throw new Error("reporter exploded");
        },
    };
}

suite("telemetry_events", () => {
    suite("send_event / send_error", () => {
        test("null reporter is a no-op and does not throw", () => {
            assert.strictEqual(send_event(null, "x"), false);
            assert.strictEqual(send_error(null, "x"), false);
            assert.strictEqual(send_event(undefined, "x", { a: "1" }), false);
            assert.strictEqual(send_error(undefined, "x", { a: "1" }), false);
        });

        test("a reporter that throws never propagates", () => {
            const reporter = throwingReporter();
            assert.doesNotThrow(() => send_event(reporter, "x", { a: "1" }));
            assert.doesNotThrow(() => send_error(reporter, "x", { a: "1" }));
            assert.strictEqual(send_event(reporter, "x"), false);
            assert.strictEqual(send_error(reporter, "x"), false);
        });

        test("a reporter missing its methods never propagates", () => {
            assert.doesNotThrow(() => send_event({}, "x"));
            assert.doesNotThrow(() => send_error({}, "x"));
        });

        test("no properties: still sends a non-empty properties object", () => {
            const reporter = makeReporter();
            assert.strictEqual(send_event(reporter, "lsp_started"), true);
            assert.strictEqual(reporter.calls.events.length, 1);
            const [name, props, measures] = reporter.calls.events[0];
            assert.strictEqual(name, "lsp_started");
            assert.deepStrictEqual(props, { schema: SCHEMA_VERSION });
            assert.strictEqual(measures, undefined);
        });

        test("empty / null properties get the non-empty guarantee", () => {
            const reporter = makeReporter();
            send_event(reporter, "a", {});
            send_event(reporter, "b", null);
            send_error(reporter, "c", {});
            send_error(reporter, "d", undefined);
            for (const call of [...reporter.calls.events, ...reporter.calls.errors]) {
                assert.ok(Object.keys(call[1]).length > 0, `${call[0]} sent empty properties`);
                assert.strictEqual(call[1].schema, "2");
            }
        });

        test("caller properties are kept; schema cannot be overridden", () => {
            const reporter = makeReporter();
            send_event(reporter, "x", { a: "1", schema: "bogus" });
            assert.deepStrictEqual(reporter.calls.events[0][1], { a: "1", schema: "2" });
        });

        test("does not mutate the caller's properties object", () => {
            const reporter = makeReporter();
            const props = { a: "1" };
            send_event(reporter, "x", props);
            assert.deepStrictEqual(props, { a: "1" });
        });

        test("send_error uses the error channel only", () => {
            const reporter = makeReporter();
            send_error(reporter, "boom", { error_type: "x" });
            assert.strictEqual(reporter.calls.events.length, 0);
            assert.strictEqual(reporter.calls.errors.length, 1);
            assert.strictEqual(reporter.calls.errors[0][0], "boom");
            assert.strictEqual(reporter.calls.errors[0][1].error_type, "x");
        });

        test("measurements pass through; non-finite values are dropped", () => {
            const reporter = makeReporter();
            send_event(reporter, "x", { a: "1" }, { link_count: 3, bad: NaN, text: "no" });
            assert.deepStrictEqual(reporter.calls.events[0][2], { link_count: 3 });
            send_event(reporter, "y", { a: "1" }, {});
            assert.strictEqual(reporter.calls.events[1][2], undefined);
        });

        test("with_schema handles non-object input", () => {
            assert.deepStrictEqual(with_schema("junk"), { schema: "2" });
            assert.deepStrictEqual(with_schema(), { schema: "2" });
        });
    });

    suite("start_timer", () => {
        function fakeClock(...times) {
            let i = 0;
            return () => times[Math.min(i++, times.length - 1)];
        }

        test("ok adds outcome=ok and duration_ms, on the usage channel", () => {
            const reporter = makeReporter();
            const timer = start_timer(fakeClock(1000, 1250));
            assert.strictEqual(timer.ok(reporter, "open_in_view", { a: "1" }, { n: 2 }), true);
            assert.strictEqual(reporter.calls.errors.length, 0);
            const [name, props, measures] = reporter.calls.events[0];
            assert.strictEqual(name, "open_in_view");
            assert.deepStrictEqual(props, { a: "1", outcome: "ok", schema: "2" });
            assert.deepStrictEqual(measures, { n: 2, duration_ms: 250 });
            assert.ok(!("error_category" in props));
        });

        test("fail adds outcome=fail, error_category and duration_ms, on the error channel", () => {
            const reporter = makeReporter();
            const timer = start_timer(fakeClock(5, 47));
            assert.strictEqual(
                timer.fail(reporter, "open_in_view", "config_missing", { error_type: "config_missing" }),
                true,
            );
            assert.strictEqual(reporter.calls.events.length, 0);
            const [name, props, measures] = reporter.calls.errors[0];
            assert.strictEqual(name, "open_in_view");
            assert.deepStrictEqual(props, {
                error_type: "config_missing",
                outcome: "fail",
                error_category: "config_missing",
                schema: "2",
            });
            assert.deepStrictEqual(measures, { duration_ms: 42 });
        });

        test("ok / fail with no properties still send non-empty properties", () => {
            const reporter = makeReporter();
            start_timer().ok(reporter, "a");
            start_timer().fail(reporter, "b", "cat");
            assert.deepStrictEqual(reporter.calls.events[0][1], { outcome: "ok", schema: "2" });
            assert.strictEqual(reporter.calls.errors[0][1].error_category, "cat");
        });

        test("reserved keys override caller values", () => {
            const reporter = makeReporter();
            start_timer().ok(reporter, "a", { outcome: "fail" }, { duration_ms: 99999 });
            assert.strictEqual(reporter.calls.events[0][1].outcome, "ok");
            assert.ok(reporter.calls.events[0][2].duration_ms < 99999);
        });

        test("duration_ms is a non-negative integer, even if the clock goes backwards", () => {
            const reporter = makeReporter();
            start_timer(fakeClock(100, 90)).ok(reporter, "a");
            start_timer(fakeClock(0, 10.6)).ok(reporter, "b");
            assert.strictEqual(reporter.calls.events[0][2].duration_ms, 0);
            assert.strictEqual(reporter.calls.events[1][2].duration_ms, 11);
        });

        test("null reporter and throwing reporter are safe", () => {
            const timer = start_timer();
            assert.strictEqual(timer.ok(null, "a"), false);
            assert.strictEqual(timer.fail(null, "a", "c"), false);
            assert.doesNotThrow(() => timer.ok(throwingReporter(), "a"));
            assert.doesNotThrow(() => timer.fail(throwingReporter(), "a", "c"));
        });

        test("a timer can report more than once (each call re-measures)", () => {
            const reporter = makeReporter();
            const timer = start_timer(fakeClock(0, 10, 30));
            timer.ok(reporter, "a");
            timer.ok(reporter, "a");
            assert.strictEqual(reporter.calls.events[0][2].duration_ms, 10);
            assert.strictEqual(reporter.calls.events[1][2].duration_ms, 30);
        });
    });

    suite("App Insights client (library half of the empty-customDimensions bug)", () => {
        // VS Code's telemetry logger hands the library sender one of two shapes
        // (observed in the extHostTelemetry trace log, VS Code 1.149.0):
        //   bare  sendTelemetryEvent("x")        -> { properties: undefined, "common.*": ... }
        //   props sendTelemetryEvent("x", {a})   -> { properties: { a, "common.*": ... } }
        // The extension host runs in logging-only mode under test, so the
        // sender is never called there; this test feeds the library's real
        // App Insights client both shapes directly and captures the HTTP body
        // through an XHR override. Nothing is sent anywhere.
        let appInsightsClientFactory;
        try {
            ({
                appInsightsClientFactory,
            } = require("@vscode/extension-telemetry/dist/node/common/appInsightsClientFactory.js"));
        } catch (err) {
            appInsightsClientFactory = null;
        }

        test("bare shape loses common.*; padded shape keeps it", async function () {
            this.timeout(20000);
            assert.ok(
                appInsightsClientFactory,
                "library internals moved; update this test (docs/telemetry.md explains why it exists)",
            );
            const bodies = [];
            const xhr = {
                sendPOST: (payload, oncomplete) => {
                    bodies.push(
                        typeof payload.data === "string"
                            ? payload.data
                            : Buffer.from(payload.data).toString(),
                    );
                    oncomplete(200, {}, "{}");
                },
            };
            const client = await appInsightsClientFactory(
                "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://localhost.invalid/",
                "machine",
                "session",
                xhr,
                undefined,
                undefined,
            );
            const common = { "common.extversion": "9.9.9", "common.os": "win32" };
            client.logEvent("bare", { properties: undefined, measurements: undefined, ...common });
            client.logEvent("padded", {
                properties: { schema: "2", ...common },
                measurements: undefined,
            });
            await client.flush();
            for (let i = 0; i < 40 && bodies.length === 0; i++) {
                await new Promise((r) => setTimeout(r, 100));
            }
            await client.dispose();
            const events = {};
            for (const body of bodies) {
                for (const item of [].concat(JSON.parse(body))) {
                    events[item.data.baseData.name] = item.data.baseData.properties;
                }
            }
            assert.deepStrictEqual(events.bare, {}, "bare shape reaches Azure with empty properties");
            assert.strictEqual(events.padded["common.extversion"], "9.9.9");
            assert.strictEqual(events.padded.schema, "2");
        });
    });
});
