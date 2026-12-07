import { useMemo } from 'react'
import { ItemFileImage } from '../ItemThumbnail'
import { useTranslation } from '@/data/lib/creators/intl'
import { mergeBodyShapeFindings, type ValidationFinding, type ValidationItemResult } from '@/data/lib/creators/events'
import type { Item } from '@/data/lib/creators/items'
import { isWebUrl, openExternal } from '@/data/lib/creators/navigation'
import { FindingsView, ItemFindingsView } from '@dcl/one-ui'

type ShownFinding = Omit<ValidationFinding, 'measured' | 'limit'> & {
  measured?: number | string
  limit?: number | string
}

type ListProps = {
  findings: ShownFinding[]
  testId?: string
}

/** Validator findings, one card each: rule, body shapes, message, measured vs limit, fix and docs. */
export function FindingsList({ findings, testId = 'findings' }: ListProps) {
  const { t } = useTranslation()
  const rows = useMemo(() => mergeBodyShapeFindings(findings), [findings])
  return (
    <FindingsView
      rows={rows.map(finding => ({
        rule: finding.rule,
        severity: finding.severity,
        severityLabel: t(`findings.severity.${finding.severity}`),
        bodyShapes: finding.bodyShapes.map(shape => t(`findings.body_shape.${shape}`)).join(' · '),
        where: finding.where,
        message: finding.message,
        measured: finding.measured === undefined ? undefined : t('findings.measured', { measured: finding.measured }),
        limit: finding.limit === undefined ? undefined : t('findings.limit', { limit: finding.limit }),
        fix: finding.fix,
        docs: isWebUrl(finding.docs) ? finding.docs : undefined
      }))}
      fixLabel={t('findings.fix')}
      docsLabel={t('findings.docs')}
      openDocs={openExternal}
      testId={testId}
    />
  )
}

type ItemFindings = Pick<ValidationItemResult, 'itemId'> & { findings: ShownFinding[] } & Partial<
    Pick<ValidationItemResult, 'passed' | 'visualSummary' | 'unsupported' | 'error'>
  >

type GroupedProps = {
  results: ItemFindings[]
  /** The collection's items, to show names and thumbnails; unknown ids fall back to a short id. */
  items?: Item[]
  /** Hides the pass/fail label per item (the pre-fee checks have no verdict). */
  showStatus?: boolean
  /** The validator's own failure text for an unchecked item: committee views only, creators see the status. */
  showErrors?: boolean
  testId?: string
}

/** Findings grouped by item, with the item's thumbnail, name and (optionally) its pass/fail and visual summary. */
export function ItemFindingsList({
  results,
  items = [],
  showStatus = true,
  showErrors = false,
  testId = 'item-findings'
}: GroupedProps) {
  const { t } = useTranslation()
  const byId = useMemo(() => new Map(items.map(item => [item.id, item])), [items])
  return (
    <ItemFindingsView
      results={results.map(result => {
        const item = byId.get(result.itemId)
        const thumbnail = item?.contents[item.thumbnail]
        return {
          id: result.itemId,
          name: item?.name ?? t('findings.unknown_item', { id: result.itemId.slice(0, 8) }),
          image: item && thumbnail
            ? (className?: string) => <ItemFileImage className={className} item={item} hash={thumbnail} />
            : undefined,
          status: showStatus && result.passed !== undefined
            ? {
                passed: result.passed,
                label: t(
                  result.passed === true
                    ? 'findings.item_passed'
                    : result.passed === false
                      ? 'findings.item_failed'
                      : result.unsupported
                        ? 'findings.item_unsupported'
                        : 'findings.item_unchecked'
                )
              }
            : undefined,
          error: showErrors && result.passed === null && result.error
            ? t('findings.item_error', { error: result.error })
            : undefined,
          findings: <FindingsList findings={result.findings} testId={`${testId}-${result.itemId}`} />,
          visualSummary: result.visualSummary
        }
      })}
      visualSummaryLabel={t('findings.visual_summary')}
      testId={testId}
    />
  )
}
