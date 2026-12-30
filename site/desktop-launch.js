// A tray link must reserve the first paint before the module graph loads.
{
  const query = new URLSearchParams(location.search);
  if (query.get('helper') || query.get('recording')) {
    document.documentElement.dataset.desktopPending = '';
    document.addEventListener('DOMContentLoaded', () => {
      delete document.documentElement.dataset.desktopPending;
    }, {once: true});
  }
}
