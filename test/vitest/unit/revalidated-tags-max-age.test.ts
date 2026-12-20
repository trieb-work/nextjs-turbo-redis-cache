import { setImmediate } from 'node:timers/promises';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTagHandler } from '../tagCleanupHandler';
import { startPausableRedisServer } from './utils/pausableRedisServer';

describe('revalidatedTagsMaxAgeMs', () => {
  let server: Awaited<ReturnType<typeof startPausableRedisServer>>;

  beforeAll(async () => {
    vi.stubEnv('SKIP_KEYSPACE_CONFIG_CHECK', 'TRUE');
    server = await startPausableRedisServer();
  });

  afterEach(() => {
    server.resume();
    server.received.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
  });

  function cleanupBatches() {
    return server.received
      .filter(([command]) => command === 'EVAL')
      .map((args) => args.filter((arg) => arg.startsWith('_N_T_/old')));
  }

  it('keeps old records by default', async () => {
    const { handler, tags, client } = await createTagHandler(
      server.url,
      'default:',
    );
    await tags.set('_N_T_/old', 1);
    await handler.revalidateTag('_N_T_/new');
    await setImmediate();
    await client.ping();
    expect(tags.get('_N_T_/old')).toBe(1);
    expect(cleanupBatches()).toEqual([]);
  });

  it('finishes invalidation while Redis holds the cleanup reply', async () => {
    const { handler, tags, client } = await createTagHandler(
      server.url,
      'stall:',
      60_000,
    );
    await tags.set('_N_T_/old', 1);
    server.pause(['EVAL']);
    await handler.revalidateTag('_N_T_/new');
    await vi.waitFor(() => expect(cleanupBatches()).toEqual([['_N_T_/old']]));
    expect(tags.has('_N_T_/new')).toBe(true);
    expect(tags.has('_N_T_/old')).toBe(true);

    await handler.revalidateTag('unrelated');
    await setImmediate();
    server.resume();
    await client.ping();
    expect(cleanupBatches()).toHaveLength(1);
  });

  it('keeps the record and retries after a rejected cleanup', async () => {
    const { handler, tags, client } = await createTagHandler(
      server.url,
      'retry:',
      60_000,
    );
    await tags.set('_N_T_/old', 1);
    const error = new Error('Redis denied cleanup');
    vi.spyOn(client, 'eval').mockRejectedValueOnce(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await handler.revalidateTag('_N_T_/new');
    await setImmediate();
    expect(log).toHaveBeenCalledWith(expect.any(String), error);
    expect(tags.get('_N_T_/old')).toBe(1);
    await handler.revalidateTag('_N_T_/again');
    await vi.waitFor(() => expect(cleanupBatches()).toEqual([['_N_T_/old']]));
  });

  it('limits each pass and advances past fresh records', async () => {
    const { handler, tags, client } = await createTagHandler(
      server.url,
      'batch:',
      60_000,
    );
    const now = Date.now();
    await Promise.all(
      Array.from({ length: 100 }, (_, i) => tags.set('_N_T_/fresh' + i, now)),
    );
    await Promise.all(
      Array.from({ length: 101 }, (_, i) => tags.set('_N_T_/old' + i, 1)),
    );

    async function invalidate() {
      await handler.revalidateTag('_N_T_/new');
      await setImmediate();
      await client.ping();
    }

    await invalidate();
    expect(cleanupBatches()).toEqual([]);
    await invalidate();
    expect(cleanupBatches().map((batch) => batch.length)).toEqual([100]);
    await invalidate();
    expect(cleanupBatches()[1]).toEqual(['_N_T_/old100']);
  });
});
