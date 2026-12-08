import React, { useMemo } from 'react';
import { useAssetUrl } from '../../../hooks/useAssetUrl';
import { isAllowedExternalIframeOrigin } from './utils';

interface AssetIframeProps extends React.IframeHTMLAttributes<HTMLIFrameElement> {}

export const AssetIframe: React.FC<AssetIframeProps> = ({ src, ...props }) => {
  const iframeSrc = useAssetUrl(src);
  const isAllowedOrigin = useMemo(
    () => !!iframeSrc && isAllowedExternalIframeOrigin(iframeSrc),
    [iframeSrc],
  );

  if (!iframeSrc || !isAllowedOrigin) return null;

  return (
    <div className="IframeContainer">
      <iframe
        src={iframeSrc}
        title={props.title}
        referrerPolicy="no-referrer"
        allowFullScreen={false}
        sandbox="allow-scripts allow-same-origin allow-popups"
      />
    </div>
  );
};
