import {lazy, type ComponentType} from 'react';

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

const LazySetupWizard = lazy(async () => {
  const {SetupWizard} = await import('@/features/setup/SetupWizard');
  return {default: SetupWizard};
});

const LazySignIn = lazy(async () => {
  const {SignInPage} = await import('@/features/auth/SignInPage');
  return {default: SignInPage};
});

const LazySignUp = lazy(async () => {
  const {SignUpPage} = await import('@/features/auth/SignUpPage');
  return {default: SignUpPage};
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

const LazyModelRankings = lazy(async () => {
  const {ModelRankingsPage} =
    await import('@/features/pricing/ModelRankingsAndDetailPages');
  return {default: ModelRankingsPage};
});

const LazyPricingModelDetail = lazy(async () => {
  const {PricingModelDetailPage} =
    await import('@/features/pricing/ModelRankingsAndDetailPages');
  return {default: PricingModelDetailPage};
});

const LazySystemInfo = lazy(async () => {
  const {SystemInfoPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: SystemInfoPage};
});

const LazyIoNetDeployments = lazy(async () => {
  const {IoNetDeploymentsPage} =
    await import('@/features/operations/ClusterAndPeripheralPages');
  return {default: IoNetDeploymentsPage};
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

const LazyModelsMetadata = lazy(async () => {
  const {ModelsMetadataPage} =
    await import('@/features/models/ModelsMetadataPage');
  return {default: ModelsMetadataPage};
});

const LazyVendors = lazy(async () => {
  const {VendorsPage} = await import('@/features/models/VendorsPage');
  return {default: VendorsPage};
});

const LazyPlayground = lazy(async () => {
  const {PlaygroundPage} = await import('@/features/playground/PlaygroundPage');
  return {default: PlaygroundPage};
});

const LazyUsageLogs = lazy(async () => {
  const {UsageLogsPage} = await import('@/features/usage-logs/UsageLogsPage');
  return {default: UsageLogsPage};
});

const LazyAuditLogs = lazy(async () => {
  const {AuditLogsPage} = await import('@/features/usage-logs/AuditLogsPage');
  return {default: AuditLogsPage};
});

const LazyTaskLogs = lazy(async () => {
  const {TaskLogsPage} = await import('@/features/usage-logs/TaskLogsPage');
  return {default: TaskLogsPage};
});

const LazyDrawingLogs = lazy(async () => {
  const {DrawingLogsPage} =
    await import('@/features/usage-logs/DrawingLogsPage');
  return {default: DrawingLogsPage};
});

const LazyTaskPlugins = lazy(async () => {
  const {TaskPluginsPage} = await import('@/features/plugins/TaskPluginsPage');
  return {default: TaskPluginsPage};
});

const LazyRequestProcessing = lazy(async () => {
  const {RequestProcessingPage} =
    await import('@/features/plugins/RequestProcessingPage');
  return {default: RequestProcessingPage};
});

const LazyPluginOauthCallback = lazy(async () => {
  const {PluginOauthCallbackPage} =
    await import('@/features/plugins/PluginOauthCallbackPage');
  return {default: PluginOauthCallbackPage};
});

const LazyPricing = lazy(async () => {
  const {PricingPage} = await import('@/features/pricing/PricingPage');
  return {default: PricingPage};
});

const LazySystemSettings = lazy(async () => {
  const {SystemSettingsPage} =
    await import('@/features/system-settings/SystemSettingsPage');
  return {default: SystemSettingsPage};
});

const LazyWallet = lazy(async () => {
  const {WalletPage} = await import('@/features/wallet/WalletPage');
  return {default: WalletPage};
});

const LazyRedemptionCodes = lazy(async () => {
  const {RedemptionCodesPage} =
    await import('@/features/redemptions/RedemptionCodesPage');
  return {default: RedemptionCodesPage};
});

const LazySubscriptionsAdmin = lazy(async () => {
  const {SubscriptionsAdminPage} =
    await import('@/features/subscriptions/SubscriptionsAdminPage');
  return {default: SubscriptionsAdminPage};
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
    key: 'pricing',
    path: '/pricing',
    component: LazyPricing,
    layout: 'root',
  },
  {
    key: 'pricing-detail',
    path: '/pricing/:modelId',
    component: LazyPricingModelDetail,
    layout: 'root',
  },
  {
    key: 'rankings',
    path: '/rankings',
    component: LazyModelRankings,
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
    key: 'setup',
    path: '/setup',
    component: LazySetupWizard,
    layout: 'root',
  },
  {
    key: 'sign-in',
    path: '/sign-in',
    component: LazySignIn,
    layout: 'root',
  },
  {
    key: 'sign-up',
    path: '/sign-up',
    component: LazySignUp,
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
    key: 'oauth-plugin-callback',
    path: '/oauth/plugin/:key/callback',
    component: LazyPluginOauthCallback,
    layout: 'authenticated',
    minRole: 10,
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
    key: 'dashboard',
    path: '/dashboard',
    component: LazyDashboardOverview,
    layout: 'authenticated',
  },
  {
    key: 'dashboard-overview',
    path: '/dashboard/overview',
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
  {
    key: 'playground',
    path: '/playground',
    component: LazyPlayground,
    layout: 'authenticated',
  },
  {
    key: 'usage-logs-common',
    path: '/usage-logs/common',
    component: LazyUsageLogs,
    layout: 'authenticated',
  },
  {
    key: 'usage-logs-audit',
    path: '/usage-logs/audit',
    component: LazyAuditLogs,
    layout: 'authenticated',
  },
  {
    key: 'usage-logs-task',
    path: '/usage-logs/task',
    component: LazyTaskLogs,
    layout: 'authenticated',
  },
  {
    key: 'usage-logs-drawing',
    path: '/usage-logs/drawing',
    component: LazyDrawingLogs,
    layout: 'authenticated',
  },
  {
    key: 'profile',
    path: '/profile',
    component: LazyProfile,
    layout: 'authenticated',
  },
  {
    key: 'wallet',
    path: '/wallet',
    component: LazyWallet,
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
    key: 'models-metadata',
    path: '/models/metadata',
    component: LazyModelsMetadata,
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
    key: 'models-deployments',
    path: '/models/deployments',
    component: LazyIoNetDeployments,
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
    key: 'redemption-codes',
    path: '/redemption-codes',
    component: LazyRedemptionCodes,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'subscriptions',
    path: '/subscriptions',
    component: LazySubscriptionsAdmin,
    layout: 'authenticated',
    minRole: 10,
  },
  {
    key: 'task-plugins',
    path: '/task-plugins',
    component: LazyTaskPlugins,
    layout: 'authenticated',
    minRole: 100,
  },
  {
    key: 'request-processing',
    path: '/request-processing',
    component: LazyRequestProcessing,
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
