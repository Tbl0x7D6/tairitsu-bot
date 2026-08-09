import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import MemoryEditorPane from "./MemoryEditorPane.vue";

describe("MemoryEditorPane", () => {
  it("renders memory items and exposes save/delete actions", async () => {
    const wrapper = mount(MemoryEditorPane, {
      props: {
        selection: { ownerType: "person", ownerKey: "qq:456" },
        draft: [
          {
            localId: 1,
            id: 1,
            content: "喜欢 TypeScript",
            pinned: false,
            visibilitySessionKey: "group:123",
          },
        ],
        loading: false,
        saving: false,
        dirty: true,
        error: null,
        compact: false,
      },
      attachTo: document.body,
    });

    expect(wrapper.text()).toContain("个人 qq:456");
    expect(wrapper.text()).toContain("未保存");
    expect(
      (
        wrapper.find('input[placeholder="一条记忆…"]')
          .element as HTMLInputElement
      ).value,
    ).toBe("喜欢 TypeScript");

    const save = wrapper
      .findAll("button")
      .find((button) => button.text() === "保存");
    await save?.trigger("click");
    expect(wrapper.emitted("save")).toHaveLength(1);

    const remove = wrapper
      .findAll("button")
      .find((button) => button.text() === "删除整组");
    await remove?.trigger("click");
    expect(wrapper.emitted("delete")).toHaveLength(1);
    wrapper.unmount();
  });
});
