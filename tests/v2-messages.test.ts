import assert from "node:assert/strict"
import test from "node:test"
import { Schema } from "effect"
import { CacheHint, CompactionPart, Media, Message, ProviderID } from "@opencode/ai/effect"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { history, project } from "../lib/v2/messages"
import { findLastCompactionTimestamp } from "../lib/state/utils"
import { createSessionState, type CompressionBlock } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import { injectMessageIds, prune, stripHallucinations } from "../lib/messages"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const session = {
    id: "ses_test",
    agent: "build",
    model: { id: "test", providerID: "test" },
} as Parameters<typeof project>[2]
const config = {
    compress: { mode: "range", permission: "allow", protectUserMessages: false },
} as PluginConfig
const logger = new Logger(false)
function transcript(): SessionRequestMessage[] {
    return [
        Message.effort({ effort: "high", previous: "medium" }),
        Message.make({
            id: "msg_user",
            role: "user",
            content: [
                {
                    type: "media",
                    media: new Media.Asset({
                        source: {
                            type: "bytes",
                            data: new Uint8Array([0, 255]),
                            mediaType: "image/png",
                        },
                    }),
                },
                { type: "text", text: "Inspect this", cache: new CacheHint({ type: "ephemeral" }) },
            ],
        }),
        Object.assign(
            Message.make({
                id: "msg_assistant",
                role: "assistant",
                providerMetadata: { test: { response: "resp_original" } },
                content: [
                    {
                        type: "reasoning",
                        text: "Reasoning",
                        encrypted: "signed-reasoning",
                        providerMetadata: { test: { signature: "original" } },
                    },
                    {
                        type: "tool-call",
                        id: "call_one",
                        name: "read",
                        input: { path: "one" },
                        providerMetadata: { test: { itemId: "fc_original" } },
                    },
                    { type: "tool-call", id: "call_two", name: "read", input: { path: "two" } },
                ],
            }),
            { metadata: { host: true } },
        ),
        Message.make({
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_one",
                    name: "read",
                    result: { type: "text", value: "Original output @b9@ @blocked@ [high]" },
                    providerMetadata: { test: { replay: true } },
                },
                {
                    type: "tool-result",
                    id: "call_two",
                    name: "read",
                    result: {
                        type: "content",
                        value: [
                            { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
                        ],
                    },
                },
            ],
        }),
        Message.make({ id: "msg_latest", role: "user", content: "Continue" }),
    ]
}

function entries(messages: SessionRequestMessage[]) {
    return messages
        .filter((message) => message.id)
        .map((message) => ({
            id: message.id,
            type: message.role,
            time: { created: 1 },
            agent: "build",
            model: session.model,
            content: [],
            text: "",
        })) as Parameters<typeof project>[1]
}

test("V2 projection preserves all native content without edits", () => {
    const messages = transcript()
    assert.deepEqual(project(messages, entries(messages), session).restore(), messages)
})

test("V2 removes echoed tags from prose without stripping literal tags from provider tool results", () => {
    const native = transcript()
    native[1] = Message.make({ id: "msg_user", role: "user", content: "Inspect this\n@94@ [high]" })
    const view = project(native, entries(native), session)
    stripHallucinations(view.messages, "compact")
    const restored = view.restore()

    assert.deepEqual(restored[1]?.content, [{ type: "text", text: "Inspect this\n" }])
    assert.equal(restored[3], native[3])
})

test("V2 bookkeeping excludes display-only reports while retaining ordinary synthetic messages", () => {
    const durable = [
        {
            id: "msg_user",
            type: "user",
            text: "Investigate this issue",
            time: { created: 1 },
        },
        ...[
            ["msg_report", { guard_display_only: true }],
            ["msg_false", { guard_display_only: false }],
            ["msg_string", { guard_display_only: "true" }],
            ["msg_other", { another_plugin: true }],
            ["msg_plain", undefined],
        ].map(([id, metadata]) => ({
            id,
            type: "synthetic",
            text: String(id),
            metadata,
            time: { created: 2 },
        })),
    ] as Parameters<typeof history>[0]
    const saved = structuredClone(durable)
    const messages = history(durable, session)

    assert.deepEqual(
        messages.map((message) => message.info.id),
        ["msg_user", "msg_false", "msg_string", "msg_other", "msg_plain"],
    )
    const state = createSessionState("compact")
    assignMessageRefs(state, messages)
    assert.equal(state.messageIds.byRawId.has("msg_report"), false)
    assert.equal(state.messageIds.byRawId.get("msg_false"), "@2@")
    assert.deepEqual(durable, saved, "visible session history must remain unchanged")
})

test("V2 ID injection preserves signatures, media and tool pairing", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()
    assert.deepEqual(restored[0], native[0])
    assert.equal(restored[1]!.content[0], native[1]!.content[0])
    assert.equal(restored[2]!.content[0], native[2]!.content[0])
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.equal(restored[2]!.metadata, native[2]!.metadata)
    assert.deepEqual(
        (restored[2] as { providerMetadata?: unknown }).providerMetadata,
        (native[2] as { providerMetadata?: unknown }).providerMetadata,
    )
    assert.match(JSON.stringify(restored[3]!.content[0]), /@2@/)
    assert.doesNotMatch(JSON.stringify(restored), /dcp-message-id|m0002/)
    assert.ok(!JSON.stringify(native).includes("@2@"), "native input must not be mutated")
})

test("V2 tool pruning replaces only marked results", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.tools.set("call_one", 100)
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.match(JSON.stringify(restored[3]!.content[0]), /Output removed/)
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.deepEqual(restored[2], native[2])
})

test("V2 compression removes the assistant and its ID-less results together", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.deepEqual(restored, [native[0], native[1], native[4]])
})

test("V2 leaves non-durable plugin messages and checkpoint tool results intact", () => {
    const native = transcript()
    const view = project(native, [], session)
    assert.equal(view.messages.length, 0, "unselectable messages must not receive DCP IDs")
    assert.deepEqual(view.restore(), native)
})

test("V2 inserts summaries after native system updates without an ordinary user message", () => {
    const native = transcript().filter((message) => message.role !== "user")
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.activeByAnchorMessageId.set("msg_assistant", 1)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg_assistant",
        summary: "CHECKPOINT_SUMMARY",
    } as CompressionBlock)
    prune(state, logger, config, view.messages, view.summaryBase)
    const restored = view.restore()
    assert.equal(restored.length, 2)
    assert.deepEqual(restored[0], native[0])
    assert.deepEqual(restored[1]?.content, [{ type: "text", text: "CHECKPOINT_SUMMARY" }])
})

test("V2 compression keeps results paired when tool call IDs are reused", () => {
    const call = (input: string) => ({
        type: "tool-call" as const,
        id: "bash:0",
        name: "bash",
        input: { command: input },
    })
    const result = (value: string) =>
        Message.make({
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "bash:0",
                    name: "bash",
                    result: { type: "text", value },
                },
            ],
        })
    const native = [
        Message.make({ id: "msg_user", role: "user", content: "Run both" }),
        Message.make({ id: "msg_first", role: "assistant", content: [call("echo one")] }),
        result("one"),
        Message.make({ id: "msg_second", role: "assistant", content: [call("echo two")] }),
        result("two"),
        Message.make({ id: "msg_latest", role: "user", content: "Continue" }),
    ]
    const view = project(native, entries(native), session)
    const outputs = view.messages.flatMap((message) =>
        message.parts.flatMap((part) =>
            part.type === "tool" ? ["output" in part.state ? part.state.output : undefined] : [],
        ),
    )
    assert.deepEqual(outputs, ["one", "two"])

    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_first", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    assert.deepEqual(view.restore(), [native[0], native[3], native[4], native[5]])
})

test("only completed V2 compaction entries count as native compaction", () => {
    const completed = {
        id: "cmp_one",
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "Completed checkpoint summary",
        time: { created: 5 },
    } as const
    const unfinished: Parameters<typeof history>[0] = [
        {
            id: "cmp_cancelled",
            type: "compaction",
            status: "failed",
            reason: "manual",
            error: { type: "AbortError", message: "Compaction cancelled" },
            time: { created: 6 },
        },
        {
            id: "cmp_running",
            type: "compaction",
            status: "running",
            reason: "auto",
            summary: "Partial summary",
            time: { created: 7 },
        },
        { id: "msg_user", type: "user", text: "Continue", time: { created: 8 } },
    ]

    assert.equal(findLastCompactionTimestamp(history([completed, ...unfinished], session)), 5)
    assert.equal(findLastCompactionTimestamp(history(unfinished, session)), 0)
})

test("V2.3 projection retains live media assets and metadata while injecting message IDs", () => {
    const assets = [
        new Media.Asset({
            source: { type: "bytes", data: new Uint8Array([0, 255]), mediaType: "image/png" },
        }),
        new Media.Asset({ source: { type: "base64", data: "AP8=", mediaType: "image/png" } }),
        new Media.Asset({
            source: {
                type: "url",
                url: "https://example.invalid/image.png",
                mediaType: "image/png",
            },
        }),
        new Media.Asset({
            source: { type: "ref", provider: ProviderID.make("test"), id: "remote_image" },
        }),
    ]
    for (const asset of assets) {
        const metadata = { plugin: "unrelated", guard_display_only: false }
        const native: SessionRequestMessage[] = [
            {
                ...Message.make({
                    id: "media_user",
                    role: "user",
                    content: [
                        {
                            type: "media",
                            media: asset,
                            providerMetadata: { test: { key: "asset" } },
                        },
                        { type: "text", text: "Inspect the attachment" },
                    ],
                }),
                metadata,
            },
        ]
        const view = project(native, entries(native), session)
        const state = createSessionState("compact")
        assignMessageRefs(state, view.messages)
        injectMessageIds(state, config, view.messages, new Map())
        const restored = view.restore()
        const part = restored[0]!.content[0]!

        assert.equal(part.type, "media")
        if (part.type !== "media") throw new Error("Expected media part")
        assert.equal(
            part.media,
            asset,
            "projection must preserve Asset's private state and methods",
        )
        assert.deepEqual(part.media.inline(), asset.inline())
        assert.equal(part, native[0]!.content[0], "native media parts must remain untouched")
        assert.deepEqual(part.native, { test: { key: "asset" } })
        assert.equal(restored[0]!.metadata, metadata)
        assert.match(JSON.stringify(restored[0]!.content.at(-1)), /@1@/)
    }
})

test("V2.3 edits messages containing assets from a separate host SDK instance", async () => {
    const moduleURL = new URL(
        "./media.js?foreign-copy=true",
        import.meta.resolve("@opencode/ai/effect"),
    )
    const { Asset: HostAsset } = await import(moduleURL.href)
    const asset = new HostAsset({
        source: { type: "bytes", data: new Uint8Array([0, 255]), mediaType: "image/png" },
    })
    assert.equal(asset instanceof Media.Asset, false, "fixture must use the host's SDK copy")
    const native: SessionRequestMessage[] = [
        {
            id: "host_media_user",
            role: "user",
            content: [
                { type: "media", media: asset },
                { type: "text", text: "Inspect this host-provided image" },
            ],
            metadata: { host: true },
        },
    ]
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()

    assert.notEqual(restored[0], native[0], "ID injection must exercise message reconstruction")
    const media = restored[0]!.content[0]!
    assert.equal(media, native[0]!.content[0])
    assert.ok(media.type === "media")
    assert.equal(media.media, asset)
    assert.equal(media.media.inline()!.dataUrl, "data:image/png;base64,AP8=")
    assert.equal(restored[0]!.metadata, native[0]!.metadata)
    const text = restored[0]!.content.find((part) => part.type === "text")
    assert.ok(text?.type === "text")
    assert.match(text.text, /Inspect this host-provided image/)
    assert.match(text.text, /@1@/)
})

test("V2.3 preserves encrypted assistant checkpoints outside selectable history", () => {
    const checkpoint = Message.make({
        role: "assistant",
        content: [
            CompactionPart.make({
                provider: ProviderID.make("test"),
                encrypted: "opaque-checkpoint",
            }),
        ],
        providerMetadata: { test: { checkpoint: "provider_state" } },
    })
    const view = project([checkpoint], [], session)
    assert.deepEqual(view.messages, [])
    const restored = view.restore()[0]!
    assert.equal(restored, checkpoint)
})

test("V2.3 edited messages round-trip through the role-specific SDK JSON codec", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    state.prune.tools.set("call_one", 100)
    prune(state, logger, config, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()
    const codec = Schema.toCodecJson(Message)

    assert.notEqual(restored[1], native[1], "ID injection must exercise an edited user message")
    assert.notEqual(restored[3], native[3], "pruning must exercise an edited tool result")
    for (const message of restored) {
        const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(message))
        assert.equal(decoded.role, message.role)
        assert.deepEqual(
            JSON.parse(JSON.stringify(decoded.content)),
            JSON.parse(JSON.stringify(message.content)),
        )
    }
})
