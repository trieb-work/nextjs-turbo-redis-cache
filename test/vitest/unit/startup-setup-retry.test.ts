import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A pod can start while Redis is down, or lose the socket while the startup
// HSCAN is in flight. The tag maps must keep retrying their setup, and cache
// calls must not hang while they do.

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const redisState = {
  hscanFailuresLeft: 0,
  configGetFailuresLeft: 0,
  hscanCalls: 0,
  getCalls: 0,
  hscanHold: undefined as Deferred | undefined,
  scanHold: undefined as Deferred | undefined,
  subscriberConnectHold: undefined as Deferred | undefined,
  duplicates: [] as MockClient[],
  // Fields of the shared Redis hash, and the matching Redis string keys.
  hash: new Map<string, string>(),
};

type MockClient = ReturnType<typeof createMockClient>;

function socketClosed() {
  return new Error('Socket closed unexpectedly');
}

function createMockClient() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const client = {
    isOpen: true,
    isReady: true,
    on(event: string, cb: (...args: unknown[]) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return client;
    },
    emit(event: string, ...args: unknown[]) {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
    removeAllListeners(event?: string) {
      if (event) listeners.delete(event);
      else listeners.clear();
      return client;
    },
    async connect() {
      await redisState.subscriberConnectHold?.promise;
    },
    async disconnect() {},
    async quit() {},
    duplicate: () => {
      const duplicate = createMockClient();
      redisState.duplicates.push(duplicate);
      return duplicate;
    },
    async configGet() {
      if (redisState.configGetFailuresLeft > 0) {
        redisState.configGetFailuresLeft--;
        throw socketClosed();
      }
      return { 'notify-keyspace-events': 'Exe' };
    },
    async subscribe(channel: string, receive: (message: string) => void) {
      client.on(channel, (message) => receive(String(message)));
    },
    async sendCommand(args: string[]) {
      if (args[0] === 'HSCAN') {
        redisState.hscanCalls++;
        const hold = redisState.hscanHold;
        redisState.hscanHold = undefined;
        const fields = [...redisState.hash].flat();
        await hold?.promise;
        if (redisState.hscanFailuresLeft > 0) {
          redisState.hscanFailuresLeft--;
          throw socketClosed();
        }
        return ['0', fields];
      }
      if (args[0] === 'SCAN') {
        const keys = [...redisState.hash.keys()].map((key) => 'retry:' + key);
        const hold = redisState.scanHold;
        redisState.scanHold = undefined;
        await hold?.promise;
        return ['0', keys];
      }
      return ['0', []];
    },
    async get() {
      redisState.getCalls++;
      return null;
    },
    async hSet() {
      return 1;
    },
    async hDel(_hash: string, fields: string[]) {
      for (const field of fields) redisState.hash.delete(field);
      return 1;
    },
    async publish() {
      return 1;
    },
  };
  return client;
}

vi.mock('redis', () => ({
  createClient: vi.fn(() => createMockClient()),
  commandOptions: vi.fn((opts) => opts),
}));

type Outcome = 'resolved' | 'rejected' | 'pending';

async function outcomeWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<Outcome> {
  return Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    ),
    new Promise<Outcome>((r) => setTimeout(() => r('pending'), ms)),
  ]);
}

async function createSyncedMap() {
  const { SyncedMap } = await import('../../../src/SyncedMap');
  return new SyncedMap<string[]>({
    client: createMockClient() as never,
    keyPrefix: 'retry:',
    redisKey: '__sharedTags__',
    database: 0,
    querySize: 250,
    filterKeys: () => true,
  });
}

describe('tag map setup after a failed start', () => {
  beforeEach(() => {
    redisState.hscanFailuresLeft = 0;
    redisState.configGetFailuresLeft = 0;
    redisState.hscanCalls = 0;
    redisState.getCalls = 0;
    redisState.hscanHold = undefined;
    redisState.scanHold = undefined;
    redisState.subscriberConnectHold = undefined;
    redisState.duplicates = [];
    redisState.hash = new Map();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('SyncedMap becomes ready after the initial HSCAN fails once', async () => {
    redisState.hscanFailuresLeft = 1;
    const map = await createSyncedMap();

    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });
    expect(redisState.hscanCalls).toBe(2);
  });

  it('SyncedMap becomes ready after the subscriber setup fails once', async () => {
    redisState.configGetFailuresLeft = 1;
    const map = await createSyncedMap();

    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });
  });

  it('SyncedMap rejects waiters at once while setup retries', async () => {
    redisState.hscanFailuresLeft = Number.POSITIVE_INFINITY;
    const map = await createSyncedMap();
    await new Promise((r) => setTimeout(r, 50));

    expect(await outcomeWithin(map.waitUntilReady(), 200)).toBe('rejected');
  });

  it('SyncedMap wakes a waiter that started before the first attempt failed', async () => {
    const hscan = deferred();
    redisState.hscanHold = hscan;
    const map = await createSyncedMap();

    const waiting = map.waitUntilReady();
    await new Promise((r) => setTimeout(r, 20));
    hscan.reject(socketClosed());

    expect(await outcomeWithin(waiting, 200)).toBe('rejected');
  });

  it('subscriber errors during a pending setup attempt join it and keep its client', async () => {
    const connect = deferred();
    redisState.subscriberConnectHold = connect;
    const map = await createSyncedMap();
    await new Promise((r) => setTimeout(r, 20));
    expect(redisState.duplicates).toHaveLength(1);

    const [subscriber] = redisState.duplicates;
    subscriber.emit('error', socketClosed());
    subscriber.emit('error', socketClosed());
    await new Promise((r) => setTimeout(r, 20));
    connect.resolve();

    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });
    expect(redisState.duplicates).toHaveLength(1);
  });

  it('reloads entries that another pod stored while the subscriber reconnected', async () => {
    const map = await createSyncedMap();
    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });

    const connect = deferred();
    redisState.subscriberConnectHold = connect;
    redisState.duplicates[0].emit('error', socketClosed());
    await new Promise((r) => setTimeout(r, 20));

    // Pod B stores a tagged entry. Its sync message reaches nobody.
    redisState.hash.set('tagged-entry', JSON.stringify(['article:42']));
    expect(await outcomeWithin(map.waitUntilReady(), 200)).toBe('rejected');

    connect.resolve();
    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });
    expect(map.get('tagged-entry')).toEqual(['article:42']);
  });

  it('keeps newer subscriber changes when an older HSCAN reply arrives after reconnect', async () => {
    redisState.hash.set('page', '["old"]');
    redisState.hash.set('removed', '["old"]');
    const map = await createSyncedMap();
    await map.waitUntilReady();

    const hscan = deferred();
    redisState.hscanHold = hscan;
    redisState.duplicates[0].emit('error', socketClosed());
    await vi.waitFor(() => expect(redisState.hscanHold).toBeUndefined());
    const subscriber = redisState.duplicates[1];
    const channel = 'retry::sync-channel:__sharedTags__';
    redisState.hash.set('page', '["new"]');
    subscriber.emit(
      channel,
      JSON.stringify({ type: 'insert', key: 'page', value: ['new'] }),
    );
    subscriber.emit(
      channel,
      JSON.stringify({ type: 'delete', keys: ['removed'] }),
    );
    hscan.resolve();

    await vi.waitFor(() => map.waitUntilReady());
    expect(map.get('page')).toEqual(['new']);
    expect(map.has('removed')).toBe(false);
  });

  it('keeps the tag record of a key written during the orphan scan', async () => {
    const scan = deferred();
    redisState.scanHold = scan;
    const map = await createSyncedMap();
    await vi.waitFor(() => expect(redisState.scanHold).toBeUndefined());

    redisState.hash.set('page', '["new"]');
    redisState.duplicates[0].emit(
      'retry::sync-channel:__sharedTags__',
      JSON.stringify({ type: 'insert', key: 'page', value: ['new'] }),
    );
    scan.resolve();
    await map.waitUntilReady();

    expect(redisState.hash.has('page')).toBe(true);
    expect(map.get('page')).toEqual(['new']);
  });

  it('loads entries stored while the subscriber was still connecting at startup', async () => {
    const connect = deferred();
    redisState.subscriberConnectHold = connect;
    const map = await createSyncedMap();
    await new Promise((r) => setTimeout(r, 20));

    redisState.hash.set('tagged-entry', JSON.stringify(['article:42']));
    connect.resolve();

    await vi.waitFor(() => map.waitUntilReady(), { timeout: 3_000 });
    expect(map.get('tagged-entry')).toEqual(['article:42']);
  });

  it('rejects the wait and clears its timer when a ready map loses its subscriber', async () => {
    const { SyncedMap } = await import('../../../src/SyncedMap');
    const sharedTags = await createSyncedMap();
    await vi.waitFor(() => sharedTags.waitUntilReady(), { timeout: 3_000 });

    vi.useFakeTimers();
    redisState.subscriberConnectHold = deferred();
    const revalidatedTags = await createSyncedMap();
    const waiting = SyncedMap.waitUntilAllReady([sharedTags, revalidatedTags]);
    expect(vi.getTimerCount()).toBe(1);

    redisState.duplicates[0].emit('error', socketClosed());
    await expect(waiting).rejects.toThrow('Socket closed unexpectedly');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('RedisStringsHandler.get() misses fast while setup retries, then reads Redis', async () => {
    redisState.hscanFailuresLeft = Number.POSITIVE_INFINITY;
    const { default: RedisStringsHandler } = await import(
      '../../../src/RedisStringsHandler'
    );
    const handler = new RedisStringsHandler({ keyPrefix: 'retry:' });
    await new Promise((r) => setTimeout(r, 50));

    const get = () => handler.get('key', { kind: 'FETCH' } as never);
    const missing = get();
    expect(await outcomeWithin(missing, 1_000)).toBe('resolved');
    expect(await missing).toBeNull();
    expect(redisState.getCalls).toBe(0);

    redisState.hscanFailuresLeft = 0;
    await vi.waitFor(
      async () => {
        await get();
        expect(redisState.getCalls).toBeGreaterThan(0);
      },
      { timeout: 5_000, interval: 200 },
    );
  });

  it('CacheComponentsHandler.get() misses fast while setup retries, then reads Redis', async () => {
    redisState.hscanFailuresLeft = Number.POSITIVE_INFINITY;
    vi.resetModules();
    const { getRedisCacheComponentsHandler } = await import('../../../src');
    const handler = getRedisCacheComponentsHandler({ keyPrefix: 'retry:' });
    await new Promise((r) => setTimeout(r, 50));

    const missing = handler.get('key', []);
    expect(await outcomeWithin(missing, 1_000)).toBe('resolved');
    expect(await missing).toBeUndefined();
    expect(redisState.getCalls).toBe(0);

    redisState.hscanFailuresLeft = 0;
    await vi.waitFor(
      async () => {
        await handler.get('key', []);
        expect(redisState.getCalls).toBeGreaterThan(0);
      },
      { timeout: 5_000, interval: 200 },
    );
  });

  it('CacheComponentsHandler.refreshTags() resolves and logs while setup retries', async () => {
    redisState.hscanFailuresLeft = Number.POSITIVE_INFINITY;
    vi.resetModules();
    const { getRedisCacheComponentsHandler } = await import('../../../src');
    const handler = getRedisCacheComponentsHandler({ keyPrefix: 'retry:' });
    await new Promise((r) => setTimeout(r, 50));

    expect(await outcomeWithin(handler.refreshTags(), 1_000)).toBe('resolved');
    const logged = vi
      .mocked(console.error)
      .mock.calls.map((call) => String(call[0]));
    expect(logged.some((line) => line.includes('refreshTags()'))).toBe(true);
  });
});
