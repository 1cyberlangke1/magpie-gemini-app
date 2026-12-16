// 输入：受支持的界面 locale 列表与文案数据；输出：account-app 渲染消费视图；预期：纯数据模块，无副作用。
export const ACCOUNT_APP_LOCALES = Object.freeze(['en', 'zh-HK', 'zh-CN']);

// 输入：任意 locale 值；输出：受支持 locale；预期：非中文回落 en、脚本优先于地区。
export type AccountAppLocale = 'en' | 'zh-HK' | 'zh-CN';
export function resolveAccountAppLocale(rawLocale: unknown): AccountAppLocale {
  if (typeof rawLocale !== 'string') return 'en';
  const cleaned = (rawLocale.trim().split(/[.@]/)[0] ?? '').trim().toLowerCase();
  if (!cleaned) return 'en';
  const parts = cleaned.split(/[-_]+/).filter(Boolean);
  if (parts[0] !== 'zh') return 'en';
  if (parts.length === 1) return 'zh-CN';
  // Explicit script wins over region (e.g. zh-Hant-CN -> zh-HK, zh-Hans-HK -> zh-CN).
  if (parts.includes('hant')) return 'zh-HK';
  if (parts.includes('hans')) return 'zh-CN';
  // Reject non-Han scripts such as zh-Latn.
  if (parts.slice(1).some((p) => /^[a-z]{4}$/.test(p))) return 'en';
  if (parts.includes('hk') || parts.includes('tw') || parts.includes('mo')) return 'zh-HK';
  if (parts.includes('cn') || parts.includes('sg')) return 'zh-CN';
  return 'en';
}

export const ACCOUNT_APP_I18N = Object.freeze({
  headerSubtitle: Object.freeze({
    en: 'OAuth HTTP/2 · Separate Gemini App quota',
    'zh-HK': 'OAuth HTTP/2 · 獨立 Gemini App 額度',
    'zh-CN': 'OAuth HTTP/2 · 独立 Gemini App 额度',
  }),
  langSwitchLabel: Object.freeze({
    en: 'Language',
    'zh-HK': '語言',
    'zh-CN': '语言',
  }),
  pillFinishingSignIn: Object.freeze({
    en: 'Finishing sign-in…',
    'zh-HK': '正在完成登入…',
    'zh-CN': '正在完成登录…',
  }),
  pillSigningIn: Object.freeze({
    en: 'Signing in…',
    'zh-HK': '登入中…',
    'zh-CN': '登录中…',
  }),
  pillSignedIn: Object.freeze({
    en: 'Signed in',
    'zh-HK': '已登入',
    'zh-CN': '已登录',
  }),
  pillNotSignedIn: Object.freeze({
    en: 'Not signed in',
    'zh-HK': '未登入',
    'zh-CN': '未登录',
  }),
  checkingAccountStatus: Object.freeze({
    en: 'Checking Gemini App account status…',
    'zh-HK': '正在檢查 Gemini App 帳號狀態…',
    'zh-CN': '正在检查 Gemini App 账号状态…',
  }),
  exchangingToken: Object.freeze({
    en: 'Exchanging scoped Gemini token…',
    'zh-HK': '正在換取 Gemini 授權權杖…',
    'zh-CN': '正在换取 Gemini 授权令牌…',
  }),
  chooseOpenSignIn: Object.freeze({
    en: 'Choose how to open Google sign-in',
    'zh-HK': '選擇開啟 Google 登入的方式',
    'zh-CN': '选择打开 Google 登录的方式',
  }),
  finalizingDesc: Object.freeze({
    en: 'Almost done. Verifying subscription tier and saving local credentials.',
    'zh-HK': '即將完成，正在驗證訂閱方案並儲存本機憑證。',
    'zh-CN': '即将完成，正在验证订阅方案并保存本地凭据。',
  }),
  pendingDesc: Object.freeze({
    en: 'Open in your default browser or copy the link to paste into another browser profile. This panel updates automatically once sign-in completes.',
    'zh-HK': '可直接在預設瀏覽器中開啟，或複製連結貼至其他瀏覽器設定檔。登入完成後此面板會自動更新。',
    'zh-CN': '可在默认浏览器中打开，或复制链接粘贴到其他浏览器配置文件。登录完成后此面板会自动更新。',
  }),
  openGoogleSignIn: Object.freeze({
    en: 'Open Google Sign-In',
    'zh-HK': '開啟 Google 登入',
    'zh-CN': '打开 Google 登录',
  }),
  copyLink: Object.freeze({
    en: 'Copy Link',
    'zh-HK': '複製連結',
    'zh-CN': '复制链接',
  }),
  copied: Object.freeze({
    en: 'Copied',
    'zh-HK': '已複製',
    'zh-CN': '已复制',
  }),
  cancel: Object.freeze({
    en: 'Cancel',
    'zh-HK': '取消',
    'zh-CN': '取消',
  }),
  headlessCallbackSummary: Object.freeze({
    en: 'Headless / SSH? Paste localhost redirect URL',
    'zh-HK': '無頭環境 / SSH？貼上 localhost 回呼網址',
    'zh-CN': '无头环境 / SSH？粘贴 localhost 回调 URL',
  }),
  submit: Object.freeze({
    en: 'Submit',
    'zh-HK': '提交',
    'zh-CN': '提交',
  }),
  manualCopyAriaLabel: Object.freeze({
    en: 'Google sign-in URL',
    'zh-HK': 'Google 登入網址',
    'zh-CN': 'Google 登录链接',
  }),
  signedOutIntro: Object.freeze({
    en: 'Sign in with your Google account to use Gemini App quota (Neon, Carbon, Hydrogen, Google Search, Nano Banana image generation, Lyria music, Veo video/GIF, and YouTube analysis) from Antigravity.',
    'zh-HK': '登入您的 Google 帳號，即可在 Antigravity 中使用 Gemini App 額度（Neon、Carbon、Hydrogen、Google 搜尋、Nano Banana 圖片生成、Lyria 音樂、Veo 影片/GIF 與 YouTube 分析）。',
    'zh-CN': '登录你的 Google 账号，即可在 Antigravity 中使用 Gemini App 额度（Neon、Carbon、Hydrogen、Google 搜索、Nano Banana 生图、Lyria 音乐、Veo 视频/GIF 与 YouTube 分析）。',
  }),
  acceptTermsCheckbox: Object.freeze({
    en: 'Accept Gemini ToS (off: sign in only; you can accept later from the Account card or the official Gemini App).',
    'zh-HK': '同時接受 Gemini 服務條款（未勾選則僅登入；之後可隨時在帳號卡片或官方 Gemini App 中接受）。',
    'zh-CN': '同时接受 Gemini 服务条款（不勾选仅登录；之后可随时在账号卡片或官方 Gemini App 中接受）。',
  }),
  startingSignIn: Object.freeze({
    en: 'Starting…',
    'zh-HK': '正在啟動…',
    'zh-CN': '正在启动…',
  }),
  signInWithGoogle: Object.freeze({
    en: 'Sign in with Google',
    'zh-HK': '以 Google 登入',
    'zh-CN': '使用 Google 登录',
  }),
  accountSection: Object.freeze({
    en: 'Account',
    'zh-HK': '帳號',
    'zh-CN': '账号',
  }),
  externalAuthBadge: Object.freeze({
    en: 'External auth',
    'zh-HK': '外部憑證',
    'zh-CN': '外部凭据',
  }),
  signedInEmailUnavailable: Object.freeze({
    en: 'Signed in (email unavailable)',
    'zh-HK': '已登入（無法取得電郵）',
    'zh-CN': '已登录（无法获取邮箱）',
  }),
  unconfirmedTier: Object.freeze({
    en: 'Unconfirmed tier',
    'zh-HK': '未確認方案',
    'zh-CN': '未确认方案',
  }),
  externalAuthBanner: Object.freeze({
    en: 'Using a read-only external auth file (GEMINI_MCP_AUTH_PATH). Sign-in and sign-out are managed externally.',
    'zh-HK': '目前使用唯讀外部憑證檔（GEMINI_MCP_AUTH_PATH），登入與登出需由外部管理。',
    'zh-CN': '当前使用只读外部凭据文件（GEMINI_MCP_AUTH_PATH），登录与退出需在外部管理。',
  }),
  confirmSignOut: Object.freeze({
    en: 'Confirm Sign Out',
    'zh-HK': '確認登出',
    'zh-CN': '确认退出登录',
  }),
  signOut: Object.freeze({
    en: 'Sign Out',
    'zh-HK': '登出',
    'zh-CN': '退出登录',
  }),
  keepSignedIn: Object.freeze({
    en: 'Keep Signed In',
    'zh-HK': '保持登入',
    'zh-CN': '保持登录',
  }),
  geminiTermsLabel: Object.freeze({
    en: 'Gemini terms',
    'zh-HK': 'Gemini 條款',
    'zh-CN': 'Gemini 条款',
  }),
  termsAcceptedVersion: Object.freeze({
    en: 'Acceptance recorded (v{version})',
    'zh-HK': '已記錄接受（v{version}）',
    'zh-CN': '已记录接受（v{version}）',
  }),
  termsAcceptedPlain: Object.freeze({
    en: 'Acceptance recorded',
    'zh-HK': '已記錄接受',
    'zh-CN': '已记录接受',
  }),
  termsSummaryOptional: Object.freeze({
    en: 'Troubleshooting & Gemini Terms (optional)',
    'zh-HK': '疑難排解與 Gemini 條款（可選）',
    'zh-CN': '故障排查与 Gemini 条款（可选）',
  }),
  termsNotConfirmedDesc: Object.freeze({
    en: 'If Gemini already works with this account, no action is needed. Local acceptance record unavailable (not confirmed locally).',
    'zh-HK': '若此帳號已可正常使用 Gemini，則無需任何操作。本機暫無條款接受紀錄。',
    'zh-CN': '如果该账号已经可以正常使用 Gemini，则无需任何操作。本地暂无条款接受记录。',
  }),
  confirmAcceptTerms: Object.freeze({
    en: 'I agree · accept terms',
    'zh-HK': '我同意 · 接受條款',
    'zh-CN': '我同意 · 接受条款',
  }),
  acceptTermsBtn: Object.freeze({
    en: 'Accept terms',
    'zh-HK': '接受條款',
    'zh-CN': '接受条款',
  }),
  toolRoutingSection: Object.freeze({
    en: 'Tool Routing',
    'zh-HK': '工具路由',
    'zh-CN': '工具路由',
  }),
  profileBadge: Object.freeze({
    en: 'profile: {profile}',
    'zh-HK': '設定檔：{profile}',
    'zh-CN': '配置档：{profile}',
  }),
  settingsUnreadable: Object.freeze({
    en: 'Settings file is unreadable. Reset settings to restore defaults.',
    'zh-HK': '設定檔無法讀取，請重設設定以還原預設值。',
    'zh-CN': '配置文件无法读取，请重置设置以恢复默认值。',
  }),
  resetSettings: Object.freeze({
    en: 'Reset Settings',
    'zh-HK': '重設設定',
    'zh-CN': '重置设置',
  }),
  toolRoutingFoot: Object.freeze({
    en: 'When ON, ask Antigravity normally to generate images, music, or videos/GIFs, search the web, or summarize YouTube links; it routes through your Gemini App quota automatically. Turn OFF to use built-in tools.',
    'zh-HK': '開啟後，日常直接請 Antigravity 生成圖片、音樂、影片/GIF、搜尋網頁或摘要 YouTube，即會自動使用您的 Gemini App 額度；關閉則改回內建工具。',
    'zh-CN': '开启后，平时直接让 Antigravity 生图、生成音乐、生成视频/GIF、网页搜索或总结 YouTube，即自动走你的 Gemini App 额度；关闭则回退内置工具。',
  }),
  featureImageLabel: Object.freeze({
    en: 'Image Generation (Nano Banana)',
    'zh-HK': '圖片生成（Nano Banana）',
    'zh-CN': '图像生成（Nano Banana）',
  }),
  featureImageDesc: Object.freeze({
    en: 'Use Gemini App instead of built-in image-generator for creating and editing images.',
    'zh-HK': '使用 Gemini App 取代內建生圖工具進行圖片生成與編輯。',
    'zh-CN': '使用 Gemini App 替代内置生图工具进行图像生成与编辑。',
  }),
  featureMusicLabel: Object.freeze({
    en: 'Music Generation (Lyria)',
    'zh-HK': '音樂生成（Lyria）',
    'zh-CN': '音乐生成（Lyria）',
  }),
  featureMusicDesc: Object.freeze({
    en: 'Use Gemini App native Lyria 3.5 to generate full MP3/MP4 music tracks with album cover art.',
    'zh-HK': '使用 Gemini App 原生 Lyria 3.5 生成完整 MP3/MP4 音樂及專輯封面。',
    'zh-CN': '使用 Gemini App 原生 Lyria 3.5 生成完整 MP3/MP4 音乐及专辑封面。',
  }),
  featureVideoLabel: Object.freeze({
    en: 'Video & GIF Generation (Veo)',
    'zh-HK': '影片及 GIF 生成（Veo）',
    'zh-CN': '视频与 GIF 生成（Veo）',
  }),
  featureVideoDesc: Object.freeze({
    en: 'Use Gemini App native Veo to generate 16:9 / 9:16 MP4 videos with audio or animated GIFs (non-temporary chat with best-effort cleanup).',
    'zh-HK': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 含音訊 MP4 影片或動態 GIF（需非暫時對話輪詢，完成後會盡力自動清理）。',
    'zh-CN': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 带音频 MP4 视频或动态 GIF（需非临时对话轮询，完成后尽力自动清理）。',
  }),
  featureSearchLabel: Object.freeze({
    en: 'Google Search',
    'zh-HK': 'Google 搜尋',
    'zh-CN': 'Google 搜索',
  }),
  featureSearchDesc: Object.freeze({
    en: 'Use Gemini App instead of built-in web search for live search queries with citations.',
    'zh-HK': '使用 Gemini App 取代內建網頁搜尋，取得即時搜尋結果與來源引用。',
    'zh-CN': '使用 Gemini App 替代内置网页搜索，获取实时搜索结果与来源引用。',
  }),
  featureYoutubeLabel: Object.freeze({
    en: 'YouTube Summary',
    'zh-HK': 'YouTube 總結',
    'zh-CN': 'YouTube 总结',
  }),
  featureYoutubeDesc: Object.freeze({
    en: 'Opt-in: summarize public YouTube videos via Gemini App (non-temporary chat with best-effort cleanup; untrusted video content can carry prompt-injection risks when Workspace extensions are connected).',
    'zh-HK': '自選開啟：透過 Gemini App 總結公開 YouTube 影片（非暫時對話並盡力清理；連接 Workspace 擴充時不受信任影片內容可能存在提示詞注入風險）。',
    'zh-CN': '按需开启：通过 Gemini App 总结公开 YouTube 视频（非临时对话并尽力清理；连接 Workspace 扩展时不受信任的视频内容可能存在提示词注入风险）。',
  }),
  workerSection: Object.freeze({
    en: 'Worker Subagent',
    'zh-HK': 'Worker 子代理',
    'zh-CN': 'Worker 子代理',
  }),
  workerDefaultModel: Object.freeze({
    en: 'Default model',
    'zh-HK': '預設模型',
    'zh-CN': '默认模型',
  }),
  workerDefaultModelDesc: Object.freeze({
    en: 'Used when gemini-app-worker runs without an explicit model.',
    'zh-HK': '當 gemini-app-worker 未指定模型時預設使用。',
    'zh-CN': '当 gemini-app-worker 未指定模型时默认使用。',
  }),
  workerDefaultModelAria: Object.freeze({
    en: 'Worker subagent default model',
    'zh-HK': 'Worker 子代理預設模型',
    'zh-CN': 'Worker 子代理默认模型',
  }),
  workerAutoByPlan: Object.freeze({
    en: 'Auto (by plan)',
    'zh-HK': '自動（按方案）',
    'zh-CN': '自动（按方案）',
  }),
  workerAutoByPlanResolved: Object.freeze({
    en: 'Auto (by plan: {model})',
    'zh-HK': '自動（按方案：{model}）',
    'zh-CN': '自动（按方案：{model}）',
  }),
  workerModelUnavailableOpt: Object.freeze({
    en: '{model} (unavailable on this plan)',
    'zh-HK': '{model}（目前方案不適用）',
    'zh-CN': '{model}（当前方案不可用）',
  }),
  workerModelFallbackNote: Object.freeze({
    en: 'Saved model "{saved}" is unavailable on {tier}; currently falling back to {fallback}.',
    'zh-HK': '已儲存模型「{saved}」在 {tier} 不適用，目前暫時回退至 {fallback}。',
    'zh-CN': '已保存模型“{saved}”在 {tier} 中不可用，当前回退至 {fallback}。',
  }),
  thisPlan: Object.freeze({
    en: 'this plan',
    'zh-HK': '目前方案',
    'zh-CN': '当前方案',
  }),
  usageAndModelsSection: Object.freeze({
    en: 'Usage & Models',
    'zh-HK': '額度與模型',
    'zh-CN': '额度与模型',
  }),
  refreshing: Object.freeze({
    en: 'Refreshing…',
    'zh-HK': '重新整理中…',
    'zh-CN': '刷新中…',
  }),
  refresh: Object.freeze({
    en: 'Refresh',
    'zh-HK': '重新整理',
    'zh-CN': '刷新',
  }),
  availableModelsSummary: Object.freeze({
    en: 'Available models ({count})',
    'zh-HK': '可用模型（{count}）',
    'zh-CN': '可用模型（{count}）',
  }),
  tierNotConfirmedDesc: Object.freeze({
    en: 'Subscription tier not yet confirmed. Click Refresh to detect eligible models.',
    'zh-HK': '訂閱方案尚未確認，按「重新整理」即可偵測可用模型。',
    'zh-CN': '订阅方案尚未确认，点击“刷新”即可检测可用模型。',
  }),
  clickRefreshQuota: Object.freeze({
    en: 'Click Refresh to fetch live Google Gemini rolling usage windows.',
    'zh-HK': '按「重新整理」即可讀取即時 Google Gemini 滾動額度視窗。',
    'zh-CN': '点击“刷新”即可获取实时 Google Gemini 滚动额度窗口。',
  }),
  quotaUsageWindow: Object.freeze({
    en: 'Usage window',
    'zh-HK': '使用視窗',
    'zh-CN': '使用窗口',
  }),
  quotaPercentLeft: Object.freeze({
    en: '{pct}% left',
    'zh-HK': '剩餘 {pct}%',
    'zh-CN': '剩余 {pct}%',
  }),
  quotaResets: Object.freeze({
    en: 'resets {reset}',
    'zh-HK': '重置於 {reset}',
    'zh-CN': '重置于 {reset}',
  }),
  quotaAvailable: Object.freeze({
    en: 'Available',
    'zh-HK': '可用',
    'zh-CN': '可用',
  }),
  footerNote: Object.freeze({
    en: 'Official Google OAuth + native HTTP/2. Zero browser cookies or Keychain scraping. Unofficial interoperability tool.',
    'zh-HK': '官方 Google OAuth + 原生 HTTP/2，絕不讀取瀏覽器 Cookie 或鑰匙圈。非官方互通工具。',
    'zh-CN': '官方 Google OAuth + 原生 HTTP/2，不读取浏览器 Cookie 或钥匙串。非官方互通工具。',
  }),
  bannerSignedInAs: Object.freeze({
    en: 'Signed in as {email}.',
    'zh-HK': '已登入為 {email}。',
    'zh-CN': '已登录为 {email}。',
  }),
  bannerSignedIn: Object.freeze({
    en: 'Signed in to Google Gemini.',
    'zh-HK': '已登入 Google Gemini。',
    'zh-CN': '已登录 Google Gemini。',
  }),
  bannerOperationFailed: Object.freeze({
    en: 'Operation failed',
    'zh-HK': '操作失敗',
    'zh-CN': '操作失败',
  }),
  bannerRequestFailed: Object.freeze({
    en: 'Request failed',
    'zh-HK': '請求失敗',
    'zh-CN': '请求失败',
  }),
  bannerOperationCancelled: Object.freeze({
    en: 'Operation was cancelled.',
    'zh-HK': '操作已取消。',
    'zh-CN': '操作已取消。',
  }),
  bannerUntrustedOpenUrl: Object.freeze({
    en: 'Refused to open an untrusted sign-in URL.',
    'zh-HK': '已拒絕開啟不受信任的登入網址。',
    'zh-CN': '已拒绝打开不受信任的登录链接。',
  }),
  bannerBrowserDidNotOpen: Object.freeze({
    en: 'Browser did not auto-open. Click "Copy Link" below and open it in your browser.',
    'zh-HK': '瀏覽器未自動開啟，請點擊下方「複製連結」並在瀏覽器中開啟。',
    'zh-CN': '浏览器未自动打开，请点击下方“复制链接”并在浏览器中打开。',
  }),
  bannerUntrustedCopyUrl: Object.freeze({
    en: 'Refused to copy an untrusted sign-in URL.',
    'zh-HK': '已拒絕複製不受信任的登入網址。',
    'zh-CN': '已拒绝复制不受信任的登录链接。',
  }),
  bannerUrlCopied: Object.freeze({
    en: 'Sign-in URL copied to clipboard.',
    'zh-HK': '已複製登入連結至剪貼簿。',
    'zh-CN': '已复制登录链接到剪贴板。',
  }),
  bannerClipboardBlocked: Object.freeze({
    en: 'Clipboard access is blocked here. Select and copy the sign-in URL below.',
    'zh-HK': '目前環境已封鎖剪貼簿存取，請直接選取並複製下方的登入網址。',
    'zh-CN': '当前环境已限制剪贴板访问，请直接选中并复制下方登录链接。',
  }),
  bannerLoadStatusFailed: Object.freeze({
    en: 'Could not load account status.',
    'zh-HK': '無法載入帳號狀態。',
    'zh-CN': '无法加载账号状态。',
  }),
  bannerHostConnectFailed: Object.freeze({
    en: 'Failed to connect to host: {detail}',
    'zh-HK': '無法連線到宿主環境：{detail}',
    'zh-CN': '无法连接到宿主环境：{detail}',
  }),
  unknownError: Object.freeze({
    en: 'unknown error',
    'zh-HK': '未知錯誤',
    'zh-CN': '未知错误',
  }),
});

export const SERIALIZED_I18N = JSON.stringify(ACCOUNT_APP_I18N).replace(/<\//g, '<\\/');
