import { z } from 'zod';
import { okJson, type InternalApi } from './internal-api.js';

const FLAGS_TTL_MS = 30_000;
const flagsSchema = z.object({ items: z.array(z.object({ key: z.string(), enabled: z.boolean() })) });

/** Says whether a feature flag of bp-ops is on. It keeps the last answer when ops cannot be reached, and starts off. */
export function createFlags(api: InternalApi, now: () => number = Date.now) {
  let enabled = new Set<string>();
  let readAt = -Infinity;
  return async (key: string): Promise<boolean> => {
    if (now() - readAt >= FLAGS_TTL_MS) {
      try {
        const { items } = flagsSchema.parse(await okJson(await api('flags.read', '/internal/feature-flags')));
        enabled = new Set(items.filter((flag) => flag.enabled).map((flag) => flag.key));
        readAt = now();
      } catch {
        return enabled.has(key);
      }
    }
    return enabled.has(key);
  };
}

export type IsEnabled = ReturnType<typeof createFlags>;
