import type {BackendLanguage} from '../../api/enums/language.js';

/** Translation dictionary for backend-localized strings (relay errors, emails, notifications, default token name). */
export const BACKEND_LOCALES: Readonly<
  Record<BackendLanguage, Readonly<Record<string, string>>>
> = {
  'en-US': {
    'common.database_error': 'Database error, please contact the administrator',
    'auth.user_banned': 'User has been banned',
    'token.get_info_failed': 'Failed to get token info, please try again later',
    'token.invalid': 'Invalid token',
    'token.not_provided': 'Token not provided',
    'token.status_unavailable': 'This token status is unavailable',
    'auth.client_ip_unresolved': 'Unable to resolve the client IP address',
    'auth.token_ip_not_allowed':
      "Your IP address is not on this token's allowlist",
    'auth.channel_select_forbidden': 'Regular users cannot specify a channel',
    'rate_limit.reached':
      'You have reached the request limit: maximum {{.Max}} requests in {{.Minutes}} minutes',
    'rate_limit.total_reached':
      'You have reached the total request limit: maximum {{.Max}} requests in {{.Minutes}} minutes, including failed attempts. Please check that your requests are correct',
    'distributor.invalid_request': 'Invalid request: {{.Error}}',
    'distributor.invalid_channel_id': 'Invalid channel ID',
    'distributor.channel_disabled': 'This channel has been disabled',
    'distributor.token_no_model_access':
      'This token has no access to any models',
    'distributor.token_model_forbidden':
      'This token has no access to model {{.Model}}',
    'distributor.model_name_required':
      'Model name not specified, model name cannot be empty',
    'distributor.invalid_playground_request':
      'Invalid playground request: {{.Error}}',
    'distributor.get_channel_failed':
      'Failed to get available channel for model {{.Model}} (distributor): {{.Error}}',
    'distributor.no_available_channel':
      'No available channel for model {{.Model}} (distributor)',
    'distributor.invalid_request_parse_model': 'unable to parse model',
    'quota.user_insufficient':
      'Insufficient user quota, remaining quota: {{.Remaining}}',
    'quota.pre_consume_insufficient':
      'Not enough quota to pre-consume for this request: {{.Remaining}} remaining, {{.Required}} required',
    'relay.model_price_not_configured':
      'Model {{.Model}} has not been priced by the administrator yet. Please contact the site administrator to enable this model.',
    'relay.model_price_not_configured_admin':
      'Model {{.Model}} price not configured. Please configure the model price in System Settings → Model Pricing.',
    'relay.task_channel_disabled': 'The channel of this task has been disabled',
    'relay.retry_get_channel_failed':
      'Failed to get available channel for model {{.Model}} (retry): {{.Error}}',
    'relay.retry_no_available_channel':
      'No available channel for model {{.Model}} (retry)',
    'relay.access_token_unsupported': 'Access tokens are not supported here',
    'relay.request_rejected': 'Request rejected by policy',
    'relay.request_plugin_failed': 'A request plugin failed',
    'relay.response_rejected': 'Response stopped by policy',
    'user.default_token_name': "{{.Username}}'s initial token",
    'email.password_reset.subject': '{{.SystemName}} password reset',
    'email.password_reset.greeting':
      'Hello, you are resetting your password for {{.SystemName}}.',
    'email.password_reset.link':
      "Click <a href='{{.Link}}'>here</a> to reset your password.",
    'email.password_reset.link_fallback':
      'If the link does not open, copy the link below into your browser:<br> {{.Link}}',
    'email.password_reset.validity':
      'The reset link is valid for {{.Minutes}} minutes. If you did not request it, please ignore this email.',
    'email.binding.subject': '{{.SystemName}} — Confirm your email address',
    'email.binding.new_intro':
      'Confirm linking this email address to your account.',
    'email.binding.old_intro':
      'A change to your account email address was requested. Confirm replacing your current address.',
    'email.binding.code': 'Verification code: <strong>{{.Code}}</strong>',
    'email.binding.new_validity':
      'This code expires in {{.Minutes}} minutes. If you did not request this change, do not share this code.',
    'email.binding.old_validity':
      'This code expires in {{.Minutes}} minutes. If you did not request this change, do not share this code and contact your administrator.',
    'email.security_notice.subject':
      '{{.SystemName}} — Account security notification',
    'email.security_notice.changed':
      'Your account security settings have changed: {{.Event}}.',
    'email.security_notice.advice':
      'If you did not make this change, open your account security settings, revoke other login sessions, and contact your administrator.',
    'email.security_event.password_updated': 'Password updated',
    'email.security_event.email_change_requested':
      'A change of your email address was requested',
    'email.security_event.email_changed': 'Email address changed',
    'email.security_event.email_confirmed': 'Email address confirmed',
    'email.security_event.login_linked': 'Login account linked: {{.Provider}}',
    'email.security_event.login_unlinked': 'Login account unlinked',
    'email.security_event.wechat_linked': 'WeChat account linked',
    'notify.quota_low_title': 'Your quota is running low',
    'notify.quota_low_bark':
      '{{.Prompt}}, remaining quota: {{.Quota}}. Contact your administrator for additional quota',
    'notify.quota_low_gotify':
      '{{.Prompt}}. Your remaining quota is {{.Quota}}. Contact your administrator for additional quota.',
    'notify.quota_low_email':
      "{{.Prompt}}. Your remaining quota is {{.Quota}}. Contact your administrator for additional quota.<br/>View balance: <a href='{{.Link}}'>{{.Link}}</a>",
    'channel.notify_disabled_subject':
      'Channel "{{.Name}}" (#{{.Id}}) has been disabled',
    'channel.notify_disabled_content':
      'Channel "{{.Name}}" (#{{.Id}}) has been disabled. Reason: {{.Reason}}',
    'channel.notify_enabled_subject':
      'Channel "{{.Name}}" (#{{.Id}}) has been enabled',
    'channel.notify_enabled_content':
      'Channel "{{.Name}}" (#{{.Id}}) has been enabled',
    'channel.test_completed_subject': 'Channel test completed',
    'channel.test_completed_content': 'All channel tests have completed',
    'channel.response_time_exceeded':
      'response time {{.Seconds}}s exceeds the threshold of {{.Threshold}}s',
    'channel.upstream_update_notify_subject': 'Upstream model check notice',
    'channel.upstream_update_summary':
      'Upstream model check summary: {{.Checked}} channels checked, {{.Changed}} changed, {{.Added}} models added, {{.Removed}} models removed, {{.AutoAdded}} added automatically, {{.Failed}} failed.',
    'channel.upstream_update_changed_channels':
      'Changed channels (showing {{.Shown}}/{{.Total}}):',
    'channel.upstream_update_more_channels': '{{.Count}} more channels omitted',
    'channel.upstream_update_added_models':
      'Added model examples (showing {{.Shown}}/{{.Total}}): {{.Models}}',
    'channel.upstream_update_removed_models':
      'Removed model examples (showing {{.Shown}}/{{.Total}}): {{.Models}}',
    'channel.upstream_update_failed_channels':
      'Failed channel IDs (showing {{.Shown}}/{{.Total}}): {{.Ids}}',
    'channel.upstream_update_more_omitted': ' ({{.Count}} more omitted)',
  },
  'zh-CN': {
    'common.database_error': '数据库出错，请联系管理员',
    'auth.user_banned': '用户已被封禁',
    'token.get_info_failed': '获取令牌信息失败，请稍后重试',
    'token.invalid': '无效的令牌',
    'token.not_provided': '未提供令牌',
    'token.status_unavailable': '该令牌状态不可用',
    'auth.client_ip_unresolved': '无法解析客户端 IP 地址',
    'auth.token_ip_not_allowed': '您的 IP 不在令牌允许访问的列表中',
    'auth.channel_select_forbidden': '普通用户不支持指定渠道',
    'rate_limit.reached':
      '您已达到请求数限制：{{.Minutes}}分钟内最多请求{{.Max}}次',
    'rate_limit.total_reached':
      '您已达到总请求数限制：{{.Minutes}}分钟内最多请求{{.Max}}次，包括失败次数，请检查您的请求是否正确',
    'distributor.invalid_request': '无效的请求，{{.Error}}',
    'distributor.invalid_channel_id': '无效的渠道 Id',
    'distributor.channel_disabled': '该渠道已被禁用',
    'distributor.token_no_model_access': '该令牌无权访问任何模型',
    'distributor.token_model_forbidden': '该令牌无权访问模型 {{.Model}}',
    'distributor.model_name_required': '未指定模型名称，模型名称不能为空',
    'distributor.invalid_playground_request':
      '无效的playground请求，{{.Error}}',
    'distributor.get_channel_failed':
      '获取模型 {{.Model}} 的可用渠道失败（distributor）：{{.Error}}',
    'distributor.no_available_channel':
      '模型 {{.Model}} 无可用渠道（distributor）',
    'distributor.invalid_request_parse_model': '无法解析模型',
    'quota.user_insufficient': '用户额度不足, 剩余额度: {{.Remaining}}',
    'quota.pre_consume_insufficient':
      '预扣费额度失败, 用户剩余额度: {{.Remaining}}, 需要预扣费额度: {{.Required}}',
    'relay.model_price_not_configured':
      '模型 {{.Model}} 尚未定价，暂时无法使用，请联系站点管理员启用该模型。',
    'relay.model_price_not_configured_admin':
      '模型 {{.Model}} 尚未定价，请前往「系统设置 → 模型定价与阶梯计费表达式」配置价格。',
    'relay.task_channel_disabled': '该任务所属渠道已被禁用',
    'relay.retry_get_channel_failed':
      '获取模型 {{.Model}} 的可用渠道失败（retry）: {{.Error}}',
    'relay.retry_no_available_channel':
      '模型 {{.Model}} 的可用渠道不存在（retry）',
    'relay.access_token_unsupported': '暂不支持使用 access token',
    'relay.request_rejected': '请求被策略拒绝',
    'relay.request_plugin_failed': '请求处理插件执行失败',
    'relay.response_rejected': '回复被策略中止',
    'user.default_token_name': '{{.Username}}的初始令牌',
    'email.password_reset.subject': '{{.SystemName}}密码重置',
    'email.password_reset.greeting':
      '您好，你正在进行{{.SystemName}}密码重置。',
    'email.password_reset.link':
      "点击 <a href='{{.Link}}'>此处</a> 进行密码重置。",
    'email.password_reset.link_fallback':
      '如果链接无法点击，请尝试点击下面的链接或将其复制到浏览器中打开：<br> {{.Link}}',
    'email.password_reset.validity':
      '重置链接 {{.Minutes}} 分钟内有效，如果不是本人操作，请忽略。',
    'email.binding.subject': '{{.SystemName}}邮箱绑定确认',
    'email.binding.new_intro': '请确认将此邮箱地址绑定到您的账户。',
    'email.binding.old_intro':
      '您的账户正在申请更换邮箱地址，请确认替换当前邮箱。',
    'email.binding.code': '验证码：<strong>{{.Code}}</strong>',
    'email.binding.new_validity':
      '验证码 {{.Minutes}} 分钟内有效。如果不是您本人操作，请勿把验证码告诉任何人。',
    'email.binding.old_validity':
      '验证码 {{.Minutes}} 分钟内有效。如果不是您本人操作，请勿把验证码告诉任何人，并联系管理员。',
    'email.security_notice.subject': '{{.SystemName}}账户安全提醒',
    'email.security_notice.changed': '您的账户安全设置有变动：{{.Event}}。',
    'email.security_notice.advice':
      '如果不是您本人操作，请打开账户安全设置，退出其他会话，并联系管理员。',
    'email.security_event.password_updated': '密码已修改',
    'email.security_event.email_change_requested': '已申请更换邮箱地址',
    'email.security_event.email_changed': '邮箱地址已更换',
    'email.security_event.email_confirmed': '邮箱地址已确认',
    'email.security_event.login_linked': '已绑定登录账号 {{.Provider}}',
    'email.security_event.login_unlinked': '已解绑登录账号',
    'email.security_event.wechat_linked': '已绑定微信账号',
    'notify.quota_low_title': '您的额度即将用尽',
    'notify.quota_low_bark':
      '{{.Prompt}}，剩余额度：{{.Quota}}，如需增加额度，请联系管理员',
    'notify.quota_low_gotify':
      '{{.Prompt}}，当前剩余额度为 {{.Quota}}，如需增加额度，请联系管理员。',
    'notify.quota_low_email':
      "{{.Prompt}}，当前剩余额度为 {{.Quota}}，如需增加额度，请联系管理员。<br/>查看余额：<a href='{{.Link}}'>{{.Link}}</a>",
    'channel.notify_disabled_subject': '通道「{{.Name}}」（#{{.Id}}）已被禁用',
    'channel.notify_disabled_content':
      '通道「{{.Name}}」（#{{.Id}}）已被禁用，原因：{{.Reason}}',
    'channel.notify_enabled_subject': '通道「{{.Name}}」（#{{.Id}}）已被启用',
    'channel.notify_enabled_content': '通道「{{.Name}}」（#{{.Id}}）已被启用',
    'channel.test_completed_subject': '通道测试完成',
    'channel.test_completed_content': '所有通道测试已完成',
    'channel.response_time_exceeded':
      '响应时间 {{.Seconds}}s 超过阈值 {{.Threshold}}s',
    'channel.upstream_update_notify_subject': '上游模型巡检通知',
    'channel.upstream_update_summary':
      '上游模型巡检摘要：检测渠道 {{.Checked}} 个，发现变更 {{.Changed}} 个，新增 {{.Added}} 个，删除 {{.Removed}} 个，自动同步新增 {{.AutoAdded}} 个，失败 {{.Failed}} 个。',
    'channel.upstream_update_changed_channels':
      '变更渠道明细（展示 {{.Shown}}/{{.Total}}）：',
    'channel.upstream_update_more_channels': '其余 {{.Count}} 个渠道已省略',
    'channel.upstream_update_added_models':
      '新增模型示例（展示 {{.Shown}}/{{.Total}}）：{{.Models}}',
    'channel.upstream_update_removed_models':
      '删除模型示例（展示 {{.Shown}}/{{.Total}}）：{{.Models}}',
    'channel.upstream_update_failed_channels':
      '失败渠道 ID（展示 {{.Shown}}/{{.Total}}）：{{.Ids}}',
    'channel.upstream_update_more_omitted': '（其余 {{.Count}} 个已省略）',
  },
};
