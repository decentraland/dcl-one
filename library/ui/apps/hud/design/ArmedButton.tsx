// A Button that answers only after ARM_MS, for confirms that spend or give away items (SEND GIFT, SEND TIP, BUY ITEM). Until armed it is aria-disabled, so a stray second click cannot confirm.

import { useEffect, useState } from 'react'
import { Button } from '@dcl/one-ui'

export const ARM_MS = 500

type ArmedButtonProps = Omit<
  Extract<React.ComponentProps<typeof Button>, { appearance: 'hud'; control?: undefined; href?: undefined }>,
  'appearance' | 'onClick' | 'children' | 'label'
> & {
  onClick?: () => void
  children: Exclude<React.ReactNode, null | undefined | boolean>
}

export function useArmed(): boolean {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), ARM_MS)
    return () => clearTimeout(timer)
  }, [])
  return armed
}

export function ArmedButton({ onClick, ...props }: ArmedButtonProps): React.JSX.Element {
  const armed = useArmed()
  return <Button appearance="hud" {...props} onClick={armed ? onClick : undefined} aria-disabled={armed ? props['aria-disabled'] : true} />
}
