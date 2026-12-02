const assert = require("assert");
const path = require("path");
const vscode = require("vscode");
const { waitForAdamsConnection, waitFor, evaluateExpression } = require("./utils.js");
const { debug_in_adams } = require("../src/debug_in_adams.ts.js");
const { execute_cmd } = require("../src/aview.ts.js");
const { checkIfAdamsRunningInDir } = require("./global_fixture.cjs");

const output_channel = vscode.window.createOutputChannel("MSC Adams Testing");

const testPythonScriptPath = path.normalize(path.join(__dirname, "files", "test_model.py"));
const workingDir = path.join(__dirname, "working_directory");

suite("debug_in_adams Test Suite", () => {
    let originalShowQuickPick;
    let stoppedEvent = null;
    let breakpointVerified = false;
    let trackerDisposable;

    suiteSetup(async () => {
        // Wait for adams view connection
        await new Promise((resolve) => {
            waitForAdamsConnection(resolve);
        });

        // Get the PID of our Adams View process so we can auto-select it in showQuickPick
        const targetPid = await new Promise((resolve) => {
            checkIfAdamsRunningInDir(workingDir, (pid) => resolve(pid));
        });
        console.log(`Target Adams View PID: ${targetPid}`);

        // Monkey-patch showQuickPick to auto-select the matching process
        originalShowQuickPick = vscode.window.showQuickPick;
        vscode.window.showQuickPick = (items, options) => {
            const match = items.find((item) => item.description === String(targetPid));
            if (match) {
                console.log(
                    `Auto-selecting Adams View process: ${match.label} (${match.description})`,
                );
                return Promise.resolve(match);
            }
            // Fallback: pick the first item
            console.log(`PID ${targetPid} not found in quick pick, selecting first item`);
            return Promise.resolve(items[0]);
        };

        // Record the adapter's "stopped" event. A tracker factory only sees
        // sessions created after it is registered, so register it before attaching.
        stoppedEvent = null;
        breakpointVerified = false;
        trackerDisposable = vscode.debug.registerDebugAdapterTrackerFactory("*", {
            createDebugAdapterTracker: () => ({
                onDidSendMessage: (message) => {
                    if (message.type === "event" && message.event === "stopped") {
                        stoppedEvent = message.body;
                    }
                    if (message.type === "response" && message.command === "setBreakpoints") {
                        const verified = (message.body?.breakpoints || []).some((bp) => bp.verified);
                        if (verified && message.body.breakpoints.length > 0) {
                            breakpointVerified = true;
                        }
                    }
                },
            }),
        });

        console.log("Attaching the debugger to Adams View...");

        // Resolves when the debug session starts; rejects after 60 s so a
        // failed attach fails the suite instead of letting the tests run
        // against no session.
        const debugSessionStarted = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                disposable.dispose();
                reject(new Error("Timed out after 60000 ms waiting for the debug session to start"));
            }, 60000);
            const disposable = vscode.debug.onDidStartDebugSession((session) => {
                console.log("Debug session detected!");
                clearTimeout(timer);
                disposable.dispose();
                resolve(session);
            });
        });

        // Start the debugger
        debug_in_adams(output_channel)();
        await debugSessionStarted;

        // Wait until the adapter answers requests (replaces a fixed 5 s sleep).
        await waitFor(() => vscode.debug.activeDebugSession.customRequest("threads"), {
            timeoutMs: 30000,
            description: "the debug adapter to answer a threads request",
        });

        // Open test_model.py in the editor
        const document = await vscode.workspace.openTextDocument(testPythonScriptPath);
        await vscode.window.showTextDocument(document);

        // Remove all breakpoints in test_model.py
        vscode.debug.removeBreakpoints(vscode.debug.breakpoints);

        // Set a breakpoint in test_model.py (line 8: `part.mass = 2`)
        console.log(`Setting breakpoint in ${testPythonScriptPath}`);
        const breakpoint = new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(testPythonScriptPath), new vscode.Position(7, 0)),
        );
        vscode.debug.addBreakpoints([breakpoint]);

        // Wait until debugpy has confirmed the breakpoint. Running the script
        // earlier races it (replaces a fixed 1 s sleep).
        await waitFor(() => breakpointVerified, {
            timeoutMs: 30000,
            description: "debugpy to verify the breakpoint in test_model.py",
        });

        // Run the model. execute_cmd's callback fires when Adams answers, not
        // when the script is done, so it is not awaited.
        const cmd = `file python read file="${testPythonScriptPath}"`;
        console.log(`Running Adams View command: ${cmd}`);
        execute_cmd(cmd, console.log);

        // Wait, with a deadline, for the adapter's "stopped" event (recorded by
        // the tracker registered before the session started). Polling stackTrace
        // instead does not work: it hangs while the thread is running.
        const body = await waitFor(() => stoppedEvent, {
            timeoutMs: 60000,
            description: "the debugger to stop at the breakpoint",
        });
        console.log(`Debugger stopped: ${body.reason}`);
    });

    suiteTeardown(async () => {
        if (trackerDisposable) {
            trackerDisposable.dispose();
        }

        // Restore showQuickPick
        if (originalShowQuickPick) {
            vscode.window.showQuickPick = originalShowQuickPick;
        }

        // Terminate the debug session
        await vscode.debug.activeDebugSession?.customRequest("disconnect");
    });

    test("mass should be 1 before continue and 2 after continue", async () => {
        const activeDebugSession = vscode.debug.activeDebugSession;
        assert.ok(activeDebugSession, "No active debug session");

        // Before continue
        const trace = await activeDebugSession.customRequest("stackTrace", { threadId: 1 });
        const frameId = trace.stackFrames[0].id;
        const evaluated = await activeDebugSession.customRequest("evaluate", {
            expression: "part.mass",
            frameId: frameId,
        });
        const massBefore = parseFloat(evaluated.result);
        console.log(`mass=${massBefore}`);
        assert.strictEqual(
            massBefore,
            1,
            "The mass of PART_2 is not 1. This means the breakpoint was not hit.",
        );

        // After continue: the model script finishes asynchronously, so poll.
        await activeDebugSession.customRequest("continue", { threadId: 1 });
        let massAfter;
        await waitFor(
            async () => {
                massAfter = await evaluateExpression("test_model.PART_2.mass", 5000);
                console.log(`mass=${massAfter}`);
                return massAfter === 2;
            },
            {
                timeoutMs: 30000,
                description: "PART_2 mass to become 2 after continue",
            },
        ).catch((err) => {
            throw new Error(
                `The mass of PART_2 is not 2 (last value ${massAfter}). ` +
                    `This may indicate that the debugger did not continue. ${err.message}`,
            );
        });
    });
});
