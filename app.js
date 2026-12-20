import { initializeApp } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, updateProfile,
} from "https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js";
import {
  getFirestore, doc, collection, onSnapshot, setDoc, updateDoc, getDoc, writeBatch,
  arrayUnion, deleteField, serverTimestamp, Timestamp, query, where, orderBy, limit, getDocs, deleteDoc,
} from "https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const root = document.getElementById("app");
const HEART = `<svg class="heart" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

if (firebaseConfig.apiKey.startsWith("PASTE")) {
  root.innerHTML = `<div class="screen center"><h1>Almost there</h1><p>Open <b>web/firebase-config.js</b> and paste your Firebase web app settings, then redeploy.</p></div>`;
  throw new Error("Firebase config not set");
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const state = {
  ready: false, user: null, userDoc: null, couple: null, items: [], now: Date.now(),
  busy: false, error: "", signup: false, name: "", email: "", password: "", code: "",
  shareTexts: (() => { try { return localStorage.getItem("shareTexts") === "1"; } catch { return false; } })(),
  copied: "",
  panel: null, s1: "", s2: "", // secret-code panel: "always" | "setSecret" | "changeSecret"
};
const unsub = { user: null, couple: null, items: null };
let watchedCouple = null;
let watchedItemsFor = null;

// ---------- helpers ----------
const consentOf = (c, uid) => {
  const x = c?.consent?.[uid];
  return x ? { expires: x.expiresAt?.toMillis?.() ?? 0, apps: x.apps || [], always: x.permanent === true } : null;
};
const isActive = (c, uid) => (consentOf(c, uid)?.expires ?? 0) > state.now;
const bothAgreed = (c) => !!c && c.members?.length === 2 && c.members.every((u) => isActive(c, u));
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const FOREVER = Date.UTC(2100, 0, 1);
const TEXTS_APP = "ios.messages";
const myApps = () => (state.shareTexts ? [TEXTS_APP] : []);
// iPhone texts arrive base64-encoded from the Shortcut, so quotes and line breaks are safe.
const decodeText = (s) => {
  if (typeof s !== "string" || !s.startsWith("b64:")) return s;
  try { return new TextDecoder().decode(Uint8Array.from(atob(s.slice(4).replace(/\s/g, "")), (ch) => ch.charCodeAt(0))); }
  catch { return s; }
};
const MIN_CODE = 4;
const cleanCode = (c) => String(c || "").toLowerCase().replace(/\s+/g, "");
// Same scrambling as the Android app, so one code works on both phones.
async function hashCode(coupleId, code) {
  const data = new TextEncoder().encode(`together|${coupleId}|${cleanCode(code)}`);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const nextMidnight = () => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime(); };
const palette = ["#ff5c8a", "#7b5cff", "#00a3ff", "#ff9f1c", "#00b8a9", "#e056fd"];
const colorKey = (i) => (/whatsapp/i.test(i.appLabel || "") ? "com.whatsapp" : i.app);
const appColor = (pkg = "") => pkg.startsWith("com.whatsapp") ? "#25d366" : pkg.includes("messaging") ? "#1a73e8"
  : palette[[...pkg].reduce((a, c) => a + c.charCodeAt(0), 0) % palette.length];
const friendly = (e) => {
  const c = e?.code || "";
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found")) return "Wrong email or password.";
  if (c.includes("email-already-in-use")) return "That email already has an account. Try signing in.";
  if (c.includes("weak-password")) return "Use a password with at least 6 characters.";
  if (c.includes("invalid-email")) return "That email doesn't look right.";
  if (c.includes("network")) return "No connection. Check your internet.";
  if (c.includes("permission-denied")) return "Not allowed. Check the code, or try again.";
  return e?.message || "Something went wrong.";
};
const newCode = () => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const r = crypto.getRandomValues(new Uint32Array(6));
  return [...r].map((n) => alphabet[n % alphabet.length]).join("");
};

// ---------- data wiring ----------
function stopAll() {
  Object.keys(unsub).forEach((k) => { unsub[k]?.(); unsub[k] = null; });
  watchedCouple = null; watchedItemsFor = null;
}

onAuthStateChanged(auth, (u) => {
  stopAll();
  Object.assign(state, { user: u, userDoc: null, couple: null, items: [], ready: true, error: "", busy: false });
  if (u) {
    unsub.user = onSnapshot(doc(db, "users", u.uid), (snap) => {
      const d = snap.exists() ? snap.data() : {};
      state.userDoc = { name: d.name || u.displayName || "", coupleId: d.coupleId || null };
      watchCouple(state.userDoc.coupleId);
      render();
    }, (e) => fail(e));
  }
  render();
});

function watchCouple(id) {
  if (id === watchedCouple) return;
  unsub.couple?.(); unsub.couple = null;
  unsub.items?.(); unsub.items = null; watchedItemsFor = null;
  watchedCouple = id; state.couple = null; state.items = [];
  if (!id) return;
  unsub.couple = onSnapshot(doc(db, "couples", id), (snap) => {
    if (!snap.exists()) {
      if (snap.metadata.fromCache) return;
      // Partner ended the pairing: clear our pointer.
      state.couple = null;
      updateDoc(doc(db, "users", state.user.uid), { coupleId: deleteField() }).catch(() => {});
    } else {
      state.couple = { id: snap.id, ...snap.data() };
    }
    syncItems(); render();
  }, (e) => fail(e));
}

// The feed is only subscribed while BOTH partners have an active agreement.
function syncItems() {
  const c = state.couple;
  const target = c && state.user && bothAgreed(c) ? c.id : null;
  if (target === watchedItemsFor) return;
  unsub.items?.(); unsub.items = null; watchedItemsFor = target; state.items = [];
  if (!target) return;
  const since = Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000);
  const q = query(collection(db, "couples", target, "items"), where("postedAt", ">", since), orderBy("postedAt", "desc"), limit(300));
  unsub.items = onSnapshot(q, (snap) => {
    state.items = snap.docs.map((d) => {
      const x = d.data();
      return { id: d.id, ...x, title: decodeText(x.title), text: decodeText(x.text), postedAt: x.postedAt?.toMillis?.() ?? 0 };
    });
    cleanupOld(target);
    render();
  }, () => { state.items = []; render(); });
}

// My own shared texts older than a day are deleted, so nothing piles up.
let lastCleanup = 0;
async function cleanupOld(cid) {
  if (Date.now() - lastCleanup < 3600_000) return;
  lastCleanup = Date.now();
  try {
    const cutoff = Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000);
    const old = await getDocs(query(collection(db, "couples", cid, "items"), where("postedAt", "<", cutoff), limit(200)));
    await Promise.all(old.docs.filter((d) => d.data().fromUid === state.user?.uid).map((d) => deleteDoc(d.ref)));
  } catch {}
}

function tick() { state.now = Date.now(); syncItems(); if (screen() === "home" && !state.panel) render(); }
setInterval(tick, 15000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });

function fail(e) { state.error = friendly(e); state.busy = false; render(); }
async function act(fn) {
  state.busy = true; state.error = ""; render();
  try { await fn(); } catch (e) { state.error = friendly(e); }
  state.busy = false; render();
}

// ---------- actions ----------
const actions = {
  toggleMode() { state.signup = !state.signup; state.error = ""; },
  signin: () => act(() => signInWithEmailAndPassword(auth, state.email.trim(), state.password)),
  signupNow: () => act(async () => {
    if (!state.name.trim()) throw { message: "Please enter your name." };
    const r = await createUserWithEmailAndPassword(auth, state.email.trim(), state.password);
    await updateProfile(r.user, { displayName: state.name.trim() });
    await setDoc(doc(db, "users", r.user.uid), { name: state.name.trim(), email: state.email.trim() });
  }),
  createInvite: () => act(async () => {
    const uid = state.user.uid, name = state.userDoc.name || "Me", code = newCode();
    const cref = doc(collection(db, "couples"));
    const b = writeBatch(db);
    b.set(cref, { members: [uid], names: { [uid]: name }, consent: {}, inviteCode: code, createdAt: serverTimestamp() });
    b.set(doc(db, "invites", code), { coupleId: cref.id, ownerUid: uid, createdAt: serverTimestamp() });
    b.set(doc(db, "users", uid), { coupleId: cref.id }, { merge: true });
    await b.commit();
  }),
  join: () => act(async () => {
    const uid = state.user.uid, code = state.code.trim().toUpperCase();
    if (code.length !== 6) throw { message: "Codes are 6 characters." };
    const inv = await getDoc(doc(db, "invites", code));
    if (!inv.exists()) throw { message: "That code doesn't exist. Check it with your partner." };
    const coupleId = inv.data().coupleId;
    const b = writeBatch(db);
    b.update(doc(db, "couples", coupleId), { members: arrayUnion(uid), [`names.${uid}`]: state.userDoc.name || "Me", joinCode: code });
    b.set(doc(db, "users", uid), { coupleId }, { merge: true });
    b.delete(doc(db, "invites", code));
    await b.commit();
  }),
  cancelInvite: () => act(async () => {
    const c = state.couple, b = writeBatch(db);
    b.delete(doc(db, "couples", c.id));
    b.update(doc(db, "users", state.user.uid), { coupleId: deleteField() });
    if (c.inviteCode) b.delete(doc(db, "invites", c.inviteCode));
    await b.commit();
  }),
  agree: () => {
    const c = state.couple, partner = partnerName(c);
    if (!confirm(`Let ${partner} see what they share with you until midnight tonight? You can stop any time.`)) return;
    return act(() => updateDoc(doc(db, "couples", c.id), {
      [`consent.${state.user.uid}`]: { expiresAt: Timestamp.fromMillis(nextMidnight()), apps: myApps() },
    }));
  },
  stop: () => act(() => stopSharing()),
  toggleTexts: () => {
    state.shareTexts = !state.shareTexts;
    try { localStorage.setItem("shareTexts", state.shareTexts ? "1" : "0"); } catch {}
    const c = state.couple, uid = state.user.uid, cur = c?.consent?.[uid];
    if (cur && isActive(c, uid)) {
      // Keep the current agreement (daily or always), only change what's included.
      return act(() => updateDoc(doc(db, "couples", c.id), { [`consent.${uid}`]: { ...cur, apps: myApps() } }));
    }
  },
  copy: (el) => {
    const v = setupValues()[el.dataset.k];
    const done = () => { state.copied = el.dataset.k; render(); setTimeout(() => { state.copied = ""; render(); }, 1800); };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(v).then(done, () => window.prompt("Copy this:", v));
    else window.prompt("Copy this:", v);
  },
  openPanel: (el) => { state.panel = el.dataset.p; state.s1 = ""; state.s2 = ""; state.error = ""; },
  closePanel: () => { state.panel = null; state.s1 = ""; state.s2 = ""; state.error = ""; },
  submitPanel: () => act(async () => {
    const c = state.couple, uid = state.user.uid, p = state.panel;
    if (p === "always") {
      if (cleanCode(state.s1).length < MIN_CODE) throw { message: "Enter your secret code." };
      try {
        await updateDoc(doc(db, "couples", c.id), {
          [`consent.${uid}`]: { expiresAt: Timestamp.fromMillis(FOREVER), apps: myApps(), permanent: true, proof: await hashCode(c.id, state.s1) },
        });
      } catch (e) { if ((e.code || "").includes("permission-denied")) throw { message: "That secret code isn't right." }; throw e; }
    } else if (p === "setSecret") {
      if (cleanCode(state.s1).length < MIN_CODE) throw { message: `Use at least ${MIN_CODE} characters.` };
      if (cleanCode(state.s1) !== cleanCode(state.s2)) throw { message: "The two codes don't match." };
      const b = writeBatch(db);
      b.set(doc(db, "couples", c.id, "private", "secret"), { hash: await hashCode(c.id, state.s1) });
      b.update(doc(db, "couples", c.id), { hasSecret: true });
      await b.commit();
    } else if (p === "changeSecret") {
      if (cleanCode(state.s2).length < MIN_CODE) throw { message: `Use at least ${MIN_CODE} characters.` };
      try {
        await setDoc(doc(db, "couples", c.id, "private", "secret"), {
          hash: await hashCode(c.id, state.s2), oldHash: await hashCode(c.id, state.s1),
        });
      } catch (e) { if ((e.code || "").includes("permission-denied")) throw { message: "The current code isn't right." }; throw e; }
    }
    state.panel = null; state.s1 = ""; state.s2 = "";
  }),
  unpair: () => {
    if (!confirm("Unpair? This ends the connection for both of you.")) return;
    return act(async () => {
      const b = writeBatch(db);
      b.delete(doc(db, "couples", state.couple.id));
      b.update(doc(db, "users", state.user.uid), { coupleId: deleteField() });
      await b.commit();
    });
  },
  signout: async () => { try { if (state.couple) await stopSharing(); } catch {} await signOut(auth); },
};
const stopSharing = () => updateDoc(doc(db, "couples", state.couple.id), {
  [`consent.${state.user.uid}`]: { expiresAt: Timestamp.fromMillis(Date.now()), apps: [] },
});
function setupValues() {
  const c = state.couple, u = auth.currentUser;
  const proj = firebaseConfig.projectId;
  return {
    pattern: "(?i)(\\botp\\b|one.?time|verification|passcode|security code|login code|\\bpin\\b|do not share|don.?t share|never share)[\\s\\S]*\\b\\d{4,8}\\b|\\b\\d{4,8}\\b[\\s\\S]*(\\botp\\b|one.?time|verification|passcode|security code|login code|\\bpin\\b|do not share|don.?t share|never share)|^(\\d+ new messages?|checking for new messages|incoming (voice |video )?call|ringing)",
    link1: `https://securetoken.googleapis.com/v1/token?key=${firebaseConfig.apiKey}`,
    key: u?.refreshToken || "",
    template: JSON.stringify({ fields: {
      fromUid: { stringValue: u?.uid || "" },
      app: { stringValue: TEXTS_APP },
      appLabel: { stringValue: "APPNAME" },
      title: { stringValue: "TITLE" },
      text: { stringValue: "b64:BODY" },
      postedAt: { timestampValue: "WHEN" },
    } }),
    link2: `https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/couples/${c?.id}/items`,
  };
}
const partnerUid = (c) => c.members.find((u) => u !== state.user.uid);
const partnerName = (c) => c.names?.[partnerUid(c)] || "Partner";

root.addEventListener("click", (e) => {
  const el = e.target.closest("[data-a]");
  if (!el || el.disabled) return;
  const r = actions[el.dataset.a]?.(el);
  if (!(r instanceof Promise) && el.dataset.a !== "copy") render();
});
root.addEventListener("input", (e) => {
  const k = e.target.dataset.bind;
  if (!k) return;
  state[k] = k === "code" ? e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) : e.target.value;
  if (k === "code") e.target.value = state.code;
  if (k === "s1" || k === "s2") {
    const b = root.querySelector("[data-a=submitPanel]");
    if (b) b.disabled = state.busy || !state.s1 || (state.panel !== "always" && !state.s2);
    return;
  }
  const btn = root.querySelector("[data-needs]");
  if (btn) btn.disabled = state.busy || !ready(btn.dataset.needs);
});
const ready = (kind) => kind === "auth" ? state.email.trim() && state.password.length >= 6 : kind === "code" ? state.code.length === 6 : true;

// ---------- views ----------
function screen() {
  if (!state.ready) return "loading";
  if (!state.user) return "auth";
  if (!state.userDoc) return "loading";
  if (!state.userDoc.coupleId) return "pair";
  if (!state.couple) return "loading";
  return state.couple.members.length < 2 ? "waiting" : "home";
}

function render() {
  const s = screen();
  root.innerHTML = { loading: vLoading, auth: vAuth, pair: vPair, waiting: vWaiting, home: vHome }[s]();
}
const vLoading = () => `<div class="screen center">${HEART}<p>Loading…</p></div>`;
const errBox = () => (state.error ? `<div class="err">${esc(state.error)}</div>` : "");

function vAuth() {
  const su = state.signup;
  return `<div class="screen center">${HEART}<h1>Together</h1>
    <p>Share only what you choose, only when you both say yes, one day at a time.</p>
    <div class="card" style="margin-top:22px">
      <h2>${su ? "Create your account" : "Welcome back"}</h2>
      ${su ? `<input data-bind="name" placeholder="Your name" value="${esc(state.name)}" autocomplete="name">` : ""}
      <input data-bind="email" type="email" placeholder="Email" value="${esc(state.email)}" autocomplete="email">
      <input data-bind="password" type="password" placeholder="Password (6+ characters)" value="${esc(state.password)}" autocomplete="${su ? "new-password" : "current-password"}">
      ${errBox()}
      <button class="btn" data-a="${su ? "signupNow" : "signin"}" data-needs="auth" ${state.busy || !ready("auth") ? "disabled" : ""}>${state.busy ? "Please wait…" : su ? "Create account" : "Sign in"}</button>
      <button class="link" data-a="toggleMode">${su ? "I already have an account" : "New here? Create an account"}</button>
    </div></div>`;
}

function vPair() {
  return `<div class="screen center">${HEART}
    <h1 style="font-size:28px">Hi ${esc(state.userDoc.name || "there")}</h1><p>Connect with your partner to begin</p>
    <div class="card" style="margin-top:22px"><h2>Got a code?</h2>
      <input data-bind="code" placeholder="6-character code" value="${esc(state.code)}" autocapitalize="characters" autocomplete="off" style="text-align:center;letter-spacing:4px;font-weight:700">
      <button class="btn" data-a="join" data-needs="code" ${state.busy || !ready("code") ? "disabled" : ""}>Join partner</button>
    </div>
    <div class="card"><h2>Starting it yourself?</h2><div class="muted">Get a one-time code to share with your partner.</div>
      <button class="btn tonal" data-a="createInvite" ${state.busy ? "disabled" : ""}>Create invite code</button></div>
    ${errBox()}<button class="link light" data-a="signout">Sign out</button></div>`;
}

function vWaiting() {
  const code = state.couple.inviteCode || "";
  return `<div class="screen center">${HEART}<h1 style="font-size:28px">Waiting for your partner</h1>
    <div class="card" style="margin-top:22px"><h2>Your invite code</h2>
      <div class="code">${esc(code.slice(0, 3))} ${esc(code.slice(3))}</div>
      <div class="muted" style="text-align:center">Ask your partner to sign in and enter this code. This screen updates by itself when they join.</div>
      <button class="btn" data-a="cancelInvite" ${state.busy ? "disabled" : ""}>Cancel invite</button></div>
    ${errBox()}<button class="link light" data-a="signout">Sign out</button></div>`;
}

function vHome() {
  const c = state.couple, me = state.user.uid, pid = partnerUid(c);
  const myName = c.names?.[me] || state.userDoc.name || "You", pName = partnerName(c);
  const mine = consentOf(c, me), theirs = consentOf(c, pid);
  const mineOn = isActive(c, me), theirsOn = isActive(c, pid), both = mineOn && theirsOn;
  const mineAlways = mineOn && mine?.always, theirsAlways = theirsOn && theirs?.always;
  const status = both ? (mineAlways && theirsAlways ? "You're both always sharing" : "You're both sharing")
    : mineOn ? `Waiting for ${pName} to agree`
    : theirsOn ? `${pName} is ready, your turn` : "Nothing is shared right now";
  const row = (n, on, until, always) => `<div class="row"><div class="dot ${on ? "on" : ""}"></div><div class="grow">${esc(n)}</div>
    <div class="${on ? "ok" : "muted"}">${on ? (always ? "always" : "until " + clock(until)) : "not yet today"}</div></div>`;
  const openAlways = c.hasSecret ? "always" : "setSecret";
  const panels = {
    always: { title: `Always share with ${pName}?`, body: `You'll see what ${pName} shares every day, with no daily reset, until you stop. Stopping never needs the code.`, f: ["Secret code"], ok: "Always share" },
    setSecret: { title: "Set your secret code", body: `Choose it together with ${pName} (at least ${MIN_CODE} characters). It's saved scrambled, so nobody can read it back. Capitals and spaces don't matter.`, f: ["Secret code", "Type it again"], ok: "Save code" },
    changeSecret: { title: "Change secret code", body: `Enter the current code, then the new one. Tell ${pName} the new code.`, f: ["Current code", "New code"], ok: "Change" },
  };
  const pn = panels[state.panel];
  const panel = pn ? `<div class="card flat"><h2>🔑 ${esc(pn.title)}</h2><div class="muted">${esc(pn.body)}</div>
      ${pn.f.map((label, i) => `<input data-bind="s${i + 1}" type="password" placeholder="${esc(label)}" autocomplete="off" autocapitalize="none" value="${esc(state["s" + (i + 1)])}">`).join("")}
      ${errBox()}
      <button class="btn" data-a="submitPanel" ${state.busy || !state.s1 || (pn.f.length > 1 && !state.s2) ? "disabled" : ""}>${esc(pn.ok)}</button>
      <button class="link" data-a="closePanel">Cancel</button></div>` : "";
  const cp = (k, label) => `<button class="btn tonal" data-a="copy" data-k="${k}">${state.copied === k ? "✓ Copied" : "Copy " + esc(label)}</button>`;
  const textsCard = state.panel === "texts" ? `<div class="card flat guide"><h2>📱 Set up sharing from this iPhone</h2>
      <div class="muted">Do this once, in Apple's <b>Shortcuts</b> app. It shares the WhatsApp and Messages notifications you <b>receive</b> with ${esc(pName)}, only while you both agree. One-time codes (OTPs) are skipped.</div>
      <h3>1. Create the shortcut</h3>
      <ol><li>Open <b>Shortcuts</b> → <b>+</b> → if it asks "What do you want your shortcut to do?", tap <b>✕</b>.</li>
        <li>Add the trigger <b>When I receive a notification</b>, from <b>Messages</b>, then tap <b>+</b> and add <b>WhatsApp</b>.</li>
        <li>Keep <b>Automation</b> on and <b>Notify</b> off. Tap the name at the top and call it <b>Together</b>.</li></ol>
      <h3>2. Add these actions</h3>
      <div class="muted">Use the <b>Search</b> bar at the bottom for each one. Whenever a step says <b>Shortcut Input → Body</b> (or Title, App): insert <b>Shortcut Input</b>, tap it, set <b>Type</b> to <b>Notification</b>, then pick that item.</div>
      <ol>
        <li><b>Match Text</b>: text = <b>Shortcut Input → Body</b>. Tap the pattern box and paste:${cp("pattern", "pattern")}</li>
        <li><b>If</b>: input <b>Matches</b>, condition <b>has any value</b>. Inside the If (above <i>Otherwise</i>), add <b>Stop This Shortcut</b>.</li>
        <li><b>Get Contents of URL</b> (after <i>End If</i>): paste Link 1 as the URL.${cp("link1", "Link 1")}
          Show more: <b>Method</b> POST, <b>Request Body</b> JSON. Add a <b>Text</b> field: key <code>grant_type</code>, value <code>refresh_token</code>. Add another <b>Text</b> field: key <code>refresh_token</code>, value: paste your key.${cp("key", "my key")}
          <div class="warn">Your key works like a password for sharing. Don't send it to anyone.</div></li>
        <li><b>Get Dictionary Value</b>: <b>Value</b> for key <code>id_token</code> in <b>Contents of URL</b>.</li>
        <li><b>Base64 Encode</b>: input <b>Shortcut Input → Body</b>. Show more → <b>Line Breaks: None</b>.</li>
        <li><b>Format Date</b>: <b>Current Date</b>, Date Format <b>ISO 8601</b>, turn on <b>Include ISO 8601 Time</b>.</li>
        <li><b>Text</b>: paste the template.${cp("template", "template")}
          Then select each capital word and replace it with a variable: <code>APPNAME</code> → <b>Shortcut Input → App</b>; <code>TITLE</code> → <b>Shortcut Input → Title</b>; <code>BODY</code> → <b>Base64 Encoded</b>; <code>WHEN</code> → <b>Formatted Date</b>. Keep the quotes and <code>b64:</code> around them.</li>
        <li><b>Get Contents of URL</b>: paste Link 2 as the URL.${cp("link2", "Link 2")}
          Show more: <b>Method</b> POST. <b>Headers</b>: add <code>Authorization</code> = type <code>Bearer </code> (with a space) then insert <b>Dictionary Value</b>; add <code>Content-Type</code> = <code>application/json</code>. <b>Request Body</b>: <b>File</b> → choose <b>Text</b>.</li>
      </ol>
      <h3>3. Test it</h3>
      <div class="muted">Turn on "Share my messages" below, make sure you both agree, then ask someone to send you a WhatsApp or text. It should appear on ${esc(pName)}'s phone within a few seconds. Only messages that show a notification are shared (not muted chats, or a chat you have open).</div>
      <button class="link" data-a="closePanel">Close guide</button></div>` : "";
  const textsToggle = `<div class="card flat"><div class="row"><div class="grow"><b>Share my messages</b><div class="muted">WhatsApp and Messages notifications on this iPhone, sent by the Shortcut. Needs a one-time setup.</div></div>
      <button class="switch ${state.shareTexts ? "on" : ""}" data-a="toggleTexts" aria-label="Share my messages" ${state.busy ? "disabled" : ""}><span></span></button></div>
      ${state.panel === "texts" ? "" : `<button class="btn tonal" data-a="openPanel" data-p="texts">📱 Set up sharing</button>`}</div>`;
  const secretCard = !c.hasSecret && !pn ? `<div class="card flat"><h2>🔑 Set your secret code</h2>
      <div class="muted">Agree on a code together and save it once. You'll need it to switch on "always share", so nobody else holding a phone can turn it on.</div>
      <button class="btn tonal" data-a="openPanel" data-p="setSecret">Set code</button></div>` : "";
  const feed = state.items.filter((i) => i.fromUid === pid);
  let list;
  if (!both) list = `<div class="empty"><div class="ic">🔒</div><b>Locked</b>The feed opens when you both agree. It closes for both of you if either one stops.</div>`;
  else if (!feed.length) list = `<div class="empty"><div class="ic">💞</div><b>All quiet</b>New messages from ${esc(pName)} will appear here.</div>`;
  else list = `<div class="feed">${feed.map((i) => `<div class="item">
      <div class="badge" style="background:${appColor(colorKey(i))}29;color:${appColor(colorKey(i))}">${esc((i.appLabel || "?").slice(0, 1).toUpperCase())}</div>
      <div style="min-width:0;flex:1"><div class="meta"><b style="color:${appColor(colorKey(i))}">${esc(i.appLabel)}</b><span>${clock(i.postedAt)}</span></div>
      ${i.title ? `<div class="t">${esc(i.title)}</div>` : ""}${i.text ? `<div class="x">${esc(i.text)}</div>` : ""}</div></div>`).join("")}</div>`;
  return `<div class="screen"><div class="hdr">
      <div class="top"><span>Together</span><button class="link light" data-a="signout" style="padding:0">Sign out</button></div>
      <div class="who"><div class="av ${mineOn ? "on" : ""}" style="color:var(--rose)">${esc(myName.slice(0, 1).toUpperCase())}</div>
        <div class="av ${theirsOn ? "on" : ""}" style="color:var(--plum)">${esc(pName.slice(0, 1).toUpperCase())}</div>
        <div class="names"><b>${esc(myName)} &amp; ${esc(pName)}</b><span>${esc(status)}</span></div></div></div>
    <div class="body">
      <div class="card flat"><h2>Agreement</h2>
        ${row(myName + " (you)", mineOn, mine?.expires, mineAlways)}${row(pName, theirsOn, theirs?.expires, theirsAlways)}
        <div class="muted">Nothing is visible until you both agree. A daily agreement resets at midnight. "Always share" stays on until you stop it, and needs your secret code.</div>
        ${mineOn
          ? `${mineAlways ? "" : `<button class="link" data-a="openPanel" data-p="${openAlways}">∞ Switch to always share</button>`}
             <button class="btn ghost" data-a="stop" ${state.busy ? "disabled" : ""}>Stop sharing now</button>`
          : `<button class="btn" data-a="agree" ${state.busy ? "disabled" : ""}>♥ Agree to view today</button>
             <button class="btn ghost" data-a="openPanel" data-p="${openAlways}" ${state.busy ? "disabled" : ""}>∞ Always share (secret code)</button>`}
        ${pn ? "" : errBox()}</div>
      ${panel}${secretCard}${textsToggle}${textsCard}
      <div class="card flat"><span class="pill">iPhone</span>
        <div class="muted">This phone shows what ${esc(pName)} shares. Apple doesn't let apps read notifications on an iPhone directly, so sharing from here works through Apple's Shortcuts app (set it up below).</div></div>
      <h3 style="margin:8px 4px 0">${esc(pName)}'s shared messages</h3>
      ${list}
      <button class="link" data-a="openPanel" data-p="${c.hasSecret ? "changeSecret" : "setSecret"}" style="margin-top:10px">${c.hasSecret ? "Change secret code" : "Set secret code"}</button>
      <button class="link" data-a="unpair">Unpair</button>
    </div></div>`;
}

render();
