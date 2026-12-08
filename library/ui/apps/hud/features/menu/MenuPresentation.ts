
import { createContext } from 'react'

export type MenuPresentation = 'page' | 'lobbyCard'

export const MenuPresentationContext = createContext<MenuPresentation>('page')
