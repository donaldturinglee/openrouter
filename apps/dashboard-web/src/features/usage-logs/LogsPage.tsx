import {Heading, Spinner, Tabs} from '@gamecrafters/base-ui/react';
import {Activity, Suspense, useEffect, useRef} from 'react';
import {matchPath, useLocation, useNavigate} from 'react-router';

import {LOG_TABS} from '@/features/usage-logs/logTabs';
import {useTranslation} from '@/stores/locale';

export function LogsPage() {
  const {t} = useTranslation();
  const {pathname, search} = useLocation();
  const navigate = useNavigate();
  const active = LOG_TABS.find((tab) => matchPath(tab.path, pathname))!;
  const searches = useRef(new Map<string, string>());
  const selectedKey = useRef(active.key);

  // Keep each log's filters separate while switching within this page.
  useEffect(() => {
    selectedKey.current = active.key;
    searches.current.set(active.key, search);
  }, [active.key, search]);

  function selectTab(key: string) {
    // Tabs selects on both pointer down and focus before navigation commits.
    if (key === selectedKey.current) return;
    const tab = LOG_TABS.find((item) => item.key === key);
    if (tab) {
      selectedKey.current = key;
      void navigate({pathname: tab.path, search: searches.current.get(key)});
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <Heading as="h1" size="large">
        {t('Logs')}
      </Heading>
      <Tabs value={active.key} onChange={selectTab}>
        <Tabs.List aria-label={t('Logs')} className="overflow-x-auto">
          {LOG_TABS.map(({key, labelKey}) => (
            <Tabs.Tab
              key={key}
              value={key}
              className="max-sm:flex-1 max-sm:px-1"
            >
              {t(labelKey)}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        {LOG_TABS.map(({key, component: Panel}) => (
          <Tabs.Panel key={key} value={key}>
            <Activity mode={key === active.key ? 'visible' : 'hidden'}>
              <Suspense
                fallback={
                  <div className="flex justify-center py-8">
                    <Spinner />
                  </div>
                }
              >
                <Panel />
              </Suspense>
            </Activity>
          </Tabs.Panel>
        ))}
      </Tabs>
    </div>
  );
}
