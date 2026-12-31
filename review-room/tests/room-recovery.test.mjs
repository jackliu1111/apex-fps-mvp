import test from 'node:test';
import assert from 'node:assert/strict';
import {returnPlan, recoverMember, newAdmission} from '../web/room-recovery.mjs';
import {reconnectState} from '../web/room-session.mjs';
import {shareViewer, viewerGrant} from '../web/viewer-access.mjs';

const room = 'R'.repeat(16);
const owner = {member:'A'.repeat(16), name:'同名', host:true, online:true, epoch:3};
const other = {member:'B'.repeat(16), name:'同名', host:false, online:true, epoch:2};

test('ordinary invitation prefers the current online owner, explicit return only ever picks its own member', () => {
  assert.equal(returnPlan([other, owner]).selected, owner);
  assert.equal(returnPlan([owner, other],other.member).selected, other);
  assert.deepEqual(returnPlan([owner],other.member), {});
  assert.deepEqual(returnPlan([]), {});
});

test('offline identities survive new tabs and shared nicknames do not resolve an ambiguous invitation', () => {
  const offline = {...owner, online:false, host:false};
  assert.equal(returnPlan([offline]).selected, offline);
  assert.deepEqual(returnPlan([offline,other]), {choices:[offline,other]});
  assert.equal(returnPlan([offline,{...other,host:true}]).selected.member, other.member);
});

test('recovery after an interrupted response retries the same intent and never submits a join', async () => {
  const sent = [];
  async function request(path, options) {
    assert.equal(path, '/api/rooms/' + room + '/recover');
    assert.equal(options.headers['X-Room-Recover'], '1');
    assert.equal(options.method, 'POST');
    sent.push(JSON.parse(options.body));
    if (sent.length === 1) throw new TypeError('connection lost');
    return {room,member:other.member,token:'rotated',epoch:3};
  }
  const seat = await recoverMember(request, room, other);
  assert.equal(seat.member, other.member);
  assert.equal(seat.token, 'rotated');
  assert.equal(seat.epoch, 3);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.ok(sent[0].attempt);
  assert.equal(sent[0].epoch, other.epoch);
  assert.equal(sent[0].member, other.member);
});

test('consecutive recoverMember retries reuse the same attempt UUID after transient network failure', async () => {
  const attempts = [];
  async function request(path, options) {
    assert.equal(path, '/api/rooms/' + room + '/recover');
    const body = JSON.parse(options.body);
    attempts.push(body.attempt);
    if (attempts.length <= 2) throw new TypeError('network down');
    return {room, member: other.member, token: 'rotated', epoch: 3};
  }
  await assert.rejects(recoverMember(request, room, other), TypeError);
  assert.equal(attempts.length, 2);
  const seat = await recoverMember(request, room, other);
  assert.equal(seat.member, other.member);
  assert.equal(seat.token, 'rotated');
  assert.equal(attempts.length, 3);
  assert.ok(attempts[0]);
  assert.equal(new Set(attempts).size, 1);

  // Subsequent recovery for a new epoch generates a fresh attempt UUID.
  const nextSeat = await recoverMember(request, room, {...other, epoch: 3});
  assert.equal(nextSeat.member, other.member);
  assert.equal(attempts.length, 4);
  assert.notEqual(attempts[3], attempts[0]);
});

test('invalid or superseded recovery cannot become a new user', async () => {
  let n = 0;
  const invalid = async () => { n++; throw Object.assign(Error(), {status:410}); };
  await assert.rejects(recoverMember(invalid,room,other), {status:410});
  assert.equal(n, 1);
  await assert.rejects(recoverMember(async () => ({room, member:owner.member, token:'wrong'}),room,other));
});

test('same admission retry uses the original attempt while distinct actions are independent', async () => {
  const attempts = [];
  const request = async (path, options) => {
    assert.equal(path,'/api/rooms');
    const data = JSON.parse(options.body);
    attempts.push(data.attempt);
    if (attempts.length === 1) throw new TypeError('connection lost');
    return {room,member:owner.member,token:'viewer'};
  };
  const submit = newAdmission(request);
  const data = {name:'同名'};
  await submit('/api/rooms',data);
  await submit('/api/rooms',data);
  assert.ok(attempts[0]);
  assert.equal(attempts[0], attempts[1]);
  assert.notEqual(attempts[1], attempts[2]);
});

test('incomplete admission responses preserve the attempt across an explicit retry', async () => {
  const attempts = [];
  const submit = newAdmission(async (path, {body}) => {
    attempts.push(JSON.parse(body).attempt);
    return attempts.length <= 2 ? {room} : {room,member:other.member,token:'viewer'};
  });
  const path = '/api/rooms/' + room + '/join';
  const input = {name:other.name,pass:'invitation'};
  await assert.rejects(submit(path,input), TypeError);
  const result = await submit(path,input);
  assert.equal(result.member, other.member);
  assert.equal(attempts.length,3);
  assert.equal(new Set(attempts).size,1);
});

test('short-term session stores a version but never helper control or a recovery secret', () => {
  const saved = JSON.parse(JSON.stringify(reconnectState({...owner,room,token:'current',
    recovery:'secret',creationId:'secret',createControl:'secret',control:'secret'})));
  assert.deepEqual(saved, {room,member:owner.member,token:'current',epoch:3});
});

test('helper receives only a viewer grant and acknowledges an explicit leave separately from a disconnect', {timeout:2000}, async () => {
  const session = {...owner, room, token:'viewer-secret', creationId:'creation', createControl:'creation-secret'};
  const request = async (path, {headers}) => {
    assert.equal(path, '/api/rooms/' + room + '/viewer-grant');
    assert.equal(headers.Authorization, 'Bearer viewer-secret');
    return {member:owner.member, grant:'limited'};
  };
  await assert.rejects(viewerGrant(async () => ({member:other.member, grant:'other'}), session));
  for (const leaving of [true, false]) {
    const calls = [];
    const ready = Promise.withResolvers();
    const release = shareViewer({
      address:{roomId:room}, session, name:owner.name, request, identity:true, supportsEvents:true,
      recordings:{viewer: async data => { calls.push(data); return {control:'local'}; }},
      onControl:ready.resolve,
    });
    try {
      assert.equal(await ready.promise, 'local');
    } finally {
      await release(leaving);
    }
    assert.deepEqual(calls.map(call => call.action), ['announce', leaving ? 'leave' : 'forget']);
    assert.ok(calls.every(call => call.memberToken === 'limited' && call.member === owner.member));
    assert.equal(calls[0].control, session.createControl);
    assert.equal(calls[0].creationId, session.creationId);
    assert.equal(calls[1].control, undefined);
    assert.equal(calls[1].creationId, undefined);
    assert.ok(!JSON.stringify(calls).includes(session.token));
  }
});
