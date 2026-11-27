import assert from "node:assert/strict"
import { after, test, type TestContext } from "node:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"

// Set these before importing the plugin: configuration and persistence resolve
// their base directories at module initialization.
const testDirectory = mkdtempSync(join(tmpdir(), "dcp-v2-notifications-"))
const environment = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
}
process.env.XDG_CONFIG_HOME = join(testDirectory, "config")
process.env.XDG_DATA_HOME = join(testDirectory, "data")
delete process.env.OPENCODE_CONFIG_DIR
const { setup } = await import("../lib/v2/index")
after(() => {
    for (const [name, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    }
    rmSync(testDirectory, { recursive: true, force: true })
})

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type HookKind = "context" | "compaction"
type HookEvent = {
    sessionID: string
    agent: string
    model: { providerID: string; id: string }
    system: Array<{ type: "text"; text: string }>
    messages: SessionRequestMessage[]
    tools: Record<string, unknown>
    options: Record<string, unknown>
}

function native(
    id: string,
    text: string,
    metadata?: Record<string, unknown>,
): SessionRequestMessage {
    const message = Message.make({ id, role: "user", content: text })
    return metadata === undefined ? message : Object.assign(message, { metadata })
}

function durable(id: string, text: string, metadata?: Record<string, unknown>): History[number] {
    return { id, type: "synthetic", text, metadata, time: { created: 4 } } as History[number]
}

async function harness(t: TestContext, config: Record<string, unknown> = {}) {
    const directory = mkdtempSync(join(testDirectory, "project-"))
    mkdirSync(join(directory, ".opencode"))
    const hooks = new Map<HookKind, Array<(event: HookEvent) => Promise<void>>>()
    const commands = new Map<string, any>()
    const tools = new Map<string, any>()
    const sessions = new Map<string, any>()
    const histories = new Map<string, History>()
    const historyReads: string[] = []
    const synthetic: SyntheticInput[] = []
    const prompts: unknown[] = []
    let historyAvailable = true
    let release: (() => void) | undefined
    let nextSession = 0
    const model = { id: "test", providerID: "test" }
    const ctx = {
        location: { directory },
        session: {
            get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
            context: async ({ sessionID }: { sessionID: string }) => {
                historyReads.push(sessionID)
                assert.ok(historyAvailable, "request filtering must not need a history lookup")
                return histories.get(sessionID) ?? []
            },
            synthetic: async (input: SyntheticInput) => {
                synthetic.push(input)
                const entry = {
                    ...durable(`report_${synthetic.length}`, input.text, input.metadata),
                    description: input.description,
                } as History[number]
                histories.get(input.sessionID)!.push(entry)
                return entry
            },
            prompt: async (input: unknown) => {
                prompts.push(input)
            },
            hook: async (kind: HookKind, hook: (event: HookEvent) => Promise<void>) => {
                hooks.set(kind, [...(hooks.get(kind) ?? []), hook])
            },
        },
        agent: { get: async () => ({ data: { permissions: [] } }) },
        model: {
            transform: async (transform: (editor: any) => void) =>
                transform({ list: () => [{ ...model, limit: { context: 200000 } }] }),
        },
        tool: {
            transform: async (transform: (editor: any) => void) =>
                transform({ add: (tool: any) => tools.set(tool.name, tool) }),
        },
        command: {
            transform: async (transform: (editor: any) => void) =>
                transform({ add: (command: any) => commands.set(command.name, command) }),
        },
        rpc: { register: async () => {} },
    } as unknown as Plugin.Context

    async function restart(override: Record<string, unknown> = {}) {
        release?.()
        hooks.clear()
        commands.clear()
        tools.clear()
        writeFileSync(
            join(directory, ".opencode", "dcp.json"),
            JSON.stringify({
                debug: false,
                autoUpdate: false,
                pruneNotification: "detailed",
                compress: { mode: "message", permission: "allow", showCompression: true },
                ...config,
                ...override,
            }),
        )
        release = await setup(ctx)
    }
    t.after(() => release?.())
    await restart()

    function session(parentID?: string) {
        const sessionID = `${directory.split("/").at(-1)}_${++nextSession}`
        sessions.set(sessionID, { id: sessionID, agent: "build", model, parentID })
        histories.set(sessionID, [
            {
                id: "user_start",
                type: "user",
                text: "Investigate the original issue",
                time: { created: 1 },
            },
            {
                id: "assistant_notes",
                type: "assistant",
                agent: "build",
                model,
                content: [{ type: "text", text: "The completed investigation found stale notes." }],
                time: { created: 2 },
            },
            {
                id: "user_latest",
                type: "user",
                text: "Continue with the next task",
                time: { created: 3 },
            },
        ] as History)
        return sessionID
    }

    return {
        hooks,
        histories,
        historyReads,
        synthetic,
        prompts,
        session,
        restart,
        blockHistoryReads() {
            historyAvailable = false
        },
        async command(sessionID: string, text = "help") {
            await commands.get("dcp").execute({ sessionID, prompt: { text }, delivery: "queue" })
        },
        async compress(
            sessionID: string,
            summary = "The earlier investigation is complete.",
            topic = "Completed investigation",
        ) {
            return tools.get("compress").execute(
                {
                    topic,
                    content: [{ messageId: "@2@", topic: "Old notes", summary }],
                },
                {
                    sessionID,
                    messageID: "compress_message",
                    id: "compress_call",
                    agent: "build",
                    progress: async () => {},
                },
            )
        },
        async request(kind: HookKind, sessionID: string, messages: SessionRequestMessage[]) {
            const event: HookEvent = {
                sessionID,
                agent: "build",
                model,
                system: [{ type: "text", text: "You are a helpful coding assistant." }],
                messages,
                tools: { compress: {} },
                options: {},
            }
            assert.ok(hooks.has(kind), `${kind} hook must be registered`)
            for (const hook of hooks.get(kind)!) await hook(event)
            return event
        },
    }
}

test("V2 command reports are persisted in their conversation without resuming the model", async (t) => {
    const host = await harness(t)
    const first = host.session()
    const second = host.session()
    await Promise.all([host.command(first, "help"), host.command(second, "context")])

    assert.equal(host.synthetic.length, 2)
    for (const [sessionID, expected] of [
        [first, /DCP Commands/],
        [second, /DCP Context/],
    ] as const) {
        const note = host.synthetic.find((entry) => entry.sessionID === sessionID)
        assert.ok(note)
        assert.match(note.description!, expected)
        assert.equal(note.text, "", "report text must stay out of model-facing checkpoint tails")
        assert.deepEqual(note.metadata, { guard_display_only: true })
        assert.equal(note.resume, false)
    }
    assert.deepEqual(host.prompts, [], "display reports must not submit a user/model prompt")
})

for (const kind of ["context", "compaction"] as const) {
    for (const subagent of [false, true]) {
        test(`V2 ${kind} removes only flagged reports${subagent ? " before subagent bypass" : ""}`, async (t) => {
            const host = await harness(t)
            const sessionID = host.session(subagent ? "parent_session" : undefined)
            const stored = host.histories.get(sessionID)!
            stored.push(
                durable("persisted_report", "HIDDEN_PERSISTED", { guard_display_only: true }),
            )
            const saved = structuredClone(stored)
            const keep = [
                native("false_flag", "Keep false", { guard_display_only: false }),
                native("string_flag", "Keep string", { guard_display_only: "true" }),
                native("other_flag", "Keep other plugin", { another_plugin: true }),
                native("plain", "Keep regular synthetic"),
                Message.make({
                    id: "ordinary_tool_call",
                    role: "assistant",
                    content: [
                        { type: "tool-call", id: "call_read", name: "read", input: { path: "a" } },
                    ],
                }),
                Message.make({
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_read",
                            name: "read",
                            result: { type: "text", value: "Keep paired tool result" },
                        },
                    ],
                }),
            ]
            const event = await host.request(kind, sessionID, [
                ...keep,
                native("direct_report", "HIDDEN_DIRECT", { guard_display_only: true }),
                native("persisted_report", "HIDDEN_PERSISTED", { guard_display_only: true }),
            ])

            assert.deepEqual(event.messages, keep)
            assert.deepEqual(
                stored,
                saved,
                "filtering must not delete visible conversation history",
            )
            if (subagent) assert.equal("compress" in event.tools, false)
        })
    }

    test(`V2.3 ${kind} filters saved metadata after restart without reading history`, async (t) => {
        const host = await harness(t)
        const sessionID = host.session()
        await host.command(sessionID)
        const note = host.histories.get(sessionID)!.at(-1)!
        await host.restart({ enabled: false })
        const readsBefore = host.historyReads.length
        host.blockHistoryReads()
        const normal = native("normal", "Continue normally")
        const event = await host.request(kind, sessionID, [
            normal,
            native(note.id, "SAVED_REPORT_WITH_REQUEST_METADATA", note.metadata),
            native("flagged", "FLAGGED_REPORT", { guard_display_only: true }),
        ])

        assert.deepEqual(event.messages, [normal])
        const unflagged = native(note.id, "Keep an unflagged message even if a stored ID matches")
        const control = await host.request(kind, sessionID, [normal, unflagged])
        assert.deepEqual(control.messages, [normal, unflagged])
        assert.equal(
            host.historyReads.length,
            readsBefore,
            "metadata-only filtering must work without loading stored session history",
        )
        assert.ok(host.histories.get(sessionID)!.some((entry) => entry.id === note.id))
        assert.equal(host.synthetic.length, 1, "filtering must not create replacement reports")
    })
}

test("V2 compression maps the toast preference to an untruncated conversation report", async (t) => {
    const host = await harness(t, { pruneNotificationType: "toast" })
    const sessionID = host.session()
    const summary = Array.from({ length: 20 }, (_, index) => `Preserve detail ${index + 1}.`).join(
        "\n",
    )
    await host.compress(sessionID, summary)

    assert.equal(host.synthetic.length, 1)
    const note = host.synthetic[0]!
    assert.equal(note.sessionID, sessionID)
    assert.match(note.description!, /Compression #1/)
    assert.ok(
        note.description!.includes(summary),
        "conversation reports must not use toast truncation",
    )
    assert.equal(note.text, "")
    assert.deepEqual(note.metadata, { guard_display_only: true })
    assert.equal(note.resume, false)
    assert.deepEqual(host.prompts, [])
})

test("V2 concurrent compression reports appear only in their owning session conversations", async (t) => {
    // There is deliberately no TUI/toast API on this host. Even a saved toast
    // preference must deliver each completion through that session's synthetic API.
    const host = await harness(t, { pruneNotificationType: "toast" })
    const first = {
        sessionID: host.session(),
        topic: "Alpha session investigation",
        summary: "ALPHA_SESSION_ONLY: the first session's investigation is complete.",
    }
    const second = {
        sessionID: host.session(),
        topic: "Beta session investigation",
        summary: "BETA_SESSION_ONLY: the second session's investigation is complete.",
    }
    await Promise.all([
        host.compress(first.sessionID, first.summary, first.topic),
        host.compress(second.sessionID, second.summary, second.topic),
    ])

    assert.equal(host.synthetic.length, 2)
    for (const [own, other] of [
        [first, second],
        [second, first],
    ]) {
        const calls = host.synthetic.filter((note) => note.sessionID === own.sessionID)
        assert.equal(calls.length, 1, "one compression report must go to each owning session")
        const note = calls[0]!
        assert.ok(note.description!.includes(own.topic))
        assert.ok(note.description!.includes(own.summary))
        assert.ok(!note.description!.includes(other.topic))
        assert.ok(!note.description!.includes(other.summary))
        assert.equal(note.text, "")
        assert.equal(note.resume, false)

        const saved = host.histories
            .get(own.sessionID)!
            .filter((entry) => entry.metadata?.guard_display_only === true)
        assert.equal(saved.length, 1)
        assert.equal((saved[0] as { description: string }).description, note.description)
    }
    assert.deepEqual(host.prompts, [], "notification delivery must not resume either session")
})

test("V2 notification off suppresses automatic reports but keeps requested command output", async (t) => {
    const host = await harness(t, { pruneNotification: "off", pruneNotificationType: "toast" })
    const sessionID = host.session()
    await host.compress(sessionID)
    assert.deepEqual(host.synthetic, [])

    await host.command(sessionID)
    assert.equal(host.synthetic.length, 1)
    assert.match(host.synthetic[0]!.description!, /DCP Commands/)
    assert.deepEqual(host.prompts, [])
})
