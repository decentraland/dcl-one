import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';

import Spinner from './Spinner';

describe('Spinner', () => {
  test('it keeps its role, name and size', () => {
    render(<Spinner size={20} />);

    const spinner = screen.getByRole('status', { name: 'Loading' });
    expect(spinner.style.width).toBe('20px');
    expect(spinner.style.getPropertyValue('--spinner-arc')).toBe('');
    expect(spinner.querySelector('svg')).toHaveAttribute('width', '20');
  });

  test('a colour and the attributes of the caller reach the spinner', () => {
    render(
      <Spinner
        color="#fff"
        role="progressbar"
        aria-label="Publishing the scene"
        data-testid="publishing"
      />,
    );

    const spinner = screen.getByRole('progressbar', { name: 'Publishing the scene' });
    expect(spinner.style.getPropertyValue('--spinner-arc')).toBe('#fff');
    expect(spinner).toHaveAttribute('data-testid', 'publishing');
    expect(spinner).not.toHaveAttribute('aria-valuenow');
  });

  test('a label names the spinner', () => {
    render(<Spinner label="Saving" />);

    expect(screen.getByRole('status', { name: 'Saving' })).toBeInTheDocument();
  });

  test('the colour keywords map to the text colour and the brand colour', () => {
    render(
      <>
        <Spinner
          color="inherit"
          label="A"
        />
        <Spinner
          color="primary"
          label="B"
        />
      </>,
    );

    expect(screen.getByRole('status', { name: 'A' }).style.getPropertyValue('--spinner-arc')).toBe(
      'currentColor',
    );
    expect(screen.getByRole('status', { name: 'B' }).style.getPropertyValue('--spinner-arc')).toBe(
      'var(--brand)',
    );
  });

  test('a class and a style of the caller stand beside those of the spinner', () => {
    render(
      <Spinner
        size={16}
        className="mine"
        style={{ margin: '4px' }}
        label="Mine"
      />,
    );

    const spinner = screen.getByRole('status', { name: 'Mine' });
    expect(spinner).toHaveClass('mine');
    expect(spinner.style.margin).toBe('4px');
    expect(spinner.style.width).toBe('16px');
  });

  test('forwards the wide arc without exposing the old ring attribute', () => {
    render(
      <Spinner
        ring="wide"
        label="Wide"
      />,
    );
    const spinner = screen.getByRole('status', { name: 'Wide' });
    expect(spinner.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(spinner).not.toHaveAttribute('ring');
  });
});
