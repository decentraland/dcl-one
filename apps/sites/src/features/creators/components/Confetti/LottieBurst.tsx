import Lottie from 'lottie-react'
import animationData from './confettiAnimation.json'

// Its own module so lottie-web stays out of the entry chunk; a static import also settles lottie-react's CommonJS default export in dev.
export default function LottieBurst() {
  return <Lottie animationData={animationData} loop={1} />
}
