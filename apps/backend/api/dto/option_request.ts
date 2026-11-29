import {z} from 'zod';

/** Schema for a single option update request on POST /api/option/. */
export const singleOptionUpdateSchema = z.object({
  key: z.string().min(1),
  value: z.unknown(),
});

/** Schema for a batch option update request on POST /api/option/. */
export const batchOptionUpdateSchema = z.object({
  options: z.union([
    z.record(z.string(), z.unknown()),
    z.array(singleOptionUpdateSchema),
  ]),
});

/** Request body accepted by POST /api/option/. */
export const optionUpdateRequestSchema = z.union([
  singleOptionUpdateSchema,
  batchOptionUpdateSchema,
]);

/** Parsed request body for POST /api/option/. */
export type OptionUpdateRequest = z.infer<typeof optionUpdateRequestSchema>;
