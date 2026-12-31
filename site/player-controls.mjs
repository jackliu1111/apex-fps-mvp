const labels = {
  play: '播放', pause: '暂停', volume_muted: '已静音', mute_title: '静音', unmute_title: '取消静音',
  fullscreen_title: '全屏', exit_fullscreen_title: '退出全屏',
};

export function bindSourceControls({player, frame, canvas, play, mute, volume, fullscreen, report, signal, t = key => labels[key]}) {
  const playLabel = play.querySelector('.btn-label');
  const options = {signal};
  const handleError = error => { if (!signal?.aborted) report(error); };
  const fullElement = () => document.fullscreenElement || document.webkitFullscreenElement;
  function toggle() {
    if (play.disabled) return;
    if (player.state.playing) player.pause();
    else player.play().catch(handleError);
  }
  async function toggleFullscreen() {
    if (fullscreen.disabled) return;
    try {
      if (fullElement()) await (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
      else await (frame.requestFullscreen ?? frame.webkitRequestFullscreen).call(frame);
    } catch (error) {
      handleError(error);
    }
  }
  function renderFullscreen() {
    const full = fullElement() === frame;
    frame.dataset.fullscreen = fullscreen.dataset.fullscreen = String(full);
    fullscreen.title = t(full ? 'exit_fullscreen_title' : 'fullscreen_title');
    fullscreen.setAttribute('aria-label', fullscreen.title);
  }
  function render(state, disabled = false) {
    const {playing, muted, status, volume: value = 0.5} = state;
    frame.dataset.playing = play.dataset.playing = String(!!playing);
    play.disabled = disabled || status === 'loading' || status === 'error';
    const action = t(playing ? 'pause' : 'play');
    if (playLabel) playLabel.textContent = action;
    else play.setAttribute('aria-label', action);
    const percent = Math.round(value * 100) + '%';
    if (document.activeElement !== volume) volume.value = value;
    volume.title = muted ? t('volume_muted') : percent;
    volume.setAttribute('aria-valuetext', muted ? percent + ' (' + volume.title + ')' : percent);
    mute.setAttribute('aria-pressed', String(!!muted));
    mute.dataset.silent = String(!!muted || value === 0);
    mute.title = t(muted ? 'unmute_title' : 'mute_title');
    mute.setAttribute('aria-label', mute.title);
    fullscreen.disabled = disabled || status === 'error';
    renderFullscreen();
  }

  play.addEventListener('click', toggle, options);
  // A menu can close on the first click and expose the video to the second.
  let startedOnVideo = false;
  document.addEventListener('click', event => {
    if (event.detail <= 1) startedOnVideo = event.target === canvas;
  }, {capture: true, signal});
  canvas.addEventListener('click', () => {
    if (startedOnVideo) toggle();
  }, options);
  mute.addEventListener('click', () => player.toggleMute(), options);
  volume.addEventListener('input', () => {
    const {muted, volume: value} = player.setVolume(Number(volume.value));
    if (muted && value > 0) player.toggleMute();
  }, options);
  fullscreen.hidden = !(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  if (!fullscreen.hidden) {
    fullscreen.addEventListener('click', toggleFullscreen, options);
    canvas.addEventListener('dblclick', () => {
      if (startedOnVideo) toggleFullscreen();
    }, options);
    document.addEventListener('fullscreenchange', renderFullscreen, options);
    document.addEventListener('webkitfullscreenchange', renderFullscreen, options);
  }
  return {render, toggle};
}
