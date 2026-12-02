import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { ColorPicker } from '../ColorPicker';
import { ColorPanel } from './ColorPanel';
import { hexToRgb, normalizeHex, rgbToHex } from './color';

describe('ColorPanel', () => {
  describe('when the colour has no opacity', () => {
    it('should show the hex value and no opacity field', () => {
      render(
        <ColorPanel
          value="#F5C8AD"
          onChange={vi.fn()}
        />,
      );
      expect((screen.getByLabelText('Hex colour') as HTMLInputElement).value).toBe('F5C8AD');
      expect(screen.queryByLabelText('Opacity percent')).toBeNull();
    });
  });

  describe('when the colour has an opacity', () => {
    it('should show it as a percentage', () => {
      render(
        <ColorPanel
          value="#F5C8AD"
          alpha={0.5}
          onChange={vi.fn()}
        />,
      );
      expect((screen.getByLabelText('Opacity percent') as HTMLInputElement).value).toBe('50');
    });

    it('should send a typed opacity with the colour', () => {
      const onChange = vi.fn();
      render(
        <ColorPanel
          value="#F5C8AD"
          alpha={0.5}
          onChange={onChange}
        />,
      );
      fireEvent.change(screen.getByLabelText('Opacity percent'), { target: { value: '25' } });
      expect(onChange).toHaveBeenLastCalledWith('#F5C8AD', 0.25);
    });
  });

  describe('when a hex value is typed', () => {
    it('should send it once it is complete, and not before', () => {
      const onChange = vi.fn();
      render(
        <ColorPanel
          value="#000000"
          onChange={onChange}
        />,
      );
      const hex = screen.getByLabelText('Hex colour');
      fireEvent.change(hex, { target: { value: 'ff0' } });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.change(hex, { target: { value: 'ff0000' } });
      expect(onChange).toHaveBeenCalledWith('#FF0000', 1);
    });
  });
});

describe('ColorPicker', () => {
  it('should open the colour panel when the field is clicked', () => {
    const { container } = render(
      <ColorPicker
        value="#336699"
        onChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog', { name: 'Colour' })).toBeNull();
    fireEvent.click(container.querySelector('.ColorPickerTextField input')!);
    expect(screen.getByRole('dialog', { name: 'Colour' })).toBeTruthy();
  });

  it('should report the picked colour as an input change', () => {
    const onChange = vi.fn();
    const { container } = render(
      <ColorPicker
        value="#336699"
        onChange={onChange}
      />,
    );
    fireEvent.click(container.querySelector('.ColorPickerTextField input')!);
    fireEvent.change(screen.getByLabelText('Hex colour'), { target: { value: '00ff00' } });
    expect(onChange.mock.calls[0][0].target.value).toBe('#00FF00');
  });

  it('should close the panel on Escape', () => {
    const { container } = render(
      <ColorPicker
        value="#336699"
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(container.querySelector('.ColorPickerTextField input')!);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Colour' })).toBeNull();
  });

  it('should not open when disabled', () => {
    const { container } = render(
      <ColorPicker
        value="#336699"
        disabled
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(container.querySelector('.ColorPickerTextField input')!);
    expect(screen.queryByRole('dialog', { name: 'Colour' })).toBeNull();
  });
});

describe('colour conversions', () => {
  it('should expand and upper-case short hex values', () => {
    expect(normalizeHex('abc')).toBe('#AABBCC');
    expect(normalizeHex('#a1b2c3')).toBe('#A1B2C3');
    expect(normalizeHex('nope')).toBeUndefined();
  });

  it('should convert between hex and channels', () => {
    expect(hexToRgb('#FF8000')).toEqual({ r: 255, g: 128, b: 0 });
    expect(rgbToHex({ r: 255, g: 128, b: 0 })).toBe('#FF8000');
  });
});
