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

it.each([
  ["vivo en 1234 Folsom Way", "vivo en [address]"],
  ["I live at 55 Shotwell Lane apt 3", "I live at [address]"],
  ["Calle 24 #315", "[address]"],
  ["vivo en la calle Mission 2100", "vivo en la [address]"],
  ["123 Misión St", "[address]"],
  ["10 Grove Ct, SF", "[address], SF"],
  ["88 Pine Pl.", "[address]."],
  ["Avenida Central 45", "[address]"],
])("redacts address form: %s", (input, out) => expect(redact(input)).toBe(out));

// Round 2: English number-first runs before Spanish number-last, so "Ave apt 4" can't be cut in half.
it.each([
  ["I live at 123 Mission Ave apt 4", "I live at [address]"],
  ["55 Ocean Ave #5", "[address]"],
  ["2100 Geary Blvd unit 3", "[address]"],
  ["I live at 123 Mission Ave and make 24", "I live at [address] and make 24"],
  ["vivo en la calle Mission 2100", "vivo en la [address]"],
  ["Calle 24 #315", "[address]"],
  ["123 Main St. I make $24", "[address]. I make $24"],
  ["1200 H St", "[address]"],
])("English and Spanish address order: %s", (input, out) => expect(redact(input)).toBe(out));

it.each([
  "I work 40 hours",
  "40 hours a week, 5 days",
  "I make 24 an hour",
  "son 32 horas por semana",
])("does not over-redact hours or wages: %s", (s) => expect(redact(s)).toBe(s));

it("keeps a wage next to a street name", () =>
  expect(redact("I make $24 on Mission St")).toBe("I make $24 on Mission St"));

it("keeps an hours count next to a street name", () =>
  expect(redact("work 40 hrs on Valencia St")).toBe("work 40 hrs on Valencia St"));

it("leaves text without PII unchanged", () => expect(redact("sí, sigo en Tartine")).toBe("sí, sigo en Tartine"));
