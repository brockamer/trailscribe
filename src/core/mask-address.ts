/** `text` with every case-insensitive occurrence of `address` replaced, for log lines. */
export function maskAddress(text: string, address: string): string {
  if (address.length === 0) return text;
  const literal = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(literal, "gi"), "[address]");
}
