// Injected into every page the acceptance suite opens (and the publishing
// gate's canary), via addInitScript: adds support/mask.css as soon as the
// document has a root element, before anything is painted. Plain script, no
// imports: Playwright runs it in the page.
function __evidenceMask(css) {
  const add = () => {
    if (document.querySelector('style[data-evidence-mask]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-evidence-mask', '');
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.documentElement) add();
  else
    new MutationObserver((_, observer) => {
      if (document.documentElement) {
        add();
        observer.disconnect();
      }
    }).observe(document, { childList: true });
  // If the page's head is rebuilt later, put the mask back.
  document.addEventListener('DOMContentLoaded', add, { once: true });
}
