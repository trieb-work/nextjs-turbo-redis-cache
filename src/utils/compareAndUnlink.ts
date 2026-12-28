import { createHash } from 'node:crypto';

/**
 * Atomically delete `key` only if its current value still equals `expected`.
 * GET then UNLINK would race: another instance can SET a replacement in between.
 */
const COMPARE_AND_UNLINK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('UNLINK', KEYS[1])
end
return 0
`;

// Redis can hash the current value inside the script. Only large values
// justify hashing on both sides to avoid a second copy on the wire.
const DIGEST_THRESHOLD_BYTES = 16 * 1024;
const COMPARE_DIGEST_AND_UNLINK = `
local current = redis.call('GET', KEYS[1])
if current and redis.sha1hex(current) == ARGV[1] then
  return redis.call('UNLINK', KEYS[1])
end
return 0
`;

type EvalClient = {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
};

export async function compareAndUnlink(
  client: EvalClient,
  key: string,
  expected: string,
): Promise<boolean> {
  const useDigest = Buffer.byteLength(expected) >= DIGEST_THRESHOLD_BYTES;
  const deleted = await client.eval(
    useDigest ? COMPARE_DIGEST_AND_UNLINK : COMPARE_AND_UNLINK,
    {
      keys: [key],
      arguments: [
        useDigest
          ? createHash('sha1').update(expected).digest('hex')
          : expected,
      ],
    },
  );
  return deleted === 1 || deleted === 1n;
}
