import {lazy, type ComponentType} from 'react';

import {LoadingPage} from '@/components/feedback/AppLoadingScreen';
import {LogsPage} from '@/features/usage-logs/LogsPage';
import {LOG_TABS} from '@/features/usage-logs/logTabs';

/** Metadata for a lazily loaded top-level or nested route. */
export interface Route {
  key: string;
  path: string;
  component: ComponentType;
  layout?: 'root' | 'authenticated';
  minRole?: number;
}

const LazyHome = lazy(async () => {
  const {Home} = await import('@/features/home/Home');
  return {default: Home};
});

const LazySignIn = lazy(async () => {
  const {SignInPage} = await import('@/features/auth/SignInPage');
  return {default: SignInPage};
});

const LazyForgotPassword = lazy(async () => {
  const {ForgotPasswordPage} =
    await import('@/features/auth/ForgotPasswordPage');
  return {default: ForgotPasswordPage};
});

const LazyPasswordResetConfirm = lazy(async () => {
  const {PasswordResetConfirmPage} =
    await import('@/features/auth/PasswordResetConfirmPage');
  return {default: PasswordResetConfirmPage};
});

const LazyOtpVerify = lazy(async () => {
  const {OtpVerifyPage} = await import('@/features/auth/OtpVerifyPage');
  return {default: OtpVerifyPage};
});

const LazyOauthCallback = lazy(async () => {
  const {OauthCallbackPage} = await import('@/features/auth/OauthCallbackPage');
  return {default: OauthCallbackPage};
});

const LazyDashboardOverview = lazy(async () => {
  const {DashboardOverview} =
    await import('@/features/dashboard/DashboardOverview');
  return {default: DashboardOverview};
});

const LazyDashboardModels = lazy(async () => {
  const {DashboardModelsPage} =
    await import('@/features/dashboard/DashboardPages');
  return {default: DashboardModelsPage};
});

const LazyDashboardFlow = lazy(async () => {
  const {DashboardFlowPage} =
    await import('@/features/dashboard/DashboardPages');
  return {default: DashboardFlowPage};
});

const LazyDashboardUsers = lazy(async () => {
  const {DashboardUsersPage} =
    await import('@/features/dashboard/DashboardPages');
  return {default: DashboardUsersPage};
});

const LazyPricingModelDetail = lazy(async () => {
  const {PricingModelDetailPage} =
    await import('@/features/pricing/PricingModelDetailPage');
  return {default: PricingModelDetailPage};
});

const LazySystemInfo = lazy(async () => {
  const {SystemInfoPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: SystemInfoPage};
});

const LazyAbout = lazy(async () => {
  const {AboutPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: AboutPage};
});

const LazyPrivacyPolicy = lazy(async () => {
  const {PrivacyPolicyPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: PrivacyPolicyPage};
});

const LazyUserAgreement = lazy(async () => {
  const {UserAgreementPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: UserAgreementPage};
});

const LazyChat2Link = lazy(async () => {
  const {Chat2LinkPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: Chat2LinkPage};
});

const LazyEmbeddedChat = lazy(async () => {
  const {EmbeddedChatPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: EmbeddedChatPage};
});

const LazySystemSettingsDrillIn = lazy(async () => {
  const {SystemSettingsDrillInPage} =
    await import('@/features/system-settings/SystemSettingsDrillIn');
  return {default: SystemSettingsDrillInPage};
});

const LazyProfile = lazy(async () => {
  const {ProfilePage} = await import('@/features/profile/ProfilePage');
  return {default: ProfilePage};
});

const LazySecurity = lazy(async () => {
  const {SecurityPage} = await import('@/features/security/SecurityPage');
  return {default: SecurityPage};
});

const LazyUsers = lazy(async () => {
  const {UsersPage} = await import('@/features/users/UsersPage');
  return {default: UsersPage};
});

const LazyKeys = lazy(async () => {
  const {KeysPage} = await import('@/features/keys/KeysPage');
  return {default: KeysPage};
});

const LazyChannels = lazy(async () => {
  const {ChannelsPage} = await import('@/features/channels/ChannelsPage');
  return {default: ChannelsPage};
});

const LazyModels = lazy(async () => {
  const {ModelsPage} = await import('@/features/models/ModelsPage');
  return {default: ModelsPage};
});

const LazyVendors = lazy(async () => {
  const {VendorsPage} = await import('@/features/models/VendorsPage');
  return {default: VendorsPage};
});

const LazyRules = lazy(async () => {
  const {RulesPage} = await import('@/features/rules/RulesPage');
  return {default: RulesPage};
});

const LazySystemSettings = lazy(async () => {
  const {SystemSettingsPage} =
    await import('@/features/system-settings/SystemSettingsPage');
  return {default: SystemSettingsPage};
});

const LazyUnauthorized = lazy(async () => {
  const {UnauthorizedErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: UnauthorizedErrorPage};
});

const LazyForbidden = lazy(async () => {
  const {ForbiddenErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: ForbiddenErrorPage};
});

const LazyNotFound = lazy(async () => {
  const {NotFoundErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: NotFoundErrorPage};
});

const LazyInternalServerError = lazy(async () => {
  const {InternalServerErrorPage} =
    await import('@/features/errors/ErrorPages');
  return {default: InternalServerErrorPage};
});

const LazyMaintenance = lazy(async () => {
  const {MaintenanceErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: MaintenanceErrorPage};
});

const LazyConsoleError = lazy(async () => {
  const {ConsoleErrorRoutePage} = await import('@/features/errors/ErrorPages');
  return {default: ConsoleErrorRoutePage};
});

/**
 * Every page the app serves through Phase 1, lazily loaded by domain.
 */
export const ROUTES = [
  {
    key: 'home',
    path: '/',
    component: LazyHome,
    layout: 'root',
  },
  {
    key: 'about',
    path: '/about',
    component: LazyAbout,
    layout: 'root',
  },
  {
    key: 'privacy-policy',
    path: '/privacy-policy',
    component: LazyPrivacyPolicy,
    layout: 'root',
  },
  {
    key: 'user-agreement',
    path: '/user-agreement',
    component: LazyUserAgreement,
    layout: 'root',
  },
  {
    key: 'signin',
    path: '/signin',
    component: LazySignIn,
    layout: 'root',
  },
  {
    key: 'forgot-password',
    path: '/forgot-password',
    component: LazyForgotPassword,
    layout: 'root',
  },
  {
    key: 'user-reset',
    path: '/user/reset',
    component: LazyPasswordResetConfirm,
    layout: 'root',
  },
  {
    key: 'otp',
    path: '/otp',
    component: LazyOtpVerify,
    layout: 'root',
  },
  {
    key: 'oauth-wechat',
    path: '/oauth',
    component: LazyOauthCallback,
    layout: 'root',
  },
  {
    key: 'oauth-provider',
    path: '/oauth/:provider',
    component: LazyOauthCallback,
    layout: 'root',
  },
  {
    key: 'error-401',
    path: '/401',
    component: LazyUnauthorized,
    layout: 'root',
  },
  {
    key: 'error-403',
    path: '/403',
    component: LazyForbidden,
    layout: 'root',
  },
  {
    key: 'error-404',
    path: '/404',
    component: LazyNotFound,
    layout: 'root',
  },
  {
    key: 'error-500',
    path: '/500',
    component: LazyInternalServerError,
    layout: 'root',
  },
  {
    key: 'error-503',
    path: '/503',
    component: LazyMaintenance,
    layout: 'root',
  },
  {
    key: 'loading',
    path: '/loading',
    component: LoadingPage,
    layout: 'root',
  },
  {
    key: 'overview',
    path: '/overview',
    component: LazyDashboardOverview,
    layout: 'authenticated',
  },
  {
    key: 'dashboard-models',
    path: '/dashboard/models',
    component: LazyDashboardModels,
    layout: 'authenticated',
  },
  {
    key: 'dashboard-flow',
    path: '/dashboard/flow',
    component: LazyDashboardFlow,
    layout: 'authenticated',
  },
  {
    key: 'dashboard-users',
    path: '/dashboard/users',
    component: LazyDashboardUsers,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'chat2link',
    path: '/chat2link',
    component: LazyChat2Link,
    layout: 'authenticated',
  },
  {
    key: 'embedded-chat',
    path: '/chat/:chatId',
    component: LazyEmbeddedChat,
    layout: 'authenticated',
  },
  ...LOG_TABS.map(({key, path}) => ({
    key: `usage-logs-${key}`,
    path,
    component: LogsPage,
    layout: 'authenticated' as const,
  })),
  {
    key: 'profile',
    path: '/profile',
    component: LazyProfile,
    layout: 'authenticated',
  },
  {
    key: 'security',
    path: '/security',
    component: LazySecurity,
    layout: 'authenticated',
  },
  {
    key: 'keys',
    path: '/keys',
    component: LazyKeys,
    layout: 'authenticated',
  },
  {
    key: 'channels',
    path: '/channels',
    component: LazyChannels,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'models',
    path: '/models',
    component: LazyModels,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'models-detail',
    path: '/models/detail/:modelId',
    component: LazyPricingModelDetail,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'models-vendors',
    path: '/models/vendors',
    component: LazyVendors,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'users',
    path: '/users',
    component: LazyUsers,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'rules',
    path: '/rules',
    component: LazyRules,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'system-info',
    path: '/system-info',
    component: LazySystemInfo,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'system-settings',
    path: '/system-settings',
    component: LazySystemSettings,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'system-settings-category',
    path: '/system-settings/:category',
    component: LazySystemSettingsDrillIn,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'system-settings-section',
    path: '/system-settings/:category/:section',
    component: LazySystemSettingsDrillIn,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'authenticated-error',
    path: '/errors/:error',
    component: LazyConsoleError,
    layout: 'authenticated',
  },
] as const satisfies readonly Route[];

export {LazyInternalServerError, LazyNotFound};
