import { z } from 'zod';

const key = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'lowercase key, letters, digits and dashes');

/**
 * A server blueprint: the roles and channels a community expects, by purpose. Applying it (plan, diff,
 * apply) is a later feature; for now this is the schema and an example.
 */
export const blueprintSchema = z.strictObject({
  roles: z.array(
    z.strictObject({
      key,
      name: z.string().min(1).max(100),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    }),
  ),
  categories: z.array(z.strictObject({ key, name: z.string().min(1).max(100) })),
  channels: z.array(
    z.strictObject({
      key,
      name: z.string().regex(/^[a-z0-9-]{1,100}$/, 'Discord channel name: lowercase, digits, dashes'),
      type: z.enum(['text', 'forum', 'announcement']),
      category: key.optional(),
      /** Role keys that may see the channel. Empty means everyone. */
      visibleTo: z.array(key).default([]),
    }),
  ),
});

export type Blueprint = z.output<typeof blueprintSchema>;

export function defineBlueprint(input: z.input<typeof blueprintSchema>): Blueprint {
  const result = blueprintSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid blueprint:\n${z.prettifyError(result.error)}`);
  }
  const roleKeys = new Set(result.data.roles.map((r) => r.key));
  const categoryKeys = new Set(result.data.categories.map((c) => c.key));
  for (const channel of result.data.channels) {
    if (channel.category && !categoryKeys.has(channel.category)) {
      throw new Error(`Invalid blueprint: channel "${channel.key}" uses unknown category "${channel.category}"`);
    }
    for (const role of channel.visibleTo) {
      if (!roleKeys.has(role)) throw new Error(`Invalid blueprint: channel "${channel.key}" uses unknown role "${role}"`);
    }
  }
  return result.data;
}
