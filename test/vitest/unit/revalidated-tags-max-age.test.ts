import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import RedisStringsHandler from '../../../src/RedisStringsHandler';
import { startPausableRedisServer } from './utils/pausableRedisServer';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('revalidatedTagsMaxAgeMs', () => {
  let server: Awaited<ReturnType<typeof startPausableRedisServer>>;

  beforeAll(async () => {
    vi.stubEnv('SKIP_KEYSPACE_CONFIG_CHECK', 'TRUE');
    server = await startPausableRedisServer();
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
  });

  async function revalidateOldThenNew(revalidatedTagsMaxAgeMs?: number) {
    const handler = new RedisStringsHandler({
      redisUrl: server.url,
      database: 0,
      keyPrefix: 'max-age:',
      redisGetDeduplication: false,
      revalidatedTagsMaxAgeMs,
    });
    await handler.revalidateTag('_N_T_/old');
    await tick(60);
    await handler.revalidateTag('_N_T_/new');
    const records = (
      handler as unknown as { revalidatedTagsMap: Map<string, number> }
    ).revalidatedTagsMap;
    return [...records.entries()].map(([tag]) => tag);
  }

  it('revalidateTag() removes the tag records older than the max age', async () => {
    expect(await revalidateOldThenNew(50)).toEqual(['_N_T_/new']);
  });

  it('keeps all tag records when the option is not set', async () => {
    expect(await revalidateOldThenNew()).toEqual(['_N_T_/old', '_N_T_/new']);
  });
});
