import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { TestProviders } from '../../../tests/utils/TestProviders';
import { FilterPills, nextFilterValue, SelectField, type FilterOption } from '.';

const SORT: FilterOption<'newest' | 'name'>[] = [
  { value: 'newest', label: 'scene_list.sort.newest' },
  { value: 'name', label: 'scene_list.sort.name' },
];

const DIFFICULTY: FilterOption<'easy' | 'hard'>[] = [
  { value: 'easy', label: 'templates.filters.difficulty.easy' },
  { value: 'hard', label: 'templates.filters.difficulty.hard' },
];

describe('nextFilterValue', () => {
  describe('when no pill is on', () => {
    it('should turn the pressed pill on', () => {
      expect(nextFilterValue(undefined, 'easy')).toBe('easy');
    });
  });

  describe('when another pill is on', () => {
    it('should move the filter to the pressed pill', () => {
      expect(nextFilterValue('hard', 'easy')).toBe('easy');
    });
  });

  describe('when the pressed pill is on', () => {
    it('should turn the filter off', () => {
      expect(nextFilterValue('easy', 'easy')).toBeUndefined();
    });
  });
});

describe('SelectField', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  describe('when rendered', () => {
    let onChange: ReturnType<typeof vi.fn<(value: 'newest' | 'name') => void>>;

    beforeEach(() => {
      onChange = vi.fn<(value: 'newest' | 'name') => void>();
      render(
        <TestProviders>
          <SelectField
            label="scene_list.sort_by"
            value="newest"
            options={SORT}
            onChange={onChange}
          />
        </TestProviders>,
      );
    });

    it('should name the combobox by its label', () => {
      expect(screen.getByRole('combobox', { name: 'Sort by' })).toBeTruthy();
    });

    it('should show the label and the value on the one trigger', () => {
      expect(screen.getByRole('combobox', { name: 'Sort by' }).textContent).toBe('Sort byNewest');
    });

    it('should give the picked value', () => {
      fireEvent.click(screen.getByRole('combobox', { name: 'Sort by' }));
      fireEvent.click(screen.getByRole('option', { name: 'Name' }));

      expect(onChange).toHaveBeenCalledExactlyOnceWith('name');
    });
  });
});

describe('FilterPills', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  function renderPills(value?: 'easy' | 'hard') {
    const onChange = vi.fn<(value: 'easy' | 'hard' | undefined) => void>();
    render(
      <TestProviders>
        <FilterPills
          label="templates.filters.title"
          options={DIFFICULTY}
          value={value}
          onChange={onChange}
        />
      </TestProviders>,
    );
    return onChange;
  }

  describe('when no filter is on', () => {
    it('should group the pills under the Filter by label, none pressed', () => {
      renderPills();

      expect(screen.getByRole('group', { name: 'Filter by' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Easy' }).getAttribute('aria-pressed')).toBe(
        'false',
      );
    });

    it('should turn on the pressed pill', () => {
      const onChange = renderPills();

      fireEvent.click(screen.getByRole('button', { name: 'Hard' }));

      expect(onChange).toHaveBeenCalledExactlyOnceWith('hard');
    });
  });

  describe('when a filter is on', () => {
    it('should mark its pill pressed', () => {
      renderPills('easy');

      expect(screen.getByRole('button', { name: 'Easy' }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    it('should turn the filter off when its pill is pressed again', () => {
      const onChange = renderPills('easy');

      fireEvent.click(screen.getByRole('button', { name: 'Easy' }));

      expect(onChange).toHaveBeenCalledExactlyOnceWith(undefined);
    });
  });
});
