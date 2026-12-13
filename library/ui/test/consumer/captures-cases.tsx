// Views for captures/capture.ts's test: some keep its rules in a way a real view may need, the others each break one.
import { useEffect, useState } from 'react'
import { ItemThumb } from '@dcl/one-ui'
import { mountCapturePage } from '../../captures/page'
import { CAPTURE_VIEWS } from '../../captures/views'

const real = (id: string) => CAPTURE_VIEWS.find((view) => view.id === id)!

function Later() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 50)
    return () => clearTimeout(timer)
  }, [])
  return <p>{shown ? 'Ready' : 'Loading'}</p>
}

const card = {
  padding: 48,
  background: '#ff2d55',
  color: '#ffffff',
  font: '700 48px Inter, sans-serif'
}

/** A card that fades in over three seconds: a capture must show it as it ends, as `still` draws it. */
function FadesIn() {
  return (
    <>
      <style>{'@keyframes captures-fade { from { opacity: 0 } to { opacity: 1 } }'}</style>
      <p style={{ ...card, animation: 'captures-fade 3s linear' }}>Faded in</p>
    </>
  )
}

function Throws(): never {
  throw new Error('The view could not draw')
}

mountCapturePage([
  // The fee going up after the authorization, under the texts of the fee going up before anything was sent.
  {
    ...real('shop/ethereum/fee-moved'),
    id: 'test/captures/fee-moved-drawn-after-approval',
    render: real('shop/ethereum/fee-moved-after-approval').render
  },
  {
    id: 'test/captures/fine',
    title: 'Draws what it says',
    shows: ['Sunset Estate'],
    render: () => <p>Sunset Estate</p>
  },
  {
    id: 'test/captures/wrong-state',
    title: 'Shows another state',
    shows: ['Purchase complete!'],
    render: () => <p>Purchase in progress</p>
  },
  {
    id: 'test/captures/missing-picture',
    title: 'Names a picture the page does not have',
    shows: ['Sunset Estate'],
    render: () => (
      <>
        <p>Sunset Estate</p>
        <ItemThumb image="/assets/no-such-picture.webp" alt="" size={72} />
      </>
    )
  },
  {
    id: 'test/captures/fades-in',
    title: 'Fades in',
    shows: ['Faded in'],
    render: () => <FadesIn />
  },
  {
    id: 'test/captures/still',
    title: 'Drawn as the fade ends',
    shows: ['Faded in'],
    render: () => <p style={card}>Faded in</p>
  },
  // Taller than the window, with scrollbars that take room, as Linux draws them (styled ones do on any platform).
  {
    id: 'test/captures/taller',
    title: 'Taller than the window, with scrollbars that take room',
    shows: ['Taller'],
    render: () => (
      <>
        <style>{'::-webkit-scrollbar { width: 15px; height: 15px }'}</style>
        <p style={{ ...card, height: 2000 }}>Taller</p>
      </>
    )
  },
  {
    id: 'test/captures/throws',
    title: 'Throws while drawing',
    shows: [],
    render: () => <Throws />
  },
  {
    id: 'test/captures/later',
    title: 'Shows its text only after drawing',
    shows: ['Ready'],
    render: () => <Later />
  }
])
