/** The digits of a phone with its country code. Nine digits are a Spanish number. */
export function phoneDigits(phone: string): string {
  const digits = phone.replace(/\D/g, '').replace(/^00/, '');
  return digits.length === 9 ? `34${digits}` : digits;
}
