import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { InputWebCreatorTools, WebTextarea } from '@dcl/one-ui'
import {
  AllInclusiveIcon as AnyIcon,
  FormatListNumberedIcon as MultipleIcon,
  LinearScaleIcon as RangeIcon,
  TagIcon as SingleIcon
} from '../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import {
  MappingType,
  TOKEN_ID_MAX_LENGTH,
  fromMappingDraft,
  toMappingDraft,
  type Mapping,
  type MappingDraft
} from '@/data/lib/creators/mappings'
import { Select, type SelectOption } from '../Select'
import { InfoTooltip } from '../Tooltip'
import styles from './MappingEditor.module.css'

type Props = {
  value: Mapping | null
  /** Fires on every edit; `mapping` is null while the draft is incomplete or invalid. */
  onChange: (mapping: Mapping | null, draft: MappingDraft) => void
  disabled?: boolean
  /** One-line layout for table rows. */
  compact?: boolean
  /** Shows the "what is this" tooltip next to the type select. */
  withHelp?: boolean
  /** Names the controls as a group, so several editors on one screen (one per row) can be told apart. */
  groupLabel?: string
  testId?: string
}

const TYPES = [MappingType.ANY, MappingType.SINGLE, MappingType.MULTIPLE, MappingType.RANGE]
const ICONS = {
  [MappingType.ANY]: <AnyIcon fontSize="small" />,
  [MappingType.SINGLE]: <SingleIcon fontSize="small" />,
  [MappingType.MULTIPLE]: <MultipleIcon fontSize="small" />,
  [MappingType.RANGE]: <RangeIcon fontSize="small" />
}
const DIGITS_AND_SEPARATORS = /[^\d\s,;]/g
const DIGITS = /\D/g

/** Which tokens of the linked contract unlock the item: all of them, one, a list, or a range of ids. */
export function MappingEditor({
  value,
  onChange,
  disabled = false,
  compact = false,
  withHelp = true,
  groupLabel,
  testId = 'mapping-editor'
}: Props) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<MappingDraft>(() => toMappingDraft(value))
  // A value coming back from the server replaces the draft only while the draft still shows the previous value: what
  // the user typed while a save was in flight wins over that save's refetch. Drafts are compared, not mappings, so an
  // item without one (the empty draft) also follows a mapping saved elsewhere.
  const valueKey = JSON.stringify(value)
  const previousValue = useRef(value)
  useEffect(() => {
    const untouchedDraft = JSON.stringify(toMappingDraft(previousValue.current))
    previousValue.current = value
    setDraft(current => (JSON.stringify(current) === untouchedDraft ? toMappingDraft(value) : current))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valueKey])

  const options = useMemo<SelectOption<MappingType>[]>(
    () => TYPES.map(type => ({ value: type, label: t(`mapping_editor.type.${type}`), icon: ICONS[type] })),
    [t]
  )
  const invalid = useMemo(() => fromMappingDraft(draft) === null, [draft])

  function update(patch: Partial<MappingDraft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    onChange(fromMappingDraft(next), next)
  }

  const ids = {
    label: t('mapping_editor.type.multiple'),
    value: draft.ids,
    placeholder: t('mapping_editor.multiple_placeholder'),
    disabled,
    'aria-invalid': invalid && draft.ids.trim() !== '',
    'data-testid': `${testId}-ids`,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      update({ ids: event.target.value.replace(DIGITS_AND_SEPARATORS, '') })
  }

  return (
    <div
      className={styles.editor}
      role={groupLabel ? 'group' : undefined}
      aria-label={groupLabel}
      data-compact={compact || undefined}
      data-testid={testId}
    >
      <div className={styles.typeCell}>
        <Select
          value={draft.type}
          options={options}
          disabled={disabled}
          variant={compact ? 'compact' : 'default'}
          ariaLabel={t('mapping_editor.label')}
          testId={`${testId}-type`}
          onChange={type => update({ type })}
        />
        {withHelp && !compact && (
          <InfoTooltip
            content={
              <span className={styles.help}>
                <strong>{t('mapping_editor.help.title')}</strong>
                {TYPES.map(type => (
                  <span key={type}>
                    <b>{t(`mapping_editor.type.${type}`)}</b>: {t(`mapping_editor.help.${type}`)}
                  </span>
                ))}
              </span>
            }
            testId={`${testId}-help`}
          />
        )}
      </div>
      {draft.type === MappingType.SINGLE && (
        <InputWebCreatorTools
          className={styles.short}
          label={t('mapping_editor.type.single')}
          labelHidden
          value={draft.id}
          inputMode="numeric"
          maxLength={TOKEN_ID_MAX_LENGTH}
          placeholder={t('mapping_editor.single_placeholder')}
          disabled={disabled}
          aria-invalid={invalid && draft.id !== ''}
          data-testid={`${testId}-id`}
          onChange={event => update({ id: event.target.value.replace(DIGITS, '') })}
        />
      )}
      {/* One line in compact rows, a textarea where there is room for a long list of ids. */}
      {draft.type === MappingType.MULTIPLE &&
        (compact ? (
          <InputWebCreatorTools {...ids} className={styles.ids} labelHidden />
        ) : (
          <WebTextarea {...ids} labelHidden />
        ))}
      {draft.type === MappingType.RANGE && (
        <div className={styles.rangeRow} data-range>
          <InputWebCreatorTools
            className={styles.bound}
            label={t('mapping_editor.from')}
            labelHidden
            value={draft.from}
            inputMode="numeric"
            maxLength={TOKEN_ID_MAX_LENGTH}
            placeholder={t('mapping_editor.from')}
            disabled={disabled}
            aria-invalid={invalid && draft.from !== '' && draft.to !== ''}
            data-testid={`${testId}-from`}
            onChange={event => update({ from: event.target.value.replace(DIGITS, '') })}
          />
          <span className={styles.rangeDash} aria-hidden>
            –
          </span>
          <InputWebCreatorTools
            className={styles.bound}
            label={t('mapping_editor.to')}
            labelHidden
            value={draft.to}
            inputMode="numeric"
            maxLength={TOKEN_ID_MAX_LENGTH}
            placeholder={t('mapping_editor.to')}
            disabled={disabled}
            aria-invalid={invalid && draft.from !== '' && draft.to !== ''}
            data-testid={`${testId}-to`}
            onChange={event => update({ to: event.target.value.replace(DIGITS, '') })}
          />
        </div>
      )}
      {invalid && !compact && (
        <p className={styles.errorText} data-testid={`${testId}-error`}>
          {t('mapping_editor.invalid')}
        </p>
      )}
    </div>
  )
}
