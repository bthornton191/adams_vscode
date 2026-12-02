const assert = require("assert");
const vscode = require("vscode");
const path = require("path");
const { activate } = require("../src/extension.ts");

const ACTIVATE_COMMAND = "msc_adams.activate";

function make_context() {
    const root = path.dirname(vscode.workspace.workspaceFolders[0].uri.fsPath);
    return {
        asAbsolutePath: (relativePath) => path.join(root, relativePath),
        extensionPath: root,
        subscriptions: [],
    };
}

/**
 * Temporarily replace `target[name]` with a wrapper that records every return value
 * (and the call arguments). Returns { records, restore }.
 */
function record_returns(target, name, fake = null) {
    const original = target[name];
    const records = [];
    target[name] = function (...args) {
        const result = fake ? fake(...args) : original.apply(this, args);
        records.push({ args, result });
        return result;
    };
    return { records, restore: () => (target[name] = original) };
}

suite("Activation Disposal Test Suite", () => {
    let context;
    let originalExecuteCommand;

    suiteSetup(() => {
        // activate() may fire autoLoad commands; keep them away from Adams.
        originalExecuteCommand = vscode.commands.executeCommand;
        // @ts-expect-error test stub replaces a vscode API with a partial mock
        vscode.commands.executeCommand = () => Promise.resolve();
    });

    setup(() => {
        context = make_context();
    });

    teardown(() => {
        for (const subscription of context.subscriptions) {
            try {
                if (subscription && typeof subscription.dispose === "function") {
                    subscription.dispose();
                }
            } catch (error) {
                console.error(`Error disposing subscription: ${error.message}`);
            }
        }
        context.subscriptions.length = 0;
    });

    suiteTeardown(() => {
        vscode.commands.executeCommand = originalExecuteCommand;
    });

    test("pushes the 6 link, hover and completion provider disposables to context.subscriptions", () => {
        const wrappers = [
            record_returns(vscode.languages, "registerDocumentLinkProvider"),
            record_returns(vscode.languages, "registerHoverProvider"),
            record_returns(vscode.languages, "registerCompletionItemProvider"),
        ];
        const [links, hovers, completions] = wrappers.map((w) => w.records);
        try {
            activate(context, false, true);
        } finally {
            wrappers.forEach((w) => w.restore());
        }

        assert.strictEqual(links.length, 6, "expected 6 document link providers");
        assert.strictEqual(hovers.length, 1, "expected 1 hover provider");
        assert.strictEqual(completions.length, 1, "expected 1 completion provider");

        const languages = links.map((r) => r.args[0].language).sort();
        assert.deepStrictEqual(languages, [
            "adams_acf",
            "adams_adm",
            "adams_cmd",
            "adams_log",
            "adams_msg",
            "adams_to",
        ]);

        for (const { result } of [...links, ...hovers, ...completions]) {
            assert.ok(result, "provider registration returned no disposable");
            assert.ok(
                context.subscriptions.includes(result),
                "provider disposable missing from context.subscriptions"
            );
        }
    });

    test("does not register msc_adams.activate when skipCommandRegistration is true", () => {
        const registered = record_returns(vscode.commands, "registerCommand");
        try {
            activate(context, false, true);
        } finally {
            registered.restore();
        }
        assert.ok(
            !registered.records.some((r) => r.args[0] === ACTIVATE_COMMAND),
            "msc_adams.activate must not be registered when skipCommandRegistration is true"
        );
    });

    test("registers msc_adams.activate into context.subscriptions when commands are registered", () => {
        // The real extension already owns every command id, so a real registerCommand would
        // throw "command already exists". Substitute inert disposables and record the ids.
        const registered = record_returns(vscode.commands, "registerCommand", () => ({
            dispose() {},
        }));
        try {
            activate(context, false, false);
        } finally {
            registered.restore();
        }
        const records = registered.records.filter((r) => r.args[0] === ACTIVATE_COMMAND);
        assert.strictEqual(records.length, 1, "msc_adams.activate should be registered once");
        assert.ok(
            context.subscriptions.includes(records[0].result),
            "msc_adams.activate disposable missing from context.subscriptions"
        );
    });

    test("still shows the activation pop-up", () => {
        const messages = record_returns(
            vscode.window,
            "showInformationMessage",
            () => Promise.resolve(undefined)
        );
        try {
            activate(context, false, true);
        } finally {
            messages.restore();
        }
        assert.ok(
            messages.records.some((r) => r.args[0] === "MSC Adams Extension Activated"),
            "activation pop-up was not shown"
        );
    });
});
