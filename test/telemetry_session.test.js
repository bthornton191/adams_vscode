// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
const assert = require("assert");
const {
    create_session,
    shutdown,
    top_json,
    EVENT_NAME,
    FLUSH_INTERVAL_MS,
    MAX_PROPERTY_CHARS,
} = require("../src/telemetry_session.ts.js");

function makeReporter(order) {
    const events = [];
    return {
        events,
        disposed: 0,
        sendTelemetryEvent(...args) {
            events.push(args);
            if (order) order.push("send");
        },
        dispose() {
            this.disposed++;
            if (order) order.push("dispose");
            return Promise.resolve();
        },
    };
}

/** Injectable interval: records the callback so a test can fire it. */
function makeFakeTimer() {
    const t = { fn: null, ms: null, cleared: false };
    t.set_interval = (fn, ms) => {
        t.fn = fn;
        t.ms = ms;
        return { unref() {} };
    };
    t.clear_interval = () => {
        t.cleared = true;
    };
    return t;
}

suite("telemetry_session", () => {
    test("flush sends ONE session_usage event with the right measurements, then resets", () => {
        const reporter = makeReporter();
        let now = 1000;
        const session = create_session(reporter, { now: () => now });
        session.increment("hover_miss");
        session.increment("hover_miss");
        session.increment("links_total", 5);
        session.add_top("hover_miss_top", "foo");
        session.add_top("hover_miss_top", "foo");
        session.add_top("hover_miss_top", "bar");
        now = 61000;

        assert.strictEqual(session.flush("interval"), true);

        assert.strictEqual(reporter.events.length, 1);
        const [name, props, meas] = reporter.events[0];
        assert.strictEqual(name, EVENT_NAME);
        assert.strictEqual(name, "session_usage");
        assert.strictEqual(meas.hover_miss, 2);
        assert.strictEqual(meas.links_total, 5);
        assert.strictEqual(meas.window_seconds, 60);
        assert.strictEqual(props.flush_reason, "interval");
        assert.strictEqual(props.schema, "2");
        assert.deepStrictEqual(JSON.parse(props.hover_miss_top), { foo: 2, bar: 1 });

        // reset: nothing left to send
        assert.ok(session.is_empty());
        assert.strictEqual(session.flush("interval"), false);
        assert.strictEqual(reporter.events.length, 1);

        // next window starts from zero
        session.increment("hover_miss");
        session.flush("interval");
        assert.strictEqual(reporter.events[1][2].hover_miss, 1);
        assert.strictEqual(reporter.events[1][1].hover_miss_top, undefined);
    });

    test("no flush when all counters are zero", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        assert.strictEqual(session.flush("interval"), false);
        session.increment("x", 0);
        session.increment("y", -0);
        assert.strictEqual(session.flush("interval"), false);
        assert.strictEqual(reporter.events.length, 0);
    });

    test("increment / add_top ignore bad input without throwing", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        assert.doesNotThrow(() => {
            session.increment(undefined);
            session.increment("", 1);
            session.increment("a", NaN);
            session.increment("a", "2");
            session.add_top("t", "");
            session.add_top("t", undefined);
            session.add_top("t", "k", 0);
            session.add_top(null, "k");
        });
        assert.ok(session.is_empty());
    });

    test("30-minute interval flushes only when something was counted (injected timer)", () => {
        const reporter = makeReporter();
        const timer = makeFakeTimer();
        const session = create_session(reporter, {
            set_interval: timer.set_interval,
            clear_interval: timer.clear_interval,
        });
        session.start();
        assert.strictEqual(timer.ms, FLUSH_INTERVAL_MS);
        assert.strictEqual(FLUSH_INTERVAL_MS, 30 * 60 * 1000);

        timer.fn(); // tick with nothing counted
        assert.strictEqual(reporter.events.length, 0);

        session.increment("completion_requests");
        timer.fn();
        assert.strictEqual(reporter.events.length, 1);
        assert.strictEqual(reporter.events[0][1].flush_reason, "interval");

        timer.fn(); // reset happened, nothing to send
        assert.strictEqual(reporter.events.length, 1);

        session.stop();
        assert.ok(timer.cleared);
    });

    test("start() is idempotent", () => {
        const timer = makeFakeTimer();
        let calls = 0;
        const session = create_session(null, {
            set_interval: (...a) => {
                calls++;
                return timer.set_interval(...a);
            },
        });
        session.start();
        session.start();
        assert.strictEqual(calls, 1);
    });

    test("top list is truncated to 50 words for hover_miss_top and 20 for hover_hit_top", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        for (let i = 0; i < 80; i++) {
            session.add_top("hover_miss_top", `miss${String(i).padStart(2, "0")}`, 100 - i);
            session.add_top("hover_hit_top", `hit${String(i).padStart(2, "0")}`, 100 - i);
        }
        session.flush("manual");
        const props = reporter.events[0][1];
        const miss = JSON.parse(props.hover_miss_top);
        const hit = JSON.parse(props.hover_hit_top);
        assert.strictEqual(Object.keys(miss).length, 50);
        assert.strictEqual(Object.keys(hit).length, 20);
        // highest counts kept, ordered descending
        assert.strictEqual(Object.keys(miss)[0], "miss00");
        assert.strictEqual(Object.keys(miss)[49], "miss49");
        assert.strictEqual(miss.miss00, 100);
        assert.strictEqual(miss.miss50, undefined);
    });

    test("top_json breaks count ties by key (deterministic)", () => {
        const json = top_json(new Map([["b", 1], ["a", 1], ["c", 1]]), 2);
        assert.strictEqual(json, '{"a":1,"b":1}');
    });

    test("top_json keeps the property under 8,000 characters", () => {
        assert.strictEqual(MAX_PROPERTY_CHARS, 8000);
        const counts = new Map();
        for (let i = 0; i < 50; i++) {
            counts.set(`${"w".repeat(200)}${i}`, 1000 - i);
        }
        const json = top_json(counts, 50);
        assert.ok(json.length <= 8000, `length ${json.length}`);
        const parsed = JSON.parse(json);
        // dropped from the tail, so the most frequent word survives
        assert.ok(Object.keys(parsed).length < 50);
        assert.ok(Object.keys(parsed).length > 0);
        assert.strictEqual(Object.keys(parsed)[0], `${"w".repeat(200)}0`);
        assert.strictEqual(top_json(new Map(), 50), undefined);
    });

    test("session_usage property stays under the cap end to end, long words truncated", () => {
        const reporter = makeReporter();
        const session = create_session(reporter, { top_limits: { hover_miss_top: 500 } });
        for (let i = 0; i < 400; i++) {
            session.add_top("hover_miss_top", `${"x".repeat(200)}${i}`);
        }
        session.flush("manual");
        const value = reporter.events[0][1].hover_miss_top;
        assert.ok(value.length <= 8000, `length ${value.length}`);
        for (const word of Object.keys(JSON.parse(value))) {
            assert.ok(word.length <= 64);
        }
    });

    test("distinct-key cap drops new keys and counts them", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        for (let i = 0; i < 5005; i++) {
            session.add_top("hover_miss_top", `k${i}`);
        }
        session.flush("manual");
        assert.strictEqual(reporter.events[0][2].hover_miss_top_dropped, 5);
    });

    test("hover-miss words are sent unfiltered (no vocabulary filter)", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        for (const w of ["marker_name", "mdi", "zzzz", "adams_car_term"]) {
            session.add_top("hover_miss_top", w);
        }
        session.flush("manual");
        assert.deepStrictEqual(
            Object.keys(JSON.parse(reporter.events[0][1].hover_miss_top)).sort(),
            ["adams_car_term", "marker_name", "mdi", "zzzz"],
        );
    });

    test("a null reporter makes everything a no-op", () => {
        const session = create_session(null);
        session.increment("a");
        assert.doesNotThrow(() => session.flush("manual"));
        assert.ok(session.is_empty(), "state resets even with no reporter");
    });

    test("a reporter that throws during flush does not throw, and the window resets", () => {
        const reporter = {
            sendTelemetryEvent() {
                throw new Error("boom");
            },
        };
        const session = create_session(reporter);
        session.increment("hover_miss");
        let result;
        assert.doesNotThrow(() => {
            result = session.flush("manual");
        });
        assert.strictEqual(result, false);
        assert.ok(session.is_empty(), "no double counting on a retry");
    });

    test("shutdown flushes BEFORE dispose, and stops the timer", async () => {
        const order = [];
        const reporter = makeReporter(order);
        const timer = makeFakeTimer();
        const session = create_session(reporter, {
            set_interval: timer.set_interval,
            clear_interval: timer.clear_interval,
        });
        session.start();
        session.increment("hover_miss");

        await shutdown(session, reporter);

        assert.deepStrictEqual(order, ["send", "dispose"]);
        assert.strictEqual(reporter.events[0][1].flush_reason, "deactivate");
        assert.ok(timer.cleared);
        assert.strictEqual(reporter.disposed, 1);
    });

    test("shutdown returns the dispose promise so the caller can await delivery", async () => {
        let resolve_dispose;
        const reporter = {
            sendTelemetryEvent() {},
            dispose: () => new Promise((r) => (resolve_dispose = r)),
        };
        const session = create_session(reporter);
        let settled = false;
        const p = shutdown(session, reporter).then(() => {
            settled = true;
        });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(settled, false, "must wait for dispose");
        resolve_dispose();
        await p;
        assert.strictEqual(settled, true);
    });

    test("shutdown never rejects or throws, even if flush and dispose both fail", async () => {
        const reporter = {
            sendTelemetryEvent() {
                throw new Error("send");
            },
            dispose() {
                return Promise.reject(new Error("dispose"));
            },
        };
        const session = create_session(reporter);
        session.increment("a");
        await shutdown(session, reporter);

        const sync_throw = {
            dispose() {
                throw new Error("sync");
            },
        };
        await shutdown(session, sync_throw);
        await shutdown(null, null);
    });

    test("shutdown with nothing counted sends no event but still disposes", async () => {
        const order = [];
        const reporter = makeReporter(order);
        await shutdown(create_session(reporter), reporter);
        assert.deepStrictEqual(order, ["dispose"]);
    });
});

suite("telemetry_session — extension deactivate()", () => {
    test("deactivate() returns a promise (VS Code awaits it, so the final flush is delivered)", async () => {
        const { deactivate } = require("../src/extension.ts.js");
        const result = deactivate({});
        assert.ok(result && typeof result.then === "function");
        await result;
    });
});
