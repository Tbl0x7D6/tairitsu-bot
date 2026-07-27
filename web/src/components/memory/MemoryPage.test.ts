import { flushPromises, mount } from "@vue/test-utils";
import { NDialogProvider, NMessageProvider } from "naive-ui";
import { defineComponent, h } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../api/http.js";
import MemoryPage from "./MemoryPage.vue";

const api = vi.hoisted(() => ({
  listReflections: vi.fn(),
  listGroups: vi.fn(),
  reflection: vi.fn(),
  group: vi.fn(),
  updateReflection: vi.fn(),
  updateGroup: vi.fn(),
  deleteReflection: vi.fn(),
  deleteGroup: vi.fn(),
}));

vi.mock("../../api/memory.js", () => ({ createMemoryApi: () => api }));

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

const Harness = defineComponent({
  setup() {
    return () =>
      h(NMessageProvider, null, {
        default: () =>
          h(NDialogProvider, null, {
            default: () => h(MemoryPage),
          }),
      });
  },
});

describe("MemoryPage", () => {
  beforeEach(() => {
    api.listReflections.mockResolvedValue([
      {
        key: "100_200",
        kind: "person",
        scope: "per_session",
        senderId: 200,
        peerId: 100,
        scene: "group",
        updatedAt: Date.UTC(2026, 6, 27),
        factCount: 1,
      },
    ]);
    api.listGroups.mockResolvedValue([]);
    api.reflection.mockResolvedValue({
      facts: [{ text: "old fact", ts: Date.UTC(2026, 6, 20) }],
    });
    api.updateReflection.mockResolvedValue({ ok: true });
    api.deleteReflection.mockResolvedValue({ deleted: true });
  });

  it("confirms unsaved navigation, saves UTC facts and deletes an entry", async () => {
    const wrapper = mount(Harness, {
      global: {
        stubs: {
          NVirtualList: VirtualListStub,
          VirtualList: VirtualListStub,
        },
      },
      attachTo: document.body,
    });
    await flushPromises();

    await wrapper.get('[role="button"]').trigger("click");
    await flushPromises();
    const factInput = wrapper.get('input[placeholder="一条记忆事实…"]');
    await factInput.setValue("new fact");

    const page = wrapper.findComponent(MemoryPage);
    const leave = (
      page.vm as unknown as { requestLeave: () => Promise<boolean> }
    ).requestLeave();
    await flushPromises();
    clickDocumentButton("继续编辑");
    expect(await leave).toBe(false);

    await clickWrapperButton(wrapper, "保存");
    await flushPromises();
    expect(api.updateReflection).toHaveBeenCalledWith("100_200", [
      { text: "new fact", ts: Date.UTC(2026, 6, 20) },
    ]);

    await clickWrapperButton(wrapper, "删除整条");
    await flushPromises();
    clickDocumentButton("删除");
    await flushPromises();
    expect(api.deleteReflection).toHaveBeenCalledWith("100_200");
    wrapper.unmount();
  });

  it("renders the dedicated disabled state for memory HTTP 503", async () => {
    api.listReflections.mockRejectedValue(
      new HttpError("memory system not enabled", 503, {
        error: "memory system not enabled",
      }),
    );
    const wrapper = mount(Harness, { attachTo: document.body });
    await flushPromises();

    expect(wrapper.text()).toContain("记忆系统未启用");
    expect(wrapper.text()).toContain("memory system not enabled");
    wrapper.unmount();
  });
});

async function clickWrapperButton(
  wrapper: ReturnType<typeof mount>,
  label: string,
) {
  const button = wrapper
    .findAll("button")
    .find((item) => item.text().trim() === label);
  if (!button) throw new Error(`button not found: ${label}`);
  await button.trigger("click");
}

function clickDocumentButton(label: string) {
  const button = [...document.body.querySelectorAll("button")]
    .reverse()
    .find((item) => item.textContent?.trim() === label);
  if (!button) throw new Error(`dialog button not found: ${label}`);
  button.click();
}
