// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { create_session } = require("../src/telemetry_session.ts.js");
const {
    COMPLETION_ACCEPTED_COMMAND,
    completion_accepted,
} = require("../src/completion_accepted.ts.js");
const { cmd_completion_provider } = require("../src/cmd_completion_provider.ts.js");
const {
    DIAGNOSTIC_SOURCE,
    MAX_URIS,
    TOP_CODES,
    create_diagnostic_tracker,
    diagnostic_telemetry,
} = require("../src/diagnostic_telemetry.ts.js");

function makeReporter() {
    const events = [];
    return { events, sendTelemetryEvent: (...args) => events.push(args) };
}

function diag(code, severity, source = DIAGNOSTIC_SOURCE) {
    return { code, severity, source, message: "secret text", range: {} };
}

function makeDocument(word, line) {
    return {
        getWordRangeAtPosition: () => ({}),
        getText: () => word,
        lineAt: () => ({ text: line }),
        lineCount: 1,
    };
}

suite("completion acceptance telemetry", () => {
    test("internal command id is msc_adams._completionAccepted", () => {
        assert.strictEqual(COMPLETION_ACCEPTED_COMMAND, "msc_adams._completionAccepted");
    });

    test("the command is hidden from the palette: not contributed in package.json", () => {
        const pkg = JSON.parse(
            fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
        );
        const contributed = (pkg.contributes.commands || []).map((c) => c.command);
        const hidden = ((pkg.contributes.menus || {}).commandPalette || [])
            .filter((m) => m.when === "false")
            .map((m) => m.command);
        assert.ok(
            !contributed.includes(COMPLETION_ACCEPTED_COMMAND) ||
                hidden.includes(COMPLETION_ACCEPTED_COMMAND),
            "command must not be visible in the palette",
        );
    });

    test("each kind increments its own counter", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        const handler = completion_accepted(session);
        handler("function");
        handler("function");
        handler("argument");
        handler("command");
        session.flush("manual");
        const meas = reporter.events[0][2];
        assert.strictEqual(meas.completion_accepted_function, 2);
        assert.strictEqual(meas.completion_accepted_argument, 1);
        assert.strictEqual(meas.completion_accepted_command, 1);
    });

    test("unknown kinds and a missing session are ignored without throwing", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        const handler = completion_accepted(session);
        handler("bogus");
        handler(undefined);
        handler({ text: "x" });
        assert.ok(session.is_empty());
        assert.doesNotThrow(() => completion_accepted(null)("function"));
    });

    test("only counters are recorded; the flushed event has no completion text", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        completion_accepted(session)("function", "secret_function_name");
        session.flush("manual");
        assert.ok(!JSON.stringify(reporter.events).includes("secret_function_name"));
    });

    test("provider items carry the internal command with the kind as the only argument", () => {
        const function_names = new Map([["abs", "doc"]]);
        const commands = { "marker create": ["marker_name"], "marker modify": [] };
        const arg_options = {};
        const provider = cmd_completion_provider(function_names, commands, arg_options);
        const pos = new vscode.Position(0, 5);

        const funcs = provider.provideCompletionItems(makeDocument("a", "a"), pos, {}, {});
        const fn = funcs.find((c) => c.kind === vscode.CompletionItemKind.Function);
        assert.deepStrictEqual(fn.command.arguments, ["function"]);
        assert.strictEqual(fn.command.command, COMPLETION_ACCEPTED_COMMAND);

        const args = provider.provideCompletionItems(
            makeDocument("", "marker create "),
            new vscode.Position(0, 14),
            {},
            {},
        );
        const field = args.find((c) => c.kind === vscode.CompletionItemKind.Field);
        assert.deepStrictEqual(field.command.arguments, ["argument"]);
        assert.strictEqual(field.command.command, COMPLETION_ACCEPTED_COMMAND);

        const cmds = provider.provideCompletionItems(
            makeDocument("mar", "mar"),
            new vscode.Position(0, 3),
            {},
            {},
        );
        const iface = cmds.find((c) => c.kind === vscode.CompletionItemKind.Interface);
        assert.deepStrictEqual(iface.command.arguments, ["command"]);
        assert.strictEqual(iface.command.command, COMPLETION_ACCEPTED_COMMAND);
    });

    test("the follow-up (showHover / triggerSuggest) still runs after acceptance", () => {
        const original = vscode.commands.executeCommand;
        const calls = [];
        vscode.commands.executeCommand = (c) => {
            calls.push(c);
            return Promise.resolve();
        };
        try {
            const handler = completion_accepted(null);
            handler("function");
            handler("command");
            handler("argument");
        } finally {
            vscode.commands.executeCommand = original;
        }
        assert.deepStrictEqual(calls, ["editor.action.showHover", "editor.action.triggerSuggest"]);
    });
});

suite("linter diagnostic telemetry", () => {
    test("the source matches what the language server sets", () => {
        const server = fs.readFileSync(
            path.join(__dirname, "..", "adams-cmd-lsp", "adams_cmd_lsp", "server.py"),
            "utf8",
        );
        assert.ok(server.includes(`source="${DIAGNOSTIC_SOURCE}"`));
    });

    test("the same URI updated twice counts once (latest snapshot wins)", () => {
        const t = create_diagnostic_tracker();
        t.record("file:///a.cmd", [diag("W103", 1), diag("W103", 1), diag("E001", 0)]);
        t.record("file:///a.cmd", [diag("W103", 1)]);
        const out = t.collect();
        assert.strictEqual(out.measurements.diag_files, 1);
        assert.strictEqual(out.measurements.diag_warnings, 1);
        assert.strictEqual(out.measurements.diag_errors, 0);
        assert.deepStrictEqual(JSON.parse(out.properties.diag_by_code), { W103: 1 });
    });

    test("foreign sources are ignored", () => {
        const t = create_diagnostic_tracker();
        t.record("file:///a.cmd", [diag("X1", 0, "pylance"), diag("E001", 0, null)]);
        t.record("file:///b.cmd", [diag("I006", 2)]);
        const out = t.collect();
        assert.strictEqual(out.measurements.diag_files, 2);
        assert.strictEqual(out.measurements.diag_errors, 0);
        assert.strictEqual(out.measurements.diag_info, 1);
        assert.deepStrictEqual(JSON.parse(out.properties.diag_by_code), { I006: 1 });
    });

    test("severity maps to errors / warnings / info; hints count as info", () => {
        const t = create_diagnostic_tracker();
        t.record("u1", [diag("E001", 0), diag("E002", 0), diag("W103", 1), diag("I006", 2), diag("I007", 3)]);
        const m = t.collect().measurements;
        assert.strictEqual(m.diag_errors, 2);
        assert.strictEqual(m.diag_warnings, 1);
        assert.strictEqual(m.diag_info, 2);
    });

    test("totals add up across files", () => {
        const t = create_diagnostic_tracker();
        t.record("u1", [diag("W103", 1), diag("W103", 1)]);
        t.record("u2", [diag("W103", 1), diag("E001", 0)]);
        const out = t.collect();
        assert.strictEqual(out.measurements.diag_files, 2);
        assert.deepStrictEqual(JSON.parse(out.properties.diag_by_code), { W103: 3, E001: 1 });
    });

    test("the URI cap holds and drops the oldest snapshots", () => {
        const t = create_diagnostic_tracker({ max_uris: 3 });
        for (let i = 0; i < 5; i++) t.record(`u${i}`, [diag(`W${100 + i}`, 1)]);
        assert.strictEqual(t.size(), 3);
        const out = t.collect();
        assert.deepStrictEqual(Object.keys(JSON.parse(out.properties.diag_by_code)).sort(), [
            "W102",
            "W103",
            "W104",
        ]);
        assert.strictEqual(MAX_URIS, 500);
    });

    test("re-recording an old URI refreshes its recency", () => {
        const t = create_diagnostic_tracker({ max_uris: 2 });
        t.record("u1", [diag("E001", 0)]);
        t.record("u2", [diag("E002", 0)]);
        t.record("u1", [diag("E001", 0)]);
        t.record("u3", [diag("E003", 0)]);
        const codes = Object.keys(JSON.parse(t.collect().properties.diag_by_code)).sort();
        assert.deepStrictEqual(codes, ["E001", "E003"]);
    });

    test("diag_by_code keeps the top 40 rules", () => {
        const t = create_diagnostic_tracker();
        const list = [];
        for (let i = 0; i < 60; i++) list.push(diag(`W${100 + i}`, 1));
        t.record("u1", list);
        const codes = JSON.parse(t.collect().properties.diag_by_code);
        assert.strictEqual(Object.keys(codes).length, TOP_CODES);
    });

    test("odd codes are normalised; free text never leaks", () => {
        const t = create_diagnostic_tracker();
        t.record("u1", [
            diag({ value: "W103", target: "x" }, 1),
            diag(42, 1),
            diag("C:\\Users\\someone\\model.cmd", 1),
            diag(undefined, 1),
        ]);
        const out = t.collect();
        assert.deepStrictEqual(JSON.parse(out.properties.diag_by_code), {
            "42": 1,
            W103: 1,
            unknown: 2,
        });
        assert.ok(!JSON.stringify(out).includes("someone"));
        assert.ok(!JSON.stringify(out).includes("secret"));
    });

    test("an empty snapshot for an open file replaces the old one (issues fixed)", () => {
        const t = create_diagnostic_tracker();
        t.record("u1", [diag("E001", 0)]);
        t.record("u1", []);
        const out = t.collect();
        assert.strictEqual(out.measurements.diag_files, 1);
        assert.strictEqual(out.measurements.diag_errors, 0);
        assert.strictEqual(out.properties.diag_by_code, undefined);
    });

    test("a closed file's cleared diagnostics do not erase its snapshot", () => {
        const t = create_diagnostic_tracker();
        t.record("u1", [diag("E001", 0)]);
        t.record("u1", [], true);
        assert.strictEqual(t.collect().measurements.diag_errors, 1);
    });

    test("collect returns undefined when nothing was recorded, and resets after a collect", () => {
        const t = create_diagnostic_tracker();
        assert.strictEqual(t.collect(), undefined);
        t.record("u1", [diag("E001", 0)]);
        assert.ok(t.collect());
        assert.strictEqual(t.collect(), undefined);
    });

    test("flush output shape: one session_usage event with the diag_* fields", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        const tracker = create_diagnostic_tracker();
        session.add_collector(tracker.collect);
        tracker.record("u1", [diag("W103", 1), diag("E001", 0)]);
        tracker.record("u2", [diag("W103", 1), diag("I006", 2)]);
        assert.strictEqual(session.flush("interval"), true);

        assert.strictEqual(reporter.events.length, 1);
        const [name, props, meas] = reporter.events[0];
        assert.strictEqual(name, "session_usage");
        assert.strictEqual(props.flush_reason, "interval");
        assert.deepStrictEqual(JSON.parse(props.diag_by_code), { W103: 2, E001: 1, I006: 1 });
        assert.strictEqual(meas.diag_files, 2);
        assert.strictEqual(meas.diag_errors, 1);
        assert.strictEqual(meas.diag_warnings, 2);
        assert.strictEqual(meas.diag_info, 1);
        assert.ok(typeof meas.window_seconds === "number");

        // reset: nothing to send the second time
        assert.strictEqual(session.flush("interval"), false);
    });

    test("diagnostics alone are enough to send an event; counters merge in", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        const tracker = create_diagnostic_tracker();
        session.add_collector(tracker.collect);
        session.increment("completion_accepted_function");
        tracker.record("u1", [diag("E001", 0)]);
        session.flush("manual");
        const meas = reporter.events[0][2];
        assert.strictEqual(meas.completion_accepted_function, 1);
        assert.strictEqual(meas.diag_errors, 1);
    });

    test("a throwing collector never blocks the flush", () => {
        const reporter = makeReporter();
        const session = create_session(reporter);
        session.add_collector(() => {
            throw new Error("boom");
        });
        session.increment("hover_miss");
        assert.strictEqual(session.flush("manual"), true);
        assert.strictEqual(reporter.events.length, 1);
    });

    suite("listener wiring", () => {
        function fakeVscode(docs, diagnosticsByUri) {
            const listeners = [];
            return {
                listeners,
                disposed: 0,
                workspace: { textDocuments: docs },
                languages: {
                    getDiagnostics: (uri) => diagnosticsByUri[uri.toString()] || [],
                    onDidChangeDiagnostics: (fn) => {
                        listeners.push(fn);
                        return { dispose: () => listeners.splice(0) };
                    },
                },
            };
        }
        const uri = (s) => ({ toString: () => s });

        test("records adams_cmd documents only and counts re-lints once", () => {
            const doc = (s, languageId) => ({ uri: uri(s), languageId });
            const fake = fakeVscode([doc("file:///a.cmd", "adams_cmd"), doc("file:///b.py", "python")], {
                "file:///a.cmd": [diag("W103", 1)],
                "file:///b.py": [diag("W103", 1)],
            });
            const reporter = makeReporter();
            const session = create_session(reporter);
            const handle = diagnostic_telemetry(session, { vscode: fake });
            assert.strictEqual(fake.listeners.length, 1);
            const fire = fake.listeners[0];
            fire({ uris: [uri("file:///a.cmd"), uri("file:///b.py")] });
            fire({ uris: [uri("file:///a.cmd")] });
            session.flush("manual");
            const meas = reporter.events[0][2];
            assert.strictEqual(meas.diag_files, 1);
            assert.strictEqual(meas.diag_warnings, 1);
            handle.dispose();
            assert.strictEqual(fake.listeners.length, 0, "listener disposed");
        });

        test("a throwing event or a missing vscode API never throws", () => {
            const fake = fakeVscode([], {});
            const handle = diagnostic_telemetry(create_session(null), { vscode: fake });
            assert.doesNotThrow(() => fake.listeners[0]({ uris: [null, undefined] }));
            assert.doesNotThrow(() => fake.listeners[0](undefined));
            assert.doesNotThrow(() => handle.dispose());
            const broken = diagnostic_telemetry(null, { vscode: {} });
            assert.doesNotThrow(() => broken.dispose());
        });
    });
});
