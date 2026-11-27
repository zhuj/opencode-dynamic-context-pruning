import type { Plugin } from "@opencode/plugin/tui"
import type { Theme } from "../tui/types"

export function panelTheme(source: Plugin.Context["theme"]): Theme {
    const theme = source.surface("dialog")
    return {
        primary: theme.text.action.primary.base,
        accent: theme.text.action.secondary.base,
        text: theme.text.base,
        textMuted: theme.text.muted,
        background: theme.background.base,
        backgroundElement: theme.background.raised.base,
        borderSubtle: theme.border.base,
        selectedListItemText: theme.background.base,
        success: theme.text.feedback.success.base,
        warning: theme.text.feedback.warning.base,
        error: theme.text.feedback.error.base,
    }
}
