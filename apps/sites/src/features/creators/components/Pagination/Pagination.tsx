import { Pager } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'

type Props = {
  /** Counted from one, as the pages' URLs and queries count it. */
  page: number
  pages: number
  onPageChange: (page: number) => void
}

export function Pagination({ page, pages, onPageChange }: Props) {
  const { t } = useTranslation()
  return (
    <Pager
      variant="catalogue"
      placement="footer"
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
