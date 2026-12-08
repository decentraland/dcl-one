// url=<DCL_FIGMA_FILE>?node-id=8711-17639
// source=components/FriendEntry/FriendEntry.tsx
// component=FriendEntry
// contract=1
import figma from 'figma'

export default {
  example: figma.tsx`<FriendEntry appearance="hud" avatar={avatar} name={name} onOpen={onOpen} onAvatarMenu={onAvatarMenu} actions={actions} />`,
  imports: ["import { FriendEntry } from '@dcl/one-ui'"],
  id: 'friend-entry',
  metadata: { nestable: true }
}
