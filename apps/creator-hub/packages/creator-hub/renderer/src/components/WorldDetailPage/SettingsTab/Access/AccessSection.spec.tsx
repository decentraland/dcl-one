import type { ButtonHTMLAttributes } from 'react';
import { Provider } from 'react-redux';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { flatten } from '/@/modules/store/translation/flatten';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { useAuth } from '/@/hooks/useAuth';
import type * as WorldsModule from '/@/lib/worlds';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { TestProviders } from '../../../../../tests/utils/TestProviders';
import { createTestStore } from '../../../../../tests/utils/testStore';
import { AccessSection } from '.';

vi.mock('../../../Button', async importOriginal => ({
  ...(await importOriginal<object>()),
  Button: ({
    variant: _variant,
    color: _color,
    startIcon: _startIcon,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    color?: string;
    startIcon?: unknown;
  }) => (
    <button
      type="button"
      {...props}
    />
  ),
}));

const OWNER = '0x00000000000000000000000000000000000000a1';
const COLLABORATOR = '0x00000000000000000000000000000000000000b2';
const GUEST = '0x00000000000000000000000000000000000000c3';
const NEWCOMER = '0x00000000000000000000000000000000000000d4';
const CLUB = '6f9619ff-8b86-d011-b42d-00c04fc964ff';

const api = {
  getPermissions: vi.fn(),
  postPermissionType: vi.fn(),
  putPermissionType: vi.fn(),
  deletePermissionType: vi.fn(),
  writeInvite: vi.fn(),
};

vi.mock('/@/lib/worlds', async importOriginal => {
  const original = await importOriginal<typeof WorldsModule>();
  return {
    ...original,
    Worlds: class {
      getPermissions = (...args: unknown[]) => api.getPermissions(...args);
      postPermissionType = (...args: unknown[]) => api.postPermissionType(...args);
      putPermissionType = (...args: unknown[]) => api.putPermissionType(...args);
      deletePermissionType = (...args: unknown[]) => api.deletePermissionType(...args);
      writeInvite = (...args: unknown[]) => api.writeInvite(...args);
    },
  };
});
vi.mock('/@/lib/auth', async importOriginal => ({
  ...(await importOriginal<object>()),
  AuthServerProvider: { getAccount: () => OWNER },
}));
vi.mock('/@/hooks/useAuth', () => ({ useAuth: vi.fn() }));
vi.mock('/@/lib/communities', async importOriginal => ({
  ...(await importOriginal<object>()),
  default: {
    fetchCommunity: async (_wallet: string, id: string) => ({
      id,
      name: 'Fixture Club',
      membersCount: 3,
    }),
    fetchCommunities: async () => ({
      data: { results: [{ id: CLUB, name: 'Fixture Club', membersCount: 3 }] },
    }),
  },
}));
vi.mock('/@/lib/profile', () => ({
  default: { fetchProfile: () => Promise.resolve(undefined) },
}));
vi.mock('../../../AvatarWithInfo', () => ({
  AvatarWithInfo: ({ value }: { value: string }) => <span>{value}</span>,
}));

type Access =
  | { type: 'unrestricted' }
  | { type: 'allow-list'; wallets: string[]; communities?: string[] }
  | { type: 'shared-secret' };

async function renderSection(access: Access) {
  vi.mocked(useAuth).mockReturnValue({ wallet: OWNER } as unknown as ReturnType<typeof useAuth>);
  api.getPermissions.mockResolvedValue({
    owner: OWNER,
    permissions: {
      deployment: { type: 'allow-list', wallets: [COLLABORATOR] },
      access,
      streaming: { type: 'allow-list', wallets: [] },
    },
    summary: { [COLLABORATOR]: [{ permission: 'deployment', worldWide: true }] },
  });
  api.postPermissionType.mockResolvedValue(true);
  api.putPermissionType.mockResolvedValue(true);
  api.deletePermissionType.mockResolvedValue(true);
  api.writeInvite.mockResolvedValue({ status: 204 });
  const store = createTestStore();
  const open = async () => {
    const { unmount } = render(
      <Provider store={store as never}>
        <TestProviders>
          <AccessSection worldName="plaza.dcl.eth" />
        </TestProviders>
      </Provider>,
    );
    await screen.findByRole('combobox', { name: 'Access' });
    return unmount;
  };
  return { leave: await open(), open };
}

const dropdown = () => screen.getByRole('combobox', { name: 'Access' });
const choose = (name: RegExp) => {
  fireEvent.click(dropdown());
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name }));
};
const invitedNames = () =>
  screen
    .getAllByRole('listitem')
    .map(row => row.textContent)
    .filter(Boolean);

describe('AccessSection', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
    Object.values(api).forEach(fn => fn.mockReset());
  });

  describe('when the World is public', () => {
    it('should show the type and its description, and nothing under it', async () => {
      await renderSection({ type: 'unrestricted' });

      expect(dropdown().textContent).toBe('Public  Anyone can access this world');
      expect(screen.queryByRole('tablist')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Change Password' })).toBeNull();
    });

    it('should set each type apart from its description, in the field and in every option', async () => {
      await renderSection({ type: 'unrestricted' });

      const field = dropdown();
      expect(within(field).getByText('Public')).not.toBe(field);
      expect(within(field).getByText('Anyone can access this world')).not.toBe(field);

      fireEvent.click(dropdown());
      const option = within(screen.getByRole('listbox')).getByRole('option', { name: /^Public/ });
      expect(within(option).getByText('Public')).not.toBe(option);
      expect(within(option).getByText('Anyone can access this world')).not.toBe(option);
    });

    it('should write Invitation Only at once when picked', async () => {
      await renderSection({ type: 'unrestricted' });

      choose(/^Invitation Only/);
      await act(async () => {});

      expect(api.postPermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        'allow-list',
        undefined,
      );
    });
  });

  describe('when the World is invitation only', () => {
    const invited: Access = {
      type: 'allow-list',
      wallets: [OWNER, COLLABORATOR, GUEST],
      communities: [CLUB],
    };

    it('should list the invited wallets, then the communities, leaving out the owner and collaborators', async () => {
      await renderSection(invited);

      expect(screen.getByText('Invited')).toBeTruthy();
      await waitFor(() => expect(invitedNames()).toEqual(['0x0000…00c3', 'Fixture Club']));
    });

    it('should say when nobody is invited yet, with no select-all', async () => {
      await renderSection({ type: 'allow-list', wallets: [OWNER, COLLABORATOR] });

      expect(screen.getByText("You haven't invited anyone yet.")).toBeTruthy();
      expect(screen.queryByRole('checkbox', { name: 'Select all invited' })).toBeNull();
    });

    it('should switch to Public without asking when only the owner and collaborators are listed', async () => {
      await renderSection({ type: 'allow-list', wallets: [OWNER, COLLABORATOR] });

      choose(/^Public/);
      await act(async () => {});

      expect(screen.queryByRole('dialog', { name: 'Change access type?' })).toBeNull();
      expect(api.postPermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        'unrestricted',
        undefined,
      );
    });

    it('should add a wallet from the address field', async () => {
      await renderSection(invited);

      fireEvent.change(screen.getByRole('textbox', { name: 'Wallet address or NAME' }), {
        target: { value: NEWCOMER },
      });
      const add = screen.getByRole('button', { name: 'Add' });
      await waitFor(() => expect(add).toHaveProperty('disabled', false), { timeout: 3000 });
      await act(async () => fireEvent.click(add));

      expect(api.putPermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        NEWCOMER,
      );
    });

    it('should remove a wallet after confirming', async () => {
      await renderSection(invited);

      fireEvent.click(screen.getByRole('button', { name: 'Remove 0x0000…00c3' }));
      await act(async () =>
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })),
      );

      expect(api.deletePermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        GUEST,
      );
      expect(api.postPermissionType).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('should remove one community, leaving the rest as the server has it', async () => {
      await renderSection(invited);

      fireEvent.click(await screen.findByRole('button', { name: 'Remove Fixture Club' }));
      await act(async () =>
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })),
      );

      expect(api.writeInvite.mock.calls).toEqual([
        ['DELETE', OWNER, 'plaza.dcl.eth', 'community', CLUB],
      ]);
      expect(api.deletePermissionType).not.toHaveBeenCalled();
      expect(api.postPermissionType).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('should remove every selected invite with one write each, then read the list once', async () => {
      await renderSection(invited);

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all invited' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove selected' }));
      await act(async () =>
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })),
      );

      expect(api.writeInvite.mock.calls).toEqual([
        ['DELETE', OWNER, 'plaza.dcl.eth', 'wallet', GUEST],
        ['DELETE', OWNER, 'plaza.dcl.eth', 'community', CLUB],
      ]);
      expect(api.postPermissionType).not.toHaveBeenCalled();
      expect(api.getPermissions).toHaveBeenCalledTimes(2);
    });

    it('should keep the selection when the removal fails', async () => {
      await renderSection(invited);
      api.writeInvite.mockResolvedValue({ status: 500 });
      const selectAll = () =>
        screen.getByRole<HTMLInputElement>('checkbox', {
          name: 'Select all invited',
          hidden: true,
        });

      fireEvent.click(selectAll());
      fireEvent.click(screen.getByRole('button', { name: 'Remove selected' }));
      await act(async () =>
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })),
      );

      expect(selectAll().checked).toBe(true);
    });

    it('should add a community picked from the search', async () => {
      await renderSection({ type: 'allow-list', wallets: [GUEST] });

      fireEvent.click(screen.getByRole('tab', { name: 'Add Community' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), {
        target: { value: 'fix' },
      });
      fireEvent.click(
        await screen.findByRole('option', { name: 'Fixture Club' }, { timeout: 3000 }),
      );
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add' })));

      expect(api.writeInvite.mock.calls).toEqual([
        ['PUT', OWNER, 'plaza.dcl.eth', 'community', CLUB],
      ]);
      expect(api.postPermissionType).not.toHaveBeenCalled();
    });

    it('should block another invitation until the access list refreshes', async () => {
      let complete!: (answer: { status: number }) => void;
      api.writeInvite.mockReturnValueOnce(new Promise(done => (complete = done)));
      const { leave, open } = await renderSection({ type: 'allow-list', wallets: [GUEST] });
      fireEvent.click(screen.getByRole('tab', { name: 'Add Community' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), {
        target: { value: 'fix' },
      });
      fireEvent.click(await screen.findByRole('option', { name: 'Fixture Club' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));

      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Add' }).closest('fieldset')?.hasAttribute('disabled'),
        ).toBe(true),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      expect(api.writeInvite).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Remove 0x0000…00c3' })).toHaveProperty(
        'disabled',
        true,
      );

      leave();
      await open();
      const form = () => screen.getByRole('button', { name: 'Add' }).closest('fieldset');
      expect(form()?.disabled).toBe(true);
      expect(dropdown()).toHaveProperty('disabled', true);

      await act(async () => complete({ status: 204 }));
      expect(form()?.disabled).toBe(false);
    });

    describe('and a clean CSV is imported', () => {
      const importCsv = async (lines: string[]) => {
        fireEvent.click(screen.getByRole('tab', { name: 'Import CSV' }));
        const file = new File([lines.join('\n')], 'invites.csv', { type: 'text/csv' });
        await act(async () => {
          fireEvent.change(screen.getByTestId('csv-input'), { target: { files: [file] } });
        });
        await screen.findByText('invites.csv');
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add' })));
      };

      it('should add each new line with one write, leaving the rest as the server has it', async () => {
        await renderSection({ type: 'allow-list', wallets: [GUEST] });

        await importCsv([GUEST, NEWCOMER, CLUB]);

        expect(api.writeInvite.mock.calls).toEqual([
          ['PUT', OWNER, 'plaza.dcl.eth', 'wallet', NEWCOMER],
          ['PUT', OWNER, 'plaza.dcl.eth', 'community', CLUB],
        ]);
        expect(api.postPermissionType).not.toHaveBeenCalled();
        expect(screen.queryByText('invites.csv')).toBeNull();
      });

      it('should keep the file when a line is refused, to add what is missing', async () => {
        await renderSection({ type: 'allow-list', wallets: [GUEST] });
        api.writeInvite.mockResolvedValueOnce({ status: 204 }).mockResolvedValue({ status: 400 });

        await importCsv([NEWCOMER, CLUB]);

        expect(api.writeInvite).toHaveBeenCalledTimes(2);
        expect(screen.getByText('invites.csv')).toBeTruthy();
      });
    });

    it('should hold a CSV with invalid lines, offering only REPLACE', async () => {
      await renderSection({ type: 'allow-list', wallets: [GUEST] });
      fireEvent.click(screen.getByRole('tab', { name: 'Import CSV' }));

      const file = new File([`${NEWCOMER}\nnot-an-address\n`], 'invites.csv', { type: 'text/csv' });
      await act(async () => {
        fireEvent.change(screen.getByTestId('csv-input'), { target: { files: [file] } });
      });

      expect(await screen.findByText('1 invalid address')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Replace' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    });

    it('should ask before switching to Public, and write only on Continue', async () => {
      await renderSection(invited);

      choose(/^Public/);
      expect(screen.getByRole('dialog', { name: 'Change access type?' })).toBeTruthy();
      expect(api.postPermissionType).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Continue' })));

      expect(api.postPermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        'unrestricted',
        undefined,
      );
    });
  });

  describe('when Password Protected is picked', () => {
    it('should open Create New Password at once, and put the type back on cancel', async () => {
      await renderSection({ type: 'unrestricted' });

      choose(/^Password Protected/);
      expect(screen.getByRole('dialog', { name: 'Create New Password' })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(dropdown().textContent).toContain('Public'));
      expect(api.postPermissionType).not.toHaveBeenCalled();
    });

    it('should write the password on CONFIRM', async () => {
      await renderSection({ type: 'unrestricted' });
      choose(/^Password Protected/);

      fireEvent.change(screen.getByLabelText('Type your password'), {
        target: { value: 'abcdefg12' },
      });
      fireEvent.change(screen.getByLabelText('Repeat your password'), {
        target: { value: 'abcdefg12' },
      });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Confirm' })));

      expect(api.postPermissionType).toHaveBeenCalledWith(
        OWNER,
        'plaza.dcl.eth',
        'access',
        'shared-secret',
        { secret: 'abcdefg12' },
      );
      expect(screen.queryByRole('dialog', { name: 'Create New Password' })).toBeNull();
    });

    it('should keep the dialog and the typed password when the write fails', async () => {
      await renderSection({ type: 'unrestricted' });
      api.postPermissionType.mockResolvedValue(false);
      choose(/^Password Protected/);

      fireEvent.change(screen.getByLabelText('Type your password'), {
        target: { value: 'abcdefg12' },
      });
      fireEvent.change(screen.getByLabelText('Repeat your password'), {
        target: { value: 'abcdefg12' },
      });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Confirm' })));

      expect(screen.getByRole('dialog', { name: 'Create New Password' })).toBeTruthy();
      expect(screen.getByLabelText<HTMLInputElement>('Type your password').value).toBe('abcdefg12');
    });
  });

  describe('when the World is password protected', () => {
    it('should offer CHANGE PASSWORD, opening Change Password', async () => {
      await renderSection({ type: 'shared-secret' });

      fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

      expect(screen.getByRole('dialog', { name: 'Change Password' })).toBeTruthy();
    });
  });
});
