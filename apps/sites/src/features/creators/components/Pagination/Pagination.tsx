import { Pager } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'

type Props = {
  page: number
  pages: number
  onPageChange: (page: number) => void
}

export function Pagination({ page, pages, onPageChange }: Props) {
  const { t } = useTranslation()
  return (
    <div data-testid="pagination">
      <Pager
        variant="creators"
        page={page - 1}
        count={pages}
        onChange={index => onPageChange(index + 1)}
        previousLabel={t('pagination.previous')}
        nextLabel={t('pagination.next')}
      />
    </div>
  )
}
