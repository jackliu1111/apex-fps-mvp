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

  const WORKFLOW_STEPS = {
    zh: {
      clip: [
        { idx: '01', title: '拖入整局原盘', desc: '支持几十 GB 录像，边扫边出候选。' },
        { idx: '02', title: '看声波调切点', desc: '枪声峰值一目了然，按 I / O 微调起止。' },
        { idx: '03', title: '直写硬盘或进房', desc: '批量保存到本地目录，或传进复盘房。' }
      ],
      room: [
        { idx: '01', title: '发链接拉队友', desc: '最多 6 人同房，只发你选中的片段。' },
        { idx: '02', title: '全员同步慢放', desc: '0.25×–2× 变速，← / → 逐帧对齐。' },
        { idx: '03', title: '激光笔与画笔', desc: '按 P 标走位，按 B 暂停帧双人画线。' }
      ]
    },
    en: {
      clip: [
        { idx: '01', title: 'Drop full matches', desc: 'Handles multi-GB captures, candidates appear live.' },
        { idx: '02', title: 'Trim on waveforms', desc: 'Gunfire peaks stand out; fine-tune with I / O.' },
        { idx: '03', title: 'Save or share clips', desc: 'Batch-write to a folder or hand off to a room.' }
      ],
      room: [
        { idx: '01', title: 'Invite up to 6', desc: 'Share a room link with only the clips you pick.' },
        { idx: '02', title: 'Synced slow-motion', desc: '0.25×–2× playback plus ← / → frame stepping.' },
        { idx: '03', title: 'Laser & pause brush', desc: 'Press P for laser trail, B to draw on paused frames.' }
      ]
    }
  };

  const HELPER_RELEASES_URL = 'https://github.com/jackliu1111/apex-fps-mvp/releases';
  const HELPER_VERSION = '0.7.2';

  function resolveHelperDownload(platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform) {
    const mac = /^mac/i.test(platform || '');
    const file = mac ? 'Apex-Local-Helper-macOS-arm64.zip' : 'Apex-Local-Helper-Windows-x64.exe';
    return {
      mac,
      url: `${HELPER_RELEASES_URL}/download/local-helper-v${HELPER_VERSION}/${file}`,
    };
  }

  const I18N = {
    zh: {
      page_title: 'Apex Local Cut · 本地枪声选片与联机复盘',
      nav_home: '主页',
      nav_clip: '本地选片',
      nav_room: '联机复盘',
      nav_lab: '模型实验室',
      nav_cta: '打开工作区',
      hero_meta_right: '本地选片 · 联机复盘',
      hero_title: '本地识别枪声秒剪，<br>与队友同帧画笔复盘。',
      hero_desc: '整局原盘留在本机，精选片段按需发给队友。',
      hero_primary_cta: '进入本地选片工作区 →',
      create_room: '创建复盘房',
      join_room_short: '凭口令加入 ↗',
      join_room_btn: '凭口令加入',
      download_helper_short: '下载桌面助手 ↗',
      download_helper_title_mac: `下载桌面助手 Mac 版（Apple 芯片 · v${HELPER_VERSION}）`,
      download_helper_title_win: `下载桌面助手 Windows 版（x64 · v${HELPER_VERSION}）`,
      hero_scroll_cue: '↓ 实机演示',
      sec01_tag: '01 / 实机演示',
      sec01_meta: '14 秒 Apex 实机片段',
      tab_clip_title: '本地枪声选片',
      tab_clip_badge: '本机 0 上传',
      tab_room_title: '多人联机复盘',
      tab_room_badge: '6 人同帧',
      stage_bar_clip: '01 / 本地枪声选片 · 波形与候选',
      stage_bar_room: '02 / 多人联机复盘 · 慢放与画笔',
      stage_flag_clip: '本地选片 · 0 上传',
      stage_flag_custom: '本地录像预览',
      stage_flag_room_play: '1.0× 全员同步',
      stage_flag_room_slow: '0.5× 慢放拆解',
      stage_flag_room_draw: '暂停帧双人画笔',
      stage_flag_room_laser: '激光笔已开启 · 在画面滑动',
      drop_veil: '松开以预览你的本地录像',
      hud_audition_btn: '试听当前候选',
      hero_try_local: '预览本地录像',
      room_scene_play: '1× 同步',
      room_scene_slow: '0.5× 慢放',
      room_scene_draw: '暂停画笔',
      room_laser_off: '激光笔: 关',
      room_laser_on: '激光笔: 开（滑动画线）',
      room_tag_a: '小林 · 标注掩体',
      room_tag_b: '小北 · 拉枪路线',
      room_tl_title: '全员同步进度轴（开激光笔后在画面滑出轨迹）',
      room_tl_meta: '3/3 成员就绪 · P2P',
      room_aside_title: '房间同步状态',
      room_online_badge: '3 / 6 在线',
      room_m1_name: '小林（房主）',
      room_m1_state: '本地原片',
      room_m2_name: '小北',
      room_m2_state: '就绪 · P2P',
      room_m3_name: '阿哲',
      room_m3_state: '就绪 · 中转',
      room_aside_cta: '创建复盘房 →',
      room_log_play: '全员同步播放 1.0×',
      room_log_slow: '同步 0.5× 慢放 · 支持 ← / → 逐帧',
      room_log_draw: '暂停帧画笔（{frame}）· 双人实时标注',
      room_log_laser: '激光笔就绪：在画面移动显示衰减光轨',
      room_log_step: '逐帧步进：{frame}（{dir}）',
      hud_clips_title: '示例枪声候选',
      hud_drop_hint: '点击候选跳看，或直接拖入本地 MP4 / MKV / MOV 快速预览。',
      hud_open_full: '打开本地选片工作区 →',
      custom_preview_title: '本地录像预览',
      custom_reset_demo: '恢复样本',
      custom_fact_file: '文件',
      custom_fact_duration: '时长',
      custom_fact_resolution: '画面规格',
      custom_preview_note: '此处仅做本机播放预览，进入工作区即可自动标出交火片段并导出。',
      custom_open_workspace: '去工作区分析这段录像 →',
      reel_title: '关键帧与枪声波形（拖或点时间轴寻道）',
      reel_title_custom: '本地录像抽样帧时间轴',
      layer_gunshot: '枪声峰值',
      layer_select: '候选选区',
      layer_wave: '音频波形',
      hud_keep: '保留',
      hud_skip: '排除',
      keep_count: '{keep} / {total} 保留',
      sec02_tag: '02 / 工作流',
      sec02_meta: '选片留本机 · 复盘按需分享',
      wf_title: '选片和复盘分开跑，<br>想分享哪段再发给队友。',
      wf_lead: '整局大文件始终留在本机，点一下「传至复盘房」才把选中片段发进房间。',
      pipe1_title: '本地枪声选片',
      pipe1_desc: '整局录像全程离线，自动标出交火片段。',
      pipe2_tag: '02 · 手动发送',
      pipe2_title: '点「传至复盘房」',
      pipe2_desc: '只发你选中的片段，绝不自动上传整盘。',
      pipe3_title: '多人同帧复盘',
      pipe3_desc: '最多 6 人原画慢放，画笔激光笔实时同步。',
      pipe4_title: '离房自动清理',
      pipe4_desc: '复盘结束或空闲 6 小时自动清空，不留存。',
      spec1_label: '整局原盘不上传',
      spec2_label: '枪声语音四层声波',
      spec3_label: '最多 6 人同帧复盘',
      spec4_label: '支持限速不卡游戏',
      ledger_clip_title: '本地枪声选片',
      ledger_room_title: '多人联机复盘',
      lc1_title: '大文件边扫边看',
      lc1_desc: '几十 GB 录像秒开，出第一段就能审。',
      lc2_title: '自动标出交火段',
      lc2_desc: '声波聚类枪声，I / O 微调支持百步撤销。',
      lc3_title: '原画批量直写目录',
      lc3_desc: '一次选好文件夹自动保存，不弹下载框。',
      lr1_title: '原画同步慢放逐帧',
      lr1_desc: '0.25×–2× 同频播放，告别糊画质共享。',
      lr2_title: '激光笔与暂停画笔',
      lr2_desc: '按 P 划轨迹，按 B 暂停画掩体和枪线。',
      lr3_title: '直连限速自动清理',
      lr3_desc: '可限上传不抢带宽，离房或 6 小时清空。',
      sec03_tag: '03 / 操作实录',
      sec03_meta: '38 秒完整流程',
      walk_title: '从拖入整局录像，<br>到成片直写硬盘。',
      walk_sub: '38 秒真实工作区录屏，从扫盘、调切点到批量落盘一气呵成。',
      walk_bar_title: '操作实录 // 38S',
      wstep1_title: '拖入录像，边扫边出候选',
      wstep1_desc: '支持多场排队，不用等整片扫完。',
      wstep2_title: '聚焦声波，微调前后切点',
      wstep2_desc: '按 I / O 精调，Shift+Space 试听。',
      wstep3_title: '批量直写目录或传复盘房',
      wstep3_desc: '原画直接落盘，也能一键发给队友。',
      sec04_tag: '04 / 对比',
      sec04_meta: '本机 vs 云端',
      cmp_h_dim: '维度',
      cmp_h_cloud: '云端剪辑站',
      cmp_h_local: 'Apex Local Cut',
      cmp1_dim: '上传等待',
      cmp1_cloud: '几十 GB 录像上传动辄几十分钟',
      cmp1_local: '0 字节上传，本机几秒开扫',
      cmp2_dim: '排队限制',
      cmp2_cloud: '受免费时长和服务器队列限制',
      cmp2_local: '本机不排队，边扫边审候选',
      cmp3_dim: '切点微调',
      cmp3_cloud: '黑盒自动切，容易掐头去尾',
      cmp3_local: '四层声波可视，0.1 秒精调',
      cmp4_dim: '批量保存',
      cmp4_cloud: '十几个片段要逐个点下载',
      cmp4_local: '一次授权直写，支持传复盘房',
      closing_title: '选片留在本机，<br>复盘拉上队友。',
      footer_disclaimer: '基于游戏音频自动标出交火候选，导出前请预览确认。',
      footer_workspace: '本地选片工作区',
      footer_lab: '模型实验室'
    },
    en: {
      page_title: 'Apex Local Cut · Local Gunshot Clipping & Team Review',
      nav_home: 'Home',
      nav_clip: 'Local Clip',
      nav_room: 'Review Room',
      nav_lab: 'Model Lab',
      nav_cta: 'Open Workspace',
      hero_meta_right: 'Local Clip · Team Review',
      hero_title: 'Find gunfire locally,<br>review frame by frame.',
      hero_desc: 'Full matches stay on your disk. Share only the clips you pick.',
      hero_primary_cta: 'Open Local Workspace →',
      create_room: 'Create Room',
      join_room_short: 'Join by Code ↗',
      join_room_btn: 'Join by Code',
      download_helper_short: 'Download Desktop Helper ↗',
      download_helper_title_mac: `Download Desktop Helper for Mac (Apple silicon · v${HELPER_VERSION})`,
      download_helper_title_win: `Download Desktop Helper for Windows (x64 · v${HELPER_VERSION})`,
      hero_scroll_cue: '↓ Live Demo',
      sec01_tag: '01 / Live Demo',
      sec01_meta: '14s Apex gameplay sample',
      tab_clip_title: 'Local Gunshot Clipping',
      tab_clip_badge: '0 Upload',
      tab_room_title: 'Synced Review Room',
      tab_room_badge: 'Up to 6P',
      stage_bar_clip: '01 / Local Clipping · Waveform & Candidates',
      stage_bar_room: '02 / Review Room · Slow-Mo & Brush',
      stage_flag_clip: 'LOCAL CLIP · 0 UPLOAD',
      stage_flag_custom: 'LOCAL VIDEO PREVIEW',
      stage_flag_room_play: '1.0× SYNCED PLAY',
      stage_flag_room_slow: '0.5× SLOW-MO',
      stage_flag_room_draw: 'PAUSED FRAME BRUSH',
      stage_flag_room_laser: 'LASER ARMED · MOVE OVER VIDEO',
      drop_veil: 'Drop to preview your local recording',
      hud_audition_btn: 'Audition clip',
      hero_try_local: 'Preview local video',
      room_scene_play: '1× Sync',
      room_scene_slow: '0.5× Slow',
      room_scene_draw: 'Pause Brush',
      room_laser_off: 'Laser: Off',
      room_laser_on: 'Laser: On (move to draw)',
      room_tag_a: 'Lin · Cover mark',
      room_tag_b: 'Bei · Aim line',
      room_tl_title: 'Synced timeline (enable laser to draw fading trails)',
      room_tl_meta: '3/3 ready · P2P',
      room_aside_title: 'Room Sync Status',
      room_online_badge: '3 / 6 Online',
      room_m1_name: 'Lin (Host)',
      room_m1_state: 'Local source',
      room_m2_name: 'Bei',
      room_m2_state: 'Ready · P2P',
      room_m3_name: 'Zhe',
      room_m3_state: 'Ready · Relay',
      room_aside_cta: 'Create Review Room →',
      room_log_play: 'Synced playback at 1.0×',
      room_log_slow: 'Synced 0.5× slow-mo · ← / → frame step',
      room_log_draw: 'Paused brush ({frame}) · Dual annotations',
      room_log_laser: 'Laser ready: glide cursor over video',
      room_log_step: 'Frame step: {frame} ({dir})',
      hud_clips_title: 'Sample Gunshot Candidates',
      hud_drop_hint: 'Click a candidate to seek, or drop any local MP4 / MKV / MOV to preview.',
      hud_open_full: 'Open Local Workspace →',
      custom_preview_title: 'Local Video Preview',
      custom_reset_demo: 'Restore sample',
      custom_fact_file: 'File',
      custom_fact_duration: 'Duration',
      custom_fact_resolution: 'Resolution',
      custom_preview_note: 'Local playback preview only. Open the workspace to detect gunfire spans and export.',
      custom_open_workspace: 'Analyze in Workspace →',
      reel_title: 'Keyframes & gunshot waveform (click or drag)',
      reel_title_custom: 'Local video sampled frame strip',
      layer_gunshot: 'Gunshot peak',
      layer_select: 'Candidate',
      layer_wave: 'Waveform',
      hud_keep: 'Keep',
      hud_skip: 'Skip',
      keep_count: '{keep} / {total} kept',
      sec02_tag: '02 / Workflow',
      sec02_meta: 'Clip locally · Share on demand',
      wf_title: 'Clip and review stay separate.<br>Share only what you choose.',
      wf_lead: 'Full captures never leave your drive until you send chosen clips to a review room.',
      pipe1_title: 'Local Gunshot Clipping',
      pipe1_desc: 'Runs offline to mark gunfire spans automatically.',
      pipe2_tag: '02 · Manual Send',
      pipe2_title: 'Send to Review Room',
      pipe2_desc: 'Transfers only selected clips, never raw matches.',
      pipe3_title: 'Synced Team Review',
      pipe3_desc: 'Up to 6 players with slow-mo, laser, and brush.',
      pipe4_title: 'Auto-Clean on Exit',
      pipe4_desc: 'Clears on exit or after 6h idle. Nothing stored.',
      spec1_label: 'Zero raw match uploads',
      spec2_label: '4-layer audio timeline',
      spec3_label: 'Up to 6 players in sync',
      spec4_label: 'Upload cap protects ping',
      ledger_clip_title: 'Local Gunshot Clipping',
      ledger_room_title: 'Synced Review Room',
      lc1_title: 'Review while scanning',
      lc1_desc: 'Open multi-GB captures fast; inspect early spans live.',
      lc2_title: 'Auto-marked firefights',
      lc2_desc: 'Audio-clustered shots with I/O trim and 100-step undo.',
      lc3_title: 'Direct folder write',
      lc3_desc: 'Grant a folder once and batch-save original quality.',
      lr1_title: 'Original-quality slow-mo',
      lr1_desc: '0.25×–2× synced speed—no blurry screen shares.',
      lr2_title: 'Laser & pause brush',
      lr2_desc: 'Press P for laser, B to draw cover and angles.',
      lr3_title: 'Capped P2P & auto-purge',
      lr3_desc: 'Limit upload bandwidth; rooms clear after 6h idle.',
      sec03_tag: '03 / Walkthrough',
      sec03_meta: '38s real session',
      walk_title: 'From raw match drop<br>to clips saved on disk.',
      walk_sub: '38-second real workspace recording from scan and trim to folder export.',
      walk_bar_title: 'Walkthrough // 38S',
      wstep1_title: 'Drop matches, review live',
      wstep1_desc: 'Queue multiple files without waiting for full scans.',
      wstep2_title: 'Zoom waveform & trim',
      wstep2_desc: 'Use I / O to tighten cuts and Shift+Space to audition.',
      wstep3_title: 'Batch write or send to room',
      wstep3_desc: 'Save straight to disk or hand off clips to teammates.',
      sec04_tag: '04 / Compare',
      sec04_meta: 'Local vs Cloud',
      cmp_h_dim: 'Area',
      cmp_h_cloud: 'Cloud Clippers',
      cmp_h_local: 'Apex Local Cut',
      cmp1_dim: 'Upload wait',
      cmp1_cloud: 'Multi-GB uploads take tens of minutes',
      cmp1_local: '0 bytes uploaded, starts in seconds',
      cmp2_dim: 'Queues & limits',
      cmp2_cloud: 'Free-tier caps and server queues',
      cmp2_local: 'Local compute, review while scanning',
      cmp3_dim: 'Cut control',
      cmp3_cloud: 'Black-box cuts clip too early or late',
      cmp3_local: '4-layer audio view, 0.1s precision trim',
      cmp4_dim: 'Batch saving',
      cmp4_cloud: 'Save dozens of clips one by one',
      cmp4_local: 'One folder grant, or send to a room',
      closing_title: 'Cut on your machine.<br>Review with your squad.',
      footer_disclaimer: 'Firefight candidates are detected from game audio. Preview before exporting.',
      footer_workspace: 'Clipping Workspace',
      footer_lab: 'Model Lab'
    }
  };

  const state = {
    lang: 'zh',
    stageMode: 'clip',
    roomScene: 'draw',
    laserOn: false,
    laserTrail: [],
    duration: 14.12,
    currentTime: 0,
    playing: true,
    isCustomVideo: false,
    auditionEnd: null,
    objectUrl: null,
    isDraggingReel: false,
    isDraggingRoomReel: false,
    lastFrameTs: performance.now(),
    clips: BUILTIN_CLIPS.map((c) => ({ ...c })),
    customFilmstripRev: 0
  };

  const els = {
    header: document.getElementById('site-header'),
    scrollCue: document.getElementById('scroll-to-stage'),
    previewSection: document.getElementById('preview'),
    stageTabs: document.querySelectorAll('[data-stage-mode]'),
    stageBarTitle: document.getElementById('stage-bar-title'),
    stageBarClock: document.getElementById('stage-bar-clock'),
    stageFlag: document.getElementById('stage-flag'),
    workflowStrip: document.getElementById('stage-workflow-strip'),
    video: document.getElementById('hud-video'),
    viewport: document.getElementById('hud-viewport'),
    laserCanvas: document.getElementById('room-laser-canvas'),
    dockClip: document.getElementById('dock-clip'),
    dockRoom: document.getElementById('dock-room'),
    tlClip: document.getElementById('tl-clip'),
    tlRoom: document.getElementById('tl-room'),
    asideClip: document.getElementById('aside-clip'),
    asideRoom: document.getElementById('aside-room'),
    filename: document.getElementById('hud-filename'),
    playBtn: document.getElementById('hud-play-btn'),
    muteBtn: document.getElementById('hud-mute-btn'),
    auditionBtn: document.getElementById('hud-audition-btn'),
    timecode: document.getElementById('hud-timecode'),
    roomSceneBtns: document.querySelectorAll('[data-room-scene]'),
    roomLaserBtn: document.getElementById('room-laser-btn'),
    roomStepBack: document.getElementById('room-step-back'),
    roomStepFwd: document.getElementById('room-step-fwd'),
    roomFrameCode: document.getElementById('room-frame-code'),
    roomStatusLog: document.getElementById('room-status-log'),
    roomReelViewport: document.getElementById('room-reel-viewport'),
    roomPlayhead: document.getElementById('room-playhead'),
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
    downloadHelper: document.getElementById('landing-download-helper'),
    langToggle: document.getElementById('lang-toggle'),
    walkVideo: document.getElementById('walkthrough-video'),
    walkClock: document.getElementById('walk-clock'),
    walkSteps: document.querySelectorAll('.walk-step')
  };

  const laserCtx = els.laserCanvas ? els.laserCanvas.getContext('2d') : null;

  function formatTime(sec) {
    const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const mins = Math.floor(clamped / 60);
    const rem = clamped % 60;
    return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
  }

  function formatWalkClock(sec) {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function formatFrame(sec) {
    return `F-${String(Math.floor(Math.max(0, sec) * 60)).padStart(4, '0')}`;
  }

  function updateHeaderScroll() {
    if (!els.header) return;
    els.header.classList.toggle('is-scrolled', window.scrollY > 8);
  }

  function syncMuteIcon() {
    if (!els.muteBtn || !els.video) return;
    els.muteBtn.dataset.muted = els.video.muted ? 'true' : 'false';
  }

  function syncLaserSize() {
    if (!els.laserCanvas || !els.viewport) return;
    const rect = els.viewport.getBoundingClientRect();
    els.laserCanvas.width = Math.max(320, Math.round(rect.width));
    els.laserCanvas.height = Math.max(180, Math.round(rect.height));
  }

  function renderWorkflowStrip() {
    if (!els.workflowStrip) return;
    const steps = WORKFLOW_STEPS[state.lang][state.stageMode];
    els.workflowStrip.replaceChildren();
    steps.forEach((step) => {
      const cell = document.createElement('div');
      cell.className = 'workflow-cell';

      const idx = document.createElement('span');
      idx.className = 'workflow-idx mono';
      idx.textContent = step.idx;

      const title = document.createElement('strong');
      title.className = 'workflow-title';
      title.textContent = step.title;

      const desc = document.createElement('span');
      desc.className = 'workflow-desc';
      desc.textContent = step.desc;

      cell.append(idx, title, desc);
      els.workflowStrip.appendChild(cell);
    });
  }

  function syncClipCustomUI() {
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
    if (state.stageMode === 'clip' && els.stageFlag) {
      els.stageFlag.textContent = custom ? dict.stage_flag_custom : dict.stage_flag_clip;
    }
  }

  function setLaser(on) {
    const dict = I18N[state.lang];
    state.laserOn = Boolean(on);
    if (state.laserOn) syncLaserSize();
    if (els.laserCanvas) els.laserCanvas.classList.toggle('is-armed', state.laserOn);
    if (els.roomLaserBtn) {
      els.roomLaserBtn.classList.toggle('is-active', state.laserOn);
      els.roomLaserBtn.textContent = state.laserOn ? dict.room_laser_on : dict.room_laser_off;
    }
    if (state.stageMode === 'room') {
      if (state.laserOn) {
        if (els.stageFlag) els.stageFlag.textContent = dict.stage_flag_room_laser;
        if (els.roomStatusLog) els.roomStatusLog.textContent = dict.room_log_laser;
      } else {
        setRoomScene(state.roomScene, false);
      }
    }
  }

  function setRoomScene(scene, shouldSeek = true) {
    const dict = I18N[state.lang];
    const valid = scene === 'play' || scene === 'slow' || scene === 'draw' ? scene : 'draw';
    state.roomScene = valid;

    els.roomSceneBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.roomScene === valid);
    });

    if (els.viewport) {
      els.viewport.classList.toggle('is-drawing', state.stageMode === 'room' && valid === 'draw');
    }
    if (state.stageMode !== 'room') return;

    if (valid === 'play') {
      if (els.video) {
        els.video.playbackRate = 1;
        els.video.play().catch(() => {});
      }
      state.playing = true;
      if (els.stageFlag) els.stageFlag.textContent = dict.stage_flag_room_play;
      if (els.roomStatusLog) els.roomStatusLog.textContent = dict.room_log_play;
    } else if (valid === 'slow') {
      if (els.video) {
        els.video.playbackRate = 0.5;
        if (shouldSeek && (state.currentTime < 5 || state.currentTime > 9.5)) {
          seekTo(Math.min(5.4, state.duration * 0.38));
        }
        els.video.play().catch(() => {});
      }
      state.playing = true;
      if (els.stageFlag) els.stageFlag.textContent = dict.stage_flag_room_slow;
      if (els.roomStatusLog) els.roomStatusLog.textContent = dict.room_log_slow;
    } else {
      const target = Math.min(6.2, Math.max(0.5, state.duration * 0.44));
      if (els.video) {
        els.video.playbackRate = 1;
        if (shouldSeek) seekTo(target);
        els.video.pause();
      }
      state.playing = false;
      const frame = formatFrame(shouldSeek ? target : state.currentTime);
      if (els.stageFlag) els.stageFlag.textContent = dict.stage_flag_room_draw;
      if (els.roomStatusLog) {
        els.roomStatusLog.textContent = dict.room_log_draw.replace('{frame}', frame);
      }
    }
  }

  function stepRoomFrame(delta) {
    const dict = I18N[state.lang];
    const dir = delta >= 0 ? 1 : -1;
    if (els.video) els.video.pause();
    state.playing = false;
    const nextT = Math.max(0, Math.min(state.duration, state.currentTime + dir / 60));
    seekTo(nextT);
    const frame = formatFrame(nextT);
    if (els.roomStatusLog) {
      els.roomStatusLog.textContent = dict.room_log_step
        .replace('{frame}', frame)
        .replace('{dir}', dir > 0 ? '+1f' : '-1f');
    }
  }

  function setStageMode(mode) {
    const dict = I18N[state.lang];
    const next = mode === 'room' ? 'room' : 'clip';
    state.stageMode = next;
    const isClip = next === 'clip';

    els.stageTabs.forEach((tab) => {
      const active = tab.dataset.stageMode === next;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });

    if (els.dockClip) els.dockClip.hidden = !isClip;
    if (els.tlClip) els.tlClip.hidden = !isClip;
    if (els.asideClip) els.asideClip.hidden = !isClip;
    if (els.dockRoom) els.dockRoom.hidden = isClip;
    if (els.tlRoom) els.tlRoom.hidden = isClip;
    if (els.asideRoom) els.asideRoom.hidden = isClip;

    if (els.stageBarTitle) {
      els.stageBarTitle.textContent = isClip ? dict.stage_bar_clip : dict.stage_bar_room;
    }

    if (isClip) {
      if (els.viewport) els.viewport.classList.remove('is-drawing');
      setLaser(false);
      if (els.video) {
        els.video.playbackRate = 1;
        els.video.play().catch(() => {});
      }
      state.playing = true;
      if (els.playBtn) els.playBtn.textContent = '❚❚';
      syncClipCustomUI();
      buildReel();
    } else {
      setRoomScene(state.roomScene, true);
      if (state.laserOn) setLaser(true);
    }

    renderWorkflowStrip();
  }

  function buildReel() {
    if (!els.reelTrack) return;
    const vpWidth = els.reelViewport ? els.reelViewport.clientWidth : 960;
    const totalWidth = state.isCustomVideo
      ? Math.max(vpWidth, 320)
      : Math.max(vpWidth + 280, Math.round(state.duration * 96));
    els.reelTrack.style.width = `${totalWidth}px`;

    if (!state.isCustomVideo && els.reelFilmstrip) {
      els.reelFilmstrip.style.backgroundSize = `${totalWidth}px 100%`;
    }

    els.reelRuler.replaceChildren();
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

    els.reelCandidates.replaceChildren();
    els.reelWaveform.replaceChildren();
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
    const width = Math.max(320, els.reelViewport?.clientWidth || 960);
    const height = 74;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#141417';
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
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(i * tileW, 0);
        ctx.lineTo(i * tileW, height);
        ctx.stroke();
      }
    } catch {
      // Keep neutral dark surface if codec cannot seek offscreen probe
    } finally {
      probe.removeAttribute('src');
      probe.load();
    }
  }

  function renderClipsList() {
    if (!els.clipsList) return;
    const dict = I18N[state.lang];
    els.clipsList.replaceChildren();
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
      title.textContent = `#0${clip.id} · ${state.lang === 'zh' ? clip.labelZh : clip.labelEn}`;

      const sub = document.createElement('span');
      sub.className = 'hud-clip-sub mono';
      sub.textContent = `${formatTime(clip.start)} – ${formatTime(clip.end)} · ${Math.round(clip.score * 100)}%`;

      meta.append(title, sub);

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

      item.append(meta, toggleBtn);
      item.addEventListener('click', () => {
        state.auditionEnd = null;
        seekTo(clip.start + 0.05);
        if (els.video && state.stageMode === 'clip') {
          els.video.play().catch(() => {});
          state.playing = true;
          if (els.playBtn) els.playBtn.textContent = '❚❚';
        }
      });
      els.clipsList.appendChild(item);
    });
  }

  function seekTo(sec) {
    const target = Math.max(0, Math.min(Math.max(0, state.duration - 0.05), Number(sec) || 0));
    state.currentTime = target;
    if (els.video && els.video.readyState >= 1) {
      els.video.currentTime = target;
    } else if (els.video) {
      els.video.addEventListener('loadedmetadata', () => {
        els.video.currentTime = target;
      }, { once: true });
    }
  }

  function loadVideoSrc(url, name, isCustom) {
    if (state.objectUrl && state.objectUrl !== url) {
      URL.revokeObjectURL(state.objectUrl);
      state.objectUrl = null;
    }
    if (isCustom) state.objectUrl = url;
    state.isCustomVideo = isCustom;
    state.auditionEnd = null;
    state.customFilmstripRev++;
    if (state.stageMode !== 'clip') setStageMode('clip');
    syncClipCustomUI();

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
      if (state.stageMode === 'clip' && !state.isCustomVideo && state.auditionEnd !== null && state.currentTime >= state.auditionEnd) {
        state.auditionEnd = null;
        els.video.pause();
        state.playing = false;
        if (els.playBtn) els.playBtn.textContent = '▶';
      }
    } else if (state.playing) {
      state.currentTime = (state.currentTime + dt) % Math.max(0.1, state.duration);
    }

    const clockStr = `${formatTime(state.currentTime)} / ${formatTime(state.duration)}`;
    if (els.timecode) els.timecode.textContent = clockStr;
    if (els.stageBarClock) els.stageBarClock.textContent = clockStr;
    if (els.roomFrameCode) els.roomFrameCode.textContent = formatFrame(state.currentTime);

    const frac = state.duration > 0 ? Math.max(0, Math.min(1, state.currentTime / state.duration)) : 0;

    if (els.roomPlayhead) {
      els.roomPlayhead.style.left = `${(frac * 100).toFixed(2)}%`;
    }

    if (state.stageMode === 'clip' && els.reelViewport && els.reelTrack) {
      const vpWidth = els.reelViewport.clientWidth;
      const trackWidth = Math.max(vpWidth, els.reelTrack.clientWidth || vpWidth);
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

    if (state.stageMode === 'clip' && !state.isCustomVideo) {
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

    if (laserCtx && els.laserCanvas) {
      laserCtx.clearRect(0, 0, els.laserCanvas.width, els.laserCanvas.height);
      const now = performance.now();
      state.laserTrail = state.laserTrail.filter((pt) => now - pt.t < 520);
      if (state.laserTrail.length > 1) {
        for (let i = 1; i < state.laserTrail.length; i++) {
          const a = state.laserTrail[i - 1];
          const b = state.laserTrail[i];
          const age = 1 - (now - b.t) / 520;
          laserCtx.strokeStyle = `rgba(243, 172, 240, ${age.toFixed(2)})`;
          laserCtx.lineWidth = Math.max(2, 6.5 * age);
          laserCtx.lineCap = 'round';
          laserCtx.beginPath();
          laserCtx.moveTo(a.x, a.y);
          laserCtx.lineTo(b.x, b.y);
          laserCtx.stroke();
        }
      }
    }

    requestAnimationFrame(tick);
  }

  function scrubClipFromClientX(clientX) {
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

  function scrubRoomFromClientX(clientX) {
    if (!els.roomReelViewport) return;
    const rect = els.roomReelViewport.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    seekTo(frac * state.duration);
  }

  function syncWalkClock() {
    if (!els.walkVideo) return;
    const t = els.walkVideo.currentTime || 0;
    const dur = Number.isFinite(els.walkVideo.duration) && els.walkVideo.duration > 0 ? els.walkVideo.duration : 38;
    if (els.walkClock) els.walkClock.textContent = `${formatWalkClock(t)} / ${formatWalkClock(dur)}`;
    if (!els.walkSteps.length) return;
    let activeStep = els.walkSteps[0];
    els.walkSteps.forEach((step) => {
      const sec = Number(step.dataset.seek || 0);
      if (t >= sec - 0.5) activeStep = step;
    });
    els.walkSteps.forEach((s) => s.classList.toggle('is-active', s === activeStep));
  }

  function bindEvents() {
    window.addEventListener('scroll', updateHeaderScroll, { passive: true });
    window.addEventListener('resize', () => {
      buildReel();
      syncLaserSize();
    });

    if (els.scrollCue && els.previewSection) {
      els.scrollCue.addEventListener('click', (e) => {
        e.preventDefault();
        const reduced = !document.documentElement.classList.contains('motion-on');
        els.previewSection.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      });
    }

    els.stageTabs.forEach((tab) => {
      tab.addEventListener('click', () => setStageMode(tab.dataset.stageMode));
    });

    els.roomSceneBtns.forEach((btn) => {
      btn.addEventListener('click', () => setRoomScene(btn.dataset.roomScene, true));
    });

    if (els.roomLaserBtn) {
      els.roomLaserBtn.addEventListener('click', () => setLaser(!state.laserOn));
    }
    if (els.roomStepBack) {
      els.roomStepBack.addEventListener('click', () => stepRoomFrame(-1));
    }
    if (els.roomStepFwd) {
      els.roomStepFwd.addEventListener('click', () => stepRoomFrame(1));
    }

    if (els.laserCanvas) {
      els.laserCanvas.addEventListener('pointermove', (e) => {
        if (!state.laserOn) return;
        const rect = els.laserCanvas.getBoundingClientRect();
        state.laserTrail.push({
          x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * els.laserCanvas.width,
          y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * els.laserCanvas.height,
          t: performance.now()
        });
        if (state.laserTrail.length > 36) state.laserTrail.shift();
      });
    }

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
        scrubClipFromClientX(e.clientX);
      });
      els.reelViewport.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          seekTo(state.currentTime - 0.5);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          seekTo(state.currentTime + 0.5);
        }
      });
    }

    if (els.roomReelViewport) {
      els.roomReelViewport.addEventListener('pointerdown', (e) => {
        state.isDraggingRoomReel = true;
        scrubRoomFromClientX(e.clientX);
      });
      els.roomReelViewport.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepRoomFrame(-1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          stepRoomFrame(1);
        }
      });
    }

    window.addEventListener('pointermove', (e) => {
      if (state.isDraggingReel) scrubClipFromClientX(e.clientX);
      if (state.isDraggingRoomReel) scrubRoomFromClientX(e.clientX);
    });
    window.addEventListener('pointerup', () => {
      state.isDraggingReel = false;
      state.isDraggingRoomReel = false;
    });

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
        if (state.stageMode !== 'clip') return;
        e.preventDefault();
        els.viewport.classList.add('is-dragover');
      });
      els.viewport.addEventListener('dragleave', () => {
        els.viewport.classList.remove('is-dragover');
      });
      els.viewport.addEventListener('drop', (e) => {
        if (state.stageMode !== 'clip') return;
        e.preventDefault();
        els.viewport.classList.remove('is-dragover');
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) {
          loadVideoSrc(URL.createObjectURL(file), file.name, true);
        }
      });
    }

    if (els.walkSteps.length && els.walkVideo) {
      const activateStep = (step) => {
        els.walkSteps.forEach((s) => s.classList.remove('is-active'));
        step.classList.add('is-active');
        const sec = Number(step.dataset.seek || 0);
        if (els.walkVideo.readyState >= 1) {
          els.walkVideo.currentTime = sec;
          els.walkVideo.play().catch(() => {});
        } else {
          els.walkVideo.addEventListener('loadedmetadata', () => {
            els.walkVideo.currentTime = sec;
            els.walkVideo.play().catch(() => {});
          }, { once: true });
          els.walkVideo.load();
        }
        if (els.walkClock) els.walkClock.textContent = `${formatWalkClock(sec)} / 00:38`;
      };
      els.walkSteps.forEach((step) => {
        step.addEventListener('click', () => activateStep(step));
      });
      els.walkVideo.addEventListener('timeupdate', syncWalkClock);
      els.walkVideo.addEventListener('loadedmetadata', syncWalkClock);
    }

    if (els.langToggle) {
      els.langToggle.addEventListener('click', () => {
        applyLang(state.lang === 'zh' ? 'en' : 'zh');
      });
    }
  }

  function syncHelperDownloadLink() {
    if (!els.downloadHelper) return;
    const dict = I18N[state.lang];
    const { mac, url } = resolveHelperDownload();
    els.downloadHelper.href = url;
    els.downloadHelper.title = mac ? dict.download_helper_title_mac : dict.download_helper_title_win;
  }

  function applyLang(lang) {
    state.lang = lang === 'en' ? 'en' : 'zh';
    const dict = I18N[state.lang];
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    });
    document.querySelectorAll('[data-i18n-html]').forEach((el) => {
      const key = el.getAttribute('data-i18n-html');
      if (dict[key]) el.innerHTML = dict[key];
    });
    if (els.langToggle) {
      els.langToggle.textContent = state.lang === 'zh' ? 'EN' : '中文';
    }
    if (els.stageBarTitle) {
      els.stageBarTitle.textContent = state.stageMode === 'clip' ? dict.stage_bar_clip : dict.stage_bar_room;
    }
    if (els.roomLaserBtn) {
      els.roomLaserBtn.textContent = state.laserOn ? dict.room_laser_on : dict.room_laser_off;
    }
    if (state.stageMode === 'room') {
      setRoomScene(state.roomScene, false);
    } else {
      syncClipCustomUI();
    }
    renderClipsList();
    renderWorkflowStrip();
    syncHelperDownloadLink();
    window.dispatchEvent(new CustomEvent('landing-lang-change', { detail: { lang: state.lang } }));
  }

  syncMuteIcon();
  syncLaserSize();
  syncClipCustomUI();
  renderClipsList();
  renderWorkflowStrip();
  syncHelperDownloadLink();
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
