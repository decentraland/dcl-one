import { CommunityCard } from '@dcl/one-ui'
import { createRoot } from 'react-dom/client'
import '../../foundations/foundations.css'

const description =
  'Community description for members who explore live events, build new places and share ideas. The whole description remains available when the card shows an excerpt. Explore all activities in the community. See upcoming events and more experiences.'
const details = { ownerName: 'Ada', membersLabel: '100 members' }

createRoot(document.getElementById('root')!).render(
  <main style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
    <div id="narrow" style={{ width: 280 }}>
      <CommunityCard {...details} name="Narrow card" href="#narrow" description={description} />
    </div>
    <div id="wide" style={{ width: 400 }}>
      <CommunityCard {...details} name="Wide card" href="#wide" description={description} />
    </div>
    <div id="empty" style={{ width: 280 }}>
      <CommunityCard {...details} name="No description card" href="#empty" description="   " />
    </div>
  </main>
)
