import { config } from '/@/config';
import { ManagedProjectType } from '/shared/types/manage';

const WORLDS_STORAGE_SERVICE_URL = config.get('WORLDS_STORAGE_SERVICE_URL');

/**
 * Link to the storage service UI: worlds pass the realm name (the page lets the user pick a scene); lands pass parcel coords.
 */
export const getStorageUrl = (type: ManagedProjectType, id: string) => {
  if (type === ManagedProjectType.WORLD) {
    return `${WORLDS_STORAGE_SERVICE_URL}/env?realm=${encodeURIComponent(id)}`;
  }
  return `${WORLDS_STORAGE_SERVICE_URL}/env?position=${encodeURIComponent(id)}`;
};
