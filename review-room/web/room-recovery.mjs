const endpoint = room => '/api/rooms/' + encodeURIComponent(room);
const recoveryHeaders = {'X-Room-Recover':'1'};

export function returnPlan(members, member) {
  if (member) {
    const selected = members.find(m => m.member === member);
    return selected ? {selected} : {};
  }
  const selected = members.find(m => m.online && m.host);
  if (selected) return {selected};
  if (members.length === 1) return {selected:members[0]};
  return members.length ? {choices:members} : {};
}

export function newAdmission(request) {
  let pending;
  return async (path, input, headers = {}) => {
    const key = JSON.stringify([path, input.name, input.member, input.epoch]);
    if (pending?.key !== key) pending = {key, attempt:crypto.randomUUID()};
    const options = {
      method:'POST', mode:'same-origin', redirect:'error', cache:'no-store',
      headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({...input, attempt:pending.attempt}),
    };
    async function submit() {
      const result = await request(path, options);
      if (!result?.room || !result.member || !result.token) throw new TypeError('无法确认进房结果，请重试。');
      return result;
    }
    try {
      let result;
      try {
        result = await submit();
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        result = await submit();
      }
      pending = null;
      return result;
    } catch (error) {
      if (error.status && error.status < 500) pending = null;
      throw error;
    }
  };
}

const recoveryAdmissions = new WeakMap();

function recoveryAdmission(request) {
  let admit = recoveryAdmissions.get(request);
  if (!admit) {
    admit = newAdmission(request);
    recoveryAdmissions.set(request, admit);
  }
  return admit;
}

export async function recoverMember(request, room, seat) {
  const {member, epoch} = seat;
  const result = await recoveryAdmission(request)(endpoint(room) + '/recover', {member, epoch}, recoveryHeaders);
  if (result?.room !== room || result.member !== member || !result.token) throw Error('无法确认原成员身份，请重新选择。');
  return result;
}

export async function rememberSeat(session) {
  const res = await fetch(endpoint(session.room) + '/remember', {
    method:'POST', mode:'same-origin', redirect:'error', cache:'no-store',
    headers:{...recoveryHeaders, Authorization:'Bearer ' + session.token},
  });
  const epoch = Number(res.headers.get('X-Room-Epoch'));
  return res.ok && Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
}

const leaveKey = (room,member) => 'review-room.leaving.' + room + '.' + member;
export function pendingLeave({room,member}) {
  try { return Number(localStorage.getItem(leaveKey(room,member))) || null; }
  catch { return null; }
}

export async function leaveSeat(request, {room,member,token,epoch}) {
  const key = leaveKey(room,member);
  if (epoch) {
    try { localStorage.setItem(key, String(epoch)); } catch {}
  }
  try {
    await request(endpoint(room) + '/leave', {
      method:'POST', mode:'same-origin', redirect:'error', cache:'no-store',
      headers:{...(epoch != null ? recoveryHeaders : {}), 'Content-Type':'application/json',
        ...(token ? {Authorization:'Bearer ' + token} : {})},
      body:JSON.stringify({member,epoch}), signal:AbortSignal.timeout(15000),
    });
  } catch (error) {
    if (![401,404,410].includes(error.status)) throw error;
  }
  try { localStorage.removeItem(key); } catch {}
}

export async function profileMembers(request, room) {
  const result = await request(endpoint(room) + '/recover', {
    mode:'same-origin', redirect:'error', cache:'no-store', headers:recoveryHeaders,
  });
  if (!Array.isArray(result?.members)) throw Error('无法核对房间身份。');
  const available = [];
  for (const seat of result.members) {
    const epoch = pendingLeave({room,member:seat.member});
    if (epoch) await leaveSeat(request,{room,member:seat.member,epoch});
    else available.push(seat);
  }
  return available;
}
