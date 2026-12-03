import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AnchoredMenu, Dropdown, KebabMenu, Modal, Tooltip } from '@dcl/one-ui'
import '../../foundations/foundations.css'

function Controls({ kind }: { kind: string | null }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)

  const pick = () => setPicked('Selected')
  return (
    <>
      {kind === 'menu' ? (
        <>
          <button ref={setAnchor} onClick={() => setOpen(true)}>
            Open overlay
          </button>
          {open && anchor ? (
            <AnchoredMenu
              anchor={{
                x: anchor.getBoundingClientRect().left,
                y: anchor.getBoundingClientRect().bottom
              }}
              ignore={anchor}
              items={[{ label: 'Select', onClick: pick }]}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </>
      ) : kind === 'kebab' ? (
        <KebabMenu
          label="Open overlay"
          items={(close) => [
            {
              label: 'Select',
              onClick: () => {
                pick()
                close()
              }
            }
          ]}
        />
      ) : kind === 'dropdown' ? (
        <Dropdown
          label="Open overlay"
          options={[{ label: 'Select', value: 'Selected' }]}
          value={picked}
          onChange={setPicked}
        />
      ) : (
        <Tooltip
          portal
          interactive
          side="bottom"
          open={open}
          trigger="manual"
          onOpenChange={setOpen}
          content={<button onClick={pick}>Select</button>}
        >
          <button onClick={() => setOpen(true)}>Open overlay</button>
        </Tooltip>
      )}
      <output>{picked}</output>
    </>
  )
}

function Fixture() {
  const [open, setOpen] = useState(true)
  const params = new URLSearchParams(location.search)
  const controls = <Controls kind={params.get('kind')} />
  if (params.has('outside')) return controls
  return open ? (
    <Modal title="Example" onClose={() => setOpen(false)}>
      {controls}
    </Modal>
  ) : null
}

createRoot(document.getElementById('root')!).render(<Fixture />)
