/**
 * A ref for the cart's summary. On a phone it is fixed over the end of the page, which leaves as much room under it as it
 * is tall (cartpage.css): a notice, a reason the cart can't be paid or a second way to pay each make it taller.
 */
export function roomForSummary(summary: HTMLElement | null) {
  const chrome = summary?.closest<HTMLElement>(".shop-chrome");
  if (!summary || !chrome || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => chrome.style.setProperty("--shop-cart-summary-h", `${summary.offsetHeight}px`));
  observer.observe(summary);
  return () => {
    observer.disconnect();
    chrome.style.removeProperty("--shop-cart-summary-h");
  };
}
