import { createRoot } from 'react-dom/client'
import { Alert, Button } from '@dcl/one-ui'
import '../../foundations/foundations.css'

const message = 'You need more ETH for the new fee.'
const long =
  'You need more ETH for the new fee. Buy some and come back: the purchase waits for you here.'

const twoButtons = (
  <>
    <Button size="sm" variant="secondary">
      Back to cart
    </Button>
    <Button size="sm">Try again</Button>
  </>
)

function Fixture() {
  return (
    <main
      style={{
        display: 'grid',
        gap: 24,
        padding: 24,
        background: 'var(--dcl-brand-purple, #4c147c)'
      }}
    >
      {/* The purchase dialogs' content column, 512px on the web and narrower on a phone. */}
      <div style={{ width: 'min(512px, 100%)', display: 'grid', gap: 24 }}>
        <div data-case="one-line">
          <Alert
            tone="warning"
            control={
              <Button size="sm" variant="secondary">
                Buy ETH
              </Button>
            }
          >
            {message}
          </Alert>
        </div>
        <div data-case="wrapped">
          <Alert
            tone="warning"
            control={
              <Button size="sm" variant="secondary">
                Buy ETH
              </Button>
            }
          >
            {long}
          </Alert>
        </div>
        {(['warning', 'error', 'info', 'success'] as const).map((tone) => (
          <div key={tone} data-case={tone}>
            <Alert tone={tone}>{message}</Alert>
          </div>
        ))}
        <div data-case="actions-one-line">
          <Alert tone="warning" actions={<Button size="sm">Try again</Button>}>
            {message}
          </Alert>
        </div>
      </div>
      {/* The cart's column, with room for both buttons beside the message. */}
      <div style={{ width: 'min(640px, 100%)' }} data-case="actions">
        <Alert tone="warning" actions={twoButtons}>
          {long}
        </Alert>
      </div>
      {/* A narrow dialog, on a screen of any width. */}
      <div style={{ width: 'min(340px, 100%)' }} data-case="actions-narrow">
        <Alert
          tone="warning"
          actions={
            <>
              <Button size="sm">Resume</Button>
              <Button size="sm" variant="outline">
                Dismiss
              </Button>
            </>
          }
        >
          {long}
        </Alert>
      </div>
      {/* Buttons that don't fit side by side, and one whose label is longer than the alert. */}
      <div style={{ width: 'min(340px, 100%)' }} data-case="actions-wrap">
        <Alert
          tone="warning"
          actions={
            <>
              <Button size="sm">Look at the purchase</Button>
              <Button size="sm" variant="outline">
                Go back to the cart
              </Button>
            </>
          }
        >
          {long}
        </Alert>
      </div>
      <div style={{ width: 'min(240px, 100%)' }} data-case="actions-long">
        <Alert
          tone="warning"
          actions={<Button size="sm">Look at the purchase that is still waiting</Button>}
        >
          {long}
        </Alert>
      </div>
      {/* As wide as what it holds, like a card of a page that fits its content. */}
      <div style={{ display: 'flex' }}>
        <div data-case="actions-fit">
          <Alert
            tone="info"
            actions={
              <Button size="sm" variant="secondary">
                Try again
              </Button>
            }
          >
            {long}
          </Alert>
        </div>
      </div>
      {/* The notice a purchase ends on, with buttons. */}
      <div style={{ width: 'min(640px, 100%)' }} data-case="actions-lg">
        <Alert tone="warning" size="lg" actions={twoButtons}>
          {long}
        </Alert>
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
