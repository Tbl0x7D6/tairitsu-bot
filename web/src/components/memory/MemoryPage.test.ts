import { flushPromises, mount } from "@vue/test-utils";
import { NDialogProvider, NMessageProvider } from "naive-ui";
import { defineComponent, h } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../api/http.js";
import MemoryPage from "./MemoryPage.vue";

const api = vi.hoisted(() => ({
  listOwners: vi.fn(),
  owner: vi.fn(),
  replaceOwner: vi.fn(),
  deleteOwner: vi.fn(),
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
    api.listOwners.mockImplementation((type: "person" | "session") =>
      Promise.resolve(
        type === "person"
          ? [
              {
                ownerType: "person",
                ownerKey: "qq:200",
                personId: 200,
                updatedAt: Date.UTC(2026, 6, 27),
                itemCount: 1,
              },
            ]
          : [],
      ),
    );
    api.owner.mockResolvedValue({
      revision: Date.UTC(2026, 6, 20),
      items: [
        {
          id: 1,
          ownerType: "person",
          ownerKey: "qq:200",
          content: "old fact",
          sourceSessionKey: "group:100",
          sourceSeq: 1,
          visibilitySessionKey: "group:100",
          pinned: false,
          createdAt: Date.UTC(2026, 6, 20),
          updatedAt: Date.UTC(2026, 6, 20),
        },
      ],
    });
    api.replaceOwner.mockResolvedValue({
      ok: true,
      revision: Date.UTC(2026, 6, 21),
    });
    api.deleteOwner.mockResolvedValue({ deleted: true });
  });

  it("confirms unsaved navigation, saves items and deletes an owner", async () => {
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
    const factInput = wrapper.get('input[placeholder="一条记忆…"]');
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
    expect(api.replaceOwner).toHaveBeenCalledWith(
      "person",
      "qq:200",
      [
        {
          id: 1,
          content: "new fact",
          pinned: false,
          visibilitySessionKey: "group:100",
        },
      ],
      Date.UTC(2026, 6, 20),
    );

    await clickWrapperButton(wrapper, "删除整组");
    await flushPromises();
    clickDocumentButton("删除");
    await flushPromises();
    expect(api.deleteOwner).toHaveBeenCalledWith("person", "qq:200");
    wrapper.unmount();
  });

  it("renders the dedicated disabled state for memory HTTP 503", async () => {
    api.listOwners.mockRejectedValue(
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
