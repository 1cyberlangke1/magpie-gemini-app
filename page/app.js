// 输入：Magpie 插件页面桥接（_magpie/bridge.js）与本机按需 SSE 流；输出：配置与 LRU 缓存可视化双视图。
// 预期：仅在「缓存」Tab 且页面可见时建立 SSE，切回「配置」或离开页面立即断开，保持零轮询与零后台开销。
(async () => {
  const TOOL_NAMES = [
    'ask_gemini',
    'gemini_search',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
    'gemini_youtube',
  ];
  const MODELS = [
    'auto',
    'gemini-auto',
    'gemini-neon',
    'gemini-carbon',
    'gemini-helium',
    'gemini-helium-low',
    'gemini-flash-lite',
  ];
  const ACCOUNT_PALETTE = ['#2563eb', '#d97706', '#059669', '#db2777', '#0891b2', '#7c3aed', '#64748b'];

  const WORDS = {
    zh: {
      title: 'Gemini App',
      viewTabsLabel: '视图',
      presetsLabel: '预设',
      tabConfig: '配置',
      tabPrivacy: '隐私',
      tabCache: '缓存',
      modelHeading: '默认模型',
      modelLabel: '向 Gemini 提问',
      modelLabels: {
        auto: '自动',
        'gemini-auto': 'Gemini Auto',
        'gemini-neon': 'Gemini Neon · 256K',
        'gemini-carbon': 'Gemini Carbon · 256K',
        'gemini-helium': 'Gemini Helium · 256K',
        'gemini-helium-low': 'Gemini Helium Low · 128K',
        'gemini-flash-lite': 'Gemini Flash Lite · 128K',
      },
      toolsHeading: '工具',
      toolLabels: {
        ask_gemini: '向 Gemini 提问',
        gemini_search: 'Google 搜索',
        gemini_generate_image: '生成图片',
        gemini_generate_music: '生成音乐',
        gemini_generate_video: '生成视频',
        gemini_youtube: '分析 YouTube 视频',
      },
      toolDescs: {
        ask_gemini: '通用问答，支持图片与 PDF',
        gemini_search: '联网搜索并返回来源引用',
        gemini_generate_image: '文生图与参考图编辑',
        gemini_generate_music: '支持歌词、风格与封面',
        gemini_generate_video: '支持参考图与宽高比',
        gemini_youtube: '总结与问答公开视频内容',
      },
      behaviorHeading: '高级',
      acceptTermsLabel: '自动接受服务条款',
      acceptTermsDesc: '登录完成时自动确认 Gemini 服务条款',
      streamThoughtsLabel: '流式输出思考过程',
      streamThoughtsDesc: '默认开启；实时返回推理过程（reasoning_content），降低首字等待时间',
      prefixCacheLabel: '多轮前缀缓存',
      prefixCacheDesc: '复用多轮对话前缀，仅发送新增内容以节省额度',
      prefixCacheMaxLabel: 'LRU 容量上限',
      prefixCacheMaxDesc: '超出上限时优先淘汰最久未命中的会话句柄（16–4096）',
      maxTurnsEnabledLabel: '单会话轮数上限踢出',
      maxTurnsEnabledDesc: '默认开启；单会话达到设定轮数后立即踢出缓存，避免过长会话退化',
      maxTurnsLabel: '单会话最大轮数',
      maxTurnsDesc: '单条缓存会话最多复用多少轮后踢出（1–512，默认 72）',
      autoDeleteIdleLabel: '闲置自动删除会话',
      autoDeleteIdleDesc: '默认关闭；开启后，超过超时未命中或达到轮数上限淘汰的会话会自动从 Google 删除',
      autoDeleteIdleHoursLabel: '闲置删除超时（小时）',
      autoDeleteIdleHoursDesc: '连续未命中超过此小时数后自动淘汰并删除（1–720 小时，默认 48）',
      pagePortLabel: '缓存页端口',
      pagePortDesc: '本机缓存实时视图服务端口（1024–65535），端口冲突时可修改',
      save: '保存',
      saving: '正在保存…',
      saved: '已保存',
      savedRestartPending: '已保存；宿主已按 Magpie 机制暂停，发起新对话或切换页面重开后恢复实时缓存',
      portChecking: (p) => `已保存，正在连接新端口 ${p}…`,
      portConflict: (p) => `端口 ${p} 暂未就绪或已被其他程序占用，发起新对话或重开本页后若仍无法连接请更换端口`,
      saveFailed: '保存失败',
      loadFailed: '无法读取设置',
      cacheHeading: 'LRU 队列',
      statHits: '命中',
      statSeeds: '新建',
      statFallbacks: '回退',
      statSaved: '节省流量',
      flowMru: '最热',
      flowLru: '最冷',
      cacheEmpty: '暂无活跃缓存句柄',
      badgeLive: '在线',
      badgeDisabled: '关闭',
      badgeOffline: '断线',
      badgeUnavailable: '未就绪',
      detailClose: '收起',
      detailAccount: '账号',
      detailPartition: '模型 / 分区',
      detailConvId: '会话句柄',
      detailTurns: '续接轮次',
      detailCreated: '创建时间',
      detailLastUsed: '最近命中',
      detailKey: '前缀哈希',
      copy: '复制',
      copied: '已复制',
      justNow: '刚刚',
      secondsAgo: (n) => `${n} 秒前`,
      minutesAgo: (n) => `${n} 分钟前`,
      hoursAgo: (n) => `${n} 小时前`,
      daysAgo: (n) => `${n} 天前`,
      rankLabel: (rank, total) => `#${rank} · 队列位置 ${rank} / ${total}`,
      turnsUnit: (n) => `${n} 轮`,
      privacyHeading: '账号隐私',
      privacyCount: (n) => `${n} 个账号`,
      privacyRefresh: '刷新',
      privacyMaskHide: '隐藏账号',
      privacyMaskShow: '显示账号',
      privacyMaskOneShow: '显示此账号',
      privacyMaskOneHide: '隐藏此账号',
      privacyMemoryLabel: 'Gemini 记忆',
      privacyMemoryDesc: '账号级个性化上下文记忆；建议关闭以配合请求级隔离',
      privacyHistoryLabel: 'Gemini 历史记录',
      privacyHistoryDesc: '显式模型（Neon / Carbon / Helium）与 YouTube 分析要求开启；建议保持开启并设置自动删除',
      privacyAutoDeleteCopy: '复制活动记录链接',
      privacyAutoDeleteCopied: '已复制活动记录链接，请粘贴到浏览器打开',
      privacyOn: '已开启',
      privacyOff: '已关闭',
      privacyUnknown: '未知',
      privacyUnavailable: '本地服务暂未连接，请确认插件已启动或点击右上角刷新',
      privacyNoAccounts: '暂未检测到已登录的 Google 账号；若已在 Magpie 登录，请刷新一次用量或发起对话后再点刷新',
      privacyTurnOff: '关闭',
      privacyTurnOn: '开启',
      privacyCancel: '取消',
      privacyConfirmOk: '确认',
      privacyLoading: '正在读取账号隐私状态…',
      privacyUpdating: '正在更新 Google 账号设置…',
      privacyUpdated: '已更新并验证',
      privacyFailed: (code) => `操作失败（${code}）`,
      privacyConfirmMemoryOff: (acct) => `确认关闭 ${acct} 的 Gemini 记忆功能？`,
      privacyConfirmMemoryOn: (acct) => `确认开启 ${acct} 的 Gemini 记忆功能？`,
      privacyConfirmHistoryOff: (acct) => `警告：关闭 ${acct} 的 Gemini 历史记录会导致 Neon / Carbon / Helium 与 YouTube 分析失败，确认关闭？`,
      privacyConfirmHistoryOn: (acct) => `确认开启 ${acct} 的 Gemini 历史记录？`,
      privacyClearAllLabel: '全部 Gemini 会话',
      privacyClearAllDesc: '拉取当前账号在 Google 服务端的所有会话标题，确认后一键永久清空',
      privacyClearAllBtn: '清空全部会话',
      clearModalTitle: '清空全部会话',
      clearModalClose: '关闭',
      clearModalLoading: '正在拉取当前账号的所有会话标题…',
      clearModalEmpty: '当前账号没有可删除的会话',
      clearModalCount: (n, truncated) => (truncated ? `共拉取到 ${n} 条会话（已达单次上限）` : `共 ${n} 条会话`),
      clearModalUntitled: '无标题会话',
      clearModalWarn: '此操作不可撤销，将永久删除以上全部会话（正在活跃续接中的缓存会话会自动跳过）。',
      clearModalConfirm: (n) => `确认删除全部 (${n})`,
      clearModalDeleting: '正在永久删除全部会话…',
      clearModalDone: (deleted, failed, skipped) => `已删除 ${deleted} 条会话（失败 ${failed}，跳过活跃 ${skipped}）`,
      clearModalTosRequired: '该账号尚未接受 Gemini 服务条款，请开启「自动接受服务条款」或在 Gemini App 中同意条款后重试',
    },
    en: {
      title: 'Gemini App',
      viewTabsLabel: 'View',
      presetsLabel: 'Presets',
      tabConfig: 'Settings',
      tabPrivacy: 'Privacy',
      tabCache: 'Cache',
      modelHeading: 'Default model',
      modelLabel: 'Ask Gemini',
      modelLabels: {
        auto: 'Auto',
        'gemini-auto': 'Gemini Auto',
        'gemini-neon': 'Gemini Neon · 256K',
        'gemini-carbon': 'Gemini Carbon · 256K',
        'gemini-helium': 'Gemini Helium · 256K',
        'gemini-helium-low': 'Gemini Helium Low · 128K',
        'gemini-flash-lite': 'Gemini Flash Lite · 128K',
      },
      toolsHeading: 'Tools',
      toolLabels: {
        ask_gemini: 'Ask Gemini',
        gemini_search: 'Google Search',
        gemini_generate_image: 'Generate image',
        gemini_generate_music: 'Generate music',
        gemini_generate_video: 'Generate video',
        gemini_youtube: 'Analyze YouTube video',
      },
      toolDescs: {
        ask_gemini: 'General Q&A with images and PDFs',
        gemini_search: 'Web search with source citations',
        gemini_generate_image: 'Text-to-image and reference editing',
        gemini_generate_music: 'Lyrics, style, and cover art',
        gemini_generate_video: 'Reference images and aspect ratio',
        gemini_youtube: 'Summarize and ask about public videos',
      },
      behaviorHeading: 'Advanced',
      acceptTermsLabel: 'Accept Terms of Service',
      acceptTermsDesc: 'Automatically accept Gemini terms after sign-in',
      streamThoughtsLabel: 'Stream thinking process',
      streamThoughtsDesc: 'Default on; streams reasoning_content as it arrives to reduce time-to-first-token',
      prefixCacheLabel: 'Prefix cache',
      prefixCacheDesc: 'Reuse multi-turn prefixes and send only new content',
      prefixCacheMaxLabel: 'LRU capacity',
      prefixCacheMaxDesc: 'Least recently used handles are evicted first when full (16–4096)',
      maxTurnsEnabledLabel: 'Evict after max turns',
      maxTurnsEnabledDesc: 'Default on; immediately retires cached conversations after reaching the turn cap',
      maxTurnsLabel: 'Max turns per conversation',
      maxTurnsDesc: 'Maximum turns before retiring a cached conversation (1–512, default 72)',
      autoDeleteIdleLabel: 'Auto-delete idle conversations',
      autoDeleteIdleDesc: 'Default off; when enabled, deletes conversations from Google after the idle timeout or max-turn retirement',
      autoDeleteIdleHoursLabel: 'Idle delete timeout (hours)',
      autoDeleteIdleHoursDesc: 'Retire and delete after this many hours without a cache hit (1–720, default 48)',
      pagePortLabel: 'Cache page port',
      pagePortDesc: 'Local port for the live cache view (1024–65535); change if occupied',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      savedRestartPending: 'Saved; host paused by Magpie until the next chat request or page reopen',
      portChecking: (p) => `Saved, connecting to port ${p}…`,
      portConflict: (p) => `Port ${p} is not ready or already in use; if it stays unreachable after reopening, choose another port`,
      saveFailed: 'Save failed',
      loadFailed: 'Unable to load settings',
      cacheHeading: 'LRU queue',
      statHits: 'Hits',
      statSeeds: 'Seeds',
      statFallbacks: 'Fallbacks',
      statSaved: 'Saved',
      flowMru: 'Hottest',
      flowLru: 'Coldest',
      cacheEmpty: 'No active cached handles',
      badgeLive: 'Online',
      badgeDisabled: 'Disabled',
      badgeOffline: 'Offline',
      badgeUnavailable: 'Unavailable',
      detailClose: 'Close',
      detailAccount: 'Account',
      detailPartition: 'Model / partition',
      detailConvId: 'Handle ID',
      detailTurns: 'Turns',
      detailCreated: 'Created',
      detailLastUsed: 'Last hit',
      detailKey: 'Prefix hash',
      copy: 'Copy',
      copied: 'Copied',
      justNow: 'just now',
      secondsAgo: (n) => `${n}s ago`,
      minutesAgo: (n) => `${n}m ago`,
      hoursAgo: (n) => `${n}h ago`,
      daysAgo: (n) => `${n}d ago`,
      rankLabel: (rank, total) => `#${rank} · slot ${rank} / ${total}`,
      turnsUnit: (n) => String(n),
      privacyHeading: 'Account privacy',
      privacyCount: (n) => `${n} ${n === 1 ? 'account' : 'accounts'}`,
      privacyRefresh: 'Refresh',
      privacyMaskHide: 'Hide accounts',
      privacyMaskShow: 'Show accounts',
      privacyMaskOneShow: 'Show this account',
      privacyMaskOneHide: 'Hide this account',
      privacyMemoryLabel: 'Gemini Memory',
      privacyMemoryDesc: 'Account-level personal context memory; recommended OFF alongside per-request isolation',
      privacyHistoryLabel: 'Gemini History',
      privacyHistoryDesc: 'Required ON for explicit models (Neon / Carbon / Helium) and YouTube analysis; set auto-delete in Google Activity',
      privacyAutoDeleteCopy: 'Copy Activity URL',
      privacyAutoDeleteCopied: 'Copied Activity URL — paste in your browser',
      privacyOn: 'On',
      privacyOff: 'Off',
      privacyUnknown: 'Unknown',
      privacyUnavailable: 'Local service is not connected yet. Ensure the plugin is active or click Refresh.',
      privacyNoAccounts: 'No signed-in Google accounts detected yet. Refresh usage or start a chat in Magpie, then click Refresh.',
      privacyTurnOff: 'Turn off',
      privacyTurnOn: 'Turn on',
      privacyCancel: 'Cancel',
      privacyConfirmOk: 'Confirm',
      privacyLoading: 'Checking account privacy status…',
      privacyUpdating: 'Updating Google account preference…',
      privacyUpdated: 'Updated and verified',
      privacyFailed: (code) => `Failed (${code})`,
      privacyConfirmMemoryOff: (acct) => `Turn off Gemini Memory for ${acct}?`,
      privacyConfirmMemoryOn: (acct) => `Turn on Gemini Memory for ${acct}?`,
      privacyConfirmHistoryOff: (acct) => `Warning: turning off Gemini History for ${acct} breaks Neon, Carbon, Helium, and YouTube analysis. Continue?`,
      privacyConfirmHistoryOn: (acct) => `Turn on Gemini History for ${acct}?`,
      privacyClearAllLabel: 'All Gemini conversations',
      privacyClearAllDesc: 'List all conversations saved on Google for this account and permanently clear them',
      privacyClearAllBtn: 'Clear all',
      clearModalTitle: 'Clear all conversations',
      clearModalClose: 'Close',
      clearModalLoading: 'Loading all conversation titles for this account…',
      clearModalEmpty: 'No conversations found for this account',
      clearModalCount: (n, truncated) => (truncated ? `Loaded ${n} conversations (page limit reached)` : `${n} conversations`),
      clearModalUntitled: 'Untitled conversation',
      clearModalWarn: 'This cannot be undone and permanently deletes all conversations listed above (active leased sessions are skipped).',
      clearModalConfirm: (n) => `Delete all (${n})`,
      clearModalDeleting: 'Deleting all conversations…',
      clearModalDone: (deleted, failed, skipped) => `Deleted ${deleted} conversations (failed ${failed}, skipped active ${skipped})`,
      clearModalTosRequired: 'This account has not accepted Gemini Terms of Service yet. Enable Accept Terms of Service or accept in Gemini App and retry.',
    },
  };

  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  const setChecked = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(value);
  };
  const isChecked = (id) => {
    const el = document.getElementById(id);
    return Boolean(el && el.checked);
  };

  const DEFAULT_PAGE_PORT = 9178;
  const isLocalPageServer =
    location.hostname === '127.0.0.1' &&
    location.protocol === 'http:' &&
    (location.pathname === '/' || location.pathname === '/index.html');

  let lang = 'zh';
  let hostMaskEmails = null;
  const readHostMaskFlag = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const key of ['maskEmails', 'hideAccounts', 'hide_accounts', 'maskAccounts', 'privacyMask']) {
      if (typeof obj[key] === 'boolean') return obj[key];
    }
    return null;
  };
  try {
    const ready = await magpie.ready;
    const rawLang = String(ready?.lang || document.documentElement.lang || navigator.language || 'zh').toLowerCase();
    lang = rawLang.startsWith('zh') ? 'zh' : 'en';
    hostMaskEmails = readHostMaskFlag(ready) ?? readHostMaskFlag(magpie?.context);
  } catch {
    lang = String(navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  const words = WORDS[lang];
  const loadStoredMaskPref = () => {
    if (typeof hostMaskEmails === 'boolean') return hostMaskEmails;
    try {
      const stored = localStorage.getItem('magpie.maskEmails');
      if (stored === '0' || stored === 'false') return false;
      if (stored === '1' || stored === 'true') return true;
    } catch {
      // Ignore storage restrictions inside sandbox.
    }
    return true;
  };
  let maskEmails = loadStoredMaskPref();
  const accountMaskOverrides = new Map();
  const isAccountMasked = (accountId) =>
    (accountId && accountMaskOverrides.has(accountId) ? accountMaskOverrides.get(accountId) : maskEmails);
  const createEyeIcon = (masked) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = masked
      ? ['M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0']
      : [
          'M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49',
          'M14.084 14.158a3 3 0 0 1-4.242-4.242',
          'M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143',
          'm2 2 20 20',
        ];
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    if (masked) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', '12');
      c.setAttribute('cy', '12');
      c.setAttribute('r', '3');
      svg.append(c);
    }
    return svg;
  };

  const normalize = (raw) => {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const toolsRaw = src.tools && typeof src.tools === 'object' && !Array.isArray(src.tools) ? src.tools : {};
    const tools = {};
    for (const name of TOOL_NAMES) {
      tools[name] = typeof toolsRaw[name] === 'boolean' ? toolsRaw[name] : true;
    }
    const maxRaw = Number(src.prefixCacheMaxEntries);
    const prefixCacheMaxEntries = Number.isInteger(maxRaw) && maxRaw >= 16 && maxRaw <= 4096 ? maxRaw : 512;
    const maxTurnsRaw = Number(src.maxTurnsPerConversation);
    const maxTurnsPerConversation = Number.isInteger(maxTurnsRaw) && maxTurnsRaw >= 1 && maxTurnsRaw <= 512 ? maxTurnsRaw : 72;
    const idleHoursRaw = Number(src.autoDeleteIdleHours);
    const autoDeleteIdleHours = Number.isInteger(idleHoursRaw) && idleHoursRaw >= 1 && idleHoursRaw <= 720 ? idleHoursRaw : 48;
    const portRaw = Number(src.pagePort);
    const pagePort = Number.isInteger(portRaw) && portRaw >= 1024 && portRaw <= 65535 ? portRaw : DEFAULT_PAGE_PORT;
    const extra = {};
    if (Object.hasOwn(src, 'timeoutMs')) {
      const timeoutRaw = Number(src.timeoutMs);
      if (Number.isInteger(timeoutRaw) && timeoutRaw >= 10000 && timeoutRaw <= 600000) {
        extra.timeoutMs = timeoutRaw;
      }
    }
    return {
      defaultModel: MODELS.includes(src.defaultModel) ? src.defaultModel : 'auto',
      acceptTerms: typeof src.acceptTerms === 'boolean' ? src.acceptTerms : true,
      streamThoughts: typeof src.streamThoughts === 'boolean' ? src.streamThoughts : true,
      prefixCache: typeof src.prefixCache === 'boolean' ? src.prefixCache : true,
      prefixCacheMaxEntries,
      maxTurnsEnabled: typeof src.maxTurnsEnabled === 'boolean' ? src.maxTurnsEnabled : true,
      maxTurnsPerConversation,
      autoDeleteIdleEnabled: typeof src.autoDeleteIdleEnabled === 'boolean' ? src.autoDeleteIdleEnabled : false,
      autoDeleteIdleHours,
      pagePort,
      tools,
      ...extra,
    };
  };

  const statusEl = document.getElementById('status');
  const form = document.getElementById('settings-form');
  const saveButton = document.getElementById('save');
  const modelSelect = document.getElementById('default-model');
  const cacheMaxCombo = document.getElementById('prefix-cache-max-combo');
  const cacheMaxInput = document.getElementById('prefix-cache-max');
  const cacheMaxToggle = document.getElementById('prefix-cache-max-toggle');
  const cacheMaxMenu = document.getElementById('prefix-cache-max-menu');
  const maxTurnsEnabledInput = document.getElementById('max-turns-enabled');
  const maxTurnsRow = document.getElementById('max-turns-row');
  const maxTurnsInput = document.getElementById('max-turns');
  const autoDeleteIdleInput = document.getElementById('auto-delete-idle');
  const autoDeleteIdleHoursRow = document.getElementById('auto-delete-idle-hours-row');
  const autoDeleteIdleHoursInput = document.getElementById('auto-delete-idle-hours');
  const pagePortInput = document.getElementById('page-port');
  const toolsList = document.getElementById('tools-list');
  const viewTabs = document.getElementById('view-tabs');
  const tabConfig = document.getElementById('tab-config');
  const tabPrivacy = document.getElementById('tab-privacy');
  const tabCache = document.getElementById('tab-cache');
  const panelConfig = document.getElementById('panel-config');
  const panelPrivacy = document.getElementById('panel-privacy');
  const panelCache = document.getElementById('panel-cache');
  const lruViewport = document.getElementById('lru-viewport');
  const lruSpacer = document.getElementById('lru-spacer');
  const lruGrid = document.getElementById('lru-grid');
  const lruEmpty = document.getElementById('lru-empty');
  const lruLegend = document.getElementById('lru-legend');
  const lruDetail = document.getElementById('lru-detail');
  const detailDot = document.getElementById('detail-dot');
  const detailTitle = document.getElementById('detail-title');
  const detailList = document.getElementById('detail-list');
  const detailClose = document.getElementById('detail-close');
  const cacheBadge = document.getElementById('cache-live-badge');
  const cacheBarFill = document.getElementById('cache-bar-fill');

  document.title = words.title;
  viewTabs?.setAttribute('aria-label', words.viewTabsLabel);
  cacheMaxToggle?.setAttribute('aria-label', words.presetsLabel);
  setText('page-title', words.title);
  setText('tab-config', words.tabConfig);
  setText('tab-privacy', words.tabPrivacy);
  setText('tab-cache', words.tabCache);
  setText('model-heading', words.modelHeading);
  setText('model-label', words.modelLabel);
  setText('tools-heading', words.toolsHeading);
  setText('behavior-heading', words.behaviorHeading);
  setText('accept-terms-label', words.acceptTermsLabel);
  setText('accept-terms-desc', words.acceptTermsDesc);
  setText('stream-thoughts-label', words.streamThoughtsLabel);
  setText('stream-thoughts-desc', words.streamThoughtsDesc);
  setText('prefix-cache-label', words.prefixCacheLabel);
  setText('prefix-cache-desc', words.prefixCacheDesc);
  setText('prefix-cache-max-label', words.prefixCacheMaxLabel);
  setText('prefix-cache-max-desc', words.prefixCacheMaxDesc);
  setText('max-turns-enabled-label', words.maxTurnsEnabledLabel);
  setText('max-turns-enabled-desc', words.maxTurnsEnabledDesc);
  setText('max-turns-label', words.maxTurnsLabel);
  setText('max-turns-desc', words.maxTurnsDesc);
  setText('auto-delete-idle-label', words.autoDeleteIdleLabel);
  setText('auto-delete-idle-desc', words.autoDeleteIdleDesc);
  setText('auto-delete-idle-hours-label', words.autoDeleteIdleHoursLabel);
  setText('auto-delete-idle-hours-desc', words.autoDeleteIdleHoursDesc);
  setText('page-port-label', words.pagePortLabel);
  setText('page-port-desc', words.pagePortDesc);
  setText('privacy-heading', words.privacyHeading);
  setText('privacy-refresh', words.privacyRefresh);
  setText('privacy-autodelete-copy', words.privacyAutoDeleteCopy);
  setText('privacy-confirm-cancel', words.privacyCancel);
  setText('privacy-confirm-ok', words.privacyConfirmOk);
  setText('cache-heading', words.cacheHeading);
  setText('stat-hits-label', words.statHits);
  setText('stat-seeds-label', words.statSeeds);
  setText('stat-fallbacks-label', words.statFallbacks);
  setText('stat-saved-label', words.statSaved);
  setText('flow-mru', words.flowMru);
  setText('flow-lru', words.flowLru);
  setText('lru-empty', words.cacheEmpty);
  if (detailClose) detailClose.textContent = words.detailClose;
  if (saveButton) saveButton.textContent = words.save;

  if (modelSelect) {
    modelSelect.replaceChildren();
    for (const value of MODELS) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = words.modelLabels[value] || value;
      modelSelect.append(option);
    }
  }

  const syncComboSelected = () => {
    if (!cacheMaxMenu || !cacheMaxInput) return;
    const val = String(cacheMaxInput.value || '').trim();
    for (const opt of cacheMaxMenu.querySelectorAll('.combo-opt')) {
      const active = opt.dataset.value === val;
      opt.classList.toggle('on', active);
      opt.setAttribute('aria-selected', String(active));
    }
  };
  const setComboOpen = (open) => {
    if (!cacheMaxMenu || !cacheMaxToggle) return;
    cacheMaxMenu.hidden = !open;
    cacheMaxToggle.setAttribute('aria-expanded', String(open));
    if (open) syncComboSelected();
  };
  cacheMaxToggle?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setComboOpen(Boolean(cacheMaxMenu?.hidden));
  });
  cacheMaxMenu?.addEventListener('click', (ev) => {
    const opt = ev.target instanceof Element ? ev.target.closest('.combo-opt') : null;
    if (!opt || !cacheMaxInput) return;
    cacheMaxInput.value = opt.dataset.value || '512';
    syncComboSelected();
    setComboOpen(false);
    cacheMaxInput.focus();
  });
  cacheMaxInput?.addEventListener('input', syncComboSelected);
  cacheMaxInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' && cacheMaxMenu?.hidden) {
      ev.preventDefault();
      setComboOpen(true);
    } else if (ev.key === 'Escape' && !cacheMaxMenu?.hidden) {
      ev.preventDefault();
      setComboOpen(false);
    }
  });
  document.addEventListener('click', (ev) => {
    if (!cacheMaxMenu?.hidden && cacheMaxCombo && ev.target instanceof Node && !cacheMaxCombo.contains(ev.target)) {
      setComboOpen(false);
    }
  });

  if (toolsList) {
    toolsList.replaceChildren();
    for (const name of TOOL_NAMES) {
      const row = document.createElement('label');
      row.className = 'row switch-row tool-row';
      row.htmlFor = `tool-${name}`;
      const text = document.createElement('span');
      text.className = 'row-text';
      const label = document.createElement('span');
      label.className = 'tool-name';
      label.textContent = words.toolLabels[name] || name;
      const desc = document.createElement('span');
      desc.className = 'muted small';
      desc.textContent = words.toolDescs[name] || '';
      text.append(label, desc);
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.id = `tool-${name}`;
      input.name = `tool_${name}`;
      input.setAttribute('role', 'switch');
      row.append(text, input);
      toolsList.append(row);
    }
  }

  let currentSettings = normalize({});

  const apply = (settings) => {
    currentSettings = settings;
    if (modelSelect) modelSelect.value = settings.defaultModel;
    setChecked('accept-terms', settings.acceptTerms);
    setChecked('stream-thoughts', settings.streamThoughts);
    setChecked('prefix-cache', settings.prefixCache);
    if (cacheMaxInput) cacheMaxInput.value = String(settings.prefixCacheMaxEntries);
    setChecked('max-turns-enabled', settings.maxTurnsEnabled);
    if (maxTurnsInput) maxTurnsInput.value = String(settings.maxTurnsPerConversation);
    maxTurnsRow?.classList.toggle('is-dimmed', !settings.maxTurnsEnabled);
    setChecked('auto-delete-idle', settings.autoDeleteIdleEnabled);
    if (autoDeleteIdleHoursInput) autoDeleteIdleHoursInput.value = String(settings.autoDeleteIdleHours);
    autoDeleteIdleHoursRow?.classList.toggle('is-dimmed', !settings.autoDeleteIdleEnabled);
    if (pagePortInput) pagePortInput.value = String(settings.pagePort);
    syncComboSelected();
    for (const name of TOOL_NAMES) {
      setChecked(`tool-${name}`, settings.tools[name]);
    }
  };

  const collect = () => {
    const tools = {};
    for (const name of TOOL_NAMES) {
      tools[name] = isChecked(`tool-${name}`);
    }
    const parsedMax = cacheMaxInput ? Math.round(Number(cacheMaxInput.value)) : 512;
    const prefixCacheMaxEntries = Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.min(4096, Math.max(16, parsedMax))
      : 512;
    const parsedMaxTurns = maxTurnsInput ? Math.round(Number(maxTurnsInput.value)) : 72;
    const maxTurnsPerConversation = Number.isFinite(parsedMaxTurns) && parsedMaxTurns >= 1 && parsedMaxTurns <= 512
      ? parsedMaxTurns
      : 72;
    const parsedIdleHours = autoDeleteIdleHoursInput ? Math.round(Number(autoDeleteIdleHoursInput.value)) : 48;
    const autoDeleteIdleHours = Number.isFinite(parsedIdleHours) && parsedIdleHours >= 1 && parsedIdleHours <= 720
      ? parsedIdleHours
      : 48;
    const parsedPort = pagePortInput ? Math.round(Number(pagePortInput.value)) : DEFAULT_PAGE_PORT;
    const pagePort = Number.isFinite(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : DEFAULT_PAGE_PORT;
    const out = {
      defaultModel: modelSelect ? modelSelect.value : 'auto',
      acceptTerms: isChecked('accept-terms'),
      streamThoughts: isChecked('stream-thoughts'),
      prefixCache: isChecked('prefix-cache'),
      prefixCacheMaxEntries,
      maxTurnsEnabled: isChecked('max-turns-enabled'),
      maxTurnsPerConversation,
      autoDeleteIdleEnabled: isChecked('auto-delete-idle'),
      autoDeleteIdleHours,
      pagePort,
      tools,
    };
    if (Object.hasOwn(currentSettings, 'timeoutMs')) {
      out.timeoutMs = currentSettings.timeoutMs;
    }
    return out;
  };

  const showStatus = (message, kind) => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.classList.toggle('ok', kind === 'ok');
    statusEl.classList.toggle('bad', kind === 'bad');
  };

  try {
    const current = normalize(await magpie.options.get());
    apply(current);
  } catch (err) {
    showStatus(`${words.loadFailed}: ${String(err?.message || err)}`, 'bad');
  }

  const probePortHealth = async (port, attempts = 4, delayMs = 200) => {
    const url = `http://127.0.0.1:${port}/api/cache/health`;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok === true && data.plugin === 'magpie-gemini-app') return true;
        }
      } catch {
        // Host may be stopped (Magpie lazy-start) or restarting on the new port.
      }
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return false;
  };

  let saving = false;
  const handleSave = async (event) => {
    event?.preventDefault();
    if (saving) return;
    saving = true;
    if (saveButton) saveButton.disabled = true;
    showStatus(words.saving, '');
    try {
      const saved = normalize(await magpie.options.set(collect()));
      apply(saved);
      const activePort = Number(location.port) || 0;
      if (isLocalPageServer && !magpie?.service && activePort > 0) {
        resetCacheView(saved.prefixCacheMaxEntries);
        if (saved.pagePort !== activePort) {
          showStatus(words.portChecking(saved.pagePort), '');
          const reachable = await probePortHealth(saved.pagePort, 4, 200);
          if (reachable) {
            location.replace(`http://127.0.0.1:${saved.pagePort}/?tab=config`);
            return;
          }
          showStatus(words.portConflict(saved.pagePort), 'bad');
          return;
        }
        const reachable = await probePortHealth(activePort, 3, 150);
        showStatus(reachable ? words.saved : words.savedRestartPending, 'ok');
        return;
      }
      showStatus(words.saved, 'ok');
    } catch (err) {
      showStatus(`${words.saveFailed}: ${String(err?.message || err)}`, 'bad');
    } finally {
      saving = false;
      if (saveButton) saveButton.disabled = false;
    }
  };
  maxTurnsEnabledInput?.addEventListener('change', () => {
    maxTurnsRow?.classList.toggle('is-dimmed', !isChecked('max-turns-enabled'));
  });
  autoDeleteIdleInput?.addEventListener('change', () => {
    autoDeleteIdleHoursRow?.classList.toggle('is-dimmed', !isChecked('auto-delete-idle'));
  });
  saveButton?.addEventListener('click', handleSave);
  form?.addEventListener('submit', handleSave);

  // --- Cache Tab: Read-only LRU block visualizer with on-demand SSE ---
  let activeTab = 'config';
  let pageVisible = magpie?.visible !== false;
  let eventSource = null;
  let reconnectTimer = null;
  let selectedConvId = null;

  const accountColorMap = new Map();
  const colorForAccount = (accountId) => {
    if (!accountColorMap.has(accountId)) {
      accountColorMap.set(accountId, ACCOUNT_PALETTE[accountColorMap.size % ACCOUNT_PALETTE.length]);
    }
    return accountColorMap.get(accountId);
  };

  const shortAccount = (accountId) => {
    let s = String(accountId || '').trim();
    const idx = s.indexOf('#');
    if (idx >= 0) s = s.slice(idx + 1);
    if (s.startsWith('acct:')) s = s.slice(5);
    return s;
  };

  const displayAccount = (entry) => {
    const label = typeof entry?.accountLabel === 'string' ? entry.accountLabel.trim() : '';
    if (label) return label;
    return shortAccount(entry?.accountId);
  };

  const shortModel = (partition, convId) => {
    const s = String(partition || '').toLowerCase();
    if (s.includes('neon')) return 'neon';
    if (s.includes('carbon')) return 'carbon';
    if (s.includes('hydrogen')) return 'hydr';
    if (s.includes('flash-lite') || s.includes('lite')) return 'lite';
    if (s.includes('auto')) return 'auto';
    const id = String(convId || '').trim();
    if (id) return id.length > 8 ? id.slice(-8) : id;
    const tail = s.split(/[:/\s]/).filter(Boolean).pop() || 'chat';
    return tail.slice(0, 8);
  };

  const formatBytes = (bytes) => {
    const raw = Number(bytes);
    const n = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (n < 1024) return `${Math.floor(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const formatPrefixKey = (key) => {
    const s = String(key || '');
    if (!s) return '—';
    if (s.includes('…') || s.length <= 20) return s;
    return `${s.slice(0, 12)}…${s.slice(-6)}`;
  };

  const formatRelative = (ts) => {
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (diffSec < 10) return words.justNow;
    if (diffSec < 60) return words.secondsAgo(diffSec);
    if (diffSec < 3600) return words.minutesAgo(Math.floor(diffSec / 60));
    if (diffSec < 86400) return words.hoursAgo(Math.floor(diffSec / 3600));
    return words.daysAgo(Math.floor(diffSec / 86400));
  };

  const formatTimestamp = (ts) => {
    try {
      return `${new Date(ts).toLocaleString()} (${formatRelative(ts)})`;
    } catch {
      return String(ts);
    }
  };

  const setBadge = (text, kind) => {
    if (!cacheBadge) return;
    cacheBadge.textContent = text;
    cacheBadge.className = kind ? `badge ${kind}` : 'badge';
  };

  const detailRowSpecs = [
    { label: words.detailAccount, mono: false, copyable: false },
    { label: words.detailPartition, mono: true, copyable: false },
    { label: words.detailConvId, mono: true, copyable: true },
    { label: words.detailTurns, mono: false, copyable: false },
    { label: words.detailCreated, mono: false, copyable: false },
    { label: words.detailLastUsed, mono: false, copyable: false },
    { label: words.detailKey, mono: true, copyable: false },
  ];
  let detailValueEls = null;
  let detailCopyBtn = null;
  let detailCopyTimer = null;
  let detailCopyValue = '';
  let lastDetailConvId = null;

  const resetDetailCopyButton = () => {
    if (detailCopyTimer !== null) {
      clearTimeout(detailCopyTimer);
      detailCopyTimer = null;
    }
    if (detailCopyBtn) detailCopyBtn.textContent = words.copy;
  };

  const ensureDetailRows = () => {
    if (detailValueEls || !detailList) return;
    detailList.replaceChildren();
    detailValueEls = [];
    for (const spec of detailRowSpecs) {
      const dt = document.createElement('dt');
      dt.textContent = spec.label;
      const dd = document.createElement('dd');
      const span = document.createElement('span');
      if (spec.mono) span.className = 'mono';
      dd.append(span);
      if (spec.copyable) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost-btn copy-btn';
        btn.textContent = words.copy;
        btn.addEventListener('click', async () => {
          const val = detailCopyValue;
          if (!val) return;
          try {
            if (typeof magpie?.copy === 'function') await magpie.copy(val);
            else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(val);
            btn.textContent = words.copied;
            if (detailCopyTimer !== null) clearTimeout(detailCopyTimer);
            detailCopyTimer = setTimeout(() => {
              btn.textContent = words.copy;
              detailCopyTimer = null;
            }, 1400);
          } catch {
            // Ignore copy errors in restricted contexts.
          }
        });
        detailCopyBtn = btn;
        dd.append(btn);
      }
      detailValueEls.push(span);
      detailList.append(dt, dd);
    }
  };

  const renderDetail = (entries) => {
    if (!lruDetail || !detailList) return;
    const idx = selectedConvId ? entries.findIndex((e) => e.convId === selectedConvId) : -1;
    if (idx < 0) {
      selectedConvId = null;
      lastDetailConvId = null;
      resetDetailCopyButton();
      lruDetail.hidden = true;
      return;
    }
    ensureDetailRows();
    const entry = entries[idx];
    const rank = idx + 1;
    if (lastDetailConvId !== entry.convId) {
      lastDetailConvId = entry.convId;
      resetDetailCopyButton();
    }
    detailCopyValue = entry.convId;
    lruDetail.hidden = false;
    if (detailDot) detailDot.style.background = colorForAccount(entry.accountId);
    if (detailTitle) {
      const titleText = words.rankLabel(rank, entries.length);
      if (detailTitle.textContent !== titleText) detailTitle.textContent = titleText;
    }

    const accountText = displayAccount(entry);
    const values = [
      accountText || '—',
      entry.partition || '—',
      entry.convId,
      words.turnsUnit(entry.turns),
      formatTimestamp(entry.createdAt),
      formatTimestamp(entry.lastUsedAt),
      formatPrefixKey(entry.key),
    ];
    if (detailValueEls) {
      for (let i = 0; i < values.length; i += 1) {
        const el = detailValueEls[i];
        if (el && el.textContent !== values[i]) {
          el.textContent = values[i];
        }
      }
      if (detailValueEls[0]) {
        detailValueEls[0].classList.toggle('pii-blur', maskEmails);
      }
    }
  };

  const TILE_MIN_W = 140;
  const TILE_H = 74;
  const GRID_GAP = 8;
  const ROW_PITCH = TILE_H + GRID_GAP;
  let currentEntries = [];
  let virtualRaf = 0;
  let lastVirtRange = { startIdx: -1, endIdx: -1, cols: 0, total: -1 };
  const tilePool = new Map();

  const createTileRecord = (convId) => {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'lru-tile';
    tile.setAttribute('role', 'listitem');
    tile.dataset.convId = convId;

    const top = document.createElement('span');
    top.className = 'lru-tile-top';
    const dot = document.createElement('span');
    dot.className = 'acct-dot';
    const accountEl = document.createElement('span');
    accountEl.className = 'lru-tile-account';
    top.append(dot, accountEl);

    const sub = document.createElement('span');
    sub.className = 'lru-tile-model';

    const foot = document.createElement('span');
    foot.className = 'lru-tile-foot';
    const turnsEl = document.createElement('span');
    turnsEl.className = 'lru-tile-turns';
    const rankEl = document.createElement('span');
    rankEl.className = 'lru-tile-rank';
    foot.append(turnsEl, rankEl);

    tile.append(top, sub, foot);
    return { tile, dot, accountEl, sub, turnsEl, rankEl };
  };

  const syncTileSelection = () => {
    for (const [convId, rec] of tilePool.entries()) {
      rec.tile.classList.toggle('selected', Boolean(selectedConvId && convId === selectedConvId));
    }
  };

  lruGrid?.addEventListener('click', (ev) => {
    const tile = ev.target instanceof Element ? ev.target.closest('.lru-tile') : null;
    if (!tile || !(tile instanceof HTMLElement) || !lruGrid.contains(tile)) return;
    const convId = tile.dataset.convId || '';
    if (!convId) return;
    selectedConvId = selectedConvId === convId ? null : convId;
    syncTileSelection();
    renderDetail(currentEntries);
  });

  const renderVisibleTiles = (force = false) => {
    virtualRaf = 0;
    if (!lruGrid || !lruSpacer || !lruViewport) return;
    const total = currentEntries.length;
    if (total === 0) {
      lastVirtRange = { startIdx: 0, endIdx: 0, cols: 0, total: 0 };
      tilePool.clear();
      lruSpacer.style.height = '0px';
      lruGrid.style.transform = 'translateY(0px)';
      lruGrid.replaceChildren();
      return;
    }
    const vpWidth = lruViewport.clientWidth;
    if (vpWidth <= 0) return;
    const cols = Math.max(1, Math.floor((vpWidth + GRID_GAP) / (TILE_MIN_W + GRID_GAP)));
    const totalRows = Math.ceil(total / cols);
    const totalHeight = totalRows * ROW_PITCH - GRID_GAP;

    const scrollTop = lruViewport.scrollTop || 0;
    const viewHeight = lruViewport.clientHeight || 332;
    const startRow = Math.max(0, Math.floor(scrollTop / ROW_PITCH) - 2);
    const endRow = Math.min(totalRows, Math.ceil((scrollTop + viewHeight) / ROW_PITCH) + 2);
    const startIdx = startRow * cols;
    const endIdx = Math.min(total, endRow * cols);

    if (
      !force &&
      lastVirtRange.startIdx === startIdx &&
      lastVirtRange.endIdx === endIdx &&
      lastVirtRange.cols === cols &&
      lastVirtRange.total === total
    ) {
      return;
    }
    lastVirtRange = { startIdx, endIdx, cols, total };

    lruSpacer.style.height = `${totalHeight}px`;
    lruGrid.style.transform = `translateY(${startRow * ROW_PITCH}px)`;

    const focusedConvId =
      document.activeElement instanceof HTMLElement && lruGrid.contains(document.activeElement)
        ? document.activeElement.dataset.convId || null
        : null;

    const visibleIds = new Set();
    for (let index = startIdx; index < endIdx; index += 1) {
      visibleIds.add(currentEntries[index].convId);
    }
    for (const [convId, rec] of [...tilePool.entries()]) {
      if (!visibleIds.has(convId)) {
        rec.tile.remove();
        tilePool.delete(convId);
      }
    }

    for (let slot = 0, index = startIdx; index < endIdx; slot += 1, index += 1) {
      const entry = currentEntries[index];
      let rec = tilePool.get(entry.convId);
      if (!rec) {
        rec = createTileRecord(entry.convId);
        tilePool.set(entry.convId, rec);
      }
      rec.tile.classList.toggle('selected', entry.convId === selectedConvId);
      rec.tile.classList.toggle('leased', Boolean(entry.leased));
      const accountText = displayAccount(entry);
      const modelText = shortModel(entry.partition, entry.convId);
      const nextTitle = maskEmails ? `${modelText} · ${entry.convId}` : `${accountText} · ${modelText} · ${entry.convId}`;
      if (rec.tile.title !== nextTitle) rec.tile.title = nextTitle;
      const color = colorForAccount(entry.accountId);
      if (rec.dot.style.background !== color) rec.dot.style.background = color;
      const nextAccount = accountText || '—';
      if (rec.accountEl.textContent !== nextAccount) rec.accountEl.textContent = nextAccount;
      rec.accountEl.classList.toggle('pii-blur', maskEmails);
      if (rec.sub.textContent !== modelText) rec.sub.textContent = modelText;
      const nextTurns = `×${entry.turns}`;
      if (rec.turnsEl.textContent !== nextTurns) rec.turnsEl.textContent = nextTurns;
      const nextRank = `#${index + 1}`;
      if (rec.rankEl.textContent !== nextRank) rec.rankEl.textContent = nextRank;

      if (lruGrid.children[slot] !== rec.tile) {
        lruGrid.insertBefore(rec.tile, lruGrid.children[slot] || null);
      }
    }

    if (focusedConvId && tilePool.has(focusedConvId)) {
      const targetTile = tilePool.get(focusedConvId).tile;
      if (document.activeElement !== targetTile) {
        targetTile.focus({ preventScroll: true });
      }
    }
  };

  const scheduleVirtualRender = () => {
    if (virtualRaf) return;
    virtualRaf = requestAnimationFrame(() => {
      renderVisibleTiles(false);
    });
  };
  lruViewport?.addEventListener('scroll', scheduleVirtualRender, { passive: true });
  window.addEventListener('resize', scheduleVirtualRender);

  const renderCacheLegend = (entries) => {
    if (!lruLegend) return;
    const counts = new Map();
    const labels = new Map();
    for (const e of entries) {
      counts.set(e.accountId, (counts.get(e.accountId) || 0) + 1);
      if (!labels.has(e.accountId) || e.accountLabel) {
        labels.set(e.accountId, displayAccount(e));
      }
    }
    lruLegend.replaceChildren();
    lruLegend.hidden = counts.size === 0;
    for (const [acct, count] of counts.entries()) {
      const item = document.createElement('span');
      item.className = 'legend-item';
      const dot = document.createElement('span');
      dot.className = 'acct-dot';
      dot.style.background = colorForAccount(acct);
      const acctLabel = labels.get(acct) || shortAccount(acct);
      const nameSpan = document.createElement('span');
      nameSpan.className = maskEmails ? 'pii-blur' : '';
      nameSpan.textContent = acctLabel;
      const countSpan = document.createElement('span');
      countSpan.textContent = ` (${count})`;
      if (!maskEmails) item.title = `${acctLabel} (${count})`;
      item.append(dot, nameSpan, countSpan);
      lruLegend.append(item);
    }
  };

  const renderCache = (payload) => {
    const snap = payload?.snapshot || {
      enabled: true,
      entries: 0,
      maxEntries: 512,
      hits: 0,
      seeds: 0,
      fallbacks: 0,
      savedWireBytes: 0,
    };
    const entries = Array.isArray(payload?.entries) ? payload.entries : [];
    currentEntries = entries;

    setText('cache-capacity', `${snap.entries} / ${snap.maxEntries}`);
    setText('stat-hits', String(snap.hits));
    setText('stat-seeds', String(snap.seeds));
    setText('stat-fallbacks', String(snap.fallbacks));
    setText('stat-saved', formatBytes(snap.savedWireBytes));
    if (cacheBarFill) {
      const pct = snap.maxEntries > 0 ? Math.min(100, (snap.entries / snap.maxEntries) * 100) : 0;
      cacheBarFill.style.width = `${pct.toFixed(1)}%`;
    }
    if (!snap.enabled) setBadge(words.badgeDisabled, 'warn');
    else setBadge(words.badgeLive, 'live');

    renderVisibleTiles(true);
    if (lruEmpty) lruEmpty.hidden = entries.length > 0;

    renderCacheLegend(entries);

    renderDetail(entries);
  };

  detailClose?.addEventListener('click', () => {
    selectedConvId = null;
    lastDetailConvId = null;
    resetDetailCopyButton();
    if (lruDetail) lruDetail.hidden = true;
    syncTileSelection();
  });

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const disconnectStream = () => {
    clearReconnectTimer();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };

  const resetCacheView = (maxEntries) => {
    disconnectStream();
    currentEntries = [];
    selectedConvId = null;
    lastDetailConvId = null;
    resetDetailCopyButton();
    lastVirtRange = { startIdx: -1, endIdx: -1, cols: 0, total: -1 };
    tilePool.clear();
    setText('cache-capacity', `0 / ${maxEntries}`);
    setText('stat-hits', '0');
    setText('stat-seeds', '0');
    setText('stat-fallbacks', '0');
    setText('stat-saved', '0 B');
    if (cacheBarFill) cacheBarFill.style.width = '0%';
    if (lruSpacer) lruSpacer.style.height = '0px';
    if (lruGrid) {
      lruGrid.style.transform = 'translateY(0px)';
      lruGrid.replaceChildren();
    }
    if (lruViewport) lruViewport.scrollTop = 0;
    if (lruEmpty) lruEmpty.hidden = false;
    if (lruLegend) {
      lruLegend.replaceChildren();
      lruLegend.hidden = true;
    }
    if (lruDetail) lruDetail.hidden = true;
    setBadge(words.badgeOffline, 'warn');
  };

  const resolveStreamUrl = () => {
    const svc = typeof magpie?.service === 'string' ? magpie.service.trim() : '';
    if (svc) return `${svc.replace(/\/+$/, '')}/api/cache/stream`;
    if (isLocalPageServer) return '/api/cache/stream';
    return '';
  };

  const syncStream = () => {
    const shouldConnect = activeTab === 'cache' && pageVisible && !document.hidden;
    if (!shouldConnect) {
      disconnectStream();
      return;
    }
    const streamUrl = resolveStreamUrl();
    if (!streamUrl) {
      disconnectStream();
      setBadge(words.badgeUnavailable, 'warn');
      return;
    }
    if (eventSource) return;
    clearReconnectTimer();
    setBadge(words.badgeOffline, '');
    const es = new EventSource(streamUrl);
    eventSource = es;
    es.addEventListener('snapshot', (ev) => {
      if (es !== eventSource) return;
      clearReconnectTimer();
      try {
        renderCache(JSON.parse(ev.data));
      } catch {
        // Ignore malformed frame.
      }
    });
    es.onerror = () => {
      if (es !== eventSource) return;
      setBadge(words.badgeOffline, 'warn');
      if (es.readyState === EventSource.CLOSED) {
        eventSource = null;
        if (reconnectTimer === null) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            syncStream();
          }, 1500);
        }
      }
    };
  };

  const resolvePrivacyUrl = () => {
    const svc = typeof magpie?.service === 'string' ? magpie.service.trim() : '';
    if (svc) return `${svc.replace(/\/+$/, '')}/api/privacy`;
    if (isLocalPageServer) return '/api/privacy';
    return '';
  };

  let triggerPrivacyLoad = () => {};

  const setActiveTab = (tab) => {
    if (tab === 'cache' && !resolveStreamUrl()) {
      location.replace(`http://127.0.0.1:${currentSettings.pagePort}/?tab=cache`);
      return;
    }
    if (tab === 'privacy' && !resolvePrivacyUrl()) {
      location.replace(`http://127.0.0.1:${currentSettings.pagePort}/?tab=privacy`);
      return;
    }
    activeTab = tab;
    const isConfig = tab === 'config';
    const isPrivacy = tab === 'privacy';
    const isCache = tab === 'cache';
    tabConfig?.classList.toggle('on', isConfig);
    tabPrivacy?.classList.toggle('on', isPrivacy);
    tabCache?.classList.toggle('on', isCache);
    tabConfig?.setAttribute('aria-selected', String(isConfig));
    tabPrivacy?.setAttribute('aria-selected', String(isPrivacy));
    tabCache?.setAttribute('aria-selected', String(isCache));
    if (panelConfig) panelConfig.hidden = !isConfig;
    if (panelPrivacy) panelPrivacy.hidden = !isPrivacy;
    if (panelCache) panelCache.hidden = !isCache;
    if (isCache && currentEntries.length > 0) {
      renderVisibleTiles(true);
    }
    if (isPrivacy) {
      triggerPrivacyLoad();
    }
    syncStream();
  };

  tabConfig?.addEventListener('click', () => { setActiveTab('config'); });
  tabPrivacy?.addEventListener('click', () => { setActiveTab('privacy'); });
  tabCache?.addEventListener('click', () => { setActiveTab('cache'); });

  // Account privacy (Memory & History) panel controller — multi-account, explicit confirm only, never mutates automatically.
  const privacyCountEl = document.getElementById('privacy-count');
  const privacyMaskToggleBtn = document.getElementById('privacy-mask-toggle');
  const privacyRefreshBtn = document.getElementById('privacy-refresh');
  const privacyAccountsEl = document.getElementById('privacy-accounts');
  const privacyEmptyEl = document.getElementById('privacy-empty');
  const privacyConfirmBox = document.getElementById('privacy-confirm');
  const privacyConfirmText = document.getElementById('privacy-confirm-text');
  const privacyConfirmCancel = document.getElementById('privacy-confirm-cancel');
  const privacyConfirmOk = document.getElementById('privacy-confirm-ok');
  const privacyStatusEl = document.getElementById('privacy-status');

  let privacyState = null;
  let privacyLoadError = '';
  let privacyBusy = false;
  let pendingPrivacyAction = null;

  const cacheMaskToggleBtn = document.getElementById('cache-mask-toggle');
  const syncMaskToggleButton = () => {
    if (privacyMaskToggleBtn) {
      privacyMaskToggleBtn.textContent = maskEmails ? words.privacyMaskShow : words.privacyMaskHide;
      privacyMaskToggleBtn.setAttribute('aria-pressed', String(maskEmails));
    }
    if (cacheMaskToggleBtn) {
      const tip = maskEmails ? words.privacyMaskShow : words.privacyMaskHide;
      cacheMaskToggleBtn.title = tip;
      cacheMaskToggleBtn.setAttribute('aria-label', tip);
      cacheMaskToggleBtn.setAttribute('aria-pressed', String(!maskEmails));
      cacheMaskToggleBtn.replaceChildren(createEyeIcon(maskEmails));
    }
  };
  const applyMaskToConfirm = () => {
    if (!privacyConfirmText || !pendingPrivacyAction) return;
    const { accountId, accountLabel, target, enabled } = pendingPrivacyAction;
    const full =
      target === 'memory'
        ? (enabled ? words.privacyConfirmMemoryOn(accountLabel) : words.privacyConfirmMemoryOff(accountLabel))
        : (enabled ? words.privacyConfirmHistoryOn(accountLabel) : words.privacyConfirmHistoryOff(accountLabel));
    privacyConfirmText.replaceChildren();
    const idx = accountLabel ? full.indexOf(accountLabel) : -1;
    if (idx < 0) {
      privacyConfirmText.textContent = full;
      return;
    }
    const before = full.slice(0, idx);
    const after = full.slice(idx + accountLabel.length);
    const acctSpan = document.createElement('span');
    acctSpan.className = isAccountMasked(accountId) ? 'mono pii-blur' : 'mono';
    acctSpan.textContent = accountLabel;
    privacyConfirmText.append(document.createTextNode(before), acctSpan, document.createTextNode(after));
  };

  const GOOGLE_ACTIVITY_URL = 'https://myactivity.google.com/product/gemini';
  const privacyAutoDeleteCopyBtn = document.getElementById('privacy-autodelete-copy');

  const setPrivacyStatus = (text, tone = '') => {
    if (!privacyStatusEl) return;
    privacyStatusEl.textContent = text;
    privacyStatusEl.className = tone ? `status ${tone}` : 'status';
  };

  const applyPrivacyBadge = (el, value) => {
    if (value === true) {
      el.textContent = words.privacyOn;
      el.className = 'badge live';
    } else if (value === false) {
      el.textContent = words.privacyOff;
      el.className = 'badge';
    } else {
      el.textContent = words.privacyUnknown;
      el.className = 'badge warn';
    }
  };

  const hidePrivacyConfirm = () => {
    pendingPrivacyAction = null;
    if (privacyConfirmBox) privacyConfirmBox.hidden = true;
  };

  const promptPrivacyToggle = (acct, target) => {
    if (!acct || privacyBusy) return;
    const current = target === 'memory' ? acct.memory : acct.history;
    const enabled = current === false;
    const label = acct.accountLabel || acct.accountId;
    pendingPrivacyAction = { accountId: acct.accountId, accountLabel: label, target, enabled };
    applyMaskToConfirm();
    if (privacyConfirmBox) privacyConfirmBox.hidden = false;
  };

  const buildPrivacyItem = (acct, target, labelText, descText, value, errCode) => {
    const item = document.createElement('div');
    item.className = 'privacy-item';

    const info = document.createElement('div');
    info.className = 'privacy-item-info';

    const labelLine = document.createElement('div');
    labelLine.className = 'privacy-label-line';

    const titleSpan = document.createElement('span');
    titleSpan.textContent = labelText;
    const badge = document.createElement('span');
    applyPrivacyBadge(badge, value);
    labelLine.append(titleSpan, badge);

    const descSpan = document.createElement('span');
    descSpan.className = 'muted small';
    descSpan.textContent = errCode ? `${descText} (${errCode})` : descText;

    info.append(labelLine, descSpan);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost-btn privacy-action';
    btn.textContent = value === false ? words.privacyTurnOn : words.privacyTurnOff;
    btn.disabled = privacyBusy;
    btn.addEventListener('click', () => { promptPrivacyToggle(acct, target); });

    item.append(info, btn);
    return item;
  };

  const renderPrivacy = () => {
    const accounts = Array.isArray(privacyState?.accounts) ? privacyState.accounts : [];
    if (privacyCountEl) {
      privacyCountEl.textContent = accounts.length > 0 ? words.privacyCount(accounts.length) : '';
    }
    if (privacyAccountsEl) {
      privacyAccountsEl.replaceChildren();
      for (const acct of accounts) {
        const card = document.createElement('div');
        card.className = 'privacy-acct';

        const head = document.createElement('div');
        head.className = 'privacy-acct-head';
        const acctMasked = isAccountMasked(acct.accountId);
        const idWrap = document.createElement('div');
        idWrap.className = 'privacy-acct-id';
        const email = document.createElement('span');
        email.className = acctMasked ? 'privacy-acct-email pii-blur' : 'privacy-acct-email';
        email.textContent = acct.accountLabel || acct.accountId;
        if (!acctMasked) email.title = acct.accountLabel || acct.accountId;
        const eyeBtn = document.createElement('button');
        eyeBtn.type = 'button';
        eyeBtn.className = 'privacy-eye-btn';
        const eyeTip = acctMasked ? words.privacyMaskOneShow : words.privacyMaskOneHide;
        eyeBtn.title = eyeTip;
        eyeBtn.setAttribute('aria-label', eyeTip);
        eyeBtn.setAttribute('aria-pressed', String(!acctMasked));
        eyeBtn.append(createEyeIcon(acctMasked));
        eyeBtn.addEventListener('click', () => {
          accountMaskOverrides.set(acct.accountId, !acctMasked);
          renderPrivacy();
          applyMaskToConfirm();
        });
        idWrap.append(email, eyeBtn);
        head.append(idWrap);
        if (acct.plan) {
          const plan = document.createElement('span');
          plan.className = 'privacy-plan';
          plan.textContent = acct.plan;
          head.append(plan);
        }

        const memItem = buildPrivacyItem(
          acct,
          'memory',
          words.privacyMemoryLabel,
          words.privacyMemoryDesc,
          acct.memory,
          acct.memoryError,
        );
        const histItem = buildPrivacyItem(
          acct,
          'history',
          words.privacyHistoryLabel,
          words.privacyHistoryDesc,
          acct.history,
          acct.historyError,
        );

        const clearRow = document.createElement('div');
        clearRow.className = 'privacy-item';
        const clearInfo = document.createElement('div');
        clearInfo.className = 'privacy-item-info';
        const clearLabelLine = document.createElement('div');
        clearLabelLine.className = 'privacy-label-line';
        const clearTitleSpan = document.createElement('span');
        clearTitleSpan.textContent = words.privacyClearAllLabel;
        clearLabelLine.append(clearTitleSpan);
        const clearDescSpan = document.createElement('span');
        clearDescSpan.className = 'muted small';
        clearDescSpan.textContent = words.privacyClearAllDesc;
        clearInfo.append(clearLabelLine, clearDescSpan);
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'ghost-btn ghost-danger privacy-action';
        clearBtn.textContent = words.privacyClearAllBtn;
        clearBtn.disabled = privacyBusy;
        clearBtn.addEventListener('click', () => { void openClearConversationsModal(acct); });
        clearRow.append(clearInfo, clearBtn);

        card.append(head, memItem, histItem, clearRow);
        privacyAccountsEl.append(card);
      }
    }
    if (privacyEmptyEl) {
      if (accounts.length > 0) {
        privacyEmptyEl.hidden = true;
      } else {
        privacyEmptyEl.hidden = false;
        privacyEmptyEl.textContent = privacyState
          ? words.privacyNoAccounts
          : (privacyLoadError || words.privacyUnavailable);
      }
    }
    if (privacyRefreshBtn) privacyRefreshBtn.disabled = privacyBusy;
    if (privacyConfirmOk) privacyConfirmOk.disabled = privacyBusy;
  };

  const loadPrivacyStatus = async (silent = false) => {
    const url = resolvePrivacyUrl();
    if (!url) {
      privacyState = null;
      privacyLoadError = words.privacyUnavailable;
      renderPrivacy();
      return;
    }
    privacyBusy = true;
    renderPrivacy();
    if (!silent) setPrivacyStatus(words.privacyLoading, '');
    try {
      const res = await fetch(url, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object') {
        privacyState = null;
        privacyLoadError = words.privacyFailed(data?.error || res.status);
        if (!silent) setPrivacyStatus(privacyLoadError, 'bad');
      } else {
        privacyState = data;
        privacyLoadError = '';
        if (!silent) setPrivacyStatus('', '');
      }
    } catch {
      privacyState = null;
      privacyLoadError = words.privacyUnavailable;
      if (!silent) setPrivacyStatus('', '');
    } finally {
      privacyBusy = false;
      renderPrivacy();
    }
  };

  const applyGlobalMaskEmails = (nextMask, persist) => {
    maskEmails = nextMask;
    accountMaskOverrides.clear();
    if (persist) {
      try {
        localStorage.setItem('magpie.maskEmails', maskEmails ? '1' : '0');
      } catch {
        // Ignore storage restrictions.
      }
    }
    syncMaskToggleButton();
    renderPrivacy();
    applyMaskToConfirm();
    renderVisibleTiles(true);
    renderCacheLegend(currentEntries);
    renderDetail(currentEntries);
  };
  syncMaskToggleButton();
  privacyMaskToggleBtn?.addEventListener('click', () => {
    applyGlobalMaskEmails(!maskEmails, true);
  });
  cacheMaskToggleBtn?.addEventListener('click', () => {
    applyGlobalMaskEmails(!maskEmails, true);
  });
  if (typeof magpie?.onTheme === 'function') {
    magpie.onTheme((nextTheme) => {
      const nextMask = readHostMaskFlag(nextTheme);
      if (typeof nextMask === 'boolean' && nextMask !== maskEmails) {
        applyGlobalMaskEmails(nextMask, false);
      }
    });
  }
  privacyRefreshBtn?.addEventListener('click', () => {
    hidePrivacyConfirm();
    void loadPrivacyStatus(false);
  });
  privacyConfirmCancel?.addEventListener('click', hidePrivacyConfirm);
  privacyConfirmOk?.addEventListener('click', async () => {
    if (!pendingPrivacyAction || privacyBusy) return;
    const action = pendingPrivacyAction;
    const url = resolvePrivacyUrl();
    if (!url) return;
    privacyBusy = true;
    renderPrivacy();
    setPrivacyStatus(words.privacyUpdating, '');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: action.accountId,
          target: action.target,
          enabled: action.enabled,
          confirm: true,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object') {
        setPrivacyStatus(words.privacyFailed(data?.error || res.status), 'bad');
      } else {
        privacyState = data;
        privacyLoadError = '';
        hidePrivacyConfirm();
        setPrivacyStatus(words.privacyUpdated, 'ok');
      }
    } catch {
      setPrivacyStatus(words.privacyUnavailable, 'bad');
    } finally {
      privacyBusy = false;
      renderPrivacy();
    }
  });

  const clearModal = document.getElementById('clear-conv-modal');
  const clearModalTitle = document.getElementById('clear-conv-title');
  const clearModalAccount = document.getElementById('clear-conv-account');
  const clearModalClose = document.getElementById('clear-conv-close');
  const clearModalSummary = document.getElementById('clear-conv-summary');
  const clearModalState = document.getElementById('clear-conv-state');
  const clearModalList = document.getElementById('clear-conv-list');
  const clearModalWarn = document.getElementById('clear-conv-warn');
  const clearModalCancel = document.getElementById('clear-conv-cancel');
  const clearModalConfirm = document.getElementById('clear-conv-confirm');
  if (clearModalTitle) clearModalTitle.textContent = words.clearModalTitle;
  if (clearModalClose) clearModalClose.textContent = words.clearModalClose;
  if (clearModalCancel) clearModalCancel.textContent = words.privacyCancel;

  let clearModalTarget = null;
  let clearModalBusy = false;

  const closeClearModal = () => {
    if (clearModalBusy) return;
    clearModalTarget = null;
    if (clearModal) clearModal.hidden = true;
  };

  const renderClearModalAccount = () => {
    if (!clearModalAccount || !clearModalTarget) return;
    const label = clearModalTarget.accountLabel || clearModalTarget.accountId;
    clearModalAccount.textContent = label;
    clearModalAccount.className = isAccountMasked(clearModalTarget.accountId)
      ? 'modal-acct mono pii-blur'
      : 'modal-acct mono';
  };

  const openClearConversationsModal = async (acct) => {
    if (!acct || privacyBusy || clearModalBusy) return;
    const privacyUrl = resolvePrivacyUrl();
    if (!privacyUrl) {
      setPrivacyStatus(words.privacyUnavailable, 'bad');
      return;
    }
    clearModalTarget = acct;
    renderClearModalAccount();
    if (clearModalSummary) clearModalSummary.textContent = '';
    if (clearModalState) {
      clearModalState.textContent = words.clearModalLoading;
      clearModalState.hidden = false;
    }
    if (clearModalList) {
      clearModalList.replaceChildren();
      clearModalList.hidden = true;
    }
    if (clearModalWarn) clearModalWarn.hidden = true;
    if (clearModalConfirm) {
      clearModalConfirm.disabled = true;
      clearModalConfirm.textContent = words.clearModalConfirm(0);
    }
    if (clearModal) clearModal.hidden = false;

    try {
      const listUrl = `${privacyUrl}/conversations?accountId=${encodeURIComponent(acct.accountId)}`;
      const res = await fetch(listUrl, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (clearModalTarget?.accountId !== acct.accountId) return;
      if (!res.ok || !data || !Array.isArray(data.conversations)) {
        if (clearModalState) {
          clearModalState.textContent =
            data?.error === 'CLEANUP_TOS_REQUIRED'
              ? words.clearModalTosRequired
              : words.privacyFailed(data?.error || res.status);
          clearModalState.hidden = false;
        }
        return;
      }
      const items = data.conversations;
      if (clearModalSummary) {
        clearModalSummary.textContent = words.clearModalCount(items.length, Boolean(data.truncated));
      }
      if (items.length === 0) {
        if (clearModalState) {
          clearModalState.textContent = words.clearModalEmpty;
          clearModalState.hidden = false;
        }
        return;
      }
      if (clearModalState) clearModalState.hidden = true;
      if (clearModalList) {
        clearModalList.replaceChildren();
        for (const item of items) {
          const li = document.createElement('li');
          li.className = 'conv-item';
          const titleEl = document.createElement('span');
          titleEl.className = 'conv-title';
          const titleText = typeof item.title === 'string' && item.title.trim()
            ? item.title.trim()
            : words.clearModalUntitled;
          titleEl.textContent = titleText;
          titleEl.title = titleText;
          const metaEl = document.createElement('span');
          metaEl.className = 'conv-meta mono';
          const shortId = typeof item.conversationId === 'string'
            ? (item.conversationId.length > 10 ? item.conversationId.slice(-8) : item.conversationId)
            : '';
          metaEl.textContent = item.updatedAtMs
            ? `${formatRelative(item.updatedAtMs)} · ${shortId}`
            : shortId;
          li.append(titleEl, metaEl);
          clearModalList.append(li);
        }
        clearModalList.hidden = false;
      }
      if (clearModalWarn) {
        clearModalWarn.textContent = words.clearModalWarn;
        clearModalWarn.hidden = false;
      }
      if (clearModalConfirm) {
        clearModalConfirm.textContent = words.clearModalConfirm(items.length);
        clearModalConfirm.disabled = false;
      }
    } catch {
      if (clearModalState) {
        clearModalState.textContent = words.privacyUnavailable;
        clearModalState.hidden = false;
      }
    }
  };

  clearModalClose?.addEventListener('click', closeClearModal);
  clearModalCancel?.addEventListener('click', closeClearModal);
  clearModal?.addEventListener('click', (ev) => {
    if (ev.target === clearModal) closeClearModal();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && clearModal && !clearModal.hidden) {
      closeClearModal();
    }
  });
  clearModalConfirm?.addEventListener('click', async () => {
    if (!clearModalTarget || clearModalBusy) return;
    const privacyUrl = resolvePrivacyUrl();
    if (!privacyUrl) return;
    const target = clearModalTarget;
    clearModalBusy = true;
    if (clearModalConfirm) {
      clearModalConfirm.disabled = true;
      clearModalConfirm.textContent = words.clearModalDeleting;
    }
    if (clearModalCancel) clearModalCancel.disabled = true;
    if (clearModalClose) clearModalClose.disabled = true;
    try {
      const res = await fetch(`${privacyUrl}/conversations/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: target.accountId, confirm: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object') {
        setPrivacyStatus(
          data?.error === 'CLEANUP_TOS_REQUIRED'
            ? words.clearModalTosRequired
            : words.privacyFailed(data?.error || res.status),
          'bad',
        );
      } else if (!data.ok && data.code && (data.discovered ?? 0) === 0) {
        setPrivacyStatus(
          data.code === 'CLEANUP_TOS_REQUIRED'
            ? words.clearModalTosRequired
            : words.privacyFailed(data.code),
          'bad',
        );
      } else {
        setPrivacyStatus(
          words.clearModalDone(data.deleted ?? 0, data.failed ?? 0, data.skippedActive ?? 0),
          data.ok ? 'ok' : 'bad',
        );
      }
    } catch {
      setPrivacyStatus(words.privacyUnavailable, 'bad');
    } finally {
      clearModalBusy = false;
      if (clearModalCancel) clearModalCancel.disabled = false;
      if (clearModalClose) clearModalClose.disabled = false;
      closeClearModal();
    }
  });

  triggerPrivacyLoad = () => {
    if (!privacyBusy && !privacyState) {
      void loadPrivacyStatus(false);
    }
  };

  privacyAutoDeleteCopyBtn?.addEventListener('click', async () => {
    try {
      if (typeof magpie?.copy === 'function') {
        await magpie.copy(GOOGLE_ACTIVITY_URL);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(GOOGLE_ACTIVITY_URL);
      }
      setPrivacyStatus(words.privacyAutoDeleteCopied, 'ok');
    } catch {
      setPrivacyStatus(GOOGLE_ACTIVITY_URL, '');
    }
  });

  const initialTab = new URLSearchParams(location.search).get('tab');
  if (initialTab === 'cache') {
    setActiveTab('cache');
  } else if (initialTab === 'privacy') {
    setActiveTab('privacy');
  }

  if (typeof magpie?.onVisibility === 'function') {
    magpie.onVisibility((visible) => {
      pageVisible = Boolean(visible);
      syncStream();
    });
  }
  document.addEventListener('visibilitychange', syncStream);
  window.addEventListener('pagehide', disconnectStream);
  window.addEventListener('beforeunload', disconnectStream);
})();
