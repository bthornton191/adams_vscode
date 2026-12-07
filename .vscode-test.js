// .vscode-test.js
//
// Two fixed configs (select with `vscode-test --label <label>`; with no --label
// vscode-test runs ALL of them, so the npm scripts always pass one):
//
//   unit  every test/*.test.js EXCEPT *.adams.test.js. No Adams View, no global
//         fixture, no ADAMS_* env vars needed.   `npm run test:unit`
//   full  every test/*.test.js, plus test/global_fixture.cjs which launches
//         Adams View in test/working_directory.   `npm test`
//
// The test host needs the extensionDependencies (ms-python.python,
// ms-python.vscode-pylance, ms-python.debugpy). @vscode/test-cli installs them
// into .vscode-test/extensions automatically from package.json before each run
// (skipExtensionDependencies is false by default), so no installExtensions
// entry is needed and a fresh machine works.
const { defineConfig } = require("@vscode/test-cli");
const { getLatestAdamsVersions, listTestFiles } = require("./test/utils.js");
const path = require("path");

/**
 * Resolve the Adams launch command for the `full` config without making the
 * file unloadable when there is no Adams install: the `unit` config must load
 * with nothing set. If neither ADAMS_* variable is set this returns undefined
 * and test/global_fixture.cjs fails the `full` run with a clear message.
 */
function resolveAdamsLaunchCommand() {
    if (!process.env.ADAMS_TEST_LAUNCH_COMMAND && !process.env.ADAMS_LAUNCH_COMMAND) {
        return undefined;
    }
    try {
        return getLatestAdamsVersions() || undefined;
    } catch (e) {
        console.error(`Could not resolve an Adams install for the full test run: ${e.message}`);
        return undefined;
    }
}

const adamsLaunchCommand = resolveAdamsLaunchCommand();

const common = {
    workspaceFolder: "test",
    mocha: { timeout: 300000, fullTrace: true },
};

module.exports = defineConfig([
    {
        ...common,
        label: "unit",
        files: listTestFiles({ unitOnly: true }),
        // Defensive: the unit run must never see (or launch) an Adams install.
        env: { _ADAMS_LAUNCH_COMMAND: undefined },
    },
    {
        ...common,
        label: "full",
        files: listTestFiles(),
        env: { _ADAMS_LAUNCH_COMMAND: adamsLaunchCommand },
        // @ts-expect-error mocha accepts a single path here; the typings only allow string[].
        mocha: { ...common.mocha, require: path.join(__dirname, "test", "global_fixture.cjs") },
    },
]);
