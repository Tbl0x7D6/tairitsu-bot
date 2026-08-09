import { mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { describe, expect, it } from "vitest";
import type { ObsEvent, ObsRun } from "../../api/contracts.js";
import { buildNavNodes } from "../../domain/runs.js";
import RunDetail from "./RunDetail.vue";

const base = { runId: "run-detail", ts: Date.UTC(2026, 6, 27), seq: 0 };
const events: ObsEvent[] = [
  {
    ...base,
    seq: 1,
    type: "run.start",
    scene: "group",
    peerId: 100,
    senderId: 200,
    userName: "Alice",
    input: "hello",
    prompt: "assembled prompt",
  },
  {
    ...base,
    seq: 2,
    type: "memory.inject",
    senderId: 200,
    senderName: "Alice",
    sessionKey: "group:100",
    sessionItems: [],
    people: [
      {
        senderId: 200,
        senderName: "Alice",
        items: [
          {
            id: 1,
            ownerType: "person",
            ownerKey: "qq:200",
            content: "likes Vue",
            sourceSessionKey: "group:100",
            sourceMessageSeq: 1,
            visibilitySessionKey: "group:100",
            pinned: false,
            createdAt: Date.UTC(2026, 6, 20),
            updatedAt: Date.UTC(2026, 6, 20),
          },
        ],
      },
    ],
    section: "memory source",
  },
  {
    ...base,
    seq: 3,
    type: "llm.request",
    step: 1,
    callIndex: 1,
    provider: "openai.chat",
    model: "test-model",
    messages: [{ role: "user", content: "hello" }],
  },
  { ...base, seq: 4, type: "llm.reasoning", step: 1, delta: "think" },
  {
    ...base,
    seq: 5,
    type: "tool.call",
    step: 1,
    toolName: "get_recent_messages",
    callId: "call-1",
    input: { limit: 10 },
  },
  {
    ...base,
    seq: 6,
    type: "tool.result",
    step: 1,
    toolName: "get_recent_messages",
    callId: "call-1",
    ok: true,
    output: ["message"],
    durationMs: 5,
  },
  { ...base, seq: 7, type: "llm.text", step: 1, delta: "draft" },
  {
    ...base,
    seq: 8,
    type: "llm.usage",
    step: 1,
    inputTokens: 20,
    outputTokens: 5,
  },
  { ...base, seq: 9, type: "agent.step", step: 1, finishReason: "stop" },
  {
    ...base,
    seq: 10,
    type: "tone.start",
    model: "tone-model",
    draft: "draft",
    temperature: 0.3,
  },
  {
    ...base,
    seq: 11,
    type: "tone.finish",
    ok: true,
    text: "polished",
    segments: ["polished"],
    sent: 1,
    degraded: false,
    durationMs: 12,
  },
  {
    ...base,
    seq: 12,
    type: "reply.forward",
    segments: 1,
    title: "answer",
    totalChars: 8,
    ok: true,
  },
  {
    ...base,
    seq: 13,
    type: "reply.send",
    index: 0,
    text: "polished",
    ok: true,
  },
  { ...base, seq: 14, type: "sandbox", action: "exec", detail: "pwd" },
];

const run: ObsRun = {
  runId: "run-detail",
  startedAt: base.ts,
  scene: "group",
  peerId: 100,
  senderId: 200,
  userName: "Alice",
  input: "hello",
  prompt: "assembled prompt",
  reply: "polished",
  events,
};

const DataTableStub = defineComponent({
  name: "NDataTable",
  props: { data: { type: Array, default: () => [] } },
  setup(props) {
    return () =>
      h(
        "div",
        { "data-test": "events" },
        props.data.map((row) => (row as ObsEvent).type).join(","),
      );
  },
});

const CodeStub = defineComponent({
  name: "NCode",
  props: { code: { type: String, default: "" } },
  setup(props) {
    return () => h("pre", props.code);
  },
});

describe("RunDetail", () => {
  it("renders context, step, tone, reply and raw-event nodes", async () => {
    const nodes = buildNavNodes(run);
    const wrapper = mount(RunDetail, {
      props: {
        detail: { status: "ready", run, error: null },
        node: nodes.find((node) => node.kind === "context")!,
      },
      global: {
        stubs: {
          NCode: CodeStub,
          Code: CodeStub,
          NDataTable: DataTableStub,
          DataTable: DataTableStub,
        },
      },
      attachTo: document.body,
    });

    expect(wrapper.text()).toContain("触发消息");
    expect(wrapper.text()).toContain("likes Vue");
    expect(wrapper.text()).toContain("组装后的用户 Prompt");

    await wrapper.setProps({
      node: nodes.find((node) => node.kind === "step")!,
    });
    expect(wrapper.text()).toContain("test-model");
    expect(wrapper.text()).toContain("get_recent_messages");
    expect(wrapper.text()).toContain("工具数");

    await wrapper.setProps({
      node: nodes.find((node) => node.kind === "tone")!,
    });
    expect(wrapper.text()).toContain("tone-model");
    expect(wrapper.text()).toContain("润色结果");

    await wrapper.setProps({
      node: nodes.find((node) => node.kind === "reply")!,
    });
    expect(wrapper.text()).toContain("合并转发");
    expect(wrapper.text()).toContain("polished");

    await wrapper.setProps({
      node: nodes.find((node) => node.kind === "events")!,
    });
    expect(wrapper.get('[data-test="events"]').text()).toContain("sandbox");
    wrapper.unmount();
  });
});
