import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Logger } from "../lib/logger"

test("DCP debug logs are private", { skip: process.platform === "win32" }, async (t) => {
    const configHome = mkdtempSync(join(tmpdir(), "dcp-logger-privacy-"))
    const priorConfigHome = process.env.XDG_CONFIG_HOME
    const priorUmask = process.umask(0)
    process.env.XDG_CONFIG_HOME = configHome
    t.after(() => {
        process.umask(priorUmask)
        if (priorConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = priorConfigHome
        rmSync(configHome, { recursive: true, force: true })
    })

    const logRoot = join(configHome, "opencode", "logs", "dcp")
    const disabled = new Logger(false)
    await disabled.info("synthetic debug line")
    await disabled.saveContext("fixture", [])
    assert.equal(existsSync(logRoot), false)

    const enabled = new Logger(true)
    await enabled.info("synthetic debug line")
    await enabled.saveContext("fixture", [])
    const daily = join(logRoot, "daily")
    const context = join(logRoot, "context", "fixture")
    for (const directory of [logRoot, daily, join(logRoot, "context"), context]) {
        assert.equal(statSync(directory).mode & 0o777, 0o700, directory)
    }
    for (const directory of [daily, context]) {
        const files = readdirSync(directory)
        assert.equal(files.length, 1)
        const [file] = files
        assert.ok(file)
        assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600)
    }
})
