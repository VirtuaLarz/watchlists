// Watch Lists + Book Lists — standalone app. Google sign-in and sync via Firebase; films/shows from TMDB, books from Open Library.
import { firebaseConfig } from "./config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot, writeBatch } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const $ = s => document.querySelector(s);
const CHUNK = 700, PAGE = 150, IMG = "https://image.tmdb.org/t/p/";
const S = { mode: "watch", uid: null, lists: {}, chunks: {}, cur: null, q: "", kind: "all", scope: "list", shown: PAGE, tmdbKey: "", shared: [], genre: "", sort: "list", gmap: {}, loaded: { lists: false, chunks: false }, unsub: [] };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const todayISO = new Date().toISOString().slice(0, 10);
function fmtDate(d) { if (!d || d.length < 10) return d ? d.slice(0, 4) : "—"; return `${+d.slice(8, 10)} ${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`; }
function toast(msg) { const t = document.createElement("div"); t.className = "toast"; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), 2800); }
const keyOf = it => `${it.t}:${it.i}`;
function pref(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }

/* ---------- genres ---------- */
// Existing titles: looked up in genres.json (built from TMDB). New titles keep their own genres in "g".
const TMDB_GENRES = { 28: ["Action"], 12: ["Adventure"], 16: ["Animation"], 35: ["Comedy"], 80: ["Crime"], 99: ["Documentary"], 18: ["Drama"], 10751: ["Family"], 14: ["Fantasy"], 36: ["History"], 27: ["Horror"], 10402: ["Music"], 9648: ["Mystery"], 10749: ["Romance"], 878: ["Sci-Fi"], 53: ["Thriller"], 10752: ["War"], 37: ["Western"], 10759: ["Action", "Adventure"], 10762: ["Kids"], 10764: ["Reality"], 10765: ["Sci-Fi", "Fantasy"], 10767: ["Talk"], 10768: ["War"], 10763: ["News"], 10766: ["Soap"] };
const genresFromIds = ids => [...new Set((ids || []).flatMap(id => TMDB_GENRES[id] || []))];
function genreOf(it) { return it.g || S.gmap[keyOf(it)] || []; }
// genres.txt: line 1 = genre names joined by "|"; then one line per type ("m" movies, "t" shows) of
// space-separated "<id delta>.<genre bitmask>" pairs in base 36, ids ascending.
fetch("genres.txt").then(r => r.text()).then(txt => {
  const [head, ...rows] = txt.trim().split("\n"), labels = head.split("|"), map = {};
  for (const row of rows) {
    const t = row[0]; let id = 0;
    for (const pair of row.slice(1).split(" ")) {
      const [dl, m] = pair.split("."); id += parseInt(dl, 36); const mask = parseInt(m, 36);
      map[`${t}:${id}`] = labels.filter((_, i) => mask & (1 << i));
    }
  }
  S.gmap = map; fillGenres(labels); render();
}).catch(() => fillGenres([]));
function fillGenres(labels) {
  if (labels) S.glabels = labels;
  const all = new Set(S.mode === "books" ? [] : (S.glabels || [])); for (const [it] of allItems()) (it.g || []).forEach(g => all.add(g));
  const sel = $("#genre"), cur = S.genre;
  sel.innerHTML = `<option value="">All genres</option>` + [...all].sort().map(g => `<option${g === cur ? " selected" : ""}>${esc(g)}</option>`).join("");
}

/* ---------- Firebase ---------- */
if (!firebaseConfig || !firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("PASTE")) {
  $("#sub").textContent = "Setup needed";
  $("#signin").hidden = false;
  $("#signin").innerHTML = `<h2>Almost there</h2><p>Paste your Firebase settings into <b>config.js</b>, then reload. The setup guide shows where to find them.</p>`;
  throw new Error("Missing Firebase config");
}
const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = initializeFirestore(fb, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
const userCol = name => collection(db, "users", S.uid, name);
const userDoc = (name, id) => doc(db, "users", S.uid, name, id);

$("#googleBtn").onclick = async () => {
  const provider = new GoogleAuthProvider();
  $("#signinMsg").textContent = "";
  try { await signInWithPopup(auth, provider); }
  catch (e) {
    if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") { await signInWithRedirect(auth, provider); return; }
    if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request")
      $("#signinMsg").textContent = e.code === "auth/unauthorized-domain"
        ? "This web address isn't approved in Firebase yet. Add it under Authentication → Settings → Authorized domains."
        : "Sign-in didn't finish. Try again.";
  }
};
getRedirectResult(auth).catch(() => {});

onAuthStateChanged(auth, user => {
  S.unsub.forEach(u => u()); S.unsub = [];
  S.lists = {}; S.chunks = {}; S.loaded = { lists: false, chunks: false };
  if (!user) {
    S.uid = null;
    $("#signin").hidden = false; $("#appView").hidden = true;
    ["#addBtn", "#manageBtn", "#settingsBtn"].forEach(s => $(s).hidden = true);
    $("#tabs").innerHTML = ""; $("#sub").textContent = "Signed out";
    return;
  }
  S.uid = user.uid;
  $("#signin").hidden = true; $("#appView").hidden = false;
  ["#addBtn", "#manageBtn", "#settingsBtn"].forEach(s => $(s).hidden = false);
  let t; const later = () => { clearTimeout(t); t = setTimeout(() => { render(); if (S.pendingRoute) routeFromHash(); }, 60); };
  S.pendingRoute = location.hash.startsWith("#/title/");
  const fail = () => toast("Lost the connection to your lists. Reload to reconnect.");
  S.unsub.push(onSnapshot(userCol("lists"), s => { S.lists = {}; s.forEach(d => S.lists[d.id] = d.data()); S.loaded.lists = true; later(); }, fail));
  S.unsub.push(onSnapshot(userCol("chunks"), s => { S.chunks = {}; s.forEach(d => S.chunks[d.id] = d.data()); S.loaded.chunks = true; later(); }, fail));
  S.unsub.push(onSnapshot(userDoc("settings", "main"), d => { S.tmdbKey = d.exists() ? (d.data().tmdbKey || "") : ""; }, () => {}));
  S.unsub.push(onSnapshot(collection(db, "sharedKeys"), s => { S.shared = []; s.forEach(d => { const v = d.data(); if (v.key) S.shared.push({ uid: d.id, key: v.key, name: v.name || "someone", at: v.at || "" }); }); S.shared.sort((a, b) => a.at.localeCompare(b.at)); }, () => {}));
  render();
});

/* ---------- data ---------- */
// Every list belongs to one side: book lists have type "books"; everything else is a watch list.
const isBookList = l => l.type === "books";
function allListOrder() { return Object.entries(S.lists).sort((a, b) => (a[1].pos ?? 0) - (b[1].pos ?? 0)).map(([id, l]) => ({ id, ...l })); }
function listOrder() { return allListOrder().filter(l => isBookList(l) === (S.mode === "books")); }
function itemsOf(lid) { return Object.values(S.chunks).filter(c => c.list === lid).sort((a, b) => a.k - b.k).flatMap(c => c.items || []); }
function allItems() { const out = []; for (const l of listOrder()) for (const it of itemsOf(l.id)) out.push([it, l]); return out; }
function whereIs(it) { for (const l of allListOrder()) if (itemsOf(l.id).some(x => keyOf(x) === keyOf(it))) return l; return null; }

async function saveList(lid, items) {
  const old = Object.entries(S.chunks).filter(([, c]) => c.list === lid);
  const n = Math.max(1, Math.ceil(items.length / CHUNK));
  const batch = writeBatch(db); let ops = 0;
  for (let k = 0; k < n; k++) {
    const part = items.slice(k * CHUNK, (k + 1) * CHUNK), id = `${lid}~${k}`, prev = S.chunks[id];
    if (prev && JSON.stringify(prev.items) === JSON.stringify(part)) continue;
    batch.set(userDoc("chunks", id), { list: lid, k, items: part }); ops++;
  }
  for (const [id, c] of old) if (c.k >= n) { batch.delete(userDoc("chunks", id)); ops++; }
  if (ops) await batch.commit();
}
function insertByDate(items, it) {
  const d = it.d || "9999"; let i = items.findIndex(x => (x.d || "9999") > d); if (i < 0) i = items.length;
  const copy = items.slice(); copy.splice(i, 0, it); return copy;
}
const slug = n => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "list";

/* ---------- posters ---------- */
function posterEl(it, big) {
  const el = document.createElement("div"); el.className = "poster";
  if (it.t === "b") el.classList.add("book");
  el.innerHTML = `<span class="ph">${esc(it.n)}</span>${big ? "" : `<span class="kind">${{ t: "Show", b: "Book" }[it.t] || "Film"}</span>`}`;
  const src = it.t === "b" ? (it.cu || (it.c ? `https://covers.openlibrary.org/b/id/${encodeURIComponent(it.c)}-${big ? "L" : "M"}.jpg` : "")) : (it.p ? IMG + (big ? "w342" : "w185") + it.p : "");
  if (src) {
    const img = new Image(); img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.referrerPolicy = "no-referrer";
    img.src = src;
    img.onload = () => {
      // Some Open Library covers are a tiny "No image available" placeholder; drop it and look for a real one.
      if (it.t === "b" && badCover(img)) { img.remove(); fixBookCover(it); return; }
      el.querySelector(".ph")?.remove();
    };
    img.onerror = () => { img.remove(); if (it.t === "b") fixBookCover(it); };
    el.prepend(img);
  }
  return el;
}

/* ---------- render ---------- */
function openList(id) { S.cur = id; S.shown = PAGE; S.sel = null; renderSelBar(); render(); window.scrollTo({ top: 0 }); }
function everyScope() { return !S.cur || (S.scope === "every" && (S.q.trim() || S.genre)); }
function renderTabs() {
  const tabs = $("#tabs"); tabs.innerHTML = "";
  const mk = (label, n, sel, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "tab"; b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(sel)); b.innerHTML = `${esc(label)}<span class="n">${n}</span>`; b.onclick = fn; tabs.appendChild(b); };
  mk("All lists", listOrder().length, !S.cur, () => openList(null));
  for (const l of listOrder()) mk(l.name, itemsOf(l.id).length, l.id === S.cur, () => openList(l.id));
  tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
}
function renderHome() {
  const home = $("#home"); home.innerHTML = "";
  for (const l of listOrder()) {
    const its = itemsOf(l.id), yrs = its.map(i => +i.y).filter(Boolean), films = its.filter(i => i.t === "m").length;
    const b = document.createElement("button"); b.type = "button"; b.className = "ltile";
    const m = document.createElement("div"); m.className = "mosaic";
    const pick = its.length <= 3 ? its : [its[0], its[Math.floor(its.length / 2)], its[its.length - 1]];
    for (let k = 0; k < 3; k++) { if (pick[k]) m.appendChild(posterEl(pick[k], true)); else { const e = document.createElement("div"); e.className = "poster"; m.appendChild(e); } }
    b.appendChild(m);
    const sub = isBookList(l) ? `${new Set(its.map(i => i.a).filter(Boolean)).size} authors` : `${films} films · ${its.length - films} shows`;
    b.insertAdjacentHTML("beforeend", `<span class="ln">${esc(l.name)}</span><span class="ls"><span>${its.length.toLocaleString()} ${isBookList(l) ? "books" : "titles"}</span><span>${yrs.length ? `${Math.min(...yrs)}–${Math.max(...yrs)}` : "empty"}</span></span><span class="ls"><span>${sub}</span></span>`);
    b.onclick = () => openList(l.id);
    home.appendChild(b);
  }
}
function filtered() {
  const q = S.q.trim().toLowerCase();
  let rows = everyScope() ? allItems() : itemsOf(S.cur).map(it => [it, { id: S.cur, ...S.lists[S.cur] }]);
  if (S.kind !== "all") rows = rows.filter(([it]) => it.t === (S.kind === "movie" ? "m" : "t"));
  if (q) rows = rows.filter(([it]) => it.n.toLowerCase().includes(q) || String(it.y).includes(q) || (it.a || "").toLowerCase().includes(q));
  if (S.genre) rows = rows.filter(([it]) => genreOf(it).includes(S.genre));
  const d = it => it.d || `${it.y || 9999}`;
  if (S.sort === "old") rows = rows.slice().sort((a, b) => d(a[0]).localeCompare(d(b[0])));
  else if (S.sort === "new") rows = rows.slice().sort((a, b) => d(b[0]).localeCompare(d(a[0])));
  else if (S.sort === "az") rows = rows.slice().sort((a, b) => a[0].n.localeCompare(b[0].n, undefined, { sensitivity: "base", numeric: true }));
  return rows;
}
function renderFirstRun() {
  const box = $("#firstRun");
  const ready = S.loaded.lists && S.loaded.chunks;
  box.hidden = !(ready && !listOrder().length);
  if (box.hidden) return;
  if (S.mode === "books") {
    box.innerHTML = `<div class="notice"><p><b>No book lists yet.</b> Start one, then use <b>+ Add</b> to search Open Library for books.</p><button class="btn primary" id="frBook" type="button">Start a “To Read” list</button></div>`;
    $("#frBook").onclick = async e => { e.target.disabled = true; try { await newList("To Read"); } catch (err) { e.target.disabled = false; toast("Couldn’t make the list. Try again."); } };
    return;
  }
  box.innerHTML = `<div class="notice"><p><b>Your account has no lists yet.</b> Load your saved lists from the file <b>watchlists-import.json</b>, or start from scratch with “Lists → Add list”.</p><button class="btn primary" id="frImport" type="button">Load my lists from file</button></div>`;
  $("#frImport").onclick = () => $("#importFile").click();
}
function render() {
  if (!S.uid) return;
  const lists = listOrder();
  if (S.cur && !S.lists[S.cur]) S.cur = null;
  renderTabs(); renderFirstRun();
  const total = lists.reduce((a, l) => a + itemsOf(l.id).length, 0), books = S.mode === "books";
  $("#sub").textContent = lists.length ? `${lists.length} list${lists.length > 1 ? "s" : ""} · ${total.toLocaleString()} ${books ? "books" : "titles"}` : (S.loaded.lists ? (books ? "No book lists yet" : "No lists yet") : "Loading your lists…");
  $("#kindSeg").hidden = books;
  $("#scopeSeg").hidden = !S.cur;
  $("#q").placeholder = books ? (S.cur ? "Search this list by title or author" : "Search all book lists") : (S.cur ? "Search this list" : "Search all lists");
  const grid = $("#grid"); grid.innerHTML = "";
  const homeView = !S.cur && !S.q.trim() && !S.genre;
  $("#home").hidden = !homeView;
  if (homeView) { renderHome(); $("#meta").innerHTML = lists.length ? `<span>All lists</span><span>Tap a list to open it</span>` : ""; $("#moreWrap").hidden = true; return; }
  const rows = filtered(), films = rows.filter(([i]) => i.t === "m").length, counts = books ? `<span>${new Set(rows.map(([i]) => i.a).filter(Boolean)).size} authors</span>` : `<span>${films} films · ${rows.length - films} shows</span>`;
  const name = everyScope() ? "Every list" : esc(S.lists[S.cur].name);
  $("#meta").innerHTML = `<span>${name}</span><span>${rows.length.toLocaleString()} shown</span>${counts}<span>${{ list: everyScope() ? "Grouped by list" : (books ? "List order (first published)" : "List order (release date)"), old: "Oldest first", new: "Newest first", az: "Title A–Z" }[S.sort]}</span>${S.genre ? `<span>${esc(S.genre)}</span>` : ""}<button class="btn ghost small" id="selBtn" type="button">${S.sel ? "Done selecting" : "Select"}</button>`;
  $("#selBtn").onclick = () => { S.sel = S.sel ? null : new Map(); render(); renderSelBar(); };
  if (!rows.length) grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><h2>${S.q ? "No matches" : "This list is empty"}</h2><p>${S.q ? `Try another spelling, or use + Add to find it on ${books ? "Open Library" : "TMDB"}.` : "Use + Add to find a title, or move one here from another list."}</p></div>`;
  const frag = document.createDocumentFragment();
  for (const [it, lst] of rows.slice(0, S.shown)) {
    const b = document.createElement("a"); b.className = "card"; b.href = titleHash(it);
    b.appendChild(posterEl(it));
    const upcoming = it.d && it.d > todayISO;
    b.insertAdjacentHTML("beforeend", `<span class="t">${esc(it.n)}</span><span class="y">${it.a ? `${esc(it.a)} · ` : ""}${upcoming ? `<em>Coming ${esc(fmtDate(it.d))}</em>` : esc(it.y || "")}${everyScope() ? ` · ${esc(lst.name)}` : ""}</span>`);
    const sk = `${keyOf(it)}@${lst.id}`;
    if (S.sel) { b.classList.add("selecting"); if (S.sel.has(sk)) b.classList.add("sel"); b.setAttribute("aria-pressed", String(S.sel.has(sk))); }
    b.onclick = e => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return; // let the browser open a new tab
      e.preventDefault();
      if (!S.sel) return openDetail(it, lst.id);
      if (S.sel.has(sk)) { S.sel.delete(sk); b.classList.remove("sel"); } else { S.sel.set(sk, { it, lid: lst.id }); b.classList.add("sel"); }
      b.setAttribute("aria-pressed", String(S.sel.has(sk))); renderSelBar();
    };
    frag.appendChild(b);
  }
  grid.appendChild(frag);
  $("#moreWrap").hidden = rows.length <= S.shown;
}

/* ---------- select many ---------- */
function renderSelBar() {
  let bar = $("#selBar");
  if (!S.sel) { bar?.remove(); return; }
  if (!bar) { bar = document.createElement("div"); bar.id = "selBar"; bar.className = "selbar"; document.body.appendChild(bar); }
  const n = S.sel.size;
  bar.innerHTML = `<div class="wrap selin"><b>${n} selected</b>
    <select id="selTo" aria-label="Move selected to list">${listOptions(S.cur || listOrder()[0]?.id)}</select>
    <button class="btn primary" id="selMove" type="button"${n ? "" : " disabled"}>Move</button>
    <button class="btn danger" id="selRm" type="button"${n ? "" : " disabled"}>Remove</button>
    <button class="btn ghost" id="selX" type="button">Cancel</button></div>`;
  $("#selX").onclick = () => { S.sel = null; render(); renderSelBar(); };
  $("#selMove").onclick = async e => {
    const to = $("#selTo").value, picks = [...S.sel.values()].filter(p => p.lid !== to);
    if (!picks.length) { toast("Those titles are already in that list."); return; }
    e.target.disabled = true;
    try {
      const keys = new Set(picks.map(p => keyOf(p.it)));
      let dest = itemsOf(to).filter(x => !keys.has(keyOf(x)));
      for (const p of picks) dest = insertByDate(dest, p.it);
      await saveList(to, dest);
      for (const lid of new Set(picks.map(p => p.lid))) await saveList(lid, itemsOf(lid).filter(x => !keys.has(keyOf(x))));
      toast(`Moved ${picks.length} to ${S.lists[to].name}`); S.sel = null; render(); renderSelBar();
    } catch (err) { e.target.disabled = false; toast("Couldn’t move them. Check your connection and try again."); }
  };
  $("#selRm").onclick = e => {
    if (e.target.dataset.armed !== "1") { e.target.dataset.armed = "1"; e.target.textContent = `Remove ${n}? Tap again`; return; }
    e.target.disabled = true;
    (async () => {
      try {
        const picks = [...S.sel.values()];
        for (const lid of new Set(picks.map(p => p.lid))) { const keys = new Set(picks.filter(p => p.lid === lid).map(p => keyOf(p.it))); await saveList(lid, itemsOf(lid).filter(x => !keys.has(keyOf(x)))); }
        toast(`Removed ${picks.length}`); S.sel = null; render(); renderSelBar();
      } catch (err) { e.target.disabled = false; toast("Couldn’t remove them. Try again."); }
    })();
  };
}

/* ---------- sheets ---------- */
function openSheet(build, opts = {}) {
  const host = $("#sheetHost");
  host.innerHTML = `<div class="scrim"></div><div class="sheet${opts.wide ? " wide" : ""}" role="dialog" aria-modal="true"><div class="in"></div></div>`;
  const onKey = e => { if (e.key === "Escape") close(); };
  const close = () => { host.innerHTML = ""; document.removeEventListener("keydown", onKey); opts.onClose?.(); };
  document.addEventListener("keydown", onKey);
  host.querySelector(".scrim").onclick = close;
  build(host.querySelector(".in"), close);
  host.querySelector("input,select,button")?.focus({ preventScroll: true });
}
const listOptions = sel => listOrder().map(l => `<option value="${esc(l.id)}"${l.id === sel ? " selected" : ""}>${esc(l.name)}</option>`).join("");

/* ---------- title pages: #/title/m/123 opens a title, so middle-click / ctrl-click opens it in a new tab ---------- */
const titleHash = it => `#/title/${it.t}/${encodeURIComponent(it.i)}`;
function clearHash() { if (location.hash.startsWith("#/title/")) history.replaceState(null, "", location.pathname + location.search); }
function routeFromHash() {
  const m = location.hash.match(/^#\/title\/([mtb])\/(.+)$/); if (!m) return;
  if (!(S.loaded.lists && S.loaded.chunks)) { S.pendingRoute = true; return; }
  S.pendingRoute = false;
  const k = `${m[1]}:${decodeURIComponent(m[2])}`;
  let hit = null; for (const l of allListOrder()) { const it = itemsOf(l.id).find(x => keyOf(x) === k); if (it) { hit = [it, l]; break; } }
  if (hit) { if (isBookList(hit[1]) !== (S.mode === "books")) setMode(isBookList(hit[1]) ? "books" : "watch"); openDetail(hit[0], hit[1].id); } else { clearHash(); toast("That title isn’t in your lists."); }
}
window.addEventListener("hashchange", routeFromHash);

const INFO = new Map();
async function titleInfo(it) {
  const k = keyOf(it); if (INFO.has(k)) return INFO.get(k);
  const d = await tmdb(`/${it.t === "t" ? "tv" : "movie"}/${encodeURIComponent(it.i)}`, { language: "en-US", append_to_response: "videos", include_video_language: "en,ja,null" });
  INFO.set(k, d); return d;
}
function pickTrailer(vids) {
  const rank = v => ({ Trailer: 0, Teaser: 1, Clip: 3, Featurette: 4 }[v.type] ?? 5) + (v.official ? 0 : 0.5) + (v.iso_639_1 === "en" ? 0 : 0.2);
  return (vids || []).filter(v => v.site === "YouTube" && v.key).sort((a, b) => rank(a) - rank(b))[0] || null;
}
/* ---------- choose a book cover: every edition's cover on Open Library, Wikipedia's, or any image link ---------- */
async function setBookCover(it, lid, patch) {
  const items = itemsOf(lid), i = items.findIndex(x => keyOf(x) === keyOf(it)); if (i < 0) throw new Error("gone");
  const next = { ...items[i] }; delete next.c; delete next.cu; Object.assign(next, patch);
  const copy = items.slice(); copy[i] = next; await saveList(lid, copy);
  Object.assign(it, patch); if (!patch.c) delete it.c; if (!patch.cu) delete it.cu;
  COVER_TRIED.add(keyOf(it));
}
// Turn whatever was pasted (Amazon or Barnes & Noble page, an ISBN, or an image link) into cover URLs to try, best first.
function coverCandidates(raw) {
  const u = raw.trim(), out = [];
  const isbn13to10 = e => { if (!/^978\d{10}$/.test(e)) return ""; const b = e.slice(3, 12); let s = 0; for (let i = 0; i < 9; i++) s += (+b[i]) * (10 - i); const c = (11 - s % 11) % 11; return b + (c === 10 ? "X" : c); };
  const addIsbn = n => { n = n.replace(/[^0-9X]/gi, "").toUpperCase(); const i10 = n.length === 13 ? isbn13to10(n) : n.length === 10 ? n : ""; if (i10) out.push(amazonCover(i10)); if (n.length === 10 || n.length === 13) out.push(`https://covers.openlibrary.org/b/isbn/${n}-L.jpg?default=false`); };
  const am = u.match(/amazon\.[a-z.]+\/(?:.*\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if (am) { out.push(amazonCover(am[1])); if (/^\d{9}[\dX]$/i.test(am[1])) addIsbn(am[1]); return { urls: out, kindle: /^B0/i.test(am[1]) }; }
  const bn = u.match(/barnesandnoble\.com\/.*[?&]ean=(\d{13})/i) || u.match(/barnesandnoble\.com\/.*\/(\d{13})(?:[/?#]|$)/i);
  if (bn) { addIsbn(bn[1]); return { urls: out, bn: true }; }
  if (/^[\d\s-]{10,17}[\dX]$/i.test(u)) { addIsbn(u); return { urls: out, isbn: true }; }
  if (/^https:\/\/\S+$/i.test(u)) out.push(u);
  return { urls: out };
}
const amazonCover = id => `https://images-na.ssl-images-amazon.com/images/P/${encodeURIComponent(id.toUpperCase())}.01.L.jpg`;
async function openCoverPicker(el, it, lid) {
  const box = el.querySelector("#cvp"); if (!box) return;
  if (box.dataset.open) { box.innerHTML = ""; delete box.dataset.open; return; }
  box.dataset.open = "1";
  box.innerHTML = `<div class="cvpick"><p class="status" id="cvS">Finding covers from every edition…</p><div class="cvgrid" id="cvG"></div>
    <label class="f" for="cvU">Or paste an Amazon or Barnes &amp; Noble book link, an ISBN, or an image link<div class="row"><input id="cvU" class="search" type="text" placeholder="https://www.amazon.com/dp/… · barnesandnoble.com/… · 978…" autocomplete="off"><button class="btn" id="cvUgo" type="button">Use link</button></div></label>
    <p class="hint" id="cvH">Tip: on any store page you can also right-click the cover → Copy image address and paste that.</p></div>`;
  const grid = box.querySelector("#cvG"), st = box.querySelector("#cvS");
  const pick = async (patch, btn) => {
    grid.querySelectorAll("button").forEach(b => b.disabled = true);
    try {
      await setBookCover(it, lid, patch);
      const dp = el.querySelector("#dp"); dp.innerHTML = ""; dp.appendChild(posterEl(it, true));
      box.innerHTML = ""; delete box.dataset.open; toast("Cover updated");
    } catch (e) { grid.querySelectorAll("button").forEach(b => b.disabled = false); toast("Couldn’t save the cover. Try again."); }
  };
  const add = (src, patch, label) => {
    const b = document.createElement("button"); b.type = "button"; b.className = "cvopt"; b.title = label; b.hidden = true;
    const img = new Image(); img.alt = label; img.loading = "lazy";
    img.onload = () => { if (!badCover(img)) { b.hidden = false; st.textContent = "Tap a cover to use it."; } };
    img.src = src; b.appendChild(img);
    if ((patch.c && patch.c === it.c) || (patch.cu && patch.cu === it.cu)) b.classList.add("cur");
    b.onclick = () => pick(patch, b); grid.appendChild(b);
  };
  box.querySelector("#cvUgo").onclick = async () => {
    const cand = coverCandidates(box.querySelector("#cvU").value), h = box.querySelector("#cvH");
    if (!cand.urls.length) { h.textContent = "Paste an Amazon or Barnes & Noble book page link, an ISBN, or an image link starting with https://"; h.classList.add("warn"); return; }
    h.textContent = "Checking…"; h.classList.remove("warn");
    let u = ""; for (const c of cand.urls) if (await testCover(c)) { u = c; break; }
    if (!u) {
      h.textContent = cand.kindle ? "That’s a Kindle page, and Amazon doesn’t share Kindle covers by link. Use the paperback or hardcover page instead, or right-click the cover → Copy image address and paste that."
        : cand.bn ? "Couldn’t find a cover for that edition’s ISBN. On Barnes & Noble, right-click the cover → Copy image address and paste that instead."
        : "That didn’t load as a book cover. Right-click the cover on the store page → Copy image address, and paste that here.";
      h.classList.add("warn"); return;
    }
    pick({ cu: u });
  };
  const seen = new Set();
  try {
    const ed = isOL(it) ? await fetch(`https://openlibrary.org/works/${encodeURIComponent(it.i)}/editions.json?limit=100`).then(r => r.ok ? r.json() : { entries: [] }) : { entries: [] };
    for (const e of ed.entries || []) for (const c of e.covers || []) if (c > 0 && !seen.has(c)) { seen.add(c); add(`https://covers.openlibrary.org/b/id/${c}-M.jpg`, { c }, e.title || it.n); }
    // Amazon's cover for each edition's ISBN-10, when Amazon has one.
    const isbns = [...new Set((ed.entries || []).flatMap(e => e.isbn_10 || []))].slice(0, 12);
    for (const n of isbns) add(amazonCover(n), { cu: amazonCover(n) }, `Amazon (${n})`);
  } catch (e) {}
  const w = await wikiBook(it).catch(() => null); if (w?.cover) add(w.cover, { cu: w.cover }, "Wikipedia");
  setTimeout(() => { if (!grid.querySelector("button:not([hidden])")) st.textContent = "No other covers found. You can paste an image link instead."; }, 4000);
}

/* ---------- book covers: replace placeholder covers with a real one from another edition, or Wikipedia ---------- */
const badCover = img => img.naturalWidth < 80 || img.naturalWidth > img.naturalHeight * 1.05;
const testCover = url => new Promise(res => { const i = new Image(); i.referrerPolicy = "no-referrer"; i.onload = () => res(!badCover(i)); i.onerror = () => res(false); i.src = url; });
const COVER_TRIED = new Set();
async function fixBookCover(it) {
  const k = keyOf(it), lst = whereIs(it); if (COVER_TRIED.has(k) || !S.uid || !lst) return; COVER_TRIED.add(k);
  let found = null;
  try {
    const ed = isOL(it) ? await fetch(`https://openlibrary.org/works/${encodeURIComponent(it.i)}/editions.json?limit=50`).then(r => r.ok ? r.json() : { entries: [] }) : { entries: [] };
    const ids = [...new Set((ed.entries || []).flatMap(e => e.covers || []).filter(c => c > 0 && c !== it.c))];
    for (const c of ids.slice(0, 12)) if (await testCover(`https://covers.openlibrary.org/b/id/${c}-M.jpg`)) { found = { c }; break; }
  } catch (e) {}
  if (!found) { const w = await wikiBook(it).catch(() => null); if (w?.cover && await testCover(w.cover)) found = { cu: w.cover }; }
  if (!found) return;
  const items = itemsOf(lst.id), i = items.findIndex(x => keyOf(x) === k); if (i < 0) return;
  const next = { ...items[i], ...found }; if (found.c) delete next.cu;
  const copy = items.slice(); copy[i] = next;
  try { await saveList(lst.id, copy); } catch (e) {}
}
// Wikipedia article for a book: used for descriptions Open Library lacks, and as a last-resort cover.
const WIKI = new Map();
async function wikiBook(it) {
  const k = keyOf(it); if (WIKI.has(k)) return WIKI.get(k);
  const p = (async () => {
    const last = (it.a || "").split(" ").pop();
    const u = `https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=5&format=json&origin=*&srsearch=${encodeURIComponent(`${it.n} ${last}`.trim())}`;
    const hits = ((await (await fetch(u)).json()).query?.search || []).map(x => x.title);
    const norm = t => t.toLowerCase().replace(/\s*\(.*\)\s*$/, "").replace(/[^a-z0-9]+/g, " ").trim();
    const want = norm(it.n);
    for (const t of hits.filter(t => norm(t) === want).slice(0, 3)) {
      const sm = await (await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`)).json();
      if (sm.type !== "standard" || !sm.extract) continue;
      if (last && !sm.extract.toLowerCase().includes(last.toLowerCase())) continue;
      return { desc: sm.extract, cover: sm.thumbnail?.source || "", url: sm.content_urls?.desktop?.page || "" };
    }
    return null;
  })();
  WIKI.set(k, p); return p;
}
// Books added by hand (not on Open Library) have ids starting with "M-".
const isOL = it => /^OL\d+W$/.test(it.i);
async function bookInfo(it) {
  const k = keyOf(it); if (INFO.has(k)) return INFO.get(k);
  const w = encodeURIComponent(it.i);
  const [work, rat] = isOL(it) ? await Promise.all([
    fetch(`https://openlibrary.org/works/${w}.json`).then(r => { if (!r.ok) throw new Error("http"); return r.json(); }),
    fetch(`https://openlibrary.org/works/${w}/ratings.json`).then(r => r.ok ? r.json() : {}).catch(() => ({}))
  ]) : [{}, {}];
  let desc = typeof work.description === "string" ? work.description : work.description?.value || "";
  desc = desc.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>\s*<p[^>]*>/gi, "\n\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/\r/g, "").replace(/\(\[source\]\[\d+\]\)|\[source\]\[\d+\]/g, "").split(/\n-{3,}\n/)[0].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/^\[\d+\]:.*$/gm, "").trim();
  // Many Open Library works have no description; try Wikipedia, then Google Books.
  let src = "";
  if (!desc) { const w = await wikiBook(it).catch(() => null); if (w) { desc = w.desc; src = "Wikipedia"; } }
  if (!desc) try {
    const g = new URL("https://www.googleapis.com/books/v1/volumes");
    g.searchParams.set("q", `intitle:${it.n}${it.a ? ` inauthor:${it.a.split(" ").pop()}` : ""}`); g.searchParams.set("maxResults", "5");
    g.searchParams.set("fields", "items(volumeInfo(title,description))");
    const gi = ((await (await fetch(g)).json()).items || []).map(x => x.volumeInfo).filter(v => v.description);
    const best = gi.find(v => v.title?.toLowerCase() === it.n.toLowerCase()) || gi[0];
    if (best) { desc = best.description.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim(); src = "Google Books"; }
  } catch (e) {}
  const d = { src: desc ? (src || "Open Library") : "", desc, subjects: (work.subjects || []).filter(x => x.length < 40 && !/^(nyt:|accessible|protected|in library|large type|open library|reading level)/i.test(x)).slice(0, 8), rating: +rat.summary?.average || 0, count: +rat.summary?.count || 0 };
  INFO.set(k, d); return d;
}
// Book subjects → the same genre names the film side uses, so the genre filter works for books too.
const BOOK_GENRES = [["Fantasy", /fantasy|dragons|magic|wizards/i], ["Sci-Fi", /science fiction|sci-fi|space|dystop|robots/i], ["Horror", /horror|ghost|vampire|zombie|supernatural/i],
  ["Mystery", /mystery|detective/i], ["Thriller", /thriller|suspense|espionage/i], ["Crime", /crime/i], ["Romance", /romance|love stories/i], ["History", /^history|historical/i],
  ["Biography", /biograph|memoir|autobiograph/i], ["Comics", /comic|graphic novel|manga/i], ["Kids", /juvenile|children/i], ["Young Adult", /young adult|teen/i], ["Comedy", /humor|humour|comedy/i],
  ["War", /\bwar\b|military/i], ["Western", /western/i], ["Adventure", /adventure|quests/i], ["Nonfiction", /nonfiction|non-fiction|self-help|science$|psychology|business/i], ["Classics", /classics/i]];
const bookGenres = subj => BOOK_GENRES.filter(([, re]) => (subj || []).some(x => re.test(x))).map(([g]) => g);
const fmtRuntime = m => m ? (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${m} m`) : "";

function openDetail(it, lid) {
  if (location.hash !== titleHash(it)) history.replaceState(null, "", titleHash(it));
  openSheet((el, close) => {
    const book = it.t === "b";
    const tmdb = `https://www.themoviedb.org/${it.t === "t" ? "tv" : "movie"}/${encodeURIComponent(it.i)}`;
    const ol = isOL(it) ? `https://openlibrary.org/works/${encodeURIComponent(it.i)}` : `https://openlibrary.org/search?q=${encodeURIComponent(`${it.n} ${it.a || ""}`.trim())}`, gr = `https://www.goodreads.com/search?q=${encodeURIComponent(`${it.n} ${it.a || ""}`.trim())}`;
    el.innerHTML = `<div class="detail"><div id="dp"></div><div class="facts">
      <h2>${esc(it.n)}</h2>
      <dl class="facts" style="margin:0">
        ${book ? `<div><dt>Author</dt><dd>${esc(it.a || "Unknown")}</dd></div>
        <div><dt>First published</dt><dd>${esc(it.y || "—")}</dd></div>
        ${it.pg ? `<div><dt>Pages</dt><dd>${esc(it.pg)}</dd></div>` : ""}` : `<div><dt>${it.t === "t" ? "First aired" : "Released"}</dt><dd>${esc(fmtDate(it.d))}</dd></div>
        <div><dt>Type</dt><dd>${it.t === "t" ? "TV show" : "Movie"}</dd></div>`}
        <div><dt>List</dt><dd>${esc(S.lists[lid]?.name)}</dd></div>
        <div id="xf" style="display:contents"></div>
      </dl></div></div>
      <div id="about"><p class="status">${book || activeKey() ? "Loading description…" : "Add a TMDB key in Settings to see the description and trailer."}</p></div>
      <div class="row">${book ? `<a class="btn" href="${ol}" target="_blank" rel="noopener">Open Library ↗</a><a class="btn" href="${gr}" target="_blank" rel="noopener">Find on Goodreads ↗</a><button class="btn" id="cvBtn" type="button">Change cover</button>` : `<a class="btn" href="${tmdb}" target="_blank" rel="noopener">Open on TMDB ↗</a>`}</div>
      <div id="cvp"></div>
      <div class="actbar" id="actbar">
        <div class="row" id="actRow">
          <label class="mvlabel" for="mv">Move to<select id="mv">${listOptions(lid)}</select></label>
          <button class="btn primary" id="mvGo" type="button">Move</button>
          <button class="btn danger" id="rm" type="button">Remove</button>
          <button class="btn ghost" id="cl" type="button">Close</button>
        </div>
        <div class="row confirmrow" id="cf" hidden></div>
      </div>`;
    el.querySelector("#dp").appendChild(posterEl(it, true));
    if (book) el.querySelector("#cvBtn").onclick = () => openCoverPicker(el, it, lid);
    el.querySelector("#cl").onclick = close;
    if (book) bookInfo(it).then(d => {
      const about = el.querySelector("#about"); if (!about) return;
      el.querySelector("#xf").innerHTML = [d.subjects.length && `<div><dt>Subjects</dt><dd>${esc(d.subjects.join(", "))}</dd></div>`, d.rating && `<div><dt>Rating</dt><dd>${d.rating.toFixed(1)} / 5 <span class="muted">(${d.count.toLocaleString()} Open Library ratings)</span></dd></div>`].filter(Boolean).join("");
      about.innerHTML = d.desc ? d.desc.split(/\n{2,}/).map(p => `<p class="overview">${esc(p)}</p>`).join("") + `<p class="hint">Description from ${esc(d.src)}.</p>` : `<p class="overview">No description found for this book yet.</p>`;
    }).catch(() => { const a = el.querySelector("#about"); if (a) a.innerHTML = `<p class="status">Couldn’t load the description. Check your connection.</p>`; });
    else if (activeKey()) titleInfo(it).then(d => {
      const about = el.querySelector("#about"); if (!about) return;
      const g = (d.genres || []).map(x => x.name).join(", ");
      const len = it.t === "t" ? [d.number_of_seasons && `${d.number_of_seasons} season${d.number_of_seasons > 1 ? "s" : ""}`, d.number_of_episodes && `${d.number_of_episodes} episodes`].filter(Boolean).join(" · ") : fmtRuntime(d.runtime);
      el.querySelector("#xf").innerHTML = [len && `<div><dt>${it.t === "t" ? "Length" : "Runtime"}</dt><dd>${esc(len)}</dd></div>`, g && `<div><dt>Genres</dt><dd>${esc(g)}</dd></div>`, d.vote_count ? `<div><dt>Rating</dt><dd>${(+d.vote_average).toFixed(1)} / 10 <span class="muted">(${(+d.vote_count).toLocaleString()} votes)</span></dd></div>` : ""].filter(Boolean).join("");
      const tr = pickTrailer(d.videos?.results);
      about.innerHTML = `${d.tagline ? `<p class="tagline">${esc(d.tagline)}</p>` : ""}<p class="overview">${esc(d.overview || "TMDB has no description for this title yet.")}</p>
        ${tr ? `<div class="trailer" id="tv"><button class="play" type="button" aria-label="Play trailer: ${esc(tr.name)}"><img alt="" src="https://i.ytimg.com/vi/${esc(tr.key)}/hqdefault.jpg"><span>▶ Play ${esc(tr.type === "Trailer" ? "trailer" : tr.type.toLowerCase())}</span></button></div>
        <a class="hint" href="https://www.youtube.com/watch?v=${esc(tr.key)}" target="_blank" rel="noopener">Watch on YouTube ↗</a>` : `<p class="hint">No trailer on TMDB for this one.</p>`}`;
      about.querySelector(".play")?.addEventListener("click", () => {
        about.querySelector("#tv").innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(tr.key)}?autoplay=1&rel=0&playsinline=1" title="${esc(tr.name)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
      });
    }).catch(e => { const a = el.querySelector("#about"); if (a) a.innerHTML = `<p class="status">${e.message === "badkey" ? "TMDB didn’t accept the key, so the description can’t load." : "Couldn’t load the description. Check your connection."}</p>`; });
    el.querySelector("#mvGo").onclick = async e => {
      const to = el.querySelector("#mv").value; if (to === lid) { close(); return; }
      e.target.disabled = true;
      try {
        await saveList(to, insertByDate(itemsOf(to).filter(x => keyOf(x) !== keyOf(it)), it));
        await saveList(lid, itemsOf(lid).filter(x => keyOf(x) !== keyOf(it)));
        close(); toast(`Moved to ${S.lists[to].name}`);
      } catch (err) { e.target.disabled = false; toast("Couldn’t move it. Check your connection and try again."); }
    };
    el.querySelector("#rm").onclick = () => {
      const actionRow = el.querySelector("#actRow"), confirmRow = el.querySelector("#cf");
      confirmRow.innerHTML = `<span class="confirmtext">Remove <b>${esc(it.n)}</b> from ${esc(S.lists[lid].name)}?</span><button class="btn danger solid" id="rmYes" type="button">Yes, remove</button><button class="btn ghost" id="rmNo" type="button">Keep it</button>`;
      actionRow.hidden = true; confirmRow.hidden = false; el.querySelector("#rmNo").focus();
      el.querySelector("#rmNo").onclick = () => { confirmRow.hidden = true; confirmRow.innerHTML = ""; actionRow.hidden = false; el.querySelector("#rm").focus(); };
      el.querySelector("#rmYes").onclick = async e => {
        e.target.disabled = true;
        try { await saveList(lid, itemsOf(lid).filter(x => keyOf(x) !== keyOf(it))); close(); toast("Removed"); }
        catch (err) { e.target.disabled = false; toast("Couldn’t remove it. Try again."); }
      };
    };
  }, { wide: true, onClose: clearHash });
}

/* ---------- TMDB search ---------- */
// Your own key wins; otherwise use a key someone has shared with everyone on this app.
function activeKey() { return (S.tmdbKey || "").trim() || (S.shared.find(x => x.uid !== S.uid) || S.shared[0] || {}).key || ""; }
function keySource() { if ((S.tmdbKey || "").trim()) return "your own key"; const s = S.shared.find(x => x.uid !== S.uid); return s ? `a key shared by ${s.name}` : ""; }
async function tmdb(path, params = {}, keyOverride) {
  const k = (keyOverride ?? activeKey()).trim(); const bearer = k.length > 60;
  const u = new URL("https://api.themoviedb.org/3" + path);
  for (const [a, b] of Object.entries(params)) u.searchParams.set(a, b);
  if (!bearer) u.searchParams.set("api_key", k);
  const r = await fetch(u, { headers: bearer ? { Authorization: "Bearer " + k, accept: "application/json" } : { accept: "application/json" } });
  if (r.status === 401) throw new Error("badkey");
  if (!r.ok) throw new Error("http");
  return r.json();
}
function openAddBook() {
  if (!listOrder().length) { toast("Start a book list first."); return; }
  openSheet((el, close) => {
    el.innerHTML = `<h2>Add a book</h2>
      <div class="row"><input class="search" id="aQ" type="search" placeholder="Title or author, e.g. Dune Herbert" autocomplete="off" aria-label="Search Open Library"><button class="btn primary" id="aGo" type="button">Search</button></div>
      <label class="f" for="aL">Add to list<select id="aL">${listOptions(S.cur || listOrder()[0]?.id)}</select></label>
      <p class="status" id="aS">Searches Open Library. Tap a book to add it in first-published order.</p>
      <div class="results" id="aR"></div>
      <details class="manual" id="mB"><summary>Can’t find it? Add it yourself</summary>
        <div class="manualin">
          <label class="f" for="mT">Title<input id="mT" type="text" autocomplete="off"></label>
          <div class="two"><label class="f" for="mA">Author<input id="mA" type="text" autocomplete="off"></label><label class="f" for="mY">Year first published<input id="mY" type="text" inputmode="numeric" maxlength="4" autocomplete="off"></label></div>
          <label class="f" for="mC">Cover (optional): Amazon or Barnes &amp; Noble link, ISBN, or image link<input id="mC" type="text" placeholder="https://www.amazon.com/dp/… or 978…" autocomplete="off"></label>
          <div class="row"><button class="btn primary" id="mGo" type="button">Add book</button><span class="status" id="mS"></span></div>
        </div></details>
      <div class="row"><button class="btn ghost" id="aX" type="button">Done</button></div>`;
    el.querySelector("#aX").onclick = close;
    el.querySelector("#mGo").onclick = async e => {
      const t = el.querySelector("#mT").value.trim(), a = el.querySelector("#mA").value.trim(), y = el.querySelector("#mY").value.trim();
      const cRaw = el.querySelector("#mC").value.trim(); const ms = el.querySelector("#mS");
      if (!t) { ms.textContent = "Add a title."; return; }
      if (y && !/^\d{4}$/.test(y)) { ms.textContent = "Year should be 4 digits."; return; }
      const cand = cRaw ? coverCandidates(cRaw) : { urls: [] };
      if (cRaw && !cand.urls.length) { ms.textContent = "For the cover, paste a store page link, an ISBN, or an image link starting with https://"; return; }
      const c = cRaw;
      const lid = el.querySelector("#aL").value; if (!lid) { ms.textContent = "Start a book list first."; return; }
      const it = { i: `M-${Date.now().toString(36)}`, t: "b", n: t, a, y: y ? +y : "", d: y || "" };
      if (c) { ms.textContent = "Checking the cover…"; for (const u of cand.urls) if (await testCover(u)) { it.cu = u; break; } }
      e.target.disabled = true;
      try { await saveList(lid, insertByDate(itemsOf(lid), it)); toast(`Added ${t} to ${S.lists[lid].name}`); ["#mT", "#mA", "#mY", "#mC"].forEach(s => el.querySelector(s).value = ""); ms.textContent = it.cu || !c ? "Added." : "Added, but that cover link didn’t load as an image."; }
      catch (err) { ms.textContent = "Couldn’t add it. Try again."; }
      e.target.disabled = false;
    };
    const run = async () => {
      const q = el.querySelector("#aQ").value.trim(); if (!q) return;
      el.querySelector("#mT").value ||= q;
      const st = el.querySelector("#aS"), box = el.querySelector("#aR");
      st.textContent = "Searching…"; box.innerHTML = "";
      try {
        const u = new URL("https://openlibrary.org/search.json");
        u.searchParams.set("q", q); u.searchParams.set("limit", "25");
        u.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,number_of_pages_median,subject,edition_count");
        const r = await fetch(u); if (!r.ok) throw new Error("http");
        const res = ((await r.json()).docs || []).filter(d => d.key && d.title);
        st.textContent = res.length ? `${res.length} results` : "No matches on Open Library. Try fewer words or the author’s last name, or add it yourself below.";
        if (res.length < 3) el.querySelector("#mB").open = true;
        for (const d of res) {
          const it = { i: d.key.replace("/works/", ""), t: "b", n: d.title, a: (d.author_name || [])[0] || "", y: d.first_publish_year || "", d: d.first_publish_year ? String(d.first_publish_year) : "" };
          if (d.cover_i) it.c = d.cover_i; if (d.number_of_pages_median) it.pg = d.number_of_pages_median;
          const g = bookGenres(d.subject); if (g.length) it.g = g;
          const where = whereIs(it);
          const b = document.createElement("button"); b.type = "button"; b.className = "res" + (where ? " in" : "");
          b.appendChild(posterEl(it, true));
          b.insertAdjacentHTML("beforeend", `<span><b>${esc(it.n)}</b><small>${esc(it.a || "Unknown author")} · ${esc(it.y || "—")}${where ? ` · already in ${esc(where.name)}` : ""}</small><span class="ov">${d.edition_count ? `${d.edition_count} edition${d.edition_count > 1 ? "s" : ""}` : ""}${g.length ? ` · ${esc(g.join(", "))}` : ""}</span></span><span class="btn">${where ? "Added" : "Add"}</span>`);
          b.onclick = async () => {
            if (whereIs(it)) { toast(`Already in ${whereIs(it).name}`); return; }
            const lid = el.querySelector("#aL").value; if (!lid) { toast("Start a book list first."); return; }
            b.disabled = true;
            try { await saveList(lid, insertByDate(itemsOf(lid), it)); b.classList.add("in"); b.querySelector(".btn").textContent = "Added"; toast(`Added to ${S.lists[lid].name}`); fillGenres(); }
            catch (e) { b.disabled = false; toast("Couldn’t add it. Try again."); }
          };
          box.appendChild(b);
        }
      } catch (e) { st.textContent = "Couldn’t reach Open Library. Check your connection and try again."; }
    };
    el.querySelector("#aGo").onclick = run;
    el.querySelector("#aQ").addEventListener("keydown", e => { if (e.key === "Enter") run(); });
  });
}
function openAdd() {
  if (S.mode === "books") return openAddBook();
  if (!activeKey()) { openSettings("To search TMDB, add a TMDB key here, or ask someone who uses this app to share theirs."); return; }
  openSheet((el, close) => {
    el.innerHTML = `<h2>Add a title</h2>
      <div class="row"><input class="search" id="aQ" type="search" placeholder="Search TMDB, e.g. Ultraman Leo" autocomplete="off" aria-label="Search TMDB"><button class="btn primary" id="aGo" type="button">Search</button></div>
      <label class="f" for="aL">Add to list<select id="aL">${listOptions(S.cur || listOrder()[0]?.id)}</select></label>
      <p class="status" id="aS">Results show movies and shows. Tap one to add it in release-date order.</p>
      <div class="results" id="aR"></div>
      <div class="row"><button class="btn ghost" id="aX" type="button">Done</button></div>`;
    el.querySelector("#aX").onclick = close;
    const run = async () => {
      const q = el.querySelector("#aQ").value.trim(); if (!q) return;
      const st = el.querySelector("#aS"), box = el.querySelector("#aR");
      st.textContent = "Searching…"; box.innerHTML = "";
      try {
        const data = await tmdb("/search/multi", { query: q, include_adult: "false", language: "en-US", page: "1" });
        const res = (data.results || []).filter(r => r.media_type === "movie" || r.media_type === "tv");
        st.textContent = res.length ? `${res.length} results` : "No matches on TMDB. Try a different spelling or add the year.";
        for (const r of res) {
          const it = { i: String(r.id), t: r.media_type === "tv" ? "t" : "m", n: r.title || r.name || "Untitled", d: r.release_date || r.first_air_date || "", p: r.poster_path || "" };
          const g = genresFromIds(r.genre_ids); if (g.length) it.g = g;
          it.y = it.d ? +it.d.slice(0, 4) : "";
          const where = whereIs(it);
          const b = document.createElement("button"); b.type = "button"; b.className = "res" + (where ? " in" : "");
          b.appendChild(posterEl(it, true));
          b.insertAdjacentHTML("beforeend", `<span><b>${esc(it.n)}</b><small>${it.t === "t" ? "Show" : "Movie"} · ${esc(fmtDate(it.d))}${where ? ` · already in ${esc(where.name)}` : ""}</small><span class="ov">${esc(r.overview || "")}</span></span><span class="btn">${where ? "Added" : "Add"}</span>`);
          b.onclick = async () => {
            if (whereIs(it)) { toast(`Already in ${whereIs(it).name}`); return; }
            const lid = el.querySelector("#aL").value; if (!lid) { toast("Make a list first (Lists → Add list)."); return; }
            b.disabled = true;
            try { await saveList(lid, insertByDate(itemsOf(lid), it)); b.classList.add("in"); b.querySelector(".btn").textContent = "Added"; toast(`Added to ${S.lists[lid].name}`); }
            catch (e) { b.disabled = false; toast("Couldn’t add it. Try again."); }
          };
          box.appendChild(b);
        }
      } catch (e) {
        st.textContent = e.message === "badkey" ? "TMDB didn’t accept your key. Check it in Settings." : "Couldn’t reach TMDB. Check your connection and try again.";
      }
    };
    el.querySelector("#aGo").onclick = run;
    el.querySelector("#aQ").addEventListener("keydown", e => { if (e.key === "Enter") run(); });
  });
}

/* ---------- settings, import, export ---------- */
function openSettings(msg) {
  openSheet((el, close) => {
    const mine = S.shared.find(x => x.uid === S.uid);
    const src = keySource();
    el.innerHTML = `<h2>Settings</h2>
      ${msg ? `<p class="hint">${esc(msg)}</p>` : ""}
      <p class="status">${src ? `TMDB search is using ${esc(src)}.` : "TMDB search is off until a key is added or shared."}</p>
      <label class="f" for="tk">Your TMDB API key (optional if someone shares theirs)<input id="tk" type="text" autocomplete="off" spellcheck="false" value="${esc(S.tmdbKey)}" placeholder="Paste from themoviedb.org → Settings → API"></label>
      <label class="row" for="shareKey" style="font-size:14px;gap:10px"><input id="shareKey" type="checkbox"${mine ? " checked" : ""}> Share my key with everyone who signs in to this app</label>
      <p class="hint">Shared keys let other people search TMDB without getting their own key. People can't see your lists, only use the key for searches.</p>
      <div class="row"><button class="btn primary" id="tkSave" type="button">Save</button><span class="status" id="tkS"></span></div>
      <hr style="border:0;border-top:1px solid var(--line);width:100%">
      <div class="row"><button class="btn" id="exp" type="button">Download a backup</button><button class="btn" id="imp" type="button">Load lists from a file</button></div>
      <p class="hint">Loading a file replaces lists with the same name and adds the rest. Signed in as ${esc(auth.currentUser?.email || "")}.</p>
      <div class="row"><button class="btn danger" id="out" type="button">Sign out</button><button class="btn ghost" id="sX" type="button">Close</button></div>`;
    el.querySelector("#sX").onclick = close;
    el.querySelector("#tkSave").onclick = async () => {
      const v = el.querySelector("#tk").value.trim(), share = el.querySelector("#shareKey").checked, st = el.querySelector("#tkS");
      if (share && !v) { st.textContent = "Add your key above to share it."; return; }
      st.textContent = "Saving…";
      try {
        await setDoc(userDoc("settings", "main"), { tmdbKey: v }, { merge: true }); S.tmdbKey = v;
        const ref = doc(db, "sharedKeys", S.uid);
        if (share) await setDoc(ref, { key: v, name: (auth.currentUser?.displayName || "").split(" ")[0] || "a friend", at: mine?.at || new Date().toISOString() });
        else if (mine) await deleteDoc(ref);
      } catch (e) { st.textContent = "Couldn’t save. Check your connection and try again."; return; }
      if (!v) { st.textContent = keySource() ? `Saved. Searching with ${keySource()}.` : "Saved."; return; }
      try { await tmdb("/configuration", {}, v); st.textContent = share ? "Saved and shared. TMDB accepted the key." : "Saved. TMDB accepted the key."; }
      catch (e) { st.textContent = e.message === "badkey" ? "Saved, but TMDB rejected this key. Double-check it." : "Saved. Couldn’t test it right now."; }
    };
    el.querySelector("#exp").onclick = exportBackup;
    el.querySelector("#imp").onclick = () => $("#importFile").click();
    el.querySelector("#out").onclick = async () => { close(); await signOut(auth); };
  });
}
function exportBackup() {
  const data = { format: "watchlists.v1", exportedAt: new Date().toISOString(), lists: allListOrder().map(l => ({ id: l.id, name: l.name, pos: l.pos, ...(l.type ? { type: l.type } : {}), items: itemsOf(l.id) })) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  const a = document.createElement("a"); a.href = url; a.download = `watchlists-backup-${todayISO}.json`; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
$("#importFile").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.format !== "watchlists.v1" || !Array.isArray(data.lists)) throw new Error("format");
    const byName = Object.fromEntries(allListOrder().map(l => [l.name.toLowerCase(), l.id]));
    let pos = Math.max(-1, ...allListOrder().map(l => l.pos ?? 0)); const fresh = !allListOrder().length;
    let ops = [];
    const incoming = new Set(data.lists.flatMap(l => (l.items || []).map(keyOf)));
    const targetNames = new Set(data.lists.map(l => l.name.toLowerCase()));
    let moved = 0;
    for (const l of allListOrder()) {
      if (targetNames.has(l.name.toLowerCase())) continue;
      const items = itemsOf(l.id), keep = items.filter(it => !incoming.has(keyOf(it)));
      if (keep.length === items.length) continue;
      moved += items.length - keep.length;
      for (const [id, c] of Object.entries(S.chunks)) if (c.list === l.id) ops.push(["del", userDoc("chunks", id)]);
      for (let k = 0; k * CHUNK < Math.max(1, keep.length); k++) ops.push(["set", userDoc("chunks", `${l.id}~${k}`), { list: l.id, k, items: keep.slice(k * CHUNK, (k + 1) * CHUNK) }]);
    }
    for (const l of data.lists) {
      const lid = byName[l.name.toLowerCase()] || (S.lists[l.id || slug(l.name)] ? `${slug(l.name)}-${Date.now() % 10000}` : (l.id || slug(l.name)));
      if (!byName[l.name.toLowerCase()]) ops.push(["set", userDoc("lists", lid), { name: l.name, pos: fresh ? (l.pos ?? ++pos) : ++pos, ...(l.type === "books" ? { type: "books" } : {}) }]);
      for (const [id, c] of Object.entries(S.chunks)) if (c.list === lid) ops.push(["del", userDoc("chunks", id)]);
      const items = l.items || [];
      for (let k = 0; k * CHUNK < Math.max(1, items.length); k++) ops.push(["set", userDoc("chunks", `${lid}~${k}`), { list: lid, k, items: items.slice(k * CHUNK, (k + 1) * CHUNK) }]);
    }
    for (let i = 0; i < ops.length; i += 400) {
      const b = writeBatch(db);
      for (const [op, ref, val] of ops.slice(i, i + 400)) op === "set" ? b.set(ref, val) : b.delete(ref);
      await b.commit();
    }
    toast(`Loaded ${data.lists.length} list${data.lists.length > 1 ? "s" : ""}${moved ? ` · moved ${moved} title${moved > 1 ? "s" : ""} from other lists` : ""}`);
  } catch (err) { toast(err.message === "format" ? "That file isn’t a Watch Lists file." : "Couldn’t load that file. Try again."); }
});

async function newList(n) {
  let lid = slug(n), k = 2; while (S.lists[lid]) lid = `${slug(n)}-${k++}`;
  await setDoc(userDoc("lists", lid), { name: n, pos: Math.max(0, ...allListOrder().map(l => l.pos ?? 0)) + 1, ...(S.mode === "books" ? { type: "books" } : {}) });
  return lid;
}
function openManage() {
  openSheet((el, close) => {
    const draw = () => {
      const ls = listOrder();
      el.innerHTML = `<h2>Your ${S.mode === "books" ? "book " : ""}lists</h2><p class="hint">Rename, reorder or add lists. A list can be deleted once it’s empty.</p>
      <div>${ls.map((l, i) => `<div class="listrow"><input id="ln-${esc(l.id)}" value="${esc(l.name)}" aria-label="List name"><span class="n">${itemsOf(l.id).length}</span>
        <button class="btn ghost" data-up="${i}" type="button" aria-label="Move up"${i ? "" : " disabled"}>↑</button>
        <button class="btn ghost" data-dn="${i}" type="button" aria-label="Move down"${i < ls.length - 1 ? "" : " disabled"}>↓</button>
        <button class="btn ghost danger" data-rm="${esc(l.id)}" type="button" aria-label="Delete list"${itemsOf(l.id).length ? " disabled" : ""}>✕</button></div>`).join("")}</div>
      <div class="row"><input id="newName" class="search" placeholder="New list name" aria-label="New list name"><button class="btn" id="newGo" type="button">Add list</button></div>
      <div class="row"><button class="btn primary" id="saveNames" type="button">Save names</button><button class="btn ghost" id="mX" type="button">Close</button><span class="status" id="mS"></span></div>`;
      el.querySelector("#mX").onclick = close;
      const swap = async (a, b) => { const w = writeBatch(db); w.update(userDoc("lists", ls[a].id), { pos: ls[b].pos ?? b }); w.update(userDoc("lists", ls[b].id), { pos: ls[a].pos ?? a }); try { await w.commit(); } catch (e) { toast("Couldn’t reorder. Try again."); } draw(); };
      el.querySelectorAll("[data-up]").forEach(b => b.onclick = () => swap(+b.dataset.up, +b.dataset.up - 1));
      el.querySelectorAll("[data-dn]").forEach(b => b.onclick = () => swap(+b.dataset.dn, +b.dataset.dn + 1));
      el.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => {
        const w = writeBatch(db); w.delete(userDoc("lists", b.dataset.rm));
        for (const [id, c] of Object.entries(S.chunks)) if (c.list === b.dataset.rm) w.delete(userDoc("chunks", id));
        try { await w.commit(); toast("List deleted"); } catch (e) { toast("Couldn’t delete. Try again."); } draw();
      });
      el.querySelector("#newGo").onclick = async () => {
        const n = el.querySelector("#newName").value.trim(); if (!n) return;
        try { await newList(n); toast(`Added ${n}`); draw(); }
        catch (e) { toast("Couldn’t add the list. Try again."); }
      };
      el.querySelector("#saveNames").onclick = async () => {
        let c = 0;
        for (const l of ls) { const v = el.querySelector(`#ln-${CSS.escape(l.id)}`).value.trim(); if (v && v !== l.name) { try { await updateDoc(userDoc("lists", l.id), { name: v }); c++; } catch (e) {} } }
        el.querySelector("#mS").textContent = c ? `Saved ${c} name${c > 1 ? "s" : ""}` : "No changes";
      };
    };
    draw();
  });
}

/* ---------- keyboard-aware sheets (iPhone) ---------- */
if (window.visualViewport) {
  const vv = window.visualViewport;
  const sync = () => { document.documentElement.style.setProperty("--vvh", `${vv.height}px`); document.documentElement.style.setProperty("--vvtop", `${vv.offsetTop}px`); };
  vv.addEventListener("resize", sync); vv.addEventListener("scroll", sync); sync();
}
document.addEventListener("focusin", e => { if (e.target.matches("input[type=search], input[type=text]")) setTimeout(() => e.target.scrollIntoView({ block: "nearest" }), 250); });

/* ---------- Watch Lists / Book Lists switch ---------- */
function setMode(m) {
  S.mode = m === "books" ? "books" : "watch"; pref("wl-mode", S.mode);
  document.querySelectorAll("#modeSeg button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.mode === S.mode)));
  document.documentElement.dataset.mode = S.mode;
  document.title = S.mode === "books" ? "Book Lists" : "Watch Lists";
  S.cur = null; S.q = ""; $("#q").value = ""; S.genre = ""; S.sel = null; S.shown = PAGE;
  renderSelBar(); fillGenres(); render(); window.scrollTo({ top: 0 });
}
// Tapping either title always lands on that side's "All lists" view, even when it's already the current side.
document.querySelectorAll("#modeSeg button").forEach(b => b.onclick = () => { clearHash(); $("#sheetHost").innerHTML = ""; setMode(b.dataset.mode); });

/* ---------- controls ---------- */
let qT; $("#q").addEventListener("input", e => { clearTimeout(qT); qT = setTimeout(() => { S.q = e.target.value; S.shown = PAGE; render(); }, 150); });
const seg = (ids, key, vals) => ids.forEach((id, i) => $(id).onclick = () => { S[key] = vals[i]; ids.forEach((x, j) => $(x).setAttribute("aria-pressed", String(i === j))); S.shown = PAGE; render(); });
seg(["#fAll", "#fMovie", "#fTv"], "kind", ["all", "movie", "tv"]);
seg(["#sList", "#sEvery"], "scope", ["list", "every"]);
S.sort = pref("wl-sort") || "list"; $("#sort").value = S.sort;
// Card size: the slider sets the smallest width a poster can be; the grid fills the screen with as many as fit.
function applyCardSize(px) { document.documentElement.style.setProperty("--card", `${px}px`); }
{
  const sizeSlider = $("#size"), saved = +pref("wl-size");
  const startSize = saved >= 80 && saved <= 300 ? saved : (window.innerWidth < 700 ? 110 : 150);
  sizeSlider.value = startSize; applyCardSize(startSize);
  sizeSlider.oninput = e => applyCardSize(e.target.value);
  sizeSlider.onchange = e => pref("wl-size", e.target.value);
}
$("#sort").onchange = e => { S.sort = e.target.value; pref("wl-sort", S.sort); S.shown = PAGE; render(); };
$("#genre").onchange = e => { S.genre = e.target.value; S.shown = PAGE; render(); };
$("#moreBtn").onclick = () => { S.shown += PAGE * 2; render(); };
$("#addBtn").onclick = () => openAdd();
$("#manageBtn").onclick = openManage;
$("#settingsBtn").onclick = () => openSettings();
setMode(pref("wl-mode") || "watch");
