// The two disclosures share one open slot. Merely inspecting the toolbar
// never issues a command to the helper.
export function bindDesktopMenus(folder, room) {
  let current, dismissTimer;
  function close(restoreFocus = false) {
    clearTimeout(dismissTimer);
    if (!current) return;
    const {button, panel, listeners} = current;
    current = null;
    listeners.abort();
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus({preventScroll:true});
  }
  function show(button, panel, mode) {
    clearTimeout(dismissTimer);
    if (current?.button === button) {
      current.mode = mode;
      return;
    }
    close();
    const listeners = new AbortController();
    current = {button, panel, mode, listeners};
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const opts = {capture:true, signal:listeners.signal};
    function outside(event) {
      if (!button.parentElement.contains(event.target)) close();
    }
    document.addEventListener('pointerdown', event => {
      if (panel.contains(event.target)) {
        clearTimeout(dismissTimer);
        current.mode = 'pinned';
      } else outside(event);
    }, opts);
    document.addEventListener('keydown', event => {
      // Pressing non-interactive text can focus the surrounding <main>.
      // Only Tab navigation should dismiss a panel by moving focus away.
      if (event.key === 'Tab') document.addEventListener('focusin', outside, {...opts, once:true});
      if (event.key === 'Escape') {
        event.preventDefault();
        close(panel.contains(document.activeElement));
      }
    }, opts);
  }
  for (const button of [folder, room]) {
    const panel = document.getElementById(button.getAttribute('aria-controls'));
    button.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse' && !event.buttons && current?.mode !== 'pinned') {
        show(button, panel, 'hover');
      }
    });
    button.addEventListener('click', () => {
      if (current?.button === button && current.mode === 'pinned') close();
      else show(button, panel, 'pinned');
    });
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      show(button, panel, 'pinned');
      panel.querySelector('button:enabled:not([hidden]), a[href]:not([hidden]), select:not([hidden])')?.focus();
    });
    function leave() {
      if (current?.panel === panel && current.mode === 'hover') {
        clearTimeout(dismissTimer);
        dismissTimer = setTimeout(close, 220);
      }
    }
    button.addEventListener('pointerleave', leave);
    panel.addEventListener('pointerenter', () => clearTimeout(dismissTimer));
    panel.addEventListener('pointerleave', leave);
    panel.addEventListener('focusin', () => show(button, panel, 'pinned'));
    panel.addEventListener('click', event => {
      const command = event.target.closest('a, button');
      if (command && command.id !== 'desktop-room-copy') close(true);
    }, {capture:true});
  }
  return close;
}
