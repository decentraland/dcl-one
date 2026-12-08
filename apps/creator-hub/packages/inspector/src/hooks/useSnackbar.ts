import React from 'react';
import { getSceneClient } from '../lib/rpc/scene';

export type NotificationType = 'success' | 'info' | 'warning' | 'error' | 'loading';

export type NotificationRequest = {
  severity: NotificationType;
  message: string;
  /** Auto-hide delay in ms; 0 keeps it until closed. Omit for the host default (5s). */
  duration?: number;
  description?: string;
};

/** Snackbar hook; shows through the creator-hub snackbar over RPC. */
export const useSnackbar = () => {
  const pushNotification = React.useCallback(async (type: NotificationType, message: string) => {
    try {
      const sceneClient = getSceneClient();
      if (!sceneClient) return;

      const notification: NotificationRequest = { severity: type, message };
      await sceneClient.pushNotification(notification);
    } catch (error) {
      console.error('Failed to push notification:', error);
    }
  }, []);

  return {
    pushNotification,
  };
};
