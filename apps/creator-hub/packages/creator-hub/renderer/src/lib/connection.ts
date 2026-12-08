import { fetch } from '/shared/fetch';

export enum ConnectionStatus {
  ONLINE = 'online',
  OFFLINE = 'offline',
}

export interface ConnectionInfo {
  status: ConnectionStatus;
}

export function isNavigatorOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : true;
}

export function getNetworkInfo(): ConnectionInfo {
  const navigatorOnline = isNavigatorOnline();

  if (!navigatorOnline) {
    return { status: ConnectionStatus.OFFLINE };
  }

  return { status: ConnectionStatus.ONLINE };
}

export async function checkConnection(timeoutMs: number = 5000): Promise<boolean> {
  if (!isNavigatorOnline()) {
    return false;
  }

  try {
    const response = await fetch(
      'https://decentraland.org/favicon.ico?_=' + Date.now(),
      {
        method: 'HEAD',
        cache: 'no-store',
      },
      timeoutMs,
    );
    return response.ok;
  } catch (error) {
    return false;
  }
}

export function onConnectionChange(callback: (online: boolean) => void): () => void {
  const handleOnline = () => callback(true);
  const handleOffline = () => callback(false);

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
  };
}
