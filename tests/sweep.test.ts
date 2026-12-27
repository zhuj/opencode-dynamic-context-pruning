import assert from "node:assert/strict"
import test from "node:test"
import { handleSweepCommand } from "../lib/commands/sweep"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { prune } from "../lib/messages/prune"
import { createSessionState, type WithParts } from "../lib/state"

function tool(
    callID: string,
    name: string,
    input: Record<string, unknown> | undefined,
    metadata: Record<string, unknown> = {},
) {
    return {
        type: "tool" as const,
        callID,
        tool: name,
        state: { status: "completed" as const, input, metadata, output: `output for ${callID}` },
    }
}

for (const mode of ["since-user", "last-n"] as const) {
    for (const cached of [true, false]) {
        test(`sweep ${mode} preserves protected and unresolved output on cache ${cached ? "hits" : "misses"}`, async () => {
            const logger = new Logger(false)
            const state = createSessionState()
            state.currentTurn = 1
            const config = {
                commands: { enabled: true, protectedTools: ["skill"] },
                protectedFilePatterns: ["**/protected.txt"],
                turnProtection: { enabled: !cached, turns: 4 },
            } as PluginConfig
            const protectedParts = [
                tool("name", "skill", { name: "fixture" }),
                tool("v1-file", "read", { filePath: "/project/protected.txt" }),
                tool(
                    "v2-file",
                    "execute",
                    { code: "fixture" },
                    {
                        toolCalls: [{ tool: "read", input: { path: "/project/protected.txt" } }],
                    },
                ),
                tool(
                    "v2-name",
                    "execute",
                    { code: "fixture" },
                    {
                        toolCalls: [{ tool: "skill", input: { name: "fixture" } }],
                    },
                ),
            ]
            const unresolvedParts = [
                tool("missing-input", "read", undefined),
                tool("missing-nested-calls", "execute", { code: "fixture" }),
                tool(
                    "missing-nested-input",
                    "execute",
                    { code: "fixture" },
                    {
                        toolCalls: [{ tool: "read" }],
                    },
                ),
            ]
            const eligibleParts = [
                tool("plain", "read", { filePath: "/project/public.txt" }),
                tool(
                    "v2-plain",
                    "execute",
                    { code: "fixture" },
                    {
                        toolCalls: [{ tool: "read", input: { path: "/project/public.txt" } }],
                    },
                ),
            ]
            const outsideSelection = tool("earlier", "read", { filePath: "/project/earlier.txt" })
            const selected = [...protectedParts, ...unresolvedParts, ...eligibleParts]
            const messages = [
                { info: { id: "earlier-message", role: "assistant" }, parts: [outsideSelection] },
                {
                    info: {
                        id: "user",
                        role: "user",
                        model: { providerID: "mock", modelID: "mock" },
                    },
                    parts: [{ type: "text", text: "use the fixture" }],
                },
                {
                    info: { id: "assistant", role: "assistant" },
                    parts: [{ type: "step-start" }, ...selected],
                },
            ] as unknown as WithParts[]
            const reports: string[] = []
            const client = {
                session: {
                    prompt: async ({ body }: { body: { parts: Array<{ text: string }> } }) => {
                        reports.push(...body.parts.map((part) => part.text))
                    },
                },
            }

            if (cached) {
                // The call was cached before Code Mode recorded its nested calls.
                state.toolParameters.set("v2-name", {
                    tool: "execute",
                    parameters: { code: "fixture" },
                    status: "running",
                    turn: 1,
                })
            }

            await handleSweepCommand({
                client,
                state,
                config,
                logger,
                sessionId: "fixture",
                messages,
                args: mode === "last-n" ? [String(selected.length)] : [],
                workingDirectory: "/project",
            })

            assert.equal(state.toolParameters.has("v2-file"), cached)
            assert.deepEqual([...state.prune.tools.keys()], ["plain", "v2-plain"])
            assert.ok(state.stats.totalPruneTokens > 0)
            assert.equal(
                state.stats.totalPruneTokens,
                [...state.prune.tools.values()].reduce((total, count) => total + count, 0),
            )
            assert.equal(reports.length, 1)
            assert.match(reports.join(""), /Swept (?:the last )?2 tool\(s\)/)
            assert.match(reports.join(""), /4 protected tool\(s\) skipped/)
            assert.match(
                reports.join(""),
                /3 tool\(s\) skipped because protection could not be checked/,
            )

            prune(state, logger, config, messages)
            for (const part of [outsideSelection, ...protectedParts, ...unresolvedParts]) {
                assert.equal(part.state.output, `output for ${part.callID}`)
            }
            for (const part of eligibleParts) {
                assert.match(part.state.output, /^\[Output removed to save context/)
            }
        })
    }
}
