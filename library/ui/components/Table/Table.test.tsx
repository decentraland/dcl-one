import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Table, type TableColumn } from './Table'

type Person = { id: string; name: string; sales: number }

const people: Person[] = [
  { id: 'a', name: 'Ada', sales: 3 },
  { id: 'b', name: 'Bo', sales: 7 }
]

const columns: TableColumn<Person>[] = [
  { id: 'name', header: 'Name', cell: (row) => row.name, rowHeader: true },
  { id: 'sales', header: 'Sales', cell: (row) => row.sales, align: 'end' }
]

describe('Table', () => {
  describe('when it has rows', () => {
    it('should name the table and give each column a column header', () => {
      render(<Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />)
      const table = screen.getByRole('table', { name: 'Sellers' })
      const headers = within(table).getAllByRole('columnheader')
      expect(headers.map((header) => header.textContent)).toEqual(['Name', 'Sales'])
      headers.forEach((header) => expect(header).toHaveAttribute('scope', 'col'))
    })

    it('should draw the row header column as a row header and the others as cells', () => {
      render(<Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />)
      const rowHeaders = screen.getAllByRole('rowheader')
      expect(rowHeaders.map((cell) => cell.textContent)).toEqual(['Ada', 'Bo'])
      rowHeaders.forEach((cell) => expect(cell).toHaveAttribute('scope', 'row'))
      expect(screen.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['3', '7'])
    })

    it('should not show the empty content', () => {
      render(<Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />)
      expect(screen.queryByText('None')).not.toBeInTheDocument()
    })

    it('should mark each cell with its column alignment', () => {
      render(<Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />)
      expect(screen.getByRole('columnheader', { name: 'Sales' })).toHaveAttribute('data-align', 'end')
      expect(screen.getByRole('cell', { name: '3' })).toHaveAttribute('data-align', 'end')
      expect(screen.getByRole('rowheader', { name: 'Ada' })).toHaveAttribute('data-align', 'start')
    })

    it('should take its name from another element when labelled by it', () => {
      render(
        <>
          <h2 id="sellers-title">Top sellers</h2>
          <Table labelledBy="sellers-title" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />
        </>
      )
      expect(screen.getByRole('table', { name: 'Top sellers' })).toBeInTheDocument()
    })
  })

  describe('when a row has more to show', () => {
    it('should draw it across every column right under that row, and nothing under the others', () => {
      render(
        <Table
          label="Sellers"
          columns={columns}
          rows={people}
          rowKey={(row) => row.id}
          rowDetail={(row) => (row.id === 'a' ? <p>Ada sold 3 hats</p> : null)}
          empty="None"
        />
      )
      const rows = screen.getAllByRole('row').slice(1)
      expect(rows.map((row) => row.textContent)).toEqual(['Ada3', 'Ada sold 3 hats', 'Bo7'])
      expect(within(rows[1]!).getByRole('cell')).toHaveAttribute('colspan', '2')
    })
  })

  describe('when it has no rows', () => {
    it('should show the empty content in one cell across every column', () => {
      render(<Table label="Sellers" columns={columns} rows={[]} rowKey={(row) => row.id} empty="No sellers yet" />)
      const cell = screen.getByRole('cell', { name: 'No sellers yet' })
      expect(cell).toHaveAttribute('colspan', '2')
      expect(screen.queryAllByRole('rowheader')).toHaveLength(0)
    })

    it('should keep the column headers', () => {
      render(<Table label="Sellers" columns={columns} rows={[]} rowKey={(row) => row.id} empty="No sellers yet" />)
      expect(screen.getAllByRole('columnheader')).toHaveLength(2)
    })
  })

  describe('when a row is pressed', () => {
    it('should call onRowClick with that row', () => {
      const onRowClick = vi.fn()
      render(
        <Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" onRowClick={onRowClick} />
      )
      fireEvent.click(screen.getByRole('cell', { name: '7' }))
      expect(onRowClick).toHaveBeenCalledWith(people[1])
    })

    it('should mark rows as clickable only when onRowClick is given', () => {
      const { rerender } = render(
        <Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />
      )
      expect(screen.getByRole('rowheader', { name: 'Ada' }).closest('tr')).not.toHaveAttribute('data-clickable')
      rerender(
        <Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" onRowClick={() => {}} />
      )
      expect(screen.getByRole('rowheader', { name: 'Ada' }).closest('tr')).toHaveAttribute('data-clickable', 'true')
    })
  })

  describe('when it has a footer and a minimum width', () => {
    it('should show the footer and expose the given width to the stylesheet', () => {
      render(
        <Table
          label="Sellers"
          columns={columns}
          rows={people}
          rowKey={(row) => row.id}
          empty="None"
          minWidth={720}
          footer={<span>Page 1</span>}
        />
      )
      expect(screen.getByText('Page 1')).toBeInTheDocument()
      const table = screen.getByRole('table')
      expect(table.style.getPropertyValue('--dcl-table-min-width')).toBe('720px')
      expect(table.style.minWidth).toBe('')
    })

    it('should render no footer when none is given', () => {
      const { container } = render(
        <Table label="Sellers" columns={columns} rows={people} rowKey={(row) => row.id} empty="None" />
      )
      expect(container.firstElementChild?.children).toHaveLength(1)
    })
  })

  describe('when no appearance is given', () => {
    it('should keep the striped frame and add no explicit roles, widths or areas', () => {
      const { container } = render(
        <Table
          label="Sellers"
          columns={columns.map((column) => ({ ...column, width: '120px', area: column.id }))}
          rows={people}
          rowKey={(row) => row.id}
          empty="None"
        />
      )
      expect(container.firstElementChild).toHaveAttribute('data-appearance', 'striped')
      expect(container.firstElementChild).not.toHaveAttribute('data-stacks')
      const table = screen.getByRole('table', { name: 'Sellers' })
      expect(table).not.toHaveAttribute('role')
      expect(screen.getByRole('columnheader', { name: 'Name' }).style.width).toBe('')
      expect(screen.getByRole('cell', { name: '3' }).style.gridArea).toBe('')
    })
  })

  describe("when its appearance is 'cards' and it stacks", () => {
    const cardColumns: TableColumn<Person>[] = [
      { id: 'name', header: 'Name', cell: (row) => row.name, width: '160px', area: 'name' },
      { id: 'sales', header: 'Sales', cell: (row) => row.sales, align: 'end', area: 'sales' }
    ]
    const show = () =>
      render(
        <Table
          label="Sellers"
          appearance="cards"
          stacked={{ areas: "'name sales'", columns: '1fr auto' }}
          columns={cardColumns}
          rows={people}
          rowKey={(row) => row.id}
          empty="None"
        />
      )

    it('should keep every column header and cell reachable by its table role', () => {
      show()
      const table = screen.getByRole('table', { name: 'Sellers' })
      expect(table).toHaveAttribute('role', 'table')
      expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Name', 'Sales'])
      expect(within(table).getAllByRole('row')).toHaveLength(3)
      expect(within(table).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Ada', '3', 'Bo', '7'])
    })

    it('should mark the frame and give the table its stacked grid', () => {
      const { container } = show()
      expect(container.firstElementChild).toHaveAttribute('data-appearance', 'cards')
      expect(container.firstElementChild).toHaveAttribute('data-stacks', 'true')
      const table = screen.getByRole('table', { name: 'Sellers' })
      expect(table.style.getPropertyValue('--dcl-table-stack-areas')).toBe("'name sales'")
      expect(table.style.getPropertyValue('--dcl-table-stack-columns')).toBe('1fr auto')
    })

    it("should size a column's header by its width and place each cell in its area", () => {
      show()
      expect(screen.getByRole('columnheader', { name: 'Name' }).style.width).toBe('160px')
      expect(screen.getByRole('cell', { name: 'Ada' }).style.gridArea).toBe('name')
    })
  })

  describe('when two columns claim the row header', () => {
    it('should throw', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const twoHeaders = columns.map((column) => ({ ...column, rowHeader: true }))
      expect(() =>
        render(<Table label="Sellers" columns={twoHeaders} rows={people} rowKey={(row) => row.id} empty="None" />)
      ).toThrow('Table accepts at most one rowHeader column')
    })
  })

  describe('when its stylesheet is read', () => {
    const css = readFileSync(join(process.cwd(), 'components/Table/Table.module.css'), 'utf8')
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))

    it('should fade a row background between states', () => {
      expect(css).toMatch(/\.row \{\s*transition: background-color 100ms ease-out;/)
    })

    it('should turn the fade off under reduced motion', () => {
      expect(reduced).toMatch(/\.row \{\s*transition: none;/)
    })

    it('should keep the cards variant inside the component layer and hide its header only when stacked', () => {
      const layer = css.slice(css.indexOf('@layer dcl.components {'))
      expect(layer).toContain(".frame[data-appearance='cards']")
      expect(css).toMatch(/@container \(max-width: 639\.98px\) \{[\s\S]*\.frame\[data-appearance='cards'\]\[data-stacks\] thead \{[\s\S]*clip-path: inset\(50%\)/)
    })
  })
})
