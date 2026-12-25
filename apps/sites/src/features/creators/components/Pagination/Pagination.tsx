import { Pager } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'

type Props = {
  /** Counted from one, as the pages' URLs and queries count it. */
  page: number
  pages: number
  onPageChange: (page: number) => void
  /** `footer` sets it at the end of a table footer's row; without it, it is centred in the width it has. */
  placement?: 'footer'
}

export function Pagination({ page, pages, onPageChange, placement }: Props) {
  const { t } = useTranslation()
  return (
    <Pager
      variant="catalogue"
      placement={placement}
      page={page - 1}
      count={pages}
      onChange={next => onPageChange(next + 1)}
      label={t('pagination.label')}
      previousLabel={t('pagination.previous')}
      nextLabel={t('pagination.next')}
      counterLabel={(current, count) => t('pagination.page_of', { page: current, count })}
    />
  )
}
