import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { defineComponent, h } from "vue";
import RunList from "./RunList.vue";

const runs = [
  {
    runId: "r1",
    startedAt: Date.now(),
    userName: "Alice",
    scene: "group" as const,
    peerId: 123,
    input: "一条很长但应当被组件正确截断的输入消息",
    eventCount: 8,
  },
];

const VirtualListStub = defineComponent({
  name: "NVirtualList",
  props: { items: { type: Array, default: () => [] } },
  setup(props, { slots }) {
    return () =>
      h(
        "div",
        props.items.flatMap((item) => slots.default?.({ item }) ?? []),
      );
  },
});

function mountRunList(selected = new Set<string>()) {
  return mount(RunList, {
    props: { runs, query: "", activeId: null, selected },
    global: {
      stubs: {
        NVirtualList: VirtualListStub,
        VirtualList: VirtualListStub,
      },
    },
    attachTo: document.body,
  });
}

describe("RunList", () => {
  it("renders a run and emits open and query changes", async () => {
    const wrapper = mountRunList();
    expect(wrapper.text()).toContain("Alice");
    expect(wrapper.text()).toContain("群 123");
    await wrapper.get('[role="button"]').trigger("click");
    expect(wrapper.emitted("open")?.[0]).toEqual(["r1"]);
    await wrapper.get("input").setValue("alice");
    expect(wrapper.emitted("update:query")?.at(-1)).toEqual(["alice"]);
    wrapper.unmount();
  });

  it("shows bulk actions when a run is selected", () => {
    const wrapper = mountRunList(new Set(["r1"]));
    expect(wrapper.text()).toContain("已选 1 条");
    expect(wrapper.text()).toContain("全选当前");
  });
});
