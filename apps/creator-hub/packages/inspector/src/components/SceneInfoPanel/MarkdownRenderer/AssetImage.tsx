import React from 'react';
import { useAssetUrl } from '../../../hooks/useAssetUrl';

interface AssetImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {}

export const AssetImage: React.FC<AssetImageProps> = ({ src, alt, ...props }) => {
  const imageSrc = useAssetUrl(src);

  if (!imageSrc) return null;

  return (
    <img
      {...props}
      src={imageSrc}
      alt={alt || ''}
    />
  );
};
