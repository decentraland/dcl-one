import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '../../../components/Button/Button'
import { Footer, FooterChevron } from '../../../components/Footer/Footer'
import { InputWebCreatorTools } from '../../../components/InputWebCreatorTools/InputWebCreatorTools'
import {
  GeneralDecentraland,
  GeneralDownload,
  GeneralGraphics,
  GeneralQuestion,
  GeneralSupport,
  GeneralMarketplace,
  GeneralTools,
  GeneralCatalog,
  GeneralBlog,
  GeneralVote
} from '../../../foundations/icons'
import wordmark from '../assets/dcl_name.svg'
import { sitesFooterCopy, type SitesFooterCopy } from './footer-copy'
import {
  SITES_LANGUAGES,
  SitesLocaleContext,
  saveSitesLocale,
  sitesLanguage,
  type SitesLocale
} from './sites-locale'
import styles from './SitesFooter.module.css'

function footerColumns(docsUrl: (path?: string) => string, copy: SitesFooterCopy) {
  return [
    {
      id: 'getting-started',
      title: copy.getting_started.title,
      links: [
        {
          label: copy.getting_started.what_is,
          icon: GeneralDecentraland,
          href: docsUrl('player/introduction/about-decentraland')
        },
        { label: copy.getting_started.download, icon: GeneralDownload, href: '/download' },
        {
          label: copy.getting_started.system_requirements,
          icon: GeneralGraphics,
          href: docsUrl('player/decentraland-in-world/settings-and-performance')
        },
        {
          label: copy.getting_started.faqs,
          icon: GeneralQuestion,
          href: docsUrl('player/faqs/decentraland-101')
        },
        { label: copy.getting_started.contact_support, icon: GeneralSupport, href: '/help' }
      ]
    },
    {
      id: 'resources',
      title: copy.resources.title,
      links: [
        { label: copy.resources.marketplace, icon: GeneralMarketplace, href: '/shop' },
        { label: copy.resources.creator_hub, icon: GeneralTools, href: '/create' },
        { label: copy.resources.docs, icon: GeneralCatalog, href: docsUrl() },
        { label: copy.resources.blog, icon: GeneralBlog, href: '/blog' },
        { label: copy.resources.vote, icon: GeneralVote, href: 'https://decentraland.org/dao' }
      ]
    }
  ]
}

const LEGAL = [
  ['privacy', '/privacy'],
  ['terms', '/terms'],
  ['content', '/content-policy'],
  ['ethics', '/ethics']
] as const

export type FooterCopy = SitesFooterCopy

const LANG_STORAGE_KEY = 'dcl:lang'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type NewsletterState =
  | { phase: 'idle' }
  | { phase: 'sending' }
  | { phase: 'ok' }
  | { phase: 'error'; reason: 'invalidEmail' | 'failed' }

export default function SitesFooter({
  footerCopy = sitesFooterCopy.en,
  docsUrl,
  onSubscribe
}: {
  footerCopy?: FooterCopy
  docsUrl: (path?: string) => string
  onSubscribe: (email: string) => Promise<void>
}) {
  const [email, setEmail] = useState('')
  const [news, setNews] = useState<NewsletterState>({ phase: 'idle' })
  const submitNewsletter = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const value = email.trim()
    if (!EMAIL_RE.test(value)) {
      setNews({ phase: 'error', reason: 'invalidEmail' })
      return
    }
    setNews({ phase: 'sending' })
    onSubscribe(value)
      .then(() => {
        setNews({ phase: 'ok' })
        setEmail('')
      })
      .catch(() => {
        setNews({ phase: 'error', reason: 'failed' })
      })
  }

  const [storedLocale, setStoredLocale] = useState<SitesLocale>('en')
  const preference = useContext(SitesLocaleContext)
  const lang = sitesLanguage(preference?.locale ?? storedLocale)
  const copy = footerCopy
  const columns = footerColumns(docsUrl, copy)
  const [langOpen, setLangOpen] = useState(false)
  const langRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (preference) return
    try {
      setStoredLocale(sitesLanguage(window.localStorage.getItem(LANG_STORAGE_KEY)).code)
    } catch {
      // Locale selection also works in documents where storage is unavailable.
    }
  }, [preference])

  useEffect(() => {
    if (!langOpen) return
    const onDown = (e: MouseEvent) => {
      if (langRef.current && !langRef.current.contains(e.target as Node)) setLangOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLangOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [langOpen])

  const pickLang = (locale: SitesLocale) => {
    if (preference) {
      preference.onSelect(locale)
    } else {
      setStoredLocale(locale)
      try {
        window.localStorage.setItem(LANG_STORAGE_KEY, locale)
      } catch {
        // Locale selection also works in documents where storage is unavailable.
      }
    }
    setLangOpen(false)
    saveSitesLocale(locale)
  }

  return (
    <Footer
      logo={
        <img
          className={styles.wordmark}
          src={wordmark}
          alt="Decentraland"
          width={384}
          height={48}
        />
      }
      newsletter={
        <div className={styles.news}>
          <p className={styles.newstitle}>{copy.newsletter.title}</p>
          <form className={styles.newsform} onSubmit={submitNewsletter} noValidate>
            <InputWebCreatorTools
              type="email"
              label={copy.newsletter.emailLabel}
              labelHidden
              placeholder={copy.newsletter.placeholder}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value)
                if (news.phase !== 'idle') setNews({ phase: 'idle' })
              }}
              disabled={news.phase === 'sending'}
              action={
                <Button type="submit" size="lg" disabled={news.phase === 'sending'}>
                  {news.phase === 'sending' ? copy.newsletter.sending : copy.newsletter.cta}
                </Button>
              }
            />
          </form>
          {news.phase === 'ok' && (
            <p className={`${styles.newsnote} ${styles.newsnoteOk}`} role="status">
              {copy.newsletter.subscribed}
            </p>
          )}
          {news.phase === 'error' && (
            <p className={`${styles.newsnote} ${styles.newsnoteError}`} role="alert">
              {copy.newsletter[news.reason]}
            </p>
          )}
        </div>
      }
      columns={columns}
      menuLabel={copy.menu}
      connectLabel={copy.connect}
      legal={LEGAL.map(([key, href]) => ({ label: copy.legal[key], href }))}
      language={
        <div className={styles.langwrap} ref={langRef}>
          <button
            type="button"
            className={styles.lang}
            aria-label={`${copy.language.change}: ${lang.label}`}
            aria-haspopup="listbox"
            aria-expanded={langOpen}
            onClick={() => setLangOpen((o) => !o)}
          >
            <img className={styles.flag} src={lang.flag} alt="" width="16" height="16" />
            {lang.label}
            <FooterChevron />
          </button>
          {langOpen && (
            <div className={styles.langmenu} role="listbox" aria-label={copy.language.label}>
              {SITES_LANGUAGES.map((l) => (
                <button
                  key={l.code}
                  type="button"
                  role="option"
                  aria-selected={l.code === lang.code}
                  className={styles.langopt}
                  onClick={() => pickLang(l.code)}
                >
                  <img className={styles.flag} src={l.flag} alt="" width="16" height="16" />
                  {l.label}
                </button>
              ))}
            </div>
          )}
        </div>
      }
      copyright={<>&copy; {new Date().getFullYear()} Decentraland</>}
    />
  )
}
