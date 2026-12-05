/* ========================================
   ガイア動物病院 レジシステム
   メインロジック
   ── 第2弾（記録・会計系）反映済み
   ======================================== */

// ===== 設定 =====
// GAS のWebアプリURLは config.js（window.GAS_URL）で設定します。
// 本体を差し替えてもURLが消えないよう、設定はこのファイルから分離しています。
const GAS_URL = (typeof window !== "undefined" && window.GAS_URL) ? window.GAS_URL : "YOUR_GAS_URL_HERE";

// ===== 状態 =====
const state = {
  products: [],         // 商品マスタ
  staff: [],            // 担当者マスタ
  cart: [],             // 注文リスト
  selectedItemId: null, // 選択中の注文行ID
  activeCategory: "",   // 選択中のタブ。空のときは setupUI が左端のタブを選ぶ
  searchQuery: "",
  currentDose: null,    // 用量モーダル選択中
  lastInvoiceNo: null   // 直近の印刷でサーバ採番された伝票番号
};

const MAX_CART_ITEMS = 11; // 印刷の都合上、1会計の明細は11件まで
const MAX_STAFF = 4;       // 【第2弾】担当獣医は最大4人
const MAX_PETS = 6;        // ペットは最大6匹（1会計に複数ペットをまとめる場合用）

let itemIdCounter = 1;

// ===== 日付ユーティリティ =====
// 端末のローカル時刻で「YYYY-MM-DD」を返す。
// toISOString() はUTCに変換されるため、日本時間(UTC+9)の朝9時前は前日の日付に
// なってしまう。開院準備でページを開くと前日日付になる不具合の原因だったので、
// ローカルの年月日を直接組み立てる。
function todayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 画面を開いたまま日付が変わった場合に、会計日を自動で今日へ更新する。
// カートに商品が入っている会計中は書き換えない（会計途中に日付が変わると混乱するため）。
// 変更した場合はトーストで知らせる。
let lastKnownDate = "";

function refreshVisitDateIfStale() {
  const el = document.getElementById("visitDate");
  if (!el) return;
  const today = todayLocal();
  if (lastKnownDate === today) return;      // 日付は変わっていない
  if (el.value === today) { lastKnownDate = today; return; }

  // 会計中（カートに商品あり）は自動で書き換えず、次のクリア時に反映させる
  if (state.cart.length > 0) return;

  const before = el.value;
  el.value = today;
  lastKnownDate = today;
  if (before && before !== today) {
    showToast("日付が変わったため会計日を " + today + " に更新しました");
  }
}

// ===== 初期化 =====
window.addEventListener("DOMContentLoaded", async () => {
  // 印刷で使うフォントを先に読み込んでおく（印刷プレビューを開いてから取りに行くと待たされる）
  try {
    if (document.fonts && document.fonts.load) {
      ["400 12px 'Noto Sans JP'", "500 12px 'Noto Sans JP'", "700 12px 'Noto Sans JP'",
       "600 12px 'Noto Serif JP'", "700 12px 'Noto Serif JP'"].forEach(f => document.fonts.load(f, "明細書控あ"));
    }
  } catch (e) {}

  // 日付を今日に（ローカル時刻基準）
  document.getElementById("visitDate").value = todayLocal();
  lastKnownDate = todayLocal();

  // 日跨ぎ対策：1分ごとに日付を点検し、変わっていれば会計日を更新する
  setInterval(refreshVisitDateIfStale, 60 * 1000);

  // タブを再表示した時・ウィンドウにフォーカスが戻った時にも即点検する
  // （iPadでバックグラウンドに回っている間はタイマーが止まるため）
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshVisitDateIfStale();
  });
  window.addEventListener("focus", refreshVisitDateIfStale);

  // 検索バー
  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.searchQuery = e.target.value.trim();
    updateSearchClearBtn();
    renderProducts();
  });

  // 編集パネルの数量ショートカット
  document.getElementById("qtyShortcut").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    e.preventDefault();
    const add = btn.dataset.add;
    const qtyInput = document.getElementById("editQty");
    if (add === "clear") {
      qtyInput.value = "0";
      applyEdit();
      qtyInput.focus();
      qtyInput.select();
      return;
    }
    const cur = parseFloat(qtyInput.value) || 0;
    const next = Math.max(0, Math.round((cur + parseFloat(add)) * 100) / 100);
    qtyInput.value = next;
    applyEdit();
  });

  // 編集パネルの入力
  document.getElementById("editQty").addEventListener("input", applyEdit);
  document.getElementById("editPrice").addEventListener("input", applyEdit);

  // モーダル外クリックで閉じる
  document.querySelectorAll(".modal-overlay").forEach(o => {
    o.addEventListener("click", (e) => {
      if (e.target === o) o.classList.add("hidden");
    });
  });

  // 接続状態の表示をタップすると、失敗時は原因と再読み込みの案内を出す
  ["connText", "connStatus"].forEach(function (id) {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", showConnDetail);
  });

  // データ読み込み
  await loadMasterData();
});

// ===== カテゴリタブの並び順（2026-09 現場の要望で決定） =====
// 商品マスタと薬品・物品マスタの2シートに分かれているが、タブの順番はここで決める。
// 以前は「シートに出てきた順」だったため、診療系の後に薬・物販系がまとめて並んでいた。
//
// 1要素が1つのタブ位置。先頭が今のカテゴリ名、後ろは旧名。
// 旧名も並べてあるのは、マスタのカテゴリ名を書き換える前後どちらでも
// 同じ位置に出すため（コードとマスタの更新の順番に左右されないように）。
//
// ここに無いカテゴリが今後マスタに増えた場合は「その他」の直前に並ぶ（消えることはない）。
// 名前の照合は全角半角・空白の違いを無視する（catKey）。
const CATEGORY_TAB_ORDER = [
  ["診察"],
  ["検査"],
  ["処置"],
  ["注射"],
  ["vac・MC", "ワクチン・チップ"],
  ["手術"],
  ["処方薬"],
  ["処方薬（外用）", "処方薬（外用薬）", "処方薬（外用・軟膏）"],
  ["処方薬（注射）"],
  ["医療材料", "消耗品・医療材料"],
  ["駆虫薬", "ワクチン・駆虫薬"],
  ["民宿・トリミング"],
  ["フード", "フード・サプリ"],
  ["その他"],
  ["スタッフ割", "スタッフ割引"]
];
const UNLISTED_CATEGORY_BEFORE = "その他";   // 一覧に無いカテゴリはこの直前に並べる

// カテゴリ名の照合用キー。
// 「処方薬(外用)」と「処方薬（外用）」、末尾の空白などを同じ名前として扱う。
function catKey(c) {
  return String(c == null ? "" : c).normalize("NFKC").replace(/\s+/g, "");
}

// マスタのカテゴリ名の一覧を、タブに出す順に並べて返す（重複と空は除く）。
function orderCategoryTabs(categories) {
  const rank = {};
  CATEGORY_TAB_ORDER.forEach((names, i) => names.forEach(n => { rank[catKey(n)] = i; }));
  const beforeKey = catKey(UNLISTED_CATEGORY_BEFORE);
  const unlistedRank = (beforeKey in rank) ? rank[beforeKey] - 0.5 : CATEGORY_TAB_ORDER.length;

  const uniq = [...new Set(categories.map(c => String(c == null ? "" : c)).filter(c => c.trim() !== ""))];
  return uniq
    .map((c, appear) => ({ c, appear, r: (catKey(c) in rank) ? rank[catKey(c)] : unlistedRank }))
    // 同じ位置どうし（一覧に無いもの同士・新旧の名前が混在している場合）はマスタに出てきた順
    .sort((a, b) => (a.r - b.r) || (a.appear - b.appear))
    .map(x => x.c);
}

// ===== マスタデータ読み込み =====
async function loadMasterData() {
  showLoading("商品マスタを読み込み中…");

  // GAS URL未設定時：デモデータで動作
  if (GAS_URL === "YOUR_GAS_URL_HERE") {
    setConnStatus("error", "未接続（デモモード）");
    state.products = getDemoProducts();
    state.staff = getDemoStaff();
    setupUI();
    hideLoading();
    showToast("デモモード：GAS_URLを設定してください", "error");
    return;
  }

  let data = null;
  let lastErr = null;

  // 失敗しても間を置いてやり直す。
  // GASの応答URL（user_content_key）は短時間で失効するため、取り直せば通ることが多い。
  // 1回ごとに打ち切り時間を決めてあるので、最悪でも40秒ほどで結論が出る。
  //
  // 【2026-09 見直し】以前は 7秒→9秒→11秒 の3回だった。
  // 実測（DevTools）で分かったこと：
  //   ・1回目が7秒で打ち切られ、その直後の2回目が成功していた
  //   ・GASの入口（302）は1.66秒で返っている。遅いのはマスタの組み立て
  //   ・本体は36KBで届く（256KBのJSONがgzipされている）。転送は遅くない
  // つまり1回目を打ち切ったあともGAS側は走り続けてキャッシュを埋め、
  // 2回目がそれを拾っていた。1回目の7秒が短すぎただけだった。
  //
  // abort() で止まるのはブラウザ側だけで、GASの実行は止まらない。
  // Apps Scriptは同じユーザーの同時実行を順番待ちさせるので、
  // 短く刻んで何度も投げると、後の試行ほど前の実行の後ろに並んで不利になる。
  // そのため「回数を減らして1回を長く」に変えた。
  // 間の3秒は、打ち切った実行が終わるのを待つための時間。
  //
  // なお会計送信（printBtnInsuranceTimer）は30秒で切っている。
  // マスタ読み込みのほうが重い処理なので、それより短くしない。
  const ATTEMPTS = [
    { timeout: 25000, wait: 3000 },
    { timeout: 12000, wait: 0    }
  ];
  for (let attempt = 0; attempt < ATTEMPTS.length; attempt++) {
    try {
      data = await fetchMasterOnce(ATTEMPTS[attempt].timeout);
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < ATTEMPTS.length - 1) {
        // 何が起きているかをその場に出す。原因が分からないまま待たされるのを避ける。
        showLoadingError(
          "読み込みに失敗しました。再試行中…（" + (attempt + 2) + "回目 / 全" + ATTEMPTS.length + "回）",
          e && e.message ? e.message : String(e)
        );
        await new Promise(function (r) { setTimeout(r, ATTEMPTS[attempt].wait); });
      }
    }
  }
  clearLoadingError();

  if (!data) {
    // ここに来るのは通信・サーバ側の失敗だけ。画面描画の失敗と混ざらないようにしている。
    lastLoadError = describeLoadError(lastErr);

    // 前回読めたマスタが残っていればそれを使う。
    // デモデータは単価も技術料も実物と違うので、気づかず会計されると実害が出る。
    const cache = loadMasterCache();
    if (cache) {
      const age = describeCacheAge(cache.savedAt);
      state.products = cache.products;
      state.staff = cache.staff || [];
      lastLoadError.detail += "\n\n※ " + age + "に読み込んだマスタで動作しています。\n" +
                              "その後にマスタを変更していれば反映されていません。";
      setConnStatus("warn", "前回のマスタ");
      safeSetupUI();
      hideLoading();
      showToast("接続できないため、" + age + "のマスタで動作中です（右上をタップで詳細）", "error");
      return;
    }

    setConnStatus("error", "接続エラー");
    state.products = getDemoProducts();
    state.staff = getDemoStaff();
    safeSetupUI();
    hideLoading();
    showToast("マスタ読み込みエラー：" + lastLoadError.short + "（右上の接続エラーをタップで詳細）", "error");
    return;
  }

  state.products = data.products || [];
  state.staff = data.staff || [];
  lastLoadError = null;
  saveMasterCache(data);          // 次に失敗したときの控えとして残す
  setConnStatus("ok", "接続済み");
  safeSetupUI();
  hideLoading();
}

// ===== マスタのキャッシュ =====
// 読み込みに失敗したとき、デモデータではなく前回のマスタで会計できるようにする。
// デモデータのまま気づかず会計すると、単価も技術料も実際と違うものが記録されてしまう。
const MASTER_CACHE_KEY = "gaia_master_cache_v1";

function saveMasterCache(data) {
  try {
    localStorage.setItem(MASTER_CACHE_KEY, JSON.stringify({
      savedAt: Date.now(),
      products: data.products || [],
      staff: data.staff || []
    }));
  } catch (e) {
    // 保存できなくても動作に支障はないので黙って諦める
    // （プライベートモードや容量超過でここに来ることがある）
  }
}

function loadMasterCache() {
  try {
    const raw = localStorage.getItem(MASTER_CACHE_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw);
    if (!c || !Array.isArray(c.products) || !c.products.length) return null;
    return c;
  } catch (e) {
    return null;
  }
}

// 「3日前」のような表記にする（いつのマスタかを伝えるため）
function describeCacheAge(savedAt) {
  const ms = Date.now() - Number(savedAt || 0);
  if (!isFinite(ms) || ms < 0) return "取得時期不明";
  const min = Math.floor(ms / 60000);
  if (min < 1) return "たった今";
  if (min < 60) return min + "分前";
  const hour = Math.floor(min / 60);
  if (hour < 24) return hour + "時間前";
  return Math.floor(hour / 24) + "日前";
}

// マスタ取得の1回分。
// GASのウェブアプリは /exec から script.googleusercontent.com へリダイレクトして応答する。
// リダイレクト先に付く user_content_key は短時間で失効するのに、ブラウザが
// リダイレクトそのものをキャッシュしてしまうことがある。すると次回以降は
// 失効済みのURLへ直行して 404 になり「接続エラー」に見える。
// URLを毎回変え、キャッシュを使わない指定にして、これを避ける。
// タイムアウトを付けて取得する。
// 付けないと、応答が返らないときブラウザが諦めるまで数十秒〜数分待たされ、
// 乳白色の読み込み画面のまま何も操作できなくなる（現場で実際に起きた）。
async function fetchMasterOnce(timeoutMs) {
  const limit = timeoutMs || 25000;
  const url = GAS_URL + "?action=getMaster&_=" + Date.now();
  let ctrl = null, timer = null;
  if (typeof AbortController !== "undefined") {
    ctrl = new AbortController();
    timer = setTimeout(function () { ctrl.abort(); }, limit);
  }
  try {
    const opt = { cache: "no-store" };
    if (ctrl) opt.signal = ctrl.signal;
    const res = await fetch(url, opt);
    if (!res.ok) {
      throw new Error("HTTP " + res.status + (res.statusText ? " " + res.statusText : ""));
    }
    const data = await res.json();
    if (data.result !== "success") {
      throw new Error(data.message || "サーバが失敗を返しました");
    }
    data.products = unpackProducts(data);
    return data;
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new Error("応答がありません（" + Math.round(limit / 1000) + "秒で打ち切り）");
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// サーバから来た商品マスタを、これまで通りのオブジェクトの配列に戻す。
// 転送量を減らすため、サーバは「列名(cols)を1回＋各商品は値の配列」で返す。
// cols が無ければ従来のオブジェクト形式とみなすので、GASとGitHub Pagesの
// 更新タイミングがずれても、どちらの組み合わせでも動く。
function unpackProducts(data) {
  const rows = data.products || [];
  const cols = data.cols;
  if (!Array.isArray(cols) || !cols.length) return rows;   // 従来形式
  return rows.map(function (row) {
    // 念のため：配列でないものが混ざっていてもそのまま通す
    if (!Array.isArray(row)) return row;
    const o = {};
    for (let i = 0; i < cols.length; i++) o[cols[i]] = row[i];
    return o;
  });
}

// 画面描画の失敗を通信エラーと取り違えないよう、別で捕まえる
function safeSetupUI() {
  try {
    setupUI();
  } catch (e) {
    showToast("画面の準備でエラー：" + e.message, "error");
  }
}

// エラー内容を後から確認できる形にまとめる
function describeLoadError(e) {
  const name = (e && e.name) ? e.name : "Error";
  const msg  = (e && e.message) ? e.message : String(e);
  let hint = "";
  if (/^HTTP 404/.test(msg)) {
    hint = "GASの応答URLが失効しています。ページを再読み込みしてください。\n" +
           "繰り返す場合はGASを新しいバージョンでデプロイし直してください。";
  } else if (/Failed to fetch|NetworkError/i.test(msg)) {
    hint = "ネットワークに繋がっていない可能性があります。Wi-Fiを確認してください。";
  } else if (/Unexpected token|JSON/i.test(msg)) {
    hint = "GASがJSON以外を返しています。デプロイのアクセス権を確認してください。";
  } else if (/^HTTP 401|^HTTP 403/.test(msg)) {
    hint = "GASのアクセス権が「全員」になっているか確認してください。";
  }
  return {
    short: msg,
    detail: "発生時刻: " + new Date().toLocaleString("ja-JP") + "\n" +
            "種類: " + name + "\n" +
            "内容: " + msg + (hint ? "\n\n" + hint : "")
  };
}

// ===== UI初期化 =====
function setupUI() {
  // 【第2弾】担当者を複数追加UIとして初期化（1行目）
  initStaffArea();
  // ペットも複数追加UIとして初期化（1行目）
  initPetArea();

  // カテゴリタブ（各タブにカテゴリ色を適用）
  // 並び順は CATEGORY_TAB_ORDER で決める（シートの並びには依存しない）。
  // 「全て」タブは現場の要望で廃止した。全カテゴリから探すときは検索欄を使う。
  const cats = orderCategoryTabs(state.products.map(p => p.category));
  // 選択中のタブがマスタから消えた（カテゴリ名を書き換えた等）ときや、
  // 起動直後で未選択のときは、左端のタブを選ぶ
  if (!cats.includes(state.activeCategory)) state.activeCategory = cats[0] || "";
  const tabs = document.getElementById("categoryTabs");
  tabs.innerHTML = cats.map(c => {
    const col = getCategoryColor(c, "");
    const active = c === state.activeCategory;
    return `<button class="cat-tab${active ? " active" : ""}" data-cat="${escapeHtml(c)}" data-color="${col}" style="--tab-color:${col}">${escapeHtml(c)}</button>`;
  }).join("");
  const applyTabStyle = (btn) => {
    const col = btn.dataset.color;
    if (btn.classList.contains("active")) {
      btn.style.background = col;
      btn.style.borderColor = col;
      btn.style.color = "#fff";
    } else {
      btn.style.background = "var(--surface)";
      btn.style.borderColor = col;
      btn.style.color = col;
    }
  };
  tabs.querySelectorAll(".cat-tab").forEach(t => {
    applyTabStyle(t);
    t.addEventListener("click", () => {
      state.activeCategory = t.dataset.cat;
      tabs.querySelectorAll(".cat-tab").forEach(x => {
        x.classList.toggle("active", x === t);
        applyTabStyle(x);
      });
      renderProducts();
    });
  });

  renderProducts();
}

// ===== 【第2弾】担当獣医 複数追加UI =====
// staffArea に select を動的に追加/削除。最大4人。1人目は×ボタンなし。
function initStaffArea() {
  const area = document.getElementById("staffArea");
  area.innerHTML = "";
  buildStaffRow(area, 0, false); // 1人目（削除不可）
  updateAddStaffBtn();
}

function buildStaffRow(container, idx, removable) {
  const row = document.createElement("div");
  row.className = "staff-row";
  row.dataset.idx = idx;

  const sel = document.createElement("select");
  sel.className = "staff-select";
  sel.innerHTML = `<option value="">-- 選択 --</option>` + state.staff.map(s =>
    `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`
  ).join("");
  // 獣医を選んだ時点で警告を消す／看護師に変えたら再表示する
  sel.addEventListener("change", updateVetWarning);
  row.appendChild(sel);

  if (removable) {
    const delBtn = document.createElement("button");
    delBtn.className = "btn-remove-staff";
    delBtn.textContent = "×";
    delBtn.title = "この担当を削除";
    delBtn.onclick = () => {
      row.remove();
      updateAddStaffBtn();
      updateVetWarning();  // 獣医の行を消したら警告を出し直す
    };
    row.appendChild(delBtn);
  }

  container.appendChild(row);
}

function addStaffRow() {
  const area = document.getElementById("staffArea");
  const currentCount = area.querySelectorAll(".staff-row").length;
  if (currentCount >= MAX_STAFF) return;
  buildStaffRow(area, currentCount, true); // 2人目以降は削除可
  updateAddStaffBtn();
}

function updateAddStaffBtn() {
  const area = document.getElementById("staffArea");
  const btn = document.getElementById("addStaffBtn");
  if (!btn) return;
  const currentCount = area.querySelectorAll(".staff-row").length;
  btn.style.display = currentCount >= MAX_STAFF ? "none" : "";
}

// 全担当獣医の名前をカンマ区切りで返す（1人なら名前だけ）
function getSelectedStaff() {
  const area = document.getElementById("staffArea");
  const selects = area.querySelectorAll(".staff-select");
  const names = [];
  selects.forEach(sel => {
    const v = sel.value.trim();
    if (v) names.push(v);
  });
  return names.join(",");
}

// ===== ペット 複数追加UI =====
// petArea に「名前入力＋動物種select」の行を動的に追加/削除。最大 MAX_PETS 匹。
// 1匹目は×ボタンなし。担当獣医のUIと同じ操作感。
const ANIMAL_TYPES = ["犬", "猫", "ウサギ", "その他"];

function initPetArea() {
  const area = document.getElementById("petArea");
  if (!area) return;
  area.innerHTML = "";
  buildPetRow(area, 0, false); // 1匹目（削除不可）
  updateAddPetBtn();
}

function buildPetRow(container, idx, removable) {
  const row = document.createElement("div");
  row.className = "pet-row";
  row.dataset.idx = idx;

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "pet-name";
  nameInput.placeholder = "名前";
  row.appendChild(nameInput);

  const sel = document.createElement("select");
  sel.className = "pet-animal";
  sel.innerHTML = `<option value="">種別</option>` + ANIMAL_TYPES.map(t =>
    `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`
  ).join("");
  row.appendChild(sel);

  if (removable) {
    const delBtn = document.createElement("button");
    delBtn.className = "btn-remove-staff";
    delBtn.textContent = "×";
    delBtn.title = "このペットを削除";
    delBtn.onclick = () => {
      row.remove();
      updateAddPetBtn();
    };
    row.appendChild(delBtn);
  }

  container.appendChild(row);
}

function addPetRow() {
  const area = document.getElementById("petArea");
  if (!area) return;
  const currentCount = area.querySelectorAll(".pet-row").length;
  if (currentCount >= MAX_PETS) return;
  buildPetRow(area, currentCount, true); // 2匹目以降は削除可
  updateAddPetBtn();
}

function updateAddPetBtn() {
  const area = document.getElementById("petArea");
  const btn = document.getElementById("addPetBtn");
  if (!area || !btn) return;
  const currentCount = area.querySelectorAll(".pet-row").length;
  btn.style.display = currentCount >= MAX_PETS ? "none" : "";
}

// ペット行を [{name, animal}, ...] で返す。
// 名前・種別のどちらかでも入っている行だけ拾う（空行は無視）。
// 保存時にF列（名前）とP列（動物種）へカンマ区切りで入れるため、
// 位置が対応するよう「名前のない行」でも種別があれば空文字で桁を保つ。
function getPetRows() {
  const area = document.getElementById("petArea");
  if (!area) return [];
  const rows = [];
  area.querySelectorAll(".pet-row").forEach(row => {
    const nameEl = row.querySelector(".pet-name");
    const animalEl = row.querySelector(".pet-animal");
    const name = nameEl ? nameEl.value.trim() : "";
    const animal = animalEl ? animalEl.value : "";
    if (name || animal) rows.push({ name: name, animal: animal });
  });
  return rows;
}

// ペット名をカンマ区切りで返す（F列用）
function getPetNames() {
  return getPetRows().map(r => r.name).join(",");
}

// 動物種をカンマ区切りで返す（P列用。ペット名と位置が対応する）
function getAnimalTypes() {
  return getPetRows().map(r => r.animal).join(",");
}

// 明細書用のペット表示を組み立てる
// 例）「（ポチ ちゃん（D）、タマ ちゃん（C））」
//     名前のみ → 「（ポチ ちゃん）」 / 種別のみ → 「（D）」 / 両方なし → 空
function buildPetDisplay(rows) {
  const parts = [];
  (rows || []).forEach(r => {
    const initial = animalInitial(r.animal);
    if (r.name && initial) {
      parts.push(`${escapeHtml(r.name)} ちゃん（${initial}）`);
    } else if (r.name) {
      parts.push(`${escapeHtml(r.name)} ちゃん`);
    } else if (initial) {
      parts.push(`（${initial}）`);
    }
  });
  return parts.length ? `（${parts.join("、")}）` : "";
}

// 非獣医の担当者名。担当者マスタの「担当者名」がこれと完全一致する人は
// 技術料の配分対象外として扱う（歩合の対象外のため）。
// 販売記録の「担当者」列には残すが、技術料台帳の「担当獣医」「担当人数」からは除く。
const NON_VET_NAMES = ["看護師"];

function isVetName(name) {
  return !NON_VET_NAMES.includes(String(name).trim());
}

// 選択済みの担当者のうち獣医だけを返す（配列）
function getSelectedVets() {
  const area = document.getElementById("staffArea");
  const names = [];
  area.querySelectorAll(".staff-select").forEach(sel => {
    const v = sel.value.trim();
    if (v && isVetName(v)) names.push(v);
  });
  return names;
}

// 技術料台帳に書く「担当獣医」（カンマ区切り。看護師は含めない）
function getSelectedVetStaff() {
  return getSelectedVets().join(",");
}

// 担当人数を返す（技術料の配分に使うため獣医のみ数える）
// 看護師を含めて数えると、看護師＋獣医1名の会計が月次集計で
// 「複数担当」に落ちて手動配分が必要になってしまう。
function getStaffCount() {
  return getSelectedVets().length;
}

// 担当者UIを1人にリセット（会計確定後）
function resetStaffArea() {
  initStaffArea();
}

// ===== 商品グリッドの表示 =====
// 直前に描いた中身。同じなら描き直さない（下の説明を参照）
let lastProductGridHtml = null;

function renderProducts() {
  const grid = document.getElementById("productGrid");

  const q = state.searchQuery ? normalizeSearch(state.searchQuery) : "";
  let filtered = state.products.filter(p => {
    if (q) {
      // 検索中は常に全カテゴリ横断（タブ選択を無視）
      const target = normalizeSearch(
        (p.name || "") + " " + (p.keywords || "") + " " + (p.subcategory || "") + " " + (p.modalGroup || "")
      );
      return target.includes(q);
    }
    // 非検索時はタブで絞り込み（「全て」タブは廃止）
    if (p.category !== state.activeCategory) return false;
    return true;
  });

  // フードのタブ（検索中を除く）は、犬／猫で絞り込んでリスト表示にする（2026-12）
  const foodMode = !q && isFoodCategory(state.activeCategory);
  updateFoodSpeciesBar(foodMode);
  grid.classList.toggle("food-list", foodMode);

  // グループ化：モーダルグループ列が同じものを1タイルに束ねる（一本化）
  // モーダルグループが空欄の行はそれぞれ単独タイル
  const groups = new Map();
  filtered.forEach(p => {
    const mg = (p.modalGroup || "").trim();
    const key = mg ? ("MG:" + mg) : ("SOLO:" + p.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  });

  let groupList = Array.from(groups.values());
  if (foodMode) {
    const sp = state.foodSpecies;
    groupList = groupList.filter(g => {
      const s = foodSpeciesOf(g);
      return sp === "猫" ? s.cat : s.dog;
    });
    const countEl = document.getElementById("foodSpeciesCount");
    if (countEl) countEl.textContent = `${sp}用を表示中（${groupList.length}件）`;
  }

  if (groupList.length === 0) {
    setProductGridHtml(grid, `<div class="empty-products">該当する商品がありません</div>`);
    return;
  }

  // フードのリストは A→Z・五十音順（2026-12）。それ以外は従来どおり
  if (foodMode) sortFoodGroups(groupList);

  const gridHtml = (foodMode ? groupList : groupList
    .sort((a, b) => {
      // 第一キー：group（診療を先、薬・物販を後）
      const ga = a[0].group === "診療" ? 0 : 1;
      const gb = b[0].group === "診療" ? 0 : 1;
      if (ga !== gb) return ga - gb;
      // 第二キー：表示順
      return (a[0].order || 9999) - (b[0].order || 9999);
    }))
    .map(group => {
      const it = buildProductItem(group);
      return foodMode ? renderFoodRow(it, foodNameParts(group).display) : renderProductTile(it);
    }).join("");
  setProductGridHtml(grid, gridHtml);
}

// 1タイル（または1行）分の中身を組み立てる。タイル表示とフードのリスト表示で共通。
// 戻り値：{ color, click, marks, name, dose, price, kind, dataId }
//   kind：「multi」（複数選択）／「group」（区分選択）／「solo」（単独）
function buildProductItem(group) {
  const p = group[0];
  const color = getCategoryColor(p.category, p.color);
  const isMG = (p.modalGroup || "").trim() !== "";

  // モーダルグループで束ねられている（複数行）：区分選択 or 複数選択モーダル
  if (isMG && group.length > 1) {
    // 数量タイプに「複数選択」が入っているグループは複数選択モーダル
    const isMultiPick = group.some(x => (x.qtyType || "").toString().trim() === "複数選択");
    if (isMultiPick) {
      return {
        kind: "multi", color, name: p.modalGroup,
        click: `openMultiPickModal('${escapeHtml(p.modalGroup)}')`,
        marks: `<span class="tile-multidose">☑</span>`,
        dose: `${group.length}項目・複数選択可`, price: ""
      };
    }
    // グループ内に計算式／時価の品目があればタイルにもマークを出す
    const grpFormula = group.some(hasFormula) ? `<span class="tile-formula">計</span>` : "";
    const grpPrice = (!grpFormula && group.some(hasGigiSame)) ? `<span class="tile-formula">¥</span>` : "";
    return {
      kind: "group", color, name: p.modalGroup,
      click: `openDoseModalByGroup('${escapeHtml(p.modalGroup)}')`,
      marks: `${grpFormula}${grpPrice}\n          <span class="tile-multidose">▾</span>`,
      dose: `${group.length}種類`, price: ""
    };
  }

  // 単独行：計算式 > 時価(gigi:same) > 担当者選択 > 薬・物販数量入力 > 通常 の優先で分岐
  // 薬・物販でも数量タイプ(H列)が空欄なら数量モーダルを出さずダイレクト追加
  //（フード等：1タップ1個。3個なら3回タップの運用）
  const needFormula = hasFormula(p);
  const needPriceInput = !needFormula && hasGigiSame(p);
  // 担当者選択は計算式・時価とも併用できる（金額確定後に担当者を選ぶ2段階）。
  // タイルのタップ先は金額入力側だが、担当者選択が必要なことは「担」印で示す。
  const needStaffPick = isStaffPick(p);
  const staffPickFirst = needStaffPick && !needFormula && !needPriceInput;
  const hasQtyType = (p.qtyType || "").toString().trim() !== "";
  const needDrugQty = !needFormula && !needPriceInput && !needStaffPick && p.group === "薬・物販" && hasQtyType;
  const clickAction = needFormula ? `openFormulaModal(${p.id})`
                    : needPriceInput ? `openPriceModal(${p.id})`
                    : staffPickFirst ? `openStaffPickModal(${p.id})`
                    : needDrugQty ? `openDrugQtyModal(${p.id})`
                    : `addToCartById(${p.id})`;
  const pickMark = needStaffPick ? `<span class="tile-staffpick">担</span>` : "";
  const priceMark = needPriceInput ? `<span class="tile-formula">¥</span>` : "";
  const formulaMark = needFormula ? `<span class="tile-formula">計</span>` : "";  // 【第3弾】
  return {
    kind: "solo", color, name: p.name, dataId: p.id, click: clickAction,
    marks: `${pickMark}${priceMark}${formulaMark}`,
    dose: p.dose || "", price: `${yenDisp(p.price)}${unitSuffix(p.unit)}`
  };
}

// 従来のタイル表示（フード以外のタブと、検索結果）
function renderProductTile(it) {
  if (it.kind === "multi") {
    return `<div class="product-tile" style="--tile-color:${it.color}" onclick="${it.click}">
            ${it.marks}
            <div class="tile-name">${escapeHtml(it.name)}</div>
            <div class="tile-dose">${it.dose}</div>
          </div>`;
  }
  if (it.kind === "group") {
    return `<div class="product-tile" style="--tile-color:${it.color}" onclick="${it.click}">
          ${it.marks}
          <div class="tile-name">${escapeHtml(it.name)}</div>
          <div class="tile-dose">${it.dose}</div>
        </div>`;
  }
  const doseLine = it.dose ? `<div class="tile-dose">${escapeHtml(it.dose)}</div>` : "";
  return `<div class="product-tile" style="--tile-color:${it.color}" data-product-id="${it.dataId}" onclick="${it.click}">
        ${it.marks}
        <div class="tile-name">${escapeHtml(it.name)}</div>
        ${doseLine}
        <div class="tile-price">${it.price}</div>
      </div>`;
}

// ===== フードのタブ：犬／猫の切り替えとリスト表示（2026-12） =====
// フード（228タイル、品名が長い）は、タイルだと1枚が3行になって探しにくいので、
// 犬／猫で絞り込み、1行1品の2列リストで出す。検索中は従来どおりのタイル表示。
// 犬／猫の選択は、この端末のブラウザが覚えておく（前回選んだほうで開く）。
const FOOD_CATEGORY_KEYS = ["フード", "フード・サプリ"].map(catKey);
const FOOD_SPECIES_STORAGE_KEY = "gaia_food_species";
const FOOD_SPECIES_COLOR = { "犬": "#3E9B66", "猫": "#D0605E" };   // 犬＝緑、猫＝赤（濃すぎない中間の色）

function isFoodCategory(c) {
  return FOOD_CATEGORY_KEYS.includes(catKey(c));
}

state.foodSpecies = (function () {
  try {
    const v = localStorage.getItem(FOOD_SPECIES_STORAGE_KEY);
    return (v === "猫") ? "猫" : "犬";
  } catch (e) { return "犬"; }
})();

function setFoodSpecies(sp) {
  state.foodSpecies = (sp === "猫") ? "猫" : "犬";
  try { localStorage.setItem(FOOD_SPECIES_STORAGE_KEY, state.foodSpecies); } catch (e) {}
  renderProducts();
}

// タイル（＝1行）が犬・猫のどちらに出るかを決める。戻り値 { dog, cat }（両方 true なら両方に出す）
//   1. メモ欄の印 food:犬 / food:猫 / food:犬猫（まとめた品目は、どれか1行にあれば有効）
//   2. 表示名 → 品名 → サブカテゴリの順に、「犬・ドッグ」「猫・キャット」が入っているかを見る
//      （最初に手がかりがあったところで決める。両方入っていれば両方）
//   3. どこからも決まらなければ両方に出す（どちらにも出ない商品を作らないため）
function foodSpeciesOf(group) {
  for (const p of group) {
    const m = (p.memo || "").match(/food:(犬猫|猫犬|犬|猫)/);
    if (m) return { dog: m[1].includes("犬"), cat: m[1].includes("猫") };
  }
  const p0 = group[0];
  const texts = [ (p0.modalGroup || "").trim() || p0.name ]
    .concat(group.map(p => p.name))
    .concat(group.map(p => p.subcategory));
  for (const t of texts) {
    const s = String(t || "").normalize("NFKC");
    const dog = /犬|ドッグ/.test(s);
    const cat = /猫|キャット/.test(s);
    if (dog || cat) return { dog, cat };
  }
  return { dog: true, cat: true };
}

// ----- フードのリストに出す名前と並び順（2026-12-05 整理） -----
// 表示だけを変える。カートに入る名前・明細書の品名・検索は、マスタの正式名のまま。
//
// 名前の作り方（上から順に）
//   1. 元の名前：サイズ違いをまとめた商品はE列（モーダルグループ）、1つだけの商品はD列（品名）
//   2. メーカー名：頭の「ヒルズ」「ペットライン」をいったん外す。
//      品名（D列）がヒルズの商品は、最後に頭へ「ヒルズ」を付け直す（E列に無くても付く）。
//      ペットラインは付け直さない（省略）。
//   3. ブランド名を短くする：「ドクターズ(　)ケア」→「Dr.'s Care」、「ドクターズ(　)ダイエット」→「Dr.'s Diet」
//   4. 選んでいる動物の「犬」「猫」「犬用」「猫用」を省く。名前の頭か、ブランド名
//      （Dr.'s Care／Dr.'s Care ウェット／Dr.'s Diet／JP）の直後にあるものだけ。「犬猫A/D」のような両方向けは残す。
//   5. 4で省いた残りが2文字以下なら省かない（「犬缶」「猫缶」はそれ自体が商品名）
//
// 並び順：A→Z、その次に五十音。「ヒルズ」は飛ばして、その後ろの名前で比べる。
//   漢字で始まる名前は読みが分からないので、M列（検索キーワード）の半角カナを読みにする。
//   検索キーワードの頭の「ﾋﾙｽﾞ」「ﾍﾟｯﾄﾗｲﾝ」「ｲﾇ」「ﾈｺ」「ｲﾇﾖｳ」「ﾈｺﾖｳ」は、表示で省いた語なので読みからも省く。
//   同じ読みのときはマスタの表示順。
const FOOD_COLLATOR = new Intl.Collator("ja", { numeric: true, sensitivity: "base" });
const FOOD_MAKER_RE = /^(ヒルズ|ペットライン)[\s　]*/;
const FOOD_BRAND_RE = /^(Dr\.'s Care ウェット|Dr\.'s Care|Dr\.'s Diet|JP)[\s　]*/;

// 戻り値：{ display: 画面に出す名前, sortKey: 並べるときに比べる文字列 }
function foodNameParts(group) {
  const p0 = group[0];
  const isGrouped = (p0.modalGroup || "").trim() !== "" && group.length > 1;
  const base = isGrouped ? p0.modalGroup.trim() : p0.name;
  const isHills = group.some(p => /^ヒルズ/.test(String(p.name || "").trim()));

  // 2. メーカー名を外す
  let body = String(base || "").trim().replace(FOOD_MAKER_RE, "");
  // 3. ブランド名を短くする（「ドクターズケアウェット」は「Dr.'s Care ウェット」）
  body = body.replace(/^ドクターズ[\s　]*ケア[\s　]*/, "Dr.'s Care ")
             .replace(/^ドクターズ[\s　]*ダイエット[\s　]*/, "Dr.'s Diet ")
             .trim();
  // 4・5. 犬・猫を省く（頭、またはブランド名の直後）
  const sp = state.foodSpecies === "猫" ? "猫" : "犬";
  const other = sp === "猫" ? "犬" : "猫";
  const bm = body.match(FOOD_BRAND_RE);
  const brand = bm ? bm[1] : "";
  const rest = bm ? body.slice(bm[0].length) : body;
  const restCut = rest.replace(new RegExp("^" + sp + "(用)?(?!" + other + ")[\\s　]*"), "");
  if (restCut !== rest && restCut.trim().length > 2) {
    body = brand ? (brand + " " + restCut) : restCut;
  }
  if (!body) body = String(base || "");

  // 並べるときの文字列（ヒルズは付けない）
  let sortKey = body;
  if (/^[\u4E00-\u9FFF\u3005]/.test(body)) {
    const kw = String(p0.keywords || "").normalize("NFKC").trim()
      .replace(/^((ヒルズ|ペットライン|イヌネコ|イヌ|ネコ)(ヨウ)?[\s　]*)+/, "");
    if (kw) sortKey = kw;
  }
  return { display: isHills ? ("ヒルズ " + body) : body, sortKey };
}

function sortFoodGroups(groupList) {
  const keyed = groupList.map(g => ({ g, k: foodNameParts(g).sortKey }));
  keyed.sort((a, b) => FOOD_COLLATOR.compare(a.k, b.k) ||
                       ((a.g[0].order || 9999) - (b.g[0].order || 9999)));
  keyed.forEach((x, i) => { groupList[i] = x.g; });
}

function renderFoodRow(it, name) {
  const sp = state.foodSpecies;
  const dataAttr = (it.kind === "solo") ? ` data-product-id="${it.dataId}"` : "";
  const sub = it.dose ? `<span class="food-sub">${escapeHtml(it.dose)}</span>` : "";
  const right = it.price ? `<span class="food-price">${it.price}</span>` : "";
  return `<div class="food-row" style="--tile-color:${FOOD_SPECIES_COLOR[sp]}"${dataAttr} onclick="${it.click}">
        <span class="food-name">${escapeHtml(name)}</span>${sub}${right}<span class="food-marks">${it.marks}</span>
      </div>`;
}

// 犬／猫の切り替えバーの表示と、ボタンの色
function updateFoodSpeciesBar(show) {
  const bar = document.getElementById("foodSpeciesBar");
  if (!bar) return;
  bar.classList.toggle("hidden", !show);
  if (!show) return;
  const sp = state.foodSpecies;
  bar.style.setProperty("--species-color", FOOD_SPECIES_COLOR[sp]);
  bar.querySelectorAll(".species-btn").forEach(b => {
    const on = b.dataset.species === sp;
    b.classList.toggle("active", on);
    b.style.setProperty("--btn-color", FOOD_SPECIES_COLOR[b.dataset.species]);
  });
}

// 商品一覧の中身を差し替える。中身が前回と同じなら DOM に触らない。
//
// 【2026-10 iPadで検索結果のタイルが1回のタップで選べない不具合への対策】
// 検索欄に日本語（例「ぷれ」）を打って、確定する前の状態のままタイルをタップすると、
// iPad はタップした瞬間に入力中の文字を確定させ、そのとき input イベントがもう一度起きる。
// 以前はそのたびに一覧を丸ごと作り直していたので、指が触れたタイルが指を離す前に
// 別の要素に置き換わり、タップがなかったことになっていた（2回・3回押さないと選べない）。
// 確定しても検索結果は変わらないので、同じ中身なら作り直さないことで、触れたタイルを残す。
// 確定のイベントが出るかどうかは iPad の設定や iPadOS のバージョンで違うため、端末によって差が出ていた。
function setProductGridHtml(grid, html) {
  if (html === lastProductGridHtml && grid.childElementCount > 0) return;
  grid.innerHTML = html;
  lastProductGridHtml = html;
}

// 担当者選択フラグ判定
// マスタでは「まる」に見える文字が複数混在する。
//   〇 U+3007（漢数字のゼロ）／ ◯ U+25EF（大きな丸）／ ○ U+25CB（白丸）ほか
// 見た目で区別できず入力環境によって変わるため、丸に見える文字はまとめて有効とする。
// 「？」は保留の意味なので従来通り対象外。
const STAFF_PICK_MARKS = "\u3007\u25EF\u25CB\u25CE\u25CF\u2B55";   // 〇 ◯ ○ ◎ ● ⭕
function isStaffPick(p) {
  const v = (p.staffPick || "").toString().trim();
  return v.length === 1 && STAFF_PICK_MARKS.indexOf(v) !== -1;
}
// 整数固定かどうか
function isIntegerOnly(p) {
  return (p.qtyType || "").toString().trim() === "整数固定";
}
// 【第3弾】計算式判定（メモ列に formula: で始まる文字列があれば対象）
function hasFormula(p) {
  return (p.memo || "").includes("formula:");
}
// 時価品目判定（メモ列に gigi:same があれば「入力価格＝技術料」品目）
function hasGigiSame(p) {
  return (p.memo || "").includes("gigi:same");
}
// 技術料固定判定（メモ列に gigi:fixed があれば「技術料列の値で固定」品目）
// 通常は技術料を単価に比例させるが、この印がある品目は価格がいくらになっても
// マスタの技術料列の値をそのまま使う。
// 例）プロハート注：メモ "formula:weight*350+1000 gigi:fixed" / 技術料 2500
//     体重4kg → 単価2,400円・技術料2,500円
//     体重42kg→ 単価15,700円・技術料2,500円
// 体重の重い犬でも技術料は据え置きという運用のため、単価を上回っても補正しない。
// gigi:same を含む文字列とは別物（includes での取り違えは起きない）。
function hasGigiFixed(p) {
  return (p.memo || "").includes("gigi:fixed");
}
// 民宿品目判定（メモ列に stay があれば「頭数×泊数」入力品目）
function hasStay(p) {
  return (p.memo || "").includes("stay");
}
// 金額の目安テキストを取得（メモ列の guide: 以降を読む）
// 例）"gigi:same guide:500円から" → "500円から"
//     "gigi:same guide:5000～10000円" → "5000～10000円"
// guide: 以降は行末（または改行）までを自由文字列として扱う。
// ただし guide: の後ろに別の印（gigi:fixed など）が続いていたら、そこで切る
// （「guide:4000から gigi:fixed」と書いても目安に「gigi:fixed」が混ざらないように）。
function getPriceGuide(p) {
  const m = (p.memo || "").match(/guide:([^\r\n]*)/);
  if (!m) return "";
  return m[1].replace(/\s+(?:gigi|formula|stay|prefix|default|guide):.*$/, "").trim();
}

// ===== 返品モード =====
// ヘッダーの「返品」トグルON中に追加した品目はマイナス金額の返品行になる。
// 1品追加した時点で自動的にOFFに戻る（戻し忘れ事故防止）。
let returnMode = false;

function toggleReturnMode() {
  returnMode = !returnMode;
  updateReturnModeBtn();
  showToast(returnMode ? "返品モードON：次に追加する品目が返品になります" : "返品モードOFF", returnMode ? "info" : "");
}

function updateReturnModeBtn() {
  const btn = document.getElementById("returnModeBtn");
  if (btn) btn.classList.toggle("active", returnMode);
}

// 新規カート行の共通仕上げ。返品モードON中はマイナス金額の返品行に変換し、モードを自動OFF。
function finalizeNewCartItem(item) {
  if (returnMode) {
    item.isReturn = true;
    item.price = -Math.abs(item.price);
    item.gigi = 0;          // 返品に技術料は発生しない
    item.masterPrice = 0;
    returnMode = false;     // 1品追加で自動OFF
    updateReturnModeBtn();
  }
  return item;
}

// 金額を「¥1,000」「¥−1,000」形式で表示する（画面・明細書の金額はすべてここを通す）
//
// 【2026-09 見直し】現場の意見でマイナスは「¥の後ろ」に統一した。
// 以前は明細の行が「-¥300」、小計・合計が「¥-14,600」とバラバラだった
// （明細の行だけこの関数を通し、合計の3行は通していなかったため）。
//
// 記号は半角ハイフン(-)ではなく数学のマイナス(U+2212)を使う。
// ハイフンは短く細いため、白黒印刷の明細書で見落とされていた。
// ※ 過去ログ（kakolog.js）の yenDisp も同じ書式。変えるときは両方直すこと。
const MINUS_SIGN = "\u2212";
function yenDisp(v) {
  const n = Number(v) || 0;
  return "¥" + (n < 0 ? MINUS_SIGN : "") + Math.abs(n).toLocaleString();
}
// メモ列から計算パラメータを抽出
// 例: "formula:weight*400+1000" → { varName:"weight", coeff:400, base:1000 }
// 例: "formula:ml*100+5000"     → { varName:"ml", coeff:100, base:5000 }
function parseFormula(p) {
  const memo = (p.memo || "");
  const m = memo.match(/formula:(\w+)\*(\d+)\+(\d+)/);
  if (!m) return null;
  return { varName: m[1], coeff: Number(m[2]), base: Number(m[3]) };
}
// 計算式の入力ラベルを返す
function formulaInputLabel(varName) {
  if (varName === "weight") return "体重（kg）";
  if (varName === "ml") return "使用量（ml）";
  return varName;
}
// ===== 検索クリア（×ボタン） =====
function clearSearch() {
  const input = document.getElementById("searchInput");
  input.value = "";
  state.searchQuery = "";
  updateSearchClearBtn();
  renderProducts();
  input.focus();
}

// 入力があるときだけ×ボタンを表示
function updateSearchClearBtn() {
  const box = document.getElementById("searchBox");
  if (!box) return;
  box.classList.toggle("has-text", !!state.searchQuery);
}

// ===== 検索文字列の正規化（大小文字・半角/全角カナを吸収） =====
function normalizeSearch(s) {
  if (!s) return "";
  let t = String(s).toLowerCase();
  // NFKC で半角カナ→全角カナ・全角英数→半角英数に正規化
  try { t = t.normalize("NFKC"); } catch (e) {}
  // カタカナ→ひらがな（読み仮名のゆれを吸収）
  t = t.replace(/[\u30A1-\u30F6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
  // 空白除去
  return t.replace(/\s+/g, "");
}

// ===== 単位サフィックス（無記入なら表示なし、記入ありは「 /本」のように表示） =====
function unitSuffix(unit) {
  if (!unit) return "";
  return ` <span style="font-size:10px;color:var(--muted);font-weight:400;">/${escapeHtml(unit)}</span>`;
}

// ===== 数量＋単位の文字列 =====
// 単位はマスタの記入どおりに表示する。
// 例）単位なし：「1」 / 単位あり：「1錠」「2本」「4針」
function qtyUnitText(item) {
  // 民宿：頭数×泊数の表示（例「2頭×3泊」）
  if (item.stayHeads && item.stayNights) {
    return `${item.stayHeads}頭×${item.stayNights}泊`;
  }
  return `${item.qty}${item.unit || ""}`;
}

// ===== カテゴリ色の自動配色 =====
function getCategoryColor(category, override) {
  if (override) return override;
  const colors = {
    // 診療系（商品マスタ）
    "診察": "#7F77DD",
    "注射": "#D4537E",
    "vac・MC": "#2596A8",
    "ワクチン・チップ": "#2596A8",   // 旧カテゴリ名（マスタ書き換えまでの互換用）
    "検査": "#378ADD",
    "処置": "#1D9E75",
    "手術": "#993C1D",
    "民宿・トリミング": "#3FA796",
    "その他": "#888780",
    "スタッフ割": "#B0A030",
    "スタッフ割引": "#B0A030",       // 旧カテゴリ名（マスタ書き換えまでの互換用）
    // 薬・物販系（薬品・物品マスタ）
    "処方薬": "#2E9E75",
    "処方薬（液剤・シロップ）": "#378ADD",
    "処方薬（外用）": "#EF9F27",
    "処方薬（外用薬）": "#EF9F27",   // 旧カテゴリ名（マスタ書き換えまでの互換用）
    "処方薬（外用・軟膏）": "#EF9F27",  // 旧カテゴリ名（移行期の互換用）
    "処方薬（点眼薬）": "#7F77DD",
    "処方薬（注射）": "#D4537E",
    "駆虫薬": "#1D9E75",
    "ワクチン・駆虫薬": "#1D9E75",  // 旧カテゴリ名（移行期の互換用）
    "フード": "#C08A2E",
    "フード・サプリ": "#C08A2E",     // 旧カテゴリ名（移行期の互換用）
    "医療材料": "#888780",
    "消耗品・医療材料": "#888780",   // 旧カテゴリ名（マスタ書き換えまでの互換用）
    "計算式必要": "#C8553D"
  };
  // 全角半角・空白の違いは無視して照合する（タブの並び順と同じ規則）
  const key = catKey(category);
  for (const name in colors) {
    if (catKey(name) === key) return colors[name];
  }
  return "#1a5c3a";
}

// ===== 商品をカートに追加（IDから） =====
function addToCartById(productId) {
  const p = state.products.find(x => x.id == productId);
  if (!p) return;
  addToCart(p, 1);
}

// 11件上限チェック
function canAddItem() {
  if (state.cart.length >= MAX_CART_ITEMS) {
    showToast(`印刷の都合上、1会計の明細は${MAX_CART_ITEMS}件までです`, "error");
    return false;
  }
  return true;
}

// 表示用の品名（品名のみ。用量(dose)は明細に出さない。看護師＊印は反映）
function cartDispName(item) {
  let n = item.name;
  if (item.isNurseMark) n += "＊";
  if (item.isReturn) n = "【返品】" + n;
  return n;
}

// 既存の同じ商品IDがあれば数量加算、なければ新規追加
// staffRole: null（担当者選択なし）/ "vet"（獣医）/ "nurse"（看護師＝技術料0＋＊印）
// extra: 追加フィールド（民宿の stayHeads / stayNights 等）
function addToCart(product, qty, staffRole, extra) {
  staffRole = staffRole || null;
  extra = extra || null;
  // 整数固定なら数量を整数に丸める
  // ただし民宿行（頭数×泊数から算出）は対象外。1頭×1.5泊＝1.5 を丸めてはいけない
  if (isIntegerOnly(product) && !(extra && extra.stayHeads)) {
    qty = Math.max(1, Math.round(qty));
  }
  // 担当者種別が異なる場合は別行扱い（同じ商品でも獣医分/看護師分を分ける）
  // 返品モード中・返品行・民宿行（頭数×泊数表示を守るため）はマージせず常に新規行
  const existing = (!returnMode && !extra) ? state.cart.find(c =>
    !c.isPowder && !c.isReturn && !c.stayHeads && c.productId === product.id && c.staffRole === staffRole
  ) : null;
  if (existing) {
    existing.qty = Math.round((existing.qty + qty) * 100) / 100;
  } else {
    if (!canAddItem()) return;
    const item = {
      itemId: itemIdCounter++,
      productId: product.id,
      isPowder: false,
      group: product.group || "診療",
      name: product.name,
      dose: product.dose || "",
      category: product.category,
      subcategory: product.subcategory || "",  // ワクチン判定用
      qty: qty,
      price: product.price,
      unit: product.unit || "",
      qtyType: product.qtyType || "",
      staffRole: staffRole,
      isNurseMark: staffRole === "nurse",
      // 【第2弾】技術料計算に必要なマスタ元値を保持
      masterPrice: product.price,  // 編集で変わらない元単価
      gigi: product.gigi || 0      // マスタの技術料
    };
    // gigi:fixed の品目は、編集パネルで単価を直しても技術料を動かさない。
    // これまで金額入力を伴う経路（formula: / gigi:same）でしか印を立てておらず、
    // 普通のタイルから入れた品目ではマーカーが黙って無視されていた。
    if (hasGigiFixed(product)) item.isGigiFixed = true;
    if (extra) Object.assign(item, extra);
    state.cart.push(finalizeNewCartItem(item));
  }
  renderCart();
}

// ===== 【第2弾】技術料の計算 =====
// 行ごとの技術料（設計確定式）
function calcItemGigi(item) {
  if (item.isReturn) return 0;                             // 返品行は技術料0
  if (item.isNurseMark) return 0;                          // 看護師＊印は技術料0
  if (!item.gigi || item.gigi === 0) return 0;             // 技術料なし
  // gigi:fixed：単価がいくらでも技術料は据え置き。編集パネルで単価を手修正しても動かない。
  if (item.isGigiFixed) return Math.floor(item.gigi * item.qty);
  if (!item.masterPrice || item.masterPrice === 0) return 0; // ゼロ除算回避（体重連動式等）
  return Math.floor(item.gigi * item.qty * (item.price / item.masterPrice));
}

// 会計全体の技術料合計
function calcTotalGigi() {
  let total = 0;
  state.cart.forEach(item => { total += calcItemGigi(item); });
  return total;
}

// 技術料スナップショットテキスト（行ごとの算出根拠を改行区切りで集約）
function buildGigiSnapshot() {
  return state.cart.map(item => {
    const g = calcItemGigi(item);
    return `${cartDispName(item)} | qty:${item.qty} | 単価:${item.price} | 元単価:${item.masterPrice || 0} | 元技:${item.gigi || 0} | 技:${g}`;
  }).join("\n");
}

// ワクチン判定（サブカテゴリが「ワクチン」or「狂犬病ワクチン」かつ技術料>0）
function isVaccineItem(item) {
  const sub = (item.subcategory || "").trim();
  return (sub === "ワクチン" || sub === "狂犬病ワクチン") && (item.gigi || 0) > 0;
}

// ワクチン技術料の合計
function calcVaccineGigi() {
  let total = 0;
  state.cart.forEach(item => {
    if (isVaccineItem(item)) total += calcItemGigi(item);
  });
  return total;
}

// 通常技術料の合計（ワクチン分を除外）
function calcNonVaccineGigi() {
  return calcTotalGigi() - calcVaccineGigi();
}

// 明細書「控え」専用の技術料表示行（給与計算時のダブルチェック用）
// 販売記録の L列（通常技術料）／M列（ワクチン技術料）／N列（担当人数）と
// そのまま突合できるように、この3つを同じ並びで印字する。
// ※ お客様用（1枚目）には絶対に出さない。控え（2枚目）専用。
function buildGigiPrintLine() {
  const nonVac = calcNonVaccineGigi();
  const vac = calcVaccineGigi();
  const cnt = getStaffCount();
  return `<div class="print-gigi">技術料　通常 ${yenDisp(nonVac)} ／ ワクチン ${yenDisp(vac)} ／ 担当獣医 ${cnt}名</div>`;
}

// ワクチン種類別の件数を集計
// 戻り値：[{ name: "犬5種ワクチン", count: 4 }, ...]（ワクチン品目があるものだけ）
// 品名はマスタの品名（item.name）を使う。用量（dose）は含めない。
function buildVaccineCounts() {
  const counts = {};
  state.cart.forEach(item => {
    if (!isVaccineItem(item)) return;
    const name = item.name;  // マスタ品名（「犬5種ワクチン」など）
    const qty = item.qty || 0;
    if (qty <= 0) return;
    counts[name] = (counts[name] || 0) + qty;
  });
  return Object.keys(counts).map(name => ({ name: name, count: counts[name] }));
}

// ===== 用量モーダル（モーダルグループ基準） =====
let doseGroup = [];
let pendingStaffPickProduct = null; // 担当者選択待ちの商品（2段階目用）
let pendingQty = 1;

function openDoseModalByGroup(modalGroup) {
  doseGroup = state.products.filter(p => (p.modalGroup || "").trim() === modalGroup.trim());
  if (doseGroup.length === 0) return;

  document.getElementById("doseProductName").textContent = modalGroup;
  // 最初に選んでおく区分：メモ欄に default:on がある品目（複数選択モーダルと同じ印）。
  // 無ければ従来どおり先頭（表示順のいちばん上）。
  // 例）皮下・筋注は表示順の先頭が「仔犬・仔猫」だが、よく使う「〜10kg」に default:on を付けて初期選択にする。
  state.currentDose = doseGroup.find(isDefaultOn) || doseGroup[0];

  const opts = doseGroup.map(p => `
    <div class="dose-opt${p === state.currentDose ? " selected" : ""}" data-id="${p.id}" onclick="selectDose(${p.id})">
      <div class="dose-value">${escapeHtml(p.dose || p.name || "—")}</div>
      <div class="dose-price">${yenDisp(p.price)}${p.unit ? " /" + escapeHtml(p.unit) : ""}</div>
    </div>
  `).join("");
  document.getElementById("doseOptions").innerHTML = opts;
  // 数量の初期値はマスタによって変える。
  //   商品マスタ（診療）  … 初診料・処置など数量1が基本なので 1 を入れておく
  //   薬品・物品マスタ    … 錠数・本数は毎回違うので未記入。1のまま誤確定するのを防ぐ
  // モーダルグループは323件すべてどちらか一方のマスタに収まっており
  // （混在ゼロを実データで確認済み）、先頭品目の group で判定できる。
  const isClinical = (doseGroup[0].group || "診療") === "診療";
  document.getElementById("doseQty").value = isClinical ? 1 : "";
  document.getElementById("stayHeads").value = 1;
  document.getElementById("stayNights").value = 1;
  updateDoseQtyLabel();
  updateDoseTotal();
  document.getElementById("doseModal").classList.remove("hidden");
}

// 旧API互換（カテゴリ＋品名）。モーダルグループ経由に委譲
function openDoseModal(category, name) {
  const grp = state.products.filter(p => p.category === category && p.name === name);
  if (grp.length && grp[0].modalGroup) openDoseModalByGroup(grp[0].modalGroup);
}

function selectDose(id) {
  state.currentDose = doseGroup.find(p => p.id == id);
  document.querySelectorAll("#doseOptions .dose-opt").forEach(el => {
    el.classList.toggle("selected", el.dataset.id == id);
  });
  updateDoseQtyLabel();
  updateDoseTotal();
}
function updateDoseQtyLabel() {
  const u = state.currentDose.unit || "";
  const intOnly = isIntegerOnly(state.currentDose);
  const isStay = hasStay(state.currentDose);
  // 計算式・時価品目：数量も金額も次のモーダルで入力するので、この画面では入力欄を出さない
  const isNext = hasFormula(state.currentDose) || hasGigiSame(state.currentDose);
  document.getElementById("doseQtySection").classList.toggle("hidden", isStay || isNext);
  document.getElementById("doseStaySection").classList.toggle("hidden", !isStay || isNext);
  if (isNext) {
    updateDoseTotal();
    return;
  }
  if (isStay) {
    updateDoseTotal();
    return;
  }
  // 単位が無記入なら「数量」、記入ありなら「錠数」「本数」のように表示
  const qtyWord = u ? `${u}数` : "数量";
  document.getElementById("doseQtyLabel").textContent = `${qtyWord}${intOnly ? "（整数のみ）" : "（小数OK：例 6.5）"}`;
  const qtyEl = document.getElementById("doseQty");
  qtyEl.step = intOnly ? "1" : "0.25";
}
// 民宿の頭数・泊数を読み取る
// 頭数：1頭単位（整数）。端数は切り捨てる。
// 泊数：0.5泊単位を想定するが、丸めは一切しない（入力どおりの値を使う）。
//       以前は Math.round していたため、1.5泊が2泊、1.4泊が1泊になる不具合があった。
function getStayInputs() {
  const heads = Math.max(0, Math.floor(parseFloat(document.getElementById("stayHeads").value) || 0));
  const nights = Math.max(0, parseFloat(document.getElementById("stayNights").value) || 0);
  return { heads, nights };
}
function updateDoseTotal() {
  if (!state.currentDose) return;
  // 計算式・時価品目：金額はこの画面では確定しないため案内表示に差し替える
  if (hasFormula(state.currentDose)) {
    document.getElementById("doseTotalAmount").textContent = "次で数量を入力";
    return;
  }
  if (hasGigiSame(state.currentDose)) {
    document.getElementById("doseTotalAmount").textContent = "次で金額を入力";
    return;
  }
  if (hasStay(state.currentDose)) {
    const { heads, nights } = getStayInputs();
    const total = Math.round(state.currentDose.price * heads * nights);
    document.getElementById("doseTotalAmount").textContent = yenDisp(total);
    return;
  }
  let qty = parseFloat(document.getElementById("doseQty").value) || 0;
  if (isIntegerOnly(state.currentDose)) qty = Math.round(qty);
  const total = Math.round(state.currentDose.price * qty);
  document.getElementById("doseTotalAmount").textContent = yenDisp(total);
}
function confirmDose() {
  const prod = state.currentDose;
  // 計算式品目（formula:）：数量入力は計算式モーダル側で行うため、区分だけ受け取って次へ。
  // モーダルグループで束ねられた formula: 品目（ベトメディン注 静脈/注入 等）が
  // 単価0円のままカート追加されるのを防ぐ。
  if (hasFormula(prod)) {
    closeDoseModal();
    openFormulaModalForProduct(prod);
    return;
  }
  // 時価品目（gigi:same）：同様に金額入力モーダルへ引き継ぐ
  if (hasGigiSame(prod)) {
    closeDoseModal();
    openPriceModalForProduct(prod);
    return;
  }
  // 民宿品目：頭数×泊数で数量を算出し、表示用フィールドを添えて追加
  if (hasStay(prod)) {
    const { heads, nights } = getStayInputs();
    if (heads <= 0 || nights <= 0) {
      showToast("頭数と泊数を入力してください", "error");
      return;
    }
    addToCart(prod, heads * nights, null, { stayHeads: heads, stayNights: nights });
    closeDoseModal();
    return;
  }
  let qty = parseFloat(document.getElementById("doseQty").value) || 0;
  if (isIntegerOnly(prod)) qty = Math.round(qty);
  if (qty <= 0) {
    const u = (prod && prod.unit) || "";
    showToast(`${u ? u + "数" : "数量"}を入力してください`, "error");
    return;
  }
  // 1段階目で選んだ商品に担当者選択フラグがあれば、2段階目へ
  if (isStaffPick(prod)) {
    closeDoseModal();
    openStaffPickModalForProduct(prod, qty);
    return;
  }
  addToCart(prod, qty);
  closeDoseModal();
}
function closeDoseModal() {
  document.getElementById("doseModal").classList.add("hidden");
}

// ===== 複数選択モーダル（血液検査など：数量タイプ「複数選択」のグループ） =====
let multiPickGroup = [];        // モーダルグループの全商品
let multiPickSelected = new Set(); // 選択中の商品ID

// メモ欄に default:on がある項目はモーダルを開いた時点でチェック済みにする
function isDefaultOn(p) {
  return (p.memo || "").includes("default:on");
}

// メモ欄の prefix:XXX を取り出す（例 "prefix:血液検査" → "血液検査"）。
// default:on と併記されていても動作する（例 "default:on prefix:血液検査"）。
function getPrefix(p) {
  const m = (p.memo || "").match(/prefix:(\S+)/);
  return m ? m[1] : "";
}

// カート内に指定の品名がすでに含まれているか判定する。
// 複数選択は「採血・血液検査15・Lip」のように1行へ合算されるため、
// 行の品名を「・」で分解して完全一致で探す。
function cartHasItemNamed(name) {
  return state.cart.some(item => {
    // 【返品】接頭辞や看護師＊印を外した素の品名で比較する
    const raw = String(item.name || "");
    return raw.split("・").some(chunk => {
      // 先頭要素には prefix（「血液検査 」等）が付いていることがあるので、
      // 最後の半角スペース以降を品名本体として取り出して比較する
      let n = chunk.replace(/＊$/, "").trim();
      const sp = n.lastIndexOf(" ");
      if (sp !== -1) n = n.slice(sp + 1);
      return n === name;
    });
  });
}

function openMultiPickModal(modalGroup) {
  multiPickGroup = state.products.filter(p => (p.modalGroup || "").trim() === modalGroup.trim());
  if (multiPickGroup.length === 0) return;
  multiPickSelected = new Set();
  // default:on の項目は初期チェックを入れる。
  // ただし同じ品名がすでにカートにある場合は重複するのでチェックしない
  //（例：血検外注で採血済み → 血検院内を開いても採血はOFFのまま）
  multiPickGroup.forEach(p => {
    if (isDefaultOn(p) && !cartHasItemNamed(p.name)) {
      multiPickSelected.add(p.id);
    }
  });
  document.getElementById("multiPickTitle").textContent = modalGroup;
  renderMultiPickOptions();
  updateMultiPickTotal();
  document.getElementById("multiPickModal").classList.remove("hidden");
}

function renderMultiPickOptions() {
  const opts = multiPickGroup.map(p => {
    // すでにカートにある品名は「追加済」と表示して選べないようにする
    const dup = isDefaultOn(p) && cartHasItemNamed(p.name);
    if (dup) {
      return `
        <div class="dose-opt dose-opt-disabled">
          <div class="dose-value">${escapeHtml(p.name)}</div>
          <div class="dose-price">追加済</div>
        </div>
      `;
    }
    return `
      <div class="dose-opt${multiPickSelected.has(p.id) ? " selected" : ""}" onclick="toggleMultiPick(${p.id})">
        <div class="dose-value">${escapeHtml(p.name)}</div>
        <div class="dose-price">${hasGigiSame(p) ? "金額入力" : yenDisp(p.price)}</div>
      </div>
    `;
  }).join("");
  document.getElementById("multiPickOptions").innerHTML = opts;
}

function toggleMultiPick(id) {
  const p = multiPickGroup.find(x => x.id === id);
  // すでにカートにある default:on 項目（採血など）は選択させない
  if (p && isDefaultOn(p) && cartHasItemNamed(p.name)) return;
  if (multiPickSelected.has(id)) {
    multiPickSelected.delete(id);
  } else {
    multiPickSelected.add(id);
  }
  renderMultiPickOptions();
  updateMultiPickTotal();
}

function updateMultiPickTotal() {
  const sel = multiPickGroup.filter(p =>
    multiPickSelected.has(p.id) && !(isDefaultOn(p) && cartHasItemNamed(p.name))
  );
  // gigi:same の項目（「その他」など）は確定後に金額を入力するので、合計には含めず「＋金額入力」と添える
  const total = sel.filter(p => !hasGigiSame(p)).reduce((s, p) => s + (p.price || 0), 0);
  const hasPriced = sel.some(hasGigiSame);
  document.getElementById("multiPickCount").textContent = sel.length;
  document.getElementById("multiPickTotalAmount").textContent = yenDisp(total) + (hasPriced ? "＋金額入力" : "");
}

function confirmMultiPick() {
  // 保険：モーダルを開いた後にカートが変わった場合に備え、確定時にも重複を除外する
  const sel = multiPickGroup.filter(p =>
    multiPickSelected.has(p.id) && !(isDefaultOn(p) && cartHasItemNamed(p.name))
  );
  if (sel.length === 0) {
    showToast("検査項目を選択してください", "error");
    return;
  }
  if (!canAddItem()) return;
  // gigi:same の項目があれば、1つずつ金額を聞いてから1行にまとめる
  const priced = sel.filter(hasGigiSame);
  if (priced.length > 0) {
    multiPickPricing = { sel: sel, queue: priced, idx: 0, prices: {} };
    closeMultiPickModal();
    openMultiPickPriceStep();
    return;
  }
  pushMultiPickLine(sel, {});
  closeMultiPickModal();
  renderCart();
}

// 複数選択の選択項目を1行にまとめてカートに積む。
// enteredPrices：gigi:same の項目に入力された金額（商品ID → 金額）。
// gigi:same の項目は、入力額を単価にも技術料にも足す（単独タイルの gigi:same と同じ扱い）。
function pushMultiPickLine(sel, enteredPrices) {
  const priceOf = p => hasGigiSame(p) ? (Number(enteredPrices[p.id]) || 0) : (p.price || 0);
  const gigiOf  = p => hasGigiSame(p) ? (Number(enteredPrices[p.id]) || 0) : (p.gigi || 0);
  // 選択項目を1行に合算（品名は「・」区切りで連結、単価・技術料は合計）
  // 行内に prefix:XXX を持つ項目があれば、行頭に「XXX 」を1回だけ付ける
  //（例：採血＋Aセット → 「血液検査 採血・Aセット」）
  const prefix = sel.map(getPrefix).find(px => px) || "";
  const joined = sel.map(p => p.name).join("・");
  const name = prefix ? `${prefix} ${joined}` : joined;
  const price = sel.reduce((s, p) => s + priceOf(p), 0);
  const gigi = sel.reduce((s, p) => s + gigiOf(p), 0);
  state.cart.push(finalizeNewCartItem({
    itemId: itemIdCounter++,
    productId: null,
    isPowder: false,
    isMultiPick: true,
    group: sel[0].group || "診療",
    name: name,
    dose: "",
    category: sel[0].category,
    subcategory: sel[0].subcategory || "",
    qty: 1,
    price: price,
    unit: "",
    qtyType: "整数固定",
    staffRole: null,
    isNurseMark: false,
    masterPrice: price,  // 技術料の按分計算用（編集で単価が変われば技術料も比例）
    gigi: gigi
  }));
}

// ===== 複数選択の中の gigi:same 項目（血検外注の「その他」など）の金額入力 =====
// 確定を押したあと、gigi:same の項目ごとに金額入力モーダルを順に開く。
// 全部入力し終えたら、選択項目と合わせて1行にまとめてカートに積む。
// 金額入力でキャンセル・×を押したら、選択を残したまま複数選択の画面に戻る。
let multiPickPricing = null;   // { sel, queue, idx, prices }

function openMultiPickPriceStep() {
  const mp = multiPickPricing;
  if (!mp) return;
  openPriceModalForProduct(mp.queue[mp.idx]);
  const btn = document.querySelector("#priceInputModal .btn-confirm");
  if (btn) btn.textContent = (mp.idx < mp.queue.length - 1) ? "次へ" : "カートに追加";
}

// confirmPrice から呼ばれる。金額を受け取り、次の項目へ進むか、1行にまとめて積む。
function confirmMultiPickPrice(price) {
  const mp = multiPickPricing;
  mp.prices[mp.queue[mp.idx].id] = price;
  mp.idx++;
  if (mp.idx < mp.queue.length) {
    openMultiPickPriceStep();
    return;
  }
  // 入力中にカートが変わった場合に備えて、積む直前にも上限を確認する
  if (!canAddItem()) {
    multiPickPricing = null;
    closePriceModal();
    return;
  }
  multiPickPricing = null;   // 先に外す（closePriceModal で複数選択の画面に戻さないため）
  pushMultiPickLine(mp.sel, mp.prices);
  closePriceModal();
  renderCart();
}

function closeMultiPickModal() {
  document.getElementById("multiPickModal").classList.add("hidden");
}

// ===== 担当者選択モーダル（獣医/看護師） =====
// 単独タイル（担当者選択フラグあり）から直接
function openStaffPickModal(productId) {
  const p = state.products.find(x => x.id == productId);
  if (!p) return;
  openStaffPickModalForProduct(p, 1);
}
// 商品＋数量を確定したうえで担当者種別を選ばせる
function openStaffPickModalForProduct(product, qty) {
  if (!canAddItem()) return;
  pendingStaffPickProduct = product;
  pendingQty = qty;
  // 金額確定済み待ちの状態が残っていたら破棄（取り違え防止）
  pendingPricedProduct = null;
  pendingPricedPrice = 0;
  pendingPricedIsGigiSame = false;
  document.getElementById("staffPickProductName").textContent =
    product.dose ? `${product.name}（${product.dose}）` : product.name;
  document.getElementById("staffPickModal").classList.remove("hidden");
}
// 金額が確定済みの品目（gigi:same / formula:）を担当者選択待ちにする。
// 通常品目は addToCart で数量から金額を出せるが、これらは算出済みの金額を
// 保持したまま担当者を選ばせる必要があるため、専用の受け渡しを用意する。
let pendingPricedProduct = null;
let pendingPricedPrice = 0;
let pendingPricedIsGigiSame = false;

function openStaffPickModalForPricedItem(product, price, isGigiSame) {
  if (!canAddItem()) return;
  pendingPricedProduct = product;
  pendingPricedPrice = price;
  pendingPricedIsGigiSame = !!isGigiSame;
  pendingStaffPickProduct = null;
  document.getElementById("staffPickProductName").textContent =
    product.dose ? `${product.name}（${product.dose}）` : product.name;
  document.getElementById("staffPickModal").classList.remove("hidden");
}

// 金額確定済み品目をカートに積む（gigi:same / formula: 共通）
// staffRole が "nurse" のときは技術料0＋＊印になる（calcItemGigi 側で処理）。
function pushPricedCartItem(product, price, staffRole, isGigiSame) {
  // gigi:fixed の品目は技術料を算出価格で上書きしない。マスタの技術料列を使う。
  const fixedGigi = hasGigiFixed(product);
  const item = {
    itemId: itemIdCounter++,
    productId: product.id,
    isPowder: false,
    group: product.group || "診療",
    name: product.name,
    dose: product.dose || "",
    category: product.category,
    subcategory: product.subcategory || "",
    qty: 1,
    price: price,
    unit: product.unit || "",
    qtyType: product.qtyType || "",
    staffRole: staffRole || null,
    isNurseMark: staffRole === "nurse",
    masterPrice: price,
    gigi: fixedGigi ? (Number(product.gigi) || 0) : price
  };
  if (isGigiSame) item.isGigiSame = true;
  if (fixedGigi) item.isGigiFixed = true;
  state.cart.push(finalizeNewCartItem(item));
}

function selectStaffRole(role) {
  // 金額確定済み品目（時価・計算式）からの担当者選択
  if (pendingPricedProduct) {
    pushPricedCartItem(pendingPricedProduct, pendingPricedPrice, role, pendingPricedIsGigiSame);
    closeStaffPickModal();
    renderCart();
    return;
  }
  if (!pendingStaffPickProduct) return;
  addToCart(pendingStaffPickProduct, pendingQty, role);
  closeStaffPickModal();
}
function closeStaffPickModal() {
  document.getElementById("staffPickModal").classList.add("hidden");
  pendingStaffPickProduct = null;
  pendingQty = 1;
  pendingPricedProduct = null;
  pendingPricedPrice = 0;
  pendingPricedIsGigiSame = false;
}

// ===== 【第3弾】計算補助モーダル =====
// メモ列に formula: がある商品をタップすると開く
let formulaProduct = null;  // 計算補助対象の商品
let formulaParams = null;   // { varName, coeff, base }

function openFormulaModal(productId) {
  const p = state.products.find(x => x.id == productId);
  if (!p) return;
  openFormulaModalForProduct(p);
}

// 商品オブジェクトを直接受け取る版。
// 区分モーダル（モーダルグループ）で用量を選んだあとの2段階目としても使う。
function openFormulaModalForProduct(p) {
  if (!p) return;
  const params = parseFormula(p);
  if (!params) {
    // パース失敗→通常のカート追加にフォールバック
    addToCart(p, 1);
    return;
  }
  formulaProduct = p;
  formulaParams = params;

  // モーダルの表示を設定
  document.getElementById("formulaProductName").textContent =
    p.dose ? `${p.name}（${p.dose}）` : p.name;
  document.getElementById("formulaInputLabel").textContent = formulaInputLabel(params.varName);
  document.getElementById("formulaInput").value = "";
  document.getElementById("formulaInput").placeholder = params.varName === "weight" ? "例：8" : "例：3.5";
  document.getElementById("formulaQty").value = "";
  document.getElementById("formulaCalcPrice").textContent = "¥0";
  document.getElementById("formulaBreakdown").textContent = "";
  document.getElementById("formulaModal").classList.remove("hidden");
  setTimeout(() => document.getElementById("formulaInput").focus(), 100);
}

// 入力値が変わったら推奨量と料金を自動計算
function updateFormulaCalc() {
  if (!formulaParams) return;
  const inputVal = parseFloat(document.getElementById("formulaInput").value) || 0;
  const { varName, coeff, base } = formulaParams;

  // 推奨量 = 入力値そのまま（体重kgならkg分、mlならml分）
  const recommendedQty = inputVal;
  document.getElementById("formulaQty").value = recommendedQty || "";

  recalcFormulaPrice();
}

// 量の手動調整でも料金を再計算
function updateFormulaPrice() {
  recalcFormulaPrice();
}

function recalcFormulaPrice() {
  if (!formulaParams) return;
  const qty = parseFloat(document.getElementById("formulaQty").value) || 0;
  const { coeff, base } = formulaParams;
  const price = Math.round(qty * coeff + base);

  document.getElementById("formulaCalcPrice").textContent = yenDisp(price);
  // 内訳表示
  if (qty > 0) {
    document.getElementById("formulaBreakdown").textContent =
      `${qty} × ${yenDisp(coeff)} + ${yenDisp(base)} = ${yenDisp(price)}`;
  } else {
    document.getElementById("formulaBreakdown").textContent = "";
  }
}

function confirmFormula() {
  if (!formulaProduct || !formulaParams) return;
  const qty = parseFloat(document.getElementById("formulaQty").value) || 0;
  if (qty <= 0) {
    showToast("数量を入力してください", "error");
    return;
  }
  const { coeff, base } = formulaParams;
  const calcPrice = Math.round(qty * coeff + base);

  if (!canAddItem()) return;

  // カートに数量1×算出料金で追加（priceを算出値に差し替え）
  // 技術料も算出価格そのもの（体重連動の薬剤は単価＝技術料の運用）。
  // masterPriceにも算出価格を入れることで、編集パネルで単価を手修正した場合に
  // 技術料が比例して追従する（calcItemGigi = gigi × price/masterPrice × qty）。
  const prod = formulaProduct;
  // 担当者選択フラグがある品目は、カート追加前に担当者を選ばせる
  if (isStaffPick(prod)) {
    closeFormulaModal();
    openStaffPickModalForPricedItem(prod, calcPrice, false);
    return;
  }
  pushPricedCartItem(prod, calcPrice, null, false);

  closeFormulaModal();
  renderCart();
}

function closeFormulaModal() {
  document.getElementById("formulaModal").classList.add("hidden");
  formulaProduct = null;
  formulaParams = null;
}

// ===== 時価品目（gigi:same）金額入力モーダル =====
// メモ欄に gigi:same がある品目はタップすると金額入力モーダルが開く。
// 入力金額が単価にも技術料にもセットされてカートに数量1で追加。
let priceInputProduct = null;

function openPriceModal(productId) {
  const p = state.products.find(x => x.id == productId);
  if (!p) return;
  openPriceModalForProduct(p);
}

// 商品オブジェクトを直接受け取る版（区分モーダルからの2段階目用）
function openPriceModalForProduct(p) {
  if (!p) return;
  priceInputProduct = p;
  document.getElementById("priceInputProductName").textContent =
    p.dose ? `${p.name}（${p.dose}）` : p.name;

  // 目安表示：メモ欄の guide: があれば入力欄の上に出す
  const guideEl = document.getElementById("priceInputGuide");
  const guide = getPriceGuide(p);
  if (guide) {
    guideEl.textContent = `目安：${guide}`;
    guideEl.classList.remove("hidden");
  } else {
    guideEl.textContent = "";
    guideEl.classList.add("hidden");
  }

  // マスタに単価があれば初期値として入れておく（そのままOKで基本料金、変更も可）
  const input = document.getElementById("priceInputValue");
  input.value = (p.price && p.price > 0) ? p.price : "";
  document.getElementById("priceInputModal").classList.remove("hidden");
  setTimeout(() => {
    input.focus();
    input.select();  // 初期値をすぐ上書きできるよう全選択
  }, 100);
}

function confirmPrice() {
  if (!priceInputProduct) return;
  const price = parseFloat(document.getElementById("priceInputValue").value) || 0;
  if (price <= 0) {
    showToast("金額を入力してください", "error");
    return;
  }
  // 複数選択の中の gigi:same 項目なら、単独の品目としては積まずに複数選択側へ返す
  if (multiPickPricing) {
    confirmMultiPickPrice(price);
    return;
  }
  if (!canAddItem()) return;
  const prod = priceInputProduct;
  // 担当者選択フラグがある品目は、カート追加前に担当者を選ばせる
  if (isStaffPick(prod)) {
    closePriceModal();
    openStaffPickModalForPricedItem(prod, price, true);
    return;
  }
  pushPricedCartItem(prod, price, null, true);
  closePriceModal();
  renderCart();
}

function closePriceModal() {
  document.getElementById("priceInputModal").classList.add("hidden");
  const guideEl = document.getElementById("priceInputGuide");
  guideEl.textContent = "";
  guideEl.classList.add("hidden");
  priceInputProduct = null;
  const btn = document.querySelector("#priceInputModal .btn-confirm");
  if (btn) btn.textContent = "カートに追加";
  // 複数選択の金額入力の途中でキャンセル・×を押した → 選択を残したまま複数選択の画面に戻る
  if (multiPickPricing) {
    multiPickPricing = null;
    document.getElementById("multiPickModal").classList.remove("hidden");
  }
}

// ===== 薬・物販 数量入力モーダル =====
let drugQtyProduct = null;

function openDrugQtyModal(productId) {
  const p = state.products.find(x => x.id == productId);
  if (!p) return;
  drugQtyProduct = p;

  const intOnly = isIntegerOnly(p);
  document.getElementById("drugQtyProductName").textContent = p.name;
  document.getElementById("drugQtyUnitPrice").textContent =
    yenDisp(p.price) + (p.unit ? " / " + p.unit : "");
  document.getElementById("drugQtyLabel").textContent =
    "数量" + (intOnly ? "（整数のみ）" : "（小数OK：例 6.5）");
  const input = document.getElementById("drugQtyInput");
  input.value = "";
  input.step = intOnly ? "1" : "0.25";
  input.placeholder = intOnly ? "例：3" : "例：6.5";
  document.getElementById("drugQtyUnit").textContent = p.unit || "";
  document.getElementById("drugQtyModal").classList.remove("hidden");
  setTimeout(() => input.focus(), 100);
}

function confirmDrugQty() {
  if (!drugQtyProduct) return;
  let qty = parseFloat(document.getElementById("drugQtyInput").value) || 0;
  if (isIntegerOnly(drugQtyProduct)) qty = Math.round(qty);
  if (qty <= 0) {
    showToast("数量を入力してください", "error");
    return;
  }
  addToCart(drugQtyProduct, qty);
  closeDrugQtyModal();
}

function closeDrugQtyModal() {
  document.getElementById("drugQtyModal").classList.add("hidden");
  drugQtyProduct = null;
}

// ===== 粉薬モーダル =====
// 入力欄での Enter：
//   分包数 → 1包あたり単価の欄へ移る（iPadはキーボードが出ると画面が狭く、単価の欄が見えなくなるため）
//   単価   → キーボードを閉じる（合計金額と「注文に追加」が見えるように。勝手に追加はしない）
function powderKeydown(e, field) {
  if (e.key !== "Enter") return;
  e.preventDefault();
  if (field === "packs") {
    const next = document.getElementById("powderUnitPrice");
    next.focus();
    try { next.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (err) {}
  } else {
    e.target.blur();
  }
}
function openPowderModal() {
  document.getElementById("powderPacks").value = "";
  document.getElementById("powderUnitPrice").value = "";
  document.getElementById("powderTotalDisp").textContent = "¥0";
  document.getElementById("powderModal").classList.remove("hidden");
  setTimeout(() => document.getElementById("powderPacks").focus(), 100);
}
function closePowderModal() {
  document.getElementById("powderModal").classList.add("hidden");
}
function updatePowderTotal() {
  const packs = parseInt(document.getElementById("powderPacks").value) || 0;
  const unitPrice = parseFloat(document.getElementById("powderUnitPrice").value) || 0;
  const total = Math.round(packs * unitPrice);
  document.getElementById("powderTotalDisp").textContent = yenDisp(total);
}
function confirmPowder() {
  const packs = parseInt(document.getElementById("powderPacks").value);
  const unitPrice = parseFloat(document.getElementById("powderUnitPrice").value);
  if (!packs || packs <= 0) {
    showToast("分包数を入力してください", "error");
    return;
  }
  if (!unitPrice || unitPrice <= 0) {
    showToast("1包あたり単価を入力してください", "error");
    return;
  }
  if (!canAddItem()) return;
  state.cart.push(finalizeNewCartItem({
    itemId: itemIdCounter++,
    productId: null,
    isPowder: true,
    name: "処方薬（粉薬）",
    dose: "",
    category: "処方薬",
    qty: packs,
    price: unitPrice,   // 1包あたり単価
    unit: "包",
    qtyType: "整数固定",
    staffRole: null,
    isNurseMark: false,
    // 【第2弾】粉薬は技術料なし
    masterPrice: 0,
    gigi: 0
  }));
  closePowderModal();
  renderCart();
}

// ===== 自由入力モーダル（マスタにない項目を追加） =====
// ===== 団体割引 =====
// 商品カードは作らず、ツールバーのボタンから金額を入力して追加する。
// 入力はプラスの「割引額」で受け取り、カートにはマイナス金額で積む。
// 技術料は発生しない（masterPrice 0 / gigi 0 なので calcItemGigi は 0 を返す）。
// 自由入力ではないので isFree は立てない（明細セルのオレンジ着色の対象外）。
const GROUP_DISC_NAME = "【団体割引】";

function openGroupDiscModal() {
  document.getElementById("groupDiscAmount").value = "";
  document.getElementById("groupDiscDisp").textContent = "¥0";
  document.getElementById("groupDiscModal").classList.remove("hidden");
  setTimeout(() => document.getElementById("groupDiscAmount").focus(), 100);
}
function closeGroupDiscModal() {
  document.getElementById("groupDiscModal").classList.add("hidden");
}
function updateGroupDiscTotal() {
  const amt = Math.floor(Math.abs(parseFloat(document.getElementById("groupDiscAmount").value) || 0));
  document.getElementById("groupDiscDisp").textContent =
    yenDisp(-amt);
}
function confirmGroupDisc() {
  const amt = Math.floor(Math.abs(parseFloat(document.getElementById("groupDiscAmount").value) || 0));
  if (amt <= 0) {
    showToast("割引額を入力してください", "error");
    return;
  }
  // 明細は印刷の都合で11件まで。ここだけ上限チェックが抜けていて、
  // 12件目の団体割引が積めてしまい明細書からあふれていた。
  if (!canAddItem()) return;
  // finalizeNewCartItem は通さない。割引は返品ではないので、
  // 返品モードON中に団割を押しても返品モードを消費しないようにする。
  state.cart.push({
    itemId: itemIdCounter++,
    productId: null,
    isPowder: false,
    group: "診療",
    name: GROUP_DISC_NAME,
    dose: "",
    category: "その他",
    subcategory: "",
    qty: 1,
    price: -amt,
    unit: "",
    qtyType: "整数固定",
    staffRole: null,
    isNurseMark: false,
    masterPrice: 0,
    gigi: 0
  });
  closeGroupDiscModal();
  renderCart();
  showToast("団体割引 " + yenDisp(-amt) + " を追加しました");
}

function openFreeModal() {
  document.getElementById("freeName").value = "";
  document.getElementById("freePrice").value = "";
  document.getElementById("freeQty").value = "1";
  document.getElementById("freeTotalDisp").textContent = "¥0";
  document.getElementById("freeModal").classList.remove("hidden");
  setTimeout(() => document.getElementById("freeName").focus(), 100);
}
function closeFreeModal() {
  document.getElementById("freeModal").classList.add("hidden");
}
function updateFreeTotal() {
  const price = parseFloat(document.getElementById("freePrice").value) || 0;
  const qty = parseFloat(document.getElementById("freeQty").value) || 0;
  const total = Math.round(price * qty);
  document.getElementById("freeTotalDisp").textContent = yenDisp(total);
}
function confirmFree() {
  const name = document.getElementById("freeName").value.trim();
  const price = parseFloat(document.getElementById("freePrice").value);
  const qty = parseFloat(document.getElementById("freeQty").value) || 1;
  if (!name) {
    showToast("品名を入力してください", "error");
    return;
  }
  if (!price || price <= 0) {
    showToast("単価を入力してください", "error");
    return;
  }
  if (!canAddItem()) return;
  state.cart.push(finalizeNewCartItem({
    itemId: itemIdCounter++,
    productId: null,
    isPowder: false,
    isFree: true,
    group: "診療",
    name: name,
    dose: "",
    category: "その他",
    subcategory: "",
    qty: qty,
    price: price,
    unit: "",
    qtyType: "",
    staffRole: null,
    isNurseMark: false,
    masterPrice: 0,
    gigi: 0
  }));
  closeFreeModal();
  renderCart();
}

// ===== カートの表示 =====
function renderCart() {
  // 記録済みロックの解除。カートに商品が入った＝次の会計が始まったとみなす。
  // 追加経路（タイル・モーダル各種・返品）が多いので、全経路が通るここで面倒を見る。
  if (recordedInvoiceNo && state.cart.length > 0) clearRecordedLock();

  const list = document.getElementById("cartList");
  if (state.cart.length === 0) {
    list.innerHTML = `<div class="cart-empty">商品タイルをタップして<br>診療内容を追加してください</div>`;
    // ※ここで closeEdit() を呼ぶと closeEdit→renderCart→closeEdit... の無限再帰になる。
    //   そのため編集パネルは直接閉じる（renderCart は呼ばない）。
    state.selectedItemId = null;
    document.getElementById("editPanel").classList.add("hidden");
  } else {
    list.innerHTML = state.cart.map(item => {
      const amount = Math.round(item.qty * item.price);
      const dispName = cartDispName(item);
      const cls = (item.isPowder ? "powder" : "")
        + (item.isReturn ? " return-item" : "")
        + (item.itemId === state.selectedItemId ? " selected" : "");
      const detailLine = `${qtyUnitText(item)} × ${yenDisp(item.price)}`;
      return `
        <div class="cart-item ${cls}" onclick="selectCartItem(${item.itemId})">
          <button class="cart-item-del" onclick="event.stopPropagation();removeCartItem(${item.itemId})" title="削除">×</button>
          <div class="cart-item-name">${escapeHtml(dispName)}</div>
          <div class="cart-item-detail">
            <span>${detailLine}</span>
            <span class="cart-item-amount">${yenDisp(amount)}</span>
          </div>
        </div>
      `;
    }).join("");
  }
  document.getElementById("cartCount").textContent = state.cart.length + ` 件 / ${MAX_CART_ITEMS}`;
  recalc();
  updateVetWarning();
}

function selectCartItem(itemId) {
  if (state.selectedItemId === itemId) {
    closeEdit();
    return;
  }
  state.selectedItemId = itemId;
  const item = state.cart.find(c => c.itemId === itemId);
  if (!item) return;
  const dispName = cartDispName(item);
  document.getElementById("editPanelTitle").textContent = "編集中：" + dispName;
  document.getElementById("editQty").value = item.qty;
  document.getElementById("editQtyUnit").textContent = item.unit || "";
  document.getElementById("editPrice").value = item.price;
  // 単価ラベル：粉薬の場合は「1包単価」、それ以外は「単価」
  const priceLabel = document.querySelectorAll("#editPanel .edit-row label")[1];
  if (priceLabel) priceLabel.textContent = item.isPowder ? "1包単価" : "単価";
  document.getElementById("editPanel").classList.remove("hidden");
  renderCart();
}

function closeEdit() {
  state.selectedItemId = null;
  document.getElementById("editPanel").classList.add("hidden");
  renderCart();
}

function applyEdit() {
  if (!state.selectedItemId) return;
  const item = state.cart.find(c => c.itemId === state.selectedItemId);
  if (!item) return;
  let qty = parseFloat(document.getElementById("editQty").value) || 0;
  const priceInput = parseFloat(document.getElementById("editPrice").value) || 0;
  // 民宿行の数量は「頭数×泊数」から算出した値なので、整数固定の丸めは適用しない
  // （1頭×1.5泊＝1.5 が 2 に丸められ、頭数×泊数の表示が壊れるのを防ぐ）
  if ((item.qtyType || "") === "整数固定" && !item.stayHeads) {
    qty = Math.max(0, Math.round(qty));
    document.getElementById("editQty").value = qty;
  }
  item.qty = qty;
  item.price = priceInput;
  // 返品行：編集で正の値を入れられてもマイナスを維持
  if (item.isReturn) {
    item.price = -Math.abs(priceInput);
    item.gigi = 0;
  }
  // 民宿行：数量を手修正して頭数×泊数と合わなくなったら通常数量表示に戻す
  if (item.stayHeads && item.stayNights && qty !== item.stayHeads * item.stayNights) {
    delete item.stayHeads;
    delete item.stayNights;
  }
  // gigi:same 品目：単価変更時に技術料も同額に追従
  // ただし gigi:fixed も付いた品目（例：トリミング「gigi:same gigi:fixed」＝金額は毎回入力、
  // 技術料は技術料列の値で固定）は追従させない。ここだけ gigi:fixed を見ていなかったため、
  // カートで単価を直した瞬間に技術料が単価と同額に戻っていた（2026-10）。
  if (item.isGigiSame && !item.isReturn && !item.isGigiFixed) {
    item.gigi = priceInput;
    item.masterPrice = priceInput;
  }
  renderCart();
}

function deleteSelected() {
  if (!state.selectedItemId) return;
  removeCartItem(state.selectedItemId);
}

// 行の×ボタンから即削除（確認ダイアログなし）
function removeCartItem(itemId) {
  state.cart = state.cart.filter(c => c.itemId !== itemId);
  if (state.selectedItemId === itemId) {
    state.selectedItemId = null;
    document.getElementById("editPanel").classList.add("hidden");
  }
  renderCart();
}

// ===== 合計計算 =====
// 【税込品目の特例】品名に「（税込）」を含む品目（例：狂犬病ワクチン（税込））は
// 価格が既に税込のため、消費税10%の加算対象から除外する。
// 対象品目かどうかはマスタの品名だけで制御できる（コード修正不要）。
function isTaxIncludedItem(item) {
  const n = item.name || "";
  return n.includes("（税込）") || n.includes("(税込)");
}

function recalc() {
  let subtotal = 0;      // 表示上の小計（税込品目も含む全品目の合計）
  let taxableSub = 0;    // 消費税10%の課税対象（税込品目を除く）
  state.cart.forEach(item => {
    const line = Math.round(item.qty * item.price);
    subtotal += line;
    if (!isTaxIncludedItem(item)) taxableSub += line;
  });
  // 消費税は1円未満を四捨五入（2026-11、繰り上げから変更）。
  // ×0.1 ではなく ÷10 で計算する（0.1 は2進数で正確に表せず、123.5 が 123.4999… になり得るため）。
  // 返品でマイナスのときも、プラスと同じ金額になるよう絶対値で丸めて符号を戻す
  // （Math.round(-123.5) は -123 になり、プラスの 124 と食い違うため）。
  const tax = Math.sign(taxableSub) * Math.round(Math.abs(taxableSub) / 10);
  const total = subtotal + tax;
  document.getElementById("subtotalDisp").textContent = yenDisp(subtotal);
  document.getElementById("taxDisp").textContent = yenDisp(tax);
  document.getElementById("totalDisp").textContent = yenDisp(total);
  document.getElementById("checkoutBtn").disabled = state.cart.length === 0;
  const clearBtn = document.getElementById("clearAllBtn");
  if (clearBtn) clearBtn.disabled = state.cart.length === 0;
  return { subtotal, tax, total };
}

// 技術料が発生している品目名の一覧（重複は除く）
// 警告メッセージで「どれが原因か」を示すために使う。
function getGigiItemNames() {
  const names = [];
  state.cart.forEach(item => {
    if (calcItemGigi(item) > 0) {
      const n = cartDispName(item);
      if (!names.includes(n)) names.push(n);
    }
  });
  return names;
}

// 技術料があるのに担当獣医が1人も選ばれていない状態か
// この状態で記録すると、技術料が誰の分か分からなくなる。
function needsVetSelection() {
  return calcTotalGigi() > 0 && getSelectedVets().length === 0;
}

// 担当者欄の警告表示を更新する（カート変更・担当者変更のたびに呼ぶ）
function updateVetWarning() {
  const area = document.getElementById("staffArea");
  if (!area) return;
  area.classList.toggle("needs-vet", needsVetSelection());
}

// ===== 仕切書プレビュー =====
function openReceipt() {
  if (state.cart.length === 0) return;

  // 担当獣医の未選択チェック（デフォルト「-- 選択 --」のまま進むのを防止）
  const staffStr = getSelectedStaff();
  if (!staffStr) {
    showToast("担当者を選択してください", "error");
    return;
  }

  // 技術料があるのに担当獣医が未選択なら会計に進ませない。
  // このまま記録すると技術料が誰の分か分からなくなり、給与計算で追えなくなる。
  // 看護師が行った処置なら、品目側で看護師（＊印）を選べば技術料0になる。
  if (needsVetSelection()) {
    const names = getGigiItemNames();
    const list = names.slice(0, 3).join("、") + (names.length > 3 ? ` ほか${names.length - 3}件` : "");
    showToast("技術料のある項目が入っています：" + list + "／担当獣医を選択してください", "error");
    updateVetWarning();
    return;
  }

  const ownerName = document.getElementById("ownerName").value.trim();
  if (!ownerName) {
    showToast("飼い主名を入力してください", "error");
    document.getElementById("ownerName").focus();
    return;
  }
  // プレビュー段階では伝票番号は未確定（印刷時にサーバが採番する）
  document.getElementById("receiptPreview").innerHTML = renderReceiptHtml(false, null);
  document.getElementById("receiptModal").classList.remove("hidden");
}
function closeReceipt() {
  document.getElementById("receiptModal").classList.add("hidden");
}

// invoiceNo: サーバ採番された確定番号。null のときは「印刷時に採番」と表示（プレビュー用）
// isCopy: true のとき「控え」（2枚目）として描画し、技術料の行を追加する。
//         お客様用（1枚目）は false のまま呼ぶこと。
function renderReceiptHtml(forPrint, invoiceNo, isCopy) {
  const { subtotal, tax, total } = recalc();
  const owner = document.getElementById("ownerName").value.trim();
  // ペット表示（複数対応）
  // 例）「（ポチ ちゃん（D）、タマ ちゃん（C））」
  const petDisp = buildPetDisplay(getPetRows());
  // 【第2弾】担当表示を getSelectedStaff() に差し替え（カンマ区切り→スペース区切りで表示）
  const staff = getSelectedStaff().replace(/,/g, ", ");
  const date = document.getElementById("visitDate").value;
  const dateDisp = formatDate(date);
  const invoiceDisp = invoiceNo ? invoiceNo : "（印刷時に採番）";

  const items = state.cart.map(item => {
    const amount = Math.round(item.qty * item.price);
    const dispName = cartDispName(item);
    // 粉薬も通常薬と同じく「数量＋単位 × 単価」を表示する
    return `<div class="${forPrint ? 'print-item-line' : 'receipt-item-line'}">
      <div class="${forPrint ? 'print-item-name' : 'receipt-item-name'}">
        <span>${escapeHtml(dispName)}</span>
        <span>${yenDisp(amount)}</span>
      </div>
      <div class="${forPrint ? 'print-item-detail' : 'receipt-item-detail'}">
        ${qtyUnitText(item)} × ${yenDisp(item.price)}
      </div>
    </div>`;
  }).join("");

  if (forPrint) {
    return `
      <div class="print-title">明　細　書</div>
      <div class="print-meta">
        <span>発行日：${dateDisp}</span>
        <span>No. ${invoiceDisp}</span>
      </div>
      <div class="print-meta">
        <span>担当：${escapeHtml(staff)}</span>
        <span>　</span>
      </div>
      <div class="print-customer">${escapeHtml(owner)} 様${petDisp}</div>
      <div class="print-divider"></div>
      ${items}
      <div class="print-divider"></div>
      <div class="print-totals-row"><span>小計</span><span>${yenDisp(subtotal)}</span></div>
      <div class="print-totals-row"><span>消費税(10%)</span><span>${yenDisp(tax)}</span></div>
      <div class="print-totals-row grand"><span>合　計</span><span>${yenDisp(total)}</span></div>
      ${isCopy ? buildGigiPrintLine() : ""}
      <div class="print-thanks">
        お大事にしてください。
      </div>
      <div class="print-hospital-block">
        <div class="print-divider-solid"></div>
        <div class="print-hospital-name">ガイア動物病院</div>
        <div class="print-hospital-info">〒069-1182 千歳市協和1914<br>Tel：0123-21-2552<br>登録番号：T9430002048507</div>
      </div>
    `;
  } else {
    return `
      <div class="receipt-title">明　細　書</div>
      <div class="receipt-meta">
        <div class="receipt-meta-row"><span>発行日：${dateDisp}</span><span>No. ${invoiceDisp}</span></div>
        <div class="receipt-meta-row"><span>担当：${escapeHtml(staff)}</span><span></span></div>
      </div>
      <div class="receipt-customer">${escapeHtml(owner)} 様${petDisp}</div>
      <div class="receipt-divider"></div>
      <div class="receipt-items">${items}</div>
      <div class="receipt-divider"></div>
      <div class="receipt-totals">
        <div class="receipt-totals-row"><span>小計</span><span>${yenDisp(subtotal)}</span></div>
        <div class="receipt-totals-row"><span>消費税(10%)</span><span>${yenDisp(tax)}</span></div>
        <div class="receipt-totals-row grand"><span>合　計</span><span>${yenDisp(total)}</span></div>
      </div>
      <div class="receipt-footer">
        お大事にしてください。
      </div>
      <div class="receipt-hospital-bottom">
        <div class="receipt-divider-solid"></div>
        <div class="receipt-hospital-name">ガイア動物病院</div>
        <div class="receipt-hospital-info">〒069-1182 千歳市協和1914 / Tel：0123-21-2552 / 登録番号：T9430002048507</div>
      </div>
    `;
  }
}

// ===== 印刷＋記録 =====
// 【サーバ採番版の流れ】
//   1. まずGASに記録 → サーバが伝票番号を採番して返す
//   2. 記録成功 → 返ってきた番号で明細書（2枚）を組み立て → 印刷 → 会計確定（カートクリア）
//   3. 記録失敗 → 印刷しない（番号なし伝票・記録漏れを防ぐ）。内容は保持してやり直せる
//
// 【二度押し防止（3〜4秒の処理中に連打→二重記録される実機事故への対策）】
//   ・処理中フラグ isPrinting：処理中の再入を関数入り口で即ブロック
//   ・ボタンを disabled ＋「⏳ 処理中…」表示に変更（視覚フィードバック）
//   ・復帰は try...finally で保証（エラー・記録失敗・例外、どの経路でも必ず元に戻る）
//   ・さらに保険として30秒タイマーで強制復帰（通信が無反応のまま固まった場合でも
//     ボタンが永久に押せなくなる事故を防ぐ。正常時は finally が先に復帰させるので無害）
//   ※サーバ側の重複検出（A-2）は導入しない方針。二重記録は手動チェック運用。
//
// 【記録済みロック（同じ会計が別番号で二度記録された事故への対策）】
//   window.print() は印刷ダイアログを開いた直後に処理を返すため、以前は
//   ダイアログを操作している最中にボタンが復帰し、画面にはカートの内容も
//   残って見えていた。印刷がうまくいかず「記録されていない」と思って
//   押し直すと、同じ内容が別番号で二度記録されてしまう。
//   対策として、記録に成功した時点で
//     ・先にカートを片付けてから印刷を呼ぶ（押し直す対象を無くす）
//     ・ボタンは「✓ 記録済み」表示のまま押せない状態を維持する
//     ・次の会計をカートに入れた時点で自動的に復帰する
//   という流れにした。同じ明細をもう一度印刷したいだけなら、printArea の
//   内容は残っているのでブラウザの印刷機能をそのまま使えばよい。

let isPrinting = false;          // 処理中フラグ（再入ブロック用）
let printBtnInsuranceTimer = null; // 強制復帰の保険タイマー
let printAbortCtrl = null;       // 進行中の送信を打ち切るための AbortController
// 記録が完了した会計の伝票番号。カートを空にするまでボタンを押せなくして二重記録を防ぐ。
let recordedInvoiceNo = null;
// 送信中の会計に付けた使い捨てのID（2026-09 二重記録対策②）。
// 押し直しても同じIDで送るので、記録は届いたのに返事だけ失われた場合でも
// GASが「記録済み」と判断して1回目の伝票番号を返す。
// 内容（fp）が変わったら別の会計とみなして新しいIDにする。カートを空にしたら破棄。
let pendingSubmit = null;   // { id, fp }
// 直近のマスタ読み込み失敗の内容（右上の接続表示をタップすると見られる）
let lastLoadError = null;

// 印刷＋記録ボタンの処理中表示を切り替える
function setPrintBtnBusy(busy) {
  const btn = document.getElementById("printBtn");
  if (!btn) return;
  if (busy) {
    // 元の表示を初回に退避（HTML側の文言変更にも追従できるようdatasetに保存）
    if (!btn.dataset.defaultHtml) btn.dataset.defaultHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add("btn-busy");
    btn.innerHTML = `<span class="btn-spinner"></span> 処理中…`;
  } else {
    btn.disabled = false;
    btn.classList.remove("btn-busy");
    if (btn.dataset.defaultHtml) btn.innerHTML = btn.dataset.defaultHtml;
  }
}

// 記録済み表示に切り替える（押せない状態を保ったまま、理由が分かるようにする）
function setPrintBtnRecorded(invoiceNo) {
  const btn = document.getElementById("printBtn");
  if (!btn) return;
  if (!btn.dataset.defaultHtml) btn.dataset.defaultHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.remove("btn-busy");
  btn.classList.add("btn-recorded");
  btn.innerHTML = "✓ 記録済み No." + invoiceNo;
}

// 記録済みロックを解除して通常表示に戻す（次の会計を入力し始めたときに呼ぶ）
function clearRecordedLock() {
  if (!recordedInvoiceNo) return;
  recordedInvoiceNo = null;
  const btn = document.getElementById("printBtn");
  if (!btn) return;
  btn.classList.remove("btn-recorded");
  btn.disabled = false;
  if (btn.dataset.defaultHtml) btn.innerHTML = btn.dataset.defaultHtml;
}

// 処理中状態を解除（フラグ・ボタン・保険タイマーをまとめて復帰）
function releasePrintLock() {
  isPrinting = false;
  // 記録済みの会計が残っている間は「記録済み」表示を保つ（通常表示に戻さない）
  if (recordedInvoiceNo) {
    setPrintBtnRecorded(recordedInvoiceNo);
  } else {
    setPrintBtnBusy(false);
  }
  disarmPrintInsurance();
  printAbortCtrl = null;
}

// 30秒の保険タイマーを仕掛ける（送信の打ち切りと、ボタンの強制復帰）
// ※GASのコールドスタートで数秒かかることがあるため、短すぎる値にはしない
// 通信そのものも打ち切る。放置すると、復帰後に押し直した送信と
// 遅れて届いた元の送信の両方が記録され、二重記録になる。
function armPrintInsurance() {
  disarmPrintInsurance();
  printAbortCtrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
  printBtnInsuranceTimer = setTimeout(() => {
    if (printAbortCtrl) { try { printAbortCtrl.abort(); } catch (e) {} }
    releasePrintLock();
    showToast("処理がタイムアウトしました。記録されたか売上記録シートを確認してください", "error");
  }, 30000);
}
function disarmPrintInsurance() {
  if (printBtnInsuranceTimer) {
    clearTimeout(printBtnInsuranceTimer);
    printBtnInsuranceTimer = null;
  }
}

// 同じ内容の会計が記録済みだったときの確認。"print" / "record" / "cancel" を返す。
// 標準の確認ダイアログはOK/キャンセルの2択なので、2段階で聞く。
// 「別の会計として記録」は二重記録そのものなので、必ず2回目の確認を通す。
function askDuplicateChoice(dup) {
  const sec = Number(dup.secondsAgo) || 0;
  const when = sec < 60 ? "1分以内" : Math.floor(sec / 60) + "分前";
  const first = confirm(
    when + "に、同じ内容の会計が記録されています（No. " + dup.invoiceNo + "）。\n\n" +
    "印刷がうまくいかず、もう一度入力して押した場合は\n" +
    "［OK］→ No. " + dup.invoiceNo + " のまま明細書を印刷します（記録は増えません）\n\n" +
    "本当に別の会計の場合は［キャンセル］を押してください。"
  );
  if (first) return "print";
  const second = confirm(
    "同じ内容を、別の会計としてもう1件記録しますか？\n\n" +
    "［OK］→ 新しい番号で記録して印刷します\n" +
    "［キャンセル］→ 何もせずに戻ります（入力した内容は残ります）"
  );
  return second ? "record" : "cancel";
}

// 使い捨ての送信IDを作る
function newSubmitId() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "");
  } catch (e) {}
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

async function doPrint() {
  // ---- 0. 二度押しブロック ----
  if (isPrinting) return;  // 処理中の再タップは無視（disabled前の一瞬の連打もここで弾く）
  // 記録済みの会計をもう一度送ろうとした場合も弾く
  if (recordedInvoiceNo) {
    showToast("この会計は記録済みです（No. " + recordedInvoiceNo + "）。新しい会計を入力してください", "error");
    return;
  }
  isPrinting = true;
  setPrintBtnBusy(true);
  armPrintInsurance();

  try {
    // ---- 1. 先にGASへ記録（採番してもらう） ----
    let result;
    try {
      result = await sendToGAS();
    } catch (e) {
      showToast("記録処理でエラー：" + e.message, "error");
      return;
    }

    // ---- 1'. 同じ内容の会計が直近に記録済みだった（二重記録対策①）----
    // GASは書き込まずに前回の伝票番号を返してくる。どうするかは人が選ぶ。
    if (result.duplicate) {
      // 確認ダイアログを出している間に30秒の保険タイマーが切れないよう止める
      disarmPrintInsurance();
      const choice = askDuplicateChoice(result);
      if (choice === "print") {
        // 記録は増やさず、前回の番号で明細書を刷る
        result = { ok: true, invoiceNo: result.invoiceNo, printOnly: true };
      } else if (choice === "record") {
        // 別の会計としてもう1件記録する
        armPrintInsurance();
        try {
          result = await sendToGAS({ allowDuplicate: true });
        } catch (e) {
          showToast("記録処理でエラー：" + e.message, "error");
          return;
        }
      } else {
        showToast("中止しました（内容は残っています）", "error");
        return;
      }
    }

    if (!result.ok) {
      // 記録できなかった → 印刷しない。内容は残す
      showToast("記録できませんでした。印刷を中止しました（内容は保持）", "error");
      return;
    }

    // ---- 2. 採番された番号で明細書（A5×2枚）を組み立て ----
    const invoiceNo = result.invoiceNo;
    state.lastInvoiceNo = invoiceNo;
    const html1 = renderReceiptHtml(true, invoiceNo, false);  // 1枚目：お客様用（技術料なし）
    const html2 = renderReceiptHtml(true, invoiceNo, true);   // 2枚目：控え（技術料あり）
    document.getElementById("printArea").innerHTML = `
      <div class="print-page">${html1}</div>
      <div class="print-page">
        <div class="print-watermark">控　え</div>
        ${html2}
      </div>
    `;

    if (result.printOnly) {
      showToast("記録済みの No. " + invoiceNo + " で印刷します（記録は増えていません）");
    } else if (result.alreadyRecorded) {
      showToast("前回の送信は記録されていました（No. " + invoiceNo + "）。記録は増やさずに印刷します");
    } else {
      showToast("スプシに記録しました（No. " + invoiceNo + "）");
    }

    // ---- 3. 会計確定（カートクリア）----
    // 印刷より先に片付ける。window.print() は印刷ダイアログを開いた直後に
    // 処理を返すため、印刷を先にするとダイアログ操作中にカートの内容が
    // 画面に残り、「記録されていない」と思って押し直す事故につながる。
    // 印刷内容は既に printArea に書き込み済みなので、先に消しても印刷物に影響はない。
    recordedInvoiceNo = invoiceNo;
    clearCart();
    closeReceipt();

    // ---- 4. 印刷 ----
    window.print();
  } finally {
    // どの経路（成功・記録失敗・例外）でも必ずボタンを復帰させる
    releasePrintLock();
  }
}

// ===== GASに送信 =====
// 戻り値：
//   { ok: true, invoiceNo: "000123" }                    記録できた
//   { ok: true, invoiceNo, alreadyRecorded: true }        同じ送信IDが記録済みだった（書き込みなし）
//   { ok: false, duplicate: true, invoiceNo, secondsAgo } 同じ内容が直近に記録済み（書き込みなし）
//   { ok: false }                                         失敗
// 伝票番号はサーバが採番するので、送信データには含めない。
// opts.allowDuplicate: 同じ内容でも別の会計として記録する（人が確認したときだけ）
async function sendToGAS(opts) {
  opts = opts || {};
  if (GAS_URL === "YOUR_GAS_URL_HERE") {
    showToast("デモモード：記録は保存されません", "error");
    return { ok: false };
  }

  const { subtotal, tax, total } = recalc();
  const data = {
    action: "record",
    visitDate: document.getElementById("visitDate").value,
    // 【第2弾】担当者をgetSelectedStaff()に差し替え（カンマ区切り）
    staff: getSelectedStaff(),
    ownerName: document.getElementById("ownerName").value.trim(),
    petName: getPetNames(),
    animalType: getAnimalTypes(),
    items: state.cart.map(item => ({
      name: cartDispName(item),
      qty: item.qty,
      unit: item.unit || "",
      price: item.price,
      amount: Math.round(item.qty * item.price),
      isPowder: item.isPowder,
      // 民宿：記録上も「2頭×3泊」表示にするための表示用テキスト
      qtyText: (item.stayHeads && item.stayNights) ? `${item.stayHeads}頭×${item.stayNights}泊` : ""
    })),
    subtotal: subtotal,
    tax: tax,
    total: total,
    // 【第2弾】技術料データを追加
    staffCount: getStaffCount(),
    // 技術料台帳の「担当獣医」に書く名前（看護師を除いた獣医のみ）
    vetStaff: getSelectedVetStaff(),
    gigiTotal: calcTotalGigi(),
    gigiNonVaccine: calcNonVaccineGigi(),
    gigiVaccine: calcVaccineGigi(),
    gigiSnapshot: buildGigiSnapshot(),
    // ワクチン種類別件数（案3b）
    vaccineCounts: buildVaccineCounts(),
    // 自由入力（マスタにない項目）を使ったか。
    // 使っていれば販売記録の「明細」セルに色が付き、月末の突合で
    // 「技術料の追記が要るか」をひと目で拾えるようにする。
    // 粉薬モーダル・返品は別フローなので対象外（isFree が立たない）。
    hasFreeInput: state.cart.some(it => it.isFree === true)
  };

  // 送信ID：内容が前回の送信と同じなら同じIDを使う（押し直しを同じ会計と分かるように）
  const fp = JSON.stringify(data);
  if (!pendingSubmit || pendingSubmit.fp !== fp) {
    pendingSubmit = { id: newSubmitId(), fp: fp };
  }
  data.submitId = pendingSubmit.id;
  if (opts.allowDuplicate === true) data.allowDuplicate = true;

  try {
    const res = await fetch(GAS_URL, {
      method: "POST",
      body: JSON.stringify(data),
      cache: "no-store",
      // タイムアウト時にこの送信を打ち切れるようにする
      signal: printAbortCtrl ? printAbortCtrl.signal : undefined
    });
    if (!res.ok) {
      throw new Error("HTTP " + res.status + (res.statusText ? " " + res.statusText : ""));
    }
    const json = await res.json();
    if (json.result === "success") {
      // 台帳への書き込みだけ失敗した場合。会計自体は記録できているので
      // 印刷は続行し、後で整合チェックが必要なことだけ知らせる。
      if (json.warning) showToast(json.warning, "error");
      return { ok: true, invoiceNo: json.invoiceNo || "", alreadyRecorded: json.alreadyRecorded === true };
    }
    if (json.result === "duplicate") {
      return { ok: false, duplicate: true, invoiceNo: json.invoiceNo || "", secondsAgo: json.secondsAgo };
    }
    throw new Error(json.message || "保存失敗");
  } catch (e) {
    // タイムアウトで送信を打ち切った場合は専用の案内を出す
    // （記録された可能性があるので、やり直す前に確認してほしい）
    if (e && e.name === "AbortError") {
      showToast("送信を中止しました。記録されたか売上記録シートを確認してください", "error");
    } else {
      showToast("記録エラー：" + e.message, "error");
    }
    return { ok: false };
  }
}

// ===== カートクリア =====
// 全消去ボタン（破壊的なので確認あり）
function clearAll() {
  if (state.cart.length === 0) return;
  if (!confirm("入力中の診療内容をすべて消去しますか？")) return;
  clearCart();
}

function clearCart() {
  pendingSubmit = null;   // 会計が終わった（または全消去した）ので送信IDも破棄
  state.cart = [];
  state.selectedItemId = null;
  returnMode = false;
  updateReturnModeBtn();
  document.getElementById("ownerName").value = "";
  document.getElementById("editPanel").classList.add("hidden");
  // 【第2弾】担当者プルダウンを1人にリセット
  resetStaffArea();
  // ペット入力も1匹にリセット
  initPetArea();
  renderCart();
  // 会計が終わったら日付は必ず今日に戻す。
  // 過去日で入力した会計（前日分の打ち直し等）の設定が次の会計に残らないようにする。
  const today = todayLocal();
  const dateEl = document.getElementById("visitDate");
  if (dateEl.value !== today) {
    dateEl.value = today;
    showToast("会計日を本日（" + today + "）に戻しました");
  }
  lastKnownDate = today;
}

// ===== 共通ユーティリティ =====
function escapeHtml(s) {
  if (s === null || s === undefined) return "";
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function formatDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${y}年${parseInt(m)}月${parseInt(d)}日`;
}

// 動物種→明細書用イニシャル
function animalInitial(type) {
  const map = { "犬": "D", "猫": "C", "ウサギ": "R", "その他": "O" };
  return map[type] || "";
}

function setConnStatus(level, text) {
  document.getElementById("connStatus").className = "status-dot " + level;
  const t = document.getElementById("connText");
  t.textContent = text;
  // エラー時は原因を後から確認できるようにする（現場のiPadでは開発者ツールが使えないため）
  // 「前回のマスタ」で動作中も詳細を見られるようにする
  t.classList.toggle("conn-clickable", level !== "ok" && !!lastLoadError);
}

// 接続エラーの詳細を表示して、その場で再読み込みできるようにする
function showConnDetail() {
  if (!lastLoadError) return;
  const again = confirm(
    "マスタの読み込みに失敗しました。\n\n" + lastLoadError.detail +
    "\n\nもう一度読み込みますか？\n" +
    "（カートの内容は消えません）"
  );
  if (again) loadMasterData();
}
function showLoading(text) {
  document.getElementById("loadingText").textContent = text || "読み込み中…";
  document.getElementById("loading").classList.remove("hidden");
}
function hideLoading() {
  clearLoadingError();
  document.getElementById("loading").classList.add("hidden");
}

// 読み込み中の画面に、失敗の中身と「再読み込み」ボタンを出す。
// 読み込み画面は全面を覆っていて下の操作を受け付けないので、ここに出さないと
// 何が起きているのか分からないまま待つしかなくなる。
function clearLoadingError() {
  const panel = document.getElementById("loadingError");
  if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
}

function showLoadingError(text, detail) {
  const box = document.getElementById("loading");
  if (!box) return;
  box.classList.remove("hidden");
  const label = document.getElementById("loadingText");
  if (label) label.textContent = text || "読み込みに失敗しました";

  let panel = document.getElementById("loadingError");
  if (!panel) {
    panel = document.createElement("div");
    panel.id = "loadingError";
    panel.style.cssText =
      "max-width:520px;margin:0 16px;padding:12px 14px;background:#fff;" +
      "border:1px solid #d8ddd8;border-radius:8px;font-size:13px;line-height:1.8;" +
      "color:#333;text-align:left;box-shadow:0 2px 8px rgba(0,0,0,.08)";
    box.appendChild(panel);
  }
  panel.innerHTML = "";

  const msg = document.createElement("div");
  msg.style.cssText = "white-space:pre-wrap;word-break:break-all";
  msg.textContent = detail || "";
  panel.appendChild(msg);

  const btn = document.createElement("button");
  btn.textContent = "再読み込み";
  btn.style.cssText =
    "margin-top:10px;padding:10px 18px;font-size:14px;border-radius:6px;" +
    "border:1px solid #1a5c3a;background:#1a5c3a;color:#fff;cursor:pointer";
  btn.addEventListener("click", function () { location.reload(); });
  panel.appendChild(btn);
}
function showToast(msg, type) {
  const t = document.createElement("div");
  t.className = "toast" + (type === "error" ? " error" : "");
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

// ===== デモデータ（GAS未接続時の動作確認用） =====
function getDemoStaff() {
  return [
    { id: 1, name: "南繁" },
    { id: 2, name: "辻松淳二" },
    { id: 3, name: "腰原あすか" },
    { id: 4, name: "城戸大樹" },
    { id: 5, name: "中出哲也" },
    { id: 6, name: "要田正治" }
  ];
}
function _dp(o) {
  return Object.assign({
    group: "診療", subcategory: "", modalGroup: "", dose: "",
    unit: "", qtyType: "", gigi: 0, staffPick: "", favorite: "",
    keywords: "", memo: "", color: ""
  }, o);
}
function getDemoProducts() {
  return [
    // 初診料：モーダルグループで束ね（区分で単価が変わる）
    _dp({ id: 1, category: "診察", subcategory: "診察料", name: "初診料", modalGroup: "初診料", dose: "昼", price: 1000, gigi: 1000, keywords: "ｼｮｼﾝ", favorite: "1", order: 10 }),
    _dp({ id: 2, category: "診察", subcategory: "診察料", name: "初診料（夜間）", modalGroup: "初診料", dose: "夜間", price: 2000, gigi: 2000, keywords: "ﾔｶﾝ ｼｮｼﾝ", order: 11 }),
    _dp({ id: 3, category: "診察", subcategory: "診察料", name: "初診料（深夜）", modalGroup: "初診料", dose: "深夜", price: 4000, gigi: 4000, keywords: "ｼﾝﾔ ｼｮｼﾝ", order: 12 }),
    _dp({ id: 4, category: "診察", subcategory: "診察料", name: "再診", price: 500, gigi: 500, keywords: "ｻｲｼﾝ", favorite: "1", order: 13 }),

    // 爪切り：モーダルグループ＋担当者選択フラグ（2段階モーダル）
    _dp({ id: 130, category: "処置", name: "爪切り", modalGroup: "爪切り", dose: "通常", price: 500, gigi: 500, staffPick: "〇", keywords: "ﾂﾒｷﾘ", favorite: "1", order: 410 }),
    _dp({ id: 131, category: "処置", name: "爪切り", modalGroup: "爪切り", dose: "中型犬以上・難しい", price: 1000, gigi: 1000, staffPick: "〇", keywords: "ﾂﾒｷﾘ", order: 411 }),

    // 投薬・ダニ除去：単独＋担当者選択フラグ（1段階で担当者モーダル）
    _dp({ id: 134, category: "処置", name: "投薬", price: 500, gigi: 500, staffPick: "〇", keywords: "ﾄｳﾔｸ", order: 420 }),
    _dp({ id: 189, category: "処置", name: "ダニ除去", price: 500, gigi: 500, staffPick: "〇", keywords: "ﾀﾞﾆ", order: 430 }),

    // 通常の単独項目
    _dp({ id: 100, category: "検査", subcategory: "血液検査", name: "血液検査Aセット", price: 4500, gigi: 2000, keywords: "ｹﾂｴｷ", order: 250 }),
    _dp({ id: 350, category: "その他", subcategory: "文書料", name: "診断書", price: 1000, gigi: 1000, keywords: "ｼﾝﾀﾞﾝｼｮ", order: 730 }),

    // 薬・物販（数量タイプ確認用）
    _dp({ id: 521, group: "薬・物販", category: "処方薬（錠剤・カプセル）", subcategory: "抗生剤", name: "ケフレックスカプセル", unit: "Cap", qtyType: "小数OK", price: 110, keywords: "ｹﾌﾚｯｸｽ", order: 521 }),
    _dp({ id: 600, group: "薬・物販", category: "処方薬（液剤・シロップ）", name: "ネオドパゾール液", unit: "㎖", qtyType: "小数OK", price: 15, keywords: "ﾈｵﾄﾞﾊﾟ", order: 600 }),
    _dp({ id: 650, group: "薬・物販", category: "処方薬（外用）", name: "ヒビクス軟膏", unit: "本", qtyType: "整数固定", price: 1200, keywords: "ﾋﾋﾞｸｽ", favorite: "1", order: 650 }),
    _dp({ id: 800, group: "薬・物販", category: "医療材料", name: "エリザベスカラー", unit: "個", qtyType: "整数固定", price: 800, keywords: "ｴﾘｶﾗ", order: 800 }),

    // 【第3弾】計算補助（formula）デモ
    _dp({ id: 901, category: "注射", name: "セフォベクリア", price: 0, gigi: 0, memo: "formula:weight*400+1000", keywords: "ｾﾌｫﾍﾞｸﾘｱ", order: 901 }),
    _dp({ id: 905, category: "手術", name: "プロポフォール", price: 0, gigi: 0, memo: "formula:ml*100+5000", keywords: "ﾌﾟﾛﾎﾟﾌｫｰﾙ", order: 905 }),

    // 時価品目（gigi:same）デモ
    _dp({ id: 910, category: "処置", name: "皮膚処置（時価）", price: 0, gigi: 0, memo: "gigi:same 大きさによる", keywords: "ﾋﾌ ｼｮﾁ", order: 910 })
  ];
}
