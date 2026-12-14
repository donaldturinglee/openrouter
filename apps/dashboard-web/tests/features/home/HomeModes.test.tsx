import {LocaleProvider, ThemeProvider} from '@gamecrafters/base-ui/react';
import {fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router';
import {describe, expect, it, vi} from 'vitest';

import {Home} from '@/features/home/Home';
import {classifyHomeContentMode} from '@/features/home/contentFormat';
import {useLocaleStore} from '@/stores/locale';

function renderHomeWithProviders(overrideContent: string) {
  return render(
    <LocaleProvider locale="en-US">
      <ThemeProvider colorMode="light">
        <MemoryRouter>
          <Home overrideContent={overrideContent} />
        </MemoryRouter>
      </ThemeProvider>
    </LocaleProvider>,
  );
}

describe('Home 4-mode rendering and iframe postMessage contract', () => {
  it('classifies empty, URL, HTML, and Markdown home content accurately', () => {
    expect(classifyHomeContentMode('')).toBe('marketing');
    expect(classifyHomeContentMode('https://landing.example.com')).toBe(
      'iframe',
    );
    expect(classifyHomeContentMode('<section><h1>Hello</h1></section>')).toBe(
      'html',
    );
    expect(
      classifyHomeContentMode('# Welcome to OpenRouter\n\nBody text'),
    ).toBe('markdown');
  });

  it('renders Markdown content when HomePageContent is Markdown', () => {
    renderHomeWithProviders('# Markdown Landing Heading\n\nGateway ready.');

    expect(screen.getByTestId('markdown-home')).toHaveTextContent(
      'Markdown Landing Heading',
    );
  });

  it('sanitizes and mounts HTML content inside an isolated Shadow DOM', () => {
    renderHomeWithProviders(
      '<div class="hero-box"><h2>Isolated Custom HTML</h2></div><script>window.__evil = true;</script>',
    );

    const host = screen.getByTestId('isolated-html-home');
    expect(host.shadowRoot).not.toBeNull();
    expect(host.shadowRoot?.innerHTML).toContain('Isolated Custom HTML');
    expect(host.shadowRoot?.innerHTML).not.toContain('<script');
  });

  it('embeds external URLs in an iframe and syncs themeMode and lang via postMessage', () => {
    useLocaleStore.getState().setLanguage('zh-CN');
    renderHomeWithProviders('https://portal.example.com/welcome');

    const iframe = screen.getByTitle('自定义首页') as HTMLIFrameElement;
    expect(iframe).toHaveAttribute('src', 'https://portal.example.com/welcome');

    const postMessageSpy = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      value: {postMessage: postMessageSpy},
      configurable: true,
    });

    fireEvent.load(iframe);

    expect(postMessageSpy).toHaveBeenCalledWith({themeMode: 'light'}, '*');
    expect(postMessageSpy).toHaveBeenCalledWith({lang: 'zh-CN'}, '*');
    useLocaleStore.getState().setLanguage('en-US');
  });
});
