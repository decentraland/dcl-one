import type { ButtonHTMLAttributes } from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { flatten } from '/@/modules/store/translation/flatten';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { WorldSettings } from '/@/lib/worlds';
import type * as WorldsModule from '/@/lib/worlds';
import { fetchWorldSettings as refetchWorldSettings } from '/@/modules/store/management/slice';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { TestProviders } from '../../../../tests/utils/TestProviders';
import { createTestStore } from '../../../../tests/utils/testStore';
import { DetailShell } from '../../DetailShell';
import { DetailsTab } from '.';

const fetchWorldSettings = vi.fn();
const putWorldSettings = vi.fn();

vi.mock('/@/lib/worlds', async importOriginal => {
  const original = await importOriginal<typeof WorldsModule>();
  return {
    ...original,
    Worlds: class {
      fetchWorldSettings = (name: string) => fetchWorldSettings(name);
      putWorldSettings = (...args: unknown[]) => putWorldSettings(...args);
      fetchWorlds = async () => ({ worlds: [], total: 0 });
    },
  };
});
vi.mock('/@/lib/auth', async importOriginal => ({
  ...(await importOriginal<object>()),
  AuthServerProvider: { getAccount: () => '0xme' },
}));
vi.mock('../../Button', async importOriginal => ({
  ...(await importOriginal<object>()),
  Button: ({
    variant: _variant,
    color: _color,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; color?: string }) => (
    <button
      type="button"
      {...props}
    />
  ),
}));

const saved: WorldSettings = {
  title: 'Plaza',
  description: 'A square',
  categories: ['social' as never, 'music' as never],
  thumbnail: 'https://content.example/thumb.png',
};

async function renderTab(settings: WorldSettings = saved) {
  fetchWorldSettings.mockResolvedValue(settings);
  putWorldSettings.mockResolvedValue({ success: true });
  const store = createTestStore();
  render(
    <Provider store={store as never}>
      <MemoryRouter>
        <TestProviders>
          <DetailShell
            title="Manage - Plaza"
            basePath="/manage/world/plaza.dcl.eth"
            menu={null}
            tabs={[{ value: 'details', label: 'Details' }]}
            activeTab="details"
          >
            <DetailsTab worldName="plaza.dcl.eth" />
          </DetailShell>
        </TestProviders>
      </MemoryRouter>
    </Provider>,
  );
  await screen.findByRole('textbox', { name: 'World Name' });
  return store;
}

const notices = (store: ReturnType<typeof createTestStore>) =>
  store
    .getState()
    .snackbar.notifications.map(notice =>
      notice.type === 'generic' ? `${notice.severity}: ${notice.message}` : notice.type,
    );

const nameField = () => screen.getByRole('textbox', { name: 'World Name' });
const descriptionField = () => screen.getByRole('textbox', { name: 'Description' });
const categories = () => screen.getByRole('combobox', { name: 'Categories' });
const byText = (elements: HTMLElement[], text: string) =>
  elements.find(element => element.textContent === text)!;
const edit = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

describe('World DetailsTab', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
    fetchWorldSettings.mockReset();
    putWorldSettings.mockReset();
  });

  describe('when the owner opens it', () => {
    it('should fill World Name and Description with their placeholders and counters', async () => {
      await renderTab();

      expect(fetchWorldSettings).toHaveBeenCalledWith('plaza.dcl.eth');
      expect(nameField()).toHaveProperty('value', 'Plaza');
      expect(nameField().getAttribute('placeholder')).toBe('Write here');
      expect(descriptionField()).toHaveProperty('value', 'A square');
      expect(descriptionField().getAttribute('placeholder')).toBe(
        'Write something about your world here',
      );
      expect(screen.getByText('5/100')).toBeTruthy();
      expect(screen.getByText('8/1000')).toBeTruthy();
    });

    it('should show the categories and the thumbnail, with neither CANCEL nor SAVE', async () => {
      await renderTab();

      expect(categories().textContent).toBe('👥 Social, 🎶 Music');
      expect(screen.getByRole('img', { name: 'Thumbnail' }).getAttribute('src')).toBe(
        'https://content.example/thumb.png',
      );
      expect(screen.getByText('PNG or JPG | 1920x1080 (16:9) | up to 1 MB')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Change thumbnail' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    });
  });

  describe('when the World has no thumbnail', () => {
    it('should say so in the image box, keeping the edit button', async () => {
      await renderTab({ ...saved, thumbnail: undefined });

      expect(screen.getByText('No image set')).toBeTruthy();
      expect(screen.queryByRole('img', { name: 'Thumbnail' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Change thumbnail' })).toBeTruthy();
    });
  });

  describe('when a thumbnail is picked', () => {
    const LIMIT = 1024 * 1024;
    const pick = (size: number) =>
      fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
        target: { files: [new File([new Uint8Array(size)], 'thumb.png', { type: 'image/png' })] },
      });
    const tooLarge = () => screen.queryByRole('alert')?.textContent;

    it('should refuse one over the limit of the service and keep the picture', async () => {
      await renderTab();

      pick(LIMIT + 1);

      expect(tooLarge()).toBe('This image is over 1 MB. Choose a smaller one.');
      expect(screen.getByRole('img', { name: 'Thumbnail' }).getAttribute('src')).toBe(
        'https://content.example/thumb.png',
      );
      edit(nameField(), 'Fixture Plaza');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });
      expect(putWorldSettings).toHaveBeenCalledWith('0xme', 'plaza.dcl.eth', {
        title: 'Fixture Plaza',
      });
    });

    it.each(['Cancel', 'Save'])('should drop the refusal at %s', async button => {
      await renderTab();
      edit(nameField(), 'Fixture Plaza');
      pick(LIMIT + 1);
      expect(tooLarge()).toBeDefined();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: button }));
      });

      expect(tooLarge()).toBeUndefined();
    });

    it('should take one at the limit, also after a refused one', async () => {
      await renderTab();
      pick(LIMIT + 1);

      pick(LIMIT);

      expect(await screen.findByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
      expect(tooLarge()).toBeUndefined();
    });
  });

  describe('when a field is edited', () => {
    it('should show CANCEL and SAVE, and CANCEL should restore the saved values', async () => {
      await renderTab();
      edit(nameField(), 'Fixture Plaza');

      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(nameField()).toHaveProperty('value', 'Plaza');
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    });

    it('should save only the edited fields', async () => {
      await renderTab();
      edit(nameField(), 'Fixture Plaza');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(putWorldSettings).toHaveBeenCalledWith('0xme', 'plaza.dcl.eth', {
        title: 'Fixture Plaza',
      });
    });

    it('should confirm a successful save', async () => {
      const store = await renderTab();
      edit(nameField(), 'Fixture Plaza');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(notices(store)).toContain('success: Changes saved');
    });

    it('should confirm a successful PUT even when its refresh fails', async () => {
      const store = await renderTab();
      fetchWorldSettings.mockRejectedValueOnce(new Error('Refetch failed'));
      edit(nameField(), 'Fixture Plaza');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(notices(store)).toContain('success: Changes saved');
      expect(nameField()).toHaveProperty('value', 'Fixture Plaza');
    });

    it('should report a failed save with the existing error, and not confirm it', async () => {
      const store = await renderTab();
      putWorldSettings.mockResolvedValue({ success: false, error: 'Fixture failure' });
      edit(nameField(), 'Fixture Plaza');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(notices(store)).toContain('error: Fixture failure');
      expect(notices(store)).not.toContain('success: Changes saved');
      expect(nameField()).toHaveProperty('value', 'Fixture Plaza');
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });

    it('should keep an in-progress edit when a refetch finishes', async () => {
      const store = await renderTab();
      let resolve!: (value: WorldSettings) => void;
      fetchWorldSettings.mockReturnValueOnce(new Promise<WorldSettings>(done => (resolve = done)));
      const request = store.dispatch(refetchWorldSettings({ worldName: 'plaza.dcl.eth' }));
      edit(nameField(), 'Fixture Plaza');

      await act(async () => {
        resolve({ ...saved });
        await request;
      });

      expect(nameField()).toHaveProperty('value', 'Fixture Plaza');
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });

    it('should settle once a new thumbnail is saved', async () => {
      await renderTab();
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      fireEvent.change(input, {
        target: { files: [new File(['png'], 'thumb.png', { type: 'image/png' })] },
      });
      await screen.findByRole('button', { name: 'Save' });
      fetchWorldSettings.mockResolvedValue({
        ...saved,
        thumbnail: 'https://content.example/new.png',
      });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(putWorldSettings).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    });

    it('should settle when the server normalises a saved value', async () => {
      await renderTab();
      edit(nameField(), 'Fixture Plaza ');
      fetchWorldSettings.mockResolvedValue({ ...saved, title: 'Fixture Plaza' });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });

      expect(nameField()).toHaveProperty('value', 'Fixture Plaza');
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    });

    it('should keep what is typed while a save is in flight', async () => {
      await renderTab();
      let finish!: (value: { success: boolean }) => void;
      putWorldSettings.mockReturnValueOnce(new Promise(done => (finish = done)));
      edit(nameField(), 'Fixture Plaza');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      edit(descriptionField(), 'A bigger square');
      fetchWorldSettings.mockResolvedValue({ ...saved, title: 'Fixture Plaza' });

      await act(async () => finish({ success: true }));

      expect(nameField()).toHaveProperty('value', 'Fixture Plaza');
      expect(descriptionField()).toHaveProperty('value', 'A bigger square');
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });

    it.each([
      ['a name of 3 characters', nameField, 'x'.repeat(3)],
      ['a name of 100 characters', nameField, 'x'.repeat(100)],
      ['a description of 3 characters', descriptionField, 'x'.repeat(3)],
      ['a description of 1,000 characters', descriptionField, 'x'.repeat(1000)],
      ['a description whose line breaks fill it to 1,000', descriptionField, '\n'.repeat(500)],
    ])('should allow %s', async (_, field, value) => {
      await renderTab();
      edit(field(), value);

      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
    });

    it.each([
      ['an empty name', nameField, '', '0/100', 'Use 3 to 100 characters.'],
      ['a name of 2 characters', nameField, 'xx', '2/100', 'Use 3 to 100 characters.'],
      [
        'a name of 101 characters',
        nameField,
        'x'.repeat(101),
        '101/100',
        'Use 3 to 100 characters.',
      ],
      ['an empty description', descriptionField, '', '0/1000', 'Use 3 to 1000 characters.'],
      [
        'a description of 1,001 characters',
        descriptionField,
        'x'.repeat(1001),
        '1001/1000',
        'Use 3 to 1000 characters.',
      ],
      // Form data sends each line break as two characters.
      [
        'a description whose line breaks take it over 1,000',
        descriptionField,
        `${'x'.repeat(998)}\nx`,
        '1001/1000',
        'Use 3 to 1000 characters.',
      ],
    ])('should block SAVE for %s and say so', async (_, field, value, counter, error) => {
      await renderTab();
      edit(field(), value);

      expect(screen.getByText(counter)).toBeTruthy();
      expect(screen.getByText(error)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    });
  });

  describe('when a stored text is outside the limits', () => {
    it.each([
      ['a name over the limit', { title: 'x'.repeat(101) }],
      ['a description over the limit', { description: 'x'.repeat(1001) }],
      ['no description', { description: undefined }],
    ])('should save the other fields with %s', async (_, stored) => {
      await renderTab({ ...saved, categories: [], ...stored });
      expect(screen.queryByText(/^Use 3 to/)).toBeNull();

      fireEvent.click(categories());
      fireEvent.click(byText(within(screen.getByRole('listbox')).getAllByRole('option'), '🎨 Art'));
      await act(async () => {
        fireEvent.click(byText(screen.getAllByRole('button', { hidden: true }), 'Save'));
      });

      expect(putWorldSettings).toHaveBeenCalledWith('0xme', 'plaza.dcl.eth', {
        categories: ['art'],
      });
    });

    it('should block SAVE once that text is edited, until it fits or is as stored', async () => {
      const title = 'x'.repeat(102);
      await renderTab({ ...saved, title });
      edit(descriptionField(), 'A bigger square');

      edit(nameField(), 'x'.repeat(101));
      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);

      edit(nameField(), title);
      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);

      edit(nameField(), 'Plaza');
      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
    });
  });

  describe('when categories are picked', () => {
    it('should add the picked one, and save the new set', async () => {
      await renderTab();
      const field = categories();
      fireEvent.click(field);
      fireEvent.click(byText(within(screen.getByRole('listbox')).getAllByRole('option'), '🎨 Art'));

      expect(field.textContent).toBe('👥 Social, 🎶 Music, 🎨 Art');

      await act(async () => {
        fireEvent.click(byText(screen.getAllByRole('button', { hidden: true }), 'Save'));
      });

      expect(putWorldSettings).toHaveBeenCalledWith('0xme', 'plaza.dcl.eth', {
        categories: ['social', 'music', 'art'],
      });
    });

    it('should check the selected categories, keeping a checkmark slot on every row', async () => {
      await renderTab();
      fireEvent.click(categories());
      const option = (name: string) =>
        within(screen.getByRole('listbox')).getByRole('option', { name });

      const tick = (name: string) => option(name).querySelector('svg');
      const slotWidth = (slot: Element | null | undefined) => slot && getComputedStyle(slot).width;

      expect(option('👥 Social').getAttribute('aria-selected')).toBe('true');
      expect(option('🎶 Music').getAttribute('aria-selected')).toBe('true');
      expect(option('🎨 Art').getAttribute('aria-selected')).toBe('false');
      expect(tick('👥 Social')).not.toBeNull();
      expect(tick('🎶 Music')).not.toBeNull();
      expect(tick('🎨 Art')).toBeNull();
      // The row with no tick keeps the 16px slot of a ticked row, so the labels stay in one column.
      expect(slotWidth(tick('👥 Social')?.parentElement)).toBe('16px');
      expect(slotWidth(option('🎨 Art').firstElementChild)).toBe('16px');
      expect(option('🎨 Art').firstElementChild?.textContent).toBe('');
    });

    it('should not offer a fourth category', async () => {
      await renderTab({ ...saved, categories: ['social', 'music', 'art'] as never });
      fireEvent.click(categories());

      expect(
        within(screen.getByRole('listbox'))
          .getByRole('option', { name: '🕹️ Game' })
          .getAttribute('aria-disabled'),
      ).toBe('true');
    });
  });
});
