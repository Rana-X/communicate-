import { expect, it } from "vitest";
import { normalizeUsPhone } from "../../src/util/phone.js";

it.each([
  ["(415) 555-0101", "+14155550101"],
  ["4155550101", "+14155550101"],
  ["+1 415 555 0101", "+14155550101"],
  ["1-415-555-0101", "+14155550101"],
  ["+525512345678", "+525512345678"],
  ["", null],
  ["555-0101", null],
  ["maria@example.com", null],
  ["4155550101@example.com", null],
  ["maria14155550101@icloud.com", null],
  ["+14155550101@icloud.com", null],
  ["  415.555.0101  ", "+14155550101"],
  ["2-415-555-0101", null],
  ["+1234567890123456", null],
])("normalizeUsPhone(%s)", (raw, want) => expect(normalizeUsPhone(raw)).toBe(want));
