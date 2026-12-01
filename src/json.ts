// JSON has no BigInt type, so money amounts are sent as plain numbers.
// Safe because amounts are capped at Number.MAX_SAFE_INTEGER (~₹90 trillion).
export const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === "bigint" ? Number(value) : value;

// Converts any value into plain JSON data (BigInt → number, Date → string),
// exactly as it would look in an API response.
export const toJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value, bigintReplacer));
