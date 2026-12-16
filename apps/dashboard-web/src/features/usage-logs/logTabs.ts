import {lazy} from 'react';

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

export const LOG_TABS = [
  {key: 'common', labelKey: 'Usage Logs', component: LazyUsageLogs},
  {key: 'audit', labelKey: 'Audit Logs', component: LazyAuditLogs},
  {key: 'task', labelKey: 'Task Logs', component: LazyTaskLogs},
  {key: 'drawing', labelKey: 'Drawing Logs', component: LazyDrawingLogs},
].map((tab) => ({...tab, path: `/usage-logs/${tab.key}`}));
