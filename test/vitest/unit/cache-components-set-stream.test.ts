import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const hoisted = vi.hoisted(() => {
  const store = new Map<string, { value: string; ttl?: number }>();
  return { store };
});

vi.mock('redis', () => {
  const createClient = () => ({
    isReady: true,
    isOpen: true,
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
      isOpen: true,
      isReady: true,
    })),
    get: vi.fn(
      async (_opts: unknown, key: string) =>
        hoisted.store.get(key)?.value ?? null,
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
    set: vi.fn(
      async (key: string, value: string, options?: { EX?: number }) => {
        hoisted.store.set(key, { value, ttl: options?.EX });
        return 'OK';
      },
    ),
  });

  return {
    createClient,
    commandOptions: vi.fn((opts) => opts),
  };
});

const KEY_PREFIX = 'stream:';

function entry(value: ReadableStream<Uint8Array>) {
  return {
    value,
    tags: ['tag-a'],
    stale: 1,
    timestamp: Date.now(),
    expire: 3600,
    revalidate: 60,
  };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('RedisCacheComponentsHandler.set() stream handling', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    hoisted.store.clear();
    vi.resetModules();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createHandler() {
    const { getRedisCacheComponentsHandler } = await import(
      '../../../src/CacheComponentsHandler'
    );
    return getRedisCacheComponentsHandler({
      keyPrefix: KEY_PREFIX,
      redisGetDeduplication: false,
    });
  }

  it('stores every chunk of a multi-chunk stream and get() returns the same bytes', async () => {
    const chunks = ['<div>', 'cached ', 'payload', '</div>'];
    const handler = await createHandler();

    await handler.set(
      'multi',
      Promise.resolve(
        entry(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(new TextEncoder().encode(chunk));
              }
              controller.close();
            },
          }),
        ),
      ),
    );

    const stored = JSON.parse(hoisted.store.get(KEY_PREFIX + 'multi')!.value);
    expect(Buffer.from(stored.value, 'base64').toString()).toBe(
      chunks.join(''),
    );

    const cached = await handler.get('multi', []);
    expect(cached).toBeDefined();
    expect(await readAll(cached!.value)).toBe(chunks.join(''));
  });

  it.each([
    { name: 'empty', chunks: [], base64: '', expire: 0, ttl: undefined },
    {
      name: 'multi-chunk binary',
      chunks: [
        [0, 255],
        [128, 65],
      ],
      base64: 'AP+AQQ==',
      expire: 3600,
      ttl: 3600,
    },
  ])(
    'preserves the Redis format, expiry and bytes of a $name stream',
    async ({ chunks, base64, expire, ttl }) => {
      const handler = await createHandler();
      const input = entry(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(Uint8Array.from(chunk));
            }
            controller.close();
          },
        }),
      );
      input.expire = expire;

      await handler.set('item', Promise.resolve(input));

      const stored = hoisted.store.get(KEY_PREFIX + 'item')!;
      expect(stored.ttl).toBe(ttl);
      expect(JSON.parse(stored.value)).toEqual({ ...input, value: base64 });

      const cached = await handler.get('item', []);
      expect(cached?.value).toBeInstanceOf(ReadableStream);
      const bytes = await new Response(cached!.value).arrayBuffer();
      expect(new Uint8Array(bytes)).toEqual(Uint8Array.from(chunks.flat()));
    },
  );

  it('stores nothing and rejects with the stream error when the stream fails during reading', async () => {
    const handler = await createHandler();

    await expect(
      handler.set(
        'broken',
        Promise.resolve(
          entry(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial'));
                controller.error(new Error('render failed'));
              },
            }),
          ),
        ),
      ),
    ).rejects.toThrow('render failed');

    expect(hoisted.store.has(KEY_PREFIX + 'broken')).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });
});
