/** Workers AI sometimes returns parsed JSON. No model text is rendered. */
export function selection(raw: unknown, count: number): number[] {
  const values: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (
    !Array.isArray(values) ||
    values.length > 3 ||
    !values.every((x) => Number.isInteger(x) && x >= 0 && x < count)
  )
    throw Error("invalid selection");
  return [...new Set(values as number[])];
}
