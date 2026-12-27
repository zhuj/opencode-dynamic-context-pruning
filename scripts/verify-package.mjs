import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const forbiddenTarballPatterns = [
    /^(?:dist|node_modules|tests|scripts|docs|assets|notes|\.github)\//,
    /^(?:package-lock|tsconfig)\.json$/,
    /\.wasm$/i,
]

function verifyPackedFiles(directory, required) {
    const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
        cwd: directory,
        encoding: "utf8",
    })
    // npm versions return either an array or an object keyed by package name.
    const [result] = Object.values(JSON.parse(output))
    assert(Array.isArray(result?.files), "npm pack did not return file metadata")

    const packedPaths = new Set(result.files.map((file) => file.path))
    for (const file of ["package.json", ...required]) {
        assert(packedPaths.has(file), `${result.name} is missing ${file}`)
    }
    for (const file of packedPaths) {
        assert(
            !forbiddenTarballPatterns.some((pattern) => pattern.test(file)),
            `${result.name} contains forbidden path ${file}`,
        )
    }
    console.log(`package contents verified: ${result.name}@${result.version}`)
}

verifyPackedFiles(root, [
    "index.ts",
    "server.js",
    "tui.tsx",
    "lib/config.ts",
    "README.md",
    "LICENSE",
])
verifyPackedFiles(path.join(root, "tests/logger"), [
    "index.ts",
    "server.js",
    "log.ts",
    "v1.ts",
    "v2.ts",
    "capture-utils.mjs",
    "relay.mjs",
    "readable.mjs",
])

const { default: server } = await import("@tarquinen/opencode-dcp/server")
const { default: main } = await import("@tarquinen/opencode-dcp")
const { default: legacyServer } = await import("../server.js")
const { default: tui } = await import("@tarquinen/opencode-dcp/tui")
const { default: logger } = await import("../tests/logger/server.js")
assert.equal(main, server)
assert.equal(legacyServer, server)
for (const plugin of [server, logger]) {
    assert.equal(typeof plugin.server, "function")
    assert.equal(typeof plugin.setup, "function")
}
assert.equal(typeof tui.tui, "function")
assert.equal(typeof tui.setup, "function")
console.log("source entrypoints verified")
