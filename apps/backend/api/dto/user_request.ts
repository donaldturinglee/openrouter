import {z} from 'zod';

/** Request body for `POST /api/user/register`. */
export const registerUserRequestSchema = z.object({
  username: z.string(),
  password: z.string(),
  email: z.string(),
  verification_code: z.string().optional(),
  aff_code: z.string().optional(),
});

export type RegisterUserRequestDto = z.infer<typeof registerUserRequestSchema>;

/** Request body for `POST /api/user/login`. */
export const loginUserRequestSchema = z.object({
  email: z.string(),
  password: z.string().optional(),
  password_encrypted: z.string().optional(),
  encryption_key_id: z.string().optional(),
});

export type LoginUserRequestDto = z.infer<typeof loginUserRequestSchema>;

/** Request body for `POST /api/user/reset`. */
export const resetPasswordRequestSchema = z.object({
  email: z.string(),
  token: z.string(),
});

export type ResetPasswordRequestDto = z.infer<
  typeof resetPasswordRequestSchema
>;

/** Request body for `POST /api/user/self` (supports sidebar_modules, language, profile, and password change). */
export const updateSelfRequestSchema = z.object({
  username: z.string().optional(),
  display_name: z.string().optional(),
  original_password: z.string().optional(),
  password: z.string().optional(),
  sidebar_modules: z.unknown().optional(),
  language: z.string().optional(),
});

export type UpdateSelfRequestDto = z.infer<typeof updateSelfRequestSchema>;

/** Request body for `POST /api/user/setting`. */
export const updateUserSettingRequestSchema = z.object({
  notify_type: z.string(),
  quota_warning_threshold: z.number(),
  quota_warning_enabled: z.boolean().optional(),
  webhook_url: z.string().optional(),
  webhook_secret: z.string().optional(),
  notification_email: z.string().optional(),
  bark_url: z.string().optional(),
  gotify_url: z.string().optional(),
  gotify_token: z.string().optional(),
  gotify_priority: z.number().optional(),
  upstream_model_update_notify_enabled: z.boolean().optional(),
  channel_notify_enabled: z.boolean().optional(),
  accept_unset_model_ratio_model: z.boolean().optional().default(false),
  record_ip_log: z.boolean().optional().default(false),
});

export type UpdateUserSettingRequestDto = z.infer<
  typeof updateUserSettingRequestSchema
>;

/** Request body for admin `POST /api/user/` (`CreateUser`). */
export const adminCreateUserRequestSchema = z.object({
  username: z.string(),
  email: z.string(),
  password: z.string(),
  display_name: z.string().optional(),
  role: z.number().int().optional(),
  group: z.string().optional(),
  remark: z.string().optional(),
});

export type AdminCreateUserRequestDto = z.infer<
  typeof adminCreateUserRequestSchema
>;

/** Request body for admin `POST /api/user/:id` (`UpdateUser`, remapped from `PUT /api/user/` per Rule 6). */
export const adminUpdateUserRequestSchema = z.object({
  id: z.number().int().optional(),
  username: z.string(),
  display_name: z.string().optional(),
  password: z.string().optional(),
  group: z.string().optional(),
  remark: z.string().optional(),
  role: z.number().int().optional(),
});

export type AdminUpdateUserRequestDto = z.infer<
  typeof adminUpdateUserRequestSchema
>;

/** Request body for admin `POST /api/user/manage` (`ManageUser`). */
export const adminManageUserRequestSchema = z.object({
  id: z.number().int(),
  action: z.enum([
    'disable',
    'enable',
    'delete',
    'promote',
    'demote',
    'add_quota',
  ]),
  mode: z.enum(['add', 'subtract', 'override']).optional(),
  value: z.number().optional(),
});

export type AdminManageUserRequestDto = z.infer<
  typeof adminManageUserRequestSchema
>;
