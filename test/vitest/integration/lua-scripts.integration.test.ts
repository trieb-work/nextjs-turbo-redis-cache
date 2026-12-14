import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient } from 'redis';
import { compareAndUnlink } from '../../../src/utils/compareAndUnlink';

// Runs the Lua scripts on a real Redis. The unit tests use mocks that only
// imitate the scripts.
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

describe('Lua scripts on a real Redis', () => {
  let client: ReturnType<typeof createClient>;
  let prefix: string;

  beforeEach(async () => {
    prefix = `lua-test:${randomUUID()}:`;
    client = createClient({ url: redisUrl });
    await client.connect();
  });

  afterEach(async () => {
    for await (const keys of client.scanIterator({ MATCH: `${prefix}*` })) {
      const list = ([] as string[]).concat(keys);
      if (list.length > 0) await client.unlink(list);
    }
    await client.disconnect();
  });

  it('compareAndUnlink deletes the key only while it holds the expected value', async () => {
    const key = `${prefix}entry`;
    await client.set(key, 'v1');

    expect(await compareAndUnlink(client, key, 'v2')).toBe(false);
    expect(await client.get(key)).toBe('v1');

    expect(await compareAndUnlink(client, key, 'v1')).toBe(true);
    expect(await client.exists(key)).toBe(0);

    expect(await compareAndUnlink(client, key, 'v1')).toBe(false);
  });
});
