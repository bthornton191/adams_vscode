// Flat config. Plain-JS CommonJS project (AGENTS.md): no TypeScript parser.
const js = require("@eslint/js");
const globals = require("globals");

const mochaGlobals = {
    suite: "readonly",
    test: "readonly",
    setup: "readonly",
    teardown: "readonly",
    suiteSetup: "readonly",
    suiteTeardown: "readonly",
};

module.exports = [
    {
        ignores: [
            "node_modules/**",
            "bundled/**",
            "resources/**",
            "test/working_directory/**",
            ".vscode-test/**",
            ".worktrees/**",
            "adams-cmd-lsp/**",
            "adams-view-mcp-server/**",
        ],
    },
    js.configs.recommended,
    {
        files: ["src/**/*.js", "test/**/*.js", "test/**/*.cjs", "scripts/*.js", ".vscode-test.js", "eslint.config.js"],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "commonjs",
            globals: { ...globals.node },
        },
        rules: {
            "no-undef": "error",
            "no-implicit-globals": "error",
            "no-template-curly-in-string": "error",
            // Unused catch bindings and callback params are idiomatic here
            // (callbacks with fixed signatures); unused variables/imports are not.
            "no-unused-vars": ["error", { args: "none", caughtErrors: "none" }],
            "no-var": "warn",
            "prefer-const": "warn",
        },
    },
    {
        files: ["test/**/*.js", "test/**/*.cjs"],
        languageOptions: {
            globals: { ...globals.node, ...mochaGlobals },
        },
    },
];
