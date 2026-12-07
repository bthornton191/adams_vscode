const vscode = require("vscode");
const { COMPLETION_ACCEPTED_COMMAND } = require("./completion_accepted.ts.js");

/**
 * Match a single token against a node's children, honouring min_prefix and
 * ambiguity rules. Port of Schema._match_token() from adams_cmd_lsp/schema.py.
 *
 * @param {string} token
 * @param {Object} children  — command_tree node.children
 * @returns {string|null}    canonical child name, or null on no-match / ambiguity
 */
function _match_token(token, children) {
    const t = token.toLowerCase();

    // Exact match takes priority
    for (const name of Object.keys(children)) {
        if (name.toLowerCase() === t) return name;
    }

    // Prefix match — must be unambiguous and at least min_prefix chars
    const matches = [];
    for (const [name, node_data] of Object.entries(children)) {
        const min_prefix = node_data.min_prefix !== undefined ? node_data.min_prefix : name.length;
        if (t.length >= min_prefix && name.toLowerCase().startsWith(t)) {
            matches.push(name);
        }
    }
    return matches.length === 1 ? matches[0] : null;
}

/**
 * Resolve a list of (possibly abbreviated) command tokens to a canonical key.
 * Port of Schema.resolve_command_key() from adams_cmd_lsp/schema.py.
 *
 * @param {string[]} tokens        — e.g. ["var", "set"]
 * @param {Object}   command_tree  — the "command_tree" object from command_schema.json
 * @param {Object}   commands      — structured.json command key → arg[] (for leaf check)
 * @returns {string|null}          canonical key (e.g. "variable set"), or null on failure
 */
function resolve_command_key(tokens, command_tree, commands) {
    let node = command_tree;
    const resolved = [];

    for (const token of tokens) {
        const children = node.children || {};
        if (Object.keys(children).length === 0) return null;

        const match = _match_token(token, children);
        if (match === null) return null;

        resolved.push(match);
        node = children[match];
    }

    const key = resolved.join(" ");
    return Object.prototype.hasOwnProperty.call(commands, key) ? key : null;
}

/**
 * Internal command run by VS Code after the user accepts a completion item.
 * It counts the acceptance, then runs the follow-up the item used to carry
 * directly (see completion_accepted.ts.js). Only the item kind is passed,
 * never the accepted text.
 *
 * @param {"function"|"argument"|"command"} kind
 */
function accepted_command(kind) {
    return { command: COMPLETION_ACCEPTED_COMMAND, title: "", arguments: [kind] };
}

/**
 * @param {Map<string, string>} function_names
 * @param {Object} commands         command → string[]              (structured.json)
 * @param {Object} arg_options      command → {argName: string[]}   (argument_options.json)
 * @param {Map<string, string>} command_docs  command → markdown doc string
 * @param {object|null} session  per-session telemetry aggregator (telemetry_session.ts.js)
 * @param {Object|null} command_tree  command_schema.json "command_tree" (enables abbreviation resolution)
 * @returns {vscode.CompletionItemProvider}
 */
function cmd_completion_provider(
    function_names,
    commands,
    arg_options = {},
    command_docs = new Map(),
    session = null,
    command_tree = null,
) {
    return {
        provideCompletionItems(document, position, token, context) {
            let completions = [];
            const range = document.getWordRangeAtPosition(position);
            const word = document.getText(range).toLowerCase();
            const current_line = document.lineAt(position).text.substr(0, position.character);

            // Comment and macro parameter-definition lines (starting with !) are
            // handled by the LSP server — return nothing here to avoid incorrect
            // function completions (e.g. !$param:t=m shouldn't show mod/mode).
            // This intentionally covers ALL !-prefixed lines: plain comments,
            // !$param definitions, !AUTHOR:, !END_OF_PARAMETERS, etc.
            if (current_line.trimStart().startsWith("!")) {
                return [];
            }

            // Reconstruct the full command text across & continuation lines
            const full_text = get_full_command_context(document, position);

            // Strip all argument=value pairs (including the incomplete trailing one)
            // to isolate the command name.
            const command_key = strip_argument_pairs(full_text);

            // If command_key doesn't match directly, check if the trailing token is a partial
            // argument name being typed (e.g. "marker create m" → key="marker create", partial="m").
            let resolved_command_key = command_key;
            let partial_arg = "";
            if (!Object.prototype.hasOwnProperty.call(commands, command_key)) {
                const last_space = command_key.lastIndexOf(" ");
                if (last_space !== -1) {
                    const candidate_key = command_key.slice(0, last_space).trimEnd();
                    const candidate_token = command_key.slice(last_space + 1).trimStart();
                    if (!candidate_token.includes("=") && Object.prototype.hasOwnProperty.call(commands, candidate_key)) {
                        resolved_command_key = candidate_key;
                        partial_arg = candidate_token.toLowerCase();
                    }
                }
            }

            // If still unresolved, try abbreviation-aware resolution via command_tree.
            // This handles cases like "force create element translational_spring_damper"
            // where "element" is an abbreviation of "element_like" in structured.json.
            if (command_tree && !Object.prototype.hasOwnProperty.call(commands, resolved_command_key)) {
                const tokens = command_key.trim().split(/\s+/);
                // Try the full token set as a complete command key
                const full_resolved = resolve_command_key(tokens, command_tree, commands);
                if (full_resolved) {
                    resolved_command_key = full_resolved;
                    partial_arg = "";
                } else if (tokens.length > 1) {
                    // Last token might be a partial argument name being typed
                    const candidate_token = tokens[tokens.length - 1];
                    if (!candidate_token.includes("=")) {
                        const partial_resolved = resolve_command_key(
                            tokens.slice(0, -1),
                            command_tree,
                            commands,
                        );
                        if (partial_resolved) {
                            resolved_command_key = partial_resolved;
                            partial_arg = candidate_token.toLowerCase();
                        }
                    }
                }
            }

            // Commands — only suggest on the first (non-continuation) line
            const on_continuation =
                position.line > 0 && /&[ \t]*(!.*)?$/.test(document.lineAt(position.line - 1).text);

            // Suppress function completions when typing an argument name for a known command
            // (not a value after '='). Applies on both first and continuation lines.
            // paren_depth > 0 means the cursor is inside a parenthesized expression —
            // always an argument value context, never an argument name. full_text spans
            // all continuation lines up to the cursor, so this correctly handles parens
            // that open on a prior continuation line. Note: counts parens inside quoted
            // strings too, but the resulting false-positive (offering functions) is benign
            // — VS Code's client-side filtering suppresses non-matching items.
            const paren_depth = [...full_text].reduce(
                (d, ch) => (ch === "(" ? d + 1 : ch === ")" ? d - 1 : d),
                0,
            );
            const typing_arg_value = /(\w+)=(\w*)$/.test(current_line) || paren_depth > 0;
            const in_arg_name_context =
                Object.prototype.hasOwnProperty.call(commands, resolved_command_key) && !typing_arg_value;

            // Functions
            if (!in_arg_name_context) {
                for (var [name, doc] of function_names.entries()) {
                    if (name.startsWith(word)) {
                        let completion = new vscode.CompletionItem(name);
                        completion.kind = vscode.CompletionItemKind.Function;
                        completion.command = accepted_command("function");
                        completion.documentation = new vscode.MarkdownString(doc);
                        completions.push(completion);
                    }
                }
            }

            // Arguments
            // If the resolved command key matches a command, we are in the arguments section
            if (Object.prototype.hasOwnProperty.call(commands, resolved_command_key)) {
                // Collect argument names already used across all continuation lines
                const used_args = new Set();
                for (const m of full_text.matchAll(/(\w+)\s*=/g)) {
                    used_args.add(m[1]);
                }

                // Get the indentation
                let indent_type;
                if (vscode.workspace.getConfiguration("editor").get("insertSpaces")) {
                    let n_spaces = vscode.workspace.getConfiguration("editor").get("tabSize");
                    indent_type = " ".repeat(n_spaces);
                } else {
                    indent_type = "\t";
                }
                // eslint-disable-next-line no-unused-vars -- pre-existing dead value; not removed in the tooling card
                var indent = indent_type.repeat(get_indent_level(current_line, indent_type) + 1);

                const cmd_doc = command_docs.get(resolved_command_key);

                for (let arg of commands[resolved_command_key]) {
                    if (used_args.has(arg)) continue;
                    if (partial_arg && !arg.toLowerCase().startsWith(partial_arg)) continue;
                    let label = current_line.endsWith(" ") ? arg : " " + arg;
                    if (partial_arg) {
                        // The typed partial word is already present; no leading space needed.
                        label = arg;
                    }
                    let completion = new vscode.CompletionItem(label + "=");
                    completion.kind = vscode.CompletionItemKind.Field;
                    completion.command = accepted_command("argument");
                    if (partial_arg) {
                        // Set filterText without leading space so VS Code matches the typed word
                        completion.filterText = arg + "=";
                    }
                    if (cmd_doc) {
                        completion.documentation = new vscode.MarkdownString(cmd_doc);
                    }
                    completions.push(completion);
                }
            }

            // Argument Values
            // Detect when the cursor is right after `arg_name=` or `arg_name=partial`
            // Pattern: some text ending in  word= or word=partial  (no space after =)
            const arg_value_match = current_line.match(/(\w+)=(\w*)$/);
            if (arg_value_match && Object.prototype.hasOwnProperty.call(commands, resolved_command_key)) {
                const arg_name = arg_value_match[1];
                const partial = arg_value_match[2].toLowerCase();
                const cmd_options = (arg_options || {})[resolved_command_key];
                const values = cmd_options && cmd_options[arg_name];
                if (values) {
                    const value_completions = [];
                    for (const val of values) {
                        if (!partial || val.toLowerCase().startsWith(partial)) {
                            let completion = new vscode.CompletionItem(val);
                            completion.kind = vscode.CompletionItemKind.EnumMember;
                            value_completions.push(completion);
                        }
                    }
                    if (value_completions.length > 0) {
                        return value_completions;
                    }
                }
            }

            if (!on_continuation) {
                // eslint-disable-next-line no-unused-vars -- pre-existing unused destructured value
                for (let [command, args] of Object.entries(commands)) {
                    if (
                        command.startsWith(current_line.trim()) &&
                        command.split(" ").length >= current_line.trimStart().split(" ").length &&
                        command.toLowerCase() !== current_line.trim().toLowerCase()
                    ) {
                        let idx = current_line.trimStart().split(" ").length;
                        let next_word = command.split(" ")[idx - 1];
                        let completion = new vscode.CompletionItem(next_word + " ");
                        completion.kind = vscode.CompletionItemKind.Interface;
                        completion.command = accepted_command("command");
                        const doc = command_docs.get(command);
                        if (doc) {
                            completion.documentation = new vscode.MarkdownString(doc);
                        }
                        if (!completions.some((c) => c.label === next_word + " ")) {
                            completions.push(completion);
                        }
                    }
                }
            }

            // Report telemetry (aggregated per session, never one event per request)
            if (session) {
                const has_kind = (kind) => completions.some((c) => c.kind === kind);
                const completion_type = has_kind(vscode.CompletionItemKind.Function)
                    ? "function"
                    : has_kind(vscode.CompletionItemKind.Field)
                      ? "argument"
                      : has_kind(vscode.CompletionItemKind.Interface)
                        ? "command"
                        : "none";
                session.increment("completion_requests");
                session.increment(`completion_${completion_type}`);
                const trigger_kind = context ? context.triggerKind : undefined;
                if (trigger_kind === vscode.CompletionTriggerKind.Invoke) {
                    session.increment("completion_trigger_invoke");
                } else if (trigger_kind === vscode.CompletionTriggerKind.TriggerCharacter) {
                    session.increment("completion_trigger_char");
                }
            }

            return completions;
        },
    };
}
exports.cmd_completion_provider = cmd_completion_provider;

/**
 * Walks backward through & continuation lines to reconstruct the full command text
 * up to (but not including) the position of the cursor.
 * @param {object} document
 * @param {object} position
 * @returns {string}
 */
function get_full_command_context(document, position) {
    const current_text = document.lineAt(position).text.substr(0, position.character);
    const parts = [current_text];
    let line_no = position.line - 1;

    while (line_no >= 0) {
        const prev_text = document.lineAt(line_no).text;
        if (/&[ \t]*(!.*)?$/.test(prev_text)) {
            parts.unshift(prev_text.replace(/&[ \t]*(!.*)?$/, "").trimEnd());
            line_no--;
        } else {
            break;
        }
    }

    return parts.join(" ");
}

/**
 * Strips argument=value pairs from command text to isolate the command name.
 * Handles simple values, quoted strings, and parenthesized expressions with nesting.
 * @param {string} text
 * @returns {string}
 */
function strip_argument_pairs(text) {
    let result = "";
    let i = 0;

    while (i < text.length) {
        if (/\s/.test(text[i])) {
            let ws_start = i;
            while (i < text.length && /\s/.test(text[i])) i++;

            // Check if the next characters form  word  =
            let arg_match = text.slice(i).match(/^(\w+\s*=\s*)/);
            if (arg_match) {
                let value_start = i + arg_match[0].length;
                i = consume_argument_value(text, value_start);
                i = consume_comma_separated_tail(text, i, value_start);
            } else {
                result += text.slice(ws_start, i);
            }
        } else {
            result += text[i];
            i++;
        }
    }

    return result.trim();
}

function consume_argument_value(text, start) {
    if (start >= text.length) return start;

    var ch = text[start];

    if (ch === '"') {
        let i = start + 1;
        while (i < text.length && text[i] !== '"') i++;
        return i < text.length ? i + 1 : i;
    }

    if (ch === "(") {
        let depth = 0;
        let i = start;
        while (i < text.length) {
            if (text[i] === "(") depth++;
            else if (text[i] === ")") {
                depth--;
                if (depth === 0) return i + 1;
            }
            i++;
        }
        return i;
    }

    let i = start;
    while (i < text.length && !/\s/.test(text[i])) i++;
    return i;
}

/**
 * After consuming an argument value, continues consuming comma-separated
 * continuation values (e.g. stiffness = 1e6, 1e6, 1e6).
 */
function consume_comma_separated_tail(text, i, value_start) {
    while (true) {
        var has_trailing_comma = i > value_start && text[i - 1] === ",";
        var has_following_comma = i < text.length && text[i] === ",";

        if (has_trailing_comma || has_following_comma) {
            var next = i;
            if (has_following_comma) next++;
            while (next < text.length && /\s/.test(text[next])) next++;

            if (next >= text.length) break;
            // Stop if the next token looks like a new arg=value pair
            if (/^\w+\s*=/.test(text.slice(next))) break;

            i = consume_argument_value(text, next);
        } else {
            break;
        }
    }
    return i;
}

function get_indent_level(line, indent_type) {
    var indent_count = 0;
    for (let char of line) {
        if (char === indent_type) {
            indent_count++;
        } else {
            break;
        }
    }
    return indent_count;
}

exports.get_full_command_context = get_full_command_context;
exports.strip_argument_pairs = strip_argument_pairs;
