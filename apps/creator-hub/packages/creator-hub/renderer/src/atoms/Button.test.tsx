import { createRef } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { CreatorDesktopButton as Button } from '@dcl/one-ui';

describe('Button', () => {
  test('a button exposes its size and appearance', () => {
    render(
      <Button
        variant="secondary"
        size="sm"
        className="mine"
      >
        Save
      </Button>,
    );

    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveAttribute('data-variant', 'secondary');
    expect(button).toHaveAttribute('data-size', 'sm');
    expect(button).toHaveClass('mine');
  });

  test('a disabled link keeps its accessible name and blocks navigation', () => {
    render(
      <Button
        as="a"
        href="/x"
        aria-disabled="true"
      >
        Go
      </Button>,
    );

    const link = screen.getByRole('link', { name: 'Go' });
    expect(link).not.toHaveAttribute('href');
    expect(link).toHaveAttribute('aria-disabled', 'true');
  });

  test('a tone is set on the button', () => {
    render(
      <Button
        variant="ghost"
        tone="danger"
      >
        Delete
      </Button>,
    );

    const button = screen.getByRole('button', { name: 'Delete' });
    expect(button).toHaveAttribute('data-variant', 'ghost');
    expect(button).toHaveAttribute('data-tone', 'danger');
  });

  test('the text and outline looks and the neutral tone come from the module', () => {
    render(
      <>
        <Button
          variant="text"
          tone="neutral"
        >
          Cancel
        </Button>
        <Button variant="outline">More</Button>
      </>,
    );

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('data-variant', 'text');
    expect(cancel).toHaveAttribute('data-tone', 'neutral');
    expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('data-variant', 'outline');
  });

  test('start and end icons are hidden and stay out of the name', () => {
    render(
      <Button
        startIcon={<svg data-testid="s" />}
        endIcon={<svg data-testid="e" />}
      >
        Publish
      </Button>,
    );

    const button = screen.getByRole('button', { name: 'Publish' });
    expect(screen.getByTestId('s').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('e').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(button.firstElementChild).toBe(screen.getByTestId('s').parentElement);
    expect(button.lastElementChild).toBe(screen.getByTestId('e').parentElement);
  });

  test('fullWidth adds the block class on a button and on a link', () => {
    render(
      <>
        <Button fullWidth>Wide</Button>
        <Button
          as="a"
          href="/x"
          fullWidth
        >
          Wide link
        </Button>
        <Button>Narrow</Button>
      </>,
    );

    expect(screen.getByRole('button', { name: 'Wide' })).toHaveAttribute('data-full-width', 'true');
    expect(screen.getByRole('link', { name: 'Wide link' })).toHaveAttribute(
      'data-full-width',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Narrow' })).not.toHaveAttribute(
      'data-full-width',
      'true',
    );
  });

  test('a ref reaches the button and the link', () => {
    const button = createRef<HTMLButtonElement>();
    const link = createRef<HTMLAnchorElement>();
    render(
      <>
        <Button ref={button}>One</Button>
        <Button
          as="a"
          href="/x"
          ref={link}
        >
          Two
        </Button>
      </>,
    );

    expect(button.current).toBe(screen.getByRole('button', { name: 'One' }));
    expect(link.current).toBe(screen.getByRole('link', { name: 'Two' }));
  });

  test('popup attributes pass through and keys activate the button', async () => {
    const onClick = vi.fn();
    render(
      <Button
        aria-haspopup="menu"
        aria-controls="m"
        aria-expanded={false}
        onClick={onClick}
      >
        Options
      </Button>,
    );
    const user = userEvent.setup();

    const button = screen.getByRole('button', { name: 'Options' });
    await user.tab();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');

    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-haspopup', 'menu');
    expect(button).toHaveAttribute('aria-controls', 'm');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  test('a disabled button is disabled and does not activate', async () => {
    const onClick = vi.fn();
    render(
      <Button
        variant="outline"
        tone="danger"
        startIcon={<svg />}
        disabled
        onClick={onClick}
      >
        Deploy
      </Button>,
    );

    await userEvent.setup().click(screen.getByRole('button', { name: 'Deploy' }));

    expect(screen.getByRole('button', { name: 'Deploy' })).toBeDisabled();
    expect(onClick).not.toHaveBeenCalled();
  });
});
