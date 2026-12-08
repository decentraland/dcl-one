import { useEffect } from 'react';
import { useLocation } from 'react-router';

// MemoryRouter does not restore scroll, so the previous page's offset carries over (#1491).
export function ScrollToTop() {
  const { pathname } = useLocation();

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return null;
}
