import {z} from 'zod';

/** Request body schema for POST /api/setup. */
export const setupRequestSchema = z.object({
  username: z.string().optional(),
  password: z.string().optional(),
  confirmPassword: z.string().optional(),
  SelfUseModeEnabled: z.boolean().optional().default(false),
  DemoSiteEnabled: z.boolean().optional().default(false),
});

/** Request payload accepted by POST /api/setup. */
export type SetupRequest = z.infer<typeof setupRequestSchema>;
