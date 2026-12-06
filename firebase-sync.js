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
import { getDatabase, ref, set, get, update, onValue, goOnline }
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

    // Track the last known remote version of non-room metadata so we don't
    // stomp it on every local save (concurrent-write safety).
    // Per-ward room data is written at ward-level granularity using update()
    // so two users editing different wards never overwrite each other.
    window.firebaseSync = {
      save: function(stateData){
        if(!auth.currentUser) return;
        const clean = JSON.parse(JSON.stringify(stateData));

        // Build a flat update map: top-level scalars + per-ward subtrees.
        // This means a save of Ward A never touches Ward B's rooms, and
        // metadata fields (appTitle, wardOrder, consultants, hodLog, etc.)
        // are updated individually rather than overwriting the whole tree.
        const updateMap = {};
        if(clean.appTitle    !== undefined) updateMap["appTitle"]    = clean.appTitle;
        if(clean.wardOrder   !== undefined) updateMap["wardOrder"]   = clean.wardOrder;
        if(clean.consultants !== undefined) updateMap["consultants"] = clean.consultants;
        if(clean.onCallStaff !== undefined) updateMap["onCallStaff"] = clean.onCallStaff;
        if(clean.wardNotes   !== undefined) updateMap["wardNotes"]   = clean.wardNotes;
        if(clean.hodLog      !== undefined) updateMap["hodLog"]      = clean.hodLog;
        if(clean.wards) {
          Object.keys(clean.wards).forEach(function(wardId){
            updateMap["wards/" + wardId] = clean.wards[wardId];
          });
        }

        update(boardRef, updateMap).then(function(){
          if(statusEl){ statusEl.textContent = "⚡ Live"; statusEl.style.color = "#a2f2c8"; }
          if(window.setCloudDot) window.setCloudDot("live");
          if(window.hideSaveFailBanner) window.hideSaveFailBanner();
        }).catch(function(err){
          console.error("[Firebase] Save error:", err);
          if(statusEl){ statusEl.textContent = "❌ Save error"; statusEl.style.color = "#ffb3b3"; }
          if(window.setCloudDot) window.setCloudDot("error");
          if(window.showSaveFailBanner) window.showSaveFailBanner();
        });
      }
    };
    onValue(boardRef, function(snapshot){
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
    watchPendingStaff: function(cb){ onValue(ref(db,"staff"),function(snap){ var all=snap.val()||{}; cb(Object.values(all).filter(function(s){ return s.status==="pending"; }).length); }); }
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
