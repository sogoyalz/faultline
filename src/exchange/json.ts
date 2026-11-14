/**
 * Parses JSON, keeping integers beyond JavaScript's exact range as their
 * original digits (strings). Gemini order IDs have 17 digits, and clients in
 * other languages send them as JSON numbers.
 */
export function parseExact(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
      ? context.source
      : value,
  );
}
