import {
  DesktopRegular,
  WeatherMoonRegular,
  WeatherSunnyRegular,
} from '@gamecrafters/base-ui-icons';
import {
  ActionList,
  ActionMenu,
  IconButton,
  useTheme,
} from '@gamecrafters/base-ui/react';
import {useEffect} from 'react';

import {useTranslation} from '@/stores/locale';
import {useThemeStore} from '@/stores/theme';

/** Theme switcher menu (`Light`, `Dark`, `System`) integrated with `@gamecrafters/base-ui` `ThemeProvider`. */
export function ThemeSwitch() {
  const {t} = useTranslation();
  const colorMode = useThemeStore((state) => state.colorMode);
  const setColorMode = useThemeStore((state) => state.setColorMode);
  const {colorScheme} = useTheme();

  const resolvedScheme = colorScheme === 'dark' ? 'dark' : 'light';

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    document.documentElement.classList.remove('light', 'dark');
    document.documentElement.classList.add(resolvedScheme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        'content',
        resolvedScheme === 'dark' ? '#020817' : '#ffffff',
      );
    }
  }, [resolvedScheme]);

  const ActiveIcon =
    resolvedScheme === 'dark' ? WeatherMoonRegular : WeatherSunnyRegular;

  return (
    <ActionMenu>
      <ActionMenu.Anchor>
        <IconButton
          variant="invisible"
          icon={ActiveIcon}
          aria-label={t('Toggle theme')}
        />
      </ActionMenu.Anchor>
      <ActionMenu.Overlay align="end">
        <ActionList selectionVariant="single">
          <ActionList.Item
            selected={colorMode === 'light' || colorMode === 'day'}
            onSelect={() => setColorMode('light')}
          >
            <ActionList.LeadingVisual>
              <WeatherSunnyRegular size={16} />
            </ActionList.LeadingVisual>
            {t('Light')}
          </ActionList.Item>
          <ActionList.Item
            selected={colorMode === 'dark' || colorMode === 'night'}
            onSelect={() => setColorMode('dark')}
          >
            <ActionList.LeadingVisual>
              <WeatherMoonRegular size={16} />
            </ActionList.LeadingVisual>
            {t('Dark')}
          </ActionList.Item>
          <ActionList.Item
            selected={colorMode === 'auto'}
            onSelect={() => setColorMode('auto')}
          >
            <ActionList.LeadingVisual>
              <DesktopRegular size={16} />
            </ActionList.LeadingVisual>
            {t('System')}
          </ActionList.Item>
        </ActionList>
      </ActionMenu.Overlay>
    </ActionMenu>
  );
}
