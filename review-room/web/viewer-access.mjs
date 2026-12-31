import {reconnectState} from './room-session.mjs';

// Only two tabs on the room origin can exchange the existing seat. The
// workspace knows a short-lived reference, never the socket token or password.
function channel(room, viewerId) {
  return new BroadcastChannel('apex-viewer/' + location.pathname + '/' + room + '/' + viewerId);
}

function offerSeat(session, id, live) {
  const bus = channel(session.room, id);
  bus.onmessage = ({data}) => {
    if (live() && data?.request && (!data.member || data.member === session.member)) {
      const seat = session.epoch != null || data.identityOnly ? {room:session.room, member:session.member} : reconnectState(session);
      bus.postMessage({reply:data.request, seat});
    }
  };
  return bus;
}

// Ordinary invitations don't carry a helper or an identity. Discover only
// verified online seats in this browser profile and deployment. The discovery
// channel carries no credentials. Request a session from the selected tab only.
function discovery(room) {
  return new BroadcastChannel('apex-invitation/' + location.pathname + '/' + room);
}

export function shareInvitationSeat(session, live) {
  if (!globalThis.BroadcastChannel || !crypto.randomUUID) return;
  const id = crypto.randomUUID();
  const bus = discovery(session.room);
  const offer = offerSeat(session, id, live);
  bus.onmessage = ({data}) => {
    const seat = live();
    if (seat && data?.query) {
      bus.postMessage({reply: data.query, id, member: session.member, host: seat.host});
    }
  };
  return () => { bus.close(); offer.close(); };
}

export async function returnFromInvitation(room, member) {
  if (!globalThis.BroadcastChannel || !crypto.randomUUID || !/^[\w-]{16}$/.test(room)) return null;
  const bus = discovery(room);
  const query = crypto.randomUUID();
  const candidates = new Map();
  let timer;
  try {
    const selected = await new Promise(resolve => {
      // Allow responses from more than one tab before choosing a sole guest.
      timer = setTimeout(() => resolve(candidates.size === 1 ? candidates.values().next().value : null), 350);
      bus.onmessage = ({data}) => {
        if (data?.reply !== query || !data.id || !data.member || (member && member !== data.member)) return;
        if (member || data.host) resolve(data);
        else candidates.set(data.member, data);
      };
      bus.postMessage({query});
    });
    if (selected) return returnToViewer(room, selected.id, selected.member);
    if (candidates.size > 1) throw Error('此浏览器已用多个身份进房，请回到对应的标签页。');
    return null;
  } finally {
    clearTimeout(timer);
    bus.close();
  }
}

export async function viewerGrant(request, session) {
  const result = await request('/api/rooms/' + encodeURIComponent(session.room) + '/viewer-grant', {
    method:'POST', headers:{Authorization:'Bearer ' + session.token}, cache:'no-store',
  });
  if (!result?.grant || result.member && result.member !== session.member) throw Error('无法核对上传身份。');
  return result.grant;
}

export function shareViewer({address, session, name, recordings, request, supportsEvents, identity, onControl}) {
  const instance = crypto.randomUUID();
  let stopped = false, grant, timer, bus, viewerId;
  const registration = action => recordings.viewer({
    ...address, action, instance, member: session.member, name, memberToken: grant,
    ...(supportsEvents && action === 'announce' && session.creationId ? {creationId: session.creationId} : {}),
    ...(identity && action === 'announce' && session.createControl ? {control:session.createControl} : {}),
  });
  let release = 'forget';
  const forget = () => registration(release).catch(() => {});
  async function refresh() {
    try {
      if (!grant) grant = await viewerGrant(request, session);
      if (stopped) return;
      const next = await registration('announce');
      if (stopped) return void forget();
      if (identity && next.control) onControl(next.control);
      if (next.viewerId !== viewerId && typeof BroadcastChannel === 'function') {
        bus?.close();
        viewerId = next.viewerId;
        bus = offerSeat(session, viewerId, () => !stopped);
      }
    } catch (error) {
      if (error.status === 404) return; // A room on an older release.
    }
    if (!stopped) timer = setTimeout(refresh, 20000);
  }
  void refresh();
  return leaving => {
    if (leaving && identity) release = 'leave';
    stopped = true;
    clearTimeout(timer);
    bus?.close();
    if (grant) return forget();
  };
}

export async function returnToViewer(room, viewerId, member, identityOnly = false) {
  const bus = channel(room, viewerId);
  const request = crypto.randomUUID();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('原复盘房已断开，请重新进房')), 3000);
      bus.onmessage = ({data}) => {
        if (data?.reply === request && data.seat?.room === room && data.seat.member && (identityOnly || data.seat.token) &&
            (!member || data.seat.member === member)) {
          resolve(reconnectState(data.seat));
        }
      };
      bus.postMessage({request, member, identityOnly});
    });
  } finally {
    clearTimeout(timer);
    bus.close();
  }
}
