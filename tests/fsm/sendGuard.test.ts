/**
 * Structural guarantee for "every send calls canSend": the only code that can reach
 * Channel.send is src/channels/* and src/fsm/outbound.ts (sendTemplate, which checks canSend and
 * writes the message row first).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name).split("\\").join("/");
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const src = () => walk("src");
const allowed = (f: string) => f.startsWith("src/channels/") || f === "src/fsm/outbound.ts";

/**
 * transition.ts is pure and its `Step` builder has a `.send(template)` method that only appends
 * a SEND *effect*. It is exempt from the `.send(` scan below because the next test proves it
 * cannot hold a Channel at all.
 */
const PURE_BUILDER = "src/fsm/transition.ts";

describe("send guard", () => {
  it("finds the source tree", () => {
    expect(src()).toContain("src/fsm/outbound.ts");
    expect(src()).toContain("src/fsm/engine.ts");
  });

  it("only outbound.ts and channels call .send(", () => {
    const offenders = src()
      .filter((f) => !allowed(f) && f !== PURE_BUILDER)
      .filter((f) => /\.send\(/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("transition.ts never sees a Channel (pure: no channels import, no I/O deps)", () => {
    const imports = [...readFileSync(PURE_BUILDER, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    expect(imports.length).toBeGreaterThan(0);
    const io = imports.filter((p) => /channels|repos|db\/db|^node:|outbound|engine|effects|compliance|sync\//.test(p));
    expect(io).toEqual([]);
  });

  it("nothing outside outbound.ts and channels names a channel's send method", () => {
    const offenders = src()
      .filter((f) => !allowed(f))
      .filter((f) => /channel\s*\??\.\s*send\b|\[\s*["']send["']\s*\]/i.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("outbound.ts checks canSend and reserves the row before the channel call", () => {
    const text = readFileSync("src/fsm/outbound.ts", "utf8");
    const gate = text.indexOf("canSend(");
    const reserve = text.indexOf("reserveOutbound(");
    const send = text.indexOf(".send(");
    expect(gate).toBeGreaterThan(-1);
    expect(reserve).toBeGreaterThan(gate);
    expect(send).toBeGreaterThan(reserve);
    expect(text.match(/\.send\(/g)).toHaveLength(1);
  });
});
