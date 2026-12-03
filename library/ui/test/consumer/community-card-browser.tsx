import '@fontsource-variable/inter'
import '../../foundations/foundations.css'
import { createRoot } from 'react-dom/client'
import { Button, CommunityCard } from '../../index'

const params = new URLSearchParams(location.search)
const privacy = params.has('private') ? 'private' : 'public'
const description =
  'People build together and share what they learn. There are workshops, pictures and events for every new member.'
const status = document.createElement('output')
document.body.append(status)

createRoot(document.getElementById('root')!).render(
  <main style={{ width: 280 }}>
    <CommunityCard
      name="Builders Guild"
      ownerName="by Jane"
      privacy={privacy}
      requestPending={params.has('sent')}
      description={description}
      membersLabel="42 members"
      openAction={() => {
        status.value = 'Opened'
      }}
      actions={
        <Button
          size="md"
          variant="secondaryLight"
          onClick={() => {
            status.value = 'Acted'
          }}
        >
          Join
        </Button>
      }
    />
  </main>
)
