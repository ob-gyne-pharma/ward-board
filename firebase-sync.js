/* Ward Board — firebase-sync.js — v3.5
   Firebase Auth (email/password + Google) + Approval system + FCM
   Changes:
   - save() uses update() per-ward map instead of set() full overwrite
   - reactivateStaff(): dedicated method clears deactivatedAt/By fields
   - resolveBoardPath(): multi-org path resolver (hospitalId + deptId)
   - startDatabaseSync() accepts staffData for path resolution
   - FCM VAPID key: step-by-step comment added
*/
import { initializeApp }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getDatabase, ref, set, get, update, onValue, goOnline, runTransaction }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";
import {
  getAuth, onAuthStateChanged,
  signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, updateProfile, sendPasswordResetEmail,
  GoogleAuthProvider, signInWithPopup
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { getMessaging, getToken, onMessage }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging.js";

// ─────────────────────────────────────────────────────────────────────────────
// FCM VAPID key — required for push notifications to work on other devices.
// Steps to fill this in:
//   1. Firebase Console → Project Settings → Cloud Messaging tab
//   2. Scroll to "Web Push certificates" → Generate key pair (if not done)
//   3. Copy the Key pair value and paste it below.
// Without this key, in-tab urgent alert sounds and toasts still work, but
// background push notifications to other devices will not.
// ─────────────────────────────────────────────────────────────────────────────
const FCM_VAPID_KEY = ""; // ← PASTE VAPID KEY HERE

const firebaseConfig = {
  apiKey:            "AIzaSyC7RoEpdCWOYfxnKyTykmhVV9xgnbeH3bE",
  authDomain:        "wardboard-e7035.firebaseapp.com",
  databaseURL:       "https://wardboard-e7035-default-rtdb.europe-west1.firebasedatabase.app",
  projectId:         "wardboard-e7035",
  storageBucket:     "wardboard-e7035.firebasestorage.app",
  messagingSenderId: "480376138159",
  appId:             "1:480376138159:web:b0b6fe7c43168b49bee75a"
};

const statusEl = document.getElementById("cloudStatus");

try {
  const app      = initializeApp(firebaseConfig);
  const db       = getDatabase(app, firebaseConfig.databaseURL);
  const auth     = getAuth(app);
  const provider = new GoogleAuthProvider();

  /* ── Auth state observer ─────────────────────────────────── */
  onAuthStateChanged(auth, function(user) {
    if(window._hideLoading) window._hideLoading();
    if(user){
      checkApprovalStatus(user);
    } else {
      if(window.wbWipeLocalData) window.wbWipeLocalData();   // nobody signed in → no patient data on this device
      if(window.showLoginModal) window.showLoginModal();
      if(statusEl) statusEl.textContent = "🔒 Not signed in";
      if(window.setCloudDot) window.setCloudDot("error");
    }
  });

  /* ── Approval check ──────────────────────────────────────── */
  function checkApprovalStatus(user){
    const staffRef = ref(db, "staff/" + user.uid);
    get(staffRef).then(function(snap){
      const data = snap.val();
      if(data && data.status === "approved"){
        if(window.onAuthReady) window.onAuthReady(user, data);
        startDatabaseSync(db, user, data);
      } else if(data && data.status === "rejected"){
        signOut(auth);
        if(window.showLoginModal) window.showLoginModal();
        if(window.showAuthError) window.showAuthError("Your access request was not approved. Contact the Ward Lead.");
      } else if(data && data.status === "inactive"){
        signOut(auth);
        if(window.showLoginModal) window.showLoginModal();
        if(window.showAuthError) window.showAuthError("Your account has been deactivated. Contact the Ward Lead.");
      } else {
        if(!data){
          set(staffRef, {
            uid: user.uid, name: user.displayName || user.email.split("@")[0],
            email: user.email, status: "pending",
            requestedAt: new Date().toISOString(),
            provider: user.providerData[0] ? user.providerData[0].providerId : "email"
          });
        }
        if(window.showPendingScreen) window.showPendingScreen(user);
        if(statusEl) statusEl.textContent = "⏳ Awaiting approval";
        var poll = setInterval(function(){
          get(staffRef).then(function(s){
            var d = s.val();
            if(d && d.status === "approved"){
              clearInterval(poll);
              if(window.onAuthReady) window.onAuthReady(user, d);
              startDatabaseSync(db, user, d);
            } else if(d && (d.status === "rejected" || d.status === "inactive")){
              clearInterval(poll);
              signOut(auth);
              if(window.showLoginModal) window.showLoginModal();
              if(window.showAuthError) window.showAuthError("Your access request was not approved.");
            }
          });
        }, 8000);
        window._approvalPoll = poll;
      }
    }).catch(function(err){
      console.error("Approval check error:", err);
      if(window.showPendingScreen) window.showPendingScreen(user);
    });
  }

/* DIFF-HELPERS-BEGIN */
/* Pure helpers: work out exactly what THIS device changed since it last saw the
   cloud, so a save only touches those beds and never overwrites other people's work. */
function wbClone(o){ return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function wbEq(a, b){ return JSON.stringify(a) === JSON.stringify(b); }

// Remove what Firebase never stores (null / undefined / empty objects / empty arrays)
// so local state and cloud snapshots compare equal.
function wbNorm(v){
  if(v === null || v === undefined) return undefined;
  if(Array.isArray(v)){
    var a = v.map(function(x){ var n = wbNorm(x); return n === undefined ? null : n; });
    return a.length ? a : undefined;
  }
  if(typeof v === "object"){
    var o = {}, any = false;
    Object.keys(v).forEach(function(k){ var n = wbNorm(v[k]); if(n !== undefined){ o[k] = n; any = true; } });
    return any ? o : undefined;
  }
  return v;
}

// prev = what we last saw in the cloud, next = current local state (both normalised).
// Returns { "path/relative/to/board": value-or-null } containing only our changes.
// hodLog is handled separately (merged, never overwritten).
function wbBuildUpdates(prev, next){
  prev = prev || {}; next = next || {};
  var out = {}, keys = {};
  Object.keys(prev).concat(Object.keys(next)).forEach(function(k){ keys[k] = 1; });
  Object.keys(keys).forEach(function(k){
    if(k === "wards" || k === "hodLog") return;
    if(!wbEq(prev[k], next[k])) out[k] = (next[k] === undefined ? null : next[k]);
  });
  var pw = prev.wards || {}, nw = next.wards || {}, ids = {};
  Object.keys(pw).concat(Object.keys(nw)).forEach(function(k){ ids[k] = 1; });
  Object.keys(ids).forEach(function(wid){
    var p = pw[wid], n = nw[wid];
    if(n === undefined){ out["wards/" + wid] = null; return; }   // ward removed here
    if(p === undefined){ out["wards/" + wid] = n; return; }      // ward created here
    var fk = {};
    Object.keys(p).concat(Object.keys(n)).forEach(function(k){ fk[k] = 1; });
    Object.keys(fk).forEach(function(k){
      if(k === "rooms") return;
      if(!wbEq(p[k], n[k])) out["wards/" + wid + "/" + k] = (n[k] === undefined ? null : n[k]);
    });
    var pr = p.rooms || {}, nr = n.rooms || {}, bk = {};
    Object.keys(pr).concat(Object.keys(nr)).forEach(function(k){ bk[k] = 1; });
    Object.keys(bk).forEach(function(b){
      if(!wbEq(pr[b], nr[b])) out["wards/" + wid + "/rooms/" + b] = (nr[b] === undefined ? null : nr[b]);
    });
  });
  return out;
}

// Audit log: union of cloud + local entries (nothing from a colleague is ever lost),
// de-duplicated, oldest→newest, 30-day window, max 500 entries.
function wbMergeLogs(remote, local){
  var all = (Array.isArray(remote) ? remote : Object.values(remote || {})).concat(Array.isArray(local) ? local : []);
  var seen = {}, out = [];
  all.forEach(function(e){
    if(!e || !e.time) return;
    var key = [e.time, e.by, e.type, e.detail].join("|");
    if(seen[key]) return;
    seen[key] = 1; out.push(e);
  });
  out.sort(function(a, b){ return a.time < b.time ? -1 : a.time > b.time ? 1 : 0; });
  var cutoff = Date.now() - 30 * 86400000;
  out = out.filter(function(e){ return new Date(e.time).getTime() > cutoff; });
  if(out.length > 500) out = out.slice(out.length - 500);
  return out;
}
/* DIFF-HELPERS-END */

  /* ── Database path resolver ──────────────────────────────────
     Current:  wardBoardState/v3  (single-org legacy path)
     Future:   hospitals/{hospitalId}/depts/{deptId}/boardState
     The resolver reads hospitalId and deptId from the staff record.
     If either is missing it falls back to the legacy path so existing
     deployments keep working without any data migration.
  ──────────────────────────────────────────────────────────── */
  function resolveBoardPath(staffData){
    var hid = (staffData && staffData.hospitalId) || "";
    var did = (staffData && staffData.deptId)     || "";
    if(hid && did){
      return "hospitals/" + hid + "/depts/" + did + "/boardState";
    }
    return "wardBoardState/v3"; // legacy fallback
  }

  /* ── Database sync ───────────────────────────────────────── */
  function startDatabaseSync(db, user, staffData){
    const boardPath = resolveBoardPath(staffData);
    console.log("[Firebase] Board path:", boardPath);
    const boardRef = ref(db, boardPath);

    // lastSynced = the last full snapshot we saw from the cloud (normalised).
    // Until the first snapshot arrives we compare against what was in this device's
    // storage when we started, so an early/offline save only sends the user's own edits.
    var lastSynced = null, baseline = {};
    try { baseline = wbNorm(JSON.parse(localStorage.getItem("ward_board_v3") || "null")) || {}; } catch(e){ baseline = {}; }

    function onSaveOk(){
      if(statusEl){ statusEl.textContent = "⚡ Live"; statusEl.style.color = "#a2f2c8"; }
      if(window.setCloudDot) window.setCloudDot("live");
      if(window.hideSaveFailBanner) window.hideSaveFailBanner();
    }
    function onSaveErr(err){
      console.error("[Firebase] Save error:", err);
      if(statusEl){ statusEl.textContent = "❌ Save error"; statusEl.style.color = "#ffb3b3"; }
      if(window.setCloudDot) window.setCloudDot("error");
      if(window.showSaveFailBanner) window.showSaveFailBanner();
    }

    window.firebaseSync = {
      save: function(stateData){
        if(!auth.currentUser) return;
        var next = wbNorm(wbClone(stateData)) || {};
        var prev = lastSynced !== null ? lastSynced : baseline;
        var updates = wbBuildUpdates(prev, next);       // only the beds/fields WE changed
        var logChanged = !wbEq(prev.hodLog, next.hodLog);
        var jobs = [];
        if(Object.keys(updates).length) jobs.push(update(boardRef, updates));
        if(logChanged){
          jobs.push(runTransaction(ref(db, boardPath + "/hodLog"), function(cur){
            return wbMergeLogs(cur, next.hodLog);
          }));
        }
        if(!jobs.length) return;                         // nothing changed on this device
        Promise.all(jobs).then(onSaveOk).catch(onSaveErr);
      }
    };

    onValue(boardRef, function(snapshot){
      lastSynced = wbNorm(snapshot.val()) || {};
      if(statusEl){ statusEl.textContent = "⚡ Live"; statusEl.style.color = "#a2f2c8"; }
      if(window.setCloudDot) window.setCloudDot("live");
      if(window.setOfflineBanner) window.setOfflineBanner(false);
      if(window.hideSaveFailBanner) window.hideSaveFailBanner();
      if(window.handleRemoteState) window.handleRemoteState(snapshot.val());
    }, function(err){
      if(statusEl){ statusEl.textContent = "❌ Sync error"; statusEl.style.color = "#ffb3b3"; }
      if(window.setCloudDot) window.setCloudDot("error");
      if(window.setOfflineBanner) window.setOfflineBanner(true);
    });
    document.addEventListener("visibilitychange", function(){
      if(document.visibilityState === "visible") goOnline(db);
    });
    if(FCM_VAPID_KEY) initFCM(user);
  }

  /* ── Auth actions ────────────────────────────────────────── */
  window.firebaseAuth = {
    signIn:            function(e,p){ return signInWithEmailAndPassword(auth,e,p); },
    signInWithGoogle:  function(){ return signInWithPopup(auth, provider); },
    register:          function(e,p,n){ return createUserWithEmailAndPassword(auth,e,p).then(function(c){ return updateProfile(c.user,{displayName:n}).then(function(){ return c; }); }); },
    signOut:           function(){ if(window._approvalPoll) clearInterval(window._approvalPoll); return signOut(auth); },
    currentUser:       function(){ return auth.currentUser; },
    updateDisplayName: function(n){ return auth.currentUser ? updateProfile(auth.currentUser,{displayName:n}) : Promise.reject("Not signed in"); },
    resetPassword:     function(e){ return sendPasswordResetEmail(auth,e); },
    getUID:            function(){ return auth.currentUser ? auth.currentUser.uid : null; },
    loadAllStaff: function(){
      // Force fresh read from server — bypasses local cache so deactivations show immediately
      return get(ref(db,"staff")).then(function(s){ return s.val()||{}; });
    },
    approveStaff: function(uid){
      var by = auth.currentUser ? (auth.currentUser.displayName||auth.currentUser.email) : "Lead";
      return update(ref(db,"staff/"+uid), {
        status: "approved",
        approvedAt: new Date().toISOString(),
        approvedBy: by
      });
    },
    rejectStaff: function(uid){
      var by = auth.currentUser ? (auth.currentUser.displayName||auth.currentUser.email) : "Lead";
      return update(ref(db,"staff/"+uid), {
        status: "rejected",
        rejectedAt: new Date().toISOString(),
        rejectedBy: by
      });
    },
    deactivateStaff: function(uid){
      var by = auth.currentUser ? (auth.currentUser.displayName||auth.currentUser.email) : "Lead";
      var now = new Date().toISOString();
      // Write each field directly — no read needed, no cache risk
      return update(ref(db,"staff/"+uid), {
        status: "inactive",
        deactivatedAt: now,
        deactivatedBy: by
      });
    },

    // Reactivate a previously deactivated staff member.
    // Uses update() so the existing role is preserved; explicitly nulls out
    // the deactivation fields so they don't linger and confuse the UI.
    reactivateStaff: function(uid){
      var by = auth.currentUser ? (auth.currentUser.displayName||auth.currentUser.email) : "Lead";
      return update(ref(db,"staff/"+uid), {
        status: "approved",
        reactivatedAt: new Date().toISOString(),
        reactivatedBy: by,
        deactivatedAt: null,
        deactivatedBy: null
      });
    },

    // Get own status — used by auto-kick watcher
    getMyStatus: function(uid){
      return get(ref(db,"staff/"+uid+"/status")).then(function(s){ return s.val(); });
    },

    // Remove own staff record on account deletion
    removeStaffRecord: function(uid){
      return set(ref(db,"staff/"+uid), null);
    },

    // Set staff role
    setStaffRole: function(uid, role){
      return update(ref(db,"staff/"+uid), { role: role });
    },

    // Request name change — stored in staff record for Lead to approve
    requestNameChange: function(uid, newName, currentName){
      return set(ref(db,"staff/"+uid+"/nameChangeRequest"),{
        requested: newName,
        current: currentName,
        requestedAt: new Date().toISOString(),
        status: "pending"
      });
    },

    // Approve name change
    approveNameChange: function(uid, newName){
      return set(ref(db,"staff/"+uid+"/name"), newName).then(function(){
        return set(ref(db,"staff/"+uid+"/nameChangeRequest/status"),"approved");
      });
    },
    watchPendingStaff: function(cb){ onValue(ref(db,"staff"),function(snap){ var all=snap.val()||{}; cb(Object.values(all).filter(function(s){ return s.status==="pending"; }).length); }, function(){ /* not allowed to list staff — only Lead/Unit head can */ }); }
  };

  /* ── FCM ─────────────────────────────────────────────────── */
  function initFCM(user){
    try {
      const messaging = getMessaging(app);
      window.requestFCMToken = function(){
        return navigator.serviceWorker.ready.then(function(reg){
          return getToken(messaging,{vapidKey:FCM_VAPID_KEY,serviceWorkerRegistration:reg});
        }).then(function(token){
          if(token && user) set(ref(db,"fcmTokens/"+user.uid),{token:token,updatedAt:new Date().toISOString(),name:user.displayName||"?"});
          return token;
        });
      };
      onMessage(messaging,function(payload){
        if(payload.notification && window.showToast) window.showToast((payload.notification.title||"Ward Board")+" — "+(payload.notification.body||""));
      });
    } catch(e){ console.warn("[FCM]",e.message); }
  }

} catch(e) {
  console.error("Firebase init error:", e);
  if(window._hideLoading) window._hideLoading();
  if(window.showLoginModal) window.showLoginModal();
  if(statusEl){ statusEl.textContent = "❌ Init error"; statusEl.style.color = "#ffb3b3"; }
}
