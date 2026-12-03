// @ts-nocheck -- this suite passes partial fakes (TextDocument, OutputChannel, WorkspaceConfiguration, socket
// errors with `code`) to the code under test; typing each fake would need per-line suppressions.
const assert = require("assert");
const {
    parse_adams_version,
    parse_launch_kind,
    has_custom_launch_command,
    parse_workspace_kind,
    collect_activation_context,
    send_extension_activated,
} = require("../src/activation_context.ts.js");

function makeReporter() {
    const calls = { events: [], errors: [] };
    return {
        calls,
        sendTelemetryEvent: (...args) => calls.events.push(args),
        sendTelemetryErrorEvent: (...args) => calls.errors.push(args),
    };
}

function makeVscode(overrides = {}) {
    const o = Object.assign(
        {
            launch_command: "C:\\Program Files\\MSC.Software\\Adams\\2023_4_1\\common\\mdi.bat",
            language: "de",
            folders: [{}],
            documents: [{ languageId: "adams_cmd" }, { languageId: "plaintext" }],
            python: {},
        },
        overrides,
    );
    return {
        workspace: {
            getConfiguration: () => ({ get: () => o.launch_command }),
            workspaceFolders: o.folders,
            textDocuments: o.documents,
        },
        env: { language: o.language },
        extensions: { getExtension: (id) => (id === "ms-python.python" ? o.python : undefined) },
    };
}

suite("activation_context", () => {
    suite("parse_adams_version", () => {
        const cases = [
            ["C:\\Program Files\\MSC.Software\\Adams\\2023_4_1\\common\\mdi.bat", "2023_4_1"],
            ["C:/MSC/Adams/2026_1/common/mdi.bat", "2026_1"],
            ["/opt/msc/adams/2026_2_ga/common/mdi", "2026_2_ga"],
            ["C:\\Adams\\2026_2_RC-1\\common\\mdi.bat", "2026_2_RC-1"],
            ["C:\\Adams\\2026_2_Beta-011281\\common\\mdi.bat", "2026_2_Beta-011281"],
            ["C:\\Program Files\\My Adams Install\\2024_1\\common\\mdi.bat", "2024_1"],
            ["/home/user/Adams 2023/2023_4_1/common/mdi", "2023_4_1"],
        ];
        for (const [input, expected] of cases) {
            test(`${input} -> ${expected}`, () => {
                assert.strictEqual(parse_adams_version(input), expected);
            });
        }

        test("unset values give none", () => {
            assert.strictEqual(parse_adams_version(undefined), "none");
            assert.strictEqual(parse_adams_version(null), "none");
            assert.strictEqual(parse_adams_version(""), "none");
            assert.strictEqual(parse_adams_version("   "), "none");
            assert.strictEqual(parse_adams_version("mdi.bat"), "none");
            assert.strictEqual(parse_adams_version(42), "none");
        });

        test("no version folder gives unparsed and never echoes the path", () => {
            const input = "C:\\Users\\jdoe\\tools\\adams\\common\\mdi.bat";
            const result = parse_adams_version(input);
            assert.strictEqual(result, "unparsed");
            assert.ok(!result.includes("jdoe"));
        });

        test("a non-version folder name is never returned", () => {
            assert.strictEqual(
                parse_adams_version("C:\\Projects\\Secret_2023\\mdi.bat"),
                "unparsed",
            );
            assert.strictEqual(
                parse_adams_version("C:\\2023_4_1_jdoe\\common\\mdi.bat"),
                "unparsed",
            );
        });

        test("the file name is not treated as a version folder", () => {
            assert.strictEqual(parse_adams_version("C:\\Adams\\2023_4_1"), "unparsed");
        });

        test("the folder nearest the launcher wins", () => {
            assert.strictEqual(
                parse_adams_version("C:\\2020_1\\Adams\\2023_4_1\\common\\mdi.bat"),
                "2023_4_1",
            );
        });
    });

    suite("parse_launch_kind", () => {
        test("unset", () => {
            assert.strictEqual(parse_launch_kind(undefined), "unset");
            assert.strictEqual(parse_launch_kind(""), "unset");
            assert.strictEqual(parse_launch_kind("mdi.bat"), "unset");
        });
        test("mdi_bat covers mdi.bat and the Linux mdi", () => {
            assert.strictEqual(
                parse_launch_kind("C:\\Adams\\2023_4_1\\common\\MDI.BAT"),
                "mdi_bat",
            );
            assert.strictEqual(parse_launch_kind("/opt/adams/2026_1/common/mdi"), "mdi_bat");
        });
        test("anything else is other", () => {
            assert.strictEqual(parse_launch_kind("C:\\tools\\launch_adams.cmd"), "other");
        });
    });

    suite("parse_workspace_kind", () => {
        test("none / folder / multi_root", () => {
            assert.strictEqual(parse_workspace_kind(undefined), "none");
            assert.strictEqual(parse_workspace_kind([]), "none");
            assert.strictEqual(parse_workspace_kind([{}]), "folder");
            assert.strictEqual(parse_workspace_kind([{}, {}]), "multi_root");
        });
    });

    suite("has_custom_launch_command", () => {
        const cases = [
            [undefined, false],
            [null, false],
            ["", false],
            ["   ", false],
            [42, false],
            ["mdi.bat", false],
            ["MDI.BAT", false],
            ["  Mdi.Bat  ", false],
            ["C:\\Program Files\\MSC.Software\\Adams\\2026_1\\common\\mdi.bat", true],
            ["/opt/adams/2026_2_ga/common/mdi", true],
            ["C:\\tools\\my_launcher.cmd", true],
            ["/usr/local/bin/adams_wrapper", true],
        ];
        for (const [input, expected] of cases) {
            test(`${JSON.stringify(input)} -> ${expected}`, () => {
                assert.strictEqual(has_custom_launch_command(input), expected);
            });
        }

        test("agrees with parse_launch_kind: true exactly when kind is not unset", () => {
            for (const [input] of cases) {
                assert.strictEqual(
                    has_custom_launch_command(input),
                    parse_launch_kind(input) !== "unset",
                );
            }
        });
    });

    suite("collect_activation_context", () => {
        test("collects every property and activation_ms", () => {
            const { properties, measurements } = collect_activation_context(
                makeVscode(),
                1000,
                () => 1250,
            );
            assert.deepStrictEqual(properties, {
                adams_version: "2023_4_1",
                adams_launch_kind: "mdi_bat",
                has_custom_launch_command: "true",
                ui_language: "de",
                workspace_kind: "folder",
                has_cmd_files_open: "true",
                has_python_open: "false",
                python_extension_present: "true",
            });
            assert.deepStrictEqual(measurements, { activation_ms: 250 });
        });

        test("python open and no python extension", () => {
            const { properties } = collect_activation_context(
                makeVscode({
                    documents: [{ languageId: "python" }],
                    python: undefined,
                    folders: undefined,
                }),
            );
            assert.strictEqual(properties.has_python_open, "true");
            assert.strictEqual(properties.has_cmd_files_open, "false");
            assert.strictEqual(properties.python_extension_present, "false");
            assert.strictEqual(properties.workspace_kind, "none");
        });

        test("omits activation_ms when no start time is given", () => {
            assert.deepStrictEqual(collect_activation_context(makeVscode()).measurements, {});
        });

        test("never throws when every vscode lookup throws", () => {
            const boom = () => {
                throw new Error("boom");
            };
            const hostile = {
                get workspace() {
                    return boom();
                },
                get env() {
                    return boom();
                },
                get extensions() {
                    return boom();
                },
            };
            let result;
            assert.doesNotThrow(() => {
                result = collect_activation_context(hostile, 0, () => 5);
            });
            assert.strictEqual(result.properties.adams_version, "none");
            assert.strictEqual(result.properties.adams_launch_kind, "unset");
            assert.strictEqual(result.properties.ui_language, "unknown");
            assert.strictEqual(result.properties.workspace_kind, "none");
            assert.strictEqual(result.properties.python_extension_present, "false");
        });

        test("never throws on an empty or missing vscode object", () => {
            assert.doesNotThrow(() => collect_activation_context({}));
            assert.doesNotThrow(() => collect_activation_context(undefined));
        });

        test("reads the launch command at call time", () => {
            const vs = makeVscode();
            let cmd = "C:\\Adams\\2023_4_1\\common\\mdi.bat";
            vs.workspace.getConfiguration = () => ({ get: () => cmd });
            assert.strictEqual(collect_activation_context(vs).properties.adams_version, "2023_4_1");
            cmd = "C:\\Adams\\2026_1\\common\\mdi.bat";
            assert.strictEqual(collect_activation_context(vs).properties.adams_version, "2026_1");
        });
    });

    suite("send_extension_activated", () => {
        test("sends extension_activated with caller and context fields", () => {
            const reporter = makeReporter();
            const ok = send_extension_activated(
                reporter,
                makeVscode({ language: "zh-cn", launch_command: "/opt/adams/2026_2_ga/common/mdi" }),
                100,
                { schema_loaded: "true" },
                { function_doc_count: 7 },
                () => 140,
            );
            assert.strictEqual(ok, true);
            assert.strictEqual(reporter.calls.events.length, 1);
            const [name, props, measurements] = reporter.calls.events[0];
            assert.strictEqual(name, "extension_activated");
            assert.strictEqual(props.schema_loaded, "true");
            assert.strictEqual(props.adams_version, "2026_2_ga");
            assert.strictEqual(props.adams_launch_kind, "mdi_bat");
            assert.strictEqual(props.has_custom_launch_command, "true");
            assert.strictEqual(props.ui_language, "zh-cn");
            assert.strictEqual(props.workspace_kind, "folder");
            assert.strictEqual(props.has_cmd_files_open, "true");
            assert.strictEqual(props.has_python_open, "false");
            assert.strictEqual(props.python_extension_present, "true");
            assert.strictEqual(props.schema, "2");
            assert.strictEqual(measurements.function_doc_count, 7);
            assert.strictEqual(measurements.activation_ms, 40);
        });

        test("has_custom_launch_command is \"false\" with the default setting", () => {
            const reporter = makeReporter();
            send_extension_activated(
                reporter,
                makeVscode({ launch_command: "mdi.bat" }),
                0,
                { has_custom_launch_command: "true" },
                {},
                () => 1,
            );
            const props = reporter.calls.events[0][1];
            assert.strictEqual(props.has_custom_launch_command, "false");
            assert.strictEqual(props.adams_launch_kind, "unset");
        });

        test("no property value contains a path", () => {
            const reporter = makeReporter();
            send_extension_activated(reporter, makeVscode(), 0, {}, {}, () => 1);
            const props = reporter.calls.events[0][1];
            for (const value of Object.values(props)) {
                assert.ok(!/[\\/]/.test(String(value)), `path-like value: ${value}`);
            }
        });

        test("null reporter is a no-op", () => {
            assert.strictEqual(send_extension_activated(null, makeVscode(), 0), false);
        });

        test("a throwing reporter never propagates", () => {
            const reporter = {
                sendTelemetryEvent: () => {
                    throw new Error("reporter exploded");
                },
            };
            assert.doesNotThrow(() => send_extension_activated(reporter, makeVscode(), 0));
        });
    });
});
