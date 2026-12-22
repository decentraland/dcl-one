import { useContext, type ReactNode } from 'react'
import { Button } from '../../../components/Button/Button'
import { SitesLocaleContext } from '../chrome/sites-locale'
import styles from './DiscordInvitePage.module.css'

const messages = {
  en: [
    "Verify you're human to join the Decentraland community on Discord.",
    'Join Discord',
    "We couldn't create your invite.",
    'Try again'
  ],
  es: [
    'Verificá que sos una persona para unirte a la comunidad de Decentraland en Discord.',
    'Unirme a Discord',
    'No pudimos crear tu invitación.',
    'Reintentar'
  ],
  fr: [
    'Confirmez que vous êtes humain pour rejoindre la communauté Decentraland sur Discord.',
    'Rejoindre Discord',
    'Impossible de créer votre invitation.',
    'Réessayer'
  ],
  ja: [
    'Discord の Decentraland コミュニティに参加するには、人間であることを確認してください。',
    'Discord に参加',
    '招待を作成できませんでした。',
    '再試行'
  ],
  ko: [
    'Discord의 Decentraland 커뮤니티에 참여하려면 사람임을 확인하세요.',
    'Discord 참여',
    '초대를 만들 수 없습니다.',
    '다시 시도'
  ],
  zh: ['请完成人机验证以加入 Decentraland Discord 社区。', '加入 Discord', '无法创建邀请。', '重试']
} as const

type Props = {
  pending: boolean
  invite?: string | null
  challenge: ReactNode
  onRetry?: () => void
}

export function DiscordInvitePage({ pending, invite, challenge, onRetry }: Props) {
  const locale = useContext(SitesLocaleContext)?.locale ?? 'en'
  const [description, join, error, retry] = messages[locale]
  return (
    <main className={styles.page}>
      <h1>Decentraland Discord</h1>
      <p>{description}</p>
      {pending ? (
        <Button disabled loading>
          {join}
        </Button>
      ) : invite ? (
        <Button href={invite} target="_blank" rel="noopener noreferrer">
          {join}
        </Button>
      ) : !challenge ? (
        <>
          <p role="alert">{error}</p>
          {onRetry && <Button onClick={onRetry}>{retry}</Button>}
        </>
      ) : (
        <>
          {invite === null && <p role="alert">{error}</p>}
          {challenge}
        </>
      )}
    </main>
  )
}
