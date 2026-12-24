import { CardActionButton } from '../../../components/CardActionButton/CardActionButton'
import { AnchoredMenu } from '../../../components/ContextMenu/AnchoredMenu'
import { MenusShare, SocialLink, SocialX } from '../../../foundations/icons'
import { useShareMenu } from '../shared/useShareMenu'

export function PlaceShareMenu({
  labels,
  title,
  url,
  onCopy
}: {
  labels?: { share?: (title: string) => string; shareOnX?: string; copyLink?: string }
  title: string
  url: () => string
  onCopy: () => void
}) {
  const { trigger: shareTrigger, menu: shareMenu } = useShareMenu(
    labels?.share?.(title) ?? `Share ${title}`
  )
  return (
    <>
      <CardActionButton
        appearance="toggle"
        size="lg"
        {...shareTrigger}
        icon={<MenusShare size={24} aria-hidden="true" />}
      />
      <AnchoredMenu
        {...shareMenu}
        items={[
          {
            label: labels?.shareOnX ?? 'Share on X',
            icon: <SocialX size={18} aria-hidden="true" />,
            onClick: () =>
              window.open(
                `https://x.com/intent/post?text=${encodeURIComponent(title)}&url=${encodeURIComponent(url())}`,
                '_blank',
                'noopener'
              )
          },
          {
            label: labels?.copyLink ?? 'Copy link',
            icon: <SocialLink size={18} aria-hidden="true" />,
            onClick: () => void onCopy()
          }
        ]}
      />
    </>
  )
}
