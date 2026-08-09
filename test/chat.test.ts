import { createMockContext, inseg } from "@fraqjs/plugin-mock";
import { describe, expect, it } from "vitest";
import { createChatMessage, mergeMessages } from "../src/preprocess/chat.js";
import {
  MAX_FORWARD_DEPTH,
  MessageResources,
} from "../src/preprocess/resources.js";
import { buildSystemPrompt } from "../src/prompt/persona.js";
import { renderMemory } from "../src/util/segments.js";
import { GROUP_ID, MEMBER_ID, SELF_ID } from "./fixtures.js";

describe("official plugin-ai message rendering", () => {
  it("freezes history/current boundaries and project semantic adapters", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const historyRaw = ctx.mock.inbox.group(
      {
        groupId: GROUP_ID,
        userId: SELF_ID,
        senderId: SELF_ID,
        messageSeq: 40,
        time: 1_700_000_000,
        group: { group_name: "test group" },
        groupMember: {
          card: "test bot",
          nickname: "bot nickname",
          role: "member",
        },
      },
      [
        inseg.text("history text"),
        inseg.image({
          resourceId: "raw-image-id",
          tempUrl: "https://example.invalid/image.png",
          width: 320,
          height: 200,
          summary: "image summary",
          subType: "normal",
        }),
        inseg.record({
          resourceId: "raw-record-id",
          tempUrl: "https://example.invalid/record.amr",
          duration: 5,
        }),
        inseg.video({
          resourceId: "raw-video-id",
          tempUrl: "https://example.invalid/video.mp4",
          width: 640,
          height: 360,
          duration: 8,
        }),
      ],
    );
    const currentRaw = ctx.mock.inbox.group(
      {
        groupId: GROUP_ID,
        userId: MEMBER_ID,
        messageSeq: 41,
        time: 1_700_000_060,
        group: { group_name: "test group" },
        groupMember: {
          card: "member card",
          nickname: "member nickname",
          role: "member",
        },
      },
      [
        inseg.file({
          fileId: "raw-file-id",
          fileName: "report.txt",
          fileSize: 42,
          fileHash: "private-file-hash",
        }),
        inseg.forward({
          forwardId: "raw-forward-id",
          title: "forward title",
          preview: ["preview"],
          summary: "summary",
        }),
      ],
    );
    const history = createChatMessage(historyRaw);
    history.containerId = "a1b2c3d4e5f6";
    const resources = new MessageResources();

    const prompt = await mergeMessages(
      ctx,
      [history],
      createChatMessage(currentRaw),
      "group",
      GROUP_ID,
      resources,
    );

    expect(prompt).toMatchInlineSnapshot(`
      "<conversation peer-type="group" peer-id="30001">
        <history>
          <message seq="40" sender_id="10001" time="1700000000" container="a1b2c3d4e5f6">
            <content>
              <text>history text</text>
              <image id="image1" width="320" height="200" sub_type="normal">image summary</image>
              <record id="record1" duration="5"></record>
              <video id="video1" width="640" height="360" duration="8"></video>
            </content>
            <group>
              <group_id>30001</group_id>
              <group_name>test group</group_name>
            </group>
            <group_member>
              <user_id>10001</user_id>
              <card>test bot</card>
              <nickname>bot nickname</nickname>
              <role>member</role>
            </group_member>
          </message>
        </history>
        <current>
          <message seq="41" sender_id="40001" time="1700000060">
            <content>
              <file id="file1" size="42">report.txt</file>
              <forward id="forward1" title="forward title">(Forwarded message)</forward>
            </content>
            <group>
              <group_id>30001</group_id>
              <group_name>test group</group_name>
            </group>
            <group_member>
              <user_id>40001</user_id>
              <card>member card</card>
              <nickname>member nickname</nickname>
              <role>member</role>
            </group_member>
          </message>
        </current>
      </conversation>"
    `);
    expect(prompt).not.toContain("raw-image-id");
    expect(prompt).not.toContain("raw-file-id");
    expect(prompt).not.toContain("raw-forward-id");
    expect(resources.resource("image1")).toEqual({
      url: "https://example.invalid/image.png",
    });
    expect(resources.resource("record1")).toEqual({
      url: "https://example.invalid/record.amr",
    });
    expect(resources.resource("video1")).toEqual({
      url: "https://example.invalid/video.mp4",
    });
    expect(resources.file("file1")?.file_hash).toBe("private-file-hash");
    expect(resources.forward("forward1")?.forward_id).toBe("raw-forward-id");
  });

  it("keeps self identity in the system prompt and project memory XML", () => {
    const system = buildSystemPrompt({
      botName: "test bot",
      selfId: SELF_ID,
      scene: "group",
      groupId: GROUP_ID,
      senderId: MEMBER_ID,
      webSearchEnabled: true,
    });
    const item = (
      id: number,
      ownerType: "person" | "session",
      content: string,
    ) => ({
      id,
      ownerType,
      ownerKey:
        ownerType === "person" ? `qq:${MEMBER_ID}` : `group:${GROUP_ID}`,
      content,
      visibilitySessionKey: `group:${GROUP_ID}`,
      pinned: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    const memory = renderMemory({
      sessionKey: `group:${GROUP_ID}`,
      sessionItems: [item(1, "session", "group fact")],
      people: [
        {
          senderId: MEMBER_ID,
          senderName: "member",
          items: [item(2, "person", "person fact")],
        },
      ],
    });

    expect(system).toContain(`[你自己的 QQ 号: ${SELF_ID}]`);
    expect(system).toContain("sender_id 等于下方“你自己的 QQ 号”时就是你自己");
    expect(system).toContain("先调用 search_web 找到候选页面和链接");
    expect(system).toContain("obscura fetch <url> --dump markdown");
    expect(memory).toContain(`<session id="group:${GROUP_ID}">`);
    expect(memory).toContain(`<person id="qq:${MEMBER_ID}" name="member">`);
    expect(memory.indexOf("<session")).toBeLessThan(memory.indexOf("<people>"));
    expect(MAX_FORWARD_DEPTH).toBe(0);
  });
});
