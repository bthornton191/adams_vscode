const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
    list_aview_processes,
    parse_tasklist_csv,
    parse_ps_output,
    parse_aview_version,
} = require("../src/debug_in_adams.ts.js");

// Windows: `tasklist /fi "imagename eq aview.exe" /fo csv /nh /v`
const WIN_NONE = "INFO: No tasks are running which match the specified criteria.\r\n";
const WIN_ONE =
    '"aview.exe","12345","Console","1","412,336 K","Running","PC\\user","0:01:23","Adams View 2023.4.1"\r\n';
const WIN_SEVERAL =
    WIN_ONE +
    '"aview.exe","6789","Console","1","98,112 K","Running","PC\\user","0:00:05","Adams View 2021"\r\n';

// Linux: `ps -eo pid=,args=`, captured on RHEL 9.6 with Adams 2023.4.1 (usernames anonymized,
// filtered to process-manager/aview-related lines). Four real aview.exe processes.
const LINUX_REAL = fs.readFileSync(path.join(__dirname, "files", "ps_linux_aview.txt"), "utf8");

suite("debug_in_adams process listing", () => {
    suite("parse_tasklist_csv (Windows)", () => {
        test("no processes", () => {
            assert.deepStrictEqual(parse_tasklist_csv(WIN_NONE), []);
            assert.deepStrictEqual(parse_tasklist_csv(""), []);
        });
        test("one process", () => {
            assert.deepStrictEqual(parse_tasklist_csv(WIN_ONE), [
                { pid: "12345", title: "Adams View 2023.4.1" },
            ]);
        });
        test("several processes", () => {
            assert.deepStrictEqual(parse_tasklist_csv(WIN_SEVERAL), [
                { pid: "12345", title: "Adams View 2023.4.1" },
                { pid: "6789", title: "Adams View 2021" },
            ]);
        });
    });

    suite("parse_ps_output (Linux)", () => {
        test("no processes", () => {
            assert.deepStrictEqual(parse_ps_output(""), []);
            assert.deepStrictEqual(parse_ps_output("    1 /sbin/init\n  200 /usr/bin/bash\n"), []);
        });
        test("one process", () => {
            const out =
                "  100 /usr/bin/bash\n 2021033 /opt/adams/2023_4_1/aview/linux64/aview.exe\n";
            assert.deepStrictEqual(parse_ps_output(out), [
                { pid: "2021033", title: "/opt/adams/2023_4_1/aview/linux64/aview.exe" },
            ]);
        });
        test("several processes, bare aview binary and extra args", () => {
            const out =
                " 11 /opt/a/2021_1/aview/linux64/aview.exe\n" +
                " 12 /opt/a/2023_4_1/aview/linux64/aview -b batch.cmd\n" +
                " 13 aview\n";
            assert.deepStrictEqual(
                parse_ps_output(out).map((p) => p.pid),
                ["11", "12", "13"],
            );
        });
        test("grep-self line and wrappers are not matched", () => {
            const out =
                " 500 grep aview\n" +
                " 501 grep --color=auto aview\n" +
                " 502 /bin/csh -f /opt/a/2023_4_1/mdi -c aview ru-s i\n" +
                " 503 /bin/csh -f /opt/a/2023_4_1/aview/aviewcom ru-s i\n" +
                " 504 python3 /opt/a/2023_4_1/regsvc/run_mdi.py /opt/a/2023_4_1/aview/aviewcom ru-s i\n" +
                " 505 vim aview.exe\n" +
                " 506 /opt/a/2023_4_1/aview/linux64/aview.exe\n";
            assert.deepStrictEqual(parse_ps_output(out), [
                { pid: "506", title: "/opt/a/2023_4_1/aview/linux64/aview.exe" },
            ]);
        });
        test("handles CRLF and blank lines", () => {
            assert.deepStrictEqual(parse_ps_output("\r\n 7 /x/aview.exe\r\n\r\n"), [
                { pid: "7", title: "/x/aview.exe" },
            ]);
        });
        test("captured real output: only the 4 aview.exe processes match", () => {
            const found = parse_ps_output(LINUX_REAL);
            assert.deepStrictEqual(
                found.map((p) => p.pid),
                ["207487", "720266", "2021033", "3662533"],
            );
            for (const p of found) {
                assert.strictEqual(p.title, "/home/user/adams/2023_4_1/aview/linux64/aview.exe");
            }
        });
    });

    suite("list_aview_processes", () => {
        test("windows runs tasklist and parses CSV", () => {
            const cmds = [];
            const result = list_aview_processes("win32", (cmd) => {
                cmds.push(cmd);
                return Buffer.from(WIN_ONE);
            });
            assert.strictEqual(cmds.length, 1);
            assert.ok(cmds[0].startsWith("tasklist "));
            assert.deepStrictEqual(result, [{ pid: "12345", title: "Adams View 2023.4.1" }]);
        });
        test("linux runs ps without grep", () => {
            const cmds = [];
            const result = list_aview_processes("linux", (cmd) => {
                cmds.push(cmd);
                return LINUX_REAL;
            });
            assert.deepStrictEqual(cmds, ["ps -eo pid=,args="]);
            assert.strictEqual(result.length, 4);
        });
        test("linux with no aview running returns [] (no throw)", () => {
            assert.deepStrictEqual(
                list_aview_processes("linux", () => " 1 /sbin/init\n"),
                [],
            );
        });
        test("darwin uses the ps path", () => {
            assert.deepStrictEqual(
                list_aview_processes("darwin", () => " 9 /Applications/x/aview.exe\n"),
                [{ pid: "9", title: "/Applications/x/aview.exe" }],
            );
        });
        test("exec errors propagate to the caller", () => {
            assert.throws(
                () =>
                    list_aview_processes("linux", () => {
                        throw new Error("boom");
                    }),
                /boom/,
            );
        });
    });

    suite("parse_aview_version", () => {
        test("windows: first number in the window title (unchanged)", () => {
            assert.strictEqual(parse_aview_version("Adams View 2023.4.1", "win32"), 2023);
            assert.strictEqual(parse_aview_version("Adams View", "win32"), 0);
        });
        test("linux: takes the year from the install path", () => {
            assert.strictEqual(
                parse_aview_version("/home/user/adams/2023_4_1/aview/linux64/aview.exe", "linux"),
                2023,
            );
        });
        test("linux: ignores earlier numbers in the path (home dirs, volume names)", () => {
            assert.strictEqual(
                parse_aview_version(
                    "/vols/disk1/u42/adams/2021_1/aview/linux64/aview.exe",
                    "linux",
                ),
                2021,
            );
        });
        test("linux: no year in the path falls back to the first number, else 0", () => {
            assert.strictEqual(parse_aview_version("/opt/adams5/aview.exe", "linux"), 5);
            assert.strictEqual(parse_aview_version("/opt/adams/aview.exe", "linux"), 0);
        });
    });
});
