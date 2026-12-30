import test from 'node:test';
import assert from 'node:assert/strict';
import {createRecordingReview, recordingPhase, recordingResults, selectedRanges} from '../recording-workspace.mjs';
import {formatTime, parseTime} from '../media-time.mjs';
import {axisWindow} from '../timeline-scale.mjs';
import {adjustEdge} from '../recording-axis.mjs';
import {deliveryPercent, visibleProgress} from '../recording-delivery.mjs';

const job = {id: 'match-a', name: 'A.mp4', watchRevision: 3, count: 2, status: 'ready'};
const analysis = {
  duration: 5412.5,
  rawCandidates: [{start: 11.84, end: 33.84}, {start: 42.5, end: 50}],
  roomCandidates: [{start: 11.84, end: 50}],
};

test('two local views and one room share analysis, not temporary decisions or submitted ranges', () => {
  const {id} = job;
  const local = createRecordingReview(job, analysis, 'local');
  const secondTab = createRecordingReview(job, analysis, 'local');
  const room = createRecordingReview(job, analysis, 'room');
  const pending = session => selectedRanges(session.review.getSource(id).clips, new Map());
  assert.deepEqual(pending(room), [{start: 11.84, end: 50, index: 0}]);
  const submitted = pending(local);
  local.review.choose(id, local.currentId, false);
  const first = local.review.getSource(id).clips[0];
  assert.equal(first.selected, false);
  assert.equal(first.excluded, false);
  assert.equal(recordingPhase(job, local.review.getSource(id).clips).label, '2 段待选');
  assert.deepEqual(pending(local), [{start: 42.5, end: 50, index: 1}]);
  const edited = local.review.trim(id, first.id, {start: 12.04, end: 33.84});
  assert.equal(local.review.getSource(id).clips[0].selected, false);
  const ignored = local.review.exclude(id, edited);
  assert.equal(recordingPhase(job, local.review.getSource(id).clips).label, '1 段待选');
  local.review.restoreExcluded(id, ignored);
  assert.deepEqual(pending(local)[0], {start: 12.04, end: 33.84, index: 0});
  assert.deepEqual(submitted, [{start: 11.84, end: 33.84, index: 0}, {start: 42.5, end: 50, index: 1}]);
  assert.deepEqual(pending(secondTab), submitted);
  assert.deepEqual(pending(room), [{start: 11.84, end: 50, index: 0}]);
  assert.equal(analysis.rawCandidates[0].start, 11.84);
});

test('failed jobs distinguish the browser, analysis and source recording in the list and heading', () => {
  for (const [code, label] of [
    ['browser_start_timeout', '启动失败'], ['browser_profile_failed', '启动失败'],
    ['analysis_start_failed', '启动失败'], ['recording_invalid', '录像不可读'],
    ['analysis_exited', '分析失败'], [undefined, '分析失败'],
  ]) {
    const phase = recordingPhase({status: 'failed', errorCode: code});
    assert.equal(phase.short, label);
    assert.equal(phase.label, label);
  }
});

test('task counts respect raw and merged candidates before a row is opened', () => {
  const unopened = {...job, roomCount: 1};
  assert.equal(recordingPhase(unopened).short, '2 段待选');
  assert.equal(recordingPhase(unopened, undefined, undefined, 'room').short, '1 段待选');
  assert.equal(recordingPhase(job, undefined, undefined, 'room').short, '2 段待选');
  const {deliveries} = recordingResults(job, {jobs: [
    {...delivery, requestedRange: analysis.rawCandidates[0], state: 'complete'},
  ]});
  const unopenedRoom = recordingPhase(unopened, undefined, deliveries, 'room');
  assert.equal(unopenedRoom.label, '已上传 1 段');
  assert.equal(unopenedRoom.percent, 0);
  assert.equal(recordingPhase(unopened, analysis.roomCandidates, deliveries, 'room').label, '已上传 1 · 1 待选');
});

test('a recording with no candidates still has a playable source and no output ranges', () => {
  const session = createRecordingReview(job, {duration: 60, rawCandidates: [], roomCandidates: []}, 'local');
  assert.equal(session.position, 0);
  assert.deepEqual(session.view, {start: 0, end: 60});
  assert.deepEqual(selectedRanges(session.review.getSource(job.id).clips, new Map()), []);
  assert.equal(recordingPhase({...job, status: 'empty'}).label, '无候选片段');
});

test('zoom keeps the pointer time stable, respects the source boundaries, and trims to hundredths', () => {
  const duration = analysis.duration;
  const zoomed = axisWindow(duration, 10, 4759.75, 0.25);
  assert.deepEqual(zoomed, {start: 4757.25, end: 4767.25});
  assert.deepEqual(axisWindow(duration, 40, 0), {start: 0, end: 40});
  assert.deepEqual(axisWindow(duration, 40, duration), {start: duration - 40, end: duration});
  assert.deepEqual(axisWindow(duration, duration * 2, duration), {start: 0, end: duration});
  assert.deepEqual(axisWindow(0.5, 0.05, 0), {start: 0, end: 0.5});
  const trimmed = adjustEdge(analysis.rawCandidates[0], 'start', 11.854, duration);
  assert.equal(trimmed.start, 11.85);
  assert.equal(adjustEdge(trimmed, 'start', -50, duration).start, 0);
  assert.equal(adjustEdge(trimmed, 'end', duration + 5, duration).end, duration);
  assert.ok(adjustEdge(trimmed, 'start', trimmed.end + 1, duration).start < trimmed.end);
  assert.ok(adjustEdge(trimmed, 'end', trimmed.start - 1, duration).end > trimmed.start);
  assert.equal(formatTime(4759.75, 2), '01:19:19.75');
  assert.equal(parseTime('01:19:19.75'), 4759.75);
  assert.equal(parseTime('00:11.85'), 11.85);
  assert.equal(parseTime('11.85'), 11.85);
  for (const invalid of ['-1', '02:60', '00:60:00', '', 'NaN']) assert.ok(Number.isNaN(parseTime(invalid)));
});

const delivery = {
  recordingId: job.id, watchRevision: job.watchRevision, requestedRange: {start: 12, end: 32},
  actualRange: {start: 8.32, end: 33.90}, sent: 25, size: 100, state: 'uploading', bytesPerSec: 13600000,
};

test('green progress starts at the exact submitted time even after zoom, fast-cut padding or a subsequent edit', () => {
  assert.equal(deliveryPercent(delivery), 25);
  assert.deepEqual(visibleProgress({start: 0, end: 60}, delivery), {start: 12, end: 17});
  assert.deepEqual(visibleProgress({start: 14, end: 18}, delivery), {start: 14, end: 17});
  assert.equal(visibleProgress({start: 8.32, end: 12}, delivery), null);
  assert.equal(visibleProgress({start: 17, end: 20}, delivery), null);
  assert.equal(deliveryPercent({...delivery, sent: 100}), 99);
  assert.equal(visibleProgress({start: 32, end: 40}, {...delivery, state: 'complete'}), null);
  const {deliveries} = recordingResults(job, {jobs: [delivery]});
  const clips = [{start: 12, end: 32, selected: true}, {start: 13, end: 32, selected: true}];
  assert.deepEqual(selectedRanges(clips, deliveries), [{start: 13, end: 32, index: 1}]);
  assert.equal(recordingPhase(job, clips, deliveries).label, '上传 1/1 · 25% · 13.6 MB/s');
  const slow = recordingResults(job, {jobs: [{...delivery, bytesPerSec: 32000}]});
  assert.equal(recordingPhase(job, clips, slow.deliveries).label, '上传 1/1 · 25% · 32 kB/s');
});

test('saved files and transfers are independent facts, scoped to one recording version and watch grant', () => {
  const wrongSource = {...delivery, recordingId: 'match-b'};
  const oldGrant = {...delivery, watchRevision: 2};
  const cancelled = {...delivery, state: 'cancelled'};
  const failed = {...delivery, state: 'failed'};
  const file = {...delivery, saved: true};
  const {deliveries, savedRanges} = recordingResults(job, {
    jobs: [wrongSource, oldGrant, cancelled, failed],
    saved: [file, {...oldGrant, saved: true, requestedRange: {start: 1, end: 4}}],
  });
  assert.equal(deliveries.size, 0);
  assert.equal(savedRanges.size, 1);
  const clip = {start: 12, end: 32, selected: true};
  assert.equal(selectedRanges([clip], savedRanges).length, 0);
  assert.equal(selectedRanges([clip], deliveries).length, 1);
  assert.equal(recordingResults(job, {jobs: null, saved: null}).deliveries.size, 0);
  const done = recordingResults(job, {jobs: [{...delivery, state: 'complete'}, delivery]});
  assert.equal(recordingPhase(job, [clip], done.deliveries).label, '已上传 1/1');
  assert.equal(recordingPhase(job, [clip, {...clip, end: 33}], done.deliveries).label, '已上传 1 · 1 待选');
});

test('only the matching task reports the actual automatic cut phase before a delivery exists', () => {
  const work = {stage:'cutting',active:true,recordingId:job.id,percent:42,index:2,count:3};
  const live = recordingPhase(job, null, new Map(), 'local', work);
  assert.equal(live.kind, 'up');
  assert.equal(live.label, '准备上传 2/3 · 42%');
  assert.equal(live.percent,42);
  assert.equal(recordingPhase(job,null,new Map(),'local',{...work,stage:'failed'}).kind, 'failed');
  for (const other of [{active:false},{recordingId:'other'}]) {
    assert.equal(recordingPhase(job,null,new Map(),'local',{...work,...other}).kind, 'ready');
  }
});

test('a newer restore or resend replaces an earlier receipt on the submitted region', () => {
  const old = {...delivery, id:'old', clipId:'v1', createdAt:100, state:'complete', sent:100};
  const next = {...delivery, id:'next', clipId:'v1', createdAt:120, restoring:true, sent:24};
  for (const jobs of [[old, next], [next, old]]) {
    const {deliveries} = recordingResults(job, {jobs});
    assert.equal(deliveries.size, 1);
    assert.equal(deliveries.get('12:32').id,'next');
    assert.equal(recordingPhase(job,null,deliveries).label, '补传 1/1 · 24% · 13.6 MB/s');
    const resent = {...next, clipId:'v2', restoring:false};
    const repeat = recordingResults(job, {jobs: [resent,old]});
    assert.equal(repeat.deliveries.get('12:32').clipId, 'v2');
    const done = recordingResults(job, {jobs: [{...resent, state:'complete'}, old]});
    assert.equal(done.deliveries.get('12:32').clipId, 'v2');
    assert.equal(visibleProgress({start:0,end:60},done.deliveries.get('12:32')).end,32);
  }
});

test('automatic activity distinguishes manual selection, failed preparation and merged receipts', () => {
  const bound = {active: true, recordingId: job.id};
  const phase = (binding, deliveries = new Map()) => recordingPhase({...job, roomCount: 1},
    analysis.rawCandidates, deliveries, 'local', binding);
  assert.equal(phase({active:true}).label, '2 段待选 · 需手动上传');
  assert.equal(phase({...bound, stage:'failed', error:'缓存空间不足'}).label, '自动上传失败 · 缓存空间不足');
  const receipt = {state:'complete', automatic:true, requestedRange:analysis.roomCandidates[0]};
  assert.equal(phase(bound, new Map([['11.84:50', receipt]])).label, '已自动上传 1 段');
});
