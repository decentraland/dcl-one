import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { TestProviders } from '../../../tests/utils/TestProviders';
import { ProjectCard } from '.';

type CardProps = Parameters<typeof ProjectCard>[0];

function renderCard(props: Partial<CardProps> = {}) {
  const onClick = vi.fn();
  render(
    <TestProviders>
      <ProjectCard
        data-testid="card"
        title="Plaza"
        onClick={onClick}
        {...props}
      />
    </TestProviders>,
  );
  return { onClick, card: screen.getByTestId('card') };
}

describe('ProjectCard', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  describe('when it shows a scene', () => {
    it('should put the thumbnail above the title and the parcels tag', () => {
      const { card } = renderCard({
        imageUrl: 'thumb.png',
        content: <span>4 parcels</span>,
      });

      const [thumbnail, info] = Array.from(card.children);
      expect(thumbnail.className).toBe('thumbnail');
      expect((thumbnail.querySelector('.image') as HTMLElement).style.backgroundImage).toContain(
        'thumb.png',
      );
      expect(info.querySelector('h6')?.textContent).toBe('Plaza');
      expect(info.querySelector('.content')?.textContent).toBe('4 parcels');
    });

    it('should name its menu after the scene and open it without opening the scene', () => {
      const handler = vi.fn();
      const { onClick } = renderCard({ dropdownOptions: [{ text: 'Duplicate', handler }] });

      fireEvent.click(screen.getByRole('button', { name: 'Options for Plaza' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));

      expect(handler).toHaveBeenCalled();
      expect(onClick).not.toHaveBeenCalled();
    });

    it('should show no menu when it has no options', () => {
      renderCard({ dropdownOptions: [] });

      expect(screen.queryByRole('button')).toBeNull();
    });

    it('should open the scene when the card is clicked', () => {
      const { card, onClick } = renderCard();

      fireEvent.click(card);

      expect(onClick).toHaveBeenCalled();
    });
  });

  describe('when it shows a template with a code action', () => {
    it('should run the action in place of the menu, without opening the template', () => {
      const onAction = vi.fn();
      const { onClick } = renderCard({
        description: 'A plaza for events',
        dropdownOptions: [{ text: 'Duplicate', handler: () => {} }],
        action: { icon: <svg />, label: 'View Code', onClick: onAction },
      });

      fireEvent.click(screen.getByRole('button', { name: 'View Code' }));

      expect(onAction).toHaveBeenCalled();
      expect(onClick).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Options for Plaza' })).toBeNull();
    });

    it('should keep the full description in a tooltip, since it shows one line', () => {
      renderCard({ description: 'A plaza for events' });

      expect(screen.getByText('A plaza for events').getAttribute('title')).toBe(
        'A plaza for events',
      );
    });
  });

  describe('when the scene is loading', () => {
    it('should cover the card and keep clicks from opening it', () => {
      const { card, onClick } = renderCard({ status: 'loading' });

      fireEvent.click(card.querySelector('.Overlay')!);

      expect(screen.getByRole('progressbar')).toBeTruthy();
      expect(onClick).not.toHaveBeenCalled();
    });
  });
});
