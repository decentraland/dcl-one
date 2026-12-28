import { fetchAndSyncSceneAdmins, fetchSceneAdmins, fetchSceneBans, getSceneAdminsCache } from '..';
import { getAdminMessageBus } from '../admin-message-bus';
import { postSceneAdmin, postSceneBan, deleteSceneBan } from './api';

export const handleAddAdmin = async (
  adminData: { admin: string } | { name: string },
  setError: (error: string) => void,
  setLoading: (loading: boolean) => void,
  clearInput: () => void,
) => {
  setLoading(true);
  const [error, _] = await postSceneAdmin(adminData);
  if (error) {
    setError('Please try again with a valid NAME or wallet address.');
    // The person can be an admin already, or be one now with the answer lost.
    const known = getSceneAdminsCache().length;
    await fetchSceneAdmins();
    if (getSceneAdminsCache().length > known) getAdminMessageBus().emitSyncAdmins();
  } else {
    setError('');
    clearInput();
    await fetchAndSyncSceneAdmins();
  }
  setLoading(false);
};

export const handleBanUser = async (
  banData: { banned_address: string } | { banned_name: string },
  setError: (error: string) => void,
  setLoading: (loading: boolean) => void,
  clearInput: () => void,
) => {
  setLoading(true);
  const [error, _] = await postSceneBan(banData);

  if (error) {
    setError('Please try again with a valid NAME or wallet address.');
  } else {
    setError('');
    clearInput();
    await fetchSceneBans();
  }
  setLoading(false);
};

export const handleUnbanUser = async (address: string): Promise<boolean> => {
  if (!address) return false;
  const [error, _] = await deleteSceneBan(address);
  if (error) {
    return false;
  } else {
    await fetchSceneBans();
    return true;
  }
};
