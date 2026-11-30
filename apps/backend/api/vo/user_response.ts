import {USER_ROLE} from '../enums/user_role.js';
import {
  parseUserSetting,
  serializeUserSetting,
  type UserRow,
} from '../../services/user_service/domain/user.js';

/** Role-scoped console permissions embedded in `SelfUserVo`. */
export interface SelfUserPermissionsVo {
  readonly sidebar_settings: boolean;
  readonly sidebar_modules: Record<string, unknown>;
  readonly admin_permissions: Record<string, boolean>;
}

/** Authenticated self user view returned by `/api/user/self`, `/api/user/login`, and `/api/user/auth/refresh`. */
export interface SelfUserVo {
  readonly id: number;
  readonly username: string;
  readonly display_name: string;
  readonly has_password: boolean;
  readonly role: number;
  readonly status: number;
  readonly email: string;
  readonly github_id: string;
  readonly discord_id: string;
  readonly oidc_id: string;
  readonly wechat_id: string;
  readonly telegram_id: string;
  readonly linux_do_id: string;
  readonly group: string;
  readonly quota: number;
  readonly used_quota: number;
  readonly request_count: number;
  readonly aff_code: string;
  readonly aff_count: number;
  readonly aff_quota: number;
  readonly aff_history_quota: number;
  readonly inviter_id: number;
  readonly setting: string;
  readonly stripe_customer: string;
  readonly sidebar_modules: string;
  readonly permissions: SelfUserPermissionsVo;
}

/** Admin user view returned in `/api/user/`, `/api/user/search`, and `/api/user/:id` (`password` and `auth_version` omitted). */
export interface AdminUserVo {
  readonly id: number;
  readonly username: string;
  readonly display_name: string;
  readonly role: number;
  readonly status: number;
  readonly email: string;
  readonly github_id: string;
  readonly discord_id: string;
  readonly oidc_id: string;
  readonly wechat_id: string;
  readonly telegram_id: string;
  readonly linux_do_id: string;
  readonly group: string;
  readonly quota: number;
  readonly used_quota: number;
  readonly request_count: number;
  readonly aff_code: string;
  readonly aff_count: number;
  readonly aff_quota: number;
  readonly aff_history_quota: number;
  readonly inviter_id: number;
  readonly setting: string;
  readonly remark: string;
  readonly stripe_customer: string;
  readonly created_at: number;
  readonly last_login_at: number;
  readonly deleted_at: string | null;
}

function buildRolePermissions(role: number): SelfUserPermissionsVo {
  if (role === USER_ROLE.ROOT) {
    return {
      sidebar_settings: false,
      sidebar_modules: {},
      admin_permissions: {},
    };
  }
  if (role >= USER_ROLE.ADMIN) {
    return {
      sidebar_settings: true,
      sidebar_modules: {admin: {setting: false}},
      admin_permissions: {},
    };
  }
  return {
    sidebar_settings: true,
    sidebar_modules: {admin: false},
    admin_permissions: {},
  };
}

/** Formats a `UserRow` into `SelfUserVo` (`remark`, `password`, and `auth_version` stripped). */
export function buildSelfUserVo(user: UserRow): SelfUserVo {
  const parsed = parseUserSetting(user.setting);
  const settingStr = serializeUserSetting(user.setting);
  const sidebarModules =
    typeof parsed.sidebar_modules === 'string' ? parsed.sidebar_modules : '';

  return {
    id: user.id,
    username: user.username,
    display_name: user.displayName,
    has_password: user.password.trim() !== '',
    role: user.role,
    status: user.status,
    email: user.email,
    github_id: user.githubId,
    discord_id: user.discordId,
    oidc_id: user.oidcId,
    wechat_id: user.wechatId,
    telegram_id: user.telegramId,
    linux_do_id: user.linuxDoId,
    group: user.group,
    quota: user.quota,
    used_quota: user.usedQuota,
    request_count: user.requestCount,
    aff_code: user.affCode ?? '',
    aff_count: user.affCount,
    aff_quota: user.affQuota,
    aff_history_quota: user.affHistory,
    inviter_id: user.inviterId,
    setting: settingStr,
    stripe_customer: user.stripeCustomer,
    sidebar_modules: sidebarModules,
    permissions: buildRolePermissions(user.role),
  };
}

/** Formats a `UserRow` into `AdminUserVo` (`password` and `auth_version` stripped). */
export function buildAdminUserVo(user: UserRow): AdminUserVo {
  return {
    id: user.id,
    username: user.username,
    display_name: user.displayName,
    role: user.role,
    status: user.status,
    email: user.email,
    github_id: user.githubId,
    discord_id: user.discordId,
    oidc_id: user.oidcId,
    wechat_id: user.wechatId,
    telegram_id: user.telegramId,
    linux_do_id: user.linuxDoId,
    group: user.group,
    quota: user.quota,
    used_quota: user.usedQuota,
    request_count: user.requestCount,
    aff_code: user.affCode ?? '',
    aff_count: user.affCount,
    aff_quota: user.affQuota,
    aff_history_quota: user.affHistory,
    inviter_id: user.inviterId,
    setting: serializeUserSetting(user.setting),
    remark: user.remark,
    stripe_customer: user.stripeCustomer,
    created_at: user.createdAt,
    last_login_at: user.lastLoginAt,
    deleted_at: user.deletedAt ? user.deletedAt.toISOString() : null,
  };
}
