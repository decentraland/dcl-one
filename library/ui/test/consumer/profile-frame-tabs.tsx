import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ProfileFrame, type TabsLinkProps } from '@dcl/one-ui'
import '../../foundations/foundations.css'

// Wider than the owner's production tabs on purpose (the older My labels), so the bar must scroll at 768 to 1024.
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

const menuItems = tabs.map((tab) => ({ ...tab, icon: null }))

/** A profile on its menu or on a section, as a phone shows it; `children` sit in its header, where its dialogs open. */
function Phone({ name, children }: { name: string; children?: ReactNode }) {
  const [active, setActive] = useState(tabs[0]!.id)
  const [view, setView] = useState<'menu' | 'section'>('menu')
  return (
    <ProfileFrame
      header={
        <>
          <h1>{name}</h1>
          {children}
        </>
      }
      tabs={tabs}
      active={active}
      onTab={(id) => {
        setActive(id)
        setView('section')
      }}
      linkComponent={Anchor}
      inDialog
      mobile={{
        view,
        items: menuItems,
        title: tabs.find((tab) => tab.id === active)!.label,
        menuHref: '#',
        // `?page`: as the page does, where the menu's URL is Overview's.
        onMenu: () => {
          setView('menu')
          if (new URLSearchParams(location.search).has('page')) setActive(tabs[0]!.id)
        }
      }}
    >
      <p data-section={name}>Section of {name}</p>
    </ProfileFrame>
  )
}

function Fixture() {
  // `?nested`: the owner's menu with a member's profile open inside it, as the Friends dialog renders it.
  if (new URLSearchParams(location.search).has('nested')) {
    return (
      <Phone name="Owner">
        <Phone name="Member" />
      </Phone>
    )
  }
  return <Phone name="Owner" />
}

createRoot(document.getElementById('root')!).render(<Fixture />)
