import type { ReactNode } from 'react'
import './ldsubmithangoutview.css'

function SubmitHangoutView({ children }: { children?: ReactNode }) {
  return <main className="submit-hangout-route">{children}</main>
}

export { SubmitHangoutView }
