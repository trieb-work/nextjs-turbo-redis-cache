import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { CreateRedisStringsHandlerOptions } from '../../../src/index';
import RedisStringsHandler from '../../../src/RedisStringsHandler';

vi.mock('redis', () => {
  const createClient = vi.fn(() => {
    return {
      isReady: true,
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(),
      quit: vi.fn(),
      duplicate: vi.fn(() => ({
        connect: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        on: vi.fn(),
        quit: vi.fn(async () => undefined),
        configGet: vi.fn(async () => ({ 'notify-keyspace-events': 'Exe' })),
      })),
      // Behaves like node-redis 4: a GET waits until its signal aborts and
      // then rejects with a plain Error. The real AbortError in
      // @redis/client 1.x has name 'Error' and no code.
      get: vi.fn(
        (options: { signal: AbortSignal }) =>
          new Promise<string | null>((_, reject) => {
            const abort = () => reject(new Error('The command was aborted'));
            if (options.signal.aborted) {
              abort();
              return;
            }
            options.signal.addEventListener('abort', abort, { once: true });
          }),
      ),
      sendCommand: vi.fn(async (args: string[]) => {
        const [command] = args;
        if (command === 'HSCAN' || command === 'SCAN') {
          return ['0', []];
        }
        throw new Error(`Unexpected sendCommand: ${command}`);
      }),
      hSet: vi.fn(async () => 1),
      hDel: vi.fn(async () => 1),
      publish: vi.fn(async () => 1),
      unlink: vi.fn(async () => 1),
      set: vi.fn(async () => 'OK'),
    };
  });
  return {
    createClient,
    commandOptions: vi.fn((opts) => opts),
  };
});

vi.mock('../../src/SyncedMap', () => {
  class SyncedMap {
    waitUntilReady = vi.fn(async () => undefined);
    get = vi.fn(() => undefined);
    set = vi.fn(async () => undefined);
    delete = vi.fn(async () => undefined);
    entries = vi.fn(function* () {
      return;
    });

    constructor() {}
  }

  return { SyncedMap };
});

describe('RedisStringsHandler', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // getTimeoutMs for the timeout tests. Small enough to keep the tests fast,
  // large enough that the elapsed-time check can tell a timeout from an
  // immediate rejection.
  const getTimeoutMs = 50;

  async function getMissingKey(handler: RedisStringsHandler) {
    const started = performance.now();
    const res = await handler.get('missing-key', {
      kind: 'APP_PAGE',
      isRoutePPREnabled: false,
      isFallback: false,
    });
    return { res, elapsedMs: performance.now() - started };
  }

  // @redis/client 5.x and 6.x remove the abort listener once the command
  // is written to the socket, so a GET that waits for a stalled server
  // ignores its signal. The stub never settles to model that.
  async function useStalledRedis6Client() {
    const stalledGet = vi.fn(() => new Promise<string | null>(() => undefined));
    const { createClient } = await import('redis');
    const createBaseClient = vi.mocked(createClient).getMockImplementation()!;
    vi.mocked(createClient).mockImplementationOnce(
      () =>
        ({
          ...createBaseClient(),
          withAbortSignal: () => ({ get: stalledGet }),
        }) as never,
    );
    return stalledGet;
  }

  it('treats a GET the client aborts on timeout (redis 4 shape) as a cache miss without console.error', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      getTimeoutMs,
      redisGetDeduplication: false,
    });

    const { res, elapsedMs } = await getMissingKey(handler);

    expect(res).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeGreaterThanOrEqual(getTimeoutMs - 5);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('treats a GET the client never settles after timeout (redis 5 and 6 shape) as a cache miss without console.error', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await useStalledRedis6Client();

    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      getTimeoutMs,
      redisGetDeduplication: false,
    });

    const { res, elapsedMs } = await getMissingKey(handler);

    expect(res).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeGreaterThanOrEqual(getTimeoutMs - 5);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('treats a shared deduplicated GET as a cache miss for a caller whose own signal is still live', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const stalledGet = await useStalledRedis6Client();

    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      getTimeoutMs,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1000,
    });

    const first = getMissingKey(handler);
    // The second caller joins the first caller's pending GET. The first
    // signal aborts while the second caller's signal has 20ms left.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = getMissingKey(handler);

    const results = await Promise.all([first, second]);

    expect(results.map(({ res }) => res)).toEqual([null, null]);
    expect(results[1].elapsedMs).toBeLessThan(getTimeoutMs - 5);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(stalledGet).toHaveBeenCalledTimes(1);
  });

  it('does not leave the readiness timeout timer pending after an operation', async () => {
    vi.useFakeTimers();
    try {
      const handler = new RedisStringsHandler({
        redisUrl: 'redis://localhost:6379',
        keyPrefix: 'test:',
        database: 0,
        getTimeoutMs: 1,
        redisGetDeduplication: false,
      });

      const timersBefore = vi.getTimerCount();
      await handler.get('missing-key', {
        kind: 'APP_PAGE',
        isRoutePPREnabled: false,
        isFallback: false,
      });

      // assertClientIsReady() races waitUntilReady() against a 30s timeout;
      // the timer must not stay pending once the race is settled, because
      // pending timers retain the ambient async context (and with it, in a
      // Next.js server, the whole per-request object graph).
      expect(vi.getTimerCount()).toBe(timersBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips Redis work in revalidateTag during next build', async () => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    const { default: Handler } = await import(
      '../../../src/RedisStringsHandler'
    );
    const handler = new Handler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'build:',
      database: 0,
      redisGetDeduplication: false,
    });
    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;

    await expect(handler.revalidateTag('posts')).resolves.toBeUndefined();
    expect(unlink).not.toHaveBeenCalled();
  });

  it('does not send different hash slots in one UNLINK during tag invalidation', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: false,
    });

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['item:a', ['tag-1']];
        yield ['item:b', ['tag-1']];
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };

    await handler.revalidateTag('tag-1');

    expect(unlink).toHaveBeenCalledTimes(2);
    expect(unlink.mock.calls).toEqual([
      ['cluster-safe:item:a'],
      ['cluster-safe:item:b'],
    ]);
    expect((handler as any).sharedTagsMap.delete).not.toHaveBeenCalled();
  });

  it('clears local read cache before unlinking tagged Redis keys', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    const events: string[] = [];
    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    unlink.mockImplementation(async () => {
      events.push('unlink');
      return 1;
    });
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['item:a', ['tag-1']];
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    (handler as any).inMemoryDeduplicationCache = {
      delete: vi.fn(() => {
        events.push('dedup-delete');
      }),
    };

    await handler.revalidateTag('tag-1');

    expect(events).toEqual(['dedup-delete', 'unlink', 'dedup-delete']);
  });

  it('clears the local read cache with one batched delete per slot group', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    unlink.mockResolvedValue(2);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['{tenant}:a', ['tag-1']];
        yield ['{tenant}:b', ['tag-1']];
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    const deleteLocal = vi.fn(async () => undefined);
    (handler as any).inMemoryDeduplicationCache = { delete: deleteLocal };

    await handler.revalidateTag('tag-1');

    expect(deleteLocal).toHaveBeenCalledTimes(2);
    expect(deleteLocal).toHaveBeenNthCalledWith(1, [
      '{tenant}:a',
      '{tenant}:b',
    ]);
    expect(deleteLocal).toHaveBeenNthCalledWith(2, [
      '{tenant}:a',
      '{tenant}:b',
    ]);
    expect(unlink).toHaveBeenCalledTimes(1);
  });

  it('splits a high-cardinality local cache clear into bounded batches', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    const keys = Array.from({ length: 501 }, (_, index) => `item:${index}`);
    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    let unlinked = false;
    unlink.mockImplementation(async () => {
      unlinked = true;
      return 1;
    });
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        for (const key of keys) {
          yield [key, ['tag-1']];
        }
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    const batchesBeforeUnlink: number[] = [];
    (handler as any).inMemoryDeduplicationCache = {
      delete: vi.fn(async (batch: string[]) => {
        if (!unlinked) {
          batchesBeforeUnlink.push(batch.length);
        }
      }),
    };

    await handler.revalidateTag('tag-1');

    expect(batchesBeforeUnlink).toEqual([500, 1]);
  });

  it('clears remaining local cache batches after the first batch fails', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    const keys = Array.from({ length: 501 }, (_, index) => `{tenant}:${index}`);
    const events: string[] = [];
    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    unlink.mockImplementation(async () => {
      events.push('unlink');
      return keys.length;
    });
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        for (const key of keys) {
          yield [key, ['tag-1']];
        }
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    (handler as any).inMemoryDeduplicationCache = {
      delete: vi.fn(async (batch: string[]) => {
        events.push(`delete:${batch.length}`);
        if (events.length === 1) {
          throw new Error('first batch failed');
        }
      }),
    };

    await expect(handler.revalidateTag('tag-1')).resolves.toBeUndefined();

    expect(events).toEqual([
      'delete:500',
      'delete:1',
      'unlink',
      'delete:500',
      'delete:1',
    ]);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'failed to clear local read-through cache before deletion',
      ),
      expect.any(Error),
    );
    consoleErrorSpy.mockRestore();
  });

  it('propagates local read-cache deletion failures after unlink succeeds', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    (handler as any).client.unlink.mockResolvedValue(1);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['item:a', ['tag-1']];
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    (handler as any).inMemoryDeduplicationCache = {
      delete: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('dedup delete failed')),
    };

    await expect(handler.revalidateTag('tag-1')).rejects.toMatchObject({
      name: 'ClusterSafeUnlinkError',
    });
    consoleErrorSpy.mockRestore();
  });

  it('still unlinks Redis keys when the pre-delete local cache clear fails', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'cluster-safe:',
      database: 0,
      redisGetDeduplication: true,
      inMemoryCachingTime: 1_000,
    });

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    unlink.mockResolvedValue(1);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['item:a', ['tag-1']];
      },
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };
    (handler as any).inMemoryDeduplicationCache = {
      delete: vi
        .fn()
        .mockRejectedValueOnce(new Error('publish failed before unlink'))
        .mockResolvedValueOnce(undefined),
    };

    await expect(handler.revalidateTag('tag-1')).resolves.toBeUndefined();

    expect(unlink).toHaveBeenCalledWith('cluster-safe:item:a');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'failed to clear local read-through cache before deletion',
      ),
      expect.any(Error),
    );
    consoleErrorSpy.mockRestore();
  });

  it('treats revalidated page tags as stale for non-fetch cache entries', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      redisGetDeduplication: false,
    });

    const cacheEntry = {
      value: { kind: 'APP_PAGE' },
      lastModified: 100,
      tags: ['_N_T_/pages/stale-page'],
    };
    (handler as any).client.get.mockResolvedValue(JSON.stringify(cacheEntry));
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn(() => 101),
      delete: vi.fn(async () => undefined),
    };

    const res = await handler.get('/pages/stale-page', {
      kind: 'APP_PAGE',
      isRoutePPREnabled: false,
      isFallback: false,
    });

    expect(res).toBeNull();
    expect((handler as any).client.unlink).toHaveBeenCalledWith(
      'test:/pages/stale-page',
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((handler as any).sharedTagsMap.delete).not.toHaveBeenCalled();
    // A page/route read must not retire the shared revalidation marker: a
    // nested FETCH entry tagged with the same implicit tag may not have been
    // read yet and still depends on it to detect its own staleness.
    expect((handler as any).revalidatedTagsMap.delete).not.toHaveBeenCalled();
  });

  it('keeps the revalidation marker after a FETCH entry observes it (#112)', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      redisGetDeduplication: false,
    });

    const cacheEntry = {
      value: { kind: 'FETCH', data: {} },
      lastModified: 100,
      tags: ['_N_T_/pages/stale-page'],
    };
    (handler as any).client.get.mockResolvedValue(JSON.stringify(cacheEntry));
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn(() => 101),
      delete: vi.fn(async () => undefined),
    };

    const res = await handler.get('fetch-key', {
      kind: 'FETCH',
    } as any);

    expect(res).toBeNull();
    expect((handler as any).client.unlink).toHaveBeenCalledWith(
      'test:fetch-key',
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((handler as any).revalidatedTagsMap.delete).not.toHaveBeenCalled();
  });

  it('treats every FETCH entry of a revalidated page as stale, not only the first one read (#112)', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      redisGetDeduplication: false,
    });

    const implicitTag = '_N_T_/en/page';
    const markers = new Map<string, number>([[implicitTag, 101]]);
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn((tag: string) => markers.get(tag)),
      delete: vi.fn(async (tag: string) => {
        markers.delete(tag);
      }),
    };

    const entries: Record<string, unknown> = {
      'test:fetch-a': {
        value: { kind: 'FETCH', data: {} },
        lastModified: 100,
        tags: [],
      },
      'test:fetch-b': {
        value: { kind: 'FETCH', data: {} },
        lastModified: 100,
        tags: [],
      },
    };
    (handler as any).client.get.mockImplementation(
      async (_options: unknown, key: string) =>
        entries[key] ? JSON.stringify(entries[key]) : null,
    );

    const ctx = { kind: 'FETCH', softTags: [implicitTag] } as any;

    expect(await handler.get('fetch-a', ctx)).toBeNull();
    // let the background unlink/cleanup of the first stale read finish
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await handler.get('fetch-b', ctx)).toBeNull();
    expect(markers.get(implicitTag)).toBe(101);
  });

  it('returns non-fetch cache entries when tag revalidation is older than the entry', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'test:',
      database: 0,
      redisGetDeduplication: false,
    });

    const cacheEntry = {
      value: { kind: 'APP_PAGE' },
      lastModified: 101,
      tags: ['_N_T_/pages/fresh-page'],
    };
    (handler as any).client.get.mockResolvedValue(JSON.stringify(cacheEntry));
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn(() => 100),
      delete: vi.fn(async () => undefined),
    };

    const res = await handler.get('/pages/fresh-page', {
      kind: 'APP_PAGE',
      isRoutePPREnabled: false,
      isFallback: false,
    });

    expect(res).toEqual(cacheEntry);
    expect((handler as any).client.unlink).not.toHaveBeenCalled();
  });

  it('keeps the existing tag association when setting an untagged replacement', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'untagged:',
      database: 0,
      redisGetDeduplication: false,
    });
    const deleteTags = vi.fn(async () => undefined);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn(() => ['old-tag']),
      delete: deleteTags,
    };

    await handler.set(
      'item:a',
      {
        kind: 'FETCH',
        data: {
          headers: {},
          body: '',
          status: 200,
          url: 'https://example.test/cache',
        },
        revalidate: 60,
      },
      {
        isRoutePPREnabled: false,
        isFallback: false,
        tags: [],
        cacheControl: { revalidate: 60, expire: 120 },
      },
    );

    expect(deleteTags).not.toHaveBeenCalled();
  });

  /**
   * Both races below use a tiny fake that mirrors the one property of the
   * real `SyncedMap` that matters here: `set()`/`delete()` mutate the local
   * map synchronously, before any `await`, exactly like `SyncedMap.set()` /
   * `delete()` do (`this.map.set(...)` runs before the Redis hSet/publish
   * call). That is what makes the race windows below reachable: a concurrent
   * `handler.set()` call's tag write takes effect immediately, not after some
   * network round trip.
   */
  function createFakeSharedTagsMap(initial: Iterable<[string, string[]]>) {
    const store = new Map(initial);
    return {
      waitUntilReady: vi.fn(async () => undefined),
      get: (key: string) => store.get(key),
      set: vi.fn((key: string, value: string[]) => {
        store.set(key, value);
        return Promise.resolve();
      }),
      delete: vi.fn((key: string) => {
        store.delete(key);
        return Promise.resolve();
      }),
      entries: () => store.entries(),
      store,
    };
  }

  const concurrentCacheValue = (body: string) => ({
    kind: 'FETCH' as const,
    data: {
      headers: {},
      body,
      status: 200,
      url: 'https://example.test/cache',
    },
    revalidate: 60,
  });
  const concurrentCtx = {
    isRoutePPREnabled: false,
    isFallback: false,
    cacheControl: { revalidate: 60, expire: 120 },
  };

  it('keeps a concurrent tagged replacement discoverable by its new tag', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'concurrent:',
      database: 0,
      redisGetDeduplication: false,
    });
    const fakeSharedTagsMap = createFakeSharedTagsMap([
      ['item:a', ['old-tag']],
    ]);
    (handler as any).sharedTagsMap = fakeSharedTagsMap;

    // Hold the untagged write's own Redis SET pending while a tagged write
    // replaces the value.
    let resolveUntaggedSet!: (value: string) => void;
    const set = (handler as any).client.set as ReturnType<typeof vi.fn>;
    set.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveUntaggedSet = resolve;
        }),
    );

    const untaggedWrite = handler.set(
      'item:a',
      concurrentCacheValue('untagged-value'),
      { ...concurrentCtx, tags: [] },
    );
    for (
      let attempt = 0;
      attempt < 50 && set.mock.calls.length < 1;
      attempt++
    ) {
      await Promise.resolve();
    }
    expect(set.mock.calls).toHaveLength(1);

    await handler.set('item:a', concurrentCacheValue('tagged-value'), {
      ...concurrentCtx,
      tags: ['new-tag'],
    });
    expect(fakeSharedTagsMap.store.get('item:a')).toEqual(['new-tag']);

    resolveUntaggedSet('OK');
    await untaggedWrite;

    expect(fakeSharedTagsMap.store.get('item:a')).toEqual(['new-tag']);
    expect(fakeSharedTagsMap.delete).not.toHaveBeenCalled();

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    await handler.revalidateTag('new-tag');

    expect(unlink).toHaveBeenCalledWith('concurrent:item:a');
  });

  it('keeps a same-tag replacement discoverable when a concurrent write reconfirms the same tag', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'same-tag:',
      database: 0,
      redisGetDeduplication: false,
    });
    const fakeSharedTagsMap = createFakeSharedTagsMap([
      ['item:a', ['old-tag']],
    ]);
    (handler as any).sharedTagsMap = fakeSharedTagsMap;

    // Hold the untagged write's own Redis SET pending while a tagged write
    // re-confirms the same tag for a new value.
    let resolveUntaggedSet!: (value: string) => void;
    const set = (handler as any).client.set as ReturnType<typeof vi.fn>;
    set.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveUntaggedSet = resolve;
        }),
    );

    const untaggedWrite = handler.set(
      'item:a',
      concurrentCacheValue('untagged-value'),
      { ...concurrentCtx, tags: [] },
    );
    for (
      let attempt = 0;
      attempt < 50 && set.mock.calls.length < 1;
      attempt++
    ) {
      await Promise.resolve();
    }
    expect(set.mock.calls).toHaveLength(1);

    await handler.set('item:a', concurrentCacheValue('tagged-value'), {
      ...concurrentCtx,
      tags: ['old-tag'],
    });

    resolveUntaggedSet('OK');
    await untaggedWrite;

    expect(fakeSharedTagsMap.store.get('item:a')).toEqual(['old-tag']);
    expect(fakeSharedTagsMap.delete).not.toHaveBeenCalled();

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    await handler.revalidateTag('old-tag');

    expect(unlink).toHaveBeenCalledWith('same-tag:item:a');
  });

  it('keeps a tagged rewrite discoverable when the local tag map lags behind another instance', async () => {
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'lagging:',
      database: 0,
      redisGetDeduplication: false,
    });

    // This instance still believes the key is tagged `tag-a`. Another
    // instance has already stored `tag-b` in the shared hash and published
    // that update, but the message has not been applied here yet.
    const localStore = new Map<string, string[]>([['item:a', ['tag-a']]]);
    const sharedHash = new Map<string, string[]>([['item:a', ['tag-b']]]);
    const publishedByThisInstance: string[][] = [];
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: (key: string) => localStore.get(key),
      set: vi.fn((key: string, value: string[]) => {
        localStore.set(key, [...value]);
        sharedHash.set(key, [...value]);
        publishedByThisInstance.push([...value]);
        return Promise.resolve();
      }),
      delete: vi.fn(async () => undefined),
      entries: () => localStore.entries(),
    };

    await handler.set('item:a', concurrentCacheValue('rewritten-with-tag-a'), {
      ...concurrentCtx,
      tags: ['tag-a'],
    });

    // The in-flight message arrives, then this instance's own publish.
    // Redis pub/sub delivers those in publish order, so the older `tag-b`
    // update is applied first.
    localStore.set('item:a', ['tag-b']);
    for (const tags of publishedByThisInstance) {
      localStore.set('item:a', tags);
    }

    expect(sharedHash.get('item:a')).toEqual(['tag-a']);
    expect(localStore.get('item:a')).toEqual(['tag-a']);

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    await handler.revalidateTag('tag-a');

    expect(unlink).toHaveBeenCalledWith('lagging:item:a');
  });

  it('keeps stale tag metadata when an untagged replacement write fails', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'untagged:',
      database: 0,
      redisGetDeduplication: false,
    });
    const set = (handler as any).client.set as ReturnType<typeof vi.fn>;
    set.mockRejectedValueOnce(new Error('write failed'));
    const deleteTags = vi.fn(async () => undefined);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      get: vi.fn(() => ['old-tag']),
      delete: deleteTags,
    };

    await expect(
      handler.set(
        'item:a',
        {
          kind: 'FETCH',
          data: {
            headers: {},
            body: '',
            status: 200,
            url: 'https://example.test/cache',
          },
          revalidate: 60,
        },
        {
          isRoutePPREnabled: false,
          isFallback: false,
          tags: [],
          cacheControl: { revalidate: 60, expire: 120 },
        },
      ),
    ).rejects.toThrow('write failed');

    expect(deleteTags).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('keeps tag metadata for keys whose Redis delete failed', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const handler = new RedisStringsHandler({
      redisUrl: 'redis://localhost:6379',
      keyPrefix: 'partial:',
      database: 0,
      redisGetDeduplication: false,
    });

    const unlink = (handler as any).client.unlink as ReturnType<typeof vi.fn>;
    unlink.mockImplementation(async (key: string | string[]) => {
      if (key === 'partial:item:b') {
        throw new Error('delete failed');
      }
      return 1;
    });
    const deleteFromSharedTags = vi.fn(async () => undefined);
    (handler as any).sharedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
      entries: function* () {
        yield ['item:a', ['tag-1']];
        yield ['item:b', ['tag-1']];
      },
      delete: deleteFromSharedTags,
    };
    (handler as any).revalidatedTagsMap = {
      waitUntilReady: vi.fn(async () => undefined),
    };

    await expect(handler.revalidateTag('tag-1')).rejects.toMatchObject({
      name: 'ClusterSafeUnlinkError',
    });

    expect(deleteFromSharedTags).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});

describe('Public exports', () => {
  it('exports CreateRedisStringsHandlerOptions type', () => {
    const _typeCheck: CreateRedisStringsHandlerOptions = {
      keyPrefix: 'test',
    };

    expect(_typeCheck.keyPrefix).toBe('test');
  });
});

describe('redisCacheHandler lazy proxy', () => {
  it('does not construct a Redis connection on import', async () => {
    vi.resetModules();
    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    // Importing the module should NOT trigger a Redis connection
    await import('../../../src');

    expect(vi.mocked(createClient)).not.toHaveBeenCalled();
  });

  it('has trap returns true for known methods without constructing the handler', async () => {
    vi.resetModules();
    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    const { redisCacheHandler } = await import('../../../src');

    expect('getExpiration' in redisCacheHandler).toBe(true);
    expect('get' in redisCacheHandler).toBe(true);
    expect('set' in redisCacheHandler).toBe(true);
    expect('refreshTags' in redisCacheHandler).toBe(true);
    expect('updateTags' in redisCacheHandler).toBe(true);

    expect(vi.mocked(createClient)).not.toHaveBeenCalled();
  });

  it('method call delegates to the singleton and binds correctly', async () => {
    vi.resetModules();
    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    const { redisCacheHandler } = await import('../../../src');

    // Accessing a method triggers construction and delegates to the real handler
    const getFn = redisCacheHandler.get;
    expect(typeof getFn).toBe('function');
    expect(vi.mocked(createClient)).toHaveBeenCalledTimes(1);

    // Subsequent accesses reuse the same singleton (no extra construction)
    const getFn2 = redisCacheHandler.get;
    expect(vi.mocked(createClient)).toHaveBeenCalledTimes(1);
    expect(typeof getFn2).toBe('function');
  });
});
