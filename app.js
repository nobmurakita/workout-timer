'use strict';

// ============================================================
// 設定項目の定義
// ============================================================

const FIELDS = {
  prep:    { def: 5,   min: 0, max: 600,  step: 1, kind: 'time' },
  work:    { def: 7,   min: 1, max: 3600, step: 1, kind: 'time' },
  rest:    { def: 3,   min: 0, max: 3600, step: 1, kind: 'time' },
  reps:    { def: 6,   min: 1, max: 100,  step: 1, kind: 'count', unit: '回' },
  sets:    { def: 6,   min: 1, max: 100,  step: 1, kind: 'count', unit: 'セット' },
  setRest: { def: 180, min: 0, max: 3600, step: 5, kind: 'time' },
};

const SOUND_STORAGE_KEY = 'workout-timer:sound';
/** 音量 100% のときのゲイン */
const MAX_GAIN = 0.6;

const PHASE_LABELS = {
  prep: '準備',
  work: 'ワーク',
  rest: 'レスト',
  setRest: 'セット休憩',
};

// ============================================================
// ユーティリティ
// ============================================================

const $ = (id) => document.getElementById(id);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 秒数を m:ss 形式にする */
function formatClock(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** タイマー中央の大きな表示用。60秒未満は秒数のみ */
function formatBig(sec) {
  const s = Math.max(0, Math.ceil(sec));
  return s >= 60 ? formatClock(s) : String(s);
}

// ============================================================
// 設定（URLクエリパラメータとの相互変換）
// ============================================================

function parseValue(key, raw) {
  const field = FIELDS[key];
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return null;
  return clamp(n, field.min, field.max);
}

function configFromQuery(search) {
  const params = new URLSearchParams(search);
  const config = {};
  for (const key of Object.keys(FIELDS)) {
    const v = params.has(key) ? parseValue(key, params.get(key)) : null;
    config[key] = v ?? FIELDS[key].def;
  }
  return config;
}

function configToQuery(config) {
  const params = new URLSearchParams();
  for (const key of Object.keys(FIELDS)) params.set(key, String(config[key]));
  return `?${params}`;
}

// ============================================================
// フェーズ列の生成
// ============================================================

/**
 * 設定からフェーズの配列を作る。
 * レスト系フェーズの set/rep は「次のワーク」の番号を持たせる。
 */
function buildPhases(c) {
  const phases = [];
  if (c.prep > 0) phases.push({ type: 'prep', dur: c.prep, set: 1, rep: 1 });

  for (let s = 1; s <= c.sets; s++) {
    for (let r = 1; r <= c.reps; r++) {
      phases.push({ type: 'work', dur: c.work, set: s, rep: r });

      if (r < c.reps) {
        if (c.rest > 0) phases.push({ type: 'rest', dur: c.rest, set: s, rep: r + 1 });
      } else if (s < c.sets) {
        // セット休憩が0の場合は通常のレストで代用する
        if (c.setRest > 0) {
          phases.push({ type: 'setRest', dur: c.setRest, set: s + 1, rep: 1 });
        } else if (c.rest > 0) {
          phases.push({ type: 'rest', dur: c.rest, set: s + 1, rep: 1 });
        }
      }
    }
  }
  return phases;
}

function totalDuration(phases) {
  return phases.reduce((sum, p) => sum + p.dur, 0);
}

// ============================================================
// サウンド（Web Audio API）
// ============================================================

const sound = {
  ctx: null,
  /** キャンセル可能な予約済みノード */
  scheduled: new Set(),

  /** ユーザー操作のハンドラ内で呼ぶこと（iOS の自動再生制限対策） */
  unlock() {
    // iOS Safari でマナースイッチ ON でも音が鳴るようにする
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch { /* 未対応ブラウザは無視 */ }

    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});

    // 無音を一度再生してオーディオを有効化する
    const buf = this.ctx.createBuffer(1, 1, 22050);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    src.start(0);
  },

  now() {
    return this.ctx ? this.ctx.currentTime : 0;
  },

  /** when（AudioContext 時刻）に周波数 freq のビープを dur 秒鳴らす */
  /** 端末ごとの設定（localStorage に保存） */
  enabled: true,
  volume: 70,

  /** 音量（0〜100）をゲインに変換する。聴感に合わせて二乗カーブにする */
  gainValue() {
    return MAX_GAIN * (this.volume / 100) ** 2;
  },

  loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SOUND_STORAGE_KEY));
      if (typeof saved?.enabled === 'boolean') this.enabled = saved.enabled;
      if (Number.isFinite(saved?.volume)) this.volume = clamp(saved.volume, 0, 100);
    } catch { /* 保存データが壊れている場合は既定値 */ }
  },

  saveSettings() {
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, JSON.stringify({ enabled: this.enabled, volume: this.volume }));
    } catch { /* プライベートモード等で保存できない場合は無視 */ }
  },

  /** 設定画面での試聴用 */
  preview() {
    if (!this.enabled) return;
    this.unlock();
    const now = this.now();
    this.beep(now + 0.05, TONE.go.countdown, TONE.countdown.dur);
    this.beep(now + 0.35, TONE.go.freq, 0.3);
  },

  beep(when, freq, dur) {
    const ctx = this.ctx;
    if (!ctx || !this.enabled) return;
    const volume = this.gainValue();
    if (volume <= 0) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(volume, when + 0.005);
    gain.gain.setValueAtTime(volume, when + dur - 0.02);
    gain.gain.linearRampToValueAtTime(0, when + dur);
    osc.connect(gain).connect(ctx.destination);
    osc.start(when);
    osc.stop(when + dur + 0.05);

    this.scheduled.add(gain);
    osc.onended = () => {
      this.scheduled.delete(gain);
      gain.disconnect();
    };
  },

  /** 予約済みの音をすべて取り消す（一時停止・スキップ・終了時） */
  cancelAll() {
    for (const gain of this.scheduled) {
      try { gain.disconnect(); } catch { /* 既に切断済み */ }
    }
    this.scheduled.clear();
  },
};

/**
 * カウントダウン（ピッ・ピッ）と切り替わりの音（ピー）。
 * ピーはカウントダウンと同じ高さのまま伸ばす。ワーク終了は開始より低くして聞き分けられるようにする。
 */
const TONE = {
  countdown: { dur: 0.12 },
  go: { countdown: 880, freq: 880, dur: 0.5 },    // ワーク開始
  stop: { countdown: 698, freq: 698, dur: 0.5 },  // ワーク終了
};

/**
 * 現在のフェーズ終了に向けた音を予約する。
 * 終了2秒前・1秒前にカウントダウン音、終了時に開始音/終了音/完了音。
 */
function scheduleCues(phase, nextPhase, remaining) {
  if (!sound.ctx || !sound.enabled) return;
  const now = sound.now();
  const end = now + remaining;

  // 次がワーク以外（レスト・セット休憩）ならワーク終了の音にする。全体の完了前は開始と同じカウントダウン
  const tone = nextPhase && nextPhase.type !== 'work' ? TONE.stop : TONE.go;

  for (const offset of [2, 1]) {
    const t = end - offset;
    // フェーズ開始直後（前フェーズの終了音と重なる位置）のカウントダウンは鳴らさない
    const tInPhase = phase.dur - offset;
    if (t >= now - 0.01 && tInPhase >= 0.7) {
      sound.beep(Math.max(t, now), tone.countdown, TONE.countdown.dur);
    }
  }

  if (!nextPhase) {
    // 全体の完了: 上昇する3音
    [1047, 1319, 1568].forEach((freq, i) => {
      sound.beep(end + i * 0.18, freq, i === 2 ? 0.5 : 0.15);
    });
  } else {
    sound.beep(end, tone.freq, tone.dur);
  }
}

// ============================================================
// 画面スリープ防止（Wake Lock API）
// ============================================================

const wakeLock = {
  sentinel: null,
  async acquire() {
    if (!('wakeLock' in navigator) || this.sentinel) return;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => { this.sentinel = null; });
    } catch { /* 省電力モード等で拒否された場合は無視 */ }
  },
  release() {
    this.sentinel?.release().catch(() => {});
    this.sentinel = null;
  },
};

function vibrate(pattern) {
  if (navigator.vibrate) navigator.vibrate(pattern);
}

// ============================================================
// タイマー本体
// ============================================================

const timer = {
  phases: [],
  /** 全フェーズの合計秒数 */
  totalDuration: 0,
  index: 0,
  /** 現在フェーズの開始時刻（performance.now 基準, ms） */
  phaseStart: 0,
  /** 一時停止した時刻。動作中は null */
  pausedAt: null,
  running: false,
  done: false,
  intervalId: null,
  rafId: null,

  get current() { return this.phases[this.index]; },
  get next() { return this.phases[this.index + 1]; },

  elapsed(now = performance.now()) {
    return ((this.pausedAt ?? now) - this.phaseStart) / 1000;
  },

  remaining(now) {
    return this.current.dur - this.elapsed(now);
  },

  start(config) {
    this.phases = buildPhases(config);
    this.totalDuration = totalDuration(this.phases);
    this.index = 0;
    this.phaseStart = performance.now();
    this.pausedAt = null;
    this.running = true;
    this.done = false;

    sound.cancelAll();
    scheduleCues(this.current, this.next, this.current.dur);
    wakeLock.acquire();
    this.loop();
  },

  loop() {
    this.stopLoop();
    // 表示は rAF、バックグラウンドでも進行させるため interval も併用
    const frame = () => {
      this.tick();
      if (this.running) this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
    this.intervalId = setInterval(() => this.tick(), 250);
  },

  stopLoop() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.intervalId) clearInterval(this.intervalId);
    this.rafId = null;
    this.intervalId = null;
  },

  tick() {
    if (!this.running) return;
    const now = performance.now();

    if (this.pausedAt === null) {
      let advanced = false;
      while (this.elapsed(now) >= this.current.dur) {
        this.phaseStart += this.current.dur * 1000;
        this.index++;
        advanced = true;
        if (this.index >= this.phases.length) {
          this.finish();
          return;
        }
      }
      if (advanced) this.onPhaseChange(now);
    }
    render(now);
  },

  onPhaseChange(now) {
    // 前フェーズ終了時の音は既に再生中なので取り消さない
    scheduleCues(this.current, this.next, this.remaining(now));
    vibrate(this.current.type === 'work' ? 400 : [150, 80, 150]);
  },

  pause() {
    if (!this.running || this.pausedAt !== null) return;
    this.pausedAt = performance.now();
    sound.cancelAll();
    render();
  },

  resume() {
    if (!this.running || this.pausedAt === null) return;
    const now = performance.now();
    this.phaseStart += now - this.pausedAt;
    this.pausedAt = null;
    scheduleCues(this.current, this.next, this.remaining(now));
    wakeLock.acquire();
    render(now);
  },

  /** 現在のフェーズを飛ばして次へ */
  skip() {
    if (!this.running) return;
    sound.cancelAll();
    this.index++;
    if (this.index >= this.phases.length) {
      this.finish();
      return;
    }
    const now = performance.now();
    this.phaseStart = now;
    if (this.pausedAt !== null) {
      this.pausedAt = now;
    } else {
      scheduleCues(this.current, this.next, this.current.dur);
    }
    render(now);
  },

  finish() {
    this.running = false;
    this.done = true;
    this.stopLoop();
    wakeLock.release();
    vibrate([200, 100, 200, 100, 400]);
    renderDone();
  },

  stop() {
    this.running = false;
    this.done = false;
    this.stopLoop();
    sound.cancelAll();
    wakeLock.release();
  },
};

// ============================================================
// タイマー画面の描画
// ============================================================

const timerEl = $('timer');

/** 円形ゲージの円周（SVG の r=45） */
const RING_LENGTH = 2 * Math.PI * 45;
const ui = {
  set: $('t-set'),
  rep: $('t-rep'),
  phase: $('t-phase'),
  time: $('t-time'),
  progress: $('t-progress'),
  next: $('t-next'),
  total: $('t-total'),
  totalBar: $('t-total-bar'),
  pause: $('btn-pause'),
  skip: $('btn-skip'),
  stop: $('btn-stop'),
};

let currentConfig = null;

/** 値が変わったときだけ DOM を更新する */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/**
 * 円形ゲージを残り割合 ratio（0〜1）で描く。
 * 減っていく端が時計回りに進むよう、オフセットを負にして弧の始点側を削る。
 */
function setRing(ratio) {
  ui.progress.style.strokeDasharray = `${RING_LENGTH}`;
  ui.progress.style.strokeDashoffset = `${-RING_LENGTH * (1 - ratio)}`;
}

function render(now = performance.now()) {
  const p = timer.current;
  if (!p) return;
  const paused = timer.pausedAt !== null;
  const remaining = timer.remaining(now);
  const progress = clamp(timer.elapsed(now) / p.dur, 0, 1);

  timerEl.className = `screen phase-${p.type}${paused ? ' paused' : ''}`;
  setText(ui.set, `${p.set}/${currentConfig.sets}`);
  setText(ui.rep, `${p.rep}/${currentConfig.reps}`);
  setText(ui.phase, paused ? '一時停止中' : PHASE_LABELS[p.type]);
  setText(ui.time, formatBig(remaining));
  setRing(1 - progress);

  const next = timer.next;
  setText(ui.next, next ? `次: ${PHASE_LABELS[next.type]} ${formatBig(next.dur)}${next.dur < 60 ? '秒' : ''}` : '次: 完了');

  let totalRemaining = Math.max(0, remaining);
  for (let i = timer.index + 1; i < timer.phases.length; i++) totalRemaining += timer.phases[i].dur;
  setText(ui.total, formatClock(totalRemaining));
  ui.totalBar.style.width = `${(totalRemaining / timer.totalDuration) * 100}%`;

  setText(ui.pause, paused ? '再開' : '一時停止');
  ui.pause.hidden = false;
  ui.skip.hidden = false;
  setText(ui.stop, '終了');
}

function renderDone() {
  timerEl.className = 'screen phase-done';
  setText(ui.phase, '完了');
  setText(ui.time, '✓');
  setRing(1);
  setText(ui.next, 'おつかれさまでした');
  setText(ui.total, formatClock(0));
  ui.totalBar.style.width = '0%';
  ui.pause.hidden = true;
  ui.skip.hidden = true;
  setText(ui.stop, '戻る');
}

// ============================================================
// 設定画面
// ============================================================

const setupEl = $('setup');
let config = configFromQuery(location.search);

function updateUnit(key) {
  const el = document.querySelector(`.field[data-key="${key}"] .unit`);
  const field = FIELDS[key];
  const v = config[key];
  if (field.kind === 'time') {
    el.textContent = v >= 60 ? `秒 (${formatClock(v)})` : '秒';
  } else {
    el.textContent = field.unit;
  }
}

function syncAll() {
  for (const key of Object.keys(FIELDS)) {
    $(`in-${key}`).value = String(config[key]);
    updateUnit(key);
  }
  onConfigChanged();
}

const PHASE_COLORS = {
  prep: 'var(--c-prep)',
  work: 'var(--c-work)',
  rest: 'var(--c-rest)',
  setRest: 'var(--c-setrest)',
};

/**
 * フェーズ構成のバーを描画する。
 * フェーズ数が多くなり得るため要素は作らず、連続する同じ種類をまとめた linear-gradient で表す。
 */
function renderPhaseBar(phases, total) {
  const stops = [];
  let pos = 0;
  let i = 0;
  while (i < phases.length) {
    const type = phases[i].type;
    const from = pos;
    while (i < phases.length && phases[i].type === type) pos += phases[i++].dur;
    const color = PHASE_COLORS[type];
    stops.push(`${color} ${(from / total) * 100}% ${(pos / total) * 100}%`);
  }
  $('phase-bar').style.background = stops.length
    ? `linear-gradient(to right, ${stops.join(', ')})`
    : '';
}

function onConfigChanged() {
  const phases = buildPhases(config);
  const total = totalDuration(phases);
  $('total-time').textContent = formatClock(total);
  renderPhaseBar(phases, total);
  // URL を更新してブックマークできるようにする
  history.replaceState(null, '', configToQuery(config));
}

function setValue(key, value, { writeInput = true } = {}) {
  const field = FIELDS[key];
  config[key] = clamp(value, field.min, field.max);
  if (writeInput) $(`in-${key}`).value = String(config[key]);
  updateUnit(key);
  onConfigChanged();
}

function setupField(fieldEl) {
  const key = fieldEl.dataset.key;
  const input = $(`in-${key}`);
  const step = FIELDS[key].step;

  input.addEventListener('input', () => {
    const v = parseValue(key, input.value);
    if (v !== null) setValue(key, v, { writeInput: false });
  });
  input.addEventListener('change', () => {
    setValue(key, parseValue(key, input.value) ?? config[key]);
  });
  input.addEventListener('focus', () => input.select());

  // ＋/− ボタン: 長押しで連続変更
  for (const btn of fieldEl.querySelectorAll('.step')) {
    const delta = Number(btn.dataset.delta) * step;
    let holdTimer = null;
    let repeatTimer = null;

    const apply = () => {
      // 刻み幅に揃える（例: セット休憩は5秒刻み）
      const base = config[key];
      const next = delta > 0
        ? Math.floor(base / step) * step + step
        : Math.ceil(base / step) * step - step;
      setValue(key, next);
    };
    const release = () => {
      clearTimeout(holdTimer);
      clearInterval(repeatTimer);
      holdTimer = repeatTimer = null;
    };

    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      apply();
      holdTimer = setTimeout(() => {
        repeatTimer = setInterval(apply, 80);
      }, 400);
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointerleave', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    // キーボード操作（Enter/Space）用
    btn.addEventListener('click', (e) => {
      if (e.detail === 0) apply();
    });
  }
}

/**
 * 見出し横の共有アイコン。共有メニューがあればそれを開き、
 * なければ URL をコピーしてアイコンをチェックマークに一時的に切り替える。
 */
async function shareFromIcon() {
  const btn = $('btn-share-icon');
  const url = location.href;
  try {
    if (navigator.share) {
      await navigator.share({ title: document.title, url });
      return;
    }
    await navigator.clipboard.writeText(url);
  } catch (e) {
    if (e?.name !== 'AbortError') window.prompt('このURLをコピーしてください', url);
    return;
  }
  btn.classList.add('copied');
  clearTimeout(shareFromIcon.timer);
  shareFromIcon.timer = setTimeout(() => btn.classList.remove('copied'), 1500);
}

// ============================================================
// 画面遷移とイベント
// ============================================================

function showTimer() {
  setupEl.hidden = true;
  timerEl.hidden = false;
}

function showSetup() {
  timerEl.hidden = true;
  setupEl.hidden = false;
}

$('btn-start').addEventListener('click', () => {
  // 入力中の値を確定させる
  document.activeElement?.blur();
  sound.unlock();
  currentConfig = { ...config };
  showTimer();
  timer.start(currentConfig);
  render();
});

$('btn-pause').addEventListener('click', () => {
  sound.unlock();
  if (timer.pausedAt === null) timer.pause();
  else timer.resume();
});

$('btn-skip').addEventListener('click', () => {
  sound.unlock();
  timer.skip();
});

$('btn-stop').addEventListener('click', () => {
  timer.stop();
  showSetup();
});

$('btn-share-icon').addEventListener('click', shareFromIcon);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !timer.running) return;
  // 復帰時: Wake Lock は自動解除されるので再取得し、オーディオも再開する
  wakeLock.acquire();
  timer.tick();
  if (!timer.running || timer.pausedAt !== null) return;
  // バックグラウンド中にオーディオが停止していた場合、予約済みの音の時刻がずれるので予約し直す
  const reschedule = () => {
    if (!timer.running || timer.pausedAt !== null) return;
    sound.cancelAll();
    scheduleCues(timer.current, timer.next, timer.remaining());
  };
  if (sound.ctx && sound.ctx.state !== 'running') {
    sound.ctx.resume().then(reschedule).catch(() => {});
  }
});

function setupSoundSettings() {
  const toggle = $('in-sound');
  const slider = $('in-volume');
  const label = $('volume-value');

  const update = () => {
    toggle.checked = sound.enabled;
    slider.value = String(sound.volume);
    slider.disabled = !sound.enabled;
    label.textContent = `${sound.volume}%`;
  };

  toggle.addEventListener('change', () => {
    sound.enabled = toggle.checked;
    sound.saveSettings();
    update();
    sound.preview();
  });
  slider.addEventListener('input', () => {
    sound.volume = Number(slider.value);
    update();
  });
  // スライダーを離したときに保存して試聴する
  slider.addEventListener('change', () => {
    sound.saveSettings();
    sound.preview();
  });

  sound.loadSettings();
  update();
}

document.querySelectorAll('.field[data-key]').forEach(setupField);
setupSoundSettings();
syncAll();
