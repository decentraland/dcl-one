import { useEffect, useState } from 'react'
import { useRouteLoaderData } from 'react-router'
import { useAuth } from '@/data/lib/auth/context'
import { afterLoadIdle } from '@/data/lib/creators/idle'
import { useIntercom } from '../../help/intercom'

// Raised clears the bottom controls of the full-screen pages: the item editor's footer and the preview's playback bar.
const SETTINGS = { alignment: 'right', vertical_padding: 20 } as const
const RAISED_SETTINGS = { alignment: 'right', vertical_padding: 84 } as const

/** The Create pages' help chat launcher. It boots once the page is idle: the widget is heavy third-party script. */
export function useHelpChat(raised = false) {
  const appId = (useRouteLoaderData('root') as { intercomAppId?: string } | undefined)?.intercomAppId ?? ''
  const { address } = useAuth()
  const [idle, setIdle] = useState(false)
  useEffect(() => afterLoadIdle(() => setIdle(true)), [])
  useIntercom(idle ? appId : '', raised ? RAISED_SETTINGS : SETTINGS, address)
}
