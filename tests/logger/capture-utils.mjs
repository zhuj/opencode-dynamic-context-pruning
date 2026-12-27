// @ts-check
import { homedir } from "node:os"
import { join } from "node:path"

export const defaultDirectory = () =>
    process.env.REQUEST_LOG_DIR ||
    join(
        process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "opencode",
        "logs",
        "request-logger",
    )

/** @param {string} text @returns {unknown} */
export function decode(text) {
    try {
        return JSON.parse(text)
    } catch {
        return text
    }
}
