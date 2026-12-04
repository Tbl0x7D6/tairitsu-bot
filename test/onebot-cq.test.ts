import { describe, expect, it } from "vitest";
import { formatCQString, parseCQString } from "../src/onebot/cq.js";

describe("OneBot v11 CQ code parsing", () => {
  it("splits plain text and CQ segments", () => {
    expect(parseCQString("hi [CQ:at,qq=123] there")).toEqual([
      { type: "text", data: { text: "hi " } },
      { type: "at", data: { qq: "123" } },
      { type: "text", data: { text: " there" } },
    ]);
  });

  it("unescapes text and parameter values", () => {
    expect(parseCQString("[CQ:face,id=1] a&#91;b&#93; &#38; c&#44;d")).toEqual([
      { type: "face", data: { id: "1" } },
      { type: "text", data: { text: " a[b] & c,d" } },
    ]);
  });

  it("keeps CQ parameters that contain '=' and optional segments", () => {
    expect(parseCQString("[CQ:image,file=abc==,url=x]")).toEqual([
      { type: "image", data: { file: "abc==", url: "x" } },
    ]);
    expect(parseCQString("[CQ:reply]")).toEqual([{ type: "reply", data: {} }]);
  });

  it("leaves malformed codes as text", () => {
    expect(parseCQString("[CQ:at,qq] tail")).toEqual([
      { type: "text", data: { text: "[CQ:at,qq] tail" } },
    ]);
    expect(parseCQString("[at,qq=1]")).toEqual([
      { type: "text", data: { text: "[at,qq=1]" } },
    ]);
  });

  it("round-trips array format through CQ serialisation", () => {
    const segments = [
      { type: "text", data: { text: "a[b],c" } },
      { type: "at", data: { qq: "all" } },
    ];
    expect(parseCQString(formatCQString(segments))).toEqual(segments);
  });
});
