
import { useEffect, useState } from 'react'
import { serviceUrl } from '@hud-host'
import { openPopup } from '../design'
import { Mark } from '../design/Glyphs'
import styles from './WorldVisitModal.module.css'

const WORLDS_API = `${serviceUrl('places')}/api/worlds`

interface WorldInfo {
  title?: string
  description?: string
  image?: string
}

export function WorldVisitModal({
  worldName,
  title,
  onCancel,
  onConfirm
}: {
  worldName: string
  title?: string
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const [info, setInfo] = useState<WorldInfo>({ title })
  const [imageBroken, setImageBroken] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    setImageBroken(false)
    fetch(`${WORLDS_API}?names=${encodeURIComponent(worldName)}`, { signal: ac.signal })
      .then((r) => r.json())
      .then((j: { data?: WorldInfo[] }) => {
        const w = j.data?.[0]
        if (w) setInfo((prev) => ({ title: w.title || prev.title, description: w.description, image: w.image }))
      })
      .catch(() => undefined)
    return () => ac.abort()
  }, [worldName])

  const friendly = info.title && info.title !== worldName ? info.title : ''

  return (
    <div className={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Visit world">
      <button type="button" className={styles.close} aria-label="Close" onClick={onCancel}><Mark name="close" /></button>
      <div className={styles.question}>Do you want to jump to the following world?</div>
      {info.image && !imageBroken && (
        <img className={styles.cover} src={info.image} alt="" loading="lazy" onError={() => setImageBroken(true)} />
      )}
      <div className={styles.realm}>{worldName}</div>
      {friendly && <div className={styles.realmSub}>{friendly}</div>}
      {info.description && <p className={styles.description}>{info.description}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.cancel} onClick={onCancel}>CANCEL</button>
        <button type="button" className={styles.go} onClick={onConfirm}>CONTINUE</button>
      </div>
    </div>
  )
}

export function openWorldVisit(opts: {
  worldName: string
  title?: string
  onConfirm: () => void
}): () => void {
  return openPopup((close) => (
    <WorldVisitModal
      worldName={opts.worldName}
      title={opts.title}
      onCancel={close}
      onConfirm={() => {
        close()
        opts.onConfirm()
      }}
    />
  ))
}
