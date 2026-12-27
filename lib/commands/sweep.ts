/**
 * DCP Sweep command handler.
 * Prunes tool outputs since the last user message, or the last N tools.
 *
 * Usage:
 *   /dcp sweep        - Prune all tools since the previous user message
 *   /dcp sweep 10     - Prune the last 10 tools
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import { sendIgnoredMessage } from "../ui/notification"
import { formatPrunedItemsList } from "../ui/utils"
import { countToolTokens, getCurrentParams } from "../token-utils"
import { isIgnoredUserMessage } from "../messages/query"
import { buildToolIdList } from "../messages/utils"
import { saveSessionState } from "../state/persistence"
import { isMessageCompacted } from "../state/utils"
import { isToolProtected } from "../protected-patterns"
import { syncToolCache } from "../state/tool-cache"

export interface SweepCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
    workingDirectory: string
}

function findLastUserMessageIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
            return i
        }
    }

    return -1
}

type ToolPart = Extract<WithParts["parts"][number], { type: "tool" }>

function collectToolPartsAfterIndex(
    state: SessionState,
    messages: WithParts[],
    afterIndex: number,
    selectedIds?: ReadonlySet<string>,
): Map<string, ToolPart> {
    const toolParts = new Map<string, ToolPart>()

    for (let i = afterIndex + 1; i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (
                part.type === "tool" &&
                part.callID &&
                part.tool &&
                (!selectedIds || selectedIds.has(part.callID))
            ) {
                toolParts.set(part.callID, part)
            }
        }
    }

    return toolParts
}

function isInputObject(input: unknown): boolean {
    return typeof input === "object" && input !== null && !Array.isArray(input)
}

function classifyToolPart(
    part: ToolPart,
    protectedTools: string[],
    protectedFiles: string[],
): "protected" | "unresolved" | "eligible" {
    const toolState = part.state
    const input = toolState?.input
    const metadata = toolState && "metadata" in toolState ? toolState.metadata : undefined
    if (isToolProtected(part.tool, input, protectedTools, protectedFiles, metadata)) {
        return "protected"
    }
    if (protectedFiles.length > 0 && !isInputObject(input)) {
        return "unresolved"
    }
    if (part.tool === "execute" && (protectedTools.length > 0 || protectedFiles.length > 0)) {
        // One output can contain results from multiple calls. Without the nested calls,
        // a non-matching parent tool name does not establish that the output is safe to sweep.
        const calls: unknown = metadata?.toolCalls
        if (
            !Array.isArray(calls) ||
            calls.some(
                (call: unknown) =>
                    typeof call !== "object" ||
                    call === null ||
                    !("tool" in call) ||
                    typeof call.tool !== "string" ||
                    call.tool.length === 0 ||
                    (protectedFiles.length > 0 &&
                        (!("input" in call) || !isInputObject(call.input))),
            )
        ) {
            return "unresolved"
        }
    }
    return "eligible"
}

function formatNoUserMessage(): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      DCP Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Nothing swept: no user message found.")

    return lines.join("\n")
}

function formatSweepMessage(
    toolCount: number,
    tokensSaved: number,
    mode: "since-user" | "last-n",
    toolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
    skippedProtected = 0,
    skippedUnresolved = 0,
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      DCP Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")

    if (toolCount === 0) {
        if (mode === "since-user") {
            lines.push("No tools found since the previous user message.")
        } else {
            lines.push(`No tools found to sweep.`)
        }
    } else {
        if (mode === "since-user") {
            lines.push(`Swept ${toolCount} tool(s) since the previous user message.`)
        } else {
            lines.push(`Swept the last ${toolCount} tool(s).`)
        }
        lines.push(`Tokens saved: ~${tokensSaved.toLocaleString()}`)
    }
    if (skippedProtected > 0) {
        lines.push(`(${skippedProtected} protected tool(s) skipped)`)
    }
    if (skippedUnresolved > 0) {
        lines.push(`(${skippedUnresolved} tool(s) skipped because protection could not be checked)`)
    }
    if (toolCount > 0) {
        lines.push("")
        const itemLines = formatPrunedItemsList(toolIds, toolMetadata, workingDirectory)
        lines.push(...itemLines)
    }

    return lines.join("\n")
}

export async function handleSweepCommand(ctx: SweepCommandContext): Promise<void> {
    const { client, state, config, logger, sessionId, messages, args, workingDirectory } = ctx

    const params = getCurrentParams(state, messages, logger)
    const protectedTools = config.commands.protectedTools
    const protectedFiles = config.protectedFilePatterns

    syncToolCache(state, config, logger, messages)
    buildToolIdList(state, messages)

    // Parse optional numeric argument
    const numArg = args[0] ? parseInt(args[0], 10) : null
    const isLastNMode = numArg !== null && !isNaN(numArg) && numArg > 0

    let toolIdsToSweep: string[]
    let toolParts: Map<string, ToolPart>
    let mode: "since-user" | "last-n"

    if (isLastNMode) {
        // Mode: Sweep last N tools
        mode = "last-n"
        const startIndex = Math.max(0, state.toolIdList.length - numArg!)
        toolIdsToSweep = state.toolIdList.slice(startIndex)
        toolParts = collectToolPartsAfterIndex(state, messages, -1, new Set(toolIdsToSweep))
        logger.info(`Sweep command: last ${numArg} mode, found ${toolIdsToSweep.length} tools`)
    } else {
        // Mode: Sweep since last user message
        mode = "since-user"
        const lastUserMsgIndex = findLastUserMessageIndex(messages)

        if (lastUserMsgIndex === -1) {
            // No user message found - show message and return
            const message = formatNoUserMessage()
            await sendIgnoredMessage(client, sessionId, message, params, logger)
            logger.info("Sweep command: no user message found")
            return
        } else {
            toolParts = collectToolPartsAfterIndex(state, messages, lastUserMsgIndex)
            toolIdsToSweep = [...toolParts.keys()]
            logger.info(
                `Sweep command: found last user at index ${lastUserMsgIndex}, sweeping ${toolIdsToSweep.length} tools`,
            )
        }
    }

    const newToolIds: string[] = []
    const toolMetadata = new Map<string, ToolParameterEntry>()
    let skippedProtected = 0
    let skippedUnresolved = 0
    let tokensSaved = 0

    for (const id of new Set(toolIdsToSweep)) {
        if (state.prune.tools.has(id)) {
            continue
        }
        const entry = state.toolParameters.get(id)
        const part = toolParts.get(id)
        const protection = part
            ? classifyToolPart(part, protectedTools, protectedFiles)
            : "unresolved"
        // A cached match still counts, but a cached non-match may predate completion metadata.
        const cachedProtected =
            entry &&
            isToolProtected(
                entry.tool,
                entry.parameters,
                protectedTools,
                protectedFiles,
                entry.metadata,
            )
        if (cachedProtected || protection === "protected") {
            skippedProtected++
            logger.debug(`Sweep: skipping protected tool (${id})`)
            continue
        }
        if (protection === "unresolved" || !part) {
            skippedUnresolved++
            logger.debug(`Sweep: could not check protection for tool (${id})`)
            continue
        }

        const tokenCount = entry?.tokenCount ?? countToolTokens(part)
        state.prune.tools.set(id, tokenCount)
        tokensSaved += tokenCount
        newToolIds.push(id)
        if (entry) {
            toolMetadata.set(id, entry)
        }
    }

    if (newToolIds.length === 0) {
        const message = formatSweepMessage(
            0,
            0,
            mode,
            [],
            new Map(),
            workingDirectory,
            skippedProtected,
            skippedUnresolved,
        )
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info("Sweep command: no new tools to sweep", { skippedProtected, skippedUnresolved })
        return
    }

    state.stats.pruneTokenCounter += tokensSaved
    state.stats.totalPruneTokens += state.stats.pruneTokenCounter
    state.stats.pruneTokenCounter = 0

    // Persist state
    saveSessionState(state, logger).catch((err) =>
        logger.error("Failed to persist state after sweep", { error: err.message }),
    )

    const message = formatSweepMessage(
        newToolIds.length,
        tokensSaved,
        mode,
        newToolIds,
        toolMetadata,
        workingDirectory,
        skippedProtected,
        skippedUnresolved,
    )
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Sweep command completed", {
        toolsSwept: newToolIds.length,
        tokensSaved,
        skippedProtected,
        skippedUnresolved,
        mode,
        tools: Array.from(toolMetadata.entries()).map(([id, entry]) => ({
            id,
            tool: entry.tool,
        })),
    })
}
