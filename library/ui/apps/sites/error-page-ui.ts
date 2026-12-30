// The static error page renderer loads modules through Vite SSR. Keep this entry in the
// same order as the public exports so the used CSS modules retain their cascade.
export { Button } from '../../components/Button/Button'
export { AnimatedBackground } from '../../components/AnimatedBackground/AnimatedBackground'
export { GeneralDecentraland, GeneralDecentralandColor } from '../../foundations/icons/general'
export { default as errorsNotFoundAvatarUrl } from './assets/errors/not-found-avatar.webp'
