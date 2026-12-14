const RESET = '\x1b[0m';
const FALSY_ENV_VALUES = new Set(['', 'false', '0', 'no', 'off']);

export function debug(
  color:
    | 'red'
    | 'blue'
    | 'green'
    | 'yellow'
    | 'cyan'
    | 'white'
    | 'none' = 'none',
  ...args: unknown[]
): void {
  const colorCode = {
    red: '\x1b[31m',
    blue: '\x1b[34m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
    white: '\x1b[37m',
    none: '',
  };
  if (process.env.DEBUG_CACHE_HANDLER) {
    console.log(colorCode[color], 'DEBUG CACHE HANDLER: ', ...args, RESET);
  }
}

export function debugVerbose(...args: unknown[]): void {
  const verbose =
    process.env.DEBUG_CACHE_HANDLER_VERBOSE ??
    // Deprecated name, kept for one release.
    process.env.DEBUG_CACHE_HANDLER_VERBOSE_VERBOSE;
  if (verbose && !FALSY_ENV_VALUES.has(verbose.trim().toLowerCase())) {
    console.log('\x1b[35m', 'DEBUG CACHE HANDLER (verbose): ', ...args, RESET);
  }
}
