import { Fragment, type CSSProperties, type ReactNode } from 'react'
import styles from './Table.module.css'

export type TableColumn<Row> = {
  /** Unique among the table's columns. */
  id: string
  header: ReactNode
  cell: (row: Row) => ReactNode
  /** `start` (the default), `center` or `end`, for the header and every cell of the column. */
  align?: 'start' | 'center' | 'end'
  /** The column that names each row: its cells are `<th scope="row">`. At most one column sets it. */
  rowHeader?: boolean
  /** `appearance="cards"` only: the column's width while the cards sit in columns, such as `160px` or `20%`. */
  width?: string
  /** `appearance="cards"` only: the column's cell's grid area once the cards stack (`stacked.areas`). */
  area?: string
}

type TableName = { label: string; labelledBy?: never } | { label?: never; labelledBy: string }

export type TableProps<Row> = TableName & {
  columns: readonly TableColumn<Row>[]
  rows: readonly Row[]
  rowKey: (row: Row) => string
  /** Shown in one cell across every column while `rows` is empty. */
  empty: ReactNode
  /**
   * Pressing a row with the pointer. Not reachable by keyboard: the row must also hold a focusable
   * control that does the same, such as an inline Button in its header cell.
   */
  onRowClick?: (row: Row) => void
  /**
   * More of a row, across every column right under it: an expanded row's own list. The row holds the button that shows
   * it, with `aria-expanded`. A row with nothing to add returns null.
   */
  rowDetail?: (row: Row) => ReactNode
  /** Below the scroller, inside the frame: a pager or a rows-per-page field. */
  footer?: ReactNode
  /** Under this width (px) the table scrolls sideways instead of squeezing its columns. */
  minWidth?: number
  /**
   * `striped` (the default): the dark rounded frame with striped rows. `cards`: no frame, each row a separate
   * Transparencies/Black 40 card (Black 60 on hover) 8px apart under a plain header row, as Account's transfers draw it.
   */
  appearance?: 'striped' | 'cards'
  /**
   * `appearance="cards"` only: below 640px of the table's width each card stacks its cells on this grid (the
   * columns' `area`s), and the header row is kept for assistive technology only. The table keeps its roles.
   */
  stacked?: { areas: string; columns: string }
}

/** A dark rounded frame around a native table: an uppercase header row, striped rows and an empty row. */
export function Table<Row>({
  columns,
  rows,
  rowKey,
  empty,
  onRowClick,
  rowDetail,
  footer,
  minWidth,
  label,
  labelledBy,
  appearance = 'striped',
  stacked
}: TableProps<Row>) {
  if (columns.filter((column) => column.rowHeader).length > 1) {
    throw new Error('Table accepts at most one rowHeader column')
  }
  const cards = appearance === 'cards'
  const stacks = cards && stacked !== undefined
  // A stacking card table changes its elements' display, which drops a native table's semantics in some
  // browsers, so it states its roles.
  const role = (name: string) => (stacks ? name : undefined)
  const style = {
    ...(minWidth ? { '--dcl-table-min-width': `${minWidth}px` } : {}),
    ...(stacks ? { '--dcl-table-stack-areas': stacked.areas, '--dcl-table-stack-columns': stacked.columns } : {})
  } as CSSProperties
  return (
    <div className={styles.frame} data-appearance={appearance} data-stacks={stacks || undefined}>
      <div className={styles.scroller}>
        <table
          className={styles.table}
          aria-label={label}
          aria-labelledby={labelledBy}
          role={role('table')}
          style={style}
        >
          <thead role={role('rowgroup')}>
            <tr role={role('row')}>
              {columns.map((column) => (
                <th
                  key={column.id}
                  scope="col"
                  role={role('columnheader')}
                  data-align={column.align ?? 'start'}
                  style={cards && column.width ? { width: column.width } : undefined}
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role={role('rowgroup')}>
            {rows.map((row) => {
              const detail = rowDetail?.(row)
              return (
                <Fragment key={rowKey(row)}>
              <tr
                className={styles.row}
                role={role('row')}
                data-clickable={onRowClick ? 'true' : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
              >
                {columns.map((column) =>
                  column.rowHeader ? (
                    <th
                      key={column.id}
                      scope="row"
                      role={role('rowheader')}
                      data-align={column.align ?? 'start'}
                      style={stacks && column.area ? { gridArea: column.area } : undefined}
                    >
                      {column.cell(row)}
                    </th>
                  ) : (
                    <td
                      key={column.id}
                      role={role('cell')}
                      data-align={column.align ?? 'start'}
                      style={stacks && column.area ? { gridArea: column.area } : undefined}
                    >
                      {column.cell(row)}
                    </td>
                  )
                )}
              </tr>
                  {detail != null ? (
                    <tr>
                      <td colSpan={columns.length} className={styles.detail}>
                        {detail}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              )
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className={styles.empty}>
                  {empty}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </div>
  )
}
