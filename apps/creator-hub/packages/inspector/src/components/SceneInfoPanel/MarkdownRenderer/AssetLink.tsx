import React, { useCallback } from 'react';
import { useAppDispatch } from '../../../redux/hooks';
import { getSceneClient } from '../../../lib/rpc/scene';
import { isExternalUrl, normalizePath } from './utils';

interface AssetLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {}

export const AssetLink: React.FC<AssetLinkProps> = ({ href, children, ...props }) => {
  const dispatch = useAppDispatch();

  const handleOpenFile = useCallback(
    (path: string) => {
      const normalizedPath = normalizePath(path);
      const sceneClient = getSceneClient();
      if (!sceneClient) return;

      try {
        sceneClient.openFile(normalizedPath);
      } catch (error) {
        console.error('Error opening file:', error);
      }
    },
    [dispatch],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      if (!href) return;

      if (isExternalUrl(href)) return;

      e.preventDefault();
      handleOpenFile(href);
    },
    [href, dispatch],
  );

  return (
    <a
      {...props}
      href={href}
      onClick={handleClick}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
};
