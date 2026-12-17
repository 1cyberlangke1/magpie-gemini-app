// 输入：Magpie 插件页面桥接（_magpie/bridge.js）；输出：Gemini App 设置表单与保存行为。
// 预期：读取/写入插件 package options，保存后由 Magpie 宿主重新加载插件使设置生效。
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
    'gemini-hydrogen',
    'gemini-flash-lite',
  ];

  const WORDS = {
    zh: {
      title: 'Gemini App 设置',
      subtitle: '配置默认模型、工具开关与 Provider 行为；保存后插件宿主会重新加载。',
      modelHeading: '默认模型',
      modelDesc: 'ask_gemini 未显式指定 model 时使用的默认模型。',
      modelLabel: '默认模型',
      modelLabels: {
        auto: 'Auto（默认，按请求/账号自动选择）',
        'gemini-auto': 'Gemini Auto（免费/动态）',
        'gemini-neon': 'Gemini Neon（512k）',
        'gemini-carbon': 'Gemini Carbon（Pro/Ultra，512k）',
        'gemini-hydrogen': 'Gemini Hydrogen（快速，512k）',
        'gemini-flash-lite': 'Gemini Flash Lite（128k）',
      },
      toolsHeading: '工具',
      toolsDesc: '关闭后该工具不会暴露给 Magpie；按 agent 的可见性仍在 Library → MCP 中管理。',
      toolLabels: {
        ask_gemini: '向 Gemini 提问',
        gemini_search: 'Google 搜索',
        gemini_generate_image: '生成图片',
        gemini_generate_music: '生成音乐',
        gemini_generate_video: '生成视频',
        gemini_youtube: '分析 YouTube 视频',
      },
      toolDescs: {
        ask_gemini: '支持 system、model、thinking_level、图片与 PDF 的通用问答工具。',
        gemini_search: '使用 Gemini 原生 Google 搜索并返回带来源引用的回答。',
        gemini_generate_image: '生成图片，支持参考图与输出路径。',
        gemini_generate_music: '生成音乐，支持歌词、风格与封面。',
        gemini_generate_video: '生成视频，支持参考图、宽高比与缩略图。',
        gemini_youtube: '分析公开 YouTube 视频（非临时会话，结束后 best-effort 清理）。',
      },
      behaviorHeading: 'Provider 行为',
      acceptTermsLabel: '登录后自动接受 Gemini 原生服务条款',
      acceptTermsDesc: '开启后，插件会在 OAuth 登录完成时代表你接受 Gemini 原生服务条款；关闭后仅登录。',
      prefixCacheLabel: '启用 prefix cache 续接缓存',
      prefixCacheDesc: '完全匹配的多轮对话前缀复用临时对话 continuation 句柄，只发送新增 delta 以节省额度。',
      save: '保存',
      saving: '正在保存…',
      saved: '已保存，插件宿主正在重新加载。',
      saveFailed: '保存失败',
      loadFailed: '无法读取插件设置',
    },
    en: {
      title: 'Gemini App settings',
      subtitle: 'Configure the default model, tools and provider behavior. Saving reloads the plugin host.',
      modelHeading: 'Default model',
      modelDesc: 'Used by ask_gemini when no model is specified.',
      modelLabel: 'Default model',
      modelLabels: {
        auto: 'Auto (default, chosen per request/account)',
        'gemini-auto': 'Gemini Auto (Free/dynamic)',
        'gemini-neon': 'Gemini Neon (512k)',
        'gemini-carbon': 'Gemini Carbon (Pro/Ultra, 512k)',
        'gemini-hydrogen': 'Gemini Hydrogen (fast, 512k)',
        'gemini-flash-lite': 'Gemini Flash Lite (128k)',
      },
      toolsHeading: 'Tools',
      toolsDesc: 'Disabled tools are not exposed to Magpie; per-agent visibility is still managed in Library → MCP.',
      toolLabels: {
        ask_gemini: 'Ask Gemini',
        gemini_search: 'Google Search',
        gemini_generate_image: 'Generate image',
        gemini_generate_music: 'Generate music',
        gemini_generate_video: 'Generate video',
        gemini_youtube: 'Analyze YouTube video',
      },
      toolDescs: {
        ask_gemini: 'General Q&A with system prompt, model, thinking level, images and PDFs.',
        gemini_search: 'Gemini native Google Search with verified source citations.',
        gemini_generate_image: 'Generate images with optional reference images and output path.',
        gemini_generate_music: 'Generate music with lyrics, style and cover options.',
        gemini_generate_video: 'Generate videos with reference images, aspect ratio and thumbnail.',
        gemini_youtube: 'Analyze a public YouTube video (non-temporary chat, best-effort cleanup).',
      },
      behaviorHeading: 'Provider behavior',
      acceptTermsLabel: 'Accept native Gemini Terms of Service after sign-in',
      acceptTermsDesc: 'When on, the plugin accepts native Gemini Terms of Service after OAuth sign-in; when off, it only signs in.',
      prefixCacheLabel: 'Enable prefix cache continuation',
      prefixCacheDesc: 'Exact-matching multi-turn prefixes reuse ephemeral temporaryChat continuation handles and send only the delta.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The plugin host is reloading.',
      saveFailed: 'Save failed',
      loadFailed: 'Unable to read plugin settings',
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

  let lang = 'zh';
  try {
    const ready = await magpie.ready;
    const rawLang = String(ready?.lang || document.documentElement.lang || navigator.language || 'zh').toLowerCase();
    lang = rawLang.startsWith('zh') ? 'zh' : 'en';
  } catch {
    lang = String(navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  const words = WORDS[lang];

  const normalize = (raw) => {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const toolsRaw = src.tools && typeof src.tools === 'object' && !Array.isArray(src.tools) ? src.tools : {};
    const tools = {};
    for (const name of TOOL_NAMES) {
      tools[name] = typeof toolsRaw[name] === 'boolean' ? toolsRaw[name] : true;
    }
    return {
      defaultModel: MODELS.includes(src.defaultModel) ? src.defaultModel : 'auto',
      acceptTerms: typeof src.acceptTerms === 'boolean' ? src.acceptTerms : true,
      prefixCache: typeof src.prefixCache === 'boolean' ? src.prefixCache : true,
      tools,
    };
  };

  const statusEl = document.getElementById('status');
  const form = document.getElementById('settings-form');
  const saveButton = document.getElementById('save');
  const modelSelect = document.getElementById('default-model');
  const toolsList = document.getElementById('tools-list');

  document.title = words.title;
  setText('page-title', words.title);
  setText('page-subtitle', words.subtitle);
  setText('model-heading', words.modelHeading);
  setText('model-desc', words.modelDesc);
  setText('model-label', words.modelLabel);
  setText('tools-heading', words.toolsHeading);
  setText('tools-desc', words.toolsDesc);
  setText('behavior-heading', words.behaviorHeading);
  setText('accept-terms-label', words.acceptTermsLabel);
  setText('accept-terms-desc', words.acceptTermsDesc);
  setText('prefix-cache-label', words.prefixCacheLabel);
  setText('prefix-cache-desc', words.prefixCacheDesc);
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

  const apply = (settings) => {
    if (modelSelect) modelSelect.value = settings.defaultModel;
    setChecked('accept-terms', settings.acceptTerms);
    setChecked('prefix-cache', settings.prefixCache);
    for (const name of TOOL_NAMES) {
      setChecked(`tool-${name}`, settings.tools[name]);
    }
  };

  const collect = () => {
    const tools = {};
    for (const name of TOOL_NAMES) {
      tools[name] = isChecked(`tool-${name}`);
    }
    return {
      defaultModel: modelSelect ? modelSelect.value : 'auto',
      acceptTerms: isChecked('accept-terms'),
      prefixCache: isChecked('prefix-cache'),
      tools,
    };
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

  let saving = false;
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving) return;
    saving = true;
    if (saveButton) saveButton.disabled = true;
    showStatus(words.saving, '');
    try {
      const saved = normalize(await magpie.options.set(collect()));
      apply(saved);
      showStatus(words.saved, 'ok');
    } catch (err) {
      showStatus(`${words.saveFailed}: ${String(err?.message || err)}`, 'bad');
    } finally {
      saving = false;
      if (saveButton) saveButton.disabled = false;
    }
  });
})();
