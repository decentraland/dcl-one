import { useEffect, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react'
import { Button, CloseButton, useModalDismiss } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { track } from '@/data/lib/creators/analytics'
import { cx } from '@/data/lib/creators/cx'
import { ModalOverlay } from './ModalOverlay'
import styles from './Modal.module.css'

type Props = {
  title: string
  onClose: () => void
  children: ReactNode
  /** Blocks every close affordance (✕, Escape, scrim) while a submit is in flight. */
  closeDisabled?: boolean
  /** 'medium' for success dialogs, 'large' for wizards, 'wide' for editor-style dialogs (add items); default is the 560px form dialog. */
  size?: 'default' | 'medium' | 'large' | 'wide'
  /** Renders no title bar (confirm/error dialogs); `title` still labels the dialog for a11y. */
  hideTitle?: boolean
  /** With `hideTitle`, still shows a floating ✕ in the dialog corner. */
  showClose?: boolean
  /** Drops the ✕ from the title bar, for work that can't be interrupted. */
  hideClose?: boolean
  /** Tighter dialog padding for small form dialogs (sell, send, update price). */
  compact?: boolean
  /** Removes the dialog padding so children can draw edge-to-edge panes; the title bar keeps its own. */
  flush?: boolean
  /** A wizard's step indicator, drawn in its own band under the title bar on the flat surface. */
  steps?: ReactNode
  /** The flat surface with a ruled title bar, for editor dialogs that draw their own panes (add items). */
  flat?: boolean
  /** The wizard's current step: the body scrolls back to the top when it changes. */
  stepKey?: string | number
  testId?: string
}

export function Modal({
  title,
  onClose,
  children,
  closeDisabled = false,
  size = 'default',
  hideTitle = false,
  showClose = false,
  hideClose = false,
  compact = false,
  flush = false,
  steps,
  flat = false,
  stepKey,
  testId = 'modal'
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    track('bd_modal_opened', { name: testId })
    return () => track('bd_modal_closed', { name: testId })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The body outlives each step, so a step would otherwise open at the previous one's scroll offset.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [stepKey])

  const closeButton = <ModalCloseButton disabled={closeDisabled} testId={`${testId}-close`} />

  return (
    <ModalOverlay
      title={title}
      onClose={onClose}
      closeDisabled={closeDisabled}
      panelRef={panelRef}
      scrimTestId={`${testId}-scrim`}
    >
      <div
        className={styles.dialog}
        ref={panelRef}
        tabIndex={-1}
        data-testid={testId}
        data-size={size}
        data-compact={compact || undefined}
        data-flush={flush || undefined}
        data-steps={steps != null || undefined}
        data-flat={flat || steps != null || undefined}
      >
        {!hideTitle && (
          <div className={styles.titleBar}>
            <ModalTitle>{title}</ModalTitle>
            {!hideClose && closeButton}
          </div>
        )}
        {hideTitle && showClose && <div className={styles.floatingClose}>{closeButton}</div>}
        {steps != null && <div className={styles.steps}>{steps}</div>}
        <div className={styles.body} ref={bodyRef} data-titleless={hideTitle || undefined}>
          {children}
        </div>
      </div>
    </ModalOverlay>
  )
}

/** A panel's visible title. The dialog's own heading, out of view, is the one that is read. */
export function ModalTitle({ children }: { children: ReactNode }) {
  return (
    <span className={styles.title} aria-hidden>
      {children}
    </span>
  )
}

/** Closes the dialog it is drawn in, as Escape and the scrim do. */
export function ModalCloseButton({ disabled, testId }: { disabled?: boolean; testId?: string }) {
  const { t } = useTranslation()
  const dismiss = useModalDismiss()
  return (
    <CloseButton
      variant="thick"
      aria-label={t('modal.close')}
      disabled={disabled}
      data-testid={testId}
      onClick={dismiss}
    />
  )
}

/** An action that leaves the dialog as its close button does, with the exit motion. */
export function ModalDismissButton({
  variant,
  trailingIcon,
  disabled,
  testId,
  children
}: {
  variant?: 'outline'
  trailingIcon?: ReactNode
  disabled?: boolean
  testId?: string
  children: string
}) {
  return (
    <Button
      variant={variant}
      size="md"
      viewport="responsive"
      trailingIcon={trailingIcon}
      disabled={disabled}
      data-testid={testId}
      onClick={useModalDismiss()}
    >
      {children}
    </Button>
  )
}

/** A dialog's action row: on a stepper dialog it spans the dialog under a divider and stays in view while the body scrolls. */
export function ModalFooter({
  className,
  children,
  ...rest
}: { className?: string; children: ReactNode } & Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'children'>) {
  return (
    <div {...rest} className={cx(styles.footer, className)}>
      {children}
    </div>
  )
}
