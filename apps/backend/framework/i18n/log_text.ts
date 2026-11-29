/** Chinese translations for core server log templates when DEFAULT_LANGUAGE starts with "zh". */
const LOG_TEXT_ZH_CN: Readonly<Record<string, string>> = {
  'using PostgreSQL as database': '数据库使用 PostgreSQL',
  'Database pinged successfully': '数据库连通性检测成功',
  'system is already initialized at: %s': '系统已于 %s 完成初始化',
  'system is not initialized, but root user exists':
    '系统未标记初始化，但已存在超级管理员账户，正在自动回填初始化记录',
  'system is not initialized and no root user exists':
    '系统尚未初始化且不存在超级管理员账户',
  'received signal: %s, shutting down...': '收到退出信号: %s，正在优雅关闭...',
  'server forced to shutdown: %s': '服务强制退出: %s',
  'server exited': '服务已安全退出',
  'group ratio not found: %s': '未找到分组倍率: %s',
  'model price not found: %s': '未找到模型固定价格: %s',
  'slow SQL query (%dms): %s': '慢 SQL 查询 (%dms): %s',
  'cleaned up %d expired body cache files': '已清理 %d 个过期请求体缓存文件',
  'Valkey connected successfully': 'Valkey 连接成功',
};

let useChineseLogs = false;

/**
 * Configures the server log language based on DEFAULT_LANGUAGE.
 * Any value starting with "zh" selects Chinese log lines; everything else uses English.
 */
export function setLogLanguage(language: string | undefined): void {
  const normalized = (language ?? '').trim().toLowerCase();
  useChineseLogs = normalized.startsWith('zh');
}

/** Returns whether server log localization is currently set to Chinese. */
export function isChineseLogLanguage(): boolean {
  return useChineseLogs;
}

function formatPrintf(template: string, args: readonly unknown[]): string {
  let argIndex = 0;
  return template.replace(/%(%|s|d|v|q|\.\d+f)/g, (token): string => {
    if (token === '%%') {
      return '%';
    }
    if (argIndex >= args.length) {
      return token;
    }
    const value = args[argIndex++];
    if (token === '%q') {
      return JSON.stringify(String(value));
    }
    if (token === '%d') {
      const num = Number(value);
      return Number.isNaN(num) ? 'NaN' : String(Math.trunc(num));
    }
    if (token.startsWith('%.') && token.endsWith('f')) {
      const digits = Number(token.slice(2, -1));
      const num = Number(value);
      return Number.isNaN(num) ? 'NaN' : num.toFixed(digits);
    }
    return String(value);
  });
}

/**
 * Formats a server log line in Chinese or English according to DEFAULT_LANGUAGE.
 */
export function logText(format: string, ...args: unknown[]): string {
  const activeTemplate = useChineseLogs
    ? (LOG_TEXT_ZH_CN[format] ?? format)
    : format;
  return formatPrintf(activeTemplate, args);
}
