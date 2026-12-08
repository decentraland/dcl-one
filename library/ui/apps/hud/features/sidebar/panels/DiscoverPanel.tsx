// The Discover panel: the three pages that list what there is to do, each with its key. Events shows the live count and Communities the count streaming voice now. Actions and keys come in by props.

import { CountBadge, MenuList, MenuPanel, MenuRow } from '@dcl/one-ui'
import eventsIcon from '../../../assets/sidebar-rail/discover-events.svg?no-inline'
import placesIcon from '../../../assets/sidebar-rail/discover-places.svg?no-inline'
import communitiesIcon from '../../../assets/sidebar-rail/discover-communities.svg?no-inline'

export interface DiscoverPanelProps {
  eventsKey?: string
  placesKey?: string
  communitiesKey?: string
  liveEvents?: number
  liveCommunities?: number
  onEvents: () => void
  onPlaces: () => void
  onCommunities: () => void
  onClose: () => void
}

const art = (src: string): React.JSX.Element => <img src={src} alt="" width={28} height={28} draggable={false} />

export function DiscoverPanel({
  eventsKey,
  placesKey,
  communitiesKey,
  liveEvents = 0,
  liveCommunities = 0,
  onEvents,
  onPlaces,
  onCommunities,
  onClose
}: DiscoverPanelProps): React.JSX.Element {
  const pick = (act: () => void) => (): void => {
    act()
    onClose()
  }
  return (
    <MenuPanel label="Discover" title="DISCOVER">
      <MenuList>
        <MenuRow
          icon={art(eventsIcon)}
          label="Events"
          hint={eventsKey}
          trailing={liveEvents > 0 ? <CountBadge count={liveEvents} size="sm" /> : undefined}
          onClick={pick(onEvents)}
        />
        <MenuRow icon={art(placesIcon)} label="Places" hint={placesKey} onClick={pick(onPlaces)} />
        <MenuRow
          icon={art(communitiesIcon)}
          label="Communities"
          hint={communitiesKey}
          trailing={liveCommunities > 0 ? <CountBadge count={liveCommunities} size="sm" /> : undefined}
          onClick={pick(onCommunities)}
        />
      </MenuList>
    </MenuPanel>
  )
}
