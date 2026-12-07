#!/usr/bin/env node
// Checks that every extensionDependency of a VSIX can be resolved on
// open-vsx.org, which refuses to publish an extension with an unresolvable
// dependency (the 2.7.0 publish failed with
// `Cannot resolve dependency: ms-python.vscode-pylance`).
//
// Usage: node scripts/check_openvsx_deps.js <openvsx.vsix> [<marketplace.vsix>] [--warn-on-network-error]
//
//   - GET https://open-vsx.org/api/<ns>/<name> per dependency of the first VSIX:
//     200 = present, 404 = missing (fails, names the dependency).
//   - Network errors, 5xx and any other status are retried 3 times with
//     backoff. If still unresolved the script exits 1, or with
//     --warn-on-network-error emits ::warning:: and exits 0. A 404 always fails.
//   - With a second VSIX, both must have the same version and the same
//     Microsoft.VisualStudio.Code.PreRelease property.
//
// Reads the VSIX contents with `unzip -p` (git-bash locally, GitHub runners).

const { execFileSync } = require("child_process");

const OPEN_VSX_API = "https://open-vsx.org/api";
const RETRIES = 3;
const BACKOFF_MS = 1000;

/**
 * @param {any} pkg parsed extension/package.json
 * @returns {string[]}
 */
function dependencies_from_manifest(pkg) {
    const deps = pkg && pkg.extensionDependencies;
    return Array.isArray(deps) ? deps.map(String) : [];
}

/**
 * True if extension.vsixmanifest marks the VSIX as a pre-release. A missing
 * property counts as false.
 *
 * @param {string} vsixmanifest
 * @returns {boolean}
 */
function is_prerelease(vsixmanifest) {
    const props = vsixmanifest.match(/<Property\b[^>]*>/g) || [];
    for (const p of props) {
        if (/\bId\s*=\s*"Microsoft\.VisualStudio\.Code\.PreRelease"/.test(p)) {
            const value = /\bValue\s*=\s*"([^"]*)"/.exec(p);
            return !!value && value[1].trim().toLowerCase() === "true";
        }
    }
    return false;
}

/**
 * @param {number} status HTTP status
 * @returns {"present" | "missing" | "retry"}
 */
function classify_status(status) {
    if (status === 200) {
        return "present";
    }
    if (status === 404) {
        return "missing";
    }
    return "retry";
}

/**
 * Real fetcher: resolves with the HTTP status, rejects on network error.
 *
 * @param {string} url
 * @returns {Promise<number>}
 */
async function fetch_status(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Accept: "application/json" } });
    return res.status;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function real_sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve one dependency against Open VSX.
 *
 * @param {string} dep `<namespace>.<name>`
 * @param {{fetcher?: (url: string) => Promise<number>, sleep?: (ms: number) => Promise<void>, retries?: number, backoff_ms?: number}} [options]
 * @returns {Promise<{dep: string, state: "present" | "missing" | "unreachable", detail: string}>}
 */
async function check_dependency(dep, { fetcher = fetch_status, sleep = real_sleep, retries = RETRIES, backoff_ms = BACKOFF_MS } = {}) {
    const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(dep);
    if (!m) {
        return { dep, state: "unreachable", detail: `not a <namespace>.<name> extension id` };
    }
    const url = `${OPEN_VSX_API}/${m[1]}/${m[2]}`;
    let detail = "";
    for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0) {
            await sleep(backoff_ms * 2 ** (attempt - 1));
        }
        try {
            const status = await fetcher(url);
            const verdict = classify_status(status);
            if (verdict !== "retry") {
                return { dep, state: verdict, detail: `HTTP ${status} ${url}` };
            }
            detail = `HTTP ${status} ${url}`;
        } catch (e) {
            detail = `${e instanceof Error ? e.message : e} ${url}`;
        }
    }
    return { dep, state: "unreachable", detail: `${detail} (after ${retries} retries)` };
}

/**
 * @param {string} vsix
 * @param {string} entry path inside the zip
 * @returns {string}
 */
function read_vsix_entry(vsix, entry) {
    return execFileSync("unzip", ["-p", vsix, entry], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/**
 * @param {string} vsix
 * @returns {{version: string, dependencies: string[], prerelease: boolean}}
 */
function read_vsix_info(vsix) {
    const pkg = JSON.parse(read_vsix_entry(vsix, "extension/package.json"));
    const prerelease = is_prerelease(read_vsix_entry(vsix, "extension.vsixmanifest"));
    return { version: pkg.version, dependencies: dependencies_from_manifest(pkg), prerelease };
}

/**
 * @param {string[]} argv process.argv
 * @param {{fetcher?: typeof fetch_status, sleep?: typeof real_sleep, read_info?: typeof read_vsix_info, log?: (line: string) => void, error?: (line: string) => void}} [injected]
 * @returns {Promise<number>} exit code
 */
async function main(
    argv,
    { fetcher = fetch_status, sleep = real_sleep, read_info = read_vsix_info, log = console.log, error = console.error } = {}
) {
    const args = argv.slice(2);
    const warn_on_network_error = args.includes("--warn-on-network-error");
    const files = args.filter((a) => !a.startsWith("--"));
    const unknown = args.filter((a) => a.startsWith("--") && a !== "--warn-on-network-error");
    if (unknown.length > 0 || files.length < 1 || files.length > 2) {
        error("Usage: check_openvsx_deps.js <openvsx.vsix> [<marketplace.vsix>] [--warn-on-network-error]");
        return 2;
    }

    let failed = false;
    const openvsx = read_info(files[0]);
    log(`${files[0]}: version ${openvsx.version}, pre-release ${openvsx.prerelease}, extensionDependencies [${openvsx.dependencies.join(", ")}]`);

    if (files[1]) {
        const marketplace = read_info(files[1]);
        log(`${files[1]}: version ${marketplace.version}, pre-release ${marketplace.prerelease}`);
        if (openvsx.version !== marketplace.version) {
            error(`::error::Version mismatch: ${files[0]} is ${openvsx.version}, ${files[1]} is ${marketplace.version}`);
            failed = true;
        }
        if (openvsx.prerelease !== marketplace.prerelease) {
            error(
                `::error::Pre-release flag mismatch: ${files[0]} is ${openvsx.prerelease}, ${files[1]} is ${marketplace.prerelease}`
            );
            failed = true;
        }
    }

    const results = [];
    for (const dep of openvsx.dependencies) {
        results.push(await check_dependency(dep, { fetcher, sleep }));
    }
    for (const r of results) {
        if (r.state === "present") {
            log(`ok: ${r.dep} is on Open VSX (${r.detail})`);
        } else if (r.state === "missing") {
            error(`::error::Open VSX cannot resolve extension dependency ${r.dep} (${r.detail}). Publishing would fail.`);
            failed = true;
        } else if (warn_on_network_error) {
            log(`::warning::Could not check ${r.dep} on Open VSX: ${r.detail}`);
        } else {
            error(`::error::Could not check ${r.dep} on Open VSX: ${r.detail}`);
            failed = true;
        }
    }
    return failed ? 1 : 0;
}

exports.dependencies_from_manifest = dependencies_from_manifest;
exports.is_prerelease = is_prerelease;
exports.classify_status = classify_status;
exports.check_dependency = check_dependency;
exports.read_vsix_info = read_vsix_info;
exports.main = main;

if (require.main === module) {
    main(process.argv).then(
        (code) => process.exit(code),
        (e) => {
            console.error(`check_openvsx_deps failed: ${e instanceof Error ? e.message : e}`);
            process.exit(1);
        }
    );
}
