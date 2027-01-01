/**
 * Keeps the height of `element` in the CSS variable `name` of the Shop's frame, for what is laid out around an element
 * pinned over the page. Returns how to stop, which drops the variable.
 */
export function heightInChrome(element: HTMLElement | null | undefined, name: `--shop-${string}-h`) {
  const chrome = element?.closest<HTMLElement>('.shop-chrome')
  if (!element || !chrome || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(() => chrome.style.setProperty(name, `${element.offsetHeight}px`))
  observer.observe(element)
  return () => {
    observer.disconnect()
    chrome.style.removeProperty(name)
  }
}
