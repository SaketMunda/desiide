import { ContextRef } from '@desiide/protocol';
import * as z from 'zod';

/** A context attachment shown as a chip. `ref` is exactly what goes into `task.create`. */
export const PromptChip = z.strictObject({
  ref: ContextRef,
  /** Short text on the chip, e.g. `app.ts:12-30`. */
  label: z.string().min(1).max(200),
  /** Tooltip: the full workspace path. */
  detail: z.string().max(4096),
  /** Characters of context this chip adds, for the token estimate. Absent when unknown. */
  chars: z.int().nonnegative().optional(),
});
export type PromptChip = z.infer<typeof PromptChip>;
