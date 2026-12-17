(function () {
  const WAVE_PATTERN = [
    16, 22, 28, 74, 94, 86, 48, 24, 18, 20, 24, 30,
    26, 34, 82, 98, 90, 68, 32, 20, 18, 22, 28, 36,
    44, 84, 96, 78, 42, 26, 20, 24
  ];

  const BUILTIN_CLIPS = [
    { id: 1, start: 1.0, end: 4.2, score: 0.92, keep: true, labelZh: '近距连射交火', labelEn: 'Close-range burst' },
    { id: 2, start: 5.2, end: 9.1, score: 0.96, keep: true, labelZh: '连续枪声候选', labelEn: 'Sustained firefight' },
    { id: 3, start: 10.4, end: 13.2, score: 0.78, keep: false, labelZh: '换弹与远处枪声', labelEn: 'Reload and distant shots' }
  ];

  const state = {
    lang: 'zh',
    duration: 14.12,
    currentTime: 0,
    playing: true,
    isCustomVideo: false,
    auditionEnd: null,
    objectUrl: null,
    isDraggingReel: false,
    lastFrameTs: performance.now(),
    clips: BUILTIN_CLIPS.map((c) => ({ ...c })),
    customFilmstripRev: 0
  };

  const els = {
    header: document.getElementById('site-header'),
    video: document.getElementById('hud-video'),
    viewport: document.getElementById('hud-viewport'),
    filename: document.getElementById('hud-filename'),
    playBtn: document.getElementById('hud-play-btn'),
    muteBtn: document.getElementById('hud-mute-btn'),
    auditionBtn: document.getElementById('hud-audition-btn'),
    timecode: document.getElementById('hud-timecode'),
    demoView: document.getElementById('demo-candidates-view'),
    customView: document.getElementById('custom-video-view'),
    resetDemoBtn: document.getElementById('reset-demo-btn'),
    customFilename: document.getElementById('custom-fact-filename'),
    customDuration: document.getElementById('custom-fact-duration'),
    customResolution: document.getElementById('custom-fact-resolution'),
    clipsList: document.getElementById('hud-clips-list'),
    clipCount: document.getElementById('hud-clip-count'),
    reelTitle: document.getElementById('reel-title'),
    reelLegend: document.getElementById('reel-legend'),
    reelViewport: document.getElementById('game-reel-viewport'),
    reelTrack: document.getElementById('game-reel-track'),
    reelRuler: document.getElementById('reel-ruler'),
    reelFilmstrip: document.getElementById('reel-filmstrip'),
    reelCustomStrip: document.getElementById('reel-custom-strip'),
    reelCandidates: document.getElementById('reel-candidates'),
    reelWaveform: document.getElementById('reel-waveform'),
    loadVideoBtn: document.getElementById('hero-load-video'),
    fileInput: document.getElementById('local-video-input'),
    langToggle: document.getElementById('lang-toggle'),
    walkVideo: document.getElementById('walkthrough-video'),
    walkSteps: document.querySelectorAll('.walk-step')
  };

  const I18N = {
    zh: {
      page_title: 'Apex Local Cut · 浏览器本地游戏录像选片与快剪',
      nav_preview: '实机预览',
      nav_walkthrough: '操作流程',
      nav_compare: '本地 vs 云端',
      nav_features: '核心能力',
      nav_lab: '模型实验室',
      nav_room: '联机复盘',
      nav_cta: '打开工作区',
      create_room: '创建复盘房',
      join_room: '加入复盘房',
      hero_title: '从 Apex 录像中<span class="title-action">自动标出<span class="title-accent">交火片段</span></span>',
      hero_desc: '浏览器本地识别枪声，微调切点后即可保存成片。联机复盘只分享手动选择的片段，不会自动上传。',
      hero_primary_cta: '进入本地选片工作区',
      hero_try_local: '预览本地录像',
      drop_veil: '松开以预览你的本地录像',
      hud_audition_btn: '试听当前候选',
      hud_clips_title: '示例枪声候选',
      hud_clips_note: '以下为内置 14 秒实机样本的预设候选区间。点击跳转复核，或切换是否加入导出：',
      hud_drop_hint: '支持拖入任意 MP4 / MKV / MOV 预览画面，或进入工作区执行完整识别',
      hud_open_full: '打开本地选片工作区',
      custom_preview_title: '本地录像快速预览',
      custom_reset_demo: '恢复内置样本',
      custom_fact_file: '文件',
      custom_fact_duration: '时长',
      custom_fact_resolution: '画面规格',
      custom_preview_note: '展示页仅做本机播放与抽帧预览，不运行音频模型，也不会伪造识别结果。进入本地选片工作区即可对这段录像执行完整 EfficientSED 枪声识别与裁切导出。',
      custom_open_workspace: '在本地选片工作区分析这段录像',
      reel_title: '样本关键帧与枪声波形预览',
      reel_title_custom: '本地录像抽样帧时间轴（未运行音频识别）',
      layer_gunshot: '枪声峰值',
      layer_select: '候选选区',
      layer_wave: '音频波形',
      reel_hint: '点击或拖拽时间轴任意位置寻道',
      hud_keep: '保留',
      hud_skip: '已排除',
      keep_count: '{keep} / {total} 保留',
      walk_title: '从拖入整局录像到成片写入硬盘',
      walk_sub: '完整操作实录：本地流式扫描、时间轴微调切点、批量直写指定文件夹。',
      wstep1_title: '导入整场录像，边分析边浮现候选',
      wstep1_desc: '支持一次拖入多场 MP4、MKV、MOV 录像排队，后台流式解码并逐步浮现枪声候选，无需等整片扫完。',
      wstep2_title: '自动放大选片邻域，快捷键精调切点',
      wstep2_desc: '点击候选自动聚焦至约 3 倍视野；拖动两端手柄或按 I / O 微调起止，按 Shift + Space 单独试听选片。',
      wstep3_title: '锁定导出批次，独立成片直写本地目录',
      wstep3_desc: '无需等分析结束即可先导出已选片段。通过浏览器原生目录授权，成片逐个直接落盘，不触发重复下载弹窗。',
      comp_title: '几十 GB 的高码率游戏原盘，为什么更适合本机剪辑',
      comp_sub: '云端工具擅长处理在线直播链接，而本地录制的大体积原片在浏览器本机处理更有优势。',
      comp_cloud_title: '传统云端 AI 剪辑站',
      comp_cloud_1: '10 GB 至 30 GB 本地录屏需要数十分钟上传云端',
      comp_cloud_2: '长对局或高频录屏常受免费时长与服务器排队限制',
      comp_cloud_3: '黑盒自动切片容易掐头去尾，缺少原片声波上下文',
      comp_cloud_4: '导出十几个片段后需逐个点击下载，整理繁琐',
      comp_local_title: 'Apex Local Cut 本地选片工作区',
      comp_local_1: '<strong>0 字节上传</strong>：流式分块读取本机原片，几秒内开始分析',
      comp_local_2: '<strong>边扫边看</strong>：首个枪声候选出现即可进入复核，无需死等',
      comp_local_3: '<strong>4 组声音图层与悬停参考帧</strong>：枪声、语音、音乐、冲击分层可视，0.1 秒级微调',
      comp_local_4: '<strong>原生目录直写</strong>：一次授权输出文件夹，批量成片自动落盘',
      features_title: '为长局录像复核打磨的核心细节',
      feat1_title: '大体积原盘秒开，录像全程留在本机',
      feat1_desc: '按需分块解复用并结合 WebCodecs 解码，无需将几十 GB 视频整体读入内存，低配电脑也能稳定处理长对局。',
      feat2_title: '自动标出交火起止，减少手动拉条时间',
      feat2_desc: '基于本地声音模型逐帧识别枪声并连锁合并相邻交火，前后自动留出缓冲，同时在单行时间轴展示 4 组声音预测。',
      feat3_title: '勾选与排除独立记录，调整参数不丢进度',
      feat3_desc: '手动裁边、保留勾选与显式排除互不干扰，支持 100 步撤销重做；重新调整检测阈值后人工决定依然完整保留。',
      feat4_title: '沿用原画规格导出，中途取消不丢已存成片',
      feat4_desc: '默认按原片分辨率与帧率导出 MP4 或 WebM；批量导出期间可继续复核，中途取消时已写入硬盘的片段完好保留。',
      cta_title: '从下一场录像里快速挑出精彩交火',
      cta_desc: '无需注册账号，无需安装客户端，打开浏览器即可开始本地选片与导出。',
      cta_button: '进入本地选片工作区',
      footer_disclaimer: '基于游戏音频自动识别交火候选，导出前请预览确认。',
      footer_workspace: '本地选片工作区',
      footer_lab: '模型实验室',
      raster_meta_tagline: '本地识别枪声 · 微调切点 · 批量直写硬盘 · 联机同步复盘',
      raster_hero_hint: '悬停像素微散 · 点击切换词组',
      kpi_upload: '原片全程留在本机 · 0 字节自动上传',
      kpi_codec: '流式分块解码 · 几十 GB 原盘秒开',
      kpi_layers: '枪声 / 语音 / 音乐 / 冲击四层可视',
      kpi_disk: '一次授权目录 · 批量原画成片直写'
    },
    en: {
      page_title: 'Apex Local Cut · Local Browser Gameplay Clipping Workspace',
      nav_preview: 'Live preview',
      nav_walkthrough: 'Walkthrough',
      nav_compare: 'Local vs cloud',
      nav_features: 'Capabilities',
      nav_lab: 'Model Lab',
      nav_room: 'Team review',
      nav_cta: 'Open workspace',
      create_room: 'Create room',
      join_room: 'Join room',
      hero_title: 'Find <span class="title-accent">firefights</span> in your Apex recordings',
      hero_desc: 'Detect gunfire, trim clips and save them locally. Nothing uploads automatically. You choose what to share with teammates.',
      hero_primary_cta: 'Open local workspace',
      hero_try_local: 'Preview local video',
      drop_veil: 'Release to preview your local recording',
      hud_audition_btn: 'Audition clip',
      hud_clips_title: 'Sample gunshot candidates',
      hud_clips_note: 'Preset intervals for the built-in 14s sample clip. Click a row to seek or toggle export inclusion:',
      hud_drop_hint: 'Drop any local MP4 / MKV / MOV to preview playback, or launch the workspace for full analysis',
      hud_open_full: 'Open Local Clipping Workspace',
      custom_preview_title: 'Local video preview',
      custom_reset_demo: 'Restore built-in sample',
      custom_fact_file: 'File',
      custom_fact_duration: 'Duration',
      custom_fact_resolution: 'Resolution',
      custom_preview_note: 'This portal previews local playback and frame thumbnails only, without running audio inference or fabricating detections. Open the workspace to run full EfficientSED gunshot detection and export.',
      custom_open_workspace: 'Analyze this recording in Workspace',
      reel_title: 'Sample keyframes and gunshot waveform',
      reel_title_custom: 'Local video frame strip (audio detection runs in Workspace)',
      layer_gunshot: 'Gunshot peak',
      layer_select: 'Candidate span',
      layer_wave: 'Audio waveform',
      reel_hint: 'Click or drag anywhere on the timeline to scrub',
      hud_keep: 'Keep',
      hud_skip: 'Excluded',
      keep_count: '{keep} / {total} kept',
      walk_title: 'From full match recording to saved clips on disk',
      walk_sub: 'Real session walkthrough: stream locally, fine-tune cut points, and write batches straight to a folder.',
      wstep1_title: 'Queue full matches and review while scanning',
      wstep1_desc: 'Drop multiple MP4, MKV, or MOV recordings at once. Gunshot candidates appear progressively while analysis runs in the background.',
      wstep2_title: 'Auto-zoom clip context and trim with shortcuts',
      wstep2_desc: 'Click any candidate to zoom into a 3x context window. Drag handles or press I and O to trim, and Shift + Space to audition.',
      wstep3_title: 'Lock an export batch and write straight to disk',
      wstep3_desc: 'Submit export batches before scanning finishes. Standalone clips write directly to your chosen folder via native directory access.',
      comp_title: 'Why multi-GB match captures belong on your own machine',
      comp_sub: 'Cloud clippers fit short stream links, while local browser processing handles huge raw recordings without waiting.',
      comp_cloud_title: 'Cloud AI clippers',
      comp_cloud_1: 'Uploading 10 GB to 30 GB local recordings takes tens of minutes',
      comp_cloud_2: 'Long sessions hit free-tier quotas and server queues',
      comp_cloud_3: 'Black-box auto-cuts clip too early or late without waveform context',
      comp_cloud_4: 'Dozens of clips require repetitive one-by-one browser downloads',
      comp_local_title: 'Apex Local Cut workspace',
      comp_local_1: '<strong>0 bytes uploaded</strong>: stream local files in chunks and start in seconds',
      comp_local_2: '<strong>Review immediately</strong>: inspect early candidates while analysis runs',
      comp_local_3: '<strong>4 audio layers and hover frames</strong>: gunshot, speech, music, and impact with 0.1s trim',
      comp_local_4: '<strong>Direct folder write</strong>: grant folder access once and save every clip to disk',
      features_title: 'Built for fast review of long gameplay sessions',
      feat1_title: 'Open huge recordings fast with zero uploads',
      feat1_desc: 'Chunked demuxing and WebCodecs decoding avoid loading multi-gigabyte files into RAM, keeping long sessions responsive.',
      feat2_title: 'Pinpoint combat spans without scrubbing hours of footage',
      feat2_desc: 'On-device audio inference detects gunshot frames, pads context, merges nearby bursts, and overlays 4 sound groups on one track.',
      feat3_title: 'Keep and exclude decisions survive threshold tuning',
      feat3_desc: 'Manual trims, keep toggles, and exclusions stay separate with 100-step undo and redo even after recomputing thresholds.',
      feat4_title: 'Export at source quality and keep saved files on cancel',
      feat4_desc: 'Exports MP4 or WebM at original resolution and frame rate. Cancelling mid-batch preserves every clip already written to disk.',
      cta_title: 'Ready to cut your next Apex recording?',
      cta_desc: 'No account, no installer, and no cloud upload. Start reviewing locally in your browser.',
      cta_button: 'Open local workspace',
      footer_disclaimer: 'Combat candidates are detected from game audio. Preview before exporting.',
      footer_workspace: 'Clipping Workspace',
      footer_lab: 'Model Lab',
      raster_meta_tagline: 'Detect gunfire locally · Precision trim · Direct disk export · Synced team review',
      raster_hero_hint: 'Hover to scatter pixels · Click to cycle',
      kpi_upload: 'Files stay on your machine · 0 bytes uploaded',
      kpi_codec: 'Chunked WebCodecs decode · Instant open',
      kpi_layers: 'Gunshot, speech, music & impact layers',
      kpi_disk: 'Grant folder once · Batch write straight to disk'
    }
  };

  function formatTime(sec) {
    const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const mins = Math.floor(clamped / 60);
    const rem = clamped % 60;
    return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
  }

  function updateHeaderScroll() {
    if (!els.header) return;
    els.header.classList.toggle('is-scrolled', window.scrollY > 8);
  }

  function syncMuteIcon() {
    if (!els.muteBtn || !els.video) return;
    els.muteBtn.dataset.muted = els.video.muted ? 'true' : 'false';
  }

  function syncModeUI() {
    const dict = I18N[state.lang];
    const custom = state.isCustomVideo;
    if (els.demoView) els.demoView.hidden = custom;
    if (els.customView) els.customView.hidden = !custom;
    if (els.auditionBtn) els.auditionBtn.hidden = custom;
    if (els.reelLegend) els.reelLegend.hidden = custom;
    if (els.reelTitle) els.reelTitle.textContent = custom ? dict.reel_title_custom : dict.reel_title;
    if (els.reelFilmstrip) els.reelFilmstrip.hidden = custom;
    if (els.reelCustomStrip) els.reelCustomStrip.hidden = !custom;
    if (els.reelCandidates) els.reelCandidates.hidden = custom;
    if (els.reelWaveform) els.reelWaveform.hidden = custom;
  }

  function buildReel() {
    if (!els.reelTrack) return;
    const vpWidth = els.reelViewport ? els.reelViewport.clientWidth : 1100;
    const totalWidth = state.isCustomVideo
      ? Math.max(vpWidth, 320)
      : Math.max(vpWidth + 320, Math.round(state.duration * 100));
    els.reelTrack.style.width = `${totalWidth}px`;

    if (!state.isCustomVideo && els.reelFilmstrip) {
      els.reelFilmstrip.style.backgroundSize = `${totalWidth}px 100%`;
    }

    els.reelRuler.innerHTML = '';
    const dur = Math.max(0.1, state.duration);
    const tickCount = Math.max(4, Math.min(10, Math.floor(totalWidth / 120)));
    const stepSec = dur / tickCount;
    for (let i = 0; i <= tickCount; i++) {
      const t = i === tickCount ? dur : i * stepSec;
      const tick = document.createElement('div');
      tick.className = 'reel-tick';
      tick.style.left = `${(t / dur) * 100}%`;
      if (i === tickCount) {
        tick.style.transform = 'translateX(calc(-100% - 6px))';
      }
      tick.textContent = formatTime(t);
      els.reelRuler.appendChild(tick);
    }

    els.reelCandidates.innerHTML = '';
    els.reelWaveform.innerHTML = '';
    if (state.isCustomVideo) return;

    state.clips.forEach((clip) => {
      const block = document.createElement('div');
      block.className = 'reel-candidate-block' + (clip.keep ? '' : ' is-excluded');
      block.dataset.clipId = String(clip.id);
      const leftPct = (clip.start / dur) * 100;
      const widthPct = Math.max(3, ((clip.end - clip.start) / dur) * 100);
      block.style.left = `${leftPct}%`;
      block.style.width = `${widthPct}%`;
      els.reelCandidates.appendChild(block);
    });

    const barCount = Math.max(64, Math.round(totalWidth / 9));
    for (let i = 0; i < barCount; i++) {
      const t = (i / barCount) * dur;
      const base = WAVE_PATTERN[i % WAVE_PATTERN.length];
      const inClip = state.clips.find((c) => t >= c.start && t <= c.end);
      const pct = inClip ? Math.min(96, Math.max(54, base + 22)) : Math.min(38, base);
      const bar = document.createElement('div');
      bar.className = 'reel-bar' + (inClip && pct >= 70 ? ' is-hot' : pct >= 42 ? ' is-mid' : '');
      bar.style.height = `${pct}%`;
      els.reelWaveform.appendChild(bar);
    }
  }

  async function extractCustomFilmstrip(url, duration) {
    const canvas = els.reelCustomStrip;
    if (!canvas || !Number.isFinite(duration) || duration <= 0) return;
    const rev = ++state.customFilmstripRev;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(320, els.reelViewport?.clientWidth || 1000);
    const height = 84;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#eceef2';
    ctx.fillRect(0, 0, width, height);

    const frameCount = Math.max(4, Math.min(10, Math.round(width / 120)));
    const tileW = width / frameCount;

    const probe = document.createElement('video');
    probe.muted = true;
    probe.playsInline = true;
    probe.preload = 'auto';
    probe.src = url;

    try {
      await new Promise((resolve, reject) => {
        probe.addEventListener('loadeddata', resolve, { once: true });
        probe.addEventListener('error', reject, { once: true });
      });
      for (let i = 0; i < frameCount; i++) {
        if (rev !== state.customFilmstripRev || !state.isCustomVideo) return;
        const target = Math.min(Math.max(0, duration - 0.04), ((i + 0.5) / frameCount) * duration);
        await new Promise((resolve) => {
          const done = () => resolve();
          probe.addEventListener('seeked', done, { once: true });
          probe.currentTime = target;
          setTimeout(done, 450);
        });
        if (rev !== state.customFilmstripRev || !state.isCustomVideo) return;
        ctx.drawImage(probe, i * tileW, 0, tileW, height);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(i * tileW, 0);
        ctx.lineTo(i * tileW, height);
        ctx.stroke();
      }
    } catch {
      // Leave clean neutral scrub surface if browser codec cannot seek offscreen probe
    } finally {
      probe.removeAttribute('src');
      probe.load();
    }
  }

  function renderClipsList() {
    if (!els.clipsList) return;
    const dict = I18N[state.lang];
    els.clipsList.innerHTML = '';
    if (els.clipCount) {
      const keepCount = state.clips.filter((c) => c.keep).length;
      els.clipCount.textContent = dict.keep_count
        .replace('{keep}', String(keepCount))
        .replace('{total}', String(state.clips.length));
    }

    state.clips.forEach((clip) => {
      const item = document.createElement('div');
      item.className = 'hud-clip-item';
      item.dataset.clipId = String(clip.id);

      const meta = document.createElement('div');
      meta.className = 'hud-clip-meta';

      const title = document.createElement('span');
      title.className = 'hud-clip-title';
      title.textContent = `#0${clip.id} · ${formatTime(clip.start)} - ${formatTime(clip.end)}`;

      const sub = document.createElement('span');
      sub.className = 'hud-clip-sub';
      sub.textContent = state.lang === 'zh' ? clip.labelZh : clip.labelEn;

      meta.appendChild(title);
      meta.appendChild(sub);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'hud-clip-tag ' + (clip.keep ? 'hud-clip-tag--keep' : 'hud-clip-tag--skip');
      toggleBtn.textContent = clip.keep ? dict.hud_keep : dict.hud_skip;
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clip.keep = !clip.keep;
        renderClipsList();
        buildReel();
      });

      item.appendChild(meta);
      item.appendChild(toggleBtn);
      item.addEventListener('click', () => {
        state.auditionEnd = null;
        seekTo(clip.start + 0.05);
      });
      els.clipsList.appendChild(item);
    });
  }

  function seekTo(sec) {
    const target = Math.max(0, Math.min(Math.max(0, state.duration - 0.05), sec));
    state.currentTime = target;
    if (els.video && els.video.readyState >= 1) {
      els.video.currentTime = target;
    }
  }

  function loadVideoSrc(url, name, isCustom) {
    if (state.objectUrl && state.objectUrl !== url) {
      URL.revokeObjectURL(state.objectUrl);
      state.objectUrl = null;
    }
    if (isCustom) {
      state.objectUrl = url;
    }
    state.isCustomVideo = isCustom;
    state.auditionEnd = null;
    state.customFilmstripRev++;
    syncModeUI();

    els.video.src = url;
    if (els.filename) els.filename.textContent = name;
    if (isCustom && els.customFilename) els.customFilename.textContent = name;

    els.video.addEventListener('loadedmetadata', function onMeta() {
      els.video.removeEventListener('loadedmetadata', onMeta);
      if (Number.isFinite(els.video.duration) && els.video.duration > 0) {
        state.duration = els.video.duration;
      }
      if (isCustom) {
        if (els.customDuration) els.customDuration.textContent = `${formatTime(state.duration)} (${state.duration.toFixed(1)}s)`;
        if (els.customResolution) {
          els.customResolution.textContent = els.video.videoWidth && els.video.videoHeight
            ? `${els.video.videoWidth} × ${els.video.videoHeight}`
            : '--';
        }
        buildReel();
        extractCustomFilmstrip(url, state.duration);
      } else {
        state.clips = BUILTIN_CLIPS.map((c) => ({ ...c }));
        renderClipsList();
        buildReel();
      }
      if (state.playing) {
        els.video.play().catch(() => {});
      }
    });
  }

  function tick(ts) {
    const dt = Math.min(0.1, (ts - state.lastFrameTs) / 1000);
    state.lastFrameTs = ts;

    if (els.video && els.video.readyState >= 2) {
      state.currentTime = els.video.currentTime;
      if (Number.isFinite(els.video.duration) && els.video.duration > 0) {
        state.duration = els.video.duration;
      }
      if (!state.isCustomVideo && state.auditionEnd !== null && state.currentTime >= state.auditionEnd) {
        state.auditionEnd = null;
        els.video.pause();
        state.playing = false;
        if (els.playBtn) els.playBtn.textContent = '▶';
      }
    } else if (state.playing) {
      state.currentTime = (state.currentTime + dt) % Math.max(0.1, state.duration);
    }

    if (els.timecode) {
      els.timecode.textContent = `${formatTime(state.currentTime)} / ${formatTime(state.duration)}`;
    }

    if (els.reelViewport && els.reelTrack) {
      const vpWidth = els.reelViewport.clientWidth;
      const trackWidth = Math.max(vpWidth, els.reelTrack.clientWidth || vpWidth);
      const frac = state.duration > 0 ? Math.max(0, Math.min(1, state.currentTime / state.duration)) : 0;
      const px = frac * trackWidth;
      const minTranslate = vpWidth - trackWidth;
      const translateX = Math.max(minTranslate, Math.min(0, vpWidth * 0.5 - px));
      const headPx = px + translateX;
      els.reelTrack.style.transform = `translate3d(${translateX.toFixed(1)}px, 0, 0)`;
      const playheadEl = els.reelViewport.querySelector('.game-reel-playhead');
      if (playheadEl) {
        playheadEl.style.left = `${headPx.toFixed(1)}px`;
      }
    }

    if (!state.isCustomVideo) {
      const activeClip = state.clips.find((c) => state.currentTime >= c.start && state.currentTime <= c.end);
      document.querySelectorAll('.hud-clip-item').forEach((el) => {
        const isPlaying = activeClip && Number(el.dataset.clipId) === activeClip.id;
        el.classList.toggle('is-playing', Boolean(isPlaying));
      });
      document.querySelectorAll('.reel-candidate-block').forEach((el) => {
        const isActive = activeClip && Number(el.dataset.clipId) === activeClip.id;
        el.classList.toggle('is-active', Boolean(isActive));
      });
    }

    requestAnimationFrame(tick);
  }

  function scrubFromClientX(clientX) {
    if (!els.reelViewport || !els.reelTrack) return;
    const rect = els.reelViewport.getBoundingClientRect();
    const vpWidth = els.reelViewport.clientWidth;
    const trackWidth = Math.max(vpWidth, els.reelTrack.clientWidth || vpWidth);
    const currentPx = (state.currentTime / Math.max(0.1, state.duration)) * trackWidth;
    const minTranslate = vpWidth - trackWidth;
    const translateX = Math.max(minTranslate, Math.min(0, vpWidth * 0.5 - currentPx));
    const localX = clientX - rect.left;
    const targetPx = Math.max(0, Math.min(trackWidth, localX - translateX));
    state.auditionEnd = null;
    seekTo((targetPx / trackWidth) * state.duration);
  }

  function bindEvents() {
    window.addEventListener('scroll', updateHeaderScroll, { passive: true });
    window.addEventListener('resize', () => buildReel());

    if (els.playBtn) {
      els.playBtn.addEventListener('click', () => {
        state.auditionEnd = null;
        state.playing = !state.playing;
        els.playBtn.textContent = state.playing ? '❚❚' : '▶';
        if (els.video) {
          if (state.playing) els.video.play().catch(() => {});
          else els.video.pause();
        }
      });
    }

    if (els.muteBtn && els.video) {
      els.muteBtn.addEventListener('click', () => {
        els.video.muted = !els.video.muted;
        syncMuteIcon();
      });
    }

    if (els.auditionBtn) {
      els.auditionBtn.addEventListener('click', () => {
        if (state.isCustomVideo) return;
        const active = state.clips.find((c) => state.currentTime >= c.start && state.currentTime <= c.end) || state.clips[0];
        if (!active) return;
        state.auditionEnd = active.end;
        seekTo(active.start);
        state.playing = true;
        if (els.playBtn) els.playBtn.textContent = '❚❚';
        if (els.video) els.video.play().catch(() => {});
      });
    }

    if (els.reelViewport) {
      els.reelViewport.addEventListener('pointerdown', (e) => {
        state.isDraggingReel = true;
        scrubFromClientX(e.clientX);
      });
      window.addEventListener('pointermove', (e) => {
        if (state.isDraggingReel) scrubFromClientX(e.clientX);
      });
      window.addEventListener('pointerup', () => {
        state.isDraggingReel = false;
      });
    }

    if (els.loadVideoBtn && els.fileInput) {
      els.loadVideoBtn.addEventListener('click', () => els.fileInput.click());
      els.fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) {
          loadVideoSrc(URL.createObjectURL(file), file.name, true);
        }
      });
    }

    if (els.resetDemoBtn) {
      els.resetDemoBtn.addEventListener('click', () => {
        if (els.fileInput) els.fileInput.value = '';
        loadVideoSrc('demo-apex-clip.mp4', 'demo-apex-clip.mp4', false);
      });
    }

    if (els.viewport) {
      els.viewport.addEventListener('dragover', (e) => {
        e.preventDefault();
        els.viewport.classList.add('is-dragover');
      });
      els.viewport.addEventListener('dragleave', () => {
        els.viewport.classList.remove('is-dragover');
      });
      els.viewport.addEventListener('drop', (e) => {
        e.preventDefault();
        els.viewport.classList.remove('is-dragover');
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) {
          loadVideoSrc(URL.createObjectURL(file), file.name, true);
        }
      });
    }

    if (els.walkSteps && els.walkVideo) {
      const activateStep = (step) => {
        els.walkSteps.forEach((s) => s.classList.remove('is-active'));
        step.classList.add('is-active');
        const sec = Number(step.dataset.seek || 0);
        els.walkVideo.currentTime = sec;
        els.walkVideo.play().catch(() => {});
      };
      els.walkSteps.forEach((step) => {
        step.addEventListener('click', () => activateStep(step));
        step.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activateStep(step);
          }
        });
      });
    }

    if (els.langToggle) {
      els.langToggle.addEventListener('click', () => {
        applyLang(state.lang === 'zh' ? 'en' : 'zh');
      });
    }
  }

  function applyLang(lang) {
    state.lang = lang;
    const dict = I18N[lang];
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    });
    document.querySelectorAll('[data-i18n-html]').forEach((el) => {
      const key = el.getAttribute('data-i18n-html');
      if (dict[key]) el.innerHTML = dict[key];
    });
    if (els.langToggle) {
      els.langToggle.textContent = lang === 'zh' ? 'EN' : '中文';
    }
    syncModeUI();
    renderClipsList();
    window.dispatchEvent(new CustomEvent('landing-lang-change', { detail: { lang } }));
  }

  syncMuteIcon();
  syncModeUI();
  renderClipsList();
  buildReel();
  bindEvents();
  updateHeaderScroll();

  if (els.video) {
    if (els.video.readyState >= 1 && Number.isFinite(els.video.duration) && els.video.duration > 0) {
      state.duration = els.video.duration;
      buildReel();
    } else {
      els.video.addEventListener('loadedmetadata', () => {
        if (!state.isCustomVideo && Number.isFinite(els.video.duration) && els.video.duration > 0) {
          state.duration = els.video.duration;
          buildReel();
        }
      }, { once: true });
    }
  }

  requestAnimationFrame(tick);
})();
