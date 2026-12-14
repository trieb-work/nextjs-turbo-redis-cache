import { describe, it, expect, vi, afterEach } from 'vitest';
import { debug, debugVerbose } from '../../../src/utils/debug';

describe('debug logging', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    'DEBUG_CACHE_HANDLER_VERBOSE',
    'DEBUG_CACHE_HANDLER_VERBOSE_VERBOSE',
  ])('logs the message when %s is set', (name) => {
    vi.stubEnv('DEBUG_CACHE_HANDLER', undefined);
    vi.stubEnv('DEBUG_CACHE_HANDLER_VERBOSE', undefined);
    vi.stubEnv('DEBUG_CACHE_HANDLER_VERBOSE_VERBOSE', undefined);
    vi.stubEnv(name, 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    debugVerbose('SyncedMap.delete() called with keys', ['a']);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toContain('SyncedMap.delete() called with keys');
    expect(log.mock.calls[0]).toContainEqual(['a']);
    expect(log.mock.calls[0].at(-1)).toBe('\x1b[0m');
  });

  it.each([
    [undefined, undefined],
    ['', ''],
    [undefined, 'false'],
    ['false', undefined],
    ['0', undefined],
    ['false', 'true'],
    ['0', 'true'],
    ['', 'true'],
    [' OFF ', undefined],
    ['no', undefined],
  ])(
    'keeps verbose logging off for %j with legacy value %j',
    (value, legacy) => {
      vi.stubEnv('DEBUG_CACHE_HANDLER', 'true');
      vi.stubEnv('DEBUG_CACHE_HANDLER_VERBOSE', value);
      vi.stubEnv('DEBUG_CACHE_HANDLER_VERBOSE_VERBOSE', legacy);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      debugVerbose('CachedHandler.set called with', { html: 'private' });

      expect(log).not.toHaveBeenCalled();
    },
  );

  it('resets the terminal color after a debug message', () => {
    vi.stubEnv('DEBUG_CACHE_HANDLER', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    debug('green', 'connected');

    expect(log.mock.calls[0].at(-1)).toBe('\x1b[0m');
  });
});
