// Public deployment setting. Keep local previews on the loopback service.
const REVIEW_ROOM_ORIGIN = 'https://review.fpslocalcut.top/';

export function reviewRoomUrl(hostname, action) {
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  const origin = local ? 'http://127.0.0.1:18811/' : REVIEW_ROOM_ORIGIN;
  // Never pass workspace URLs, file names or handles to the room.
  return new URL(action === 'join' ? '/?join=1' : '/', origin).href;
}

if (typeof document !== 'undefined') {
  for (const link of document.querySelectorAll('[data-room-link]')) {
    link.href = reviewRoomUrl(location.hostname, link.dataset.roomLink);
  }
}
