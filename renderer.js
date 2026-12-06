// kanaterm - 単一ウィンドウ・複数タブ版レンダラー
//
// 画面の状態は次の2か所で持つ。
//   - tabs (Map)      : タブIDごとの実体(xterm本体・DOM・cwd等)
//   - tabList の子要素 : タブの「並び順」。ドラッグで並べ替えるのはDOMなので、
//                        順序に関する判断は必ずDOMを正として tabIdsInOrder() で読む。
//                        (Mapの列挙順は生成順のままなので、並べ替え後はズレる)

// レンダラーの例外は DevTools を開いていないと消えてしまうので、mainのログへ送る。
// 何よりも先に登録して、この後の初期化中に起きた例外も拾えるようにする。
window.addEventListener('error', (e) => {
  window.ptyApi.reportError('window.onerror', {
    message: e.message,
    source: e.filename,
    line: e.lineno,
    column: e.colno,
    stack: e.error && e.error.stack,
  });
});
window.addEventListener('unhandledrejection', (e) => {
  window.ptyApi.reportError('unhandledrejection', {
    reason: String(e.reason),
    stack: e.reason && e.reason.stack,
  });
});

/**
 * mainのログファイルへ記録する。
 * 別環境で起きた不具合は DevTools を開いてもらえないことがあるため、
 * 後からログだけで経緯を追えるようにしておく。
 * 【重要】画面の中身や打った文字そのものは渡さない(量や種別までにとどめる)。
 */
function logToMain(level, message, detail) {
  try {
    window.ptyApi.reportLog(level, message, detail);
  } catch (_err) {
    // 記録できないこと自体で操作を止めるわけにはいかない
  }
}

const tabList = document.getElementById('tab-list');
const panes = document.getElementById('panes');
const newTabBtn = document.getElementById('new-tab-btn');

// tabId -> TabState
const tabs = new Map();
let activeTabId = null;

// フォント・配色は「このPCの設定」。main側の settings:init / settings:apply で同期する。
let currentSettings = { ...PRESETS.DEFAULT_SETTINGS };

// 複数行の貼り付け確認ダイアログに載せる最大行数
const PASTE_PREVIEW_LINES = 10;

// 制御文字はソースに直接書くと読めないので、コード値から作る。
const ESC = String.fromCharCode(27); // 0x1b
const CR = String.fromCharCode(13); // 0x0d

// --- 画面キャプチャ（タブ状態の判定ロジックを作るための調査用） -------------
// 出力が止まってから判定するのが要点。TUIは同じ領域を何度も塗り直すため、
// 描画の途中を読むと「作業中の一瞬の絵」を状態と誤認する。
const CAPTURE_QUIET_MS = 300;
// 画面末尾から何行を対象にするか。判定に使うのは末尾の数行だが、
// 前後の文脈が無いとパターンを決められないので調査中は広めに採る。
const CAPTURE_ROWS = 40;

// --- タブごとのClaude Codeの状態判定 ---------------------------------------
//
// 判定の根拠は実際に採取した画面（docs/HISTORY.md 参照）。要点は2つ。
//
// 1. 「確認待ち」は文言で確実に分かる。
//    フォルダの信頼確認・モデル選択・AskUserQuestion のいずれも、フッターに
//    「Esc to cancel」が出る。採取した6件すべてで一致した。
// 2. 「作業中」はスピナーの字形ではなく“画面が動き続けていること”で判る。
//    作業中はスピナーが再描画され続けるため出力が途切れない。字形(✻✽✳)は
//    バージョンで変わりうるが、この性質は変わらない。
const STATUS_TICK_MS = 500;
// これ以内に出力があれば「画面が動いている」= 作業中とみなす
const STATUS_BUSY_QUIET_MS = 700;
// 判定に使う画面の行数。フッターさえ入れば足りるので、キャプチャより狭くてよい。
const STATUS_ROWS = 24;
// 同じ判定が何回続いたら表示へ反映するか（ちらつき防止）。
// 信頼確認に答えた直後など、1〜2秒だけ素のプロンプトに見える瞬間があるため、
// 灰(claude未実行)へ落とすときだけ長めに構える。
const STATUS_HOLD = { waiting: 2, busy: 2, idle: 2, none: 4 };

// --- IME(変換候補)の位置 ---------------------------------------------------
//
// xterm.js は変換候補を出す位置を「端末のカーソル位置」に合わせる。ところが
// Claude Code のようなTUIは、応答を書いている間カーソルを出力箇所へ動かす。
// その最中に日本語を打つと、変換候補が画面の途中(出力中の行)に出てしまい、
// 確定した文字は最下部の入力欄に入る、というちぐはぐな動きになる。
//
// 利用者にとっての入力位置は「出力が落ち着いている時のカーソル位置」なので、
// それを覚えておき、出力が流れている最中の変換ではそこへ寄せる。
// 出力が止まっている時は xterm の位置で正しいので、何もしない。
/**
 * 変換中、textarea を「利用者から見た入力位置」に押さえ続ける。
 *
 * xterm側も変換中に textarea を動かすので、こちらで上書きし直す必要がある。
 * 当初はタイマーで定期的に直していたが、出力が流れている間はレンダラーが
 * 描画で埋まり、10ms間隔のタイマーが1.2秒で2回しか回らなかった。まさに
 * 直したい場面で動かないので、位置が変えられた瞬間に反応する MutationObserver
 * にしている。こちらは描画の負荷に関係なく確実に呼ばれる。
 */
//
// もう一つ、変換中の textarea を端末の右端からはみ出させない。xterm は textarea を
// カーソル位置に置き、幅を変換中の文字列に合わせて広げる。カーソルが右端付近に
// あると textarea が画面の外まで伸び、変換候補が右端に張り付くうえ、ページ全体が
// はみ出しを抱えることになる(サイドバーが左へ押し出される原因になりうる)。
function attachImeAnchor(tabId, term, container) {
  const textarea = container.querySelector('textarea');
  const screen = container.querySelector('.xterm-screen');
  // 変換中の文字列を描く要素。xterm は textarea と同じ位置に置く
  const compositionView = container.querySelector('.composition-view');
  if (!textarea || !screen) return () => {};

  let composing = false;

  const place = (el, left, top) => {
    if (!el || (el.style.left === left && el.style.top === top)) return;
    el.style.left = left;
    el.style.top = top;
  };

  const apply = () => {
    const t = tabs.get(tabId);
    if (!t) return;

    let x = parseFloat(textarea.style.left) || 0;
    let y = parseFloat(textarea.style.top) || 0;
    // 出力が止まっていれば端末のカーソル＝入力位置なので、xterm の位置のままでよい。
    // 出力中だけ、控えておいた入力位置へ寄せる。
    const moving = t.imeAnchor && Date.now() - t.lastOutputAt < STATUS_BUSY_QUIET_MS;
    if (moving) {
      x = (t.imeAnchor.x * screen.clientWidth) / term.cols;
      y = (t.imeAnchor.y * screen.clientHeight) / term.rows;
    }
    // 右端からはみ出す分だけ左へ戻す
    x = Math.max(0, Math.min(x, screen.clientWidth - textarea.offsetWidth));

    const left = `${Math.round(x)}px`;
    const top = `${Math.round(y)}px`;
    place(textarea, left, top);
    // 変換中の文字列も同じ場所に描かせる。出力中の行に混ざったり、
    // 右端で画面の外へ切れたりしないように。
    place(compositionView, left, top);
  };

  // 自分の書き換えでも呼ばれるが、位置が同じなら何もしないので往復はしない
  const observer = new MutationObserver(() => {
    if (composing) apply();
  });

  const stop = () => {
    composing = false;
    observer.disconnect();
  };

  // 1回の変換につき、最初の入力時と確定時に位置を記録する(詳細ログ有効時のみ)
  let loggedUpdate = false;

  textarea.addEventListener('compositionstart', () => {
    composing = true;
    loggedUpdate = false;
    observer.observe(textarea, { attributes: true, attributeFilter: ['style'] });
    if (compositionView) {
      observer.observe(compositionView, { attributes: true, attributeFilter: ['style'] });
    }
    apply();
  });
  textarea.addEventListener('compositionupdate', () => {
    if (loggedUpdate) return;
    loggedUpdate = true;
    // xterm が位置と幅を決め終えてから測る
    requestAnimationFrame(() => logImeDiag(tabId, term, container, '変換開始'));
  });
  textarea.addEventListener('compositionend', () => {
    logImeDiag(tabId, term, container, '確定');
    stop();
  });
  return stop;
}

/**
 * 変換候補の位置を調べるための記録(詳細ログ有効時のみ main 側で残る)。
 * 候補ウィンドウ自体は OS(IME)が描くので、こちらから位置は測れない。
 * IME が位置の手がかりにする textarea と、その周辺の座標・倍率を残す。
 * 【重要】変換中の文字そのものは残さない(文字数だけ)。
 */
function logImeDiag(tabId, term, container, phase) {
  const t = tabs.get(tabId);
  if (!t) return;
  const rect = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)];
  };
  const textarea = container.querySelector('textarea');
  const buf = term.buffer.active;
  logToMain('debug', `IME ${phase}`, {
    tabId,
    textarea: rect(textarea),
    style: textarea ? [textarea.style.left, textarea.style.top, textarea.style.width] : null,
    compositionView: rect(container.querySelector('.composition-view')),
    screen: rect(container.querySelector('.xterm-screen')),
    文字数: textarea ? textarea.value.length : null,
    cursor: [buf.cursorX, buf.cursorY],
    cursorHidden: t.cursorHidden,
    imeAnchor: t.imeAnchor ? [t.imeAnchor.x, t.imeAnchor.y] : null,
    出力からの経過ms: Date.now() - t.lastOutputAt,
    size: [term.cols, term.rows],
    window: [window.screenX, window.screenY, window.innerWidth, window.innerHeight],
    body: [document.body.scrollWidth, document.documentElement.scrollLeft],
    dpr: window.devicePixelRatio,
    display: [window.screen.width, window.screen.height],
    focus: document.hasFocus(),
  });
}

const STATUS_LABELS = {
  none: 'Claude Code は動いていません',
  idle: '待機中（入力待ち）',
  busy: '作業中',
  waiting: '確認待ち',
};

const RE_CONFIRM = /Esc to cancel/;
const RE_SPINNER = /^\s*[✻✽✳✢✦∗*]\s+\S.*…/;
// Claude Code のUIが出ているか（入力ボックスの罫線、またはモード行）。
// 罫線の字は画面によって違う（入力ボックスは ─、モデル選択は ▔）。
const RE_CLAUDE_UI = /[─▔]{20,}|[⏵⏸]/;

function classifyTab(t) {
  if (t.exited) return 'none';
  const text = screenTail(t.term, STATUS_ROWS);

  // 確認待ちの判定を最優先する。このフッターが出ている時点でClaude Codeは
  // 動いているので、UIの有無を先に見てはいけない。先に見ると、罫線の字が
  // 想定と違う確認画面(モデル選択など)を「claude未実行(灰)」に落としてしまう。
  // 確認待ちの取りこぼしはこの機能の目的そのものを損なう。
  if (RE_CONFIRM.test(text)) return 'waiting';
  if (!RE_CLAUDE_UI.test(text)) return 'none';
  if (Date.now() - t.lastOutputAt < STATUS_BUSY_QUIET_MS) return 'busy';
  if (text.split('\n').some((line) => RE_SPINNER.test(line))) return 'busy';
  return 'idle';
}

/** 一定時間おきに全タブを判定し、落ち着いたものだけ表示へ反映する */
function tickTabStatuses() {
  let 新たに確認待ち = false;

  for (const t of tabs.values()) {
    const next = classifyTab(t);
    if (next === t.pendingStatus) t.pendingCount += 1;
    else {
      t.pendingStatus = next;
      t.pendingCount = 1;
    }
    // 出力が止まっている時のカーソル位置＝利用者から見た入力位置。
    // 変換候補をここへ寄せるために控えておく(詳細は attachImeAnchor)。
    // ただしカーソルを隠している間の位置は入力位置ではない。Claude Code は
    // 確認画面や作業中の描画の合間、隠したカーソルを右端に置いている。
    if (!t.cursorHidden && Date.now() - t.lastOutputAt >= STATUS_BUSY_QUIET_MS) {
      const buf = t.term.buffer.active;
      t.imeAnchor = { x: buf.cursorX, y: buf.cursorY };
    }

    if (t.status === next || t.pendingCount < (STATUS_HOLD[next] ?? 2)) continue;

    const 直前 = t.status;
    t.status = next;
    t.dot.className = `status-dot ${next}`;
    t.dot.title = STATUS_LABELS[next];
    if (next === 'waiting' && 直前 !== 'waiting') 新たに確認待ち = true;
  }

  const counts = { waiting: 0, busy: 0, idle: 0, none: 0 };
  for (const t of tabs.values()) counts[t.status] += 1;
  window.ptyApi.reportTabStatus({ counts, attention: 新たに確認待ち });
}

// --- 表示名 ---------------------------------------------------------------

function shortenCwd(cwd) {
  if (!cwd) return '(new)';
  const parts = cwd.split('\\').filter(Boolean);
  if (parts.length <= 2) return cwd;
  return '...\\' + parts.slice(-2).join('\\');
}

/**
 * OSC 7 で受け取った file:// URI を Windows のパスへ戻す。
 *   file:///D%3A/work/a%20b -> D:\work\a b
 *   file://server/share/dir -> \\server\share\dir   (UNC。ホスト名が入る)
 * 解釈できない値なら null を返す。
 */
function fileUriToWindowsPath(uri) {
  const match = /^file:\/\/([^/]*)(\/.*)$/.exec(uri);
  if (!match) return null;
  const [, host, rawPath] = match;
  let cwdPath;
  try {
    cwdPath = decodeURIComponent(rawPath);
  } catch (_err) {
    return null; // 未エンコードの % を含む等、壊れたURI
  }
  if (/^\/[A-Za-z]:\//.test(cwdPath)) cwdPath = cwdPath.slice(1); // "/D:/..." -> "D:/..."
  cwdPath = cwdPath.replace(/\//g, '\\');
  if (host && host.toLowerCase() !== 'localhost') cwdPath = '\\\\' + host + cwdPath;
  return cwdPath;
}

function updateTabLabel(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  // 手動でリネームされていればそちらを優先し、cwdの変化では上書きしない
  t.label.textContent = t.title || shortenCwd(t.cwd);
}

function applyTabColor(tabId, color) {
  const t = tabs.get(tabId);
  if (!t) return;
  t.color = color;
  // 色は左端の帯で表す。背景はCSS変数(配色に追従)に任せる。
  t.tabEl.style.borderLeftColor = PRESETS.tabBarColor(color, currentSettings.theme);
}

/**
 * サイドバーの色を今の配色に合わせる。
 * 端末だけ配色が変わってサイドバーが暗いまま取り残されると、明るい配色を
 * 選んだときに画面が半端に見えるため、まとめてCSS変数へ流し込む。
 */
function applySidebarTheme() {
  const ui = PRESETS.themeUi(currentSettings.theme);
  const set = PRESETS.colorSet(currentSettings.theme);
  const root = document.documentElement.style;
  root.setProperty('--term-bg', PRESETS.themeColors(currentSettings.theme).background);
  root.setProperty('--sidebar-bg', ui.sidebar);
  root.setProperty('--sidebar-active-bg', ui.sidebarActive);
  root.setProperty('--sidebar-hover-bg', ui.sidebarHover);
  root.setProperty('--sidebar-border', ui.border);
  root.setProperty('--sidebar-text', ui.text);
  root.setProperty('--input-bg', ui.inputBg);
  root.setProperty('--input-border', ui.inputBorder);
  // 状態の●もタブの帯と同じ表から引く(明るい地の上で淡い色が沈むのを防ぐ)
  root.setProperty('--dot-none', set.dim);
  root.setProperty('--dot-idle', set.green);
  root.setProperty('--dot-busy', set.yellow);
  root.setProperty('--dot-waiting', set.red);
  root.setProperty('--accent', set.blue);

  // 既にあるタブの帯も引き直す(配色が変われば同じ色名でも値が変わるため)
  for (const [tabId, t] of tabs) applyTabColor(tabId, t.color);
}

// --- 並び順(DOMが正) ------------------------------------------------------

/** 画面に見えている順のタブID一覧 */
function tabIdsInOrder() {
  return Array.from(tabList.children)
    .map((el) => el.dataset.tabId)
    .filter((id) => tabs.has(id));
}

function notifyReorder() {
  window.ptyApi.reorderTabs(tabIdsInOrder());
}

// 右クリックメニューの「最終使用順に並べ替え」。順番は main が決める
window.ptyApi.onSortTabs(({ order }) => {
  for (const id of order) {
    const t = tabs.get(id);
    if (t) tabList.appendChild(t.tabEl);
  }
  notifyReorder();
  const active = tabs.get(activeTabId);
  if (active) active.tabEl.scrollIntoView({ block: 'nearest' });
});

// before=true: targetの手前に挿入 / before=false: targetの直後に挿入
// (targetが最後の行で after を指定すると、そのまま末尾へ移動する)
function reorderTab(draggedId, targetId, before) {
  const draggedEl = tabs.get(draggedId)?.tabEl;
  const targetEl = tabs.get(targetId)?.tabEl;
  if (!draggedEl || !targetEl || draggedEl === targetEl) return;
  // nextSiblingがnullなら末尾に追加される
  tabList.insertBefore(draggedEl, before ? targetEl : targetEl.nextSibling);
  notifyReorder();
}

// --- アクティブタブ --------------------------------------------------------

function activateTab(tabId, { notify = true } = {}) {
  if (!tabs.has(tabId)) return;
  activeTabId = tabId;
  for (const [id, t] of tabs) {
    const isActive = id === tabId;
    t.container.classList.toggle('active', isActive);
    t.tabEl.classList.toggle('active', isActive);
  }
  tabs.get(tabId).term.focus();
  fitActive();
  // main側から指示されたアクティブ化を送り返すと往復するだけなので、そのときは送らない
  if (notify) window.ptyApi.setActiveTab(tabId);
}

function fitActive() {
  const t = tabs.get(activeTabId);
  if (!t) return;
  t.fitAddon.fit();
  // サイズが実際に変わった時だけリサイズを送る。
  // 変わっていないのに毎回送ると、シェル側がそのたびに画面を再描画し、
  // タブを見るだけで表示が消えてしまう原因になっていた。
  const { cols, rows } = t.term;
  if (t.lastSentCols !== cols || t.lastSentRows !== rows) {
    t.lastSentCols = cols;
    t.lastSentRows = rows;
    window.ptyApi.resize(activeTabId, cols, rows);
  }
}

/**
 * 貼り付けるテキストを行に分ける。
 * 末尾の改行1つは行数に数えない(「コマンド1行 + 改行」は複数行ではないため)。
 */
function splitPasteLines(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n$/, '')
    .split('\n');
}

/** 確認ダイアログに載せる抜粋(長すぎると読めないので先頭のみ) */
function pastePreview(lines) {
  const head = lines.slice(0, PASTE_PREVIEW_LINES).join('\n');
  const rest = lines.length - PASTE_PREVIEW_LINES;
  return rest > 0 ? `${head}\n… 他 ${rest} 行` : head;
}

/**
 * クリップボードの内容をそのタブへ貼り付ける。
 * term.paste() が「CRLF -> CR の正規化」と「ブラケットペースト(\x1b[200~ 〜 \x1b[201~)の
 * 付与」を端末の状態に応じて行う。結果は通常の入力と同じく onData を通るので、
 * PTYへの送信も既存の経路にそのまま乗る。
 */
async function pasteFromClipboard(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  const text = await window.ptyApi.readClipboard();
  if (!text) return;

  if (await needsPasteConfirm(t, text)) {
    const lines = splitPasteLines(text);
    const ok = await window.ptyApi.confirmMultilinePaste(lines.length, pastePreview(lines));
    if (!ok) return;
  }

  t.term.paste(text);
  // 確認ダイアログや右クリックメニューでフォーカスが外れているので戻す
  t.term.focus();
}

async function needsPasteConfirm(t, text) {
  if (currentSettings.confirmMultilinePaste === false) return false;
  if (splitPasteLines(text).length < 2) return false;
  // ブラケットペースト対応のシェルなら、複数行でも実行されず入力欄に載るだけなので確認は不要。
  // (現状のPowerShell + ConPTY では無効なので、実際にはほぼ常に確認する)
  if (t.term.modes.bracketedPasteMode) return false;
  return true;
}

/**
 * 画面末尾のテキストを取り出す。
 * viewportY(今スクロールして見えている位置)ではなく buffer の末尾を基準にするので、
 * 利用者がスクロールバックを遡っていても判定結果が変わらない。
 */
function screenTail(term, rows = CAPTURE_ROWS) {
  const buf = term.buffer.active;
  const lineAt = (i) => buf.getLine(i)?.translateToString(true) ?? '';

  // バッファ末尾からそのまま数えてはいけない。
  // 画面が縦に長く内容が上部だけの場合、末尾は空行ばかりで何も読めなくなる。
  // まず「最後に文字がある行」まで戻り、そこを基準に遡る。
  let end = buf.length;
  while (end > 0 && lineAt(end - 1) === '') end -= 1;

  const start = Math.max(0, end - rows);
  const lines = [];
  for (let i = start; i < end; i++) lines.push(lineAt(i));
  return lines.join('\n');
}

/** 出力が落ち着いたら、そのタブの画面末尾を調査用に書き出す */
function scheduleScreenCapture(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  clearTimeout(t.captureTimer);
  t.captureTimer = setTimeout(() => {
    if (currentSettings.captureScreen !== true) return;
    const text = screenTail(t.term);
    if (text === t.lastCapture) return; // 変化が無ければ書かない
    t.lastCapture = text;

    const buf = t.term.buffer.active;
    window.ptyApi.sendScreenCapture({
      tabId,
      text,
      bufferType: buf.type,
      cursorX: buf.cursorX,
      cursorY: buf.cursorY,
      rows: text ? text.split('\n').length : 0,
      // シェル統合のOSC 7はプロンプト描画のたびに届く。
      // 「直前にプロンプトが出た＝コマンドは動いていない」の目安になる。
      sincePromptMs: t.lastPromptAt === null ? null : Date.now() - t.lastPromptAt,
    });
  }, CAPTURE_QUIET_MS);
}

// --- タブの生成・破棄 ------------------------------------------------------

/**
 * 描画をWebGLに切り替える。
 *
 * rescaleOverlappingGlyphs(はみ出すグリフを縮める)はDOM描画では効かないため、
 * ①②のような文字を1セルに収めるにはこちらが要る。描画自体も速くなる。
 *
 * 画面の設定やドライバの都合でWebGLを使えない環境があるので、失敗しても
 * 止めずにDOM描画のまま続ける(その場合グリフのはみ出しは直らない)。
 */
function attachRenderer(tabId, term) {
  if (typeof WebglAddon === 'undefined') {
    logToMain('warn', 'WebGLの描画を読み込めませんでした(DOM描画で続けます)', { tabId });
    return;
  }
  try {
    const addon = new WebglAddon.WebglAddon();
    // GPU側の都合で描画コンテキストが失われることがある。
    // そのまま放置すると画面が固まるので、破棄してDOM描画へ戻す。
    addon.onContextLoss(() => {
      logToMain('warn', 'WebGLの描画が失われたためDOM描画へ戻します', { tabId });
      addon.dispose();
    });
    term.loadAddon(addon);
  } catch (err) {
    logToMain('warn', 'WebGLを使えないためDOM描画で続けます', { tabId, err: String(err) });
  }
}

function createTerminal(tabId, container) {
  const term = new Terminal({
    fontFamily: PRESETS.TERMINAL_FONT_FAMILY,
    fontSize: currentSettings.fontSize,
    theme: PRESETS.themeColors(currentSettings.theme),
    cursorBlink: true,
    scrollback: 5000,
    // 1セルに収まらないグリフを横に縮めて隣へはみ出させない。
    // ①②などは @font-face 側で半角の字形を当てているので、ここで縮むのは
    // 半角の字形を持たない字(★※℃など)だけになる。
    // なおこの指定はDOM描画では効かないため、下の attachRenderer が要る。
    rescaleOverlappingGlyphs: true,
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  attachRenderer(tabId, term);

  term.onData((data) => window.ptyApi.write(tabId, data));

  // シェル統合スクリプトが送るOSC7から解析されたcwdを受け取る
  term.parser.registerOscHandler(7, (data) => {
    const t0 = tabs.get(tabId);
    if (t0) t0.lastPromptAt = Date.now();
    const cwdPath = fileUriToWindowsPath(data);
    if (cwdPath) {
      const t = tabs.get(tabId);
      if (t) t.cwd = cwdPath;
      window.ptyApi.reportCwd(tabId, cwdPath);
      updateTabLabel(tabId);
    }
    return true;
  });

  // 右クリックのメニューは、xterm より先に(capture)受け取って止める。
  //
  // xterm.js は右クリックされると、隠しテキストエリアをマウス位置へ移動し、
  // そこへ選択中の文字列を入れて全選択する。ブラウザ標準のコンテキストメニューで
  // 「コピー」を効かせるための下準備だが、kanaterm は自前のメニューを出すので
  // 不要なうえ、端末の上に「選択済みの文字が入った入力欄」が居座ることになる。
  // 貼り付けが二重に走る事故のもとなので、そもそも届かせない。
  container.addEventListener(
    'contextmenu',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.ptyApi.showContextMenu(tabId);
    },
    true
  );

  // 右ボタンの押下・解放も xterm へ届かせない。
  //
  // Claude Code はマウス操作を自分で受け取るモード(マウストラッキング)で動くので、
  // xterm は右ボタンの押下をそのままアプリへ送る(ESC[<2;x;yM)。Claude Code は
  // それを「選択があればコピー、無ければ貼り付け」と解釈するため、kanaterm の
  // メニューを出しただけで、裏で貼り付けまで走っていた。右クリックは kanaterm の
  // メニューに一本化し、アプリへは送らない(contextmenu は別のイベントなので出る)。
  for (const type of ['mousedown', 'mouseup']) {
    container.addEventListener(
      type,
      (e) => {
        if (e.button === 2) e.stopPropagation();
      },
      true
    );
  }

  // カーソルの表示/非表示(DECTCEM: ESC[?25h / ESC[?25l)を控えておく。
  // Claude Code はカーソルを隠している間、右端に置いている。その位置を
  // 入力位置と取り違えないために使う(attachImeAnchor を参照)。
  // false を返して、xterm 本来の処理はそのまま行わせる。
  for (const [final, hidden] of [['h', false], ['l', true]]) {
    term.parser.registerCsiHandler({ prefix: '?', final }, (params) => {
      if (params.includes(25)) {
        const t = tabs.get(tabId);
        if (t) t.cursorHidden = hidden;
      }
      return false;
    });
  }

  const stopImeAnchor = attachImeAnchor(tabId, term, container);

  return { term, fitAddon, stopImeAnchor };
}

function createTabRow(tabId, cwd, color, title) {
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.draggable = true;
  tabEl.dataset.tabId = tabId;
  tabEl.style.borderLeftColor = PRESETS.tabBarColor(color, currentSettings.theme);

  const dot = document.createElement('span');
  dot.className = 'status-dot none';
  dot.title = STATUS_LABELS.none;

  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = title || shortenCwd(cwd);
  label.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    startRenameTab(tabId);
  });

  const closeBtn = document.createElement('span');
  closeBtn.className = 'close';
  closeBtn.textContent = '×';
  closeBtn.title = 'このタブを閉じる';
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    requestCloseTab(tabId);
  });

  tabEl.append(dot, label, closeBtn);
  tabEl.addEventListener('click', () => activateTab(tabId));

  // タブ本体用の右クリックメニュー(色・名前・閉じる)。
  // ターミナル本体用のメニューとは別なので、ここで確実に止めておく。
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.ptyApi.showTabContextMenu(tabId);
  });

  attachDragHandlers(tabEl, tabId);
  tabList.appendChild(tabEl);
  return { tabEl, label, dot };
}

function attachDragHandlers(tabEl, tabId) {
  tabEl.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', tabId);
    e.dataTransfer.effectAllowed = 'move';
  });
  tabEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    tabEl.classList.add('drag-over');
  });
  tabEl.addEventListener('dragleave', (e) => {
    // 子要素(ラベル等)へ移っただけの dragleave では消さない。消すと線がちらつく。
    if (tabEl.contains(e.relatedTarget)) return;
    tabEl.classList.remove('drag-over');
  });
  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    tabEl.classList.remove('drag-over');
    const draggedId = e.dataTransfer.getData('text/plain');
    if (!draggedId || draggedId === tabId) return;
    // ドロップ位置が行の上半分か下半分かで、手前/後ろどちらに挿すかを決める。
    // これにより一番下(最後尾)への移動も可能になる。
    const rect = tabEl.getBoundingClientRect();
    reorderTab(draggedId, tabId, e.clientY < rect.top + rect.height / 2);
  });
}

function createTabUI(tabId, cwd, color, title) {
  if (tabs.has(tabId)) return; // 二重生成の保険

  const container = document.createElement('div');
  container.className = 'pane';
  panes.appendChild(container);

  const { term, fitAddon, stopImeAnchor } = createTerminal(tabId, container);

  // ドラッグで選択した瞬間に自動でクリップボードへコピーする。
  // 右クリック(メニュー表示)でここに入ると選択が意図せず上書きされるので左ボタンのみ。
  //
  // 離す場所は端末の上とは限らない。行末から行頭へ選ぶと左隣のサイドバーへ
  // はみ出しやすく、ウィンドウの外で離すこともある。端末(container)で mouseup を
  // 待つとそれらを取りこぼすため、端末で押された時だけ window 側で離すのを待つ。
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const onUp = (up) => {
      if (up.button !== 0) return;
      window.removeEventListener('mouseup', onUp);
      if (term.hasSelection()) window.ptyApi.copyText(term.getSelection());
    };
    window.addEventListener('mouseup', onUp);
  });

  const { tabEl, label, dot } = createTabRow(tabId, cwd, color, title);

  tabs.set(tabId, {
    term,
    fitAddon,
    container,
    tabEl,
    label,
    cwd,
    color: color || null,
    title: title || null,
    // --- 画面キャプチャ(調査用) ---
    captureTimer: null,
    lastCapture: null,
    // 最後にプロンプト(OSC 7)が描画された時刻
    lastPromptAt: null,
    // --- Claude Code の状態 ---
    dot,
    status: 'none',        // 表示に反映済みの状態
    pendingStatus: 'none', // 判定はされたが、まだ回数が足りない状態
    pendingCount: 0,
    lastOutputAt: 0,       // 最後に出力が届いた時刻（画面が動いているかの判断に使う）
    // 出力が落ち着いている時のカーソル位置（変換候補をここへ寄せる）
    imeAnchor: null,
    // アプリがカーソルを隠しているか(隠している間の位置は入力位置として使わない)
    cursorHidden: false,
    stopImeAnchor,
  });

  // main側から明示のアクティブ化指示が来るが、何も表示されない瞬間を作らないよう
  // 最初の1枚だけは即座に出す
  if (!activeTabId) activateTab(tabId, { notify: false });
}

function destroyTabUI(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  // 破棄したTerminalに書き込むと例外になるため、各種タイマーを先に止める
  clearTimeout(t.captureTimer);
  t.stopImeAnchor();
  t.term.dispose();
  t.container.remove();
  t.tabEl.remove();
  tabs.delete(tabId);
}

function requestCloseTab(tabId) {
  if (!tabs.has(tabId)) return;

  if (tabs.size <= 1) {
    // 最後の1枚は「タブを閉じる」のではなくウィンドウごと閉じる。
    // これにより記録(state.json)はそのまま残り、次回起動時にタブ構成が復元される。
    window.close();
    return;
  }

  // 閉じた後にどこへ移るかは「見えている並び」で決める(下 -> 無ければ上)
  const ids = tabIdsInOrder();
  const idx = ids.indexOf(tabId);
  const nextId = ids[idx + 1] || ids[idx - 1] || null;
  const wasActive = activeTabId === tabId;

  destroyTabUI(tabId);
  // 手放す前の最後の画面内容は保存しない
  // (main側でこのタブの画面内容ファイルは削除される)
  window.ptyApi.closeTab(tabId);

  if (wasActive && nextId) activateTab(nextId);
}

function startRenameTab(tabId) {
  const t = tabs.get(tabId);
  if (!t || !t.label.isConnected) return; // 既に編集中なら何もしない
  // input内でのテキスト選択がタブのドラッグ操作と衝突しないよう、編集中は無効化する
  t.tabEl.draggable = false;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-input';
  input.value = t.title || shortenCwd(t.cwd);
  t.label.replaceWith(input);
  input.focus();
  input.select();

  const commit = () => {
    const newTitle = input.value.trim();
    t.title = newTitle || null; // 空にしたら自動(cwd由来)表示に戻す
    input.replaceWith(t.label);
    t.tabEl.draggable = true;
    updateTabLabel(tabId);
    window.ptyApi.setTabTitle(tabId, t.title);
  };

  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      input.value = t.title || shortenCwd(t.cwd);
      input.blur();
    }
  });
}

// --- メインプロセスからのイベント -------------------------------------------

window.ptyApi.onTabCreate(({ id, cwd, color, title }) => {
  createTabUI(id, cwd, color, title);
});

window.ptyApi.onTabActivate(({ tabId }) => {
  activateTab(tabId, { notify: false });
});

window.ptyApi.onTabColorChanged(({ tabId, color }) => {
  applyTabColor(tabId, color);
});

window.ptyApi.onRequestCloseTab(({ tabId }) => requestCloseTab(tabId));

window.ptyApi.onRequestRenameTab(({ tabId }) => startRenameTab(tabId));

window.ptyApi.onRequestPaste(({ tabId }) => pasteFromClipboard(tabId));

window.ptyApi.onData(({ tabId, data }) => {
  const t = tabs.get(tabId);
  if (!t) return;
  t.term.write(data);
  t.lastOutputAt = Date.now();
  if (currentSettings.captureScreen === true) scheduleScreenCapture(tabId);
});

window.ptyApi.onExit(({ tabId, code }) => {
  const t = tabs.get(tabId);
  if (!t) return;
  // シェルが終了したタブは、以後どのキーを打っても反応しない。
  // 見た目でそれと分かるようにしておく(タブ自体は明示的に閉じるまで残す)。
  t.exited = true;
  t.tabEl.classList.add('exited');
  t.term.write(`\r\n\r\n[プロセス終了: code=${code}]\r\n`);
});

window.ptyApi.onSettingsInit((settings) => {
  currentSettings = settings;
  applySidebarTheme();
});

window.ptyApi.onSettingsApply((settings) => {
  currentSettings = settings;
  const theme = PRESETS.themeColors(currentSettings.theme);
  for (const t of tabs.values()) {
    t.term.options.fontSize = currentSettings.fontSize;
    t.term.options.theme = theme;
  }
  applySidebarTheme();
  // アクティブなタブは今すぐ反映。非表示のタブは次にアクティブになった時、
  // fitActive() がサイズの変化を検知して自動的に追従する。
  fitActive();
});

// --- 操作 -----------------------------------------------------------------

newTabBtn.addEventListener('click', () => window.ptyApi.newTab(activeTabId));

// タブの行数が少ないと、リスト下部に何もない余白ができる。
// そこへドロップした場合は「末尾へ移動」として扱う
// (個々のタブ行のdropハンドラは、タブ行そのものにドロップした時しか反応しないため)
tabList.addEventListener('dragover', (e) => {
  if (e.target !== tabList) return; // タブ行の上ならそちら側のハンドラに任せる
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
});
tabList.addEventListener('drop', (e) => {
  if (e.target !== tabList) return;
  e.preventDefault();
  const draggedEl = tabs.get(e.dataTransfer.getData('text/plain'))?.tabEl;
  if (!draggedEl) return;
  tabList.appendChild(draggedEl);
  notifyReorder();
});

// アプリ側のショートカットは、xterm本体が処理する前にキャプチャフェーズで横取りする。
// xterm は defaultPrevented を見ずにキーをPTYへ送るため、preventDefault だけでは
// 制御文字(Ctrl+V なら ^V、Ctrl+Tab なら TAB)がシェルへ流れてしまう。
// stopPropagation で xterm のリスナーまで届かせないのが要点。
function handleShortcut(e) {
  if (!e.key) return false; // IME確定時など key が無いイベントが来ることがある
  const key = e.key.toLowerCase();

  // Shift+Enter で改行を入れる（送信しない）。
  // Claude Code のようなTUIは「改行の挿入」と「送信」を ESC+CR と CR で区別するが、
  // xterm.js の Enter は修飾キーを Alt しか見ておらず、
  //   Alt+Enter   -> ESC + CR
  //   それ以外    -> CR
  // となるため、Shift+Enter が送信になってしまう。ここで ESC+CR に振り替える。
  // term.input() を使うのは、通常の入力と同じく onData を通すため
  // (PTYへの送信が既存の経路に乗る)。
  if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    const t = tabs.get(activeTabId);
    if (t) t.term.input(ESC + CR);
    return true;
  }

  // Ctrl+V / Ctrl+Shift+V で貼り付け(Windowsの端末としてはCtrl+Vが自然)
  if (e.ctrlKey && !e.altKey && key === 'v') {
    if (activeTabId) pasteFromClipboard(activeTabId);
    return true;
  }
  if (e.ctrlKey && e.shiftKey && key === 't') {
    window.ptyApi.newTab(activeTabId);
    return true;
  }
  if (e.ctrlKey && e.shiftKey && key === 'w') {
    if (activeTabId) requestCloseTab(activeTabId);
    return true;
  }
  if (e.ctrlKey && e.key === 'Tab') {
    // 見えている並びで循環させる(Mapの列挙順は並べ替えを反映しない)
    const ids = tabIdsInOrder();
    if (ids.length > 1) {
      const idx = ids.indexOf(activeTabId);
      const step = e.shiftKey ? -1 : 1;
      activateTab(ids[(idx + step + ids.length) % ids.length]);
    }
    return true;
  }
  return false;
}

window.addEventListener(
  'keydown',
  (e) => {
    // タブ名の編集中(input)は、ブラウザ標準のテキスト編集(Ctrl+V等)に任せる
    if (e.target instanceof HTMLInputElement) return;
    if (!handleShortcut(e)) return;
    e.preventDefault();
    e.stopPropagation();
  },
  true
);

// ウィンドウのリサイズ中は大量にイベントが来るので、描画1フレームにつき1回へ間引く
let fitScheduled = false;
window.addEventListener('resize', () => {
  if (fitScheduled) return;
  fitScheduled = true;
  requestAnimationFrame(() => {
    fitScheduled = false;
    fitActive();
  });
});

// 右クリックでコンテキストメニューを表示する
window.addEventListener('contextmenu', (e) => {
  // タブ名の編集中(input)は、テキスト編集の妨げになるので何も出さない
  if (e.target instanceof HTMLInputElement) return;
  e.preventDefault();
  if (activeTabId) window.ptyApi.showContextMenu(activeTabId);
});

setInterval(tickTabStatuses, STATUS_TICK_MS);
