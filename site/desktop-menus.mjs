// The two disclosures share one open slot. Menus open and toggle only on click
// or ArrowDown so hovering across the toolbar never pops panels open by mistake.
export function bindDesktopMenus(folder, room) {
  let current;
  function close(restoreFocus = false) {
    if (!current) return;
    const {button, panel, listeners} = current;
    current = null;
    listeners.abort();
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus?.({preventScroll: true});
  }
  function show(button, panel) {
    if (current?.button === button) return;
    close();
    const listeners = new AbortController();
    current = {button, panel, listeners};
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const opts = {capture: true, signal: listeners.signal};
    function outside(event) {
      if (!button.parentElement?.contains?.(event.target)) close();
    }
    document.addEventListener?.('pointerdown', event => {
      if (!panel.contains?.(event.target)) outside(event);
    }, opts);
    document.addEventListener?.('keydown', event => {
      // Pressing non-interactive text can focus the surrounding <main>.
      // Only Tab navigation should dismiss a panel by moving focus away.
      if (event.key === 'Tab') document.addEventListener?.('focusin', outside, {...opts, once: true});
      if (event.key === 'Escape') {
        event.preventDefault();
        close(Boolean(panel.contains?.(document.activeElement)));
      }
    }, opts);
  }
  for (const button of [folder, room]) {
    if (!button) continue;
    const panel = document.getElementById(button.getAttribute('aria-controls'));
    if (!panel) continue;
    button.addEventListener('click', () => {
      if (current?.button === button) close();
      else show(button, panel);
    });
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      show(button, panel);
      panel.querySelector?.('button:enabled:not([hidden]), a[href]:not([hidden]), select:not([hidden])')?.focus();
    });
    panel.addEventListener('click', event => {
      const command = event.target?.closest?.('a, button');
      if (command && command.id !== 'desktop-room-copy') close(true);
    }, {capture: true});
  }
  return close;
}
