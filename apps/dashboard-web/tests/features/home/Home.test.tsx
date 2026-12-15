import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it} from 'vitest';

import {Home} from '@/features/home/Home';

describe('Home', () => {
  it('names the app in its top-level heading', () => {
    render(<Home />);

    expect(screen.getByRole('heading', {level: 1})).toHaveTextContent(
      'OpenRouter',
    );
  });

  it('supports OpenRouter-style featured model routing, drop-in SDK switching, and leaderboard filtering', () => {
    render(<Home />);

    // Default featured model routed in the Hero composer is Claude Sonnet 4.5
    expect(screen.getByTestId('hero-routed-model')).toHaveTextContent(
      'Claude Sonnet 4.5',
    );
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      "model: 'claude-sonnet-4-5-20250929'",
    );

    // Select GPT-5 from the Featured Models stack
    fireEvent.click(screen.getByTestId('featured-model-gpt-5'));
    expect(screen.getByTestId('hero-routed-model')).toHaveTextContent('GPT-5');
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      "model: 'gpt-5'",
    );

    // Type a custom prompt in the Hero composer and switch SDK tabs (Python / cURL)
    fireEvent.change(
      screen.getByRole('textbox', {name: /Enter a prompt|输入提示词/i}),
      {
        target: {value: 'Benchmark multi-provider latency'},
      },
    );
    fireEvent.click(screen.getByRole('button', {name: /View code|查看代码/i}));
    expect(
      screen.getByRole('region', {name: /Code example|示例代码/i}),
    ).toHaveFocus();
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      'Benchmark multi-provider latency',
    );
    fireEvent.click(screen.getByRole('button', {name: 'Python'}));
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      'from openai import OpenAI',
    );
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      'Benchmark multi-provider latency',
    );

    fireEvent.click(screen.getByRole('button', {name: 'cURL'}));
    expect(screen.getByTestId('home-quickstart-code')).toHaveTextContent(
      '"model": "gpt-5"',
    );

    // Filter Top Models & Token Share leaderboard by Deep Reasoning
    fireEvent.click(
      screen.getByRole('tab', {name: /Deep Reasoning|深度推理/i}),
    );
    expect(screen.getByText('DeepSeek R1')).toBeInTheDocument();
    expect(screen.queryByText('Qwen3 Coder Plus')).not.toBeInTheDocument();
  });
});
