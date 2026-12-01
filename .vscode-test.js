// .vscode-test.js
const { defineConfig } = require("@vscode/test-cli");
const { getLatestAdamsVersions } = require("./test/utils.js");
const path = require("path");

const adamsLaunchCommand = getLatestAdamsVersions();
if (!adamsLaunchCommand) {
    throw new Error(
        "No Adams install found for the test suite. Set ADAMS_TEST_LAUNCH_COMMAND to an mdi.bat " +
            "(or mdi) path, or set ADAMS_LAUNCH_COMMAND to any release install's launch command.",
    );
}
module.exports = defineConfig({
    files: "test/**/*.test.js",
    workspaceFolder: "test",
    env: {
        _ADAMS_LAUNCH_COMMAND: adamsLaunchCommand,
    },
    label: path.basename(path.dirname(path.dirname(adamsLaunchCommand))),
    mocha: {
        timeout: 300000,
        require: path.join(__dirname, "test", "global_fixture.cjs"),
        fullTrace: true,
    },
});
