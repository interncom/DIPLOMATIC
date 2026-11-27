// strs decodes UTF-8 bytes into strings.

const text = new TextDecoder();

// decodeFast turns UTF-8 bytes into a string.
// Empirically, copying ASCII bytes into a number array and calling fromCharCode once was fastest.
// A byte of 128 or more goes through TextDecoder.
export function decodeFast(bytes: Uint8Array): string {
  // Fill code units. A high byte defers to TextDecoder.
  const n = bytes.length;
  const codes = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (b === undefined || b > 127) return text.decode(bytes);
    codes[i] = b;
  }

  // Build one string from those code units.
  const s = String.fromCharCode.apply(null, codes);
  if (typeof s !== "string") return text.decode(bytes);
  return s;
}
