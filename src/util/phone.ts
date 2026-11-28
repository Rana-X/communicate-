/**
 * Normalize a phone number as typed in their Airtable or by staff.
 * - 10 digits -> US '+1XXXXXXXXXX'
 * - 11 digits starting with 1 -> '+1XXXXXXXXXX'
 * - leading '+' with 11-15 digits -> kept as E.164 (e.g. Mexico '+52...')
 * - any letter or '@' (email handle, "ext") -> null
 * - anything else -> null (caller opens a staff task; never guess a number)
 */
export function normalizeUsPhone(raw: string): string | null {
  const s = raw.trim();
  // An iMessage email handle is never a phone number, even if it contains 10 digits
  // ("4155550101@gmail.com"): routing it as that number would let anyone pose as a grad.
  if (/[@a-z]/i.test(s)) return null;
  const hasPlus = s.startsWith("+");
  const digits = s.replace(/\D/g, "");

  if (hasPlus) {
    return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}
