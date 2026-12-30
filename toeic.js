/* ==========================================================================
   TOEIC 929-WORD AUDIO TRAINER MODULE (Fixed & Upgraded for Tyler Captain Hub)
   Fixes:
   1. Eliminated ReferenceError (typedVal) crash in Learn submit/dont-know
   2. Per-play TTS fallback (never permanently locks out 18 MP3 tracks)
   3. Whitespace-normalized spelling matching (multi-word phrases)
   4. Paginated (60/page) + debounced + XSS-safe 929-word library rendering
   5. Shared YouTube IFrame API loader (zero conflict with Video Listening)
   6. Unified GitHub Gist sync hooks + zero external CDN dependencies
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEY = 'toeic_audio_srs_v1';
  const YT_CACHE_KEY = 'toeic_yt_examples_v1';
  const DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbz1_DvryMQwzUDQLqYuQKsqyX0BDK345rGfb6xVRB1cFT1aZKc6qHrv1ayFGtUkSpU/exec';
  const DEFAULT_SHEET_USER = 'Tyler';
  const SRS_INTERVALS = [1, 3, 7, 14];
  const PAGE_SIZE = 60;

  let RAW_WORDS = [];
  let WORD_EXAMPLES = {};
  let YT_EXAMPLES = {};
  let SHUFFLED_ORDER = [];
  let VOCAB = [];
  let VOCAB_BY_ID = new Map();
  let INTERLEAVED_VOCAB = [];
  let loaded = false;

  // UI state
  let activeSubTab = 'learn'; // learn | quiz | library
  let learnIdx = 0;
  let learnRevealed = false;
  let learnHintShown = false;
  let learnResult = null;

  let quizMode = 'meaning'; // meaning | spelling
  let quizQueue = [];
  let quizIdx = 0;
  let quizAnswered = false;
  let quizScore = { right: 0, wrong: 0 };
  let quizOptions = [];

  let libFilter = 'all';
  let libLimit = PAGE_SIZE;
  let libSearchTimer = null;

  // Audio playback state (MP3 tracks A.mp3 ~ UVW.mp3 + per-play TTS fallback)
  let audioEl = null;
  const customAudioMap = {};
  let currentTrack = '';
  let stopGuardInterval = null;
  let activeEndSec = 0;
  let isPlayingSegment = false;

  // Example modal state
  let exModalSource = 'learn';
  let exCurrentWord = null;
  const EX_SPEED_STEPS = [0.25, 0.5, 0.75, 1.0, 1.25];
  let exSpeed = 1.0;
  let exShowEn = false;
  let exShowZh = false;
  let exYtPlayer = null;
  let exYtReady = false;
  let exYtPlaying = false;
  let exYtTimer = null;

  const $ = (id) => document.getElementById(id);

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function normalizeWordInput(s) {
    return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function getLocalDateStr(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function addDays(dateStr, days) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }

  function defaultState() {
    return {
      currentDay: 1,
      virtualDate: getLocalDateStr(0),
      progress: {},
      dailyDone: {},
      checkIns: [],
      isSimulatedDate: false,
      gasUrl: DEFAULT_GAS_URL,
      userName: DEFAULT_SHEET_USER,
      userToken: '',
      updatedAt: 0
    };
  }

  let state = defaultState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = { ...defaultState(), ...parsed };
      if (!state.gasUrl || !String(state.gasUrl).startsWith('https://script.google.com/')) state.gasUrl = DEFAULT_GAS_URL;
      if (!state.userName || !String(state.userName).trim()) state.userName = DEFAULT_SHEET_USER;
    }
  } catch (e) {}

  // Support 1-tap cross-device magic sync link (?tsync=<token>[&tuser=<sheetName>])
  try {
    const sp = new URLSearchParams(location.search);
    const tsync = (sp.get('tsync') || '').trim();
    const tuser = (sp.get('tuser') || '').trim();
    if (tsync && tsync.length >= 8) {
      state.userToken = tsync;
      if (tuser) state.userName = tuser;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      sp.delete('tsync');
      sp.delete('tuser');
      const cleanQs = sp.toString();
      const cleanUrl = location.pathname + (cleanQs ? '?' + cleanQs : '') + (location.hash || '');
      history.replaceState(null, '', cleanUrl);
    }
  } catch (e) {}

  const realToday = getLocalDateStr(0);
  if (!state.isSimulatedDate && (!state.virtualDate || state.virtualDate < realToday)) {
    state.virtualDate = realToday;
  }

  // --- Google Sheets (Apps Script) Sync State ---
  let sheetStatus = { kind: 'idle', text: '載入試算表與 YouTube 例句中…' };
  let pushDebounce = null;
  let hasPendingPush = false;
  let isPushing = false;
  let queuedPushAfterCurrent = false;
  const dirtyWordIds = new Set();

  function markWordDirty(wordId) {
    if (wordId) dirtyWordIds.add(Number(wordId));
  }

  function getYtExampleCount() {
    return Object.keys(YT_EXAMPLES || {}).length;
  }

  function updateSheetStatusUI() {
    const ytCnt = getYtExampleCount();
    const pill = $('toeicSheetStatusPill');
    const dot = $('toeicSheetDot');
    const txt = $('toeicSheetStatusText');
    const modalMsg = $('toeicSheetsModalStatus');
    const ytBadge = $('toeicYtCountBadge');
    if (ytBadge) ytBadge.textContent = `${ytCnt} 則 YT 原音例句`;
    if (txt) txt.textContent = sheetStatus.text;
    if (dot) {
      dot.style.background = sheetStatus.kind === 'ok'
        ? 'var(--brand-bright)'
        : (sheetStatus.kind === 'syncing' ? 'var(--amber)' : (sheetStatus.kind === 'warn' ? 'var(--user-orange)' : 'var(--muted)'));
    }
    if (pill) pill.title = `目前共 ${ytCnt} 則 YouTube 真人原音例句・點擊同步或設定`;
    if (modalMsg) modalMsg.textContent = `${sheetStatus.text}（目前共 ${ytCnt} 則 YouTube 原音例句）`;
    if ($('toeicSheetTokenInput') && document.activeElement !== $('toeicSheetTokenInput')) {
      $('toeicSheetTokenInput').value = state.userToken || '';
    }
    if ($('toeicGasUrlInput') && document.activeElement !== $('toeicGasUrlInput')) {
      $('toeicGasUrlInput').value = state.gasUrl || DEFAULT_GAS_URL;
    }
    if ($('toeicSheetUserInput') && document.activeElement !== $('toeicSheetUserInput')) {
      $('toeicSheetUserInput').value = state.userName || DEFAULT_SHEET_USER;
    }
  }

  function setSheetStatus(kind, text) {
    sheetStatus = { kind, text };
    updateSheetStatusUI();
  }

  function notifyHost(triggerCloud) {
    if (window.TylerApp && typeof window.TylerApp.onToeicUpdated === 'function') {
      window.TylerApp.onToeicUpdated(!!triggerCloud);
    }
  }

  function toast(msg, type) {
    if (window.TylerApp && typeof window.TylerApp.showToast === 'function') {
      window.TylerApp.showToast(msg, type);
    }
  }

  function saveState(triggerCloud = true) {
    state.updatedAt = Date.now();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
    updateStats();
    notifyHost(triggerCloud);
    if (triggerCloud) schedulePushToSheets();
  }

  // --- Data Loader ---
  async function loadVocabData() {
    if (loaded) return;
    const res = await fetch('./data/vocab.json');
    if (!res.ok) throw new Error('無法載入 data/vocab.json');
    const data = await res.json();
    RAW_WORDS = data.RAW_WORDS || [];
    WORD_EXAMPLES = data.WORD_EXAMPLES || {};
    YT_EXAMPLES = data.YT_EXAMPLES || {};
    try {
      const cachedYt = localStorage.getItem(YT_CACHE_KEY);
      if (cachedYt) {
        const parsedYt = JSON.parse(cachedYt);
        if (parsedYt && typeof parsedYt === 'object') Object.assign(YT_EXAMPLES, parsedYt);
      }
    } catch (_) {}
    SHUFFLED_ORDER = data.SHUFFLED_ORDER || [];

    VOCAB = RAW_WORDS.map((item) => ({
      id: item[0],
      word: item[1],
      zh: item[2],
      track: item[3],
      letter: item[1].charAt(0).toUpperCase(),
      start: item[4],
      enEnd: item[5],
      end: item[6]
    }));
    VOCAB_BY_ID = new Map(VOCAB.map((w) => [w.id, w]));
    INTERLEAVED_VOCAB = SHUFFLED_ORDER.map((id) => VOCAB_BY_ID.get(id)).filter(Boolean);
    if (!INTERLEAVED_VOCAB.length) INTERLEAVED_VOCAB = [...VOCAB];
    loaded = true;
    populateLetterFilter();
    updateStats();
    updateSheetStatusUI();
  }

  // --- Google Sheets Bidirectional Sync + Auto 3-Day YouTube Examples Pull ---
  function mergeYtExamples(remoteMap) {
    if (!remoteMap || typeof remoteMap !== 'object') return 0;
    const before = getYtExampleCount();
    Object.assign(YT_EXAMPLES, remoteMap);
    try { localStorage.setItem(YT_CACHE_KEY, JSON.stringify(YT_EXAMPLES)); } catch (_) {}
    return Math.max(0, getYtExampleCount() - before);
  }

  function buildIncrementalUpdates(ids) {
    const statusMap = { learning: '學習中', wrong: '錯題', mastered: '已精熟' };
    const updates = [];
    ids.forEach((id) => {
      const p = state.progress[id];
      if (!p) return;
      updates.push([
        id,
        statusMap[p.status] || '學習中',
        p.box || 0,
        p.wrongCount || 0,
        p.nextReview || '',
        p.lastPracticed || ''
      ]);
    });
    return updates;
  }

  async function pullYtExamplesOnly() {
    if (!state.gasUrl) return false;
    try {
      const res = await fetch(state.gasUrl, { redirect: 'follow', cache: 'no-store' });
      const json = await res.json();
      if (json && json.ytExamples && typeof json.ytExamples === 'object') {
        mergeYtExamples(json.ytExamples);
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function pullFromSheets(silent = false) {
    if (!state.gasUrl) return false;
    setSheetStatus('syncing', '同步 Google 試算表與 YouTube 例句中…');
    const user = (state.userName || DEFAULT_SHEET_USER).trim();
    const token = (state.userToken || '').trim();

    try {
      // If user hasn't configured their Sheet sync token yet on this device, still pull all YouTube examples!
      if (!token) {
        const gotYt = await pullYtExamplesOnly();
        const cnt = getYtExampleCount();
        setSheetStatus(gotYt ? 'warn' : 'idle', gotYt ? `已同步 ${cnt} 則 YT 原音例句（點此綁定試算表進度）` : '尚未綁定試算表同步碼');
        if (!silent) toast(`已更新 ${cnt} 則 YouTube 原音例句；貼上試算表同步碼即可同步個人進度`);
        return gotYt;
      }

      const uParam = `?user=${encodeURIComponent(user)}&token=${encodeURIComponent(token)}`;
      const res = await fetch(state.gasUrl + uParam, { redirect: 'follow', cache: 'no-store' });
      const json = await res.json();

      if (json && (json.error === 'unauthorized' || json.error === 'invite_required' || json.error === 'invalid_user')) {
        await pullYtExamplesOnly();
        const cnt = getYtExampleCount();
        setSheetStatus('warn', `已更新 ${cnt} 則 YT 例句（同步碼不符，請點設定檢查）`);
        if (!silent) toast('試算表同步碼不符（YouTube 例句已更新），請在設定確認原本的同步碼', 'error');
        return false;
      }

      if (!json || !json.ok || !Array.isArray(json.rows)) throw new Error('試算表回傳格式異常');

      const revStatus = { '學習中': 'learning', '錯題': 'wrong', '已精熟': 'mastered' };
      const remoteProg = {};
      json.rows.forEach((r) => {
        const id = Number(r[0]);
        const st = String(r[4] || '').trim();
        if (id >= 1 && id <= (VOCAB.length || 929) && st && st !== '未學') {
          remoteProg[id] = {
            status: revStatus[st] || 'learning',
            box: Number(r[5]) || 0,
            wrongCount: Number(r[6]) || 0,
            nextReview: r[7] ? String(r[7]).slice(0, 10) : state.virtualDate,
            lastPracticed: r[8] ? String(r[8]).slice(0, 10) : state.virtualDate
          };
        }
      });

      // Merge remote rows into state (prefer newer lastPracticed or higher box)
      Object.keys(remoteProg).forEach((idStr) => {
        const a = state.progress[idStr];
        const b = remoteProg[idStr];
        if (!a || (b.lastPracticed || '') > (a.lastPracticed || '') || (b.box || 0) > (a.box || 0)) {
          state.progress[idStr] = { ...b };
        }
      });

      if ((!Array.isArray(state.checkIns) || state.checkIns.length === 0) && Object.keys(remoteProg).length > 0) {
        const byDate = {};
        Object.entries(remoteProg).forEach(([idStr, info]) => {
          const d = info.lastPracticed || state.virtualDate;
          if (!byDate[d]) byDate[d] = [];
          byDate[d].push(Number(idStr));
        });
        const sortedDates = Object.keys(byDate).sort();
        state.checkIns = sortedDates.map((d, i) => ({ date: d, dayNum: i + 1, wordIds: byDate[d] }));
        sortedDates.forEach((d) => { state.dailyDone[d] = [...byDate[d]]; });
      }

      if (json.ytExamples && typeof json.ytExamples === 'object') {
        mergeYtExamples(json.ytExamples);
      }

      saveState(false);
      if (activeSubTab === 'learn') renderLearn();
      if (activeSubTab === 'quiz') { if (!quizQueue.length) startQuiz(false); else renderQuiz(); }
      if (activeSubTab === 'library') renderLibrary(false);

      const hhmm = new Date().toTimeString().slice(0, 5);
      const cnt = getYtExampleCount();
      setSheetStatus('ok', `試算表已同步 ${hhmm} · ${cnt} 則 YT 原音例句`);
      if (!silent) toast(`Google 試算表同步完成！已載入 ${cnt} 則 YouTube 原音例句`, 'success');
      return true;
    } catch (e) {
      await pullYtExamplesOnly();
      const cnt = getYtExampleCount();
      setSheetStatus('warn', `離線或連線異常（本機快取 ${cnt} 則 YT 例句）`);
      if (!silent) toast('讀取 Google 試算表失敗，請確認網路與同步設定', 'error');
      return false;
    }
  }

  function schedulePushToSheets() {
    if (!state.gasUrl || !state.userToken) return;
    hasPendingPush = true;
    clearTimeout(pushDebounce);
    pushDebounce = setTimeout(() => pushToSheets(true, false), 3000);
  }

  async function pushToSheets(silent = false, forceFull = false) {
    if (!state.gasUrl) return false;
    if (!state.userToken) {
      if (!silent) toast('請先在設定貼上 Google 試算表同步碼，才能寫回雲端試算表', 'error');
      return false;
    }
    if (isPushing) { queuedPushAfterCurrent = true; return false; }
    isPushing = true;
    hasPendingPush = false;
    setSheetStatus('syncing', '寫入 Google 試算表中…');
    const user = (state.userName || DEFAULT_SHEET_USER).trim();
    try {
      const useIncremental = !forceFull && dirtyWordIds.size > 0 && dirtyWordIds.size < 100;
      const sentIds = useIncremental ? new Set(dirtyWordIds) : null;
      const bodyObj = useIncremental
        ? { action: 'updateRows', user, token: state.userToken, updates: buildIncrementalUpdates(sentIds) }
        : { action: 'update', user, token: state.userToken, rows: buildExportRows().slice(1) };

      const res = await fetch(state.gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(bodyObj)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      if (json && json.ok) {
        if (sentIds) sentIds.forEach(id => dirtyWordIds.delete(id));
        else dirtyWordIds.clear();
        const hhmm = new Date().toTimeString().slice(0, 5);
        setSheetStatus('ok', `試算表已同步 ${hhmm} · ${getYtExampleCount()} 則 YT 原音例句`);
        if (!silent) toast('已成功將多益進度寫回 Google 試算表！', 'success');
        return true;
      }
      throw new Error((json && json.error) || 'sync_failed');
    } catch (e) {
      setSheetStatus('warn', `試算表寫入失敗（${e.message || '請確認同步碼'}）`);
      if (!silent) toast('試算表寫入失敗：' + (e.message === 'unauthorized' ? '同步碼不符，請確認設定' : e.message), 'error');
      return false;
    } finally {
      isPushing = false;
      if (queuedPushAfterCurrent) {
        queuedPushAfterCurrent = false;
        schedulePushToSheets();
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && hasPendingPush && state.gasUrl && state.userToken) {
      const user = (state.userName || DEFAULT_SHEET_USER).trim();
      const useIncremental = dirtyWordIds.size > 0 && dirtyWordIds.size < 100;
      const bodyObj = useIncremental
        ? { action: 'updateRows', user, token: state.userToken, updates: buildIncrementalUpdates(dirtyWordIds) }
        : { action: 'update', user, token: state.userToken, rows: buildExportRows().slice(1) };
      if (navigator.sendBeacon) {
        navigator.sendBeacon(state.gasUrl, new Blob([JSON.stringify(bodyObj)], { type: 'text/plain;charset=utf-8' }));
        hasPendingPush = false;
        dirtyWordIds.clear();
      }
    }
  });

  // --- Audio Playback (Per-play fallback; never permanently locks MP3s!) ---
  function getToeicSpeed() {
    const sel = $('toeicSpeedSelect');
    return sel ? (parseFloat(sel.value) || 1.0) : 1.0;
  }

  function updatePlayVisual(playing) {
    const orb = $('toeicMainPlayBtn');
    if (orb) orb.classList.toggle('pulse-green', playing);
  }

  function stopAudio() {
    if (stopGuardInterval) { clearInterval(stopGuardInterval); stopGuardInterval = null; }
    if (audioEl) { try { audioEl.pause(); } catch (e) {} }
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    isPlayingSegment = false;
    updatePlayVisual(false);
  }

  function speakTts(wordObj, mode) {
    if (!window.speechSynthesis) {
      toast('瀏覽器不支援語音朗讀，請確認網路連線載入 MP3', 'error');
      return;
    }
    stopAudio();
    isPlayingSegment = true;
    updatePlayVisual(true);
    const spd = getToeicSpeed();
    const list = [];
    if (mode === 'en' || mode === 'full') {
      const u = new SpeechSynthesisUtterance(wordObj.word);
      u.lang = 'en-US'; u.rate = spd;
      list.push(u);
    }
    if (mode === 'zh' || mode === 'full') {
      const u = new SpeechSynthesisUtterance(wordObj.zh);
      u.lang = 'zh-TW'; u.rate = spd;
      list.push(u);
    }
    if (!list.length) { stopAudio(); return; }
    list[list.length - 1].onend = () => { isPlayingSegment = false; updatePlayVisual(false); };
    list[list.length - 1].onerror = () => { isPlayingSegment = false; updatePlayVisual(false); };
    list.forEach(u => window.speechSynthesis.speak(u));
  }

  function playSegment(wordObj, startSec, endSec, mode = 'full') {
    if (!audioEl) audioEl = $('toeicAudioEl');
    stopAudio();
    const track = wordObj.track || 'A';
    const targetUrl = customAudioMap[track] || `./audio/${track}.mp3`;
    activeEndSec = endSec;
    const speed = getToeicSpeed();

    const startPlay = () => {
      audioEl.playbackRate = speed;
      try { audioEl.currentTime = startSec; } catch (e) {}
      const p = audioEl.play();
      isPlayingSegment = true;
      updatePlayVisual(true);

      const onPlaying = () => {
        audioEl.removeEventListener('playing', onPlaying);
        if (Math.abs(audioEl.currentTime - startSec) > 0.35) {
          try { audioEl.currentTime = startSec; } catch (e) {}
        }
      };
      audioEl.addEventListener('playing', onPlaying);

      stopGuardInterval = setInterval(() => {
        if (!isPlayingSegment) { clearInterval(stopGuardInterval); stopGuardInterval = null; return; }
        if (audioEl.currentTime >= activeEndSec || audioEl.ended) stopAudio();
      }, 35);

      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          stopAudio();
          // Non-permanent fallback for this single play if autoplay/MP3 fails
        });
      }
    };

    const onErr = () => {
      audioEl.removeEventListener('error', onErr);
      // Per-play TTS fallback (never permanently locks out MP3 tracks!)
      speakTts(wordObj, mode);
    };

    if (currentTrack !== track || !audioEl.src) {
      currentTrack = track;
      audioEl.src = targetUrl;
      audioEl.addEventListener('error', onErr, { once: true });
      const onMeta = () => {
        audioEl.removeEventListener('loadedmetadata', onMeta);
        audioEl.removeEventListener('error', onErr);
        startPlay();
      };
      audioEl.addEventListener('loadedmetadata', onMeta, { once: true });
      audioEl.load();
    } else if (audioEl.readyState >= 1) {
      startPlay();
    } else {
      audioEl.addEventListener('error', onErr, { once: true });
      const onMeta = () => {
        audioEl.removeEventListener('loadedmetadata', onMeta);
        audioEl.removeEventListener('error', onErr);
        startPlay();
      };
      audioEl.addEventListener('loadedmetadata', onMeta, { once: true });
      audioEl.load();
    }
  }

  function playEnglishOnly(w) { playSegment(w, w.start, w.enEnd, 'en'); }
  function playChineseOnly(w) { playSegment(w, w.enEnd, w.end, 'zh'); }
  function playFull(w) { playSegment(w, w.start, w.end, 'full'); }

  // --- SRS & Check-In Logic ---
  function getTodayCheckIn() {
    if (!Array.isArray(state.checkIns)) state.checkIns = [];
    return state.checkIns.find(c => c.date === state.virtualDate) || null;
  }

  function performCheckIn() {
    const existing = getTodayCheckIn();
    if (existing) return existing;
    const assigned = new Set();
    (state.checkIns || []).forEach(c => (c.wordIds || []).forEach(id => assigned.add(id)));
    Object.keys(state.progress || {}).forEach(id => assigned.add(Number(id)));

    const unlearned = INTERLEAVED_VOCAB.filter(w => !assigned.has(w.id));
    if (!unlearned.length) {
      toast(`太神了！全部 ${VOCAB.length} 個多益單字都已領取完畢！`, 'success');
      return null;
    }
    const batch = unlearned.slice(0, 10).map(w => w.id);
    const dayNum = (state.checkIns || []).length + 1;
    const entry = { date: state.virtualDate, dayNum, wordIds: batch };
    state.checkIns.push(entry);
    state.currentDay = dayNum;
    saveState(true);
    return entry;
  }

  function getDayWords() {
    const ci = getTodayCheckIn();
    if (!ci) return [];
    return (ci.wordIds || []).map(id => VOCAB_BY_ID.get(id)).filter(Boolean);
  }

  function getDueWords(includeToday = false) {
    const today = state.virtualDate;
    return VOCAB.filter(w => {
      const p = state.progress[w.id];
      if (!p) return false;
      if (p.status === 'mastered' && p.nextReview > today) return false;
      if (includeToday) return true;
      return p.status === 'wrong' || p.nextReview <= today;
    });
  }

  function getSummary() {
    const learned = Object.keys(state.progress || {}).length;
    const wrong = VOCAB.filter(w => state.progress[w.id]?.status === 'wrong').length;
    const mastered = VOCAB.filter(w => state.progress[w.id]?.status === 'mastered').length;
    const due = getDueWords(false).length;
    const ci = getTodayCheckIn();
    const dayWords = getDayWords();
    const doneToday = ci ? dayWords.filter(w => (state.dailyDone[ci.date] || []).includes(w.id)).length : 0;
    const remainingNew = ci ? Math.max(0, dayWords.length - doneToday) : 10;
    const pendingWord = ci ? dayWords.find(w => !(state.dailyDone[ci.date] || []).includes(w.id)) : (INTERLEAVED_VOCAB[0] || null);
    return {
      totalWords: VOCAB.length || 929,
      learned, wrong, mastered, due,
      checkInDays: (state.checkIns || []).length,
      remainingNew,
      checkedInToday: !!ci,
      pendingWord
    };
  }

  function updateStats() {
    const s = getSummary();
    if ($('toeicStatDay')) $('toeicStatDay').textContent = `簽到 ${s.checkInDays} 天`;
    if ($('toeicStatLearned')) $('toeicStatLearned').textContent = `${s.learned}`;
    if ($('toeicStatWrong')) $('toeicStatWrong').textContent = String(s.wrong);
    if ($('toeicStatMastered')) $('toeicStatMastered').textContent = String(s.mastered);
    if ($('toeicBadgeNew')) $('toeicBadgeNew').textContent = String(s.remainingNew);
    if ($('toeicBadgeDue')) $('toeicBadgeDue').textContent = String(s.due);
  }

  function saveLearnProgress(wordId, isKnown) {
    const today = state.virtualDate;
    const prev = state.progress[wordId] || { wrongCount: 0, learnedDate: today };
    state.progress[wordId] = {
      ...prev,
      status: isKnown ? 'learning' : 'wrong',
      box: isKnown ? 1 : 0,
      nextReview: addDays(today, 1),
      lastPracticed: today,
      wrongCount: isKnown ? prev.wrongCount : (prev.wrongCount || 0) + 1
    };
    markWordDirty(wordId);
    saveState(true);
  }

  // --- TAB 1: DAILY NEW WORDS ---
  function renderCheckInLog() {
    const listEl = $('toeicCheckInList');
    if (!listEl) return;
    const logs = [...(state.checkIns || [])].reverse();
    if (!logs.length) {
      listEl.innerHTML = '<div class="hint-line" style="text-align:center;padding:12px;">尚未有簽到紀錄，點擊上方「立即簽到」即可開始！</div>';
      return;
    }
    listEl.innerHTML = logs.map(c => {
      const words = (c.wordIds || []).map(id => escapeHtml(VOCAB_BY_ID.get(id)?.word || `#${id}`)).join(', ');
      const doneCnt = (c.wordIds || []).filter(id => state.progress[id]).length;
      return `
        <div style="padding:10px 0;border-bottom:1px solid var(--border);display:flex;flex-direction:column;gap:4px;">
          <div class="row" style="justify-content:space-between;">
            <strong style="font-size:13px;">第 ${c.dayNum} 次簽到（${escapeHtml(c.date)}）</strong>
            <span class="badge">${doneCnt} / ${(c.wordIds || []).length} 已練</span>
          </div>
          <div class="hint-line">${words}</div>
        </div>
      `;
    }).join('');
  }

  function renderLearn() {
    renderCheckInLog();
    const box = $('toeicLearnCard');
    if (!box) return;
    const ci = getTodayCheckIn();

    if (!ci) {
      const learnedCnt = Object.keys(state.progress || {}).length;
      const lastCi = (state.checkIns || []).length ? state.checkIns[state.checkIns.length - 1] : null;
      $('toeicLearnHeader').textContent = `今日尚未簽到（${state.virtualDate}）`;
      $('toeicLearnSub').textContent = `累計已學 ${learnedCnt} / ${VOCAB.length} 字`;
      box.innerHTML = `
        <div style="padding:18px 8px;display:flex;flex-direction:column;align-items:center;gap:14px;max-width:420px;margin:0 auto;">
          <div class="toeic-play-orb" style="margin:0;cursor:default;">
            <svg class="ico" style="width:34px;height:34px;" viewBox="0 0 24 24"><path d="M8 2v4M16 2v4M3 10h18"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="m9 16 2 2 4-4"/></svg>
          </div>
          <h2 style="margin:0;font-size:21px;font-weight:900;">簽到領取今日 10 個多益新字</h2>
          <p class="hint-line" style="font-size:13.5px;">
            ${lastCi ? `上次簽到：${escapeHtml(lastCi.date)}（第 ${lastCi.dayNum} 次）` : '系統會穿插字母順序發放 10 個未學單字，先聽真人 MP3 發音再拼字，跳過天數也不會漏字！'}
          </p>
          <button type="button" id="btnToeicCheckIn" class="btn-brand" style="min-width:220px;min-height:48px;border-radius:999px;">
            立即簽到（領取今日 10 字）
          </button>
        </div>
      `;
      $('btnToeicCheckIn').addEventListener('click', () => {
        const created = performCheckIn();
        if (created) {
          renderLearn();
          toast(`簽到成功！已領取第 ${created.dayNum} 組 10 個新字`, 'success');
        }
      });
      return;
    }

    const dayWords = getDayWords();
    const doneSet = new Set(state.dailyDone[ci.date] || []);
    const pending = dayWords.filter(w => !doneSet.has(w.id));

    $('toeicLearnHeader').textContent = `第 ${ci.dayNum} 次簽到（${ci.date}）`;
    $('toeicLearnSub').textContent = `${doneSet.size} / ${dayWords.length} 完成`;

    if (!pending.length) {
      box.innerHTML = `
        <div style="padding:18px 8px;display:flex;flex-direction:column;align-items:center;gap:14px;max-width:440px;margin:0 auto;">
          <span class="badge" style="font-size:13px;padding:6px 14px;">★ 今日任務達陣</span>
          <h2 style="margin:0;font-size:21px;font-weight:900;">第 ${ci.dayNum} 次簽到 10 字已完成！</h2>
          <p class="hint-line" style="font-size:13.5px;">這 10 字已排入「隔天測驗」清單。你現在可以直接進行聽力測驗加強記憶，或再聽一次今日 10 字。</p>
          <div class="row wrap" style="justify-content:center;">
            <button type="button" id="btnToeicGoQuiz" class="btn-brand">立即模擬聽力測驗</button>
            <button type="button" id="btnToeicRedo" class="btn-ghost">再聽一次今日 10 字</button>
          </div>
        </div>
      `;
      $('btnToeicGoQuiz').addEventListener('click', () => { switchSubTab('quiz'); startQuiz(true); });
      $('btnToeicRedo').addEventListener('click', () => {
        state.dailyDone[ci.date] = [];
        learnIdx = 0; learnRevealed = false; learnHintShown = false; learnResult = null;
        saveState(true);
        renderLearn();
      });
      return;
    }

    if (learnIdx >= pending.length) learnIdx = 0;
    const cur = pending[learnIdx];
    const wordMask = cur.word.replace(/[a-zA-Z]/g, '_ ');

    box.innerHTML = `
      <div class="row" style="width:100%;justify-content:space-between;font-size:12px;color:var(--muted);font-weight:700;">
        <span>第 ${doneSet.size + 1} / ${dayWords.length} 題（#${cur.id}）</span>
        <span class="badge gray">聽力盲測・先聽音不看字</span>
      </div>

      <button type="button" id="toeicMainPlayBtn" class="toeic-play-orb">
        <svg class="ico" style="width:34px;height:34px;" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
        <span>聽英文發音</span>
      </button>
      <p class="hint-line">點擊播放真人 MP3（僅播英文發音段）</p>

      ${!learnRevealed ? `
        <div style="width:100%;max-width:460px;display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:6px;">
          ${learnHintShown ? `
            <div style="width:100%;padding:10px 14px;border-radius:12px;background:var(--card-soft);border:1px dashed var(--border-strong);">
              <div class="hint-line">字首與字數提示</div>
              <div style="font-family:ui-monospace,monospace;font-size:17px;font-weight:800;letter-spacing:0.12em;margin-top:2px;">${escapeHtml(cur.word[0])} ${escapeHtml(wordMask.slice(2))}</div>
            </div>
          ` : ''}
          <form id="toeicLearnForm" class="toeic-form-row">
            <input id="toeicLearnInput" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="聽完發音後，打下英文單字…" />
            <button type="submit" class="btn-blue">確定</button>
            <button type="button" id="btnToeicDontKnow" class="btn-orange-soft">不會</button>
          </form>
          ${!learnHintShown ? '<button type="button" id="btnToeicHint" class="btn-ghost btn-xs">顯示字首與字數提示</button>' : ''}
        </div>
      ` : `
        <div class="toeic-result-card ${learnResult && learnResult.isCorrect ? 'ok' : 'err'}" style="margin-top:6px;">
          <div style="font-size:13.5px;font-weight:800;color:${learnResult && learnResult.isCorrect ? 'var(--emerald)' : 'var(--rose)'};">
            ${learnResult && learnResult.isCorrect
              ? '★ 答對了！'
              : (learnResult && learnResult.gaveUp
                  ? '已標記為不會（已加入錯題複習）'
                  : `答錯了（你輸入：${escapeHtml(learnResult ? learnResult.typed : '')}）`)}
          </div>
          <div class="toeic-word-big">${escapeHtml(cur.word)}</div>
          <div class="toeic-zh-big">${escapeHtml(cur.zh)}</div>
          <div class="row wrap" style="justify-content:center;">
            <button type="button" id="btnToeicPlayZh" class="btn-ghost btn-xs">▶ 聽中文解釋</button>
            <button type="button" id="btnToeicPlayFull" class="btn-ghost btn-xs">↺ 完整播放</button>
            <button type="button" id="btnToeicExample" class="btn-orange-soft btn-xs">📖 例句與原音</button>
          </div>
        </div>
        <div class="row wrap" style="justify-content:center;margin-top:4px;">
          ${learnResult && learnResult.isCorrect ? '<button type="button" id="btnToeicUnsure" class="btn-ghost btn-sm">雖然拼對但還不熟（改記錯題）</button>' : ''}
          <button type="button" id="btnToeicNext" class="btn-brand" style="min-width:150px;">下一題 →</button>
        </div>
      `}
    `;

    $('toeicMainPlayBtn').addEventListener('click', () => playEnglishOnly(cur));

    if (!learnRevealed) {
      const inp = $('toeicLearnInput');
      if (inp) inp.focus();
      const hintBtn = $('btnToeicHint');
      if (hintBtn) hintBtn.addEventListener('click', () => { learnHintShown = true; renderLearn(); });

      // FIXED BUG #1: No stray `typedVal` ReferenceError!
      $('toeicLearnForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const typed = inp.value.trim();
        if (!typed) { toast('請先輸入英文單字，或按「不會」'); inp.focus(); return; }
        const isCorrect = normalizeWordInput(typed) === normalizeWordInput(cur.word);
        learnResult = { isCorrect, typed, gaveUp: false };
        learnRevealed = true;
        saveLearnProgress(cur.id, isCorrect);
        playChineseOnly(cur);
        renderLearn();
      });

      $('btnToeicDontKnow').addEventListener('click', () => {
        learnResult = { isCorrect: false, typed: '', gaveUp: true };
        learnRevealed = true;
        saveLearnProgress(cur.id, false);
        playChineseOnly(cur);
        renderLearn();
      });
    } else {
      $('btnToeicPlayZh').addEventListener('click', () => playChineseOnly(cur));
      $('btnToeicPlayFull').addEventListener('click', () => playFull(cur));
      $('btnToeicExample').addEventListener('click', () => openExampleModal(cur, 'learn'));
      const unsureBtn = $('btnToeicUnsure');
      if (unsureBtn) {
        unsureBtn.addEventListener('click', () => {
          saveLearnProgress(cur.id, false);
          learnResult = { isCorrect: false, typed: learnResult.typed, gaveUp: true };
          renderLearn();
        });
      }
      $('btnToeicNext').addEventListener('click', () => {
        const ciNow = getTodayCheckIn();
        const key = ciNow ? ciNow.date : state.virtualDate;
        if (!state.dailyDone[key]) state.dailyDone[key] = [];
        if (!state.dailyDone[key].includes(cur.id)) state.dailyDone[key].push(cur.id);
        learnRevealed = false; learnHintShown = false; learnResult = null;
        saveState(true);
        renderLearn();
      });
    }

    const autoChk = $('toeicAutoPlayChk');
    if (autoChk && autoChk.checked && !learnRevealed && !learnHintShown) {
      playEnglishOnly(cur);
    }
  }

  // --- TAB 2: QUIZ & SPACED REPETITION ---
  function shuffleArr(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function interleaveShuffle(words) {
    const groups = {};
    words.forEach(w => {
      const lt = w.letter || w.word.charAt(0).toUpperCase();
      if (!groups[lt]) groups[lt] = [];
      groups[lt].push(w);
    });
    const letters = shuffleArr(Object.keys(groups));
    letters.forEach(lt => { groups[lt] = shuffleArr(groups[lt]); });
    const out = [];
    let added = true;
    while (added) {
      added = false;
      for (const lt of shuffleArr(letters)) {
        if (groups[lt].length) { out.push(groups[lt].pop()); added = true; }
      }
    }
    return out;
  }

  function prepareQuizQuestion() {
    if (quizIdx >= quizQueue.length) return;
    const target = quizQueue[quizIdx];
    const others = shuffleArr(VOCAB.filter(w => w.id !== target.id)).slice(0, 3);
    quizOptions = shuffleArr([target, ...others]);
  }

  function startQuiz(includeToday = false) {
    const due = getDueWords(includeToday);
    const wrong = due.filter(w => state.progress[w.id]?.status === 'wrong');
    const regular = due.filter(w => state.progress[w.id]?.status !== 'wrong');
    quizQueue = [...interleaveShuffle(wrong), ...interleaveShuffle(regular)];
    quizIdx = 0; quizAnswered = false; quizScore = { right: 0, wrong: 0 };
    prepareQuizQuestion();
    renderQuiz();
  }

  function startFreeReview(limit = 10) {
    const learned = VOCAB.filter(w => !!state.progress[w.id]);
    if (!learned.length) { toast('請先在「今日新字」學習至少 1 個單字'); return; }
    const wrong = learned.filter(w => state.progress[w.id]?.status === 'wrong');
    const others = learned.filter(w => state.progress[w.id]?.status !== 'wrong');
    const pool = [...interleaveShuffle(wrong), ...interleaveShuffle(others)];
    quizQueue = limit === 'all' ? pool : pool.slice(0, Math.min(limit, pool.length));
    quizIdx = 0; quizAnswered = false; quizScore = { right: 0, wrong: 0 };
    prepareQuizQuestion();
    renderQuiz();
  }

  function renderQuiz() {
    const box = $('toeicQuizCard');
    if (!box) return;

    if (!quizQueue.length) {
      const learnedCnt = Object.keys(state.progress || {}).length;
      box.innerHTML = `
        <div style="padding:20px 8px;display:flex;flex-direction:column;align-items:center;gap:14px;max-width:440px;margin:0 auto;">
          <span class="badge gray">複習佇列</span>
          <h2 style="margin:0;font-size:19px;font-weight:900;">目前沒有到期的隔天測驗或錯題</h2>
          <p class="hint-line" style="font-size:13.5px;">
            ${learnedCnt === 0
              ? '請先到「今日新字」簽到學習 10 個單字，隔天就會自動出現在這裡測驗！'
              : `你已完成今日所有到期複習（目前累計學習 ${learnedCnt} 字），隨時可以開啟自由複習！`}
          </p>
          ${learnedCnt > 0 ? `
            <div class="row wrap" style="justify-content:center;">
              <button type="button" id="btnToeicFree10" class="btn-brand">自由複習（隨機 10 題）</button>
              <button type="button" id="btnToeicFreeAll" class="btn-ghost">加練全部已學（${learnedCnt} 字）</button>
            </div>
          ` : ''}
        </div>
      `;
      if (learnedCnt > 0) {
        $('btnToeicFree10').addEventListener('click', () => startFreeReview(10));
        $('btnToeicFreeAll').addEventListener('click', () => startFreeReview('all'));
      }
      return;
    }

    if (quizIdx >= quizQueue.length) {
      box.innerHTML = `
        <div style="padding:20px 8px;display:flex;flex-direction:column;align-items:center;gap:14px;max-width:440px;margin:0 auto;">
          <span class="badge">★ 測驗完成</span>
          <h2 style="margin:0;font-size:21px;font-weight:900;">答對 ${quizScore.right} 題 · 答錯 ${quizScore.wrong} 題</h2>
          <p class="hint-line" style="font-size:13.5px;">
            ${quizScore.wrong > 0 ? '答錯的單字已自動標記為錯題，明天會優先排程複習。' : '全數答對！所有單字的間隔複習天數已自動延長！'}
          </p>
          <div class="row wrap" style="justify-content:center;">
            <button type="button" id="btnToeicFreeAgain" class="btn-brand">繼續自由複習（隨機 10 題）</button>
            <button type="button" id="btnToeicQuizAgain" class="btn-ghost">再測到期與錯題</button>
          </div>
        </div>
      `;
      $('btnToeicFreeAgain').addEventListener('click', () => startFreeReview(10));
      $('btnToeicQuizAgain').addEventListener('click', () => startQuiz(true));
      return;
    }

    const cur = quizQueue[quizIdx];
    const p = state.progress[cur.id] || {};
    const isWrong = p.status === 'wrong';

    box.innerHTML = `
      <div class="row" style="width:100%;justify-content:space-between;font-size:12px;color:var(--muted);font-weight:700;">
        <span>測驗第 ${quizIdx + 1} / ${quizQueue.length} 題</span>
        ${isWrong ? '<span class="badge orange">錯題加強複習</span>' : `<span class="badge blue">間隔複習第 ${(p.box || 0) + 1} 階</span>`}
      </div>

      <button type="button" id="toeicMainPlayBtn" class="toeic-play-orb" style="width:82px;height:82px;min-width:82px;min-height:82px;">
        <svg class="ico" style="width:30px;height:30px;" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
        <span>重聽發音</span>
      </button>
      <p class="hint-line">僅播放英文發音，請選出中文意思或拼出單字</p>

      ${quizMode === 'meaning' ? `
        <div class="toeic-options-grid">
          ${quizOptions.map(opt => `<button type="button" class="toeic-opt-btn" data-opt-id="${opt.id}">${escapeHtml(opt.zh)}</button>`).join('')}
        </div>
      ` : `
        <form id="toeicQuizSpellForm" class="toeic-form-row" style="margin-top:8px;">
          <input id="toeicQuizSpellInput" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="聽完發音後，打下英文單字…" ${quizAnswered ? 'disabled' : ''} />
          ${!quizAnswered ? '<button type="submit" class="btn-blue">確定</button><button type="button" id="btnToeicQuizDontKnow" class="btn-orange-soft">不會</button>' : ''}
        </form>
      `}

      <div id="toeicQuizFeedback" style="display:none;width:100%;max-width:460px;margin-top:10px;"></div>
    `;

    $('toeicMainPlayBtn').addEventListener('click', () => playEnglishOnly(cur));

    if (quizMode === 'meaning') {
      box.querySelectorAll('.toeic-opt-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          if (quizAnswered) return;
          handleQuizAnswer(cur, Number(btn.dataset.optId) === cur.id, btn, '');
        });
      });
    } else {
      const inp = $('toeicQuizSpellInput');
      if (inp) inp.focus();
      $('toeicQuizSpellForm').addEventListener('submit', (e) => {
        e.preventDefault();
        if (quizAnswered) return;
        const val = inp.value.trim();
        if (!val) { toast('請先輸入英文單字，或按「不會」'); inp.focus(); return; }
        handleQuizAnswer(cur, normalizeWordInput(val) === normalizeWordInput(cur.word), null, val);
      });
      const dk = $('btnToeicQuizDontKnow');
      if (dk) dk.addEventListener('click', () => { if (!quizAnswered) handleQuizAnswer(cur, false, null, '不會'); });
    }

    playEnglishOnly(cur);
  }

  function handleQuizAnswer(cur, isCorrect, clickedBtn, typedVal) {
    quizAnswered = true;
    const today = state.virtualDate;
    const prev = state.progress[cur.id] || { box: 0, wrongCount: 0, learnedDate: today };

    if (isCorrect) {
      quizScore.right++;
      const nextBox = Math.min(4, (prev.box || 0) + 1);
      const days = SRS_INTERVALS[Math.min(nextBox - 1, SRS_INTERVALS.length - 1)] || 14;
      state.progress[cur.id] = {
        ...prev,
        status: nextBox >= 4 ? 'mastered' : 'learning',
        box: nextBox,
        nextReview: addDays(today, days),
        lastPracticed: today
      };
    } else {
      quizScore.wrong++;
      state.progress[cur.id] = {
        ...prev,
        status: 'wrong',
        box: 0,
        nextReview: addDays(today, 1),
        lastPracticed: today,
        wrongCount: (prev.wrongCount || 0) + 1
      };
    }
    markWordDirty(cur.id);
    saveState(true);

    if (quizMode === 'meaning') {
      $('toeicQuizCard').querySelectorAll('.toeic-opt-btn').forEach(btn => {
        const oid = Number(btn.dataset.optId);
        if (oid === cur.id) btn.classList.add('correct');
        else if (btn === clickedBtn && !isCorrect) btn.classList.add('wrong');
        btn.disabled = true;
      });
    }

    const fb = $('toeicQuizFeedback');
    fb.style.display = 'flex';
    fb.className = `toeic-result-card ${isCorrect ? 'ok' : 'err'}`;
    fb.innerHTML = `
      <div style="font-size:13.5px;font-weight:800;color:${isCorrect ? 'var(--emerald)' : 'var(--rose)'};">
        ${isCorrect ? '★ 答對了！' : `答錯了${typedVal ? `（你輸入：${escapeHtml(typedVal)}）` : ''}`}
      </div>
      <div style="font-size:24px;font-weight:900;">${escapeHtml(cur.word)}</div>
      <div style="font-size:15px;font-weight:700;color:var(--brand);">${escapeHtml(cur.zh)}</div>
      <div class="row wrap" style="justify-content:center;margin-top:4px;">
        <button type="button" id="btnToeicQuizFull" class="btn-ghost btn-xs">↺ 完整發音</button>
        <button type="button" id="btnToeicQuizEx" class="btn-orange-soft btn-xs">📖 例句</button>
        <button type="button" id="btnToeicQuizNext" class="btn-brand btn-sm">下一題 →</button>
      </div>
    `;
    playChineseOnly(cur);
    $('btnToeicQuizFull').addEventListener('click', () => playFull(cur));
    $('btnToeicQuizEx').addEventListener('click', () => openExampleModal(cur, 'quiz'));
    $('btnToeicQuizNext').addEventListener('click', () => {
      quizIdx++; quizAnswered = false;
      prepareQuizQuestion();
      renderQuiz();
    });
  }

  // --- TAB 3: 929-WORD LIBRARY (Paginated, Debounced, XSS-safe) ---
  function populateLetterFilter() {
    const sel = $('toeicLetterFilter');
    if (!sel) return;
    const letters = [...new Set(VOCAB.map(w => w.letter))].sort();
    sel.innerHTML = '<option value="ALL">全部字母 (A–W)</option>' +
      letters.map(lt => `<option value="${lt}">${lt} 開頭 (${VOCAB.filter(w => w.letter === lt).length})</option>`).join('');
  }

  function renderLibrary(resetLimit = false) {
    if (resetLimit) libLimit = PAGE_SIZE;
    const listEl = $('toeicLibList');
    if (!listEl) return;
    const q = ($('toeicLibSearch')?.value || '').trim().toLowerCase();
    const lt = $('toeicLetterFilter')?.value || 'ALL';
    const blind = !!$('toeicBlindListChk')?.checked;

    const filtered = VOCAB.filter(w => {
      const p = state.progress[w.id];
      if (libFilter === 'wrong' && p?.status !== 'wrong') return false;
      if (libFilter === 'learning' && p?.status !== 'learning') return false;
      if (libFilter === 'mastered' && p?.status !== 'mastered') return false;
      if (lt !== 'ALL' && w.letter !== lt) return false;
      if (q && !w.word.toLowerCase().includes(q) && !w.zh.includes(q)) return false;
      return true;
    });

    if ($('toeicLibCountLabel')) $('toeicLibCountLabel').textContent = `符合 ${filtered.length} / ${VOCAB.length} 字`;

    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty-state"><strong>沒有符合條件的單字</strong><span>試著調整篩選分類或搜尋關鍵字。</span></div>';
      return;
    }

    const slice = filtered.slice(0, libLimit);
    const rowsHtml = slice.map(w => {
      const p = state.progress[w.id];
      let badge = '<span class="badge gray">未學</span>';
      if (p?.status === 'wrong') badge = `<span class="badge orange">錯題 ×${p.wrongCount || 1}</span>`;
      else if (p?.status === 'learning') badge = `<span class="badge blue">第${p.box || 1}階</span>`;
      else if (p?.status === 'mastered') badge = '<span class="badge">★ 已精熟</span>';
      return `
        <div class="toeic-lib-row">
          <div class="row" style="gap:10px;min-width:0;flex:1;">
            <span class="toeic-lib-id">#${w.id}</span>
            <div style="min-width:0;">
              <div class="toeic-lib-word">${blind ? '••••••（盲聽模式）' : escapeHtml(w.word)}</div>
              <div class="toeic-lib-zh">${blind ? '點擊右側播放發音' : escapeHtml(w.zh)}</div>
            </div>
          </div>
          <div class="row" style="gap:6px;flex-shrink:0;">
            ${badge}
            <button type="button" class="btn-blue-soft btn-xs" data-ten="${w.id}" title="只聽英文">英</button>
            <button type="button" class="btn-ghost btn-xs" data-tfull="${w.id}" title="英＋中完整播放">全</button>
            <button type="button" class="btn-ghost btn-xs" data-tex="${w.id}" title="例句與原音">句</button>
          </div>
        </div>
      `;
    }).join('');

    const moreHtml = filtered.length > libLimit
      ? `<div style="padding:14px;text-align:center;"><button type="button" id="btnToeicLoadMore" class="btn-ghost btn-sm">顯示更多（已顯示 ${slice.length} / ${filtered.length}）</button></div>`
      : '';

    listEl.innerHTML = rowsHtml + moreHtml;

    const moreBtn = $('btnToeicLoadMore');
    if (moreBtn) moreBtn.addEventListener('click', () => { libLimit += PAGE_SIZE; renderLibrary(false); });
  }

  // --- EXAMPLE SENTENCE MODAL (Uses shared YouTube API loader!) ---
  function clearExYtTimer() { if (exYtTimer) { clearInterval(exYtTimer); exYtTimer = null; } }
  function stopExampleAudio() {
    clearExYtTimer();
    exYtPlaying = false;
    if (exYtReady && exYtPlayer && typeof exYtPlayer.pauseVideo === 'function') {
      try { exYtPlayer.pauseVideo(); } catch (e) {}
    }
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    if ($('btnExYtPlay')) $('btnExYtPlay').textContent = '▶ 播放片段';
    if ($('exPlayTtsLabel')) $('exPlayTtsLabel').textContent = '播放例句朗讀';
  }

  function highlightExWord(sentence, word) {
    const safe = escapeHtml(sentence);
    const escW = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safe.replace(new RegExp(`(${escW}\\w*)`, 'gi'), '<mark class="hl">$1</mark>');
  }

  function startExYtMonitor(ytClip) {
    clearExYtTimer();
    const dur = Math.max(0.5, ytClip.end - ytClip.start);
    exYtTimer = setInterval(() => {
      if (!exYtReady || !exYtPlayer || typeof exYtPlayer.getCurrentTime !== 'function') return;
      const cur = exYtPlayer.getCurrentTime();
      const el = Math.max(0, Math.min(dur, cur - ytClip.start));
      if ($('exYtProgress')) $('exYtProgress').style.width = `${Math.min(100, (el / dur) * 100).toFixed(1)}%`;
      if (cur >= ytClip.end) {
        exYtPlayer.pauseVideo();
        clearExYtTimer();
        exYtPlaying = false;
        if ($('btnExYtPlay')) $('btnExYtPlay').textContent = '▶ 播放片段';
        if ($('exYtProgress')) $('exYtProgress').style.width = '100%';
      }
    }, 120);
  }

  function initOrLoadExYt(ytClip, autoPlay) {
    if ($('exYtProgress')) $('exYtProgress').style.width = '0%';
    if ($('exYtSource')) $('exYtSource').textContent = ytClip.source || 'YouTube 原片例句';
    if (!window.TylerApp || typeof window.TylerApp.ensureYouTubeReady !== 'function') return;

    window.TylerApp.ensureYouTubeReady(() => {
      if (!exYtPlayer) {
        const pVars = { enablejsapi: 1, rel: 0, modestbranding: 1, playsinline: 1, start: Math.floor(ytClip.start), end: Math.ceil(ytClip.end) };
        if (location.protocol === 'http:' || location.protocol === 'https:') pVars.origin = location.origin;
        exYtPlayer = new YT.Player('exYtPlayer', {
          videoId: ytClip.videoId,
          playerVars: pVars,
          events: {
            onReady: () => {
              exYtReady = true;
              if (autoPlay) {
                exYtPlayer.setPlaybackRate(exSpeed);
                exYtPlayer.playVideo();
                exYtPlaying = true;
                $('btnExYtPlay').textContent = '⏸ 暫停';
                startExYtMonitor(ytClip);
              }
            }
          }
        });
      } else if (exYtReady) {
        if (autoPlay) {
          exYtPlayer.loadVideoById({ videoId: ytClip.videoId, startSeconds: ytClip.start, endSeconds: ytClip.end });
          exYtPlayer.setPlaybackRate(exSpeed);
          exYtPlaying = true;
          $('btnExYtPlay').textContent = '⏸ 暫停';
          startExYtMonitor(ytClip);
        } else {
          exYtPlayer.cueVideoById({ videoId: ytClip.videoId, startSeconds: ytClip.start, endSeconds: ytClip.end });
        }
      }
    });
  }

  function updateExampleReveal() {
    $('exEnText').style.display = exShowEn ? 'block' : 'none';
    $('exZhText').style.display = exShowZh ? 'block' : 'none';
    $('exBlindHint').style.display = (exShowEn || exShowZh) ? 'none' : 'block';
    $('btnToggleExEn').className = exShowEn ? 'btn-brand btn-xs' : 'btn-ghost btn-xs';
    $('btnToggleExZh').className = exShowZh ? 'btn-brand btn-xs' : 'btn-ghost btn-xs';
  }

  function syncExSpeedUI() {
    const idx = Math.max(0, EX_SPEED_STEPS.indexOf(exSpeed));
    const slider = $('exSpeedSlider');
    if (slider) {
      slider.value = String(idx);
      const pct = (idx / (EX_SPEED_STEPS.length - 1)) * 100;
      slider.style.setProperty('--pct', `${pct}%`);
    }
    if ($('exSpeedLabel')) $('exSpeedLabel').textContent = `${exSpeed}x`;
  }

  function openExampleModal(wordObj, source) {
    stopAudio();
    stopExampleAudio();
    exModalSource = source;
    exCurrentWord = wordObj;
    syncExSpeedUI();

    const ytClip = YT_EXAMPLES[String(wordObj.id)];
    const toeicEx = WORD_EXAMPLES[String(wordObj.id)] || [`We discussed ${wordObj.word} in today's meeting.`, `我們在今天的會議中討論了 ${wordObj.word}。`];

    $('exModalWord').textContent = wordObj.word;
    $('exModalZh').textContent = wordObj.zh;
    $('exLinkYouGlish').href = `https://youglish.com/pronounce/${encodeURIComponent(wordObj.word)}/english`;
    $('exLinkYouTube').href = `https://www.youtube.com/results?search_query=${encodeURIComponent('"' + wordObj.word + '" english example sentence')}`;

    const ytSec = $('exYtSection');
    if (ytClip) {
      ytSec.style.display = 'block';
      $('exBadgeLabel').textContent = 'YouTube 原片例句';
      $('exEnText').innerHTML = highlightExWord(ytClip.en, wordObj.word);
      $('exZhText').textContent = ytClip.zh;
      initOrLoadExYt(ytClip, false);
    } else {
      ytSec.style.display = 'none';
      $('exBadgeLabel').textContent = 'TOEIC 實戰例句';
      $('exEnText').innerHTML = highlightExWord(toeicEx[0], wordObj.word);
      $('exZhText').textContent = toeicEx[1];
    }

    exShowEn = false; exShowZh = false;
    updateExampleReveal();
    $('toeicExampleModal').classList.add('open');
  }

  function closeExampleModal() {
    stopExampleAudio();
    $('toeicExampleModal').classList.remove('open');
  }

  // --- CSV Export ---
  function buildExportRows() {
    const header = ['編號', '天數', '英文單字', '中文意思', '學習狀態', '複習階段', '答錯次數', '下次複習日期', '最近練習日期'];
    const statusMap = { learning: '學習中', wrong: '錯題', mastered: '已精熟' };
    const rows = [header];
    INTERLEAVED_VOCAB.forEach((w, idx) => {
      const p = state.progress[w.id];
      rows.push([
        String(w.id), `Day ${Math.floor(idx / 10) + 1}`, w.word, w.zh,
        p ? (statusMap[p.status] || '學習中') : '未學',
        String(p ? (p.box || 0) : 0),
        String(p ? (p.wrongCount || 0) : 0),
        p && p.nextReview ? p.nextReview : '',
        p && p.lastPracticed ? p.lastPracticed : ''
      ]);
    });
    return rows;
  }
  function sanitizeCsv(v) {
    const s = String(v == null ? '' : v);
    return /^\s*[=+\-@\t\r]/.test(s) ? "'" + s : s;
  }
  function downloadCsv() {
    const csv = buildExportRows().map(r => r.map(c => `"${sanitizeCsv(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `toeic_progress_${state.virtualDate}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已下載多益單字進度表 CSV', 'success');
  }

  // --- Sub-Tab Switcher ---
  function switchSubTab(tab) {
    activeSubTab = tab;
    stopAudio();
    document.querySelectorAll('#toeicSubTabs button[data-ttab]').forEach(b => {
      b.classList.toggle('active', b.dataset.ttab === tab);
    });
    $('toeicTabLearn').style.display = tab === 'learn' ? 'flex' : 'none';
    $('toeicTabQuiz').style.display = tab === 'quiz' ? 'flex' : 'none';
    $('toeicTabLibrary').style.display = tab === 'library' ? 'flex' : 'none';

    if (tab === 'learn') renderLearn();
    if (tab === 'quiz') { if (!quizQueue.length) startQuiz(false); else renderQuiz(); }
    if (tab === 'library') renderLibrary(true);
  }

  // --- Event Wiring ---
  function bindEvents() {
    audioEl = $('toeicAudioEl');
    if (audioEl) {
      audioEl.addEventListener('timeupdate', () => {
        if (isPlayingSegment && activeEndSec > 0 && audioEl.currentTime >= activeEndSec) stopAudio();
      });
    }

    $('toeicSubTabs')?.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-ttab]');
      if (b) switchSubTab(b.dataset.ttab);
    });

    $('btnToeicToggleLog')?.addEventListener('click', () => {
      const p = $('toeicCheckInPanel');
      p.style.display = p.style.display === 'none' ? 'flex' : 'none';
      renderCheckInLog();
    });

    $('toeicModeMeaningBtn')?.addEventListener('click', () => {
      quizMode = 'meaning';
      $('toeicModeMeaningBtn').classList.add('active');
      $('toeicModeSpellingBtn').classList.remove('active');
      quizAnswered = false;
      renderQuiz();
    });
    $('toeicModeSpellingBtn')?.addEventListener('click', () => {
      quizMode = 'spelling';
      $('toeicModeSpellingBtn').classList.add('active');
      $('toeicModeMeaningBtn').classList.remove('active');
      quizAnswered = false;
      renderQuiz();
    });
    $('btnToeicReshuffle')?.addEventListener('click', () => {
      if (!quizQueue.length) startQuiz(false);
      else { quizQueue = interleaveShuffle(quizQueue); quizIdx = 0; quizAnswered = false; quizScore = { right: 0, wrong: 0 }; prepareQuizQuestion(); renderQuiz(); }
      toast('已重新隨機穿插複習順序！');
    });
    $('btnToeicSimQuiz')?.addEventListener('click', () => {
      if (!Object.keys(state.progress || {}).length) { toast('請先在「今日新字」背幾個單字再來測驗！'); return; }
      startQuiz(true);
    });

    $('toeicLibFilters')?.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-lfilter]');
      if (!b) return;
      libFilter = b.dataset.lfilter;
      $('toeicLibFilters').querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
      renderLibrary(true);
    });
    $('toeicLetterFilter')?.addEventListener('change', () => renderLibrary(true));
    $('toeicBlindListChk')?.addEventListener('change', () => renderLibrary(false));
    $('toeicLibSearch')?.addEventListener('input', () => {
      clearTimeout(libSearchTimer);
      libSearchTimer = setTimeout(() => renderLibrary(true), 140);
    });

    // Event delegation for 929-word library buttons (fast, zero memory leaks!)
    $('toeicLibList')?.addEventListener('click', (e) => {
      const enBtn = e.target.closest('[data-ten]');
      if (enBtn) { const w = VOCAB_BY_ID.get(Number(enBtn.dataset.ten)); if (w) playEnglishOnly(w); return; }
      const fullBtn = e.target.closest('[data-tfull]');
      if (fullBtn) { const w = VOCAB_BY_ID.get(Number(fullBtn.dataset.tfull)); if (w) playFull(w); return; }
      const exBtn = e.target.closest('[data-tex]');
      if (exBtn) { const w = VOCAB_BY_ID.get(Number(exBtn.dataset.tex)); if (w) openExampleModal(w, 'library'); }
    });

    $('btnToeicCsv')?.addEventListener('click', downloadCsv);

    // Example modal events
    $('btnCloseExampleTop')?.addEventListener('click', closeExampleModal);
    $('btnExBack')?.addEventListener('click', closeExampleModal);
    $('btnExNext')?.addEventListener('click', () => {
      closeExampleModal();
      if (exModalSource === 'learn') $('btnToeicNext')?.click();
      else if (exModalSource === 'quiz') $('btnToeicQuizNext')?.click();
    });
    $('toeicExampleModal')?.addEventListener('click', (e) => { if (e.target === $('toeicExampleModal')) closeExampleModal(); });
    $('btnToggleExEn')?.addEventListener('click', () => { exShowEn = !exShowEn; updateExampleReveal(); });
    $('btnToggleExZh')?.addEventListener('click', () => { exShowZh = !exShowZh; updateExampleReveal(); });
    syncExSpeedUI();
    $('exSpeedSlider')?.addEventListener('input', (e) => {
      const idx = Math.max(0, Math.min(EX_SPEED_STEPS.length - 1, Number(e.target.value)));
      exSpeed = EX_SPEED_STEPS[idx];
      syncExSpeedUI();
      if (exYtReady && exYtPlayer && typeof exYtPlayer.setPlaybackRate === 'function') {
        try { exYtPlayer.setPlaybackRate(exSpeed); } catch (_) {}
      }
    });
    $('btnExPlayTts')?.addEventListener('click', () => {
      if (!exCurrentWord) return;
      const ytClip = YT_EXAMPLES[String(exCurrentWord.id)];
      const toeicEx = WORD_EXAMPLES[String(exCurrentWord.id)];
      const txt = ytClip ? ytClip.en : (toeicEx ? toeicEx[0] : exCurrentWord.word);
      if (!window.speechSynthesis) { toast('瀏覽器不支援朗讀，請點下方 YouGlish'); return; }
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(txt);
      u.lang = 'en-US'; u.rate = exSpeed;
      $('exPlayTtsLabel').textContent = '播放中…';
      u.onend = () => { $('exPlayTtsLabel').textContent = '播放例句朗讀'; };
      u.onerror = () => { $('exPlayTtsLabel').textContent = '播放例句朗讀'; };
      window.speechSynthesis.speak(u);
    });
    $('btnExYtPlay')?.addEventListener('click', () => {
      if (!exCurrentWord) return;
      const ytClip = YT_EXAMPLES[String(exCurrentWord.id)];
      if (!ytClip) return;
      if (!exYtReady || !exYtPlayer) { initOrLoadExYt(ytClip, true); return; }
      if (exYtPlaying) {
        exYtPlayer.pauseVideo(); clearExYtTimer(); exYtPlaying = false;
        $('btnExYtPlay').textContent = '▶ 播放片段';
      } else {
        const cur = exYtPlayer.getCurrentTime ? exYtPlayer.getCurrentTime() : 0;
        if (cur < ytClip.start || cur >= ytClip.end - 0.2) {
          exYtPlayer.loadVideoById({ videoId: ytClip.videoId, startSeconds: ytClip.start, endSeconds: ytClip.end });
        } else exYtPlayer.playVideo();
        exYtPlayer.setPlaybackRate(exSpeed);
        exYtPlaying = true;
        $('btnExYtPlay').textContent = '⏸ 暫停';
        startExYtMonitor(ytClip);
      }
    });
    $('btnExYtReplay')?.addEventListener('click', () => {
      if (!exCurrentWord) return;
      const ytClip = YT_EXAMPLES[String(exCurrentWord.id)];
      if (ytClip) initOrLoadExYt(ytClip, true);
    });
  }

  // --- Cloud Merge & Public API ---
  window.ToeicModule = {
    async init() {
      bindEvents();
      try {
        await loadVocabData();
        // Automatically pull latest 3-day YouTube examples + Google Sheet progress
        pullFromSheets(true);
      } catch (e) {
        toast('多益字庫載入失敗，請透過伺服器或網站開啟', 'error');
      }
      return getSummary();
    },
    async enter(subTab) {
      await loadVocabData();
      switchSubTab(subTab || activeSubTab || 'learn');
      updateStats();
      updateSheetStatusUI();
    },
    leave() {
      stopAudio();
      closeExampleModal();
    },
    getSummary,
    getSheetConfig() {
      return {
        gasUrl: state.gasUrl || DEFAULT_GAS_URL,
        userName: state.userName || DEFAULT_SHEET_USER,
        userToken: state.userToken || '',
        ytCount: getYtExampleCount(),
        status: sheetStatus
      };
    },
    async saveAndSyncSheets({ userToken, gasUrl, userName }) {
      if (typeof userToken === 'string') state.userToken = userToken.trim();
      if (typeof gasUrl === 'string' && gasUrl.trim().startsWith('https://script.google.com/')) state.gasUrl = gasUrl.trim();
      if (typeof userName === 'string' && userName.trim()) state.userName = userName.trim();
      saveState(false);
      const ok = await pullFromSheets(false);
      if (ok && state.userToken && Object.keys(state.progress || {}).length > 0) {
        await pushToSheets(true, false);
      }
      return ok;
    },
    async forcePushSheets() {
      return pushToSheets(false, true);
    },
    async refreshSheets(silent = false) {
      return pullFromSheets(silent);
    },
    buildMagicSyncLink() {
      if (!state.userToken) return '';
      const base = location.origin + location.pathname;
      const qs = new URLSearchParams({ tsync: state.userToken });
      if (state.userName && state.userName !== DEFAULT_SHEET_USER) qs.set('tuser', state.userName);
      return `${base}?${qs.toString()}#/toeic/learn`;
    },
    exportState() {
      return JSON.parse(JSON.stringify(state));
    },
    mergeState(remote) {
      if (!remote || typeof remote !== 'object') return false;
      let changed = false;
      if (remote.userToken && !state.userToken) { state.userToken = remote.userToken; changed = true; }
      if (remote.userName && state.userName === DEFAULT_SHEET_USER && remote.userName !== DEFAULT_SHEET_USER) { state.userName = remote.userName; changed = true; }
      if (remote.gasUrl && remote.gasUrl.startsWith('https://script.google.com/') && state.gasUrl === DEFAULT_GAS_URL) { state.gasUrl = remote.gasUrl; changed = true; }
      if (remote.progress && typeof remote.progress === 'object') {
        Object.keys(remote.progress).forEach(id => {
          const a = state.progress[id];
          const b = remote.progress[id];
          if (!b) return;
          if (!a || (b.lastPracticed || '') > (a.lastPracticed || '') || (b.box || 0) > (a.box || 0)) {
            state.progress[id] = { ...b };
            changed = true;
          }
        });
      }
      if (Array.isArray(remote.checkIns) && remote.checkIns.length > (state.checkIns || []).length) {
        state.checkIns = JSON.parse(JSON.stringify(remote.checkIns));
        state.currentDay = state.checkIns.length;
        changed = true;
      }
      if (remote.dailyDone && typeof remote.dailyDone === 'object') {
        Object.keys(remote.dailyDone).forEach(d => {
          const cur = new Set(state.dailyDone[d] || []);
          (remote.dailyDone[d] || []).forEach(id => { if (!cur.has(id)) { cur.add(id); changed = true; } });
          state.dailyDone[d] = Array.from(cur);
        });
      }
      if (changed) saveState(false);
      return changed;
    },
    simulateNextDay() {
      state.isSimulatedDate = true;
      state.virtualDate = addDays(state.virtualDate, 1);
      state.currentDay = (state.currentDay || 1) + 1;
      quizQueue = [];
      saveState(true);
      if (activeSubTab === 'learn') renderLearn();
      if (activeSubTab === 'quiz') startQuiz(false);
      toast(`已模擬前進至 ${state.virtualDate}，到期複習已更新！`, 'success');
    },
    downloadCsv,
    resetProgress() {
      state = defaultState();
      learnIdx = 0; learnRevealed = false; learnHintShown = false; learnResult = null;
      quizQueue = [];
      saveState(true);
      renderLearn();
      toast('已重置多益單字本機進度');
    }
  };
})();
