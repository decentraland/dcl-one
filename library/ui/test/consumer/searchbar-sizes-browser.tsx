import { createRoot } from 'react-dom/client'
import { SearchBar } from '../../components/SearchBar/SearchBar'
import { GeneralSearch } from '../../foundations/icons'
import '../../foundations/foundations.css'

// Figma's searchbar-semi-transparent in its four sizes, then a responsive lg field, each filled so its clear disc
// shows, 364px wide as Figma draws them.
createRoot(document.getElementById('root')!).render(
  <div style={{ display: 'grid', gap: 16, width: 364, padding: 16, background: '#16141a' }}>
    {(['lg', 'md', 'sm', 'xs'] as const).map((size) => (
      <SearchBar
        key={size}
        appearance="semiTransparent"
        fieldSize={size}
        role="searchbox"
        label={`Search ${size}`}
        value="Pumpin"
        onValueChange={() => {}}
        onClear={() => {}}
        leading={<GeneralSearch size={30} />}
      />
    ))}
    <SearchBar
      appearance="semiTransparent"
      viewport="responsive"
      role="searchbox"
      label="Search responsive"
      value="Pumpin"
      onValueChange={() => {}}
      onClear={() => {}}
      leading={<GeneralSearch size={30} />}
    />
  </div>
)
