import { describe, expect, it } from "vitest";
import { toInbound } from "../../src/channels/imessage.js";

const d = new Date("2026-11-27T18:00:00Z");
const dm = { id: "any;-;+14155550109", type: "dm" as const };
const sender = { id: "+14155550109" };

describe("toInbound", () => {
  it("maps a DM text", () => {
    expect(
      toInbound({ id: "s1", type: "dm" }, { id: "g1", direction: "inbound", content: { type: "text", text: "sí" }, sender: { id: "+14155550109" }, timestamp: d }),
    ).toEqual({ providerId: "g1", from: "+14155550109", body: "sí", receivedAt: d, isGroup: false, nonText: false });
  });

  it("marks group chats", () => {
    const m = toInbound({ id: "any;+;chat1", type: "group" }, { id: "g2", direction: "inbound", content: { type: "text", text: "hola" }, sender, timestamp: d });
    expect(m?.isGroup).toBe(true);
    expect(m?.body).toBe("hola");
  });

  it("maps photos and voice memos to nonText", () => {
    for (const type of ["attachment", "voice", "reaction", "custom"]) {
      const m = toInbound(dm, { id: `g-${type}`, direction: "inbound", content: { type }, sender, timestamp: d });
      expect(m).toEqual({ providerId: `g-${type}`, from: sender.id, body: "", receivedAt: d, isGroup: false, nonText: true });
    }
  });

  it("drops outbound echoes", () => {
    expect(toInbound(dm, { id: "g3", direction: "outbound", content: { type: "text", text: "hi" }, sender, timestamp: d })).toBeNull();
  });

  it("drops messages with no sender", () => {
    expect(toInbound(dm, { id: "g4", direction: "inbound", content: { type: "text", text: "hi" }, timestamp: d })).toBeNull();
    expect(toInbound(dm, { id: "g5", direction: "inbound", content: { type: "text", text: "hi" }, sender: { id: "" }, timestamp: d })).toBeNull();
  });

  // Real shapes from @spectrum-ts/imessage 12.16: inline replies and effects wrap the text.
  it("unwraps an inline reply to its text", () => {
    const m = toInbound(dm, { id: "g6", direction: "inbound", content: { type: "reply", content: { type: "text", text: "sí" } }, sender, timestamp: d });
    expect(m).toMatchObject({ body: "sí", nonText: false });
  });

  it("unwraps a text sent with an effect", () => {
    const m = toInbound(dm, { id: "g7", direction: "inbound", content: { type: "effect", content: { type: "text", text: "yay" } }, sender, timestamp: d });
    expect(m).toMatchObject({ body: "yay", nonText: false });
  });

  // A photo with a caption arrives as one message with content.type "group".
  it("keeps the text of a photo+caption bubble", () => {
    const content = { type: "group", items: [{ content: { type: "attachment" } }, { content: { type: "text", text: "en Tartine" } }] };
    expect(toInbound(dm, { id: "g8", direction: "inbound", content, sender, timestamp: d })).toMatchObject({ providerId: "g8", body: "en Tartine", nonText: false });
  });

  it("a group of only photos is nonText", () => {
    const content = { type: "group", items: [{ content: { type: "attachment" } }, { content: { type: "attachment" } }] };
    expect(toInbound(dm, { id: "g9", direction: "inbound", content, sender, timestamp: d })).toMatchObject({ body: "", nonText: true });
  });
});
