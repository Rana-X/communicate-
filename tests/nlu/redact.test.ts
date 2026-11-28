import { expect, it } from "vitest";
import { redact } from "../../src/nlu/redact.js";

it("removes phone, email, url, address but keeps wages", () => {
  expect(redact("call 415-555-0123 or maria@x.com, see https://x.co, 123 Main St. I make $24")).toBe(
    "call [phone] or [email], see [url], [address]. I make $24",
  );
});

it.each([
  ["text me at 415 555 0123", "text me at [phone]"],
  ["mi cel (415) 555-0123!", "mi cel [phone]!"],
  ["+1 415.555.0123 ok", "[phone] ok"],
])("redacts phone formats: %s", (input, out) => expect(redact(input)).toBe(out));

it("does not redact short numbers as phones", () =>
  expect(redact("I make $24.50 and work 40 hours, since 2023")).toBe("I make $24.50 and work 40 hours, since 2023"));

it("redacts www links and keeps trailing punctuation", () =>
  expect(redact("look at www.tartine.com/jobs.")).toBe("look at [url]."));

it("redacts street addresses", () => expect(redact("vivo en 55 Mission Street")).toBe("vivo en [address]"));

it("leaves text without PII unchanged", () => expect(redact("sí, sigo en Tartine")).toBe("sí, sigo en Tartine"));
