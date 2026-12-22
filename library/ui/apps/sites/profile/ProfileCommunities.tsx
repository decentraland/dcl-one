import { Button, CommunityCard, CopyFeedback, EmptyState, JumpInCTA, Tag } from '../../../index'
import {
  GeneralCheck,
  GeneralCopy,
  MenusCommunity,
  NavbarCommunities
} from '../../../foundations/icons'

import styles from './ProfileCommunities.module.css'
import { useProfileCopy } from './profile-copy'

type CommunityCardInfo = {
  id: string
  picture: string
  href: string
  copyHref: string
  name: string
  joined: boolean
  role?: string
  privacy?: 'private' | 'public'
  members?: string
}

function ProfileCommunityCard({ community }: { community: CommunityCardInfo }) {
  const text = useProfileCopy()
  const view = community.joined ? text.joined : text.view
  return (
    <li>
      <CommunityCard
        name={community.name}
        href={community.href}
        openLabel={
          community.joined
            ? text.joinedCommunity(community.name)
            : text.viewCommunity(community.name)
        }
        image={community.picture}
        imageFallback={<NavbarCommunities size={48} aria-hidden="true" />}
        privacy={community.privacy ?? null}
        membersLabel={community.members}
        labels={{ public: text.public, private: text.private, view }}
        coverBadge={
          community.role ? (
            <Tag variant="role" appearance="emphasized">
              {community.role}
            </Tag>
          ) : undefined
        }
        viewIcon={community.joined ? <GeneralCheck size={16} aria-hidden="true" /> : undefined}
        secondaryAction={
          <CopyFeedback
            value={community.copyHref}
            copiedLabel={text.placeDetail.copied}
            successAnnouncement={text.communityLinkCopied}
            errorAnnouncement={text.communityLinkCopyFailed}
          >
            {(copy, state) => (
              <Button
                variant="secondaryLight"
                size="md"
                viewport="responsive"
                iconOnly
                aria-label={text.copyCommunityLink(community.name)}
                onClick={copy}
              >
                {state === 'copied' ? (
                  <GeneralCheck size={16} aria-hidden="true" />
                ) : (
                  <GeneralCopy size={16} aria-hidden="true" />
                )}
              </Button>
            )}
          </CopyFeedback>
        }
      />
    </li>
  )
}

/** One desktop row of the five-column grid. */
const LOADING_CARDS = 5

export function ProfileCommunities({
  own,
  communities,
  total,
  failed,
  retry,
  exploreHref
}: {
  own: boolean
  communities?: readonly CommunityCardInfo[]
  total?: number
  failed: boolean
  retry: () => void
  exploreHref: string
}) {
  const text = useProfileCopy()
  const empty = !failed && communities?.length === 0
  const loading = !failed && !communities
  return (
    <div className={styles.root}>
      {/* One live region, always mounted, so a screen reader hears how loading ended. */}
      <p className={communities?.length || loading ? styles.count : styles.status} role="status">
        {failed ? (
          text.communitiesUnavailable
        ) : !communities ? (
          <>
            {/* The line the count takes once loaded, so the grid does not move when it arrives. */}
            <span aria-hidden="true">{'\u00a0'}</span>
            <span className={styles.visuallyHidden}>{text.loadingCommunities}</span>
          </>
        ) : communities.length > 0 ? (
          text.communityCount(communities.length, total ?? communities.length)
        ) : own ? (
          // The empty message below shows this title; the region only announces it.
          <span className={styles.visuallyHidden}>{text.noCommunitiesTitle}</span>
        ) : (
          <span className={styles.note}>{text.memberNoCommunities}</span>
        )}
      </p>
      {failed ? (
        <div className={styles.errorAction}>
          <Button variant="secondary" size="md" onClick={retry}>
            {text.tryAgain}
          </Button>
        </div>
      ) : null}
      {empty && own ? (
        <EmptyState
          size="lg"
          iconWash
          icon={<MenusCommunity size={48} />}
          title={text.noCommunitiesTitle}
          titleAnnouncedSeparately
          subtitle={text.communitiesEmptySubtitle}
          actions={<JumpInCTA href={exploreHref} size="lg" label={text.exploreCommunities} />}
        />
      ) : null}
      {loading ? (
        <ul className={styles.grid} aria-hidden="true">
          {Array.from({ length: LOADING_CARDS }, (_, index) => (
            <li key={index}>
              <CommunityCard loading />
            </li>
          ))}
        </ul>
      ) : null}
      {communities?.length ? (
        <ul className={styles.grid}>
          {communities.map((community) => (
            <ProfileCommunityCard key={community.id} community={community} />
          ))}
        </ul>
      ) : null}
    </div>
  )
}
