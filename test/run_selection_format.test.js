/**
 * format_adams_cmd (src/run_selection.ts.js): `$_self` substitution and macro
 * parameter substitution (`msc-adams.runInAdams.substituteParams`). Adams-free.
 *
 * The setting is read at call time, so each test stubs getConfiguration and
 * restores it in `finally`.
 */
const assert = require("assert");
const vscode = require("vscode");
const { format_adams_cmd } = require("../src/run_selection.ts.js");

/**
 * Run `fn(errors)` with msc-adams settings overridden and showErrorMessage
 * captured; both are restored in `finally`. `errors` holds the messages shown.
 */
function withSettings(overrides, fn) {
    const originalConfig = vscode.workspace.getConfiguration;
    const originalError = vscode.window.showErrorMessage;
    const errors = [];
    vscode.workspace.getConfiguration = function (section, scope) {
        const config = originalConfig.call(this, section, scope);
        if (section !== "msc-adams") {
            return config;
        }
        return {
            get: (key, defaultValue) =>
                Object.prototype.hasOwnProperty.call(overrides, key)
                    ? overrides[key]
                    : config.get(key, defaultValue),
        };
    };
    vscode.window.showErrorMessage = (msg) => {
        errors.push(msg);
        return Promise.resolve(undefined);
    };
    try {
        return fn(errors);
    } finally {
        vscode.workspace.getConfiguration = originalConfig;
        vscode.window.showErrorMessage = originalError;
    }
}

/** format_adams_cmd with parameter substitution on; the macro is `full`. */
function substitute(selected, full, lib = ".mdi") {
    return withSettings({ "runInAdams.substituteParams": true }, (errors) => ({
        text: format_adams_cmd(selected, full === undefined ? selected : full, lib),
        errors,
    }));
}

const DEFS = "!$p:t=string:d=abc\n!$pp:t=string:d=XY\n";

suite("format_adams_cmd", () => {
    suite("$_self", () => {
        test("is replaced with the library name, every occurrence", () => {
            const r = withSettings({ "runInAdams.substituteParams": false }, () =>
                format_adams_cmd("a=$_self.x b=$_self.y", "", ".mylib"),
            );
            assert.strictEqual(r, "a=.mylib.x b=.mylib.y");
        });
        test("inside a quoted string", () => {
            const { text, errors } = substitute('var set var=v string="in $_self.m here"', "", ".mdi");
            assert.strictEqual(text, 'var set var=v string="in .mdi.m here"');
            assert.deepStrictEqual(errors, []);
        });
        test("is replaced before parameters, so it is never reported as an undefined parameter", () => {
            const { text, errors } = substitute("x=$_self $p", DEFS, ".mdi");
            assert.strictEqual(text, "x=.mdi abc");
            assert.deepStrictEqual(errors, []);
        });
        test("is replaced even when parameter substitution is off", () => {
            const r = withSettings({ "runInAdams.substituteParams": false }, () =>
                format_adams_cmd("x=$_self $p", DEFS, ".mdi"),
            );
            assert.strictEqual(r, "x=.mdi $p");
        });
        test("text without $_self is unchanged", () => {
            const { text } = substitute("model create model=m", "", ".mdi");
            assert.strictEqual(text, "model create model=m");
        });
    });

    suite("parameter substitution switched off", () => {
        test("false: references are left alone and nothing is reported", () => {
            withSettings({ "runInAdams.substituteParams": false }, (errors) => {
                assert.strictEqual(format_adams_cmd("x=$p", DEFS, ".mdi"), "x=$p");
                assert.deepStrictEqual(errors, []);
            });
        });
        test("unset: references are left alone and nothing is reported", () => {
            withSettings({ "runInAdams.substituteParams": undefined }, (errors) => {
                assert.strictEqual(format_adams_cmd("x=$p", DEFS, ".mdi"), "x=$p");
                assert.deepStrictEqual(errors, []);
            });
        });
        test("the setting is read at call time, not cached", () => {
            assert.strictEqual(
                withSettings({ "runInAdams.substituteParams": false }, () =>
                    format_adams_cmd("x=$p", DEFS, ".mdi"),
                ),
                "x=$p",
            );
            assert.strictEqual(
                withSettings({ "runInAdams.substituteParams": true }, () =>
                    format_adams_cmd("x=$p", DEFS, ".mdi"),
                ),
                "x=abc",
            );
        });
        test("getConfiguration is restored after withSettings", () => {
            const before = vscode.workspace.getConfiguration;
            withSettings({}, () => {});
            assert.strictEqual(vscode.workspace.getConfiguration, before);
        });
    });

    suite("parameter substitution", () => {
        test("defined parameter takes its default", () => {
            const { text, errors } = substitute("x=$p", DEFS);
            assert.strictEqual(text, "x=abc");
            assert.deepStrictEqual(errors, []);
        });
        test("quoted form $'p' with text glued on after it", () => {
            const { text, errors } = substitute("string=\"This is a $'p't\"", DEFS);
            assert.strictEqual(text, 'string="This is a abct"');
            assert.deepStrictEqual(errors, []);
        });
        test("the same parameter repeated, plain and quoted: every occurrence is replaced", () => {
            const { text, errors } = substitute("$p and $p and $'p'", DEFS);
            assert.strictEqual(text, "abc and abc and abc");
            assert.deepStrictEqual(errors, []);
        });
        test("two parameters, one a prefix of the other, in either order", () => {
            assert.strictEqual(substitute("a=$pp b=$p", DEFS).text, "a=XY b=abc");
            assert.strictEqual(substitute("a=$p b=$pp", DEFS).text, "a=abc b=XY");
        });
        test("defaults may be double- or single-quoted; quotes are stripped", () => {
            assert.strictEqual(substitute("x=$p", '!$p:d="q q"\n').text, "x=q q");
            assert.strictEqual(substitute("x=$p", "!$p:d='single'\n").text, "x=single");
        });
        test("default key is case-insensitive (:D=) and may be followed by other keys", () => {
            assert.strictEqual(substitute("x=$p", "!$p:D=ABC\n").text, "x=ABC");
            assert.strictEqual(substitute("x=$p", "!$p:t=string:d=1:r=2\n").text, "x=1");
        });
        test("an empty default substitutes the empty string", () => {
            const { text, errors } = substitute("x=$p", "!$p:d=\n");
            assert.strictEqual(text, "x=");
            assert.deepStrictEqual(errors, []);
        });
        test("definition may be indented after the '!'", () => {
            assert.strictEqual(substitute("x=$p", "!  $p:d=abc\n").text, "x=abc");
        });
        test("definitions are read from the full text, not from the selection", () => {
            const { text } = substitute("x=$p", "!$p:d=from_file\nother lines\n");
            assert.strictEqual(text, "x=from_file");
        });
        test("a definition outside the selection is found; one that is only a comment is not", () => {
            const { text, errors } = substitute("x=$p", "! just a comment about $p\n");
            assert.strictEqual(text, "x=$p");
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].includes("$p (no definition)"));
        });
    });

    suite("parameter problems are reported once, in one message", () => {
        test("undefined parameter: left in place, listed as '(no definition)'", () => {
            const { text, errors } = substitute("x=$nope", DEFS);
            assert.strictEqual(text, "x=$nope");
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].includes("$nope (no definition)"), errors[0]);
        });
        test("parameter defined without a default: left in place, listed as '(no default value)'", () => {
            const { text, errors } = substitute("x=$q", "!$q:t=string\n");
            assert.strictEqual(text, "x=$q");
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].includes("$q (no default value)"), errors[0]);
        });
        test("parameter defined with only a name: no default", () => {
            const { text, errors } = substitute("x=$q", "!$q\n");
            assert.strictEqual(text, "x=$q");
            assert.ok(errors[0].includes("$q (no default value)"), errors[0]);
        });
        test("good and bad references together: the good one is substituted, both problems in one message", () => {
            const { text, errors } = substitute("a=$p b=$nope c=$q", DEFS + "!$q:t=string\n");
            assert.strictEqual(text, "a=abc b=$nope c=$q");
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].includes("$nope (no definition)"), errors[0]);
            assert.ok(errors[0].includes("$q (no default value)"), errors[0]);
        });
        test("references are case-sensitive: $P is not $p", () => {
            const { text, errors } = substitute("x=$P", "!$p:d=abc\n");
            assert.strictEqual(text, "x=$P");
            assert.ok(errors[0].includes("$P (no definition)"), errors[0]);
        });
        test("no references: no message", () => {
            const { text, errors } = substitute("model create model=m", DEFS);
            assert.strictEqual(text, "model create model=m");
            assert.deepStrictEqual(errors, []);
        });
    });

    suite("parameter names follow Adams' rule (letter first, then letters/digits/_)", () => {
        test("a bare '$' in the selection is not a parameter reference", () => {
            // End-of-line anchor in a regex string, a price: must not raise the pop-up.
            const { text, errors } = substitute("regex ^abc$ end", DEFS);
            assert.strictEqual(text, "regex ^abc$ end");
            assert.strictEqual(errors.length, 0);
        });
        test("'$5' and '$1p' (digit-first) are not parameter references", () => {
            for (const sel of ["cost=$5", "x=$1p", "$ $5 $1p"]) {
                const { text, errors } = substitute(sel, DEFS);
                assert.strictEqual(text, sel);
                assert.deepStrictEqual(errors, []);
            }
        });
        test("quoted $'p' glued to '_1' is substituted", () => {
            const { text, errors } = substitute("$'p'_1", "!$p:d=v\n");
            assert.strictEqual(text, "v_1");
            assert.deepStrictEqual(errors, []);
        });
        test("a digit-first definition line (!$1p:d=x) in the file does not throw", () => {
            const { text, errors } = substitute("x=$p", "!$1p:d=x\n!$:d=y\n!$p:d=abc\n");
            assert.strictEqual(text, "x=abc");
            assert.deepStrictEqual(errors, []);
        });
        test("!$1p:d=$q does not define $q from inside the default", () => {
            let r = { text: "", errors: [""] };
            assert.doesNotThrow(() => {
                r = substitute("$q", "!$1p:d=$q\n");
            });
            assert.strictEqual(r.text, "$q");
            assert.strictEqual(r.errors.length, 1);
            assert.ok(r.errors[0].includes("$q (no definition)"), r.errors[0]);
        });
        test("a definition whose name continues past the reference's name is not matched (!$abc_1 is not $abc)", () => {
            const { text, errors } = substitute("x=$abc", "!  $abc_1:t=real:d=2\n");
            assert.strictEqual(text, "x=$abc");
            assert.ok(errors[0].includes("$abc (no definition)"), errors[0]);
        });
        test("name with underscore and digits after the first letter is substituted", () => {
            const { text, errors } = substitute("x=$abc_1", "!  $abc_1:t=real:d=2\n");
            assert.strictEqual(text, "x=2");
            assert.deepStrictEqual(errors, []);
        });
    });

    suite("default and $_self values are inserted literally", () => {
        test("'$&' in a default", () => {
            const { text } = substitute("x=$p", "!$p:d=a$&b\n");
            assert.strictEqual(text, "x=a$&b");
        });
        test("'$$' in a default", () => {
            assert.strictEqual(substitute("x=$p", "!$p:d=$$\n").text, "x=$$");
        });
        test("'$1' in a default", () => {
            assert.strictEqual(substitute("x=$p", "!$p:d=x$1y\n").text, "x=x$1y");
        });
        test("a backtick pattern ($`) in a default", () => {
            // Quotes are stripped from defaults, so $' cannot be tested; $` can.
            assert.strictEqual(substitute("pre $p post", "!$p:d=a$`b\n").text, "pre a$`b post");
        });
        test("substituteSelf value containing '$&' is inserted literally for $_self", () => {
            const r = withSettings({ "runInAdams.substituteParams": false }, () =>
                format_adams_cmd("part create $_self", "", ".l$&"),
            );
            assert.strictEqual(r, "part create .l$&");
        });
        test("substituteSelf value containing '$$' is inserted literally", () => {
            const r = withSettings({ "runInAdams.substituteParams": false }, () =>
                format_adams_cmd("a=$_self b=$_self", "", ".l$$"),
            );
            assert.strictEqual(r, "a=.l$$ b=.l$$");
        });
    });
});
