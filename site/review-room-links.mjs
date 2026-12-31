// Public deployment setting. Keep local previews on the loopback service.
const REVIEW_ROOM_ORIGIN = 'https://review.fpslocalcut.top';
const PRIMARY_SINGLE_ORIGIN = 'https://112.126.89.38';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const PUBLIC_ORIGINS = new Set([REVIEW_ROOM_ORIGIN, PRIMARY_SINGLE_ORIGIN, 'https://www.fpslocalcut.top:8443']);
const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;

export function normalizeRoomId(input) {
  const raw = String(input || '').trim();
  return ROOM_ID_RE.test(raw) ? raw : null;
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

export function resolveReviewRoomOrigin(hostname, search = '') {
  if (isLoopbackHost(hostname)) {
    const override = new URLSearchParams(search || '').get('reviewRoomOrigin');
    if (override) {
      try {
        const parsed = new URL(override);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost(parsed.hostname)) {
          return parsed.origin;
        }
      } catch {
        // Ignore invalid override and fall back to default loopback port.
      }
    }
    return 'http://127.0.0.1:18811';
  }
  if (String(hostname || '').toLowerCase() === '112.126.89.38') {
    return PRIMARY_SINGLE_ORIGIN;
  }
  if (hostname === 'www.fpslocalcut.top' && new URLSearchParams(search).get('reviewRoomOrigin') === 'https://www.fpslocalcut.top:8443') {
    return 'https://www.fpslocalcut.top:8443';
  }
  return REVIEW_ROOM_ORIGIN;
}

export function roomBasePath(origin) {
  if (!origin) return '/';
  try {
    return new URL(origin).origin === PRIMARY_SINGLE_ORIGIN ? '/review/' : '/';
  } catch {
    return '/';
  }
}

export function buildSafeRoomUrl(origin, basePath = '') {
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return null;
  }
  if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
      parsedOrigin.username || parsedOrigin.password) {
    return null;
  }
  if (basePath && (typeof basePath !== 'string' || !basePath.startsWith('/') || basePath.startsWith('//'))) {
    return null;
  }
  const cleanBase = basePath ? basePath.replace(/\/+$/, '') : '';
  let url;
  try {
    url = new URL((cleanBase || '') + '/', parsedOrigin.origin);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.origin !== parsedOrigin.origin) {
    return null;
  }
  return url;
}

export function reviewRoomUrl(hostname, action, search = '') {
  const origin = resolveReviewRoomOrigin(hostname, search);
  const basePath = roomBasePath(origin);
  // Never pass workspace URLs, file names or handles to the room.
  if (action === 'join') return new URL(`${basePath}?join=1`, origin).href;
  return new URL(basePath, origin).href;
}

export function parseRoomInvitation(text, expectedOrigin = REVIEW_ROOM_ORIGIN) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let allowedOrigin = REVIEW_ROOM_ORIGIN;
  try {
    allowedOrigin = new URL(expectedOrigin).origin;
  } catch {}
  const linkMatch = raw.match(/https?:\/\/\S+/);
  if (linkMatch) {
    try {
      const url = new URL(linkMatch[0]);
      const sameOrigin = url.origin === allowedOrigin;
      const publicMatch = PUBLIC_ORIGINS.has(url.origin) && PUBLIC_ORIGINS.has(allowedOrigin);
      const loopbackMatch = isLoopbackHost(url.hostname) && isLoopbackHost(new URL(allowedOrigin).hostname);
      if (!sameOrigin && !publicMatch && !loopbackMatch) return null;
      const room = normalizeRoomId(url.searchParams.get('room'));
      if (!room) return null;
      const passMatch = raw.match(/口令[：:\s]+([2-9A-HJ-NP-Za-km-z]{4,32})/);
      const basePath = url.pathname.startsWith('/review') ? '/review/' : roomBasePath(url.origin);
      return {
        room,
        origin: url.origin,
        link: `${url.origin}${basePath}?room=${encodeURIComponent(room)}`,
        pass: passMatch ? passMatch[1] : '',
      };
    } catch {
      return null;
    }
  }
  const bareRoom = normalizeRoomId(raw);
  if (bareRoom) {
    const basePath = roomBasePath(allowedOrigin);
    return {
      room: bareRoom,
      origin: allowedOrigin,
      link: `${allowedOrigin}${basePath}?room=${encodeURIComponent(bareRoom)}`,
      pass: '',
    };
  }
  return null;
}

if (typeof document !== 'undefined') {
  for (const link of document.querySelectorAll('[data-room-link]')) {
    link.href = reviewRoomUrl(location.hostname, link.dataset.roomLink, location.search);
  }
}
