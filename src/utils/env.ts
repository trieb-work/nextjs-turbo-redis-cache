/**
 * Reads an integer environment variable. Returns the fallback when the
 * variable is not set, is not an integer (for example `1s` or `1.5`) or is
 * less than `min`.
 */
export function parseEnvInt(
  name: string,
  fallback: number,
  { min = 0 }: { min?: number } = {},
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min ? value : fallback;
}

export function parseEnvTimeout(name: string, fallback: number): number {
  const ms = parseEnvInt(name, fallback, { min: 1 });
  // Node timers reduce larger delays to 1 ms or reject them.
  return ms <= 2_147_483_647 ? ms : fallback;
}
