const publicOrigins = ["https://review.fpslocalcut.top", "https://www.fpslocalcut.top:8443"];

// Read the room ID only. Admission requests always go to this page's own API.
export function parseInvitation(text, origin) {
  const match = text.match(/https?:\/\/[^\s]+/i);
  if (!match) return null;
  let url;
  try { url = new URL(match[0]); } catch { return null; }
  if (url.origin !== origin && !(publicOrigins.includes(origin) && publicOrigins.includes(url.origin))) return null;
  const room = url.searchParams.get("room");
  if (!["/", "/review/"].includes(url.pathname) || url.username || url.password || !/^[\w-]{16}$/.test(room || "")) return null;
  const pass = text.match(/房间口令[：:]\s*([a-zA-Z0-9]{8})(?!\w)/)?.[1];
  return {room, pass, link: url.origin + url.pathname + "?room=" + room};
}
