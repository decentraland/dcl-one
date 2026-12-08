import React from 'react';
import { useAssetUrl } from '../../../hooks/useAssetUrl';

interface AssetVideoProps extends React.VideoHTMLAttributes<HTMLVideoElement> {}

export const AssetVideo: React.FC<AssetVideoProps> = ({ src, ...props }) => {
  const videoSrc = useAssetUrl(src);

  if (!videoSrc) return null;

  return (
    <video
      {...props}
      src={videoSrc}
      controls
      autoPlay={false}
    />
  );
};
