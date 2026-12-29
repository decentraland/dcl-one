import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { Dropdown } from '.';

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true },
  { value: 'c', label: 'Gamma' },
];

function renderDropdown(props: Partial<React.ComponentProps<typeof Dropdown>> = {}) {
  const onChange = vi.fn();
  render(
    <Dropdown
      aria-label="Shape"
      options={options}
      value="a"
      onChange={onChange}
      {...props}
    />,
  );
  const trigger = screen.getByRole('combobox', { hidden: true });
  return { trigger, onChange };
}

/** The option `combobox` (the trigger, or the search field while it has focus) points at. */
function activeOption(combobox: HTMLElement) {
  const id = combobox.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
}

describe('when the Dropdown trigger is rendered', () => {
  it('should be reachable by Tab', () => {
    const { trigger } = renderDropdown();
    expect(trigger.tabIndex).toBe(0);
  });

  it('should take its accessible name from a text label', () => {
    renderDropdown({ 'aria-label': undefined, label: 'Shape' });
    expect(screen.getByRole('combobox', { hidden: true, name: 'Shape' })).toBeTruthy();
  });

  describe('and the Dropdown is disabled', () => {
    it('should be skipped by Tab and marked disabled', () => {
      const { trigger } = renderDropdown({ disabled: true });
      expect(trigger.tabIndex).toBe(-1);
      expect(trigger.getAttribute('aria-disabled')).toBe('true');
    });

    it('should ignore the opening keys', () => {
      const { trigger } = renderDropdown({ disabled: true });
      fireEvent.keyDown(trigger, { key: 'Enter' });
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });
  });
});

describe('when a multiple Dropdown has no selected values', () => {
  it('should show its placeholder', () => {
    const { trigger } = renderDropdown({ multiple: true, value: [], placeholder: 'Bind a tag' });
    expect(within(trigger).getByText('Bind a tag')).toBeTruthy();
  });
});

describe('when a multiple Dropdown has selected values', () => {
  it('should show a chip for each one instead of the placeholder', () => {
    const { trigger } = renderDropdown({
      multiple: true,
      value: ['a', 'c'],
      placeholder: 'Bind a tag',
    });
    expect(within(trigger).queryByText('Bind a tag')).toBeNull();
    expect(within(trigger).getByRole('button', { name: 'Remove Alpha' })).toBeTruthy();
    expect(within(trigger).getByRole('button', { name: 'Remove Gamma' })).toBeTruthy();
  });
});

describe('when an opening key is pressed on the focused trigger', () => {
  it.each(['Enter', ' ', 'ArrowDown', 'ArrowUp'])('should open the list on %j', key => {
    const { trigger } = renderDropdown();
    trigger.focus();
    fireEvent.keyDown(trigger, { key });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('listbox', { hidden: true })).toBeTruthy();
  });

  it('should make the selected option active', () => {
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const active = activeOption(trigger);
    expect(active?.getAttribute('role')).toBe('option');
    expect(active?.getAttribute('aria-selected')).toBe('true');
    expect(active?.textContent).toBe('Alpha');
  });
});

describe('when the list is open', () => {
  it('should move the active option with ArrowDown, skipping disabled ones, and clamp at the end', () => {
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(activeOption(trigger)?.textContent).toBe('Gamma');

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(activeOption(trigger)?.textContent).toBe('Gamma');

    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(activeOption(trigger)?.textContent).toBe('Alpha');
  });

  it('should select the active option on Enter, close, and keep focus on the trigger', () => {
    const { trigger, onChange } = renderDropdown();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].target.value).toBe('c');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('should run an option’s own onClick on Enter', () => {
    const onClick = vi.fn();
    const { trigger } = renderDropdown({
      options: [{ value: 'free', label: 'Free', onClick }],
      trigger: <span>Camera</span>,
    });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('should close on Escape without changing the value and keep focus on the trigger', () => {
    const { trigger, onChange } = renderDropdown();
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Escape' });

    expect(onChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('should close on Tab without cancelling the focus move', () => {
    const { trigger } = renderDropdown();
    fireEvent.click(trigger);
    const notCancelled = fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(notCancelled).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('should make a hovered option the only active one', () => {
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const listbox = screen.getByRole('listbox', { hidden: true });

    fireEvent.mouseEnter(within(listbox).getByText('Gamma'));

    expect(activeOption(trigger)?.textContent).toBe('Gamma');
    expect(listbox.querySelectorAll('.active')).toHaveLength(1);
  });

  it('should clear the active option when the pointer leaves the list', () => {
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const listbox = screen.getByRole('listbox', { hidden: true });
    expect(activeOption(trigger)?.textContent).toBe('Alpha');

    fireEvent.mouseLeave(listbox);

    expect(trigger.hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('should not activate a hovered disabled option', () => {
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const listbox = screen.getByRole('listbox', { hidden: true });

    fireEvent.mouseEnter(within(listbox).getByText('Beta'));

    expect(activeOption(trigger)?.textContent).toBe('Alpha');
  });

  describe('and the active option is drawn', () => {
    it('should mark the list as keyboard-driven after ArrowDown', () => {
      const { trigger } = renderDropdown();
      fireEvent.click(trigger);
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });

      const listbox = screen.getByRole('listbox', { hidden: true });
      expect(listbox.getAttribute('data-active-source')).toBe('keyboard');
    });

    it('should mark the list as pointer-driven after hovering an option', () => {
      const { trigger } = renderDropdown();
      fireEvent.keyDown(trigger, { key: 'Enter' });
      const listbox = screen.getByRole('listbox', { hidden: true });

      fireEvent.mouseEnter(within(listbox).getByText('Gamma'));

      expect(listbox.getAttribute('data-active-source')).toBe('pointer');
    });

    it('should switch back to keyboard-driven when ArrowDown follows a hover', () => {
      const { trigger } = renderDropdown();
      fireEvent.click(trigger);
      const listbox = screen.getByRole('listbox', { hidden: true });
      fireEvent.mouseEnter(within(listbox).getByText('Alpha'));

      fireEvent.keyDown(trigger, { key: 'ArrowDown' });

      expect(listbox.getAttribute('data-active-source')).toBe('keyboard');
    });
  });

  it('should keep the mouse toggle working', () => {
    const { trigger } = renderDropdown();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByText('Gamma'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('when the list has a search field', () => {
  it('should navigate and select within the filtered options from the search field', async () => {
    const { trigger, onChange } = renderDropdown({ searchable: true });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const search = screen.getByPlaceholderText('Search') as HTMLInputElement;

    fireEvent.change(search, { target: { value: 'gam' } });
    const listbox = screen.getByRole('listbox', { hidden: true });
    await waitFor(() => expect(within(listbox).queryByText('Alpha')).toBeNull());

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(activeOption(search)?.textContent).toBe('Gamma');

    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange.mock.calls[0][0].target.value).toBe('c');
    expect(document.activeElement).toBe(trigger);
  });

  it('should focus the search field when the list opens', () => {
    const { trigger } = renderDropdown({ searchable: true });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search'));
  });

  describe('and a term matching several options is typed', () => {
    // The first match is disabled, and two enabled ones follow it.
    const meshOptions = [
      { value: 'material', label: 'Material' },
      { value: 'renderer', label: 'Mesh Renderer', disabled: true },
      { value: 'collider', label: 'Mesh Collider' },
      { value: 'filter', label: 'Mesh Filter' },
    ];

    async function typeMesh() {
      const rendered = renderDropdown({ searchable: true, options: meshOptions, value: '' });
      fireEvent.click(rendered.trigger);
      const search = screen.getByPlaceholderText('Search');
      fireEvent.change(search, { target: { value: 'mesh' } });
      const listbox = screen.getByRole('listbox', { hidden: true });
      await waitFor(() => expect(within(listbox).queryByText('Material')).toBeNull());
      return { ...rendered, search, listbox };
    }

    it('should make the first enabled match active, skipping a disabled one before it', async () => {
      const { search, listbox } = await typeMesh();

      expect(within(listbox).getByText('Mesh Renderer')).toBeTruthy();
      expect(activeOption(search)?.textContent).toBe('Mesh Collider');
    });

    it('should select that match on Enter', async () => {
      const { search, onChange } = await typeMesh();

      fireEvent.keyDown(search, { key: 'Enter' });

      expect(onChange.mock.calls[0][0].target.value).toBe('collider');
    });

    // Opening the list arms one scroll, which the first term uses; a later term needs its own.
    it('should scroll the match of each later term into view', async () => {
      const { search, listbox } = await typeMesh();
      const scrollIntoView = vi
        .spyOn(Element.prototype, 'scrollIntoView')
        .mockImplementation(() => {});

      fireEvent.change(search, { target: { value: 'mesh f' } });
      await waitFor(() => expect(within(listbox).queryByText('Mesh Collider')).toBeNull());

      expect(activeOption(search)?.textContent).toBe('Mesh Filter');
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(activeOption(search));
      scrollIntoView.mockRestore();
    });
  });

  it('should leave Space to the search field', () => {
    const { trigger, onChange } = renderDropdown({ searchable: true });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const search = screen.getByPlaceholderText('Search');

    const notCancelled = fireEvent.keyDown(search, { key: ' ' });

    expect(notCancelled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  describe('and focus is in the search field', () => {
    function openWithSearchFocused() {
      const rendered = renderDropdown({ searchable: true });
      fireEvent.keyDown(rendered.trigger, { key: 'Enter' });
      const search = screen.getByPlaceholderText('Search');
      search.focus();
      fireEvent.focus(search);
      return { ...rendered, search, listbox: screen.getByRole('listbox', { hidden: true }) };
    }

    it('should expose the active option on the search field instead of the trigger', () => {
      const { trigger, search, listbox } = openWithSearchFocused();
      fireEvent.keyDown(search, { key: 'ArrowDown' });

      expect(search.getAttribute('role')).toBe('combobox');
      expect(search.getAttribute('aria-expanded')).toBe('true');
      expect(search.getAttribute('aria-controls')).toBe(listbox.id);
      expect(
        document.getElementById(search.getAttribute('aria-activedescendant')!)?.textContent,
      ).toBe('Gamma');
      expect(trigger.hasAttribute('aria-activedescendant')).toBe(false);
    });

    it('should hand the active option back to the trigger on blur', () => {
      const { trigger, search } = openWithSearchFocused();
      expect(search.hasAttribute('aria-activedescendant')).toBe(true);

      fireEvent.blur(search);

      expect(search.hasAttribute('aria-activedescendant')).toBe(false);
      expect(activeOption(trigger)?.textContent).toBe('Alpha');
    });

    // Focus is back on the trigger before the browser acts on Tab, so one press reaches the
    // next control.
    it('should close on Tab and hand focus to the trigger without cancelling the focus move', () => {
      const { trigger, search } = openWithSearchFocused();

      const notCancelled = fireEvent.keyDown(search, { key: 'Tab' });

      expect(notCancelled).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
    });
  });
});

describe('when a field Dropdown opens', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The list sizes to its options, so a long label can widen it past the field, never below it.
  it('should make the list at least as wide as the field, border included', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(180);
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const list = screen.getByRole('listbox', { hidden: true });
    expect(list.style.minWidth).toBe('180px');
    expect(list.style.width).toBe('');
  });
});

describe('when the pointer enters an option label', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function hoverLabel(scrollWidth: number, clientWidth: number) {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(scrollWidth);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(clientWidth);
    const { trigger } = renderDropdown();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const list = screen.getByRole('listbox', { hidden: true });
    const label = within(list).getByText('Gamma');
    fireEvent.mouseEnter(label);
    return label;
  }

  it('should show the full text as a tooltip when the label is cut off', () => {
    expect(hoverLabel(120, 80).title).toBe('Gamma');
  });

  it('should show no tooltip when the label fits', () => {
    expect(hoverLabel(60, 80).title).toBe('');
  });
});

describe('when a searchable list is drawn as a menu', () => {
  const menuOptions = [
    { header: 'Shapes' },
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta', disabled: true },
    { value: 'c', label: 'Gamma' },
  ];

  function openMenu() {
    const rendered = renderDropdown({ searchable: true, options: menuOptions });
    fireEvent.click(rendered.trigger);
    return { ...rendered, search: screen.getByPlaceholderText('Search') };
  }

  it('should focus the search field and list the options under their section title', () => {
    const { search } = openMenu();
    expect(document.activeElement).toBe(search);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
    ]);
    expect(within(screen.getByRole('listbox')).getByText('Shapes')).toBeTruthy();
  });

  it('should mark a disabled option and the selected one', () => {
    openMenu();
    expect(screen.getByRole('option', { name: 'Beta' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('option', { name: 'Alpha' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('should select the first match on Enter after typing', () => {
    const { search, onChange } = openMenu();
    fireEvent.change(search, { target: { value: 'gam' } });
    expect(activeOption(search)?.textContent).toBe('Gamma');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange.mock.calls[0][0].target.value).toBe('c');
  });

  it('should show every option again when the search is cleared', () => {
    const { search } = openMenu();
    fireEvent.change(search, { target: { value: 'gam' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  // The browser reports a hover, at the same position, when the rows move under a resting pointer.
  describe('and the pointer rests on the list while the keyboard is used', () => {
    const at = { clientX: 40, clientY: 120 };

    function typeWithPointerAtRest() {
      const rendered = openMenu();
      fireEvent.mouseEnter(screen.getByRole('option', { name: 'Gamma' }), at);
      expect(activeOption(rendered.search)?.textContent).toBe('Gamma');
      fireEvent.change(rendered.search, { target: { value: 'a' } });
      return rendered;
    }

    it('should keep the first match active when another row comes under the pointer', () => {
      const { search, onChange } = typeWithPointerAtRest();
      fireEvent.mouseEnter(screen.getByRole('option', { name: 'Gamma' }), at);
      expect(activeOption(search)?.textContent).toBe('Alpha');
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(onChange.mock.calls[0][0].target.value).toBe('a');
    });

    it('should keep the first match active when the list shrinks away from the pointer', () => {
      const { search } = typeWithPointerAtRest();
      fireEvent.mouseLeave(document.querySelector('.OptionListMenu')!, at);
      expect(activeOption(search)?.textContent).toBe('Alpha');
    });

    it('should remember where the pointer rests on the search bar too', () => {
      const { search } = openMenu();
      fireEvent.mouseMove(search, at);
      fireEvent.change(search, { target: { value: 'a' } });
      fireEvent.mouseEnter(screen.getByRole('option', { name: 'Gamma' }), at);
      expect(activeOption(search)?.textContent).toBe('Alpha');
    });

    it('should follow the pointer again once it moves, within the same row too', () => {
      const { search } = typeWithPointerAtRest();
      const gamma = screen.getByRole('option', { name: 'Gamma' });
      fireEvent.mouseEnter(gamma, at);
      fireEvent.mouseMove(gamma, { clientX: 41, clientY: 120 });
      expect(activeOption(search)?.textContent).toBe('Gamma');
      fireEvent.mouseLeave(document.querySelector('.OptionListMenu')!, {
        clientX: 41,
        clientY: 900,
      });
      expect(activeOption(search)).toBeNull();
    });
  });

  it('should name the listbox and keep the search field and its clear button out of it', () => {
    const { search } = openMenu();
    fireEvent.change(search, { target: { value: 'a' } });
    const listbox = screen.getByRole('listbox', { name: 'Shape' });
    expect(search.getAttribute('aria-controls')).toBe(listbox.id);
    expect(listbox.contains(search)).toBe(false);
    expect(listbox.contains(screen.getByRole('button', { name: 'Clear search' }))).toBe(false);
    expect(within(listbox).getAllByRole('option')).toHaveLength(3);
  });

  it('should leave an Enter that confirms composed text to the input method', () => {
    const { trigger, search, onChange } = openMenu();
    fireEvent.change(search, { target: { value: 'gam' } });

    const notCancelled = fireEvent.keyDown(search, { key: 'Enter', isComposing: true });

    expect(notCancelled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange.mock.calls[0][0].target.value).toBe('c');
  });

  it('should say whether each option of a multiple list is selected', () => {
    const { trigger } = renderDropdown({ searchable: true, multiple: true, value: ['c'] });
    fireEvent.click(trigger);
    const listbox = screen.getByRole('listbox');
    expect(listbox.getAttribute('aria-multiselectable')).toBe('true');
    const options = within(listbox).getAllByRole('option');
    expect(options.map(option => option.getAttribute('aria-selected'))).toEqual([
      'false',
      'false',
      'true',
    ]);
    // Each row has the check's slot, empty or not, so the labels line up.
    expect(options.map(option => option.children.length)).toEqual([2, 2, 2]);
  });

  it('should say when nothing matches the search', () => {
    const { search } = openMenu();
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('There are no results for this search.')).toBeTruthy();
  });

  it("should show an option's secondary text after its label", () => {
    const { trigger } = renderDropdown({
      searchable: true,
      options: [{ value: 'a', label: 'Alpha', secondaryText: 'alpha.ts' }],
    });
    fireEvent.click(trigger);
    expect(screen.getByRole('option').textContent).toBe('Alphaalpha.ts');
  });
});
