#!/usr/bin/env node
// Builds the Open VSX flavour of the extension: the same VSIX as the
// Marketplace build, minus the `ms-python.vscode-pylance` extensionDependency.
//
// Pylance is licensed for Microsoft's VS Code only and is not hosted on
// open-vsx.org, which refuses to publish an extension whose
// extensionDependencies it cannot resolve. The committed package.json keeps
// all three dependencies (product decision); only this build drops Pylance,
// at package time:
//
//   1. refuse to run if package.json has uncommitted changes,
//   2. rewrite package.json without Pylance (CRLF/LF style preserved),
//   3. run `vsce package`,
//   4. restore the original bytes of package.json, always (finally).
//
// Usage:  node scripts/make_openvsx_vsix.js [--pre-release]
// Env:    VSCE  vsce command (default `npx --no-install vsce`); CI pins
//               `npx --yes @vscode/vsce@4.1.1`.
// Output: adams_vscode-openvsx.vsix in the repo root.
//
// If a local run is killed mid-package, recover with:
//   git checkout -- package.json
//
// The package step reruns `vscode:prepublish` (npm ci && npm run bundle-lsp).
// That is expected and harmless.

const fs = require("fs");
const path = require("path");
const { execFileSync, execSync } = require("child_process");

const PYLANCE_ID = "ms-python.vscode-pylance";
const OUTPUT_VSIX = "adams_vscode-openvsx.vsix";

/**
 * Deep copy of a package.json object without Pylance in extensionDependencies.
 * Nothing else changes. The input is not mutated.
 *
 * @param {any} pkg
 * @returns {any}
 */
function openvsx_manifest(pkg) {
    const copy = JSON.parse(JSON.stringify(pkg));
    if (Array.isArray(copy.extensionDependencies)) {
        copy.extensionDependencies = copy.extensionDependencies.filter((/** @type {string} */ d) => d !== PYLANCE_ID);
    }
    return copy;
}

/**
 * True when `git diff --quiet -- <file>` reports no uncommitted change.
 *
 * @param {string} file
 * @returns {boolean}
 */
function git_file_is_clean(file) {
    try {
        execFileSync("git", ["diff", "--quiet", "--", path.basename(file)], {
            cwd: path.dirname(path.resolve(file)),
            stdio: "ignore",
        });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Serialize `manifest` the way `original_text` was formatted: same indent,
 * same line endings, same trailing newline.
 *
 * @param {any} manifest
 * @param {string} original_text
 * @returns {string}
 */
function serialize_like(manifest, original_text) {
    const indent_match = /\n([ \t]+)\S/.exec(original_text);
    const indent = indent_match ? indent_match[1] : 4;
    let text = JSON.stringify(manifest, null, indent);
    if (/\n$/.test(original_text)) {
        text += "\n";
    }
    if (original_text.includes("\r\n")) {
        text = text.replace(/\r?\n/g, "\r\n");
    }
    return text;
}

/**
 * Write the Open VSX manifest to `pkg_path`, call `run_package()`, and always
 * restore the original bytes of `pkg_path`.
 *
 * @param {{pkg_path: string, run_package: () => void, is_clean?: (file: string) => boolean}} options
 *   `is_clean` is injectable for tests; it defaults to a `git diff --quiet` check.
 */
function build_openvsx_vsix({ pkg_path, run_package, is_clean = git_file_is_clean }) {
    const original = fs.readFileSync(pkg_path);
    if (!is_clean(pkg_path)) {
        throw new Error(
            `${pkg_path} has uncommitted changes. Commit or stash them first; ` +
                "this script rewrites the file temporarily and restores it afterwards."
        );
    }
    const original_text = original.toString("utf8");
    const manifest = openvsx_manifest(JSON.parse(original_text));
    fs.writeFileSync(pkg_path, serialize_like(manifest, original_text));
    try {
        run_package();
    } finally {
        fs.writeFileSync(pkg_path, /** @type {Uint8Array} */ (/** @type {unknown} */ (original)));
    }
}

/**
 * @param {string[]} argv process.argv
 * @returns {number} exit code
 */
function main(argv) {
    const flags = argv.slice(2);
    const unknown = flags.filter((/** @type {string} */ f) => f !== "--pre-release");
    if (unknown.length > 0) {
        console.error(`Unknown argument(s): ${unknown.join(" ")}. Usage: make_openvsx_vsix.js [--pre-release]`);
        return 2;
    }
    const repo_root = path.resolve(__dirname, "..");
    const vsce = process.env.VSCE || "npx --no-install vsce";
    const cmd = `${vsce} package ${flags.join(" ")} -o ${OUTPUT_VSIX}`.replace(/\s+/g, " ");
    try {
        build_openvsx_vsix({
            pkg_path: path.join(repo_root, "package.json"),
            // shell: npx is a .cmd on Windows; execFile cannot start it.
            run_package: () => {
                const options = /** @type {any} */ ({ stdio: "inherit", shell: true, cwd: repo_root });
                execSync(cmd, options);
            },
        });
    } catch (e) {
        console.error(`make_openvsx_vsix failed: ${e instanceof Error ? e.message : e}`);
        return 1;
    }
    console.log(`Wrote ${OUTPUT_VSIX} (package.json restored)`);
    return 0;
}

exports.openvsx_manifest = openvsx_manifest;
exports.build_openvsx_vsix = build_openvsx_vsix;
exports.serialize_like = serialize_like;
exports.PYLANCE_ID = PYLANCE_ID;
exports.OUTPUT_VSIX = OUTPUT_VSIX;

if (require.main === module) {
    process.exit(main(process.argv));
}
