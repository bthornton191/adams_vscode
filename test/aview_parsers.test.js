/**
 * Direct tests of the query-reply parsers in src/aview.ts.js: parseDescription
 * ("query: <type> : <count> : <bytes>") and parseData (the data line, converted
 * by type). Pure functions; no Adams, no mock server.
 *
 * Tests marked KNOWN BUG pin what the code does today so a fix has to update
 * them on purpose; each names the behaviour that is wrong.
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
    test("KNOWN BUG: leading whitespace shifts the fields (send_query's regex allows it)", () => {
        // QUERY_DESCRIPTION accepts /^\s*query:/ but parseDescription splits on
        // the leading space, so the type becomes "query" and the count NaN.
        const [type_, num] = parseDescription("  query: int : 3 : 12");
        assert.strictEqual(type_, "query");
        assert.ok(Number.isNaN(num));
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
        test("KNOWN BUG: a boolean with surrounding whitespace is not converted", () => {
            // The on/off/yes/no test runs before the trim, so "ON\n" falls
            // through to the string branch and comes back as the string "ON".
            assert.strictEqual(parseData("ON\n", "str", 1), "ON");
            assert.strictEqual(parseData(" off ", "str", 1), "off");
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
        test("KNOWN BUG: Adams' tuple repr keeps its parentheses and quotes", () => {
            // Adams answers a multi-value str as "('a', 'b')" (see
            // mock_command_server.js); parseData does not strip it.
            assert.deepStrictEqual(parseData("('a', 'b')", "str", 2), ["('a'", "'b')"]);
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
        test("KNOWN BUG: Adams' tuple repr makes the first element NaN", () => {
            const data = parseData("(1, 2, 3)", "int", 3);
            assert.ok(Number.isNaN(data[0]));
            assert.deepStrictEqual(data.slice(1), [2, 3]);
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
