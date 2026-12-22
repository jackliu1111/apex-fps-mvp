// Only compatibility decisions may select the encoder. Read, write and cancellation
// failures propagate to the export queue, including failures during this probe.
export async function planPacketCopy({ MB, input, video, audio, format, clip, origin, signal }) {
  if (format !== 'mp4' || await input.getFormat() !== MB.MP4 || video.codec !== 'avc' || audio.codec !== 'aac') {
    return { fallbackReason: '原画剪辑仅支持 H.264 + AAC 的 MP4' };
  }
  const videoConfig = await video.getDecoderConfig(), audioConfig = await audio.getDecoderConfig();
  if (!videoConfig?.description || !audioConfig?.description) return { fallbackReason: '缺少原画封装所需的编解码配置' };
  const pictures = new MB.EncodedPacketSink(video), sound = new MB.EncodedPacketSink(audio);
  const start = origin + clip.start, end = origin + clip.end;
  const verify = { verifyKeyPackets: true };
  const key = await pictures.getKeyPacket(start, verify);
  if (!key || key.timestamp < origin || key.timestamp > start) return { fallbackReason: '找不到安全的前置关键帧' };

  // In decode order a future reference can precede a requested B frame.
  // Include the prefix through the last requested picture and its references.
  const tail = await pictures.getKeyPacket(end - 1e-6, verify) ?? key;
  const limit = await pictures.getNextKeyPacket(tail, verify);
  const boundary = limit?.timestamp ?? await video.computeDuration();
  let lastVideo, latest = tail.timestamp, included = tail.timestamp, stop = boundary;
  for await (const packet of pictures.packets(tail, limit ?? undefined, { metadataOnly: true })) {
    signal.throwIfAborted();
    if (packet.timestamp < tail.timestamp) return { fallbackReason: '关键帧前存在未闭合的解码依赖' };
    latest = Math.max(latest, packet.timestamp);
    if (packet.timestamp < end - 1e-6 || packet.timestamp <= included) {
      lastVideo = packet;
      included = latest;
      stop = boundary;
    } else {
      // The next presentation timestamp determines the final display interval for VFR.
      stop = Math.min(stop, packet.timestamp);
    }
  }
  if (!lastVideo || stop <= included || stop + 1e-6 < end) return { fallbackReason: '原画帧未覆盖完整选片' };
  if (!limit && key.timestamp === origin && stop === boundary && (start > origin || end < boundary - 1e-6)) {
    return { fallbackReason: '按关键帧裁剪会包含整份录像' };
  }
  let firstAudio = await sound.getPacket(key.timestamp) ?? await sound.getFirstPacket();
  if (firstAudio && firstAudio.timestamp < origin) firstAudio = await sound.getNextPacket(firstAudio);
  const lastAudio = await sound.getPacket(stop - 1e-6, { metadataOnly: true });
  if (!firstAudio || !lastAudio || firstAudio.sequenceNumber > lastAudio.sequenceNumber
      || firstAudio.timestamp + firstAudio.duration <= key.timestamp || firstAudio.timestamp >= stop) {
    return { fallbackReason: '选片缺少可直接封装的音频样本' };
  }
  const zero = Math.min(key.timestamp, firstAudio.timestamp);
  return {
    actualStart: zero - origin, actualEnd: stop - origin,
    async write(output, onProgress) {
      const frames = new MB.EncodedVideoPacketSource(video.codec);
      const samples = new MB.EncodedAudioPacketSource(audio.codec);
      output.addVideoTrack(frames, { rotation: video.rotation });
      output.addAudioTrack(samples);
      await output.start();
      let nextAudio = firstAudio;
      for await (const packet of pictures.packets(key)) {
        signal.throwIfAborted();
        const finalFrame = packet.sequenceNumber === lastVideo.sequenceNumber;
        const duration = finalFrame ? stop - included : packet.duration;
        await frames.add(packet.clone({ timestamp: packet.timestamp - zero, duration }), { decoderConfig: videoConfig });
        while (nextAudio && (finalFrame || nextAudio.timestamp <= packet.timestamp)) {
          signal.throwIfAborted();
          const sample = nextAudio.clone({
            timestamp: nextAudio.timestamp - zero, duration: Math.min(nextAudio.duration, stop - nextAudio.timestamp),
          });
          await samples.add(sample, { decoderConfig: audioConfig });
          nextAudio = nextAudio.sequenceNumber === lastAudio.sequenceNumber ? null : await sound.getNextPacket(nextAudio);
        }
        if (finalFrame) {
          signal.throwIfAborted();
          await output.finalize();
          return;
        }
        if (packet.type === 'key') onProgress((packet.timestamp - zero) / (stop - zero));
      }
      throw new Error('原录像提前结束');
    },
  };
}
