/**
 * Direct tests of the query-reply parsers in src/aview.ts.js: parseDescription
 * ("query: <type> : <count> : <bytes>") and parseData (the data line, converted
 * by type). Pure functions; no Adams, no mock server.
 *
 * The tuple-repr, boolean-whitespace and leading-whitespace cases used to be
 * pinned as KNOWN BUG tests; they now assert the corrected behaviour.
 */
const assert = require("assert");
const { parseDescription, parseData } = require("../src/aview.ts.js");

suite("aview parseDescription", () => {
    test("single str value: type and count", () => {
        assert.deepStrictEqual(parseDescription("query: str : 1 : 0"), ["str", 1]);
    });
    test("multi-value int: count is the element count, not the byte count", () => {
        assert.deepStrictEqual(parseDescription("query: int : 3 : 12"), ["int", 3]);
    });
    test("float with two elements", () => {
        assert.deepStrictEqual(parseDescription("query: float : 2 : 8"), ["float", 2]);
    });
    test("no spaces around the colons", () => {
        assert.deepStrictEqual(parseDescription("query:float:2:8"), ["float", 2]);
    });
    test("without the byte-count field", () => {
        assert.deepStrictEqual(parseDescription("query: str : 1"), ["str", 1]);
    });
    test("multi-digit count", () => {
        assert.deepStrictEqual(parseDescription("query: str : 120 : 0"), ["str", 120]);
    });
    test("trailing newline does not change the result", () => {
        assert.deepStrictEqual(parseDescription("query: int : 1 : 0\n"), ["int", 1]);
    });
    test("leading whitespace is ignored (send_query's regex allows it)", () => {
        // QUERY_DESCRIPTION accepts /^\s*query:/; the fields must not shift.
        assert.deepStrictEqual(parseDescription("  query: int : 3 : 12"), ["int", 3]);
        assert.deepStrictEqual(parseDescription("\n\t query: str : 1 : 0\n"), ["str", 1]);
    });
});

suite("aview parseData", () => {
    suite("str", () => {
        test("plain string is trimmed", () => {
            assert.strictEqual(parseData("  abc \n", "str", 1), "abc");
        });
        test("empty string stays empty", () => {
            assert.strictEqual(parseData("", "str", 1), "");
        });
        test("on / yes become true (any case)", () => {
            assert.strictEqual(parseData("on", "str", 1), true);
            assert.strictEqual(parseData("Yes", "str", 1), true);
            assert.strictEqual(parseData("ON", "str", 1), true);
        });
        test("off / no become false", () => {
            assert.strictEqual(parseData("off", "str", 1), false);
            assert.strictEqual(parseData("No", "str", 1), false);
        });
        test("a boolean with surrounding whitespace is converted", () => {
            assert.strictEqual(parseData("ON\n", "str", 1), true);
            assert.strictEqual(parseData(" off ", "str", 1), false);
        });
        test("a string that merely contains 'on' is not a boolean", () => {
            assert.strictEqual(parseData("online", "str", 1), "online");
        });
        test("a single value containing ', ' is not split", () => {
            assert.strictEqual(parseData("a, b", "str", 1), "a, b");
        });
        test("count is a string number: still compared numerically", () => {
            assert.deepStrictEqual(parseData("a, b", "str", "2"), ["a", "b"]);
        });
        test("undefined count (NaN from a bad description) means single value", () => {
            assert.strictEqual(parseData("5", "str", undefined), "5");
            assert.strictEqual(parseData("a, b", "str", NaN), "a, b");
        });
        test("list: split on ', ', each element trimmed", () => {
            assert.deepStrictEqual(parseData("a, b, c", "str", 3), ["a", "b", "c"]);
        });
        test("list: booleans are converted per element", () => {
            assert.deepStrictEqual(parseData("on, off, x", "str", 3), [true, false, "x"]);
        });
        test("Adams' tuple repr is unwrapped", () => {
            // Adams answers a multi-value str as "('a', 'b')" (see mock_command_server.js).
            assert.deepStrictEqual(parseData("('a', 'b')", "str", 2), ["a", "b"]);
        });
        test("tuple items keep commas and parentheses inside the quotes", () => {
            assert.deepStrictEqual(parseData("('a, b', '(c)', 'd')", "str", 3), ["a, b", "(c)", "d"]);
        });
        test("tuple items: an escaped quote is unescaped", () => {
            assert.deepStrictEqual(parseData("('it\\'s', 'x')", "str", 2), ["it's", "x"]);
        });
        test("tuple items: a double-quoted item (Python's repr of a value containing ')", () => {
            assert.deepStrictEqual(parseData("(\"it's\", 'x')", "str", 2), ["it's", "x"]);
        });
        test("tuple items: an escaped backslash is unescaped", () => {
            assert.deepStrictEqual(parseData("('C:\\\\tmp', 'x')", "str", 2), ["C:\\tmp", "x"]);
        });
        test("tuple items: whitespace inside the quotes is data", () => {
            assert.deepStrictEqual(parseData("(' a ', 'b')", "str", 2), [" a ", "b"]);
        });
        test("tuple items: booleans are converted per element", () => {
            assert.deepStrictEqual(parseData("('on', 'x', 'No')", "str", 3), [true, "x", false]);
        });
        test("tuple with a trailing newline", () => {
            assert.deepStrictEqual(parseData("('a', 'b')\n", "str", 2), ["a", "b"]);
        });
        test("tuple without quoted items falls back to the ', ' split", () => {
            assert.deepStrictEqual(parseData("(a, b)", "str", 2), ["(a", "b)"]);
        });
        test("a single value that starts with ( is not unwrapped", () => {
            assert.strictEqual(parseData("(a, b)", "str", 1), "(a, b)");
            assert.strictEqual(parseData("('a')", "str", 1), "('a')");
        });
        test("a non-tuple multi-value reply keeps the ', ' split", () => {
            assert.deepStrictEqual(parseData("a, b, c", "str", 3), ["a", "b", "c"]);
        });
    });

    suite("int", () => {
        test("single value", () => {
            assert.strictEqual(parseData("42", "int", 1), 42);
            assert.strictEqual(parseData("-7", "int", 1), -7);
        });
        test("list", () => {
            assert.deepStrictEqual(parseData("1, 2, 3", "int", 3), [1, 2, 3]);
        });
        test("non-numeric becomes NaN", () => {
            assert.ok(Number.isNaN(parseData("abc", "int", 1)));
        });
        test("on/off is only a boolean for str: an int stays numeric (NaN)", () => {
            assert.ok(Number.isNaN(parseData("on", "int", 1)));
        });
        test("Adams' tuple repr is unwrapped", () => {
            assert.deepStrictEqual(parseData("(1, 2, 3)", "int", 3), [1, 2, 3]);
        });
        test("tuple with a trailing newline and no spaces", () => {
            assert.deepStrictEqual(parseData("(1,2,3)\n", "int", 3), [1, 2, 3]);
        });
        test("a single value that starts with ( is not unwrapped", () => {
            assert.ok(Number.isNaN(parseData("(1)", "int", 1)));
        });
    });

    suite("float", () => {
        test("single value", () => {
            assert.strictEqual(parseData("-2.5", "float", 1), -2.5);
            assert.strictEqual(parseData("1e3", "float", 1), 1000);
        });
        test("list", () => {
            assert.deepStrictEqual(parseData("1.5, 2.5", "float", 2), [1.5, 2.5]);
        });
        test("Adams' tuple repr is unwrapped", () => {
            assert.deepStrictEqual(parseData("(1.5, 2.0, 3.0)", "float", 3), [1.5, 2, 3]);
        });
        test("non-numeric becomes NaN", () => {
            assert.ok(Number.isNaN(parseData("x", "float", 1)));
        });
    });

    suite("other types", () => {
        test("unknown type is returned untouched (not trimmed)", () => {
            assert.strictEqual(parseData("x\n", "other", 1), "x\n");
        });
        test("unknown type list: split but not converted", () => {
            assert.deepStrictEqual(parseData("1, 2", "other", 2), ["1", "2"]);
        });
    });
});
