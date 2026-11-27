import type { Plugin } from "@opencode/plugin"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"

type DisplayMessage = Pick<SessionRequestMessage, "metadata">

export function isDisplayOnlyMessage(message: DisplayMessage): boolean {
    return message.metadata?.guard_display_only === true
}

export function filterDisplayOnlyMessages(
    messages: SessionRequestMessage[],
): SessionRequestMessage[] {
    return messages.filter((message) => !isDisplayOnlyMessage(message))
}

export async function sendDisplayOnlyMessage(
    ctx: Plugin.Context,
    sessionID: string,
    text: string,
): Promise<void> {
    await ctx.session.synthetic({
        sessionID,
        // V2 renders description. Raw synthetic text can be copied into a
        // compaction checkpoint before hooks run, losing the original metadata.
        // Keep the report exclusively in the display field to prevent that leak.
        text: "",
        description: text,
        metadata: { guard_display_only: true },
        resume: false,
    })
}
