
import { Button } from '@dcl/one-ui'

type Shape = 'square' | 'circle' | 'pill'

type SharedProps = Extract<React.ComponentProps<typeof Button>, { appearance: 'hud'; control: Shape; href?: undefined }>

interface ControlButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: SharedProps['variant']
  shape?: Shape
  size?: SharedProps['size']
  active?: SharedProps['active']
}

export function ControlButton({ shape = 'square', ...rest }: ControlButtonProps): React.JSX.Element {
  return <Button {...({ ...rest, appearance: 'hud', control: shape } as SharedProps)} />
}
