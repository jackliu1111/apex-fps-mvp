import {prepareRecordingClip} from './recording-output.mjs';
import {activeDelivery, sameDestination} from './recording-delivery-status.mjs';

export {
  activeDelivery,
  deliveryAction,
  deliverySpeed,
  deliveryPercent,
  visibleProgress,
  sameDestination,
  observeDeliveries,
} from './recording-delivery-status.mjs';

// A click freezes its target and ranges. The helper can finish each accepted
// transfer independently even if the page closes during a later cut.
export async function uploadSelections({MB, client, target, selection, onAccepted = () => {}}) {
  const {job, watchRevision, analysis, clips, signal, onProgress} = selection;
  const {origin, basePath = '', roomId, name, memberToken, viewerId, pass, bindingGeneration, bytesPerSec, control} = target;
  if (!roomId || !origin) throw new Error('请先选择复盘房');
  if (!clips.length) throw new Error('请选择片段');
  if (clips.length > 128) throw new Error('一个复盘房最多容纳 128 段');
  const {recordings} = client;
  const result = [];
  selection.onPrepare?.();
  for (const {start, end, index} of clips) {
    signal.throwIfAborted();
    const artifact = await prepareRecordingClip({
      MB, recordings, job, watchRevision, analysis, clip: {start, end}, index, scope: 'staging', signal,
      onProgress: ratio => onProgress?.({index, percent: Math.floor(Math.min(1, Math.max(0, ratio)) * 100)}),
    });
    signal.throwIfAborted();
    if (artifact.size > 2_000_000_000) throw new Error('片段超过 2 GB，请缩短选片');
    let delivery;
    try {
      delivery = await recordings.staging.deliver({origin, basePath, roomId, name, memberToken, viewerId, pass,
        bindingGeneration, bytesPerSec, control, artifactId: artifact.id, operationId: crypto.randomUUID()}, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.name === 'AbortError') throw error;
      const message = error.code === 'room_expired' && viewerId
        ? '请回到复盘房确认原成员仍在线，再重新上传选片。'
        : error.message;
      throw Object.assign(new Error(message, {cause:error}), {
        code:error.code, status:error.status, uploadStage:'提交上传任务', clipNumber:result.length + 1,
      });
    }
    if (!sameDestination(delivery, target) || (target.member && delivery.member && delivery.member !== target.member) ||
        delivery.recordingId !== job.id || delivery.watchRevision !== watchRevision ||
        delivery.requestedRange?.start !== start || delivery.requestedRange.end !== end) {
      throw new Error('无法确认上传目标，请检查复盘房');
    }
    if (delivery.state === 'failed' || delivery.state === 'cancelled') throw new Error(delivery.error || '上传已停止');
    result.push(delivery);
    onAccepted(delivery);
  }
  return result;
}
