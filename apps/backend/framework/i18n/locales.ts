import type {BackendLanguage} from '../../api/enums/language.js';

/** Translation dictionary for backend-localized strings (relay errors, emails, notifications, default token name). */
export const BACKEND_LOCALES: Readonly<
  Record<BackendLanguage, Readonly<Record<string, string>>>
> = {
  en: {
    'common.database_error': 'Database error, please contact the administrator',
    'auth.user_banned': 'User has been banned',
    'token.get_info_failed': 'Failed to get token info, please try again later',
    'token.invalid': 'Invalid token',
    'token.not_provided': 'Token not provided',
    'token.status_unavailable': 'This token status is unavailable',
    'auth.client_ip_unresolved': 'Unable to resolve the client IP address',
    'auth.token_ip_not_allowed':
      "Your IP address is not on this token's allowlist",
    'auth.token_group_forbidden': 'No permission to access group {{.Group}}',
    'auth.token_group_deprecated': 'Group {{.Group}} has been deprecated',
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
    'distributor.group_access_denied': 'No permission to access this group',
    'distributor.get_channel_failed':
      'Failed to get available channel for model {{.Model}} under group {{.Group}} (distributor): {{.Error}}',
    'distributor.no_available_channel':
      'No available channel for model {{.Model}} under group {{.Group}} (distributor)',
    'distributor.no_available_channel_task_plugin':
      'No available channel for model {{.Model}} under group {{.Group}}: the model is claimed by a task plugin, which has no enabled channel serving it (distributor)',
    'distributor.invalid_request_parse_model': 'unable to parse model',
    'quota.user_insufficient':
      'Insufficient user quota, remaining quota: {{.Remaining}}',
    'quota.pre_consume_insufficient':
      'Not enough quota to pre-consume for this request: {{.Remaining}} remaining, {{.Required}} required',
    'quota.subscription_insufficient':
      'Subscription quota is insufficient or no subscription is configured: {{.Error}}',
    'relay.model_price_not_configured':
      'Model {{.Model}} has not been priced by the administrator yet. Please contact the site administrator to enable this model.',
    'relay.model_price_not_configured_admin':
      'Model {{.Model}} price not configured. Go to System Settings → Operation Settings to enable self-use mode, or configure the model price in System Settings → Group & Model Pricing.',
    'relay.task_usage_price_unsupported':
      'Model {{.Model}} uses a task usage expression; configure ordinary relay pricing and separate plugin billing expressions',
    'relay.shared_task_price_needs_override':
      'Model {{.Model}} shares its billing expression with task plugin {{.Plugin}}; configure a separate plugin billing expression before using ordinary relay pricing',
    'relay.task_price_not_configured':
      'Model {{.Model}} has no task price for plugin {{.Plugin}}; set a separate price for this plugin in model pricing',
    'relay.task_channel_disabled': 'The channel of this task has been disabled',
    'relay.group_saturated':
      'The current group is at capacity. Please try again later, or upgrade your account for better service.',
    'relay.group_upstream_saturated':
      'The upstream of the current group is at capacity. Please try again later',
    'relay.retry_get_channel_failed':
      'Failed to get available channel for model {{.Model}} under group {{.Group}} (retry): {{.Error}}',
    'relay.retry_no_available_channel':
      'No available channel for model {{.Model}} under group {{.Group}} (retry)',
    'relay.access_token_unsupported': 'Access tokens are not supported here',
    'relay.request_rejected': 'Request rejected by policy',
    'relay.request_plugin_failed': 'A request plugin failed',
    'relay.response_rejected': 'Response stopped by policy',
    'user.default_token_name': "{{.Username}}'s initial token",
    'email.verification.subject': '{{.SystemName}} email verification',
    'email.verification.greeting':
      'Hello, you are verifying your email address for {{.SystemName}}.',
    'email.verification.code':
      'Your verification code is: <strong>{{.Code}}</strong>',
    'email.verification.validity':
      'The verification code is valid for {{.Minutes}} minutes. If you did not request it, please ignore this email.',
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
    'notify.subscription_quota_low_title':
      'Your subscription quota is running low',
    'notify.quota_low_bark':
      '{{.Prompt}}, remaining quota: {{.Quota}}. Please top up soon',
    'notify.quota_low_gotify':
      '{{.Prompt}}. Your remaining quota is {{.Quota}}. Please top up soon.',
    'notify.quota_low_email':
      "{{.Prompt}}. Your remaining quota is {{.Quota}}. Top up soon to keep using the service.<br/>Top-up link: <a href='{{.Link}}'>{{.Link}}</a>",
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
    'channel.notify_scheduled_subject':
      'Channel "{{.Name}}" (#{{.Id}}) plugin notification',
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
    'auth.token_group_forbidden': '无权访问 {{.Group}} 分组',
    'auth.token_group_deprecated': '分组 {{.Group}} 已被弃用',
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
    'distributor.group_access_denied': '无权访问该分组',
    'distributor.get_channel_failed':
      '获取分组 {{.Group}} 下模型 {{.Model}} 的可用渠道失败（distributor）：{{.Error}}',
    'distributor.no_available_channel':
      '分组 {{.Group}} 下模型 {{.Model}} 无可用渠道（distributor）',
    'distributor.no_available_channel_task_plugin':
      '分组 {{.Group}} 下模型 {{.Model}} 无可用渠道：该模型由任务插件认领，但当前没有启用的渠道可服务此模型（distributor）',
    'distributor.invalid_request_parse_model': '无法解析模型',
    'quota.user_insufficient': '用户额度不足, 剩余额度: {{.Remaining}}',
    'quota.pre_consume_insufficient':
      '预扣费额度失败, 用户剩余额度: {{.Remaining}}, 需要预扣费额度: {{.Required}}',
    'quota.subscription_insufficient': '订阅额度不足或未配置订阅: {{.Error}}',
    'relay.model_price_not_configured':
      '模型 {{.Model}} 的价格尚未由管理员配置，暂时无法使用，请联系站点管理员开启该模型；Model {{.Model}} has not been priced by the administrator yet. Please contact the site administrator to enable this model.',
    'relay.model_price_not_configured_admin':
      '模型 {{.Model}} 的价格未配置。请前往「系统设置 → 运营设置」开启自用模式，或在「系统设置 → 分组与模型定价设置」中为该模型配置价格；Model {{.Model}} price not configured. Go to System Settings → Operation Settings to enable self-use mode, or configure the model price in System Settings → Group & Model Pricing.',
    'relay.task_usage_price_unsupported':
      '模型 {{.Model}} 使用了任务用量表达式；请为普通转发配置常规定价，并为插件单独配置计费表达式',
    'relay.shared_task_price_needs_override':
      '模型 {{.Model}} 与任务插件 {{.Plugin}} 共用了计费表达式；请先为插件配置独立的计费表达式，再使用普通转发定价',
    'relay.task_price_not_configured':
      '模型 {{.Model}} 没有插件 {{.Plugin}} 的任务价格，请在模型定价中为该插件单独设置价格',
    'relay.task_channel_disabled': '该任务所属渠道已被禁用',
    'relay.group_saturated':
      '当前分组负载已饱和，请稍后再试，或升级账户以提升服务质量。',
    'relay.group_upstream_saturated': '当前分组上游负载已饱和，请稍后再试',
    'relay.retry_get_channel_failed':
      '获取分组 {{.Group}} 下模型 {{.Model}} 的可用渠道失败（retry）: {{.Error}}',
    'relay.retry_no_available_channel':
      '分组 {{.Group}} 下模型 {{.Model}} 的可用渠道不存在（retry）',
    'relay.access_token_unsupported': '暂不支持使用 access token',
    'relay.request_rejected': '请求被策略拒绝',
    'relay.request_plugin_failed': '请求处理插件执行失败',
    'relay.response_rejected': '回复被策略中止',
    'user.default_token_name': '{{.Username}}的初始令牌',
    'email.verification.subject': '{{.SystemName}}邮箱验证邮件',
    'email.verification.greeting': '您好，你正在进行{{.SystemName}}邮箱验证。',
    'email.verification.code': '您的验证码为: <strong>{{.Code}}</strong>',
    'email.verification.validity':
      '验证码 {{.Minutes}} 分钟内有效，如果不是本人操作，请忽略。',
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
    'notify.subscription_quota_low_title': '您的订阅额度即将用尽',
    'notify.quota_low_bark': '{{.Prompt}}，剩余额度：{{.Quota}}，请及时充值',
    'notify.quota_low_gotify':
      '{{.Prompt}}，当前剩余额度为 {{.Quota}}，请及时充值。',
    'notify.quota_low_email':
      "{{.Prompt}}，当前剩余额度为 {{.Quota}}，为了不影响您的使用，请及时充值。<br/>充值链接：<a href='{{.Link}}'>{{.Link}}</a>",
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
    'channel.notify_scheduled_subject': '渠道“{{.Name}}” (#{{.Id}}) 插件通知',
  },
  'zh-TW': {
    'common.database_error': '資料庫出錯，請聯繫管理員',
    'auth.user_banned': '使用者已被封禁',
    'token.get_info_failed': '獲取令牌資訊失敗，請稍後重試',
    'token.invalid': '無效的令牌',
    'token.not_provided': '未提供令牌',
    'token.status_unavailable': '該令牌狀態不可用',
    'auth.client_ip_unresolved': '無法解析用戶端 IP 位址',
    'auth.token_ip_not_allowed': '您的 IP 不在令牌允許存取的清單中',
    'auth.token_group_forbidden': '無權存取 {{.Group}} 分組',
    'auth.token_group_deprecated': '分組 {{.Group}} 已被棄用',
    'auth.channel_select_forbidden': '一般使用者不支援指定管道',
    'rate_limit.reached':
      '您已達到請求數限制：{{.Minutes}}分鐘內最多請求{{.Max}}次',
    'rate_limit.total_reached':
      '您已達到總請求數限制：{{.Minutes}}分鐘內最多請求{{.Max}}次，包括失敗次數，請檢查您的請求是否正確',
    'distributor.invalid_request': '無效的請求，{{.Error}}',
    'distributor.invalid_channel_id': '無效的管道 Id',
    'distributor.channel_disabled': '該管道已被禁用',
    'distributor.token_no_model_access': '該令牌無權存取任何模型',
    'distributor.token_model_forbidden': '該令牌無權存取模型 {{.Model}}',
    'distributor.model_name_required': '未指定模型名稱，模型名稱不能為空',
    'distributor.invalid_playground_request':
      '無效的playground請求，{{.Error}}',
    'distributor.group_access_denied': '無權存取該分組',
    'distributor.get_channel_failed':
      '獲取分組 {{.Group}} 下模型 {{.Model}} 的可用管道失敗（distributor）：{{.Error}}',
    'distributor.no_available_channel':
      '分組 {{.Group}} 下模型 {{.Model}} 無可用管道（distributor）',
    'distributor.no_available_channel_task_plugin':
      '分組 {{.Group}} 下模型 {{.Model}} 無可用管道：該模型由任務插件認領，但目前沒有啟用的管道可服務此模型（distributor）',
    'distributor.invalid_request_parse_model': '無法解析模型',
    'quota.user_insufficient': '使用者額度不足，剩餘額度：{{.Remaining}}',
    'quota.pre_consume_insufficient':
      '預扣費額度失敗，使用者剩餘額度：{{.Remaining}}，需要預扣費額度：{{.Required}}',
    'quota.subscription_insufficient': '訂閱額度不足或未設定訂閱：{{.Error}}',
    'relay.model_price_not_configured':
      '模型 {{.Model}} 的價格尚未由管理員設定，暫時無法使用，請聯絡站點管理員開啟該模型',
    'relay.model_price_not_configured_admin':
      '模型 {{.Model}} 的價格未設定。請前往「系統設定 → 營運設定」開啟自用模式，或在「系統設定 → 分組與模型定價設定」中為該模型設定價格',
    'relay.task_usage_price_unsupported':
      '模型 {{.Model}} 使用了任務用量表達式；請為一般轉發設定常規定價，並為插件單獨設定計費表達式',
    'relay.shared_task_price_needs_override':
      '模型 {{.Model}} 與任務插件 {{.Plugin}} 共用了計費表達式；請先為插件設定獨立的計費表達式，再使用一般轉發定價',
    'relay.task_price_not_configured':
      '模型 {{.Model}} 沒有插件 {{.Plugin}} 的任務價格，請在模型定價中為該插件單獨設定價格',
    'relay.task_channel_disabled': '該任務所屬管道已被停用',
    'relay.group_saturated':
      '目前分組負載已飽和，請稍後再試，或升級帳戶以提升服務品質。',
    'relay.group_upstream_saturated': '目前分組上游負載已飽和，請稍後再試',
    'relay.retry_get_channel_failed':
      '獲取分組 {{.Group}} 下模型 {{.Model}} 的可用管道失敗（retry）：{{.Error}}',
    'relay.retry_no_available_channel':
      '分組 {{.Group}} 下模型 {{.Model}} 的可用管道不存在（retry）',
    'relay.access_token_unsupported': '暫不支援使用 access token',
    'relay.request_rejected': '請求被策略拒絕',
    'relay.request_plugin_failed': '請求處理插件執行失敗',
    'relay.response_rejected': '回覆被策略中止',
    'user.default_token_name': '{{.Username}}的初始令牌',
    'email.verification.subject': '{{.SystemName}}電子郵件驗證',
    'email.verification.greeting':
      '您好，您正在進行{{.SystemName}}電子郵件驗證。',
    'email.verification.code': '您的驗證碼為: <strong>{{.Code}}</strong>',
    'email.verification.validity':
      '驗證碼 {{.Minutes}} 分鐘內有效，如果不是本人操作，請忽略。',
    'email.password_reset.subject': '{{.SystemName}}密碼重設',
    'email.password_reset.greeting':
      '您好，您正在進行{{.SystemName}}密碼重設。',
    'email.password_reset.link':
      "點擊 <a href='{{.Link}}'>此處</a> 進行密碼重設。",
    'email.password_reset.link_fallback':
      '如果連結無法點擊，請嘗試點擊下面的連結或將其複製到瀏覽器中開啟：<br> {{.Link}}',
    'email.password_reset.validity':
      '重設連結 {{.Minutes}} 分鐘內有效，如果不是本人操作，請忽略。',
    'email.binding.subject': '{{.SystemName}}電子郵件綁定確認',
    'email.binding.new_intro': '請確認將此電子郵件地址綁定到您的帳戶。',
    'email.binding.old_intro':
      '您的帳戶正在申請更換電子郵件地址，請確認替換目前的電子郵件。',
    'email.binding.code': '驗證碼：<strong>{{.Code}}</strong>',
    'email.binding.new_validity':
      '驗證碼 {{.Minutes}} 分鐘內有效。如果不是您本人操作，請勿將驗證碼告訴任何人。',
    'email.binding.old_validity':
      '驗證碼 {{.Minutes}} 分鐘內有效。如果不是您本人操作，請勿將驗證碼告訴任何人，並聯絡管理員。',
    'email.security_notice.subject': '{{.SystemName}}帳戶安全提醒',
    'email.security_notice.changed': '您的帳戶安全設定有變動：{{.Event}}。',
    'email.security_notice.advice':
      '如果不是您本人操作，請開啟帳戶安全設定，登出其他工作階段，並聯絡管理員。',
    'email.security_event.password_updated': '密碼已修改',
    'email.security_event.email_change_requested': '已申請更換電子郵件地址',
    'email.security_event.email_changed': '電子郵件地址已更換',
    'email.security_event.email_confirmed': '電子郵件地址已確認',
    'email.security_event.login_linked': '已綁定登入帳號 {{.Provider}}',
    'email.security_event.login_unlinked': '已解綁登入帳號',
    'email.security_event.wechat_linked': '已綁定微信帳號',
    'notify.quota_low_title': '您的額度即將用盡',
    'notify.subscription_quota_low_title': '您的訂閱額度即將用盡',
    'notify.quota_low_bark': '{{.Prompt}}，剩餘額度：{{.Quota}}，請及時儲值',
    'notify.quota_low_gotify':
      '{{.Prompt}}，目前剩餘額度為 {{.Quota}}，請及時儲值。',
    'notify.quota_low_email':
      "{{.Prompt}}，目前剩餘額度為 {{.Quota}}，為了不影響您的使用，請及時儲值。<br/>儲值連結：<a href='{{.Link}}'>{{.Link}}</a>",
    'channel.notify_disabled_subject': '管道「{{.Name}}」（#{{.Id}}）已被停用',
    'channel.notify_disabled_content':
      '管道「{{.Name}}」（#{{.Id}}）已被停用，原因：{{.Reason}}',
    'channel.notify_enabled_subject': '管道「{{.Name}}」（#{{.Id}}）已被啟用',
    'channel.notify_enabled_content': '管道「{{.Name}}」（#{{.Id}}）已被啟用',
    'channel.test_completed_subject': '管道測試完成',
    'channel.test_completed_content': '所有管道測試已完成',
    'channel.response_time_exceeded':
      '回應時間 {{.Seconds}}s 超過閾值 {{.Threshold}}s',
    'channel.upstream_update_notify_subject': '上游模型巡檢通知',
    'channel.upstream_update_summary':
      '上游模型巡检摘要：檢測管道 {{.Checked}} 個，發現變更 {{.Changed}} 個，新增 {{.Added}} 個，刪除 {{.Removed}} 個，自動同步新增 {{.AutoAdded}} 個，失敗 {{.Failed}} 個。',
    'channel.upstream_update_changed_channels':
      '變更管道明細（顯示 {{.Shown}}/{{.Total}}）：',
    'channel.upstream_update_more_channels': '其餘 {{.Count}} 個管道已省略',
    'channel.upstream_update_added_models':
      '新增模型範例（顯示 {{.Shown}}/{{.Total}}）：{{.Models}}',
    'channel.upstream_update_removed_models':
      '刪除模型範例（顯示 {{.Shown}}/{{.Total}}）：{{.Models}}',
    'channel.upstream_update_failed_channels':
      '失敗管道 ID（顯示 {{.Shown}}/{{.Total}}）：{{.Ids}}',
    'channel.upstream_update_more_omitted': '（其餘 {{.Count}} 個已省略）',
    'channel.notify_scheduled_subject': '渠道「{{.Name}}」(#{{.Id}}) 外掛通知',
  },
};
