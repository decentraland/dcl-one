import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ProfileFrame, type TabsLinkProps } from '@dcl/one-ui'
import '../../foundations/foundations.css'

// The owner's tab bar with Referral Rewards on: the widest the profile shows.
const tabs = [
  'Overview',
  'My Assets',
  'My Communities',
  'My Places',
  'My Photos',
  'Referral Rewards'
].map((label) => ({ id: label.toLowerCase().replaceAll(' ', '-'), label, href: '#' + label }))

function Anchor(props: TabsLinkProps) {
  return <a {...props} />
}

function Fixture() {
  const [active, setActive] = useState(tabs[0]!.id)
  return (
    <ProfileFrame
      header={<h1>Owner</h1>}
      tabs={tabs}
      active={active}
      onTab={setActive}
      linkComponent={Anchor}
      inDialog
      mobile={{ view: 'section', items: [], title: 'Overview', menuHref: '#', onMenu: () => {} }}
    >
      <p>Section</p>
    </ProfileFrame>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
