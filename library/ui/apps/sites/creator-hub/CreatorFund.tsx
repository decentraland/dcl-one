import { useState } from 'react'
import { AnimatedBackground } from '../../../components/AnimatedBackground/AnimatedBackground'
import { Button } from '../../../components/Button/Button'
import { DclLogo } from '../../../components/DclLogo/DclLogo'
import {
  GeneralCheck,
  GeneralPlayers,
  GeneralTime,
  GeneralReminderOn,
  GeneralFeatured
} from '../../../foundations/icons'
import { useMediaQuery } from '../../../hooks/useMediaQuery'
import { HelpAccordion, type HelpAccordionItem } from '../help/HelpAccordion'
import styles from './CreatorFund.module.css'

const HUB = '/download/creator-hub'
const TERMS = '/creator-fund-terms'
const RULES = 'https://docs.decentraland.org/creator/creator-fund/program-rules'
const CDN = 'https://cdn.decentraland.org/@dcl/sites/0.84.1/assets/'
const sections = [
  ['how', 'How it works'],
  ['payouts', 'Payouts'],
  ['eligibility', 'Eligibility'],
  ['dates', 'Dates'],
  ['faq', 'FAQ']
] as const
const scenes = [
  ['Genesis Plaza', 'scene-genesis-plaza-1I4VaoWT.jpg'],
  ['Cryocene', 'scene-cryocene-ns_DnKl0.jpg'],
  ['Cozy Farm', 'scene-cozy-farm-C8HCjcgJ.jpg']
] as const
const signals = [
  [GeneralPlayers, 'New Decentraland Players'],
  [GeneralTime, 'Active Playtime'],
  [GeneralReminderOn, 'Player Retention']
] as const
const facts = [
  ['$30,000', 'In Beta Season rewards'],
  ['$10,000', 'Shared each cycle'],
  ['Nov 15', 'Beta Season starts']
]
const milestones = [
  ['Nov 11', 'Program launch. Opt-in opens in Creator Hub'],
  ['Nov 15 – 30', 'Cycle 1 · $10,000 · Payment by Dec 10'],
  ['Dec 1 – 15', 'Cycle 2 · $10,000 · Payment by Dec 23'],
  ['Dec 16 – 31', 'Cycle 3 · $10,000 · Payment by Jan 11, 2027']
]

type CreatorFundProps = {
  faq: readonly HelpAccordionItem[]
  contactEmail: string
  contactPrompt: string
  googlePlayHref: string
}

function JoinButton() {
  return (
    <Button href={HUB} size="md">
      Join from Creator Hub
    </Button>
  )
}

export function CreatorFund({
  faq,
  contactEmail,
  contactPrompt,
  googlePlayHref
}: CreatorFundProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const mobile = useMediaQuery('(max-width: 767px)')
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', true)
  const navLinks = (
    <>
      {sections.map(([id, label]) => (
        <a className={styles.link} key={id} href={`#${id}`} onClick={() => setMenuOpen(false)}>
          {label}
        </a>
      ))}
      <a
        className={styles.link}
        href={RULES}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => setMenuOpen(false)}
      >
        Rules
      </a>
      <a
        className={styles.link}
        href={TERMS}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => setMenuOpen(false)}
      >
        Terms
      </a>
    </>
  )
  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <div className={styles.navbar}>
          <div className={styles.brand}>
            <a className={styles.link} href="/" aria-label="Visit Decentraland">
              <DclLogo size={40} />
            </a>
            <a className={styles.link} href="#overview">
              <strong>Creator Fund</strong>
              <small>by Decentraland</small>
            </a>
          </div>
          <nav className={styles.desktopLinks} aria-label="Creator Fund sections">
            {navLinks}
          </nav>
          <div className={styles.desktopCta}>
            <JoinButton />
          </div>
          <div className={styles.menuToggle}>
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={menuOpen}
              aria-controls="creator-fund-menu"
              onClick={() => setMenuOpen(!menuOpen)}
            >
              {menuOpen ? 'Close menu' : 'Open menu'}
            </Button>
          </div>
        </div>
        {menuOpen && (
          <nav
            id="creator-fund-menu"
            className={styles.mobileLinks}
            aria-label="Creator Fund sections"
          >
            {navLinks}
            <JoinButton />
          </nav>
        )}
      </header>
      <main>
        <section id="overview" className={styles.hero}>
          <video
            key={`${mobile}-${reducedMotion}`}
            className={styles.heroVideo}
            autoPlay={!reducedMotion}
            loop
            muted
            playsInline
            aria-hidden="true"
            poster={
              mobile
                ? 'https://images.ctfassets.net/ea2ybdmmn1kv/1nUkaxckVENfmyQduvC9Rm/9304ddbd82bba15c44ea698be0fadfa8/hero-mobile.webp'
                : 'https://images.ctfassets.net/ea2ybdmmn1kv/3fZB29mbYNJdp7sv1y2SJ2/108e55d6d3e23cd11e7d75563d81caf5/hero.webp'
            }
          >
            {!reducedMotion && (
              <source
                src={
                  mobile
                    ? 'https://videos.ctfassets.net/ea2ybdmmn1kv/35QAhVRDvfhcDjRbCquYKT/459f381b4445fb5b44b140b2fc4ff80a/hero_mobile.mp4'
                    : 'https://videos.ctfassets.net/ea2ybdmmn1kv/5ELJfyKfvgJMlWi3QXzyt7/28d4d5202e965c08eabc3f9efcf329ea/hero-desktop.mp4'
                }
                type="video/mp4"
              />
            )}
          </video>
          <div className={styles.heroOverlay} />
          <div className={styles.inner}>
            <span className={styles.eyebrow}>Beta starts Nov 15</span>
            <h1 className={styles.title}>
              Creator Fund <br />
              <span className={styles.highlight}>Earn In Decentraland.</span>
            </h1>
            <p className={styles.subtitle}>
              Rewards for experiences that attract and keep real players.
              <br />
              <strong>$30,000</strong> pool shared across three cycles, paid in USDC.
            </p>
            <JoinButton />
            <div className={styles.threeColumns}>
              {facts.map(([value, label]) => (
                <div className={styles.fact} key={label}>
                  <span className={styles.tile}>
                    <GeneralCheck size={24} />
                  </span>
                  <div>
                    <strong>{value}</strong>
                    <span>{label}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
        <section className={styles.section}>
          <div className={`${styles.inner} ${styles.intro}`}>
            <div>
              <a className={styles.homeLink} href="/" aria-label="Visit Decentraland">
                <DclLogo size={56} />
                <h2 className={styles.sectionTitle}>Decentraland</h2>
              </a>
              <p className={styles.awarded}>$349k+ awarded to creators in 2026 so far.</p>
              <ul className={styles.platforms} aria-label="Download Decentraland">
                {(
                  [
                    ['Android', googlePlayHref],
                    [
                      'iOS',
                      'https://apps.apple.com/app/apple-store/id6478403840?pt=126284288&ct=Decentraland%20Home%20iOS&mt=8'
                    ],
                    ['Windows', 'https://decentraland.org/download'],
                    ['Mac', 'https://decentraland.org/download']
                  ] as const
                ).map(([name, href]) => (
                  <li key={name}>
                    <Button
                      href={href}
                      variant="outline"
                      size="sm"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {name}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
            <div className={styles.scenes}>
              {scenes.map(([name, image]) => (
                <img
                  key={name}
                  src={`${CDN}${image}`}
                  alt={`${name} scene in Decentraland`}
                  loading="lazy"
                />
              ))}
            </div>
          </div>
        </section>
        <section id="how" className={`${styles.section} ${styles.band}`}>
          <AnimatedBackground />
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>How It Works</h2>
            <ol className={styles.threeColumns}>
              <li className={styles.card}>
                <span className={styles.step}>01</span>
                <span className={styles.tile}>
                  <GeneralCheck size={32} />
                </span>
                <h3 className={styles.cardTitle}>Join</h3>
                <p className={styles.copy}>
                  <a className={styles.link} href={HUB}>
                    Download Creator Hub
                  </a>{' '}
                  and Opt&nbsp;In to the program.
                </p>
              </li>
              <li className={styles.card}>
                <span className={styles.step}>02</span>
                <span className={styles.tile}>
                  <GeneralPlayers size={32} />
                </span>
                <h3 className={styles.cardTitle}>Grow</h3>
                <p className={styles.copy}>Keep players coming back.</p>
              </li>
              <li className={styles.card}>
                <span className={styles.step}>03</span>
                <span className={styles.tile}>
                  <GeneralFeatured size={32} />
                </span>
                <h3 className={styles.cardTitle}>Payout</h3>
                <p className={styles.copy}>$10,000 pool split after each cycle ends.</p>
              </li>
            </ol>
          </div>
        </section>
        <section className={`${styles.section} ${styles.rewards}`}>
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>What We Reward</h2>
            <p className={styles.copy}>
              Each cycle, the pool is shared based on player engagement.
            </p>
            <ul className={styles.threeColumns}>
              {signals.map(([SignalIcon, label]) => (
                <li className={styles.card} key={label}>
                  <span className={styles.tile}>
                    <SignalIcon size={32} />
                  </span>
                  <h3 className={styles.cardTitle}>{label}</h3>
                </li>
              ))}
            </ul>
            <div className={styles.real}>
              <h3 className={styles.cardTitle}>Real Players. Real Play.</h3>
              <p className={styles.copy}>
                We review experiences for bots and fake activity, which can mean withheld payouts or
                exclusion from the Creator Fund. Only real players on official Decentraland apps who
                follow the Terms of Use count.
              </p>
            </div>
          </div>
        </section>
        <section id="payouts" className={`${styles.section} ${styles.band}`}>
          <AnimatedBackground />
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>Payouts</h2>
            <dl className={styles.payouts}>
              <div>
                <dt>When</dt>
                <dd>
                  Within 14 days after each cycle ends.{' '}
                  <a className={styles.link} href="#dates">
                    See Below
                  </a>
                </dd>
              </div>
              <div>
                <dt>Currency</dt>
                <dd>USDC (ERC-20) on Ethereum mainnet.</dd>
              </div>
              <div>
                <dt>Where</dt>
                <dd>The Payout Wallet you set in Creator Hub.</dd>
              </div>
              <div>
                <dt>Leaderboard</dt>
                <dd>The top experiences and their rewards appear on a public leaderboard.</dd>
              </div>
            </dl>
          </div>
        </section>
        <section id="eligibility" className={styles.section}>
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>Eligibility</h2>
            <div className={styles.twoColumns}>
              <div className={styles.card}>
                <h3 className={styles.cardTitle}>You</h3>
                <ul>
                  <li>Are at least 18 years old.</li>
                  <li>Own the LAND, NAME or World where your experience is deployed.</li>
                  <li>Sign the Program Terms with the owning wallet.</li>
                  <li>Meet the Program Terms’ eligibility requirements.</li>
                </ul>
              </div>
              <div className={styles.card}>
                <h3 className={styles.cardTitle}>Your Scene Or World</h3>
                <ul>
                  <li>
                    Follows Decentraland Terms of Use and Content Policy throughout the cycle.
                  </li>
                  <li>Has no gambling or other 18+ restricted content.</li>
                  <li>
                    Stops counting if it is removed, and doesn’t count for a cycle in which it is
                    transferred.
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>
        <section id="dates" className={styles.section}>
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>Creator Fund: Beta Schedule</h2>
            <div className={styles.timeline} aria-hidden="true">
              <div className={styles.cycles}>
                <span>Cycle 1</span>
                <span>Cycle 2</span>
                <span>Cycle 3</span>
              </div>
              <div className={styles.ticks}>
                {['Nov 1', 'Nov 15', 'Dec 1', 'Dec 16', 'Dec 31', 'Jan 11'].map((tick) => (
                  <span key={tick}>{tick}</span>
                ))}
              </div>
            </div>
            <ul className={styles.milestones}>
              {milestones.map(([date, text]) => (
                <li key={date}>
                  <strong>{date}</strong>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
        <section className={styles.section}>
          <div className={styles.inner}>
            <div className={`${styles.moreWays} ${styles.band}`}>
              <AnimatedBackground />
              <div className={styles.bandContent}>
                <h2 className={styles.sectionTitle}>More Ways To Earn</h2>
                <ul>
                  <li>
                    Sell Wearables and Emotes and <strong>keep 97.5%</strong> of each sale
                  </li>
                  <li>
                    Apply for <strong>Creator Success</strong> funding and grants
                  </li>
                  <li>
                    Win prizes in <strong>Buildathons, Game Jams</strong> and seasonal contests
                  </li>
                  <li>
                    <strong>In-game creator purchases</strong> coming soon
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>
        <section id="join" className={`${styles.section} ${styles.join}`}>
          <div className={styles.inner}>
            <h2 className={styles.sectionTitle}>Creator Fund Starts November 15</h2>
            <p className={styles.copy}>
              Build from day one.{' '}
              <a className={styles.link} href={TERMS} target="_blank" rel="noopener noreferrer">
                See Terms
              </a>
            </p>
            <JoinButton />
          </div>
          <img
            src={`${CDN}avatars-Dliamc8_.webp`}
            alt="Decentraland community avatars"
            width={1920}
            height={620}
            loading="lazy"
          />
        </section>
        <section id="faq" className={styles.section}>
          <div className={`${styles.inner} ${styles.faq}`}>
            <h2 className={styles.sectionTitle}>FAQ</h2>
            <HelpAccordion items={faq} />
            <p className={styles.copy}>
              {contactPrompt}{' '}
              <a className={styles.link} href={`mailto:${contactEmail}`}>
                {contactEmail}
              </a>
            </p>
          </div>
        </section>
      </main>
    </div>
  )
}
