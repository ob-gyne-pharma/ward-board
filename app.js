/* Ward Board — app.js — v3.5
   Bug-fix release:
   - Firebase update() per-ward (no more full-overwrite race condition)
   - Labs field unification (postnatal/antenatal tab-aware)
   - Notification permission nudge banner
   - _prevUrgentKeys seeded from live state (no reload notification storm)
   - handleRemoteState: deferred render when modal open (_pendingRemoteRender)
   - startSessionWatch: clearInterval on re-login, _kicked guard
   - autoDeleteInactiveStaff: proper error handling + hodLog
   - reactivateStaff: dedicated method clears stale deactivation fields
   - Audit trail CSV + JSON export
   - Multi-org path resolver (falls back to legacy wardBoardState/v3)
   - saveState: _isRestoring guard, error logging
   - hodLog: 500-entry hard cap + 30-day rolling window
   - confirmModal: null-safety on DOM lookups
   - Favicon added, version strings unified to v3.5
*/
(function(){
  "use strict";

  var STORAGE_KEY = "ward_board_v3";
  var STAFF_NAME_KEY = "ward_board_staff_name";
  var ROOMS_PER_WARD = 24;

  var state = { wardOrder: [], wards: {} };
  var activeWardId = null;
  var activeAcuityFilter = "";
  var isRemoteUpdate = false;

  function uid(){ return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2,7); }

  // Reconstructs empty objects that Firebase Realtime Database strips out
  function normalizeState(s){
    if(!s || typeof s !== "object") s = {};
    if(!Array.isArray(s.wardOrder)) s.wardOrder = [];
    if(!s.wards || typeof s.wards !== "object") s.wards = {};

    s.wardOrder = s.wardOrder.filter(function(id){ return !!s.wards[id]; });

    if(s.wardOrder.length === 0){
      var defaults = [
        { id: "ward_a",      name: "Ward A" },
        { id: "ward_b",      name: "Ward B" },
        { id: "ward_c",      name: "Ward C" },
        { id: "ward_d",      name: "Ward D" },
        { id: "ward_e",      name: "Ward E" },
        { id: "ward_labour", name: "🤱 Labour Room", isLabourWard: true }
      ];
      defaults.forEach(function(d){
        s.wardOrder.push(d.id);
        s.wards[d.id] = { name: d.name, rooms: {}, roomConfig: {}, isLabourWard: d.isLabourWard || false };
      });
    }

    // Ensure existing deployments get the Labour Room added if missing
    if(!s.wards["ward_labour"]){
      s.wardOrder.push("ward_labour");
      s.wards["ward_labour"] = { name: "🤱 Labour Room", rooms: {}, roomConfig: {}, isLabourWard: true };
    }

    if(!Array.isArray(s.consultants)) s.consultants = [];
    if(!Array.isArray(s.onCallStaff)) s.onCallStaff = [];
    if(!s.wardNotes || typeof s.wardNotes !== "object") s.wardNotes = {};
    s.wardOrder.forEach(function(id){
      var w = s.wards[id];
      if(!w.rooms || typeof w.rooms !== "object") w.rooms = {};
      if(!w.roomConfig || typeof w.roomConfig !== "object") w.roomConfig = {};
      Object.keys(w.rooms).forEach(function(bKey){
        var p = w.rooms[bKey];
        if(p){
          if(!Array.isArray(p.history)) p.history = [];
          trimHistory(p, s);
          if(!p.checklist || typeof p.checklist !== "object") p.checklist = {};
        }
      });
    });

    if(!activeWardId || !s.wards[activeWardId]){
      activeWardId = s.wardOrder[0];
    }
    return s;
  }

  function loadState(){
    try{
      var raw = localStorage.getItem(STORAGE_KEY);
      if(raw){
        var parsed = JSON.parse(raw);
        if(parsed && parsed.wards && parsed.wardOrder){ state = parsed; }
      }
    }catch(e){ localStorage.removeItem(STORAGE_KEY); }

    state = normalizeState(state);
    var titleEl = document.getElementById("appTitle");
    if(titleEl && state.appTitle) titleEl.textContent = state.appTitle;
  }

  var _isRestoring = false; // guard: don't push to Firebase during a restore

  function saveState(){
    try{
      if(_isRestoring){
        // During restore we write localStorage directly then push once at the end
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        return true;
      }
      state = normalizeState(state);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      if(!isRemoteUpdate && window.firebaseSync && window.firebaseSync.save){
        window.firebaseSync.save(state);
      }
      return true;
    }catch(e){
      console.error("[saveState] Failed:", e && e.message);
      return false;
    }
  }

  function currentWard(){
    var w = state.wards[activeWardId] || state.wards[state.wardOrder[0]];
    if(!w.rooms) w.rooms = {};
    if(!w.roomConfig) w.roomConfig = {};
    return w;
  }

  function bedKey(room, bed){ return room + bed; }
  function nowISO(){ return new Date().toISOString(); }

  /* Calculate gestation string from EDD — e.g. "34+2 weeks" */
  function calcGestationFromEDD(eddStr){
    if(!eddStr) return "";
    var edd = new Date(eddStr);
    if(isNaN(edd.getTime())) return "";
    // EDD = LMP + 280 days, so LMP = EDD - 280 days
    var lmp = new Date(edd.getTime() - 280 * 86400000);
    var today = new Date();
    today.setHours(0,0,0,0);
    var daysPregnant = Math.floor((today - lmp) / 86400000);
    if(daysPregnant < 0 || daysPregnant > 300) return "";
    var weeks = Math.floor(daysPregnant / 7);
    var days  = daysPregnant % 7;
    return weeks + "+" + days + " weeks";
  }

  /* Calculate gestation string directly from LMP — more accurate than EDD back-calc */
  function calcGestationFromLMP(lmpStr){
    if(!lmpStr) return "";
    var lmp = new Date(lmpStr);
    if(isNaN(lmp.getTime())) return "";
    var today = new Date();
    today.setHours(0,0,0,0);
    var daysPregnant = Math.floor((today - lmp) / 86400000);
    if(daysPregnant < 0 || daysPregnant > 300) return "";
    var weeks = Math.floor(daysPregnant / 7);
    var days  = daysPregnant % 7;
    return weeks + "+" + days + " weeks";
  }

  /* Calculate EDD (YYYY-MM-DD) from LMP using Naegele's rule: LMP + 280 days */
  function calcEDDfromLMP(lmpStr){
    if(!lmpStr) return "";
    var lmp = new Date(lmpStr);
    if(isNaN(lmp.getTime())) return "";
    var edd = new Date(lmp.getTime() + 280 * 86400000);
    // Return as YYYY-MM-DD for <input type="date">
    return edd.toISOString().slice(0, 10);
  }

  /* Format EDD as human-readable — e.g. "14 Mar 2025" */
  function formatEDD(eddStr){
    if(!eddStr) return "";
    var d = new Date(eddStr);
    if(isNaN(d.getTime())) return "";
    return d.toLocaleDateString([], {day:"2-digit", month:"short", year:"numeric"});
  }

  /* Length of stay string from admission ISO timestamp */
  function calcLengthOfStay(admittedIso){
    if(!admittedIso) return "";
    var admitted = new Date(admittedIso);
    if(isNaN(admitted.getTime())) return "";
    var days = Math.floor((Date.now() - admitted.getTime()) / 86400000);
    if(days === 0) return "Admitted today";
    if(days === 1) return "Day 1";
    return "Day " + days;
  }
  function fmtTime(iso){ return new Date(iso).toLocaleString([], {weekday:'short', hour:'2-digit', minute:'2-digit', day:'2-digit', month:'short'}); }
  function fmtTimeShort(iso){ return new Date(iso).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}); }
  function fmtDateShort(iso){ return new Date(iso).toLocaleDateString([], {day:'2-digit', month:'short'}); }
  function escapeHtml(str){
    if(!str) return "";
    return String(str).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
  }

  function getStaffName(){
    return (localStorage.getItem(STAFF_NAME_KEY) || state.staffName || "").trim();
  }
  function setStaffName(name){
    var clean = (name || "").trim();
    localStorage.setItem(STAFF_NAME_KEY, clean);
    var staffBtn = document.getElementById("staffNameBtn");
    if(staffBtn) staffBtn.textContent = clean ? ("👤 " + clean) : "👤 Set name";
  }

  /* ============================================================
     LEAD ACCESS CONTROL
     Default PIN: 1234  (Lead should change it on first use)
     PIN is stored hashed (simple FNV-32) in localStorage.
     Session unlocked flag lives only in memory — resets on reload.
  ============================================================ */
  var LEAD_PIN_KEY  = "ward_board_lead_pin";
  var LEAD_DEFAULT  = "1234";
  var hodUnlocked  = false;

  function fnv32(str){
    var h = 0x811c9dc5;
    for(var i=0;i<str.length;i++){ h ^= str.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return h.toString(16);
  }
  function getStoredPinHash(){
    return localStorage.getItem(LEAD_PIN_KEY) || fnv32(LEAD_DEFAULT);
  }
  function checkPin(pin){
    return fnv32(pin) === getStoredPinHash();
  }
  function savePin(pin){
    localStorage.setItem(LEAD_PIN_KEY, fnv32(pin));
  }

  /* Log an event to state.hodLog (last 30 days rolling) */
  var HOD_LOG_MAX = 500; // cap to prevent Firebase node growing unboundedly

  function hodLog(type, detail, wardName){
    if(!state.hodLog) state.hodLog = [];
    // Rolling 30-day window
    var cutoff = Date.now() - 30*24*60*60*1000;
    state.hodLog = state.hodLog.filter(function(e){ return new Date(e.time).getTime() > cutoff; });
    state.hodLog.push({
      type:   type,
      time:   nowISO(),
      by:     getStaffName() || "?",
      ward:   wardName || (state.wards[activeWardId] ? state.wards[activeWardId].name : ""),
      detail: detail
    });
    // Hard cap: keep only the most recent N entries
    if(state.hodLog.length > HOD_LOG_MAX){
      state.hodLog = state.hodLog.slice(state.hodLog.length - HOD_LOG_MAX);
    }
    // Don't call saveState here — callers will do it
  }

  /* Unlock / Lock */
  function unlockHod(){
    hodUnlocked = true;
    var btn = document.getElementById("hodBtn");
    if(btn){ btn.style.display = ""; btn.textContent = "🔑 Lead ✓"; }
  }
  function lockHod(){
    hodUnlocked = false;
    var btn = document.getElementById("hodBtn");
    if(btn){ btn.style.display = ""; btn.textContent = "🔑 Lead"; }
    var panel = document.getElementById("hodPanelOverlay");
    if(panel) panel.classList.remove("show");
  }

  /* Always show Lead button — clicking opens PIN if locked, panel if unlocked */
  (function(){
    var btn = document.getElementById("hodBtn");
    if(btn){
      btn.style.display = "";
      btn.onclick = function(){
        if(hodUnlocked){ openHodPanel(); }
        else { openHodPin(); }
      };
    }
  })();

  /* PIN modal */
  function openHodPin(){
    var ov = document.getElementById("hodPinOverlay");
    var inp = document.getElementById("hodPinInput");
    var err = document.getElementById("hodPinError");
    if(inp){ inp.value = ""; }
    if(err){ err.style.display="none"; err.textContent=""; }
    if(ov) ov.classList.add("show");
    setTimeout(function(){ if(inp) inp.focus(); }, 120);
  }
  function closeHodPin(){
    var ov = document.getElementById("hodPinOverlay");
    if(ov) ov.classList.remove("show");
  }
  document.getElementById("closeHodPinModal").onclick = closeHodPin;
  document.getElementById("cancelHodPin").onclick    = closeHodPin;
  var _safeEl1 = document.getElementById("hodPinInput"); if(_safeEl1) _safeEl1.addEventListener("keydown", function(e){
    if(e.key==="Enter") document.getElementById("submitHodPin").click();
  });
  var _safeEl2 = document.getElementById("submitHodPin"); if(_safeEl2) _safeEl2.onclick = function(){
    var pin = (document.getElementById("hodPinInput").value || "").trim();
    var err = document.getElementById("hodPinError");
    if(!pin){ err.textContent="Please enter the PIN."; err.style.display="block"; return; }
    if(checkPin(pin)){
      closeHodPin();
      unlockHod();
      openHodPanel();
    } else {
      err.textContent = "❌ Incorrect PIN. Try again.";
      err.style.display = "block";
      document.getElementById("hodPinInput").value = "";
      document.getElementById("hodPinInput").focus();
    }
  };

  /* Lead Panel */
  function openHodPanel(){
    var ov = document.getElementById("hodPanelOverlay");
    if(!ov) return;
    var ti = document.getElementById("hod_appTitle");
    if(ti) ti.value = state.appTitle || "Ward Board";
    renderHodWardList();
    renderHodBedCounts();
    renderHodConsultantList();
    renderLeadWardDeleteList();
    renderWhoAmI();
    autoDeleteInactiveStaff();
    loadStaffList();
    renderHodHistWardFilter();
    renderHodHistory();
    // New features
    renderHodDashboard();
    renderAuditTimeline();
    renderAuditWardFilter();
    renderStaffPerformance();
    loadLosThresholds();
    loadPrivacySettings();
    ov.classList.add("show");
  }

  var _safeEl3 = document.getElementById("closeHodPanel"); if(_safeEl3) _safeEl3.onclick = function(){ document.getElementById("hodPanelOverlay").classList.remove("show"); };
  document.getElementById("hod_lockBtn").onclick    = lockHod;

  /* Save app title */
  var _safeEl4 = document.getElementById("hod_saveTitle"); if(_safeEl4) _safeEl4.onclick = function(){
    var val = (document.getElementById("hod_appTitle").value || "").trim() || "Ward Board";
    state.appTitle = val;
    var el = document.getElementById("appTitle");
    if(el) el.textContent = val;
    saveState();
    var btn = document.getElementById("hod_saveTitle");
    btn.textContent = "✓ Saved"; setTimeout(function(){ btn.textContent = "Save title"; }, 1500);
  };

  /* Bed count per ward */
  function renderHodBedCounts(){
    var container = document.getElementById("hod_bedCountList");
    if(!container) return;
    container.innerHTML = "";
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w) return;
      var row = document.createElement("div");
      row.className = "hod-ward-row";
      var lbl = document.createElement("span");
      lbl.textContent = w.name;
      lbl.style.cssText = "font-size:0.84rem;font-weight:600;flex:1;min-width:100px;";
      var inp = document.createElement("input");
      inp.type = "number"; inp.min = "1"; inp.max = "30";
      inp.value = w.roomCount || ROOMS_PER_WARD;
      inp.style.cssText = "width:70px;text-align:center;";
      var saveBtn = document.createElement("button");
      saveBtn.className = "btn-outline"; saveBtn.textContent = "Save";
      saveBtn.onclick = function(){
        var val = parseInt(inp.value,10);
        if(!val || val < 1 || val > 30) return;
        w.roomCount = val;
        saveState(); render();
        saveBtn.textContent = "✓"; setTimeout(function(){ saveBtn.textContent = "Save"; }, 1200);
      };
      row.appendChild(lbl); row.appendChild(inp); row.appendChild(saveBtn);
      container.appendChild(row);
    });
  }

  /* Consultant / team list */
  function renderHodConsultantList(){
    var container = document.getElementById("hod_consultantList");
    if(!container) return;
    container.innerHTML = "";
    var list = getConsultants();
    if(!list.length){
      container.innerHTML = '<div style="font-size:0.8rem;color:var(--ink-mute);">No consultants defined yet.</div>';
      return;
    }
    list.forEach(function(c, i){
      var row = document.createElement("div");
      row.style.cssText = "display:flex;gap:8px;align-items:center;";
      var lbl = document.createElement("span");
      lbl.textContent = c; lbl.style.cssText = "flex:1;font-size:0.84rem;";
      var del = document.createElement("button");
      del.className = "btn-danger-outline btn-small"; del.textContent = "Remove";
      del.onclick = function(){
        state.consultants.splice(i, 1);
        saveState();
        renderHodConsultantList();
      };
      row.appendChild(lbl); row.appendChild(del);
      container.appendChild(row);
    });
  }

  var _safeEl5 = document.getElementById("hod_addConsultant"); if(_safeEl5) _safeEl5.onclick = function(){
    var inp = document.getElementById("hod_newConsultant");
    var val = (inp.value||"").trim();
    if(!val) return;
    if(!state.consultants) state.consultants = [];
    if(!state.consultants.includes(val)) state.consultants.push(val);
    inp.value = "";
    saveState();
    renderHodConsultantList();
  };
  var _safeEl6 = document.getElementById("hod_newConsultant"); if(_safeEl6) _safeEl6.addEventListener("keydown", function(e){
    if(e.key==="Enter") document.getElementById("hod_addConsultant").click();
  });

  /* Ward rename list */
  function renderHodWardList(){
    var container = document.getElementById("hod_wardList");
    if(!container) return;
    container.innerHTML = "";
    state.wardOrder.forEach(function(id){
      var w = state.wards[id];
      if(!w) return;
      var row = document.createElement("div");
      row.className = "hod-ward-row";
      var inp = document.createElement("input");
      inp.type = "text"; inp.value = w.name; inp.placeholder = "Ward name";
      var saveBtn = document.createElement("button");
      saveBtn.className = "btn-outline"; saveBtn.textContent = "Save";
      saveBtn.onclick = function(){
        var newName = inp.value.trim();
        if(!newName) return;
        w.name = newName;
        saveState();
        renderWardTabs();
        saveBtn.textContent = "✓"; setTimeout(function(){ saveBtn.textContent = "Save"; }, 1200);
      };
      row.appendChild(inp); row.appendChild(saveBtn);
      container.appendChild(row);
    });
  }

  /* History ward filter */
  function renderHodHistWardFilter(){
    var sel = document.getElementById("hod_histWard");
    if(!sel) return;
    sel.innerHTML = '<option value="">All wards</option>';
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w) return;
      var o = document.createElement("option"); o.value = w.name; o.textContent = w.name;
      sel.appendChild(o);
    });
  }

  /* History rendering */
  function renderHodHistory(){
    var container = document.getElementById("hod_histLog");
    if(!container) return;
    var wardFilter = (document.getElementById("hod_histWard")||{}).value || "";
    var typeFilter = (document.getElementById("hod_histType")||{}).value || "";

    // Gather all events: patient history entries + hodLog events
    var events = [];
    var cutoff = Date.now() - 30*24*60*60*1000;

    // From hodLog (admit, discharge, handover)
    if(state.hodLog){
      state.hodLog.forEach(function(e){
        if(new Date(e.time).getTime() < cutoff) return;
        if(wardFilter && e.ward !== wardFilter) return;
        if(typeFilter && e.type !== typeFilter) return;
        events.push(e);
      });
    }

    // From patient progress histories across all wards
    if(!typeFilter || typeFilter === "progress"){
      state.wardOrder.forEach(function(id){
        var w = state.wards[id]; if(!w||!w.rooms) return;
        if(wardFilter && w.name !== wardFilter) return;
        Object.keys(w.rooms).forEach(function(bKey){
          var p = w.rooms[bKey]; if(!p||!Array.isArray(p.history)) return;
          p.history.forEach(function(h){
            if(!h.time || new Date(h.time).getTime() < cutoff) return;
            events.push({
              type:"progress", time:h.time, by:h.updatedBy||"?",
              ward:w.name,
              detail: (p.name||bKey) + " — Acuity: " + (h.acuity||"?") +
                      (h.situation ? " | " + h.situation.slice(0,80) : "") +
                      (h.plan      ? " | Plan: " + h.plan.slice(0,60) : "")
            });
          });
        });
      });
    }

    // Sort newest first
    events.sort(function(a,b){ return new Date(b.time) - new Date(a.time); });

    if(events.length === 0){
      container.innerHTML = '<div class="hist-empty">No entries found in the last 30 days.</div>';
      return;
    }

    var html = "";
    events.forEach(function(e){
      html += '<div class="hist-entry">' +
        '<div class="hist-entry-top">' +
          '<span><span class="hist-entry-type '+e.type+'">'+e.type+'</span> ' +
          '<span class="hist-entry-who">'+escapeHtml(e.by)+'</span></span>' +
          '<span class="hist-entry-time">'+fmtTime(e.time)+'</span>' +
        '</div>' +
        '<div class="hist-entry-top" style="margin-top:2px;">' +
          '<span class="hist-entry-ward">'+escapeHtml(e.ward||"")+'</span>' +
        '</div>' +
        (e.detail ? '<div class="hist-entry-body">'+escapeHtml(e.detail)+'</div>' : '') +
        '</div>';
    });
    container.innerHTML = html;
  }

  // Re-render history when filters change
  var _safeEl7 = document.getElementById("hod_histWard"); if(_safeEl7) _safeEl7.addEventListener("change", renderHodHistory);
  var _safeEl8 = document.getElementById("hod_histType"); if(_safeEl8) _safeEl8.addEventListener("change", renderHodHistory);

  /* Change PIN */
  var _safeEl9 = document.getElementById("hod_savePin"); if(_safeEl9) _safeEl9.onclick = function(){
    var np  = (document.getElementById("hod_newPin").value  ||"").trim();
    var cp  = (document.getElementById("hod_confirmPin").value||"").trim();
    var msg = document.getElementById("hod_pinMsg");
    if(!np || np.length < 4){ msg.textContent="PIN must be at least 4 digits."; msg.style.color=var_red(); msg.style.display="block"; return; }
    if(np !== cp){ msg.textContent="PINs do not match."; msg.style.color=var_red(); msg.style.display="block"; return; }
    savePin(np);
    document.getElementById("hod_newPin").value = "";
    document.getElementById("hod_confirmPin").value = "";
    msg.textContent = "✓ PIN updated successfully."; msg.style.color="var(--accent)"; msg.style.display="block";
    setTimeout(function(){ msg.style.display="none"; }, 2500);
  };
  function var_red(){ return "var(--red)"; }

  /* ============================================================ */

  /* ============================================================
     OVERFLOW MENU
  ============================================================ */
  var overflowBtn  = document.getElementById("overflowBtn");
  var overflowMenu = document.getElementById("overflowMenu");
  if(overflowBtn){
    overflowBtn.onclick = function(e){
      e.stopPropagation();
      var open = overflowMenu.style.display !== "none";
      if(!open){
        var rect = overflowBtn.getBoundingClientRect();
        overflowMenu.style.top  = (rect.bottom + 6) + "px";
        overflowMenu.style.right = (window.innerWidth - rect.right) + "px";
      }
      overflowMenu.style.display = open ? "none" : "block";
    };
  }
  document.addEventListener("click", function(e){
    if(overflowMenu && !overflowMenu.contains(e.target) && e.target !== overflowBtn){
      overflowMenu.style.display = "none";
    }
    // Also close any bed more menus
    if(!e.target.closest(".bed-more-menu") && !e.target.textContent.includes("⋯")){
      document.querySelectorAll(".bed-more-menu").forEach(function(m){ m.style.display="none"; });
    }
  });
  // Wire overflow menu items to close menu after click
  if(overflowMenu){
    overflowMenu.querySelectorAll("button").forEach(function(btn){
      btn.addEventListener("click", function(){ overflowMenu.style.display = "none"; });
    });
  }

  /* ============================================================
     CLOUD DOT STATUS
  ============================================================ */
  function setCloudDot(status){ // 'connecting' | 'live' | 'error'
    var dot = document.getElementById("cloudDot");
    var statusEl = document.getElementById("cloudStatus");
    if(!dot) return;
    if(status === "live"){
      dot.style.background = "#4ade80";
      dot.title = "Live sync active";
      if(statusEl) statusEl.textContent = "⚡ Live sync active";
    } else if(status === "error"){
      dot.style.background = "#f87171";
      dot.title = "Sync error";
      if(statusEl) statusEl.textContent = "❌ Sync error";
    } else {
      dot.style.background = "rgba(255,255,255,0.3)";
      dot.title = "Connecting…";
      if(statusEl) statusEl.textContent = "☁️ Connecting…";
    }
  }
  window.setCloudDot = setCloudDot;

  /* ============================================================
     SKELETON LOADER
  ============================================================ */
  var _firstLoad = true;
  document.body.classList.add("first-load");
  function showSkeleton(){ if(_firstLoad){ document.getElementById("skeletonLoader").style.display="grid"; document.getElementById("grid").style.display="none"; } }
  function hideSkeleton(){
    _firstLoad=false;
    document.getElementById("skeletonLoader").style.display="none";
    document.getElementById("grid").style.display="";
    // Remove first-load class after animation completes
    setTimeout(function(){ document.body.classList.remove("first-load"); }, 500);
  }
  showSkeleton();

  /* ============================================================
     ACUITY SUMMARY BAR
  ============================================================ */
  function renderAcuitySummaryBar(urgentCount, reviewCount, stableCount){
    var bar = document.getElementById("acuitySummaryBar");
    if(!bar) return;
    var total = urgentCount + reviewCount + stableCount;
    bar.innerHTML =
      '<div class="acuity-seg seg-total'+(activeAcuityFilter===''?' active':'')+'" id="segTotal">' +
        '<span class="seg-n">'+total+'</span><span class="seg-l">Total</span>' +
      '</div>' +
      '<div class="acuity-seg seg-urgent'+(activeAcuityFilter==="urgent"?" active":"")+'" id="segUrgent">' +
        '<span class="acuity-dot-sm urgent"></span><span class="seg-n">'+urgentCount+'</span><span class="seg-l">Urgent</span>' +
      '</div>' +
      '<div class="acuity-seg seg-review'+(activeAcuityFilter==="review"?" active":"")+'" id="segReview">' +
        '<span class="acuity-dot-sm review"></span><span class="seg-n">'+reviewCount+'</span><span class="seg-l">Review</span>' +
      '</div>' +
      '<div class="acuity-seg seg-stable'+(activeAcuityFilter==="stable"?" active":"")+'" id="segStable">' +
        '<span class="acuity-dot-sm stable"></span><span class="seg-n">'+stableCount+'</span><span class="seg-l">Stable</span>' +
      '</div>';
    var acts = {segTotal:"", segUrgent:"urgent", segReview:"review", segStable:"stable"};
    Object.keys(acts).forEach(function(id){
      var el = document.getElementById(id);
      if(el) el.onclick = function(){
        activeAcuityFilter = (activeAcuityFilter === acts[id]) ? "" : acts[id];
        render();
      };
    });
  }

  /* ============================================================
     COMPACT / FULL VIEW TOGGLE
  ============================================================ */
  var VIEW_KEY = "wb_view";
  function applyView(v){
    document.body.classList.toggle("view-compact", v==="compact");
    localStorage.setItem(VIEW_KEY, v);
    var fb = document.getElementById("viewFull");
    var cb = document.getElementById("viewCompact");
    if(fb){ fb.classList.toggle("active", v!=="compact"); }
    if(cb){ cb.classList.toggle("active", v==="compact"); }
  }
  applyView(localStorage.getItem(VIEW_KEY)||"full");
  var _safeEl10 = document.getElementById("viewFull"); if(_safeEl10) _safeEl10.onclick = function(){ applyView("full"); };
  var _safeEl11 = document.getElementById("viewCompact"); if(_safeEl11) _safeEl11.onclick = function(){ applyView("compact"); };

  /* ============================================================
     WARD TAB FADE TRANSITION
  ============================================================ */
  var _origSwitchWard = function(id){
    var grid = document.getElementById("grid");
    if(grid) grid.classList.add("fading");
    setTimeout(function(){
      activeWardId = id;
      // Pre-select Labour type when switching to the Labour Room
      var w = state.wards[id];
      if(w && (w.isLabourWard || id === "ward_labour")){
        selectedType = "labour";
      }
      render();
      if(grid){ grid.classList.remove("fading"); }
    }, 120);
  };

  /* ============================================================
     HAPTIC FEEDBACK
  ============================================================ */
  function haptic(type){
    if(!navigator.vibrate) return;
    if(type === "success") navigator.vibrate(10);
    else if(type === "urgent") navigator.vibrate([10,40,10]);
    else if(type === "error") navigator.vibrate([40,20,40]);
  }
  window.haptic = haptic;

  /* ============================================================
     SAVE SUCCESS FLASH on bed card
  ============================================================ */
  function flashCard(room, bed){
    var cards = document.querySelectorAll("[data-room='"+room+"'][data-bed='"+bed+"']");
    cards.forEach(function(c){
      c.classList.remove("save-flash");
      void c.offsetWidth; // reflow to restart animation
      c.classList.add("save-flash");
      setTimeout(function(){ c.classList.remove("save-flash"); }, 700);
    });
    haptic("success");
  }
  window.flashCard = flashCard;

  /* ============================================================
     SWIPE TO DISMISS MODALS
  ============================================================ */
  (function(){
    var startY = 0, startX = 0, swipeTarget = null;
    document.addEventListener("touchstart", function(e){
      // Only trigger swipe from the modal-swipe-bar or modal-head (not scrollable body)
      var bar = e.target.closest(".modal-swipe-bar, .modal-head");
      if(!bar) return;
      swipeTarget = e.target.closest(".overlay");
      startY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
    }, {passive: true});
    document.addEventListener("touchend", function(e){
      if(!swipeTarget) return;
      var dy = e.changedTouches[0].clientY - startY;
      var dx = Math.abs(e.changedTouches[0].clientX - startX);
      if(dy > 50 && dx < 50 && swipeTarget.classList.contains("show")){
        swipeTarget.classList.remove("show");
      }
      swipeTarget = null;
    }, {passive: true});
  })();

  /* ============================================================
     FIREBASE AUTH UI
  ============================================================ */
  var _authMode = "signin"; // "signin" | "register"

  /* ============================================================
     PENDING APPROVAL SCREEN
  ============================================================ */
  window.showPendingScreen = function(user){
    // Hide login, show pending
    var loginOv = document.getElementById("authOverlay");
    var pendOv  = document.getElementById("pendingOverlay");
    if(loginOv) loginOv.classList.remove("show");
    if(pendOv)  pendOv.classList.add("show");
    // Show user info
    var info = document.getElementById("pendingUserInfo");
    if(info) info.innerHTML =
      '<strong>'+escapeHtml(user.displayName||"—")+'</strong><br>'+
      escapeHtml(user.email||"");
  };

  var _safeEl12 = document.getElementById("pendingSignOutBtn"); if(_safeEl12) _safeEl12.onclick = function(){
    if(window.firebaseAuth) window.firebaseAuth.signOut().then(function(){
      document.getElementById("pendingOverlay").classList.remove("show");
    });
  };
  var _safeEl13 = document.getElementById("pendingRefreshBtn"); if(_safeEl13) _safeEl13.onclick = function(){
    // Force a page reload to re-trigger auth state check
    location.reload();
  };

  /* ============================================================
     STAFF MANAGEMENT (Lead panel)
  ============================================================ */
  /* ── Role definitions — must be before renderStaffMgmt ── */
  var ROLE_DEFS = {
    lead: {
      label:"🔑 Dept Head / Lead", level:5,
      canAdmit:true, canDischarge:true, canEditAny:true, canApprove:true, canDeactivate:true, canChangePin:true,
      desc:"Full authority over the department. Manages all staff, wards, and clinical decisions. Signs off handovers. Changes the Lead PIN. Approves and removes all staff.",
      can:["Admit & discharge patients","Edit any patient record","Approve & reject staff","Remove staff access","Assign roles to staff","Sign off handovers","Change Lead PIN","Access all wards","View statistics & audit log","Export backup"],
      cannot:["Nothing — full access"]
    },
    unit_head: {
      label:"🏢 Unit Head", level:5,
      canAdmit:true, canDischarge:true, canEditAny:true, canApprove:true, canDeactivate:true, canChangePin:true,
      desc:"Manages a specific ward or unit. Same clinical authority as Dept Head within their unit. Can approve staff and manage ward operations.",
      can:["Admit & discharge patients","Edit any patient record","Approve staff in their unit","Remove staff access","Assign roles","Sign off handovers","Access all wards","Change Lead PIN"],
      cannot:["Nothing — same as Dept Head"]
    },
    consultant: {
      label:"👨‍⚕️ Consultant", level:3,
      canAdmit:true, canDischarge:true, canEditAny:true, canApprove:true, canDeactivate:false, canChangePin:false,
      desc:"Senior clinical staff. Full clinical write access across all patients. Can approve junior staff but cannot remove anyone or change the PIN.",
      can:["Admit & discharge patients","Edit any patient record","Update acuity & flags","Approve pending staff","View all wards","Generate handover"],
      cannot:["Remove staff access","Change Lead PIN","Delete staff records"]
    },
    senior: {
      label:"🩻 Senior", level:3,
      canAdmit:true, canDischarge:true, canEditAny:true, canApprove:true, canDeactivate:false, canChangePin:false,
      desc:"Senior Registrar or Senior Nurse. Full clinical access to admit, discharge and edit patients. Can approve junior staff registrations.",
      can:["Admit & discharge patients","Edit any patient record","Update acuity & flags","Approve pending staff","Add clinical notes"],
      cannot:["Remove staff access","Change Lead PIN","Delete staff records"]
    },
    staff: {
      label:"👤 Staff", level:1,
      canAdmit:true, canDischarge:true, canEditAny:false, canApprove:false, canDeactivate:false, canChangePin:false,
      desc:"House Officer, Nurse, or Midwife. Can admit and discharge patients. Cannot edit existing patient records or manage other staff.",
      can:["Admit new patients","Discharge patients","View all patients on the board","Add notes to their own patients"],
      cannot:["Edit existing patient records","Change acuity or flags on existing patients","Approve or manage staff","Access Lead Panel","Change PIN"]
    }
  };
  function getRoleDef(role){ return ROLE_DEFS[role] || ROLE_DEFS.staff; }
  function getRoleLabel(role){ return getRoleDef(role).label; }
  function canCurrentUserDo(action){ return !!(getRoleDef(localStorage.getItem("wb_my_role")||"staff")[action]); }

  window.showRoleInfo = function(role) {
    var d = getRoleDef(role);
    if(!d) return;
    var existing = document.getElementById("roleInfoModal");
    if(existing) existing.remove();

    var modal = document.createElement("div");
    modal.id = "roleInfoModal";
    modal.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:600;display:flex;align-items:center;justify-content:center;padding:16px;";
    modal.innerHTML =
      '<div style="background:var(--card);border-radius:14px;width:100%;max-width:420px;max-height:80vh;overflow-y:auto;box-shadow:0 20px 60px rgba(0,0,0,0.3);">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--card);">' +
          '<div>' +
            '<div style="font-size:1.1rem;font-weight:800;color:var(--ink);">' + d.label + '</div>' +
          '</div>' +
          '<button onclick="document.getElementById(\'roleInfoModal\').remove()" style="background:none;border:none;font-size:1.3rem;cursor:pointer;color:var(--ink-soft);padding:4px 8px;">✕</button>' +
        '</div>' +
        '<div style="padding:16px 18px;">' +
          '<p style="font-size:0.85rem;color:var(--ink-soft);line-height:1.6;margin-bottom:16px;">' + escapeHtml(d.desc) + '</p>' +
          '<div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent);margin-bottom:8px;">✅ Can do</div>' +
          '<ul style="list-style:none;padding:0;margin:0 0 16px;display:flex;flex-direction:column;gap:6px;">' +
            d.can.map(function(c){ return '<li style="font-size:0.83rem;color:var(--ink);display:flex;gap:8px;"><span style="color:var(--accent);flex-shrink:0;">✓</span>' + escapeHtml(c) + '</li>'; }).join("") +
          '</ul>' +
          '<div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--red);margin-bottom:8px;">✗ Cannot do</div>' +
          '<ul style="list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:6px;">' +
            d.cannot.map(function(c){ return '<li style="font-size:0.83rem;color:var(--ink-soft);display:flex;gap:8px;"><span style="color:var(--red);flex-shrink:0;">✗</span>' + escapeHtml(c) + '</li>'; }).join("") +
          '</ul>' +
        '</div>' +
      '</div>';

    modal.onclick = function(e){ if(e.target === modal) modal.remove(); };
    document.body.appendChild(modal);
  };

  /* Auto-delete inactive staff after 24 hours */
  function autoDeleteInactiveStaff(){
    if(!window.firebaseAuth || !window.firebaseAuth.loadAllStaff) return;
    var cutoff = Date.now() - (24 * 60 * 60 * 1000); // 24 hours ago
    window.firebaseAuth.loadAllStaff().then(function(allStaff){
      var toDelete = Object.values(allStaff).filter(function(s){
        return s.status === "inactive" && s.deactivatedAt && s.uid &&
               new Date(s.deactivatedAt).getTime() < cutoff;
      });
      toDelete.forEach(function(s){
        window.firebaseAuth.removeStaffRecord(s.uid).then(function(){
          console.log("[Auto-delete] Removed inactive staff:", s.name, s.uid);
          hodLog("auto-delete", "Auto-deleted after 24h inactive: " + (s.name || s.uid), "Staff");
          saveState();
        }).catch(function(err){
          console.warn("[Auto-delete] Failed to remove", s.uid, err && err.message);
        });
      });
      if(toDelete.length) console.log("[Auto-delete] Processed", toDelete.length, "inactive staff record(s).");
    }).catch(function(err){
      console.warn("[Auto-delete] Could not load staff list:", err && err.message);
    });
  }

  function renderWhoAmI(){
    var card = document.getElementById("whoAmICard");
    var list = document.getElementById("roleHierarchyList");
    if(!card) return;

    var myRole = localStorage.getItem("wb_my_role") || "staff";
    var myName = getStaffName() || "Unknown";
    var def    = getRoleDef(myRole);

    // My card
    card.innerHTML =
      '<div style="font-size:1rem;font-weight:800;color:var(--ink);margin-bottom:4px;">' + escapeHtml(myName) + '</div>' +
      '<div style="font-size:0.9rem;font-weight:600;color:var(--accent);margin-bottom:10px;">' + def.label + '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;">' +
      _permBadge("Admit patients",    def.canAdmit) +
      _permBadge("Discharge",         def.canDischarge) +
      _permBadge("Edit any patient",  def.canEditAny) +
      _permBadge("Approve staff",     def.canApprove) +
      _permBadge("Remove staff",      def.canDeactivate) +
      _permBadge("Change Lead PIN",   def.canChangePin) +
      '</div>';

    // Role hierarchy list
    if(list){
      var order = ["lead","unit_head","consultant","senior","staff"];
      list.innerHTML = order.map(function(r){
        var d = ROLE_DEFS[r];
        var isMe = r === myRole;
        var canAssign = def.level > d.level;
        return '<div style="display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;background:' +
          (isMe ? "var(--accent-soft)" : "var(--paper)") + ';border:1px solid ' +
          (isMe ? "var(--accent)" : "var(--line)") + ';">' +
          '<span style="font-size:0.85rem;flex:1;font-weight:' + (isMe?"700":"500") + ';color:var(--ink);">' + d.label + '</span>' +
          (isMe ? '<span style="font-size:0.65rem;font-weight:700;background:var(--accent);color:#fff;padding:2px 7px;border-radius:100px;">YOU</span>' : '') +
          (canAssign ? '<span style="font-size:0.68rem;color:var(--accent);">← you can assign</span>' : '') +
          '<button onclick="window.showRoleInfo(\''+r+'\')" style="background:none;border:1px solid var(--line);border-radius:100px;color:var(--ink-mute);font-size:0.65rem;padding:1px 7px;cursor:pointer;margin-left:auto;">ℹ️</button>' +
          '</div>';
      }).join("");
    }
  }

  function _permBadge(label, allowed){
    return '<div style="font-size:0.72rem;padding:3px 6px;border-radius:5px;background:' +
      (allowed ? "rgba(13,122,104,0.1)" : "rgba(0,0,0,0.04)") + ';color:' +
      (allowed ? "var(--accent)" : "var(--ink-mute)") + ';">' +
      (allowed ? "✓ " : "✗ ") + label + '</div>';
  }

  var STATUS_LABELS = {
    pending:  { label:"⏳ Pending",   color:"var(--amber)",  bg:"var(--amber-soft)"  },
    approved: { label:"✓ Approved",  color:"var(--accent)",  bg:"var(--accent-soft)" },
    inactive: { label:"✕ Inactive",  color:"var(--red)",     bg:"var(--red-soft)"    },
    rejected: { label:"✕ Rejected",  color:"var(--red)",     bg:"var(--red-soft)"    },
  };

  function renderStaffMgmt(staffData){
    var container = document.getElementById("staffMgmtList");
    var badge     = document.getElementById("pendingBadge");
    if(!container) return;

    var entries = Object.values(staffData||{});
    if(!entries.length){
      container.innerHTML = '<div style="font-size:0.82rem;color:var(--ink-mute);padding:8px 0;">No staff registered yet.</div>';
      if(badge) badge.style.display = "none";
      return;
    }

    // Sort: pending first, then approved, then inactive/rejected
    var order = {pending:0, approved:1, inactive:2, rejected:3};
    entries.sort(function(a,b){ return (order[a.status]||9)-(order[b.status]||9); });

    var pendingCount = entries.filter(function(e){ return e.status==="pending"; }).length;
    if(badge){
      badge.textContent = pendingCount > 0 ? pendingCount+" awaiting" : "";
      badge.style.display = pendingCount > 0 ? "inline" : "none";
    }

    container.innerHTML = "";
    entries.forEach(function(s){
      var st = STATUS_LABELS[s.status] || STATUS_LABELS.pending;
      var row = document.createElement("div");
      row.style.cssText = "border:1px solid var(--line);border-radius:var(--r-md);padding:10px 12px;";

      var sRole = s.role || "staff";
      var roleLabel = getRoleLabel ? getRoleLabel(sRole) : sRole;
      var ncReq = s.nameChangeRequest && s.nameChangeRequest.status === "pending";
      var nameHtml = '<div style="font-weight:600;font-size:0.86rem;">'+escapeHtml(s.name||"Unknown")+
        (s.status==="inactive"?' <span style="font-size:0.68rem;color:var(--red);font-weight:400;">(inactive)</span>':'')+
        '</div>'+
        '<div style="font-size:0.72rem;color:var(--ink-mute);">'+escapeHtml(s.email||"")+'</div>'+
        '<div style="font-size:0.72rem;color:var(--accent);margin-top:2px;display:flex;align-items:center;gap:6px;">'+
          escapeHtml(roleLabel)+
          '<button onclick="window.showRoleInfo(\''+sRole+'\')" style="background:none;border:1px solid var(--accent);border-radius:100px;color:var(--accent);font-size:0.6rem;padding:0px 5px;cursor:pointer;line-height:1.6;">ℹ️ duties</button>'+
        '</div>'+
        (ncReq?'<div style="font-size:0.68rem;color:var(--amber);margin-top:2px;">⏳ Name change request: "'+escapeHtml(s.nameChangeRequest.requested)+'"</div>':'')+
        (s.requestedAt?'<div style="font-size:0.68rem;color:var(--ink-mute);">Registered: '+fmtDateShort(s.requestedAt)+'</div>':'')+
        (s.approvedBy?'<div style="font-size:0.68rem;color:var(--accent);">Approved by: '+escapeHtml(s.approvedBy)+'</div>':'')+
        (s.deactivatedBy?'<div style="font-size:0.68rem;color:var(--red);">Removed by: '+escapeHtml(s.deactivatedBy)+'</div>':'');

      var statusBadge = '<span style="font-size:0.65rem;font-weight:700;padding:2px 7px;border-radius:20px;background:'+st.bg+';color:'+st.color+';">'+st.label+'</span>';

      // Role selector (shown for pending AND approved)
      var roleOptions = Object.keys(ROLE_DEFS).map(function(r){
        return '<option value="'+r+'"'+(r===(s.role||"staff")?" selected":"")+'>'+ROLE_DEFS[r].label+'</option>';
      }).join("");
      var roleSelect = '<select class="staff-role-select" data-uid="'+escapeHtml(s.uid)+'" data-name="'+escapeHtml(s.name||"")+'" style="font-size:0.78rem;padding:5px 8px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer;font-family:inherit;max-width:160px;">'+roleOptions+'</select>';

      var btns = '<div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center;">';
      if(s.status === "pending"){
        btns += roleSelect;
        btns += '<button class="btn-primary btn-small" data-action="approve" data-uid="'+escapeHtml(s.uid)+'">✓ Approve</button>';
        btns += '<button class="btn-danger-outline btn-small" data-action="reject" data-uid="'+escapeHtml(s.uid)+'">✕ Reject</button>';
      } else if(s.status === "approved"){
        btns += roleSelect;
        btns += '<button class="btn-danger-outline btn-small" data-action="deactivate" data-uid="'+escapeHtml(s.uid)+'" data-name="'+escapeHtml(s.name||"")+'">Remove</button>';
        if(ncReq) btns += '<button class="btn-outline btn-small" data-action="approveNameChange" data-uid="'+escapeHtml(s.uid)+'" data-name="'+escapeHtml((s.nameChangeRequest||{}).requested||"")+'">✓ Name</button>';
      } else if(s.status === "inactive" || s.status === "rejected"){
        btns += '<button class="btn-danger-outline btn-small" data-action="deleteStaff" data-uid="'+escapeHtml(s.uid)+'" data-name="'+escapeHtml(s.name||"")+'">🗑 Delete permanently</button>';
        btns += '<button class="btn-outline btn-small" data-action="reactivate" data-uid="'+escapeHtml(s.uid)+'">↺ Reactivate</button>';
      }
      btns += '</div>';

      row.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">'+
          '<div>'+nameHtml+'</div>'+
          statusBadge+
        '</div>'+btns;

      // Wire buttons
      row.querySelectorAll("button[data-action]").forEach(function(btn){
        btn.onclick = function(){
          var action = btn.dataset.action;
          var uid    = btn.dataset.uid;
          var name   = btn.dataset.name || "this staff member";
          if(!window.firebaseAuth) return;

          if(action === "approve"){
            btn.textContent = "Approving…"; btn.disabled = true;
            // Read selected role from the dropdown in the same row
            var roleDropdown = btn.closest("div").querySelector(".staff-role-select");
            var selectedRole = roleDropdown ? roleDropdown.value : "staff";
            window.firebaseAuth.approveStaff(uid).then(function(){
              return window.firebaseAuth.setStaffRole(uid, selectedRole);
            }).then(function(){
              showToast("✅ " + escapeHtml(s.name||name) + " approved as " + getRoleLabel(selectedRole));
              hodLog("approve", "Approved: " + (s.name||name) + " as " + getRoleLabel(selectedRole), "Staff");
              setTimeout(function(){ loadStaffList(); }, 800);
            }).catch(function(e){ showToast("Error: "+e.message); btn.disabled=false; });

          } else if(action === "reject"){
            showConfirm("Reject request", "Reject access request from "+name+"?", "Reject", "btn-danger-outline", function(){
              window.firebaseAuth.rejectStaff(uid).then(function(){
                showToast("Request rejected");
                loadStaffList();
              });
            });

          } else if(action === "deactivate"){
            showConfirm(
              "Remove access",
              "Remove " + name + "'s access? They will be signed out automatically within 30 seconds.",
              "Remove access",
              "btn-danger-outline",
              function(){
                console.log("[Deactivate] Attempting to deactivate uid:", uid, "name:", name);
                if(!window.firebaseAuth || !window.firebaseAuth.deactivateStaff){
                  showToast("⚠️ Firebase not ready. Try refreshing.");
                  return;
                }
                window.firebaseAuth.deactivateStaff(uid, name).then(function(){
                  console.log("[Deactivate] Success for uid:", uid);
                  showToast("✅ " + escapeHtml(name) + " removed");
                  hodLog("edit", "Staff access removed: " + name, "Admin");
                  saveState();
                  var container = document.getElementById("staffMgmtList");
                  if(container) container.innerHTML = '<div style="font-size:0.8rem;color:var(--ink-mute);padding:8px;">Updating list…</div>';
                  setTimeout(function(){ loadStaffList(); }, 800);
                }).catch(function(e){
                  console.error("[Deactivate] FAILED:", e.code, e.message, e);
                  showToast("⚠️ Remove failed: " + (e.message || e.code || "Unknown error"));
                });
              }
            );

          } else if(action === "reactivate"){
            // Use reactivateStaff (not approveStaff) so stale deactivatedAt/By fields are cleared
            var reactivateFn = window.firebaseAuth.reactivateStaff || window.firebaseAuth.approveStaff;
            reactivateFn(uid).then(function(){
              showToast("✓ "+escapeHtml(s.name||name)+" reactivated");
              hodLog("reactivate", "Reactivated: " + (s.name||uid), "Staff");
              setTimeout(function(){ loadStaffList(); }, 800);
            }).catch(function(err){
              showToast("❌ Could not reactivate: " + (err && err.message ? err.message : "unknown error"));
            });

          } else if(action === "deleteStaff"){
            // Double confirmation — first warning
            showConfirm(
              "⚠️ Delete permanently",
              "This will completely remove " + name + " from the system. Their name will remain in patient history but they cannot be recovered. Are you sure?",
              "Yes, delete permanently",
              "btn-danger-outline",
              function(){
                // Second confirmation
                showConfirm(
                  "Final confirmation",
                  "Last chance — permanently delete " + name + "? This cannot be undone.",
                  "Delete now",
                  "btn-danger-outline",
                  function(){
                    window.firebaseAuth.removeStaffRecord(uid).then(function(){
                      showToast("🗑 " + escapeHtml(name) + " permanently deleted");
                      hodLog("delete", "Staff permanently deleted: " + name, "Staff");
                      setTimeout(function(){ loadStaffList(); }, 800);
                    }).catch(function(e){ showToast("Error: " + e.message); });
                  }
                );
              }
            );

          } else if(action === "assignRole"){
            var currentRole = btn.dataset.role || "staff";
            if(window.assignStaffRole) window.assignStaffRole(uid, name, currentRole);

          } else if(action === "approveNameChange"){
            var newName = btn.dataset.name || "";
            showConfirm("Approve name change", "Change " + (s.name||"staff") + "'s name to \"" + newName + "\"?", "Approve", "btn-primary", function(){
              window.firebaseAuth.approveNameChange(uid, newName).then(function(){
                showToast("✅ Name changed to " + newName);
                hodLog("nameChange", (s.name||"Staff") + " → " + newName, "Staff");
                loadStaffList();
              }).catch(function(e){ showToast("Error: " + e.message); });
            });
          }
        };
      });

      // Wire inline role select
      var roleSelect = row.querySelector(".staff-role-select");
      if(roleSelect) roleSelect.onchange = function(){
        var newRole = roleSelect.value;
        var sName   = roleSelect.getAttribute("data-name");
        var sUid    = roleSelect.getAttribute("data-uid");
        if(window.firebaseAuth && window.firebaseAuth.setStaffRole){
          window.firebaseAuth.setStaffRole(sUid, newRole).then(function(){
            showToast("✅ " + escapeHtml(sName) + " → " + getRoleLabel(newRole));
            hodLog("roleChange", escapeHtml(sName) + " assigned: " + getRoleLabel(newRole), "Staff");
          }).catch(function(e){ showToast("Error: " + e.message); });
        }
      };

      container.appendChild(row);
    });
  }

  function loadStaffList(){
    var container = document.getElementById("staffMgmtList");
    if(!container) return;
    if(!window.firebaseAuth || !window.firebaseAuth.loadAllStaff){
      container.innerHTML = '<div style="font-size:0.82rem;color:var(--ink-mute);">Sign in to manage staff.</div>';
      return;
    }
    container.innerHTML = '<div style="font-size:0.82rem;color:var(--ink-mute);padding:8px 0;">Loading…</div>';
    window.firebaseAuth.loadAllStaff().then(function(data){
      renderStaffMgmt(data);
    }).catch(function(e){
      container.innerHTML = '<div style="font-size:0.82rem;color:var(--red);">Error loading staff: '+escapeHtml(e.message||"")+'</div>';
    });
  }

  document.getElementById("refreshStaffBtn").onclick = loadStaffList;

  /* Called by firebase-sync.js when auth state is logged out */
  window.showLoginModal = function(){
    if(window._hideLoading) window._hideLoading();
    var appContent = document.getElementById("appContent");
    if(appContent) appContent.style.display = "none";
    var overlay = document.getElementById("authOverlay");
    if(overlay) overlay.classList.add("show");
    // Pre-fill email if previously used
    var savedEmail = localStorage.getItem("wb_last_email");
    var emailEl = document.getElementById("authEmail");
    if(emailEl && savedEmail) emailEl.value = savedEmail;
    clearAuthError();
  };

  /* Called by firebase-sync.js when user logs in successfully */
  window.onAuthReady = function(user, data){
    if(window._hideLoading) window._hideLoading();
    var authOv = document.getElementById("authOverlay");
    var pendOv = document.getElementById("pendingOverlay");
    if(authOv) authOv.classList.remove("show");
    if(pendOv) pendOv.classList.remove("show");
    var appContent = document.getElementById("appContent");
    if(appContent) appContent.style.display = "block";
    // Store role, hospitalId, deptId for permission checks + future multi-org routing
    if(data && data.role)       localStorage.setItem("wb_my_role",     data.role);
    if(data && data.hospitalId) localStorage.setItem("wb_hospital_id", data.hospitalId);
    if(data && data.deptId)     localStorage.setItem("wb_dept_id",     data.deptId);
    if(user && user.uid) startSessionWatch(user.uid);
    // Sync display name into app's staff name system
    var displayName = user.displayName || user.email.split("@")[0];
    setStaffName(displayName);
    var btn = document.getElementById("staffNameBtn");
    if(btn) btn.textContent = "👤 " + displayName;
    // Save email for next login
    localStorage.setItem("wb_last_email", user.email);
    // Request FCM token if notifications granted
    if(Notification.permission === "granted" && window.requestFCMToken){
      window.requestFCMToken().catch(function(e){ console.warn("FCM token error:", e); });
    }
    console.log("[Auth] Signed in as:", displayName);
  };

  /* ── Pending approval screen ─────────────────────────────── */
  window.showPendingScreen = function(user){
    if(window._hideLoading) window._hideLoading();
    var appContent = document.getElementById("appContent");
    if(appContent) appContent.style.display = "none";
    var loginOv = document.getElementById("authOverlay");
    if(loginOv) loginOv.classList.remove("show");
    // Show pending overlay
    var pendOv = document.getElementById("pendingOverlay");
    if(pendOv) pendOv.classList.add("show");
    // Fill user info
    var info = document.getElementById("pendingUserInfo");
    if(info) info.innerHTML =
      '<div style="margin-bottom:4px;"><strong>Name:</strong> '+escapeHtml(user.displayName||"—")+'</div>'+
      '<div style="margin-bottom:4px;"><strong>Email:</strong> '+escapeHtml(user.email)+'</div>'+
      '<div style="font-size:0.75rem;color:var(--ink-mute);">Share this email with the Ward Lead to request approval.</div>';
  };

  var pendingSignOutBtn = document.getElementById("pendingSignOutBtn");
  if(pendingSignOutBtn){
    pendingSignOutBtn.onclick = function(){
      if(window._approvalPoll) clearInterval(window._approvalPoll);
      if(window.firebaseAuth) window.firebaseAuth.signOut();
      var pendOv = document.getElementById("pendingOverlay");
      if(pendOv) pendOv.classList.remove("show");
    };
  }

  /* ── Google sign-in button ───────────────────────────────── */
  var googleBtn = document.getElementById("authGoogleBtn");
  if(googleBtn){
    googleBtn.onclick = function(){
      clearAuthError();
      googleBtn.textContent = "Signing in…";
      googleBtn.disabled = true;
      if(window.firebaseAuth && window.firebaseAuth.signInWithGoogle){
        window.firebaseAuth.signInWithGoogle()
          .then(function(){
            googleBtn.innerHTML = 'Continue with Google';
            googleBtn.disabled = false;
          })
          .catch(function(err){
            googleBtn.innerHTML = 'Continue with Google';
            googleBtn.disabled = false;
            if(err.code !== "auth/popup-closed-by-user"){
              showAuthError("Google sign-in failed: " + (err.message||err.code));
            }
          });
      }
    };
  }

  /* ── Staff management (Lead panel) ──────────────────────── */
  /* renderStaffMgmt(data) is defined above at line ~689 and called by loadStaffList() */

  /* Watch for pending staff in real time — updates badge on Lead button */
  setTimeout(function(){
    if(window.firebaseAuth && window.firebaseAuth.watchPendingStaff){
      var _lastPendingCount = 0;
      window.firebaseAuth.watchPendingStaff(function(count){
        var badge = document.getElementById("pendingBadge");
        if(badge){
          badge.textContent = count + " pending";
          badge.style.display = count > 0 ? "inline" : "none";
        }
        // Update Lead button
        var hodBtn = document.getElementById("hodBtn");
        if(hodBtn) hodBtn.style.outline = count > 0 ? "2px solid var(--red)" : "";

        // Toast alert when count increases
        if(count > _lastPendingCount && _lastPendingCount >= 0) {
          var newReqs = count - _lastPendingCount;
          showToast("🔔 " + newReqs + " new staff request" + (newReqs > 1 ? "s" : "") + " awaiting approval — open Lead Panel");
          // Push notification if permission granted
          if(Notification.permission === "granted") {
            try {
              new Notification("Ward Board — Staff request", {
                body: newReqs + " new staff member" + (newReqs > 1 ? "s" : "") + " waiting for approval",
                icon: "./icons/icon-192.png",
                tag: "staff-approval"
              });
            } catch(e) {}
          }
          hodLog("staffRequest", newReqs + " new staff approval request(s)", "Staff");
        }
        _lastPendingCount = count;
      });
    }
  }, 3000); // wait for auth to initialise

  function clearAuthError(){
    var err = document.getElementById("authError");
    if(err){ err.style.display="none"; err.textContent=""; }
  }
  function showAuthError(msg){
    var err = document.getElementById("authError");
    if(err){ err.textContent=msg; err.style.display="block"; }
  }
  function setAuthMode(mode){
    _authMode = mode;
    var title   = document.getElementById("authTitle");
    var submit  = document.getElementById("authSubmitBtn");
    var toggle  = document.getElementById("authToggleBtn");
    var nameF   = document.getElementById("authNameField");
    var forgot  = document.getElementById("authForgotWrap");
    var passEl  = document.getElementById("authPassword");
    if(mode === "register"){
      if(title)  title.textContent  = "Create account";
      if(submit) submit.textContent = "Create account";
      if(toggle) toggle.textContent = "Already have an account? Sign in";
      if(nameF)  nameF.style.display = "flex";
      if(forgot) forgot.style.display = "none";
      if(passEl) passEl.placeholder = "Choose a password (min 6 chars)";
      passEl && (passEl.autocomplete = "new-password");
    } else {
      if(title)  title.textContent  = "Sign in to Ward Board";
      if(submit) submit.textContent = "Sign in";
      if(toggle) toggle.textContent = "Don't have an account? Register";
      if(nameF)  nameF.style.display = "none";
      if(forgot) forgot.style.display = "block";
      if(passEl) passEl.placeholder = "••••••••";
      passEl && (passEl.autocomplete = "current-password");
    }
    clearAuthError();
  }

  // Google sign-in button
  var _gBtn = document.getElementById("googleSignInBtn") || document.getElementById("authGoogleBtn");
  if(_gBtn) _gBtn.onclick = function(){
    clearAuthError();
    var btn = _gBtn;
    btn.textContent = "Signing in…"; btn.disabled = true;
    if(!window.firebaseAuth){ btn.textContent="Not ready"; btn.disabled=false; return; }
    window.firebaseAuth.signInWithGoogle().catch(function(err){
      btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg> Continue with Google';
      btn.disabled = false;
      if(err.code !== "auth/popup-closed-by-user"){
        showAuthError("Google sign-in failed: " + (err.message||err.code));
      }
    });
  };

  var _toggleBtn = document.getElementById("authToggleBtn");
  if(_toggleBtn) _toggleBtn.onclick = function(){
    setAuthMode(_authMode === "signin" ? "register" : "signin");
  };

  var _submitBtn = document.getElementById("authSubmitBtn");
  if(_submitBtn) _submitBtn.onclick = function(){
    var email    = (document.getElementById("authEmail").value||"").trim();
    var password = (document.getElementById("authPassword").value||"").trim();
    var name     = (document.getElementById("authName")||{}).value ? document.getElementById("authName").value.trim() : "";
    clearAuthError();

    if(!email || !password){
      showAuthError("Please enter your email and password.");
      return;
    }
    if(_authMode === "register" && !name){
      showAuthError("Please enter your name or initials.");
      return;
    }
    if(_authMode === "register" && password.length < 6){
      showAuthError("Password must be at least 6 characters.");
      return;
    }

    var btn = document.getElementById("authSubmitBtn");
    btn.textContent = "Please wait…";
    btn.disabled = true;

    var action = _authMode === "register"
      ? window.firebaseAuth.register(email, password, name)
      : window.firebaseAuth.signIn(email, password);

    action.then(function(){
      btn.textContent = _authMode === "signin" ? "Sign in" : "Create account";
      btn.disabled = false;
    }).catch(function(err){
      btn.textContent = _authMode === "signin" ? "Sign in" : "Create account";
      btn.disabled = false;
      var msg = err.code || err.message || "Unknown error";
      if(msg.includes("user-not-found") || msg.includes("wrong-password") || msg.includes("invalid-credential")){
        showAuthError("Incorrect email or password. Please try again.");
      } else if(msg.includes("email-already-in-use")){
        showAuthError("An account with this email already exists. Sign in instead.");
        setAuthMode("signin");
      } else if(msg.includes("weak-password")){
        showAuthError("Password is too weak — use at least 6 characters.");
      } else if(msg.includes("invalid-email")){
        showAuthError("Please enter a valid email address.");
      } else if(msg.includes("network-request-failed")){
        showAuthError("Network error — check your connection and try again.");
      } else {
        showAuthError("Error: " + msg);
      }
    });
  };

  // Allow Enter key on password field
  var _safeEl14 = document.getElementById("authPassword"); if(_safeEl14) _safeEl14.addEventListener("keydown", function(e){
    if(e.key === "Enter") document.getElementById("authSubmitBtn").click();
  });
  var _safeEl15 = document.getElementById("authEmail"); if(_safeEl15) _safeEl15.addEventListener("keydown", function(e){
    if(e.key === "Enter") document.getElementById("authPassword").focus();
  });

  // Forgot password
  var _safeEl16 = document.getElementById("authForgotBtn"); if(_safeEl16) _safeEl16.onclick = function(){
    var email = (document.getElementById("authEmail").value||"").trim();
    if(!email){ showAuthError("Enter your email address first."); return; }
    if(!window.firebaseAuth){ showAuthError("Auth not ready."); return; }
    // sendPasswordResetEmail is imported in firebase-sync.js
    if(window.firebaseAuth.resetPassword){
      window.firebaseAuth.resetPassword(email).then(function(){
        showAuthError("✓ Reset email sent — check your inbox.");
        document.getElementById("authError").style.background = "var(--accent-soft)";
        document.getElementById("authError").style.color = "var(--accent)";
      }).catch(function(e){ showAuthError("Error: " + (e.message||e.code)); });
    } else {
      showAuthError("Password reset is available after setup. Contact your Lead.");
    }
  };

  // Profile / account button
  var authProfileBtn = document.getElementById("authProfileBtn");
  if(authProfileBtn){
    authProfileBtn.onclick = function(){
      document.getElementById("overflowMenu").style.display = "none";
      openSetNameModal(); // Reuse set name modal to update display name
    };
  }

  // Sign out button
  var authSignOutBtn = document.getElementById("authSignOutBtn");
  if(authSignOutBtn){
    authSignOutBtn.onclick = function(){
      var om = document.getElementById("overflowMenu");
      if(om) om.style.display = "none";
      showConfirm("Sign out", "Sign out of Ward Board on this device?", "Sign out", "btn-danger-outline", function(){
        if(window.firebaseAuth) window.firebaseAuth.signOut().then(function(){
          var btn = document.getElementById("staffNameBtn");
          if(btn) btn.textContent = "👤 Sign in";
          var appContent = document.getElementById("appContent");
          if(appContent) appContent.style.display = "none";
          // Clear cached approval so next login goes through full auth
          localStorage.removeItem("wb_hosp_id");
          localStorage.removeItem("wb_dept_id");
          // Show login screen
          if(window.showLoginModal) window.showLoginModal();
        }).catch(function(e){
          showToast("Sign out failed: " + e.message);
        });
      });
    };
  }

  // Also update display name in Firebase Auth when staff name changes
  var _origConfirmSetName = document.getElementById("confirmSetName");
  if(_origConfirmSetName){
    var _origOnclick = _origConfirmSetName.onclick;
    _origConfirmSetName.onclick = function(){
      if(_origOnclick) _origOnclick.call(this);
      var clean = (document.getElementById("setNameInput").value||"").trim();
      if(clean && window.firebaseAuth && window.firebaseAuth.updateDisplayName){
        window.firebaseAuth.updateDisplayName(clean)
          .catch(function(e){ console.warn("Display name update:", e); });
      }
    };
  }

  /* ============================================================
     DARK MODE TOGGLE
  ============================================================ */
  var THEME_KEY = "wb_theme";
  function getEffectiveTheme(){
    var stored = localStorage.getItem(THEME_KEY);
    if(stored) return stored;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function applyTheme(theme){
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
    var btn = document.getElementById("darkModeBtn");
    if(btn) btn.textContent = theme === "dark" ? "☀️" : "🌙";
    btn && (btn.title = theme === "dark" ? "Switch to light mode" : "Switch to dark mode");
  }
  // Apply on load
  applyTheme(getEffectiveTheme());
  var _safeEl17 = document.getElementById("darkModeBtn"); if(_safeEl17) _safeEl17.onclick = function(){
    var current = document.documentElement.getAttribute("data-theme") || getEffectiveTheme();
    applyTheme(current === "dark" ? "light" : "dark");
  };

  /* ============================================================
     PATIENT FLAGS
  ============================================================ */
  var FLAG_DEFS = [
    {key:"NBM",           cls:"flag-nbm",       icon:"💧"},
    {key:"THEATRE",       cls:"flag-theatre",   icon:"🔪"},
    {key:"SCAN",          cls:"flag-scan",       icon:"🔬"},
    {key:"ISOLATION",     cls:"flag-isolation",  icon:"🚫"},
    {key:"FAMILY MTG",    cls:"flag-family",    icon:"👥"},
    {key:"SENIOR REVIEW", cls:"flag-review",    icon:"👨‍⚕️"},
  ];
  function getFlagDef(key){ return FLAG_DEFS.find(function(f){ return f.key===key; })||{key:key,cls:"flag-custom",icon:"🏷️"}; }

  // Wire flag selector buttons in patient modal
  document.querySelectorAll(".flag-sel-btn").forEach(function(btn){
    btn.onclick = function(){
      btn.classList.toggle("selected");
    };
  });

  function getSelectedFlags(){
    var flags = [];
    document.querySelectorAll(".flag-sel-btn.selected").forEach(function(b){ flags.push(b.dataset.flag); });
    return flags;
  }
  function setSelectedFlags(flags){
    document.querySelectorAll(".flag-sel-btn").forEach(function(b){
      b.classList.toggle("selected", flags && flags.indexOf(b.dataset.flag) > -1);
    });
  }

  /* ============================================================
     ON-CALL BOARD
  ============================================================ */
  var DEFAULT_ONCALL_ROLES = ["Consultant","Registrar","SHO","Midwife in charge","Anaesthetist"];

  function renderOnCallBar(){
    var bar = document.getElementById("onCallBar");
    if(!bar) return;
    var staff = state.onCallStaff || [];
    var editBtn = document.createElement("button");
    editBtn.id = "onCallEditBtn"; editBtn.textContent = "✏️ Edit";
    editBtn.onclick = openOnCallModal;

    bar.innerHTML = "";
    if(!staff.length || !staff.some(function(s){ return s.name && s.name.trim(); })){
      var empty = document.createElement("span");
      empty.className = "oncall-empty";
      empty.textContent = "No on-call staff set";
      bar.appendChild(empty);
    } else {
      staff.forEach(function(s){
        if(!s.name) return;
        var seg = document.createElement("span");
        seg.style.cssText = "display:inline-flex;align-items:baseline;gap:4px;white-space:nowrap;";
        seg.innerHTML =
          '<span class="oncall-label">'+escapeHtml(s.role||"")+'</span>' +
          '<span class="oncall-name">'+escapeHtml(s.name||"—")+'</span>' +
          (s.ward ? '<span class="oncall-ward">&nbsp;('+escapeHtml(s.ward)+')</span>' : '');
        bar.appendChild(seg);
      });
    }
    bar.appendChild(editBtn);
  }

  function openOnCallModal(){
    if(!state.onCallStaff || !state.onCallStaff.length){
      state.onCallStaff = DEFAULT_ONCALL_ROLES.map(function(r){ return {role:r,name:"",ward:""}; });
    }
    renderOnCallFields();
    document.getElementById("onCallOverlay").classList.add("show");
  }

  function renderOnCallFields(){
    var container = document.getElementById("onCallFields");
    if(!container) return;
    container.innerHTML = "";
    (state.onCallStaff||[]).forEach(function(s, i){
      var row = document.createElement("div");
      row.style.cssText = "display:grid;grid-template-columns:1fr 1fr 1.2fr auto;gap:6px;align-items:center;";
      row.innerHTML =
        '<input type="text" placeholder="Role (e.g. Registrar)" value="'+escapeHtml(s.role||"")+'" data-idx="'+i+'" data-field="role" style="font-size:0.8rem;">' +
        '<input type="text" placeholder="Name / Initials" value="'+escapeHtml(s.name||"")+'" data-idx="'+i+'" data-field="name" style="font-size:0.8rem;" maxlength="30">' +
        '<input type="text" placeholder="Ward / Rooms (e.g. Ward A, 1-12)" value="'+escapeHtml(s.ward||"")+'" data-idx="'+i+'" data-field="ward" style="font-size:0.8rem;" maxlength="40">' +
        '<button class="btn-danger-outline btn-small oncall-del" data-idx="'+i+'" style="white-space:nowrap;padding:6px 8px;">✕</button>';
      container.appendChild(row);
    });
    // Wire inputs
    container.querySelectorAll("input[data-field]").forEach(function(inp){
      inp.addEventListener("input", function(){
        var idx = parseInt(inp.dataset.idx,10);
        state.onCallStaff[idx][inp.dataset.field] = inp.value;
      });
    });
    container.querySelectorAll(".oncall-del").forEach(function(btn){
      btn.onclick = function(){
        var idx = parseInt(btn.dataset.idx,10);
        state.onCallStaff.splice(idx,1);
        renderOnCallFields();
      };
    });
  }

  var _safeEl18 = document.getElementById("addOnCallRole"); if(_safeEl18) _safeEl18.onclick = function(){
    if(!state.onCallStaff) state.onCallStaff = [];
    state.onCallStaff.push({role:"",name:"",ward:""});
    renderOnCallFields();
  };
  var _safeEl19 = document.getElementById("closeOnCall"); if(_safeEl19) _safeEl19.onclick = function(){ document.getElementById("onCallOverlay").classList.remove("show"); };
  var _safeEl20 = document.getElementById("cancelOnCall"); if(_safeEl20) _safeEl20.onclick = function(){ document.getElementById("onCallOverlay").classList.remove("show"); };
  var _safeEl21 = document.getElementById("saveOnCall"); if(_safeEl21) _safeEl21.onclick = function(){
    saveState();
    renderOnCallBar();
    document.getElementById("onCallOverlay").classList.remove("show");
  };
  document.getElementById("onCallEditBtn").onclick = openOnCallModal;

  /* ============================================================
     ACTIVITY FEED
  ============================================================ */
  var _feedOpen = false;
  var _lastFeedCount = 0;

  function renderActivityFeed(){
    var list = document.getElementById("feedList");
    if(!list) return;
    var entries = (state.hodLog||[]).slice().reverse().slice(0,40);
    if(!entries.length){
      list.innerHTML = '<div class="feed-empty">No activity recorded yet.<br>Progress updates, admissions, and discharges will appear here.</div>';
      return;
    }
    list.innerHTML = entries.map(function(e){
      var typeLabels = {
        progress:"Progress note", admit:"Admitted", discharge:"Discharged",
        transfer:"Transferred", handover:"Handover", edit:"Updated"
      };
      var timeAgo = relativeTime(e.time);
      var detail = e.detail ? ' — <span style="color:var(--ink-soft);">'+escapeHtml(e.detail.slice(0,60))+'</span>' : '';
      return '<div class="feed-item">' +
        '<div class="feed-dot '+(e.type||"edit")+'"></div>' +
        '<div class="feed-body">' +
          '<div class="feed-action"><strong>'+escapeHtml(e.by||"Staff")+'</strong> · '+(typeLabels[e.type]||e.type)+detail+'</div>' +
          '<div class="feed-meta">'+escapeHtml(e.ward||"")+(e.ward?" · ":"")+timeAgo+'</div>' +
        '</div></div>';
    }).join("");
  }

  function relativeTime(iso){
    if(!iso) return "";
    var diff = Date.now() - new Date(iso).getTime();
    var mins = Math.floor(diff/60000);
    if(mins < 1) return "just now";
    if(mins < 60) return mins+"m ago";
    var hrs = Math.floor(mins/60);
    if(hrs < 24) return hrs+"h ago";
    return Math.floor(hrs/24)+"d ago";
  }

  function updateFeedBadge(){
    var badge = document.getElementById("feedBadge");
    if(!badge) return;
    var count = (state.hodLog||[]).length;
    var newCount = count - _lastFeedCount;
    if(newCount > 0 && !_feedOpen){
      badge.textContent = newCount > 9 ? "9+" : newCount;
      badge.style.display = "flex";
    } else {
      badge.style.display = "none";
    }
  }

  var _safeEl22 = document.getElementById("activityFeedBtn"); if(_safeEl22) _safeEl22.onclick = function(){
    _feedOpen = !_feedOpen;
    document.getElementById("activityFeedPanel").classList.toggle("open", _feedOpen);
    if(_feedOpen){
      renderActivityFeed();
      _lastFeedCount = (state.hodLog||[]).length;
      updateFeedBadge();
    }
  };
  var _safeEl23 = document.getElementById("closeFeedPanel"); if(_safeEl23) _safeEl23.onclick = function(){
    _feedOpen = false;
    document.getElementById("activityFeedPanel").classList.remove("open");
  };

  // Swipe down to close feed panel
  (function(){
    var sy = 0;
    var feedPanel = document.getElementById("activityFeedPanel");
    if(!feedPanel) return;
    feedPanel.addEventListener("touchstart", function(e){ sy = e.touches[0].clientY; }, {passive:true});
    feedPanel.addEventListener("touchend", function(e){
      if(e.changedTouches[0].clientY - sy > 60){
        _feedOpen = false;
        feedPanel.classList.remove("open");
      }
    }, {passive:true});
  })();

  /* ============================================================
     SAVE FAILURE BANNER
  ============================================================ */
  function showSaveFailBanner(){ document.getElementById("saveFailBanner").style.display = "flex"; }
  function hideSaveFailBanner(){ document.getElementById("saveFailBanner").style.display = "none"; }
  window.showSaveFailBanner = showSaveFailBanner;
  window.hideSaveFailBanner = hideSaveFailBanner;

  /* ============================================================
     CONSULTANT DROPDOWN — population helpers
  ============================================================ */
  function getConsultants(){
    return state.consultants && state.consultants.length ? state.consultants : [];
  }
  function populateConsultantDropdown(currentVal){
    var sel = document.getElementById("f_unit");
    if(!sel) return;
    var consultants = getConsultants();
    sel.innerHTML = '<option value="">— Select —</option>';
    consultants.forEach(function(c){
      var opt = document.createElement("option");
      opt.value = c; opt.textContent = c;
      if(c === currentVal) opt.selected = true;
      sel.appendChild(opt);
    });
    // If current value isn't in list (legacy free-text), add it
    if(currentVal && !consultants.includes(currentVal)){
      var opt = document.createElement("option");
      opt.value = currentVal; opt.textContent = currentVal + " (custom)";
      opt.selected = true;
      sel.appendChild(opt);
    }
  }

  /* Returns the staff name, or null if not set (callers must handle null) */
  function ensureStaffName(){
    return getStaffName() || null;
  }

  function showSaveError(elementId, msg){
    var el = document.getElementById(elementId);
    if(!el) return;
    el.textContent = msg;
    el.style.display = "block";
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function hideSaveError(elementId){
    var el = document.getElementById(elementId);
    if(el){ el.style.display = "none"; el.textContent = ""; }
  }

  /* ============================================================
     MODAL HELPERS — replace all browser prompt/alert/confirm
  ============================================================ */

  /* Generic confirm modal */
  var _confirmCallback = null;
  function showConfirm(title, msg, okLabel, okClass, cb){
    document.getElementById("confirmTitle").textContent = title;
    document.getElementById("confirmMsg").textContent   = msg;
    var okBtn = document.getElementById("okConfirm");
    okBtn.textContent  = okLabel || "Confirm";
    okBtn.className    = okClass || "btn-danger-outline";
    _confirmCallback   = cb;
    document.getElementById("confirmOverlay").classList.add("show");
  }
  function closeConfirmModal(){
    var co = document.getElementById("confirmOverlay");
    if(co) co.classList.remove("show");
    _confirmCallback = null;
  }
  var _ce1 = document.getElementById("closeConfirm");  if(_ce1) _ce1.onclick  = closeConfirmModal;
  var _ce2 = document.getElementById("cancelConfirm"); if(_ce2) _ce2.onclick = closeConfirmModal;
  var _safeEl24 = document.getElementById("okConfirm"); if(_safeEl24) _safeEl24.onclick = function(){
    var cb = _confirmCallback; // save before closeConfirmModal nulls it
    closeConfirmModal();
    if(cb) cb();
  };

  /* Notification info modal (replaces alert) */
  function showNotifInfo(title, msg){
    document.getElementById("notifInfoTitle").textContent = title;
    document.getElementById("notifInfoMsg").textContent   = msg;
    document.getElementById("notifInfoOverlay").classList.add("show");
  }
  var _safeEl25 = document.getElementById("closeNotifInfo"); if(_safeEl25) _safeEl25.onclick = function(){ document.getElementById("notifInfoOverlay").classList.remove("show"); };
  var _safeEl26 = document.getElementById("okNotifInfo"); if(_safeEl26) _safeEl26.onclick = function(){ document.getElementById("notifInfoOverlay").classList.remove("show"); };

  /* Set Name Modal */
  function openSetNameModal(){
    var inp = document.getElementById("setNameInput");
    var err = document.getElementById("setNameError");
    if(inp) inp.value = getStaffName() || "";
    if(err){ err.style.display="none"; err.textContent=""; }
    document.getElementById("setNameOverlay").classList.add("show");
    setTimeout(function(){ if(inp) inp.focus(); }, 120);
  }
  function closeSetNameModal(){ document.getElementById("setNameOverlay").classList.remove("show"); }
  document.getElementById("closeSetName").onclick  = closeSetNameModal;
  document.getElementById("cancelSetName").onclick = closeSetNameModal;
  var _safeEl27 = document.getElementById("setNameInput"); if(_safeEl27) _safeEl27.addEventListener("keydown", function(e){ if(e.key==="Enter") document.getElementById("confirmSetName").click(); });
  var _safeEl28 = document.getElementById("confirmSetName"); if(_safeEl28) _safeEl28.onclick = function(){
    var inp = document.getElementById("setNameInput");
    var err = document.getElementById("setNameError");
    var clean = (inp.value||"").trim();
    if(!clean){
      err.textContent = "Name cannot be blank.";
      err.style.display = "block";
      inp.focus();
      return;
    }
    setStaffName(clean);
    var btn = document.getElementById("staffNameBtn");
    if(btn) btn.textContent = "👤 " + clean;
    hideSaveError("patientSaveError");
    hideSaveError("progressSaveError");
    closeSetNameModal();
  };

  /* Add Ward Modal */
  function openAddWardModal(){
    var inp = document.getElementById("addWardInput");
    var err = document.getElementById("addWardError");
    if(inp){ inp.value = "Ward " + String.fromCharCode(65 + state.wardOrder.length); inp.select(); }
    if(err){ err.style.display="none"; err.textContent=""; }
    document.getElementById("addWardOverlay").classList.add("show");
    setTimeout(function(){ if(inp) inp.focus(); inp && inp.select(); }, 120);
  }
  function closeAddWardModal(){ document.getElementById("addWardOverlay").classList.remove("show"); }
  document.getElementById("closeAddWard").onclick  = closeAddWardModal;
  document.getElementById("cancelAddWard").onclick = closeAddWardModal;
  var _safeEl29 = document.getElementById("addWardInput"); if(_safeEl29) _safeEl29.addEventListener("keydown", function(e){ if(e.key==="Enter") document.getElementById("confirmAddWard").click(); });
  var _safeEl30 = document.getElementById("confirmAddWard"); if(_safeEl30) _safeEl30.onclick = function(){
    var inp = document.getElementById("addWardInput");
    var err = document.getElementById("addWardError");
    var name = (inp.value||"").trim();
    if(!name){ err.textContent="Ward name cannot be blank."; err.style.display="block"; return; }
    var id = uid();
    state.wards[id] = { name: name, rooms: {}, roomConfig: {} };
    state.wardOrder.push(id);
    activeWardId = id;
    saveState(); render();
    closeAddWardModal();
  };

  var staffBtn = document.getElementById("staffNameBtn");
  if(staffBtn){
    staffBtn.onclick = openSetNameModal;
  }

  var titleEl = document.getElementById("appTitle");
  if(titleEl){
    // Double-click to unlock and rename
    titleEl.addEventListener("dblclick", function(){
      titleEl.contentEditable = "true";
      titleEl.focus();
      // Select all text so user can type immediately
      var range = document.createRange();
      range.selectNodeContents(titleEl);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      titleEl.title = "Press Enter or click away to save";
    });
    // Save and lock on blur
    titleEl.addEventListener("blur", function(){
      titleEl.contentEditable = "false";
      titleEl.title = "Double-click to rename";
      state.appTitle = titleEl.textContent.trim() || "Ward Board";
      titleEl.textContent = state.appTitle;
      saveState();
    });
    // Also save on Enter key
    titleEl.addEventListener("keydown", function(e){
      if(e.key === "Enter"){ e.preventDefault(); titleEl.blur(); }
      if(e.key === "Escape"){ titleEl.textContent = state.appTitle || "Ward Board"; titleEl.blur(); }
    });
  }

  /* Ward Tabs */
  /* Overdue: returns true if nextReview time has passed */
  function isOverdue(patient){
    if(!patient || !patient.nextReview) return false;
    var d = new Date(patient.nextReview);
    if(isNaN(d.getTime())) return false;
    return new Date() > d;
  }

  /* Track urgent patients to fire push notifications.
     Seeded from current state on load so that patients who were already
     urgent before the page refreshed do NOT re-fire a notification. Only
     *new* transitions to urgent (this session) trigger the alert. */
  var _prevUrgentKeys = (function(){
    var seed = {};
    try {
      var s = state || {};
      (s.wardOrder || []).forEach(function(id){
        var w = (s.wards || {})[id];
        if(!w || !w.rooms) return;
        Object.keys(w.rooms).forEach(function(bKey){
          var p = w.rooms[bKey];
          if(p && p.acuity === "urgent") seed[id + "_" + bKey] = p.name || bKey;
        });
      });
    } catch(e){}
    return seed;
  })();

  function getWardOccupancy(wardId){
    var w = state.wards[wardId]; if(!w||!w.rooms) return {occ:0,total:0};
    var occ=0, total=0;
    var rc = w.roomCount || ROOMS_PER_WARD;
    for(var r=1;r<=rc;r++){
      var hasB = (w.roomConfig&&w.roomConfig[r]&&w.roomConfig[r].hasB)||!!w.rooms[r+"B"];
      var beds = hasB?["A","B"]:["A"];
      beds.forEach(function(b){ total++; if(w.rooms[r+b]) occ++; });
    }
    return {occ:occ,total:total};
  }

  function renderWardTabs(){
    var wardTabsEl = document.getElementById("wardTabs");
    if(!wardTabsEl) return;
    wardTabsEl.innerHTML = "";
    state.wardOrder.forEach(function(id){
      var w = state.wards[id];
      if(!w) return;
      var occ = getWardOccupancy(id);
      var tab = document.createElement("div");
      var isLabour = w.isLabourWard || id === "ward_labour";
      tab.className = "ward-tab" + (id===activeWardId ? " active" : "") + (isLabour ? " labour-ward" : "");
      tab.innerHTML = escapeHtml(w.name) + '<span class="ward-tab-count">'+occ.occ+'/'+occ.total+'</span>';
      tab.onclick = (function(wid){ return function(){ _origSwitchWard(wid); }; })(id);
      wardTabsEl.appendChild(tab);
    });
    var addTab = document.createElement("div");
    addTab.className = "ward-tab add-ward";
    addTab.textContent = "+ Add ward";
    addTab.onclick = function(){ openAddWardModal(); };
    wardTabsEl.appendChild(addTab);
  }

  /* Floor Map Bar */
  function renderFloorMapBar(){
    var bar = document.getElementById("floorMapBar");
    if(!bar) return;
    bar.innerHTML = '<span class="floor-map-label">Quick Jump:</span>';
    var w = currentWard();

    var fmrc = (currentWard().roomCount||ROOMS_PER_WARD); for(var r=1; r<=fmrc; r++){
      var pill = document.createElement("a");
      pill.className = "room-pill";
      pill.textContent = r;
      pill.href = "#room_" + r;

      var pA = w.rooms[r+"A"];
      var pB = w.rooms[r+"B"];
      var targetP = (pA && pA.acuity === "urgent") ? pA : ((pB && pB.acuity === "urgent") ? pB : (pA || pB));
      if(targetP){
        pill.classList.add("occ-" + (targetP.acuity || "stable"));
      }
      bar.appendChild(pill);
    }
  }

  var TYPE_LABEL = { antenatal:"Antenatal", postnatal:"Postnatal", gynae:"Gynae", labour:"Labour" };
  var ACUITY_LABEL = { stable:"Stable", review:"Needs Review", urgent:"Urgent" };

  function render(){
    try {
    state = normalizeState(state);
    renderWardTabs();
    renderFloorMapBar();
    var grid = document.getElementById("grid");
    if(!grid) return;
    grid.innerHTML = "";

    var searchBox = document.getElementById("searchBox");
    var unitFilter = document.getElementById("unitFilter");
    var typeFilter = document.getElementById("typeFilter");

    var query = searchBox ? searchBox.value.trim().toLowerCase() : "";
    var unitQ = unitFilter ? unitFilter.value : "";
    var typeQ = typeFilter ? typeFilter.value : "";

    var occCount=0, urgentCount=0, reviewCount=0, stableCount=0;
    var w = currentWard();
    var _rc = w.roomCount || ROOMS_PER_WARD;

    for(var r=1; r<=_rc; r++){
      var hasB = (w.roomConfig && w.roomConfig[r] && w.roomConfig[r].hasB) || !!w.rooms[r+"B"];
      var beds = hasB ? ["A", "B"] : ["A"];
      beds.forEach(function(bed){
        var p = w.rooms[bedKey(r, bed)] || null;
        if(p){
          occCount++;
          if(p.acuity==="urgent") urgentCount++;
          else if(p.acuity==="review") reviewCount++;
          else stableCount++;
        }
      });
    }

    var statPills = document.getElementById("statPills");
    if(statPills){
      statPills.innerHTML =
        '<span class="pill occ"><span class="n">'+occCount+'</span> occupied</span>';
    }
    // Update acuity summary bar
    renderAcuitySummaryBar(urgentCount, reviewCount, stableCount);
    // Hide skeleton on first render
    hideSkeleton();

    var _wrc = w.roomCount || ROOMS_PER_WARD;
    for(var room=1; room<=_wrc; room++){
      if(!w.roomConfig[room]) w.roomConfig[room] = { hasB: !!w.rooms[room+"B"] };
      if(w.rooms[room+"B"]) w.roomConfig[room].hasB = true;

      var activeBeds = ["A"];
      if(w.roomConfig[room].hasB) activeBeds.push("B");

      var anyVisible = false;
      var groupWrap = document.createElement("div");
      groupWrap.className = "room-group";

      activeBeds.forEach(function(bed){
        var key = bedKey(room, bed);
        var patient = w.rooms[key] || null;

        if(patient){
          if(unitQ && patient.unit !== unitQ) return;
          if(typeQ && patient.type !== typeQ) return;
          if(activeAcuityFilter && patient.acuity !== activeAcuityFilter) return;
          if(query){
            var hay = [patient.name, patient.diagnosis, patient.situation, patient.plan, room+bed].join(" ").toLowerCase();
            if(hay.indexOf(query) === -1) return;
          }
        } else {
          // Empty beds — always show unless there's a text search that doesn't match
          if(query && (room+bed).toLowerCase().indexOf(query)===-1) return;
        }
        anyVisible = true;
        groupWrap.appendChild(renderBedCard(room, bed, patient));
      });

      if(anyVisible){
        var headerRow = document.createElement("div");
        headerRow.className = "room-header-row";
        headerRow.id = "room_" + room;
        
        var label = document.createElement("div");
        label.className = "room-group-label";
        label.textContent = "Room " + room;
        headerRow.appendChild(label);

        if(!w.roomConfig[room].hasB){
          var addBBtn = document.createElement("button");
          addBBtn.className = "add-bedb-btn";
          addBBtn.textContent = "+ Add Bed B";
          addBBtn.onclick = (function(rNum){
            return function(){
              w.roomConfig[rNum] = { hasB: true };
              saveState(); render();
            };
          })(room);
          headerRow.appendChild(addBBtn);
        } else {
          var removeBBtn = document.createElement("button");
          removeBBtn.className = "add-bedb-btn";
          removeBBtn.style.color = "var(--red)";
          removeBBtn.textContent = "Remove Bed B";
          removeBBtn.onclick = (function(rNum){
            return function(){
              if(w.rooms[rNum+"B"]){
                showConfirm("Remove Bed B", "Bed "+rNum+"B is occupied. Removing it will discharge this patient from the board. Are you sure?", "Remove anyway", "btn-danger-outline", function(){
                  delete w.rooms[rNum+"B"];
                  w.roomConfig[rNum] = { hasB: false };
                  saveState(); render();
                });
              } else {
                delete w.rooms[rNum+"B"];
                w.roomConfig[rNum] = { hasB: false };
                saveState(); render();
              }
            };
          })(room);
          headerRow.appendChild(removeBBtn);
        }

        grid.appendChild(headerRow);
        grid.appendChild(groupWrap);
      }
    } // end for loop
    } catch(err) {
      console.error("Ward Board render error:", err);
      var grid2 = document.getElementById("grid");
      if(grid2) grid2.innerHTML =
        '<div style="grid-column:1/-1;padding:40px 24px;text-align:center;color:var(--red);">'+
        '<div style="font-size:1.5rem;margin-bottom:12px;">⚠️</div>'+
        '<div style="font-weight:700;margin-bottom:8px;">Display error — your data is safe</div>'+
        '<div style="font-size:0.84rem;color:var(--ink-soft);margin-bottom:16px;">'+escapeHtml(err.message)+'</div>'+
        '<button onclick="location.reload()" class="btn-primary">Reload</button>'+
        '</div>';
    }
  }

  /* Parse a lab string like "Hb 10.2 · WBC 12.1" into key-value pairs */
  function parseLabString(str){
    if(!str) return {};
    var result = {};
    // Match patterns like "Hb 10.2", "WBC 12.1", "Plt 180", "Cr 85"
    var matches = str.matchAll(/([A-Za-z][A-Za-z0-9]*)\s*:?\s*(\d+\.?\d*)/g);
    for(var m of matches){ result[m[1].toUpperCase()] = parseFloat(m[2]); }
    return result;
  }

  /* Build a trend object: {Hb: [10.2, 9.8, 9.1], WBC: [12, 11]} from history */
  function buildLabTrend(patient){
    if(!patient || !patient.history || patient.history.length < 2) return {};
    var trend = {};
    // Oldest first
    patient.history.forEach(function(entry){
      if(!entry.labs && !entry.situation) return;
      var parsed = parseLabString(entry.labs || "");
      Object.keys(parsed).forEach(function(key){
        if(!trend[key]) trend[key] = [];
        trend[key].push(parsed[key]);
      });
    });
    // Also include current patient labs
    if(patient.labs){
      var cur = parseLabString(patient.labs);
      Object.keys(cur).forEach(function(key){
        if(!trend[key]) trend[key] = [];
        // Only add if different from last value
        var last = trend[key][trend[key].length-1];
        if(last !== cur[key]) trend[key].push(cur[key]);
      });
    }
    // Keep only keys with at least 2 values (a trend)
    Object.keys(trend).forEach(function(k){ if(trend[k].length < 2) delete trend[k]; });
    return trend;
  }

  /* Format a trend array as "10.2 → 9.8 → 9.1 ↓" */
  function formatTrend(values){
    if(!values || values.length < 2) return "";
    var arrow = "";
    var last  = values[values.length-1];
    var prev  = values[values.length-2];
    if(last < prev)      arrow = ' <span style="color:var(--red);">↓</span>';
    else if(last > prev) arrow = ' <span style="color:var(--accent);">↑</span>';
    else                 arrow = ' <span style="color:var(--ink-mute);">→</span>';
    return values.join(" → ") + arrow;
  }

  function renderBedCard(room, bed, patient){
    var card = document.createElement("div");
    card.className = "bed-card " + (patient ? "occupied acuity-" + patient.acuity : "empty");
    card.dataset.room = room; card.dataset.bed = bed;

    var top = document.createElement("div");
    top.className = "bed-top";

    if(!patient){
      // Collapsed empty bed
      top.innerHTML =
        '<div class="bed-num">Bed '+room+bed+'</div>' +
        '<div class="empty-hint">+ Admit patient</div>';
      top.onclick = function(){ openPatientModal(room, bed, null); };
      card.appendChild(top);
      return card;
    }

    // Occupied card — redesigned header
    var overdueBadge = isOverdue(patient) ? '<span class="overdue-badge">⏰ Overdue</span>' : '';
    var los = patient.admitted ? calcLengthOfStay(patient.admitted) : '';
    top.innerHTML =
      '<div class="bed-num">BED '+room+bed+'</div>' +
      '<div style="display:flex;align-items:center;gap:5px;">' +
        (los ? '<span style="font-size:0.65rem;color:var(--ink-mute);">'+escapeHtml(los)+'</span>' : '') +
        '<span class="bed-acuity-dot '+(patient.acuity||'stable')+'"></span>' +
      '</div>';
    card.appendChild(top);

    var body = document.createElement("div");
    body.className = "bed-body";

    if(!patient){
      body.innerHTML = '<div class="empty-state"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 8v8M8 12h8"/></svg><div style="font-size:0.82rem;font-weight:600;">Empty bed</div><div class="hint">Tap to admit a patient</div></div>';
      card.appendChild(body);
      var actionsEmpty = document.createElement("div");
      actionsEmpty.className = "bed-actions";
      var addBtn = document.createElement("button");
      addBtn.className = "btn-primary";
      addBtn.textContent = "Add Patient";
      addBtn.onclick = function(){ openPatientModal(room, bed, null); };
      actionsEmpty.appendChild(addBtn);
      card.appendChild(actionsEmpty);
      return card;
    }

    var lastEntry = patient.history && patient.history.length ? patient.history[patient.history.length-1] : null;
    var displaySituation = lastEntry ? lastEntry.situation : patient.situation;
    var displayPlan = lastEntry ? lastEntry.plan : patient.plan;

    var html = '';

    // Allergy banner — most prominent, safety critical
    if(patient.allergy){
      html += '<div class="allergy-banner"><span class="al-icon">⚠️</span><span>ALLERGY: '+escapeHtml(patient.allergy)+'</span></div>';
    }
    // Length of stay alert
    if(window.getLosFlag) html += window.getLosFlag(patient);

    // Flag chips
    if(patient.flags && patient.flags.length){
      html += '<div class="flag-strip">';
      patient.flags.forEach(function(f){
        var def = getFlagDef(f);
        html += '<span class="flag-chip '+def.cls+'">'+def.icon+' '+escapeHtml(f)+'</span>';
      });
      html += '</div>';
    }

    // Transfer badge
    if(patient.transferredFrom){
      var txTime = patient.transferredAt ? ' · '+fmtTimeShort(patient.transferredAt) : '';
      var txBy   = patient.transferredBy ? ' by '+escapeHtml(patient.transferredBy) : '';
      html += '<div style="font-size:0.7rem;background:var(--purple-soft);color:var(--purple);border-radius:6px;padding:3px 9px;margin-bottom:4px;font-weight:600;">🔀 Transferred from '+escapeHtml(patient.transferredFrom)+txTime+txBy+'</div>';
    }
    // Next review due
    var displayNextReview = lastEntry ? lastEntry.nextReview : patient.nextReview;
    if(displayNextReview){
      var nrDate = new Date(displayNextReview);
      var nrStr = !isNaN(nrDate.getTime()) ? nrDate.toLocaleString([],{weekday:'short',hour:'2-digit',minute:'2-digit',day:'2-digit',month:'short'}) : escapeHtml(displayNextReview);
      var nrOverdue = isOverdue(patient);
      html += '<div style="font-size:0.7rem;padding:3px 9px;border-radius:6px;margin-bottom:4px;font-weight:600;background:'+(nrOverdue?'var(--red-soft)':'var(--amber-soft)')+';color:'+(nrOverdue?'var(--red)':'var(--amber)')+';">⏰ Review: '+nrStr+'</div>';
    }
    // Patient name + age
    html += '<div class="patient-name-row compact-show"><span class="pname">'+escapeHtml(patient.name || "Unnamed")+'</span>'+(patient.age?'<span class="meta">'+escapeHtml(patient.age)+'</span>':'')+'</div>';
    // Diagnosis
    html += '<div class="field compact-show"><label>Diagnosis</label><div class="value">'+(patient.diagnosis?escapeHtml(patient.diagnosis):'<span class="empty-val">Not recorded</span>')+'</div></div>';
    // Type + acuity pill tags (now below name instead of in header)
    html += '<div class="tag-row">' +
      '<span class="tag type-'+patient.type+'">'+(TYPE_LABEL[patient.type]||"Antenatal")+'</span>' +
      '<span class="tag acuity-'+patient.acuity+'">'+(ACUITY_LABEL[patient.acuity]||"Stable")+'</span>' +
      (patient.unit ? '<span class="tag unit-tag">'+escapeHtml(patient.unit)+'</span>' : '') +
      (overdueBadge||'') +
    '</div>';

    // ── Labour room card ──────────────────────────────────────
    if(patient.type === "labour" && patient.labourData){
      var ld = patient.labourData;

      // Gestation live from LMP
      var labGA = ld.lmp ? calcGestationFromLMP(ld.lmp) : (ld.gestation || "");
      if(labGA || ld.gravida){
        html += '<div class="field"><label>Gestation / Gravida</label><div class="value">' +
          (labGA ? escapeHtml(labGA) : "") +
          (ld.gravida ? " &nbsp;·&nbsp; <strong>"+escapeHtml(ld.gravida)+"</strong>" : "") +
          '</div></div>';
      }

      // Latest partograph reading
      if(ld.partograph && ld.partograph.length){
        var sorted = ld.partograph.slice().sort(function(a,b){ return (b.time||"").localeCompare(a.time||""); });
        var latest = sorted[0];
        var pct    = Math.round((parseFloat(latest.cm||0)/10)*100);
        var pCol   = pct>=100?"var(--red)":pct>=70?"var(--amber)":"var(--accent)";
        html += '<div class="field"><label>Cervix <span style="color:var(--ink-mute);font-weight:400;">@ '+escapeHtml(latest.time||"?")+'</span></label>' +
          '<div class="value">' +
          '<strong style="font-size:1.1rem;">'+escapeHtml(String(latest.cm))+'</strong> cm' +
          (latest.station ? ' &nbsp;·&nbsp; Station '+escapeHtml(latest.station) : '') +
          '<div style="height:5px;width:100%;background:var(--line);border-radius:3px;margin-top:4px;">' +
          '<div style="height:5px;width:'+pct+'%;background:'+pCol+';border-radius:3px;"></div>' +
          '</div></div></div>';
      }

      // CTG status — colour-coded
      if(ld.ctgClass){
        var ctgCol = ld.ctgClass==="Normal"||ld.ctgClass==="Reactive" ? "var(--accent)"
                   : ld.ctgClass==="Pathological"                     ? "var(--red)"
                   : "var(--amber)";
        html += '<div class="field"><label>CTG</label><div class="value" style="color:'+ctgCol+';font-weight:700;">'+
          escapeHtml(ld.ctgClass)+
          (ld.fhr ? ' &nbsp;·&nbsp; <span style="color:var(--ink);font-weight:400;">FHR '+escapeHtml(ld.fhr)+'bpm</span>' : '')+
          (ld.ctgTime ? ' <span style="color:var(--ink-mute);font-weight:400;font-size:0.78rem;">@ '+escapeHtml(ld.ctgTime)+'</span>' : '')+
          '</div></div>';
      }

      // Contractions
      if(ld.ctx){
        html += '<div class="field"><label>Contractions</label><div class="value">'+
          escapeHtml(ld.ctx)+'/10 min'+
          (ld.ctxDur ? ' · '+escapeHtml(ld.ctxDur)+'s' : '')+
          (ld.oxytocin ? ' · Oxytocin '+escapeHtml(ld.oxytocin) : '')+
          '</div></div>';
      }

      // Liquor — highlight if meconium
      if(ld.liquor){
        var liqCol = ld.liquor.indexOf("meconium")!==-1||ld.liquor.indexOf("Blood")!==-1 ? "var(--red)" : "var(--ink)";
        html += '<div class="field"><label>Liquor</label><div class="value" style="color:'+liqCol+';font-weight:'+(liqCol!=="var(--ink)"?"700":"400")+';">'+escapeHtml(ld.liquor)+'</div></div>';
      }

      // Analgesia
      if(ld.analgesia){
        html += '<div class="field"><label>Analgesia</label><div class="value">'+escapeHtml(ld.analgesia)+'</div></div>';
      }

      // Delivery outcome (if done)
      if(ld.modeDelivery){
        html += '<div class="field" style="background:var(--accent-soft);border-radius:6px;padding:5px 8px;">' +
          '<label style="color:var(--accent);">✅ Delivered</label>' +
          '<div class="value"><strong>'+escapeHtml(ld.modeDelivery)+'</strong>'+
          (ld.deliveryTime ? ' @ '+escapeHtml(ld.deliveryTime) : '')+
          (ld.babyWeight ? ' · '+escapeHtml(ld.babyWeight)+'g' : '')+
          (ld.babySex ? ' · '+escapeHtml(ld.babySex) : '')+
          (ld.apgar ? ' · APGAR '+escapeHtml(ld.apgar) : '')+
          '</div></div>';
      }

      // Attending team
      if(ld.midwife || ld.obstetrician){
        html += '<div class="field"><label>Team</label><div class="value" style="font-size:0.78rem;">'+
          (ld.midwife ? '👩‍⚕️ '+escapeHtml(ld.midwife) : '')+
          (ld.midwife && ld.obstetrician ? ' &nbsp;·&nbsp; ' : '')+
          (ld.obstetrician ? '🩺 '+escapeHtml(ld.obstetrician) : '')+
          '</div></div>';
      }
    }

    // EDD + Gestation for antenatal patients
    // Gestation recalculates live from LMP every render (accurate to today)
    if(patient.type === "antenatal" && (patient.lmp || patient.gestation || patient.edd)){
      var gestParts = [];
      // Priority: live-calc from LMP > stored gestation string > back-calc from EDD
      var liveGA = patient.lmp ? calcGestationFromLMP(patient.lmp) : "";
      var gestDisplay = liveGA || patient.gestation || calcGestationFromEDD(patient.edd);
      if(gestDisplay){
        // Bold if ≥37 weeks (term) or <28 weeks (extreme preterm)
        var gWeeks = parseInt(gestDisplay);
        var gestStyle = (gWeeks >= 37 || gWeeks < 28) ? "font-weight:700;" : "";
        gestParts.push('<span style="'+gestStyle+'">'+escapeHtml(gestDisplay)+'</span>');
      }
      if(patient.lmp){
        var lmpD = new Date(patient.lmp);
        if(!isNaN(lmpD.getTime())){
          gestParts.push('LMP: '+lmpD.toLocaleDateString([],{day:'2-digit',month:'short',year:'numeric'}));
        }
      }
      if(patient.edd){
        var eddD = new Date(patient.edd);
        if(!isNaN(eddD.getTime())){
          var eddStr = eddD.toLocaleDateString([],{day:'2-digit',month:'short',year:'numeric'});
          var daysToEdd = Math.ceil((eddD.setHours(0,0,0,0) - new Date().setHours(0,0,0,0)) / 86400000);
          var daysLabel = daysToEdd === 0 ? ' 🔴 today' : daysToEdd > 0 ? ' ('+daysToEdd+'d)' : ' <span style="color:var(--red);">('+Math.abs(daysToEdd)+'d overdue)</span>';
          gestParts.push('EDD: <strong>'+eddStr+'</strong>'+daysLabel);
        }
      }
      html += '<div class="field"><label>Gestation / LMP / EDD</label><div class="value" style="font-size:0.82rem;">'+gestParts.join(' &nbsp;·&nbsp; ')+'</div></div>';
    }

    html += '<div class="field"><label>Current situation</label><div class="value">'+(displaySituation?escapeHtml(displaySituation):'<span class="empty-val">Not recorded</span>')+'</div></div>';
    html += '<div class="field"><label>Plan</label><div class="value">'+(displayPlan?escapeHtml(displayPlan):'<span class="empty-val">Not recorded</span>')+'</div></div>';
    if(patient.medication) html += '<div class="field"><label>Medications</label><div class="value" style="font-size:0.8rem;">'+escapeHtml(patient.medication)+'</div></div>';
    if(patient.general)    html += '<div class="field"><label>Notes</label><div class="value" style="font-size:0.8rem;">'+escapeHtml(patient.general)+'</div></div>';
    if(patient.labs)       html += '<div class="field"><label>Labs</label><div class="value" style="font-size:0.8rem;font-family:monospace;">'+escapeHtml(patient.labs)+'</div></div>';
    // Weight/BMI
    if(patient.weight || patient.bmi){
      var wLine = [];
      if(patient.weight) wLine.push("Wt: "+patient.weight+"kg");
      if(patient.bmi)    wLine.push("BMI: "+patient.bmi.split(" ")[0]);
      html += '<div class="field"><label>Weight / BMI</label><div class="value" style="font-size:0.8rem;">'+escapeHtml(wLine.join(" · "))+'</div></div>';
    }
    // Postnatal baby details
    if(patient.type === "postnatal"){
      var babyParts = [];
      if(patient.babyWeight)   babyParts.push("BW: "+patient.babyWeight+"g");
      if(patient.apgar)        babyParts.push("APGAR: "+patient.apgar);
      if(patient.babyLocation) babyParts.push(patient.babyLocation);
      if(patient.feeding)      babyParts.push("Feeding: "+patient.feeding);
      if(babyParts.length) html += '<div class="field"><label>Baby</label><div class="value" style="font-size:0.8rem;">'+escapeHtml(babyParts.join(" · "))+'</div></div>';
      if(patient.paedReview){
        var prC = patient.paedReview==="Done" ? "var(--accent-soft);color:var(--accent)" :
                  patient.paedReview==="Pending" ? "var(--amber-soft);color:var(--amber)" :
                  "var(--line-soft);color:var(--ink-soft)";
        html += '<div style="font-size:0.7rem;font-weight:700;padding:3px 9px;border-radius:20px;display:inline-block;margin-top:4px;background:'+prC+';">👶 Paed: '+escapeHtml(patient.paedReview)+'</div>';
      }
    }
    // Latest vitals from most recent history entry
    var lastVitals = null;
    if(patient.history){
      for(var hi=patient.history.length-1; hi>=0; hi--){
        if(patient.history[hi].vitals && Object.values(patient.history[hi].vitals).some(Boolean)){
          lastVitals = patient.history[hi].vitals; break;
        }
      }
    }
    if(lastVitals){ var vStr=formatVitals(lastVitals); if(vStr) html += '<div class="field"><label>Latest obs</label><div class="value" style="font-size:0.78rem;font-family:monospace;">'+escapeHtml(vStr)+'</div></div>'; }
    // Birth plan
    if(patient.birthPlan) html += '<div class="field"><label>Birth plan</label><div class="value" style="font-size:0.8rem;color:var(--purple);">'+escapeHtml(patient.birthPlan)+'</div></div>';
    
    var chk = patient.checklist || {};
    html += '<div class="checklist-display">' +
      '<span class="chk-badge '+(chk.vte?'checked':'')+'">✓ VTE</span>' +
      '<span class="chk-badge '+(chk.edd?'checked':'')+'">✓ EDD</span>' +
      '<span class="chk-badge '+(chk.consult?'checked':'')+'">✓ Consultant</span>' +
      '</div>';

    var admittedByStr = patient.addedBy ? escapeHtml(patient.addedBy) : "Staff";
    var updatedByStr = (lastEntry && lastEntry.updatedBy) ? escapeHtml(lastEntry.updatedBy) : (patient.lastUpdatedBy ? escapeHtml(patient.lastUpdatedBy) : admittedByStr);
    var updateTimeIso = lastEntry ? lastEntry.time : (patient.lastUpdated || patient.admitted);

    html += '<div class="admit-row">' +
      '<span>Admitted: '+fmtDateShort(patient.admitted)+' at '+fmtTimeShort(patient.admitted)+' by <strong>'+admittedByStr+'</strong>' +
        (patient.admitted ? ' &nbsp;·&nbsp; <strong style="color:var(--amber);">'+calcLengthOfStay(patient.admitted)+'</strong>' : '') +
      '</span>' +
      '<span>Last updated: <strong>'+updatedByStr+'</strong> at '+fmtTimeShort(updateTimeIso)+'</span>' +
      '</div>';

    body.innerHTML = html;

    if(patient.history && patient.history.length > 0){
      var toggle = document.createElement("button");
      toggle.className = "history-toggle";
      toggle.textContent = "▸ Show history ("+patient.history.length+")";
      var histList = document.createElement("div");
      histList.className = "history-list";
      histList.style.display = "none";
      toggle.onclick = function(){
        var open = histList.style.display !== "none";
        histList.style.display = open ? "none" : "flex";
        toggle.textContent = (open ? "▸ Show history (" : "▾ Hide history (") + patient.history.length + ")";
      };
      // Build lab trend across all history entries
      var labTrend = buildLabTrend(patient);
      var trendKeys = Object.keys(labTrend);
      if(trendKeys.length){
        var trendDiv = document.createElement("div");
        trendDiv.style.cssText = "background:var(--paper);border:1px solid var(--line-soft);border-radius:var(--r-sm);padding:7px 10px;margin-bottom:8px;font-size:0.74rem;";
        trendDiv.innerHTML = '<div style="font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--ink-mute);margin-bottom:5px;">📈 Lab trends</div>' +
          trendKeys.map(function(k){
            return '<div style="display:flex;gap:6px;align-items:baseline;margin-bottom:3px;">'+
              '<span style="font-weight:700;color:var(--ink-soft);min-width:36px;">'+escapeHtml(k)+'</span>'+
              '<span style="font-family:monospace;">'+formatTrend(labTrend[k])+'</span>'+
            '</div>';
          }).join("");
        historyList.appendChild(trendDiv);
      }

      patient.history.slice().reverse().forEach(function(entry, idxRev){
        var realIdx = patient.history.length - 1 - idxRev;
        var he = document.createElement("div");
        he.className = "history-entry";
        he.innerHTML = '<div class="h-time"><span>'+fmtTime(entry.time)+' · '+(ACUITY_LABEL[entry.acuity]||"Stable")+' · <strong>'+escapeHtml(entry.updatedBy||"Staff")+'</strong></span><span class="del" data-idx="'+realIdx+'">Delete</span></div>'+
          (entry.situation?'<div class="h-row"><span class="h-label">Situation:</span> '+escapeHtml(entry.situation)+'</div>':'')+
          (entry.plan?'<div class="h-row"><span class="h-label">Plan:</span> '+escapeHtml(entry.plan)+'</div>':'')+
          (entry.labs?'<div class="h-row"><span class="h-label">Labs:</span> <span style="font-family:monospace;font-size:0.78rem;">'+escapeHtml(entry.labs)+'</span></div>':'')+
          (entry.vitals && formatVitals(entry.vitals) ? '<div class="h-row"><span class="h-label">Obs:</span> <span style="font-family:monospace;font-size:0.78rem;">'+escapeHtml(formatVitals(entry.vitals))+'</span></div>' : '');
        he.querySelector(".del").onclick = function(){
          showConfirm("Delete entry", "Delete this history entry? This cannot be undone.", "Delete", "btn-danger-outline", function(){ patient.history.splice(realIdx,1); saveState(); render(); });
        };
        histList.appendChild(he);
      });
      body.appendChild(toggle);
      body.appendChild(histList);
    }

    card.appendChild(body);

    var actions = document.createElement("div");
    actions.className = "bed-actions";
    actions.style.cssText = "display:flex;gap:6px;padding:10px 12px;border-top:1px solid var(--line-soft);background:var(--paper);align-items:center;";

    // Dominant primary action
    var updateBtn = document.createElement("button");
    updateBtn.className = "btn-primary";
    updateBtn.style.cssText = "flex:1;font-size:0.82rem;padding:9px 12px;";
    updateBtn.textContent = "✚ Progress update";
    updateBtn.onclick = function(){ openProgressModal(room, bed); };

    // ⋯ More menu
    var moreWrap = document.createElement("div");
    moreWrap.style.cssText = "position:relative;";
    var moreBtn = document.createElement("button");
    moreBtn.className = "btn-outline";
    moreBtn.style.cssText = "padding:9px 12px;font-size:0.82rem;white-space:nowrap;";
    moreBtn.textContent = "⋯";
    moreBtn.title = "More actions";

    var moreMenu = document.createElement("div");
    moreMenu.style.cssText = "display:none;position:absolute;bottom:calc(100% + 6px);right:0;background:var(--card);border:1px solid var(--line);border-radius:var(--r-md);box-shadow:0 8px 24px rgba(0,0,0,0.15);min-width:160px;z-index:50;overflow:hidden;";
    moreMenu.innerHTML =
      '<button class="overflow-item" id="moreEdit_'+room+bed+'">✏️ Edit patient</button>' +
      '<button class="overflow-item" id="moreTx_'+room+bed+'">🔀 Transfer</button>' +
      '<button class="overflow-item" id="moreShare_'+room+bed+'">📤 Share summary</button>' +
      '<button class="overflow-item" id="morePrint_'+room+bed+'">🖨️ Print card</button>' +
      '<button class="overflow-item" id="moreQR_'+room+bed+'">📱 QR code for bed</button>' +
      '<div class="overflow-divider"></div>' +
      '<button class="overflow-item" style="color:var(--red);" id="moreDisch_'+room+bed+'">↩ Discharge</button>';

    moreBtn.onclick = function(e){
      e.stopPropagation();
      var open = moreMenu.style.display !== "none";
      document.querySelectorAll(".bed-more-menu").forEach(function(m){ m.style.display="none"; });
      if(!open){
        // Position using fixed coords so it doesn't clip on iPhone
        var rect = moreBtn.getBoundingClientRect();
        moreMenu.style.position = "fixed";
        moreMenu.style.bottom = "auto";
        moreMenu.style.top = (rect.bottom + 6) + "px";
        moreMenu.style.right = (window.innerWidth - rect.right) + "px";
        moreMenu.style.left = "auto";
        moreMenu.style.display = "block";
      }
    };
    moreMenu.className = "bed-more-menu";

    // Wire more menu items
    setTimeout(function(){
      var eBtn  = document.getElementById("moreEdit_"+room+bed);
      var tBtn  = document.getElementById("moreTx_"+room+bed);
      var sBtn  = document.getElementById("moreShare_"+room+bed);
      var pBtn  = document.getElementById("morePrint_"+room+bed);
      var dBtn  = document.getElementById("moreDisch_"+room+bed);
      var qBtn  = document.getElementById("moreQR_"+room+bed);
      if(eBtn) eBtn.onclick = function(){ moreMenu.style.display="none"; openPatientModal(room, bed, patient); };
      if(tBtn) tBtn.onclick = function(){ moreMenu.style.display="none"; openTransferModal(room, bed); };
      if(sBtn) sBtn.onclick = function(){ moreMenu.style.display="none"; sharePatientSummary(room, bed); };
      if(pBtn) pBtn.onclick = function(){ moreMenu.style.display="none"; printPatientCard(room, bed); };
      if(dBtn) dBtn.onclick = function(){ moreMenu.style.display="none"; openDischargeSummary(room, bed); };
      if(qBtn) qBtn.onclick = function(){ moreMenu.style.display="none"; openQRModal(room, bed); };
    }, 0);

    moreWrap.appendChild(moreBtn);
    moreWrap.appendChild(moreMenu);
    actions.appendChild(updateBtn);
    actions.appendChild(moreWrap);
    card.appendChild(actions);

    return card;
  }

  /* Modals */
  var patientOverlay = document.getElementById("patientOverlay");
  var currentBedForModal = null;
  var selectedType = "antenatal";
  var selectedAcuity = "stable";

  function setTypeUI(type){
    selectedType = type;
    document.querySelectorAll("#typeToggle .type-btn").forEach(function(b){ b.classList.toggle("active", b.dataset.type === type); });
    var fa = document.getElementById("fieldsAntenatal");
    var fp = document.getElementById("fieldsPostnatal");
    var fg = document.getElementById("fieldsGynae");
    var fl = document.getElementById("fieldsLabour");
    if(fa) fa.style.display = type==="antenatal" ? "block" : "none";
    if(fp) fp.style.display = type==="postnatal" ? "block" : "none";
    if(fg) fg.style.display = type==="gynae"      ? "block" : "none";
    if(fl) fl.style.display = type==="labour"     ? "block" : "none";
  }
  document.querySelectorAll("#typeToggle .type-btn").forEach(function(b){
    b.onclick = function(){ setTypeUI(b.dataset.type); };
  });

  function setAcuityUI(acuity){
    selectedAcuity = acuity;
    document.querySelectorAll("#acuityToggle .acuity-btn").forEach(function(b){ b.classList.toggle("active", b.dataset.acuity === acuity); });
  }
  document.querySelectorAll("#acuityToggle .acuity-btn").forEach(function(b){
    b.onclick = function(){ setAcuityUI(b.dataset.acuity); };
  });

  var _currentRoom = null, _currentBed = null;

  function openPatientModal(room, bed, patient){
    try {
    _currentRoom = room; _currentBed = bed;
    currentBedForModal = {room:room, bed:bed};
    var _modalTitle = document.getElementById("modalTitle");
    if(_modalTitle) _modalTitle.textContent = room + bed + (patient ? " — Edit" : " — New Patient");
    // Default to "labour" type when admitting a new patient from the Labour Room ward
    var _defaultType = "antenatal";
    if(!patient){
      var _curW = state.wards[activeWardId];
      if(_curW && (_curW.isLabourWard || activeWardId === "ward_labour")) _defaultType = "labour";
    }
    setTypeUI(patient ? patient.type : _defaultType);
    setAcuityUI(patient ? patient.acuity : "stable");

    var chk = patient && patient.checklist ? patient.checklist : {};
    var _chkVte = document.getElementById("chk_vte"); if(_chkVte) _chkVte.checked = !!chk.vte;
    var _chkEdd = document.getElementById("chk_edd"); if(_chkEdd) _chkEdd.checked = !!chk.edd;
    var _chkCon = document.getElementById("chk_consult"); if(_chkCon) _chkCon.checked = !!chk.consult;

    function setVal(id, v){ var el = document.getElementById(id); if(el) el.value = v || ""; }
    setVal("f_name", patient ? patient.name : "");
    setVal("f_age", patient ? patient.age : "");
    setVal("f_unit", patient ? patient.unit : "");
    setVal("f_diagnosis", patient ? patient.diagnosis : "");
    setVal("f_situation", patient ? patient.situation : "");
    setVal("f_plan", patient ? patient.plan : "");
    // Populate consultant dropdown
    populateConsultantDropdown(patient ? patient.unit : "");
    // Load allergy and flags
    var allergyEl = document.getElementById("f_allergy");
    if(allergyEl) allergyEl.value = patient && patient.allergy ? patient.allergy : "";
    setSelectedFlags(patient && patient.flags ? patient.flags : []);
    // Load nextReview into time picker
    var rv = parseReviewISO(patient ? patient.nextReview : "");
    var fNR = document.getElementById("f_nextReview");
    var fNRD = document.getElementById("f_nextReviewDay");
    if(fNR) fNR.value = rv.time;
    if(fNRD) fNRD.value = rv.day;
    updateReviewPreview("f_nextReview","f_nextReviewDay","f_reviewPreview");
    setVal("f_gestation", patient ? patient.gestation : "");
    setVal("f_indication", patient ? patient.indication : "");

    // ── LMP field — wired first so its onchange can populate EDD + gestation ──
    var lmpEl  = document.getElementById("f_lmp");
    var eddEl  = document.getElementById("f_edd");
    var gestEl = document.getElementById("f_gestation");
    var lmpPrev = document.getElementById("f_lmp_preview");
    var eddPrev = document.getElementById("f_edd_preview");

    function updateFromLMP(){
      var lmpVal = lmpEl ? lmpEl.value : "";
      if(!lmpVal) return;
      var ga  = calcGestationFromLMP(lmpVal);
      var edd = calcEDDfromLMP(lmpVal);
      // Auto-fill gestation if blank or previously auto-filled
      if(ga && gestEl && (!gestEl.value || gestEl.dataset.autoFilled === "1")){
        gestEl.value = ga;
        gestEl.dataset.autoFilled = "1";
      }
      // Auto-fill EDD if blank
      if(edd && eddEl && !eddEl.value){
        eddEl.value = edd;
        if(eddPrev) eddPrev.textContent = "→ EDD: " + formatEDD(edd);
      }
      if(lmpPrev) lmpPrev.textContent = ga ? "→ Gestation: " + ga : "⚠️ Date out of range";
    }

    if(lmpEl){
      lmpEl.value = patient && patient.lmp ? patient.lmp : "";
      lmpEl.onchange = updateFromLMP;
      // If patient already has LMP, show the preview on load
      if(lmpEl.value) updateFromLMP();
    }

    // ── EDD — stored as YYYY-MM-DD ──
    if(eddEl){
      eddEl.value = patient && patient.edd ? patient.edd : "";
      eddEl.onchange = function(){
        var calc = calcGestationFromEDD(eddEl.value);
        // Only auto-fill gestation from EDD if LMP wasn't set
        var lmpSet = lmpEl && lmpEl.value;
        if(calc && gestEl && !lmpSet && (!gestEl.value || gestEl.dataset.autoFilled === "1")){
          gestEl.value = calc;
          gestEl.dataset.autoFilled = "1";
        }
        if(eddPrev) eddPrev.textContent = calc ? "→ Gestation: " + calc : "";
      };
      // Show EDD preview on load
      if(eddEl.value && eddPrev){
        eddPrev.textContent = "→ EDD: " + formatEDD(eddEl.value);
      }
    }

    // Clear auto-fill flag when user manually edits gestation
    if(gestEl){
      gestEl.addEventListener("input", function(){ gestEl.dataset.autoFilled = ""; }, {once: false});
    }
    setVal("f_fetal", patient ? patient.fetal : "");
    setVal("f_modeDelivery",   patient ? patient.modeDelivery   : "");
    setVal("f_dayPostDelivery",patient ? patient.dayPostDelivery: "");
    setVal("f_baby",           patient ? patient.baby           : "");
    setVal("f_vte",            patient ? patient.vte            : "");
    // New baby fields
    var bwEl = document.getElementById("f_babyWeight");
    var apEl = document.getElementById("f_apgar");
    var blEl = document.getElementById("f_babyLocation");
    var fdEl = document.getElementById("f_feeding");
    var prEl2 = document.getElementById("f_paedReview");
    if(prEl2) prEl2.value = patient && patient.paedReview ? patient.paedReview : "";
    if(bwEl) bwEl.value = patient && patient.babyWeight ? patient.babyWeight : "";
    if(apEl) apEl.value = patient && patient.apgar      ? patient.apgar      : "";
    if(blEl) blEl.value = patient && patient.babyLocation ? patient.babyLocation : "";
    if(fdEl) fdEl.value = patient && patient.feeding    ? patient.feeding    : "";
    // Birth plan
    setVal("f_birthPlan", patient ? patient.birthPlan : "");
    // Weight / BMI
    var wEl = document.getElementById("f_weight");
    var hEl = document.getElementById("f_height");
    var bEl = document.getElementById("f_bmi");
    var dEl = document.getElementById("f_bmi_display");
    if(wEl) wEl.value = patient && patient.weight ? patient.weight : "";
    if(hEl) hEl.value = patient && patient.height ? patient.height : "";
    var bmi = calcBMI(patient && patient.weight, patient && patient.height);
    if(bEl) bEl.value = bmi ? bmi + bmiCategory(bmi) : "";
    if(dEl) dEl.textContent = bmi || "";
    // Medication
    setVal("f_medication", patient ? patient.medication : "");
    // Wire BMI auto-calc now that fields exist in DOM
    wireBMICalc();
    setVal("f_procedure", patient ? patient.procedure : "");
    setVal("f_drains", patient ? patient.drains : "");
    setVal("f_mobilisation", patient ? patient.mobilisation : "");

    /* ── Labour fields ─────────────────────────────────────── */
    (function(){
      var lf = patient && patient.labourData ? patient.labourData : {};

      function lSet(id, val){ var el=document.getElementById(id); if(el) el.value = val||""; }

      lSet("fl_lmp",          lf.lmp);
      lSet("fl_edd",          lf.edd);
      lSet("fl_gestation",    lf.gestation);
      lSet("fl_gravida",      lf.gravida);
      lSet("fl_onset",        lf.onset);
      lSet("fl_membranes",    lf.membranes);
      lSet("fl_romTime",      lf.romTime);
      lSet("fl_liquor",       lf.liquor);
      lSet("fl_ctgTime",      lf.ctgTime);
      lSet("fl_ctgClass",     lf.ctgClass);
      lSet("fl_fhr",          lf.fhr);
      lSet("fl_ctx",          lf.ctx);
      lSet("fl_ctxDur",       lf.ctxDur);
      lSet("fl_oxytocin",     lf.oxytocin);
      lSet("fl_analgesia",    lf.analgesia);
      lSet("fl_anaesthetist", lf.anaesthetist);
      lSet("fl_midwife",      lf.midwife);
      lSet("fl_obstetrician", lf.obstetrician);
      lSet("fl_modeDelivery", lf.modeDelivery);
      lSet("fl_deliveryTime", lf.deliveryTime);
      lSet("fl_babyWeight",   lf.babyWeight);
      lSet("fl_apgar",        lf.apgar);
      lSet("fl_babySex",      lf.babySex);
      lSet("fl_thirdStage",   lf.thirdStage);
      lSet("fl_perineum",     lf.perineum);

      // ── LMP → auto-fill gestation + EDD ──
      var flLmp  = document.getElementById("fl_lmp");
      var flEdd  = document.getElementById("fl_edd");
      var flGest = document.getElementById("fl_gestation");
      var flPrev = document.getElementById("fl_lmp_preview");

      function updateLabourFromLMP(){
        var lmpVal = flLmp ? flLmp.value : "";
        if(!lmpVal) return;
        var ga  = calcGestationFromLMP(lmpVal);
        var edd = calcEDDfromLMP(lmpVal);
        if(ga && flGest && (!flGest.value || flGest.dataset.autoFilled==="1")){
          flGest.value = ga; flGest.dataset.autoFilled = "1";
        }
        if(edd && flEdd && !flEdd.value) flEdd.value = edd;
        if(flPrev) flPrev.textContent = ga ? "→ Gestation: " + ga : "⚠️ Date out of range";
      }
      if(flLmp){ flLmp.onchange = updateLabourFromLMP; if(flLmp.value) updateLabourFromLMP(); }
      if(flGest) flGest.addEventListener("input", function(){ flGest.dataset.autoFilled=""; });

      // ── Partograph entries display ──
      var _partographData = (lf.partograph || []).slice(); // copy

      function renderPartograph(){
        var el = document.getElementById("partographEntries");
        if(!el) return;
        if(!_partographData.length){
          el.innerHTML = '<div style="color:var(--ink-mute);font-size:0.8rem;padding:4px 0;">No readings yet.</div>';
          return;
        }
        // Sort by time string
        var sorted = _partographData.slice().sort(function(a,b){ return (a.time||"").localeCompare(b.time||""); });
        var rows = sorted.map(function(r, i){
          var bar = "";
          if(r.cm !== undefined){
            var pct = Math.round((parseFloat(r.cm)/10)*100);
            var col = pct>=100 ? "var(--red)" : pct>=70 ? "var(--amber)" : "var(--accent)";
            bar = '<div style="height:6px;width:'+pct+'%;background:'+col+';border-radius:3px;margin-top:3px;"></div>';
          }
          return '<div style="display:flex;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid var(--line);font-size:0.82rem;">' +
            '<span style="font-weight:700;min-width:46px;">'+escapeHtml(r.time||"—")+'</span>' +
            '<span><strong>'+escapeHtml(String(r.cm||"?"))+'</strong> cm</span>' +
            (r.station ? '<span style="color:var(--ink-mute);">Station '+escapeHtml(r.station)+'</span>' : '') +
            '<div style="flex:1;">'+bar+'</div>' +
            '<button type="button" data-pidx="'+i+'" style="background:none;border:none;color:var(--red);cursor:pointer;font-size:0.85rem;padding:0 4px;">✕</button>' +
            '</div>';
        }).join("");
        el.innerHTML = rows;
        el.querySelectorAll("[data-pidx]").forEach(function(btn){
          btn.onclick = function(){
            _partographData.splice(parseInt(btn.dataset.pidx),1);
            renderPartograph();
          };
        });
      }
      renderPartograph();

      // Auto-escalate to Urgent when CTG is Pathological
      var flCtgClass = document.getElementById("fl_ctgClass");
      if(flCtgClass){
        flCtgClass.addEventListener("change", function(){
          if(flCtgClass.value === "Pathological"){
            setAcuityUI("urgent");
            showToast("🔴 Pathological CTG — acuity set to Urgent");
          }
        });
      }

      var flAddVx = document.getElementById("fl_addVx");
      if(flAddVx){
        flAddVx.onclick = function(){
          var t  = (document.getElementById("fl_vxTime")||{}).value;
          var cm = (document.getElementById("fl_vxCm")||{}).value;
          var st = (document.getElementById("fl_station")||{}).value;
          if(!cm){ showToast("Enter dilation (cm) before adding."); return; }
          if(!t){ t = new Date().toTimeString().slice(0,5); }
          _partographData.push({ time:t, cm:parseFloat(cm), station:st });
          var el1=document.getElementById("fl_vxTime"); if(el1) el1.value="";
          var el2=document.getElementById("fl_vxCm");   if(el2) el2.value="";
          var el3=document.getElementById("fl_station"); if(el3) el3.value="";
          renderPartograph();
        };
      }

      // Expose partograph data to save handler via closure
      window._currentPartographData = _partographData;

      // ── Transfer to Postnatal button ──
      var txBtn = document.getElementById("fl_transferPostnatal");
      if(txBtn){
        txBtn.onclick = function(){
          // Validate delivery details
          var mode = (document.getElementById("fl_modeDelivery")||{}).value;
          if(!mode){ showToast("⚠️ Please select mode of delivery before transferring."); return; }

          // Find the postnatal ward (first ward that is not labour room)
          var postnatalWardId = null;
          state.wardOrder.forEach(function(id){
            if(!postnatalWardId && id !== "ward_labour" && !state.wards[id].isLabourWard){
              postnatalWardId = id;
            }
          });
          if(!postnatalWardId){ showToast("No postnatal ward found. Add a ward first."); return; }

          // Find first empty bed in postnatal ward
          var postnatalWard = state.wards[postnatalWardId];
          var targetBed = null;
          var _prc = postnatalWard.roomCount || 19;
          outer: for(var r=1; r<=_prc; r++){
            for(var bi=0; bi<["A","B"].length; bi++){
              var b = ["A","B"][bi];
              var bk = r+b;
              if(b==="B" && !(postnatalWard.roomConfig&&postnatalWard.roomConfig[r]&&postnatalWard.roomConfig[r].hasB) && !postnatalWard.rooms[bk]) continue;
              if(!postnatalWard.rooms[bk]){ targetBed = bk; break outer; }
            }
          }
          if(!targetBed){ showToast("⚠️ No empty beds in "+postnatalWard.name+". Transfer manually."); return; }

          showConfirm(
            "🔀 Transfer to Postnatal",
            "Transfer "+escapeHtml(patient ? patient.name : "patient")+" to "+postnatalWard.name+" Bed "+targetBed+" as postnatal?",
            "Transfer", "btn-primary",
            function(){
              // Save the modal first to capture latest labour data
              var saveBtn = document.getElementById("savePatientModal");
              if(saveBtn) saveBtn.click();

              // Schedule transfer after save (100ms delay)
              setTimeout(function(){
                var labWard = state.wards["ward_labour"];
                var src = labWard ? labWard.rooms[bedKey(_currentRoom, _currentBed)] : null;
                if(!src) return;

                var deliveryTime  = (document.getElementById("fl_deliveryTime")||{}).value || "";
                var babyWeight    = (document.getElementById("fl_babyWeight")||{}).value   || "";
                var apgar         = (document.getElementById("fl_apgar")||{}).value        || "";
                var babySex       = (document.getElementById("fl_babySex")||{}).value      || "";
                var modeOfDel     = (document.getElementById("fl_modeDelivery")||{}).value || "";

                // Build postnatal patient record
                postnatalWard.rooms[targetBed] = Object.assign({}, src, {
                  type:            "postnatal",
                  acuity:          src.acuity === "urgent" ? "urgent" : "stable",
                  transferredFrom: "Labour Room",
                  transferredAt:   nowISO(),
                  transferredBy:   getStaffName()||"Staff",
                  modeOfDelivery:  modeOfDel,
                  deliveryTime:    deliveryTime,
                  babyWeight:      babyWeight,
                  apgar:           apgar,
                  babySex:         babySex,
                  history:         (src.history||[]).concat([{
                    time:      nowISO(),
                    type:      "transfer",
                    updatedBy: getStaffName()||"Staff",
                    situation: "Delivered — "+modeOfDel+(babyWeight?" · Baby "+babyWeight+"g":"")+(apgar?" · APGAR "+apgar:""),
                    plan:      "Transferred to postnatal care"
                  }])
                });

                // Clear labour room bed
                delete labWard.rooms[bedKey(_currentRoom, _currentBed)];

                hodLog("transfer", "Labour → Postnatal — ID "+pidOf(src)+" → "+postnatalWard.name+" bed "+targetBed, "Labour Room");
                saveState();
                document.getElementById("patientOverlay").classList.remove("show");
                showToast("✓ "+escapeHtml(src.name||"Patient")+" transferred to "+postnatalWard.name+" Bed "+targetBed);
                render();
              }, 150);
            }
          );
        };
      }
    })();

    // Both labs fields (f_labs for antenatal/gynae, f_labs_general for postnatal)
    // store to the same patient.labs property. Populate both so whichever tab
    // is visible always shows the current value.
    setVal("f_labs", patient ? (patient.labs || "") : "");
    setVal("f_labs_general", patient ? (patient.labs || "") : "");

    if(patientOverlay) patientOverlay.classList.add("show");
    } catch(e) {
      console.error("[openPatientModal] Error:", e.message, e.stack);
      // Show the modal anyway so user isn't left with a broken screen
      if(patientOverlay) patientOverlay.classList.add("show");
    }
  }

  function closePatientModal(){
    if(patientOverlay) patientOverlay.classList.remove("show");
    currentBedForModal = null;
    hideSaveError("patientSaveError");
  }

  var cPat = document.getElementById("closePatientModal");
  var canPat = document.getElementById("cancelPatientModal");
  if(cPat) cPat.onclick = closePatientModal;
  if(canPat) canPat.onclick = closePatientModal;

  var savePat = document.getElementById("savePatientModal");
  if(savePat){
    savePat.onclick = function(){
      if(!currentBedForModal) return;
      hideSaveError("patientSaveError");
      var staffName = ensureStaffName();
      if(!staffName){
        showSaveError("patientSaveError", "⚠️ Please set your name before saving. Tap \"👤 Set name\" in the top bar.");
        return;
      }
      var key = bedKey(currentBedForModal.room, currentBedForModal.bed);
      var w = currentWard();
      var existing = w.rooms[key];

      function getVal(id){ var el = document.getElementById(id); return el ? el.value.trim() : ""; }

      w.rooms[key] = {
        type: selectedType,
        acuity: selectedAcuity,
        checklist: {
          vte: document.getElementById("chk_vte").checked,
          edd: document.getElementById("chk_edd").checked,
          consult: document.getElementById("chk_consult").checked
        },
        name: getVal("f_name"),
        age: getVal("f_age"),
        unit: getVal("f_unit"),
        diagnosis: getVal("f_diagnosis"),
        situation: getVal("f_situation"),
        plan: getVal("f_plan"),
        nextReview: buildReviewISO(getVal("f_nextReview"), document.getElementById("f_nextReviewDay").value),
        lmp:      (document.getElementById("f_lmp") ||{}).value || "",
        gestation: getVal("f_gestation"),
        edd: (document.getElementById("f_edd")||{}).value || "",
        indication: getVal("f_indication"),
        fetal: getVal("f_fetal"),
        modeDelivery:   getVal("f_modeDelivery"),
        dayPostDelivery:getVal("f_dayPostDelivery"),
        baby:           getVal("f_baby"),
        vte:            getVal("f_vte"),
        paedReview:     (document.getElementById("f_paedReview")||{}).value||"",
        babyWeight:     (document.getElementById("f_babyWeight")||{}).value||"",
        apgar:          getVal("f_apgar"),
        babyLocation:   (document.getElementById("f_babyLocation")||{}).value||"",
        feeding:        (document.getElementById("f_feeding")||{}).value||"",
        birthPlan:      getVal("f_birthPlan"),
        weight:         (document.getElementById("f_weight")||{}).value||"",
        height:         (document.getElementById("f_height")||{}).value||"",
        bmi:            (document.getElementById("f_bmi")||{}).value||"",
        medication:     getVal("f_medication"),
        procedure: getVal("f_procedure"),
        drains: getVal("f_drains"),
        mobilisation: getVal("f_mobilisation"),
        general: getVal("f_general"),
        // Labour fields — only saved when type === "labour"
        labourData: selectedType === "labour" ? (function(){
          function lGet(id){ var el=document.getElementById(id); return el ? el.value : ""; }
          return {
            lmp:          lGet("fl_lmp"),
            edd:          lGet("fl_edd"),
            gestation:    lGet("fl_gestation"),
            gravida:      lGet("fl_gravida"),
            onset:        lGet("fl_onset"),
            membranes:    lGet("fl_membranes"),
            romTime:      lGet("fl_romTime"),
            liquor:       lGet("fl_liquor"),
            ctgTime:      lGet("fl_ctgTime"),
            ctgClass:     lGet("fl_ctgClass"),
            fhr:          lGet("fl_fhr"),
            ctx:          lGet("fl_ctx"),
            ctxDur:       lGet("fl_ctxDur"),
            oxytocin:     lGet("fl_oxytocin"),
            analgesia:    lGet("fl_analgesia"),
            anaesthetist: lGet("fl_anaesthetist"),
            midwife:      lGet("fl_midwife"),
            obstetrician: lGet("fl_obstetrician"),
            modeDelivery: lGet("fl_modeDelivery"),
            deliveryTime: lGet("fl_deliveryTime"),
            babyWeight:   lGet("fl_babyWeight"),
            apgar:        lGet("fl_apgar"),
            babySex:      lGet("fl_babySex"),
            thirdStage:   lGet("fl_thirdStage"),
            perineum:     lGet("fl_perineum"),
            partograph:   window._currentPartographData || []
          };
        })() : (existing ? existing.labourData : undefined),
        // Pick the labs field that matches the currently selected patient type.
        // Both fields write to patient.labs; using the active type avoids the
        // "last writer wins" bug where switching tabs would blank the value.
        labs: (selectedType === "postnatal" ? getVal("f_labs_general") : getVal("f_labs")) ||
              getVal("f_labs_general") || getVal("f_labs"),
        allergy: (getVal("f_allergy")||"").toUpperCase().trim(),
        flags: getSelectedFlags(),
        admitted: existing ? existing.admitted : nowISO(),
        addedBy: existing ? existing.addedBy : staffName,
        lastUpdated: nowISO(),
        lastUpdatedBy: staffName,
        pid: existing && existing.pid ? existing.pid : genPid(),
        history: existing && existing.history ? existing.history : []
      };
      clipPatientText(w.rooms[key]);

      var isNew = !existing;
      hodLog(isNew ? "admit" : "edit",
        (isNew ? "Admitted" : "Updated") + " — bed " + key + " · ID " + pidOf(w.rooms[key]),
        currentWard().name
      );
      var _pr = currentBedForModal.room, _pb = currentBedForModal.bed;
      saveState();
      closePatientModal();
      render();
      setTimeout(function(){ if(window.flashCard) window.flashCard(_pr, _pb); }, 50);
    };
  }

  /* Progress Update Modal */
  var progressOverlay = document.getElementById("progressOverlay");
  var currentBedForProgress = null;
  var progressAcuity = "stable";

  function setProgressAcuityUI(acuity){
    progressAcuity = acuity;
    document.querySelectorAll("#acuityToggleProgress .acuity-btn").forEach(function(b){ b.classList.toggle("active", b.dataset.acuity === acuity); });
  }
  document.querySelectorAll("#acuityToggleProgress .acuity-btn").forEach(function(b){
    b.onclick = function(){ setProgressAcuityUI(b.dataset.acuity); };
  });

  function openProgressModal(room, bed){
    currentBedForProgress = {room:room, bed:bed};
    var patient = currentWard().rooms[bedKey(room, bed)];
    document.getElementById("progressModalTitle").textContent = "Progress Update — " + room + bed;
    var lastEntry = patient.history && patient.history.length ? patient.history[patient.history.length-1] : null;

    setProgressAcuityUI(patient.acuity || "stable");
    var ps = document.getElementById("p_situation");
    var pp = document.getElementById("p_plan");
    var pn = document.getElementById("p_nextReview");
    if(ps) ps.value = lastEntry ? lastEntry.situation : patient.situation || "";
    if(pp) pp.value = lastEntry ? lastEntry.plan : patient.plan || "";
    var plabs = document.getElementById("p_labs");
    if(plabs) plabs.value = "";
    clearVitals();
    // Load nextReview into time picker
    var prv = parseReviewISO((lastEntry && lastEntry.nextReview) ? lastEntry.nextReview : patient.nextReview || "");
    var pNR = document.getElementById("p_nextReview");
    var pNRD = document.getElementById("p_nextReviewDay");
    if(pNR) pNR.value = prv.time;
    if(pNRD) pNRD.value = prv.day;
    updateReviewPreview("p_nextReview","p_nextReviewDay","p_reviewPreview");

    if(progressOverlay) progressOverlay.classList.add("show");
  }

  function closeProgressModal(){
    if(progressOverlay) progressOverlay.classList.remove("show");
    currentBedForProgress = null;
    hideSaveError("progressSaveError");
  }

  var cProg = document.getElementById("closeProgressModal");
  var canProg = document.getElementById("cancelProgressModal");
  if(cProg) cProg.onclick = closeProgressModal;
  if(canProg) canProg.onclick = closeProgressModal;

  var saveProg = document.getElementById("saveProgressModal");
  if(saveProg){
    saveProg.onclick = function(){
      if(!currentBedForProgress) return;
      hideSaveError("progressSaveError");
      var staffName = ensureStaffName();
      if(!staffName){
        showSaveError("progressSaveError", "⚠️ Please set your name before saving. Tap \"👤 Set name\" in the top bar.");
        return;
      }
      var patient = currentWard().rooms[bedKey(currentBedForProgress.room, currentBedForProgress.bed)];
      var ps = document.getElementById("p_situation");
      var pp = document.getElementById("p_plan");
      var pn = document.getElementById("p_nextReview");

      var pLabs = document.getElementById("p_labs");
      var entry = {
        time: nowISO(),
        acuity: progressAcuity,
        situation: clipText(ps ? ps.value.trim() : "", 600),
        plan: clipText(pp ? pp.value.trim() : "", 600),
        labs: clipText(pLabs ? pLabs.value.trim() : "", 400),
        vitals: getVitals(),
        nextReview: buildReviewISO((document.getElementById("p_nextReview")||{}).value||"", (document.getElementById("p_nextReviewDay")||{}).value||"today"),
        updatedBy: staffName
      };
      patient.acuity = progressAcuity;
      patient.lastUpdated = entry.time;
      patient.lastUpdatedBy = staffName;
      if(!patient.history) patient.history = [];
      patient.history.push(entry);
      trimHistory(patient);
      hodLog("progress",
        "Progress note — bed " + currentBedForProgress.room + currentBedForProgress.bed +
        " · ID " + pidOf(patient) + " · " + progressAcuity,
        currentWard().name
      );
      saveState();
      var _flashRoom = currentBedForProgress.room, _flashBed = currentBedForProgress.bed;
      closeProgressModal();
      render();
      setTimeout(function(){ if(window.flashCard) window.flashCard(_flashRoom, _flashBed); }, 50);
    };
  }

  /* Handover Summary Export */
  function buildSummaryHtml(onlyWardId){
    var html = '<div class="summary-page">';
    var titleSuffix = onlyWardId ? (' — ' + escapeHtml(state.wards[onlyWardId].name)) : '';
    html += '<div class="summary-header"><h1>'+escapeHtml(state.appTitle||"Ward Board")+' — Handover Summary'+titleSuffix+'</h1>' +
      '<span class="meta">'+fmtTime(nowISO())+'</span></div>';

    var wardIds = onlyWardId ? [onlyWardId] : state.wardOrder;

    wardIds.forEach(function(wardId){
      var w = state.wards[wardId];
      if(!w || !w.rooms) return;
      var rows = [];
      var _hrc = w.roomCount || ROOMS_PER_WARD;
      for(var r=1; r<=_hrc; r++){
        var hasB = (w.roomConfig && w.roomConfig[r] && w.roomConfig[r].hasB) || !!w.rooms[r+"B"];
        var beds = hasB ? ["A", "B"] : ["A"];
        beds.forEach(function(bed){
          var p = w.rooms[bedKey(r,bed)];
          if(p) rows.push({room:r, bed:bed, patient:p});
        });
      }
      if(rows.length===0) return;

      html += '<div class="summary-ward-block"><div class="summary-ward-title">'+escapeHtml(w.name)+' ('+rows.length+' patients)</div>';
      html += '<table class="summary-table"><thead><tr>' +
        '<th>Bed</th><th>Name / Age</th><th>Type</th><th>Consultant</th><th>Diagnosis</th><th>Alerts</th><th>Situation / Plan</th><th>Next review</th><th>Acuity</th>' +
        '</tr></thead><tbody>';

      rows.forEach(function(row){
        var p = row.patient;
        var lastEntry = p.history && p.history.length ? p.history[p.history.length-1] : null;
        var situation = lastEntry ? lastEntry.situation : p.situation;
        var plan = lastEntry ? lastEntry.plan : p.plan;
        var nextReview = lastEntry && lastEntry.nextReview !== undefined ? lastEntry.nextReview : p.nextReview;
        var combined = [situation, plan].filter(Boolean).join(" — ");

        // Format next review
        var nrFormatted = "—";
        if(nextReview){
          var nrD = new Date(nextReview);
          nrFormatted = !isNaN(nrD.getTime())
            ? nrD.toLocaleString([],{weekday:'short',hour:'2-digit',minute:'2-digit',day:'2-digit',month:'short'})
            : escapeHtml(nextReview);
          if(isOverdue(p)) nrFormatted = '⏰ ' + nrFormatted + ' (OVERDUE)';
        }

        // Transfer indicator
        var txNote = p.transferredFrom ? ' <span style="color:#6243a0;font-size:7.5px;">⟵ '+escapeHtml(p.transferredFrom)+'</span>' : '';

        html += '<tr>' +
          '<td><span class="acuity-dot '+p.acuity+'"></span>'+row.room+row.bed+'</td>' +
          '<td>'+escapeHtml(p.name||"—")+txNote+(p.age?' <span style="color:#777;">'+escapeHtml(p.age)+'</span>':'')+'</td>' +
          '<td>'+(TYPE_LABEL[p.type]||"—")+'</td>' +
          '<td>'+escapeHtml(p.unit||"—")+'</td>' +
          '<td>'+escapeHtml(p.diagnosis||"—")+'</td>' +
          '<td style="'+(p.allergy?'color:#991b1b;font-weight:700;':'')+'">'+(p.allergy?'⚠️ '+escapeHtml(p.allergy):'')+((p.flags&&p.flags.length)?(p.allergy?' | ':'')+p.flags.join(', '):"")+'</td>' +
          '<td>'+escapeHtml(combined||"—")+'</td>' +
          '<td style="'+(isOverdue(p)?'color:#c0291f;font-weight:700;':'')+'">'+nrFormatted+'</td>' +
          '<td><span class="acuity-dot '+p.acuity+'"></span>'+(ACUITY_LABEL[p.acuity]||"Stable")+'</td>' +
          '</tr>';
      });
      html += '</tbody></table></div>';
    });

    html += '</div>';
    return html;
  }

  function runSummaryPrint(onlyWardId){
    var spv = document.getElementById("summaryPrintView");
    if(spv) spv.innerHTML = buildSummaryHtml(onlyWardId);
    document.body.classList.add("printing-summary");
    window.print();
    setTimeout(function(){ document.body.classList.remove("printing-summary"); }, 500);
  }

  var expSumBtn = document.getElementById("exportSummaryBtn");
  var handoverOverlay = document.getElementById("handoverOverlay");
  function closeHandoverModal(){ if(handoverOverlay) handoverOverlay.classList.remove("show"); }
  if(expSumBtn){
    expSumBtn.onclick = function(){
      var currentName = currentWard().name;
      var lbl = document.getElementById("handoverCurrentLabel");
      if(lbl) lbl.textContent = currentName;
      if(handoverOverlay) handoverOverlay.classList.add("show");
    };
  }
  var closeHO = document.getElementById("closeHandoverModal");
  if(closeHO) closeHO.onclick = closeHandoverModal;
  var hoCurrent = document.getElementById("handoverCurrentBtn");
  if(hoCurrent) hoCurrent.onclick = function(){
    closeHandoverModal();
    hodLog("handover", "Handover exported — " + currentWard().name + " only", currentWard().name);
    saveState();
    runSummaryPrint(activeWardId);
  };
  var hoAll = document.getElementById("handoverAllBtn");
  if(hoAll) hoAll.onclick = function(){
    closeHandoverModal();
    hodLog("handover", "Handover exported — all wards", "All");
    saveState();
    runSummaryPrint(null);
  };

  /* Full Print Generator */
  function buildFullPrintHtml(){
    var w = currentWard();
    var html = '<div class="summary-page">';
    html += '<div class="summary-header"><h1>'+escapeHtml(state.appTitle||"Ward Board")+' — ' + escapeHtml(w.name) + ' (Full Ward Board)</h1>' +
      '<span class="meta">'+fmtTime(nowISO())+'</span></div>';

    html += '<table class="summary-table"><thead><tr>' +
      '<th>Room / Bed</th><th>Status / Patient</th><th>Type / Unit</th><th>Acuity</th><th>Diagnosis & Situation</th><th>Plan & Next Review</th>' +
      '</tr></thead><tbody>';

    var _fprc = w.roomCount || ROOMS_PER_WARD;
    for(var r=1; r<=_fprc; r++){
      var hasB = (w.roomConfig && w.roomConfig[r] && w.roomConfig[r].hasB) || !!w.rooms[r+"B"];
      var beds = hasB ? ["A", "B"] : ["A"];
      beds.forEach(function(bed){
        var key = bedKey(r, bed);
        var p = w.rooms[key];
        html += '<tr>';
        html += '<td class="bed-col" style="font-size:11px;">Room ' + r + bed + '</td>';
        if(p){
          var lastEntry = p.history && p.history.length ? p.history[p.history.length-1] : null;
          var situation = lastEntry ? lastEntry.situation : p.situation;
          var plan = lastEntry ? lastEntry.plan : p.plan;
          var nextReview = lastEntry && lastEntry.nextReview !== undefined ? lastEntry.nextReview : p.nextReview;
          
          html += '<td><strong>'+escapeHtml(p.name||"Unnamed")+'</strong>'+(p.age?' ('+escapeHtml(p.age)+')':'')+'</td>';
          html += '<td>'+(TYPE_LABEL[p.type]||"—")+(p.unit?' / Unit '+escapeHtml(p.unit):'')+'</td>';
          html += '<td><span class="acuity-dot '+p.acuity+'"></span>'+(ACUITY_LABEL[p.acuity]||"Stable")+'</td>';
          html += '<td><strong>Dx:</strong> '+escapeHtml(p.diagnosis||"—")+'<br><strong>Sit:</strong> '+escapeHtml(situation||"—")+'</td>';
          html += '<td><strong>Plan:</strong> '+escapeHtml(plan||"—")+(nextReview?'<br><strong>Review:</strong> '+escapeHtml(nextReview):'')+'</td>';
        } else {
          html += '<td colspan="5" style="color:#777; font-style:italic;">Empty Bed</td>';
        }
        html += '</tr>';
      });
    }
    html += '</tbody></table></div>';
    return html;
  }

  var printBtn = document.getElementById("printBtn");
  if(printBtn){
    printBtn.onclick = function(){
      var fpv = document.getElementById("fullPrintView");
      if(fpv) fpv.innerHTML = buildFullPrintHtml();
      document.body.classList.add("printing-full");
      window.print();
      setTimeout(function(){ document.body.classList.remove("printing-full"); }, 500);
    };
  }

  /* Add empty ward message if no occupied patients visible */
  function checkEmptyWard(){
    var grid = document.getElementById("grid");
    if(!grid) return;
    var existingMsg = grid.querySelector(".empty-ward-msg");
    if(existingMsg) existingMsg.remove();
    var w = currentWard();
    var hasPatients = w && w.rooms && Object.values(w.rooms).some(Boolean);
    if(!hasPatients){
      var msg = document.createElement("div");
      msg.className = "empty-ward-msg";
      msg.innerHTML =
        '<div class="ewm-icon">🛏️</div>' +
        '<div class="ewm-title">Ward is clear</div>' +
        '<div class="ewm-sub">Tap any bed card to admit a patient</div>';
      grid.appendChild(msg);
    }
  }

  /* Hook urgent notification check and empty ward message into every render */
  var _origRender = render;
  render = function(){
    _origRender();
    checkEmptyWard();
    checkUrgentNotifications();
    renderOnCallBar();
    renderWardNotesBar();
    updateFeedBadge();
  };

  var searchBox = document.getElementById("searchBox");
  var unitFilter = document.getElementById("unitFilter");
  var typeFilter = document.getElementById("typeFilter");
  if(searchBox) searchBox.addEventListener("input", function(){
    render();
    renderCrossWardSearch(searchBox.value.trim());
    if(!searchBox.value.trim()){
      var hint = document.getElementById("crossWardHint");
      if(hint) hint.style.display = "none";
    }
  });
  if(unitFilter) unitFilter.addEventListener("change", render);
  if(typeFilter) typeFilter.addEventListener("change", render);

  function tickClock(){
    var el = document.getElementById("clock");
    if(el){
      el.textContent = new Date().toLocaleString([], {weekday:'short', hour:'2-digit', minute:'2-digit', day:'2-digit', month:'short'});
    }
  }
  tickClock();
  setInterval(tickClock, 1000*30);

  // Global callback invoked directly by the Firebase module whenever cloud data arrives
  var _remoteSig = null, _persistTimer = null, _renderTimer = null;
  window.handleRemoteState = function(remoteState){
    if(remoteState && (remoteState.wards || remoteState.wardOrder)){
      var sig = JSON.stringify(remoteState);
      if(sig === _remoteSig) return;            // same snapshot again — nothing to do
      _remoteSig = sig;
      isRemoteUpdate = true;
      var previousWardName = (state.wards && state.wards[activeWardId]) ? state.wards[activeWardId].name : null;
      state = normalizeState(remoteState);

      // Keep the user on the same ward tab by name even if ward IDs came from another device
      if(previousWardName && (!state.wards[activeWardId] || state.wards[activeWardId].name !== previousWardName)){
        state.wardOrder.forEach(function(id){
          if(state.wards[id] && state.wards[id].name === previousWardName){
            activeWardId = id;
          }
        });
      }

      clearTimeout(_persistTimer);
      _persistTimer = setTimeout(function(){ try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }catch(e){} }, 800);
      var tEl = document.getElementById("appTitle");
      if(tEl && state.appTitle) tEl.textContent = state.appTitle;

      // Don't re-render while a modal is open — it would clear the grid behind the modal.
      // Instead, set a flag so the modal's close handler triggers a render automatically.
      var anyModalOpen = document.querySelector(".overlay.show");
      if(!anyModalOpen) {
        clearTimeout(_renderTimer);              // several quick updates → one redraw
        _renderTimer = setTimeout(function(){ isRemoteUpdate = true; try{ render(); } finally { isRemoteUpdate = false; } }, 60);
      } else {
        window._pendingRemoteRender = true;
      }
      isRemoteUpdate = false;
    } else {
      // Cloud DB is empty — push initial state up to the cloud
      saveState();
    }
  };

  // Any overlay close should check if a remote update arrived while it was open
  document.addEventListener("click", function(e){
    // Detect clicks on close/cancel buttons inside overlays
    var t = e.target;
    if(!t) return;
    var isCloseAction = t.classList.contains("modal-close") ||
                        t.classList.contains("btn-outline") ||
                        (t.id && (t.id.indexOf("close") === 0 || t.id.indexOf("cancel") === 0));
    if(isCloseAction && window._pendingRemoteRender){
      setTimeout(function(){
        if(!document.querySelector(".overlay.show")){
          window._pendingRemoteRender = false;
          render();
        }
      }, 150);
    }
  }, true);

  /* ============================================================
     NEXT REVIEW — time picker helpers
  ============================================================ */
  /* Build a full ISO datetime string from time (HH:MM) + day (today/tomorrow) */
  function buildReviewISO(timeVal, dayVal){
    if(!timeVal) return "";
    var parts = timeVal.split(":");
    if(parts.length < 2) return "";
    var h = parseInt(parts[0],10), m = parseInt(parts[1],10);
    var d = new Date();
    if(dayVal === "tomorrow") d.setDate(d.getDate()+1);
    d.setHours(h, m, 0, 0);
    return d.toISOString();
  }

  /* Parse a stored ISO or legacy free-text value back into {time, day} for the picker */
  function parseReviewISO(stored){
    if(!stored) return {time:"", day:"today"};
    var d = new Date(stored);
    if(!isNaN(d.getTime())){
      var now = new Date();
      var hh = String(d.getHours()).padStart(2,"0");
      var mm = String(d.getMinutes()).padStart(2,"0");
      var day = d.toDateString() === now.toDateString() ? "today" : "tomorrow";
      return {time: hh+":"+mm, day: day};
    }
    // Legacy free-text — just show it as a note
    return {time:"", day:"today", legacy: stored};
  }

  function updateReviewPreview(timeId, dayId, previewId){
    var t = (document.getElementById(timeId)||{}).value || "";
    var d = (document.getElementById(dayId)||{}).value || "today";
    var p = document.getElementById(previewId);
    if(!p) return;
    if(!t){ p.textContent=""; return; }
    var iso = buildReviewISO(t, d);
    if(!iso){ p.textContent=""; return; }
    var dt = new Date(iso);
    p.textContent = "⏰ Reviewing " + dt.toLocaleDateString([],{weekday:"short"}) + " at " + dt.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
  }

  ["f_nextReview","f_nextReviewDay"].forEach(function(id){
    var el = document.getElementById(id);
    if(el) el.addEventListener("change", function(){ updateReviewPreview("f_nextReview","f_nextReviewDay","f_reviewPreview"); });
  });
  ["p_nextReview","p_nextReviewDay"].forEach(function(id){
    var el = document.getElementById(id);
    if(el) el.addEventListener("change", function(){ updateReviewPreview("p_nextReview","p_nextReviewDay","p_reviewPreview"); });
  });
  var _safeEl31 = document.getElementById("f_clearReview"); if(_safeEl31) _safeEl31.onclick = function(){ document.getElementById("f_nextReview").value=""; document.getElementById("f_nextReviewDay").value="today"; updateReviewPreview("f_nextReview","f_nextReviewDay","f_reviewPreview"); };
  var _safeEl32 = document.getElementById("p_clearReview"); if(_safeEl32) _safeEl32.onclick = function(){ document.getElementById("p_nextReview").value=""; document.getElementById("p_nextReviewDay").value="today"; updateReviewPreview("p_nextReview","p_nextReviewDay","p_reviewPreview"); };


  /* ============================================================
     FEATURE: PATIENT TRANSFER
  ============================================================ */
  var _pendingTransfer = null;

  function openTransferModal(room, bed){
    var w = currentWard();
    var patient = w.rooms[bedKey(room,bed)];
    if(!patient) return;
    _pendingTransfer = { fromWardId: activeWardId, room: room, bed: bed };

    var label = document.getElementById("transferPatientLabel");
    if(label) label.textContent = (patient.name||"Patient") + " — currently in " + w.name + ", Bed " + room + bed;

    // Populate ward select (exclude current ward)
    var wardSel = document.getElementById("transferWardSelect");
    wardSel.innerHTML = "";
    state.wardOrder.forEach(function(id){
      if(id === activeWardId) return;
      var opt = document.createElement("option");
      opt.value = id;
      opt.textContent = state.wards[id].name;
      wardSel.appendChild(opt);
    });
    if(!wardSel.options.length){
      document.getElementById("transferError").textContent = "No other wards available. Add another ward first.";
      document.getElementById("transferError").style.display = "block";
      document.getElementById("confirmTransfer").disabled = true;
    } else {
      document.getElementById("transferError").style.display = "none";
      document.getElementById("confirmTransfer").disabled = false;
      populateTransferBeds(wardSel.value);
    }
    document.getElementById("transferOverlay").classList.add("show");
  }

  function populateTransferBeds(wardId){
    var bedSel = document.getElementById("transferBedSelect");
    bedSel.innerHTML = "";
    var w = state.wards[wardId]; if(!w) return;
    var _trc = w.roomCount || ROOMS_PER_WARD;
    for(var r=1; r<=_trc; r++){
      ["A","B"].forEach(function(b){
        var key = r+b;
        if(b==="B" && !(w.roomConfig&&w.roomConfig[r]&&w.roomConfig[r].hasB) && !w.rooms[key]) return;
        if(!w.rooms[key]){
          var opt = document.createElement("option");
          opt.value = key;
          opt.textContent = "Bed " + key + " (empty)";
          bedSel.appendChild(opt);
        }
      });
    }
    if(!bedSel.options.length){
      var opt = document.createElement("option"); opt.value=""; opt.textContent="No empty beds"; bedSel.appendChild(opt);
      document.getElementById("confirmTransfer").disabled = true;
    } else {
      document.getElementById("confirmTransfer").disabled = false;
    }
  }

  var _safeEl33 = document.getElementById("transferWardSelect"); if(_safeEl33) _safeEl33.addEventListener("change", function(){ populateTransferBeds(this.value); });
  var _safeEl34 = document.getElementById("closeTransfer"); if(_safeEl34) _safeEl34.onclick = function(){ document.getElementById("transferOverlay").classList.remove("show"); _pendingTransfer=null; };
  var _safeEl35 = document.getElementById("cancelTransfer"); if(_safeEl35) _safeEl35.onclick = function(){ document.getElementById("transferOverlay").classList.remove("show"); _pendingTransfer=null; };

  var _safeEl36 = document.getElementById("confirmTransfer"); if(_safeEl36) _safeEl36.onclick = function(){
    if(!_pendingTransfer) return;
    var toWardId = document.getElementById("transferWardSelect").value;
    var toBed    = document.getElementById("transferBedSelect").value;
    if(!toWardId || !toBed){ document.getElementById("transferError").textContent="Please select a destination bed."; document.getElementById("transferError").style.display="block"; return; }
    var fromW = state.wards[_pendingTransfer.fromWardId];
    var toW   = state.wards[toWardId];
    var key   = bedKey(_pendingTransfer.room, _pendingTransfer.bed);
    var patient = fromW.rooms[key];
    if(!patient) return;

    // Log the transfer
    hodLog("transfer", "Transferred — ID "+pidOf(patient)+" from "+fromW.name+" "+_pendingTransfer.room+_pendingTransfer.bed+" → "+toW.name+" "+toBed, fromW.name);

    // Move patient
    toW.rooms[toBed] = Object.assign({}, patient, {
      transferredFrom: fromW.name + " " + _pendingTransfer.room + _pendingTransfer.bed,
      transferredAt:   nowISO(),
      transferredBy:   getStaffName()||"Staff"
    });
    delete fromW.rooms[key];
    saveState();
    document.getElementById("transferOverlay").classList.remove("show");
    _pendingTransfer = null;
    render();
  };


  /* ============================================================
     FEATURE: DISCHARGE SUMMARY
  ============================================================ */
  var _pendingDischarge = null;

  function openDischargeSummary(room, bed){
    var w = currentWard();
    var patient = w.rooms[bedKey(room, bed)];
    if(!patient) return;
    _pendingDischarge = {room:room, bed:bed};

    var lastEntry = patient.history && patient.history.length ? patient.history[patient.history.length-1] : null;
    var situation = lastEntry ? lastEntry.situation : patient.situation;
    var plan      = lastEntry ? lastEntry.plan      : patient.plan;

    function row(label, value){
      return '<div class="ds-block"><div class="ds-label">'+label+'</div><div class="ds-value">'+(value ? escapeHtml(value) : '<em style="color:var(--ink-soft)">Not recorded</em>')+'</div></div>';
    }

    var html =
      '<div style="text-align:center;margin-bottom:16px;">' +
        '<div style="font-size:1rem;font-weight:600;">'+escapeHtml(w.name)+' — Bed '+room+bed+'</div>' +
        '<div style="font-size:0.78rem;color:var(--ink-soft);">Discharge note generated '+fmtTime(nowISO())+'</div>' +
      '</div>' +
      row("Patient name / initials", patient.name) +
      row("Age / gravida/parity", patient.age) +
      row("Patient type", TYPE_LABEL[patient.type] || patient.type) +
      row("Unit / consultant", patient.unit) +
      row("Diagnosis / indication", patient.diagnosis) +
      (patient.type==="antenatal" ?
        row("Gestation at admission", (patient.lmp ? calcGestationFromLMP(patient.lmp) : "") || patient.gestation || "") +
        row("LMP", patient.lmp ? new Date(patient.lmp).toLocaleDateString([],{day:"2-digit",month:"short",year:"numeric"}) : "") +
        row("EDD", patient.edd ? new Date(patient.edd).toLocaleDateString([],{day:"2-digit",month:"short",year:"numeric"}) : "") +
        row("Indication", patient.indication) +
        row("Fetal monitoring", patient.fetal) : "") +
      (patient.type==="postnatal" ?
        row("Mode of delivery", patient.modeDelivery) +
        row("Day post-delivery", patient.dayPostDelivery) +
        row("Baby weight / APGAR", (patient.babyWeight?patient.babyWeight+"g":"") + (patient.apgar?" · APGAR "+patient.apgar:"")) +
        row("Baby location", patient.babyLocation) +
        row("Feeding", patient.feeding) +
        row("Baby / paediatric notes", patient.baby) +
        row("VTE prophylaxis", patient.vte) : "") +
      (patient.weight ? row("Weight / BMI", patient.weight+"kg"+(patient.bmi?" · BMI "+patient.bmi:"")) : "") +
      (patient.medication ? row("Medications", patient.medication) : "") +
      (patient.birthPlan  ? row("Birth plan", patient.birthPlan)   : "") +
      (patient.type==="gynae"     ? row("Procedure", patient.procedure) + row("Drains", patient.drains) + row("Mobilisation", patient.mobilisation) : "") +
      row("Final situation", situation) +
      row("Discharge plan", plan) +
      row("General notes", patient.general) +
      row("Labs / investigations", patient.labs) +
      row("Admitted", fmtTime(patient.admitted) + " by " + (patient.addedBy||"Staff")) +
      row("Admitted by", patient.addedBy) +
      row("Discharged by", getStaffName()||"Staff") +
      '<div class="ds-block"><div class="ds-label">Safety checklist at discharge</div><div class="ds-value">' +
        (patient.checklist ? [
          patient.checklist.vte  ? "✓ VTE assessed" : "✗ VTE not checked",
          patient.checklist.edd  ? "✓ EDD/Gestation confirmed" : "✗ EDD/Gestation not confirmed",
          patient.checklist.consult ? "✓ Consultant updated" : "✗ Consultant not updated"
        ].join(" &nbsp;·&nbsp; ") : "Not recorded") +
      '</div></div>';

    document.getElementById("dischargeSummaryContent").innerHTML = html;
    document.getElementById("dischargeSummaryOverlay").classList.add("show");
  }

  var _safeEl37 = document.getElementById("closeDischargeSummary"); if(_safeEl37) _safeEl37.onclick = function(){ document.getElementById("dischargeSummaryOverlay").classList.remove("show"); _pendingDischarge=null; };
  var _safeEl38 = document.getElementById("cancelDischargeSummary"); if(_safeEl38) _safeEl38.onclick = function(){ document.getElementById("dischargeSummaryOverlay").classList.remove("show"); _pendingDischarge=null; };

  var _safeEl39 = document.getElementById("printDischargeSummary"); if(_safeEl39) _safeEl39.onclick = function(){
    var content = document.getElementById("dischargeSummaryContent").innerHTML;
    var win = window.open("","_blank","width=700,height=900");
    win.document.write('<html><head><title>Discharge Summary</title><style>body{font-family:sans-serif;padding:32px;font-size:11pt;line-height:1.6}.ds-label{font-size:8pt;text-transform:uppercase;letter-spacing:.05em;color:#666;margin-bottom:2px}.ds-value{font-size:11pt;margin-bottom:12px;border-bottom:1px solid #eee;padding-bottom:8px}</style></head><body>'+content+'</body></html>');
    win.document.close();
    win.focus();
    setTimeout(function(){ win.print(); }, 300);
  };

  var _safeEl40 = document.getElementById("confirmDischargeBtn"); if(_safeEl40) _safeEl40.onclick = function(){
    if(!_pendingDischarge) return;
    var room = _pendingDischarge.room, bed = _pendingDischarge.bed;
    var dischargedName = (currentWard().rooms[bedKey(room,bed)]||{}).name || (room+bed);
    hodLog("discharge","Discharged — bed "+room+bed+" · ID "+pidOf(currentWard().rooms[bedKey(room,bed)]), currentWard().name);
    delete currentWard().rooms[bedKey(room,bed)];
    saveState();
    document.getElementById("dischargeSummaryOverlay").classList.remove("show");
    _pendingDischarge = null;
    render();
  };


  /* ============================================================
     FEATURE: LEAD STATISTICS DASHBOARD
  ============================================================ */
  function openHodStats(){
    var sel = document.getElementById("statsWard");
    if(sel){
      sel.innerHTML = '<option value="">All wards</option>';
      state.wardOrder.forEach(function(id){
        var w = state.wards[id]; if(!w) return;
        var o = document.createElement("option"); o.value = id; o.textContent = w.name;
        sel.appendChild(o);
      });
    }
    renderStats();
    document.getElementById("hodStatsOverlay").classList.add("show");
  }

  var _safeEl41 = document.getElementById("closeHodStats"); if(_safeEl41) _safeEl41.onclick = function(){ document.getElementById("hodStatsOverlay").classList.remove("show"); };
  var _safeEl42 = document.getElementById("statsPeriod"); if(_safeEl42) _safeEl42.addEventListener("change", renderStats);
  var _safeEl43 = document.getElementById("statsWard"); if(_safeEl43) _safeEl43.addEventListener("change", renderStats);

  function renderStats(){
    var days    = parseInt(document.getElementById("statsPeriod").value||"30", 10);
    var wardId  = document.getElementById("statsWard").value || "";
    var cutoff  = Date.now() - days*24*60*60*1000;
    var log     = (state.hodLog||[]).filter(function(e){ return new Date(e.time).getTime() >= cutoff && (!wardId || (state.wards[wardId] && e.ward === state.wards[wardId].name)); });

    var admits    = log.filter(function(e){ return e.type==="admit"; }).length;
    var discharges= log.filter(function(e){ return e.type==="discharge"; }).length;
    var updates   = log.filter(function(e){ return e.type==="progress"; }).length;
    var handovers = log.filter(function(e){ return e.type==="handover"; }).length;

    // Current patients in chosen ward(s)
    var currentAntenatal=0, currentPostnatal=0, currentGynae=0, currentUrgent=0;
    var wards = wardId ? [wardId] : state.wardOrder;
    wards.forEach(function(id){
      var w = state.wards[id]; if(!w||!w.rooms) return;
      Object.values(w.rooms).forEach(function(p){
        if(!p) return;
        if(p.type==="antenatal") currentAntenatal++;
        else if(p.type==="postnatal") currentPostnatal++;
        else if(p.type==="gynae") currentGynae++;
        if(p.acuity==="urgent") currentUrgent++;
      });
    });
    var currentTotal = currentAntenatal + currentPostnatal + currentGynae;

    // Staff activity from log
    var staffCounts = {};
    log.forEach(function(e){ if(e.by){ staffCounts[e.by] = (staffCounts[e.by]||0)+1; } });
    var topStaff = Object.entries(staffCounts).sort(function(a,b){ return b[1]-a[1]; }).slice(0,5);

    function pct(n){ return currentTotal ? Math.round(n/currentTotal*100) : 0; }
    function bar(label, n, color){
      return '<div class="stat-bar-wrap"><div class="stat-bar-label"><span>'+escapeHtml(label)+'</span><span>'+n+'</span></div><div class="stat-bar-track"><div class="stat-bar-fill" style="width:'+pct(n)+'%;background:'+color+';"></div></div></div>';
    }

    var html =
      '<div class="stats-grid">' +
        '<div class="stat-box"><div class="sn">'+currentTotal+'</div><div class="sl">Current patients</div></div>' +
        '<div class="stat-box"><div class="sn" style="color:var(--accent)">'+admits+'</div><div class="sl">Admissions</div></div>' +
        '<div class="stat-box"><div class="sn" style="color:var(--red)">'+discharges+'</div><div class="sl">Discharges</div></div>' +
        '<div class="stat-box"><div class="sn" style="color:var(--amber)">'+currentUrgent+'</div><div class="sl">Urgent now</div></div>' +
        '<div class="stat-box"><div class="sn">'+updates+'</div><div class="sl">Progress notes</div></div>' +
        '<div class="stat-box"><div class="sn">'+handovers+'</div><div class="sl">Handovers</div></div>' +
      '</div>' +
      '<div style="font-size:0.78rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--ink-soft);margin-bottom:8px;">Current patient mix</div>' +
      bar("Antenatal", currentAntenatal, "var(--accent)") +
      bar("Postnatal",  currentPostnatal, "var(--purple)") +
      bar("Gynaecology", currentGynae, "#b5580d") +
      '<div style="font-size:0.78rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--ink-soft);margin:14px 0 8px;">Most active staff (last '+days+' days)</div>';

    if(topStaff.length === 0){
      html += '<div style="color:var(--ink-soft);font-size:0.85rem;">No activity recorded yet.</div>';
    } else {
      var maxActivity = topStaff[0][1] || 1;
      topStaff.forEach(function(s){
        html += '<div class="stat-bar-wrap"><div class="stat-bar-label"><span>'+escapeHtml(s[0])+'</span><span>'+s[1]+' actions</span></div><div class="stat-bar-track"><div class="stat-bar-fill" style="width:'+Math.round(s[1]/maxActivity*100)+'%;background:var(--accent);"></div></div></div>';
      });
    }

    document.getElementById("statsContent").innerHTML = html;
  }

  // Wire Lead panel → stats button
  var _safeEl44 = document.getElementById("hod_statsBtn"); if(_safeEl44) _safeEl44.onclick = function(){
    document.getElementById("hodPanelOverlay").classList.remove("show");
    openHodStats();
  };


  /* ============================================================
     FEATURE: WEIGHT / BMI AUTO-CALC
  ============================================================ */
  function calcBMI(weightKg, heightCm){
    if(!weightKg || !heightCm) return "";
    var bmi = weightKg / Math.pow(heightCm/100, 2);
    return bmi.toFixed(1);
  }
  function bmiCategory(bmi){
    var b = parseFloat(bmi);
    if(isNaN(b)) return "";
    if(b < 18.5) return " (Underweight)";
    if(b < 25)   return " (Normal)";
    if(b < 30)   return " (Overweight)";
    if(b < 35)   return " (Obese I)";
    if(b < 40)   return " (Obese II)";
    return " (Obese III)";
  }
  function wireBMICalc(){
    var wEl = document.getElementById("f_weight");
    var hEl = document.getElementById("f_height");
    var bEl = document.getElementById("f_bmi");
    var dEl = document.getElementById("f_bmi_display");
    function update(){
      var w = parseFloat((wEl||{}).value);
      var h = parseFloat((hEl||{}).value);
      var bmi = calcBMI(w, h);
      if(bEl) bEl.value = bmi ? bmi + bmiCategory(bmi) : "";
      if(dEl) dEl.textContent = bmi ? bmi : "";
    }
    if(wEl) wEl.addEventListener("input", update);
    if(hEl) hEl.addEventListener("input", update);
  }
  /* wireBMICalc() is called inside openPatientModal instead of at startup
     because the fields don't exist in the DOM until the modal opens */

  /* ============================================================
     FEATURE: WARD ROUND TIMER
  ============================================================ */
  var _roundStart = null;
  var _roundInterval = null;

  function formatDuration(ms){
    var totalSec = Math.floor(ms/1000);
    var mins = Math.floor(totalSec/60);
    var secs = totalSec % 60;
    return (mins < 10 ? "0" : "") + mins + ":" + (secs < 10 ? "0" : "") + secs;
  }

  var roundTimerBtn = document.getElementById("roundTimerBtn");
  if(roundTimerBtn){
    roundTimerBtn.onclick = function(){
      if(!_roundStart){
        // Start
        _roundStart = Date.now();
        roundTimerBtn.classList.add("running");
        _roundInterval = setInterval(function(){
          var elapsed = Date.now() - _roundStart;
          roundTimerBtn.textContent = "⏱ Round — " + formatDuration(elapsed);
        }, 1000);
        // Log to activity feed
        hodLog("progress", "Ward round started", currentWard().name);
        saveState();
        showToast("⏱ Round timer started");
      } else {
        // Stop
        var elapsed = Date.now() - _roundStart;
        clearInterval(_roundInterval);
        _roundInterval = null;
        var dur = formatDuration(elapsed);
        _roundStart = null;
        roundTimerBtn.classList.remove("running");
        roundTimerBtn.textContent = "⏱ Start round";
        hodLog("progress", "Ward round completed — duration: " + dur, currentWard().name);
        saveState();
        showToast("✓ Round complete — " + dur);
      }
    };
  }

  /* ============================================================
     FEATURE: PRINT ON-CALL ROSTER
  ============================================================ */
  function printOnCallRoster(){
    var staff = state.onCallStaff || [];
    var date  = new Date().toLocaleDateString([], {weekday:"long", day:"2-digit", month:"long", year:"numeric"});
    var time  = new Date().toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"});

    var rows = staff.filter(function(s){ return s.name && s.name.trim(); }).map(function(s){
      return '<tr style="border-bottom:1px solid #eee;">'+
        '<td style="padding:10px 12px;font-weight:700;font-size:11pt;">'+escapeHtml(s.role||"—")+'</td>'+
        '<td style="padding:10px 12px;font-size:11pt;">'+escapeHtml(s.name||"—")+'</td>'+
        '<td style="padding:10px 12px;font-size:11pt;color:#0d7a68;">'+escapeHtml(s.ward||"—")+'</td>'+
      '</tr>';
    }).join("");

    if(!rows){
      showToast("No on-call staff set — tap ✏️ Edit first");
      return;
    }

    var html = '<html><head><title>On-call Roster</title><style>'+
      'body{font-family:Arial,sans-serif;padding:28px 32px;color:#111;}'+
      'h1{font-size:16pt;margin:0 0 4px;}'+
      '.meta{font-size:9pt;color:#555;margin-bottom:20px;}'+
      'table{width:100%;border-collapse:collapse;border:1px solid #ddd;}'+
      'th{text-align:left;padding:8px 12px;font-size:9pt;text-transform:uppercase;'+
         'letter-spacing:0.05em;color:#555;background:#f4f6f8;border-bottom:2px solid #222;}'+
      '.footer{margin-top:16px;font-size:8pt;color:#888;border-top:1px solid #ddd;padding-top:8px;}'+
      '@media print{button{display:none!important;}}'+
      '</style></head><body>'+
      '<h1>📞 On-call Roster</h1>'+
      '<div class="meta">'+escapeHtml(state.appTitle||"Ward Board")+' &nbsp;·&nbsp; '+date+' &nbsp;·&nbsp; Printed at '+time+'</div>'+
      '<table><thead><tr>'+
        '<th style="width:30%">Role</th>'+
        '<th style="width:35%">Name / Initials</th>'+
        '<th style="width:35%">Ward / Rooms</th>'+
      '</tr></thead><tbody>'+rows+'</tbody></table>'+
      '<div class="footer">Ward Board v1.2 · CONFIDENTIAL — For internal use only · Do not leave unattended</div>'+
      '</body></html>';

    var win = window.open("","_blank","width=600,height=500");
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(function(){ win.print(); }, 300);
    document.getElementById("overflowMenu").style.display = "none";
  }

  var printOnCallBtn = document.getElementById("printOnCallBtn");
  if(printOnCallBtn) printOnCallBtn.onclick = printOnCallRoster;

  /* ============================================================
     FEATURE: WARD DELETE (Lead panel)
  ============================================================ */
  function renderLeadWardDeleteList(){
    var container = document.getElementById("hod_wardDeleteList");
    if(!container) return;
    container.innerHTML = "";
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w) return;
      var occupied = Object.keys(w.rooms||{}).filter(function(k){ return !!w.rooms[k]; }).length;
      var row = document.createElement("div");
      row.style.cssText = "display:flex;gap:8px;align-items:center;";
      var lbl = document.createElement("span");
      lbl.style.cssText = "flex:1;font-size:0.84rem;font-weight:600;";
      lbl.textContent = w.name + (occupied ? " ("+occupied+" patient"+(occupied>1?"s":"")+")":"  — empty");
      var del = document.createElement("button");
      del.className = "btn-danger-outline btn-small";
      del.textContent = "Delete";
      del.disabled = occupied > 0;
      del.title = occupied > 0 ? "Discharge all patients before deleting" : "Delete this ward";
      del.onclick = (function(wid, wname){
        return function(){
          showConfirm("Delete ward", "Permanently delete \""+wname+"\"? This cannot be undone.", "Delete ward", "btn-danger-outline", function(){
            var idx = state.wardOrder.indexOf(wid);
            if(idx > -1) state.wardOrder.splice(idx,1);
            delete state.wards[wid];
            if(activeWardId === wid) activeWardId = state.wardOrder[0];
            saveState(); render();
            renderLeadWardDeleteList();
          });
        };
      })(id, w.name);
      row.appendChild(lbl); row.appendChild(del);
      container.appendChild(row);
    });
  }

  /* ============================================================
     FEATURE: CROSS-WARD PATIENT SEARCH
  ============================================================ */
  function renderCrossWardSearch(query){
    if(!query || query.length < 2) return; // only kick in with 2+ chars
    var q = query.toLowerCase();
    var results = [];
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w||!w.rooms) return;
      Object.keys(w.rooms).forEach(function(bKey){
        var p = w.rooms[bKey]; if(!p) return;
        var searchable = [p.name,p.diagnosis,p.unit,p.gestation,p.indication,p.procedure].filter(Boolean).join(" ").toLowerCase();
        if(searchable.includes(q)){
          results.push({wardId:id, wardName:w.name, bedKey:bKey, patient:p});
        }
      });
    });
    // If results are from other wards, show a cross-ward hint
    var otherWard = results.filter(function(r){ return r.wardId !== activeWardId; });
    var hint = document.getElementById("crossWardHint");
    if(!hint){
      hint = document.createElement("div");
      hint.id = "crossWardHint";
      hint.style.cssText = "font-size:0.78rem;padding:6px 16px 2px;color:var(--accent);font-weight:600;background:var(--accent-soft);";
      var toolbar = document.querySelector(".toolbar");
      if(toolbar) toolbar.parentNode.insertBefore(hint, toolbar.nextSibling);
    }
    if(otherWard.length){
      hint.style.display = "block";
      hint.innerHTML = "🔍 Also found in other wards: " + otherWard.map(function(r){
        return '<a href="#" style="color:var(--accent);font-weight:700;text-decoration:underline;" onclick="activeWardId=\''+r.wardId+'\';render();document.getElementById(\'searchBox\').value=\''+escapeHtml(query)+'\';render();event.preventDefault();">'+escapeHtml(r.wardName)+'</a>';
      }).join(", ");
    } else {
      hint.style.display = "none";
    }
  }

  /* ============================================================
     FEATURE: DATA BACKUP
  ============================================================ */
  var _safeEl45 = document.getElementById("hod_backupBtn"); if(_safeEl45) _safeEl45.onclick = function(){
    document.getElementById("hodPanelOverlay").classList.remove("show");
    openBackupModal();
  };

  function openBackupModal(){
    var info = document.getElementById("backupInfo");
    if(info){
      var totalPatients = 0;
      state.wardOrder.forEach(function(id){
        var w = state.wards[id]; if(!w||!w.rooms) return;
        totalPatients += Object.values(w.rooms).filter(Boolean).length;
      });
      info.innerHTML =
        "<strong>Wards:</strong> "+state.wardOrder.length+"<br>"+
        "<strong>Current patients:</strong> "+totalPatients+"<br>"+
        "<strong>History entries:</strong> "+((state.hodLog||[]).length)+"<br>"+
        "<strong>Backup time:</strong> "+new Date().toLocaleString();
    }
    document.getElementById("backupOverlay").classList.add("show");
  }

  var _safeEl46 = document.getElementById("closeBackup"); if(_safeEl46) _safeEl46.onclick = function(){ document.getElementById("backupOverlay").classList.remove("show"); };
  var _safeEl47 = document.getElementById("cancelBackup"); if(_safeEl47) _safeEl47.onclick = function(){ document.getElementById("backupOverlay").classList.remove("show"); };
  var _safeEl48 = document.getElementById("downloadBackup"); if(_safeEl48) _safeEl48.onclick = function(){
    var data = JSON.stringify({
      exportedAt: nowISO(),
      exportedBy: getStaffName()||"Lead",
      appVersion: "v3.14.0",
      state: state
    }, null, 2);
    var blob = new Blob([data], {type:"application/json"});
    var url  = URL.createObjectURL(blob);
    var a    = document.createElement("a");
    a.href   = url;
    a.download = "ward-board-backup-"+new Date().toISOString().slice(0,10)+".json";
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    document.getElementById("backupOverlay").classList.remove("show");
  };

  /* ── Audit trail export (CSV + JSON) ──────────────────────── */
  function buildAuditRows(){
    // Merge hodLog entries from state; normalise to flat objects
    var log = (state.hodLog || []).slice().reverse(); // newest first
    return log.map(function(e, i){
      return {
        index:     log.length - i,
        timestamp: e.time  || "",
        type:      e.type  || "",
        ward:      e.ward  || "",
        detail:    e.detail|| "",
        by:        e.by    || ""
      };
    });
  }

  function downloadAudit(format){
    var rows = buildAuditRows();
    var date = new Date().toISOString().slice(0,10);
    var filename = "ward-board-audit-" + date + "." + format;
    var blob, url;

    if(format === "json"){
      blob = new Blob([JSON.stringify({
        exportedAt: nowISO(),
        exportedBy: getStaffName()||"Lead",
        appVersion: "v3.14.0",
        entries: rows
      }, null, 2)], {type:"application/json"});
    } else {
      // CSV — quote any field that contains a comma or quote
      var q = function(v){ v = String(v||""); return /[,"\n]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; };
      var header = ["#","Timestamp","Type","Ward","Detail","By"].map(q).join(",");
      var lines  = rows.map(function(r){
        return [r.index, r.timestamp, r.type, r.ward, r.detail, r.by].map(q).join(",");
      });
      blob = new Blob([header+"\n"+lines.join("\n")], {type:"text/csv"});
    }

    url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("✓ Audit log exported (" + rows.length + " entries)");
    document.getElementById("backupOverlay").classList.remove("show");
  }

  var _auditCSV  = document.getElementById("downloadAuditCSV");
  var _auditJSON = document.getElementById("downloadAuditJSON");
  if(_auditCSV)  _auditCSV.onclick  = function(){ downloadAudit("csv");  };
  if(_auditJSON) _auditJSON.onclick = function(){ downloadAudit("json"); };

  /* ============================================================
     FEATURE: CENSUS REPORT (printable)
  ============================================================ */
  var _safeEl49 = document.getElementById("hod_censusBtn"); if(_safeEl49) _safeEl49.onclick = function(){
    document.getElementById("hodPanelOverlay").classList.remove("show");
    openCensusModal();
  };

  function openCensusModal(){
    // Populate ward selector
    var sel = document.getElementById("censusWardSel");
    sel.innerHTML = '<option value="">All wards</option>';
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w) return;
      var o = document.createElement("option"); o.value=id; o.textContent=w.name;
      sel.appendChild(o);
    });
    // Set today's date
    var dateEl = document.getElementById("censusDate");
    if(dateEl) dateEl.value = new Date().toISOString().slice(0,10);
    document.getElementById("censusOverlay").classList.add("show");
  }

  var _safeEl50 = document.getElementById("closeCensus"); if(_safeEl50) _safeEl50.onclick = function(){ document.getElementById("censusOverlay").classList.remove("show"); };
  var _safeEl51 = document.getElementById("cancelCensus"); if(_safeEl51) _safeEl51.onclick = function(){ document.getElementById("censusOverlay").classList.remove("show"); };
  var _safeEl52 = document.getElementById("printCensus"); if(_safeEl52) _safeEl52.onclick = function(){
    var wardId   = document.getElementById("censusWardSel").value;
    var dateStr  = document.getElementById("censusDate").value;
    var dateLabel= dateStr ? new Date(dateStr).toLocaleDateString([],{weekday:"long",day:"2-digit",month:"long",year:"numeric"}) : new Date().toLocaleDateString([],{weekday:"long",day:"2-digit",month:"long",year:"numeric"});
    var wardIds  = wardId ? [wardId] : state.wardOrder;

    var totalAnte=0, totalPost=0, totalGynae=0, totalUrgent=0, totalReview=0, totalStable=0;
    var consultantCounts = {};
    var rows = "";

    wardIds.forEach(function(id){
      var w = state.wards[id]; if(!w||!w.rooms) return;
      var wardTotal = 0;
      var wardHtml = "";
      var rc = w.roomCount || 24;
      for(var r=1; r<=rc; r++){
        ["A","B"].forEach(function(b){
          var p = w.rooms[r+b]; if(!p) return;
          wardTotal++;
          if(p.type==="antenatal") totalAnte++;
          else if(p.type==="postnatal") totalPost++;
          else if(p.type==="gynae") totalGynae++;
          if(p.acuity==="urgent") totalUrgent++;
          else if(p.acuity==="review") totalReview++;
          else totalStable++;
          if(p.unit){ consultantCounts[p.unit] = (consultantCounts[p.unit]||0)+1; }

          var lastE = p.history&&p.history.length ? p.history[p.history.length-1] : null;
          var sit = lastE ? lastE.situation : p.situation;
          var nr = lastE ? lastE.nextReview : p.nextReview;
          var nrFmt = "";
          if(nr){ var nd=new Date(nr); nrFmt=!isNaN(nd.getTime())?nd.toLocaleString([],{hour:"2-digit",minute:"2-digit",day:"2-digit",month:"short"}):""; }

          wardHtml += '<tr style="border-bottom:1px solid #eee;">' +
            '<td style="padding:4px 6px;font-weight:700;">'+r+b+'</td>'+
            '<td style="padding:4px 6px;">'+escapeHtml(p.name||"—")+(p.age?' <span style="color:#888;font-size:9px;">'+escapeHtml(p.age)+'</span>':'')+'</td>'+
            '<td style="padding:4px 6px;">'+(TYPE_LABEL[p.type]||"—").slice(0,4)+'</td>'+
            '<td style="padding:4px 6px;">'+escapeHtml(p.diagnosis||"—")+'</td>'+
            '<td style="padding:4px 6px;">'+escapeHtml(p.unit||"—")+'</td>'+
            '<td style="padding:4px 6px;color:'+(p.acuity==="urgent"?"#c0291f":p.acuity==="review"?"#9e5f06":"#1a5fa8")+';font-weight:700;">'+(ACUITY_LABEL[p.acuity]||"Stable")+'</td>'+
            '<td style="padding:4px 6px;font-size:9px;">'+(escapeHtml(sit||"").slice(0,60))+'</td>'+
            '<td style="padding:4px 6px;font-size:9px;">'+(nrFmt)+'</td>'+
            '</tr>';
        });
      }
      if(wardTotal > 0){
        rows += '<tr style="background:#f4f6f8;"><td colspan="8" style="padding:6px 8px;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">'+escapeHtml(w.name)+' — '+wardTotal+' patient'+(wardTotal>1?"s":"")+'</td></tr>';
        rows += wardHtml;
      }
    });

    var grandTotal = totalAnte+totalPost+totalGynae;
    var consultantRows = Object.entries(consultantCounts).sort(function(a,b){return b[1]-a[1];}).map(function(e){ return escapeHtml(e[0])+": "+e[1]; }).join(" &nbsp;|&nbsp; ");

    var html = '<html><head><title>Ward Census — '+dateLabel+'</title><style>'+
      'body{font-family:Arial,sans-serif;padding:20px 24px;color:#111;font-size:10pt;}'+
      'h1{font-size:14pt;margin:0 0 2px;}'+
      '.meta{font-size:9pt;color:#555;margin-bottom:12px;}'+
      '.summary-box{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:14px;padding:10px 14px;background:#f4f6f8;border-radius:8px;border:1px solid #dde3e8;}'+
      '.s{text-align:center;min-width:60px;} .sn{font-size:16pt;font-weight:700;line-height:1;} .sl{font-size:7.5pt;color:#555;text-transform:uppercase;letter-spacing:0.04em;margin-top:2px;}'+
      'table{width:100%;border-collapse:collapse;font-size:9pt;}'+
      'th{text-align:left;font-size:7.5pt;text-transform:uppercase;color:#555;border-bottom:2px solid #222;padding:4px 6px;background:#f9fafb;}'+
      '@media print{button{display:none!important;}}'+
      '</style></head><body>'+
      '<div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #111;padding-bottom:6px;margin-bottom:8px;">'+
        '<div><h1>Patient Census Report</h1><div class="meta">'+escapeHtml(state.appTitle||"Ward Board")+' &nbsp;·&nbsp; '+dateLabel+'</div></div>'+
        '<div style="font-size:9pt;color:#555;">Generated '+new Date().toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})+' by '+escapeHtml(getStaffName()||"Lead")+'</div>'+
      '</div>'+
      '<div class="summary-box">'+
        '<div class="s"><div class="sn">'+grandTotal+'</div><div class="sl">Total</div></div>'+
        '<div class="s"><div class="sn" style="color:#0d7a68;">'+totalAnte+'</div><div class="sl">Antenatal</div></div>'+
        '<div class="s"><div class="sn" style="color:#6243a0;">'+totalPost+'</div><div class="sl">Postnatal</div></div>'+
        '<div class="s"><div class="sn" style="color:#b05410;">'+totalGynae+'</div><div class="sl">Gynae</div></div>'+
        '<div class="s"><div class="sn" style="color:#c0291f;">'+totalUrgent+'</div><div class="sl">Urgent</div></div>'+
        '<div class="s"><div class="sn" style="color:#9e5f06;">'+totalReview+'</div><div class="sl">Review</div></div>'+
        '<div class="s"><div class="sn" style="color:#1a5fa8;">'+totalStable+'</div><div class="sl">Stable</div></div>'+
      '</div>'+
      (consultantRows ? '<div style="font-size:9pt;margin-bottom:12px;color:#444;"><strong>By consultant:</strong> '+consultantRows+'</div>' : '')+
      '<table><thead><tr>'+
        '<th>Bed</th><th>Name / Age</th><th>Type</th><th>Diagnosis</th><th>Consultant</th><th>Acuity</th><th>Situation</th><th>Next review</th>'+
      '</tr></thead><tbody>'+rows+'</tbody></table>'+
      '<div style="margin-top:16px;font-size:8pt;color:#888;border-top:1px solid #ddd;padding-top:8px;">Ward Board v1.1 · For clinical workflow use during duty · Not a substitute for the EHR</div>'+
      '</body></html>';

    document.getElementById("censusOverlay").classList.remove("show");
    var win = window.open("","_blank","width=900,height=700");
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(function(){ win.print(); }, 400);
  };

  /* ============================================================
     FEATURE: KEYBOARD SHORTCUTS
  ============================================================ */
  var SHORTCUTS = [
    {key:"N", desc:"New patient on selected bed / Add patient to empty bed"},
    {key:"P", desc:"Progress update on last active patient"},
    {key:"H", desc:"Open Handover Summary"},
    {key:"1–5", desc:"Switch to ward tab 1, 2, 3, 4, or 5"},
    {key:"Esc", desc:"Close any open modal"},
    {key:"?", desc:"Show this shortcuts guide"},
    {key:"Ctrl+D", desc:"Toggle dark / light mode"},
  ];

  function renderShortcutsList(){
    var el = document.getElementById("shortcutsList");
    if(!el) return;
    el.innerHTML = SHORTCUTS.map(function(s){
      return '<div style="display:flex;align-items:baseline;gap:12px;padding:7px 0;border-bottom:1px solid var(--line-soft);">'+
        '<span style="font-family:monospace;background:var(--paper);border:1px solid var(--line);border-radius:5px;padding:2px 9px;font-size:0.82rem;font-weight:700;white-space:nowrap;flex-shrink:0;">'+escapeHtml(s.key)+'</span>'+
        '<span style="font-size:0.84rem;color:var(--ink-2);">'+escapeHtml(s.desc)+'</span>'+
        '</div>';
    }).join("");
  }

  var _safeEl53 = document.getElementById("closeShortcuts"); if(_safeEl53) _safeEl53.onclick = function(){ document.getElementById("shortcutsOverlay").classList.remove("show"); };
  var _safeEl54 = document.getElementById("okShortcuts"); if(_safeEl54) _safeEl54.onclick = function(){ document.getElementById("shortcutsOverlay").classList.remove("show"); };

  document.addEventListener("keydown", function(e){
    // Don't fire when typing in an input/textarea
    var tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : "";
    var inInput = (tag === "input" || tag === "textarea" || tag === "select" || document.activeElement.isContentEditable);
    var anyModalOpen = document.querySelector(".overlay.show");

    // Escape — close any open modal
    if(e.key === "Escape"){
      var open = document.querySelector(".overlay.show");
      if(open) open.classList.remove("show");
      return;
    }
    // ? — shortcuts guide
    if(e.key === "?" && !inInput){
      renderShortcutsList();
      document.getElementById("shortcutsOverlay").classList.add("show");
      return;
    }
    // Ctrl+D — dark mode toggle
    if(e.key === "d" && (e.ctrlKey||e.metaKey)){
      e.preventDefault();
      document.getElementById("darkModeBtn").click();
      return;
    }
    // Don't fire alpha shortcuts when in input or modal open
    if(inInput || anyModalOpen) return;

    // H — handover
    if(e.key === "h" || e.key === "H"){ document.getElementById("exportSummaryBtn").click(); return; }

    // 1-5 — ward tabs
    var num = parseInt(e.key, 10);
    if(num >= 1 && num <= 5 && state.wardOrder[num-1]){
      activeWardId = state.wardOrder[num-1];
      render();
      return;
    }
  });


  /* ============================================================
     FEATURE: VITAL SIGNS TRENDING
  ============================================================ */
  function getVitals(){
    return {
      bp:    (document.getElementById("p_bp")   ||{}).value||"",
      pulse: (document.getElementById("p_pulse")||{}).value||"",
      temp:  (document.getElementById("p_temp") ||{}).value||"",
      spo2:  (document.getElementById("p_spo2") ||{}).value||"",
      rr:    (document.getElementById("p_rr")   ||{}).value||""
    };
  }
  function clearVitals(){
    ["p_bp","p_pulse","p_temp","p_spo2","p_rr"].forEach(function(id){
      var el = document.getElementById(id); if(el) el.value = "";
    });
  }
  function formatVitals(v){
    if(!v) return "";
    var parts = [];
    if(v.bp)    parts.push("BP "+v.bp);
    if(v.pulse) parts.push("P "+v.pulse);
    if(v.temp)  parts.push("T "+v.temp+"°");
    if(v.spo2)  parts.push("SpO₂ "+v.spo2+"%");
    if(v.rr)    parts.push("RR "+v.rr);
    return parts.join(" · ");
  }
  function buildVitalsTrend(patient){
    if(!patient||!patient.history||patient.history.length < 2) return {};
    var trend = {};
    var labels = {bp:"BP",pulse:"Pulse",temp:"Temp",spo2:"SpO₂",rr:"RR"};
    patient.history.forEach(function(entry){
      if(!entry.vitals) return;
      Object.keys(labels).forEach(function(k){
        if(!entry.vitals[k]) return;
        if(!trend[k]) trend[k] = {label:labels[k], values:[]};
        trend[k].values.push(entry.vitals[k]);
      });
    });
    Object.keys(trend).forEach(function(k){ if(trend[k].values.length < 2) delete trend[k]; });
    return trend;
  }


  /* ============================================================
     FEATURE: WARD ROUND GROUP NOTES
  ============================================================ */
  function renderWardNotesBar(){
    var bar    = document.getElementById("wardNotesBar");
    var textEl = document.getElementById("wardNotesText");
    var notes  = state.wardNotes && state.wardNotes[activeWardId];
    if(bar) bar.style.display = (notes && notes.text) ? "flex" : "none";
    if(textEl && notes) textEl.textContent = notes.text || "";
  }
  var _wne = document.getElementById("wardNotesEditBtn");
  var _wnc = document.getElementById("wardNotesClearBtn");
  var _wncl = document.getElementById("closeWardNotes");
  var _wnca = document.getElementById("cancelWardNotes");
  var _wns = document.getElementById("saveWardNotes");
  if(_wne) _wne.onclick = function(){
    var notes = state.wardNotes && state.wardNotes[activeWardId];
    var inp = document.getElementById("wardNotesInput");
    if(inp) inp.value = notes ? notes.text : "";
    document.getElementById("wardNotesOverlay").classList.add("show");
    setTimeout(function(){ if(inp) inp.focus(); }, 120);
  };
  if(_wnc) _wnc.onclick = function(){
    if(!state.wardNotes) state.wardNotes = {};
    state.wardNotes[activeWardId] = {text:"", updatedAt:nowISO(), by: getStaffName()||"Staff"};
    saveState(); renderWardNotesBar();
  };
  if(_wncl) _wncl.onclick = function(){ document.getElementById("wardNotesOverlay").classList.remove("show"); };
  if(_wnca) _wnca.onclick = function(){ document.getElementById("wardNotesOverlay").classList.remove("show"); };
  if(_wns) _wns.onclick = function(){
    var text = (document.getElementById("wardNotesInput").value||"").trim();
    if(!state.wardNotes) state.wardNotes = {};
    state.wardNotes[activeWardId] = {text:text, updatedAt:nowISO(), by: getStaffName()||"Staff"};
    saveState(); renderWardNotesBar();
    document.getElementById("wardNotesOverlay").classList.remove("show");
    if(text && window.showToast) showToast("📋 Round notes saved");
  };

  /* ============================================================
     FEATURE: SHARE PATIENT SUMMARY
  ============================================================ */
  function buildPatientText(room, bed){
    var w = currentWard();
    var p = w.rooms[bedKey(room, bed)];
    if(!p) return "";
    var lastEntry = p.history && p.history.length ? p.history[p.history.length-1] : null;
    var situation = lastEntry ? lastEntry.situation : p.situation;
    var plan      = lastEntry ? lastEntry.plan      : p.plan;
    var nextRev   = lastEntry ? lastEntry.nextReview : p.nextReview;
    var nrStr = "";
    if(nextRev){ var nd = new Date(nextRev); nrStr = !isNaN(nd.getTime()) ? nd.toLocaleString([],{weekday:"short",hour:"2-digit",minute:"2-digit"}) : nextRev; }
    var lines = [
      "🏥 "+escapeHtml(w.name)+" — Bed "+room+bed,
      "👤 "+(p.name||"—")+(p.age?" ("+p.age+")":""),
      "📋 Type: "+(TYPE_LABEL[p.type]||p.type),
      "🩺 Diagnosis: "+(p.diagnosis||"—"),
      p.allergy ? "⚠️ ALLERGY: "+p.allergy : "",
      p.flags && p.flags.length ? "🚩 Flags: "+p.flags.join(", ") : "",
      "📊 Acuity: "+(ACUITY_LABEL[p.acuity]||"Stable"),
      p.unit ? "👨‍⚕️ Consultant: "+p.unit : "",
      situation ? "📝 Situation: "+situation : "",
      plan ? "✅ Plan: "+plan : "",
      nrStr ? "⏰ Next review: "+nrStr : "",
      p.labs ? "🔬 Labs: "+p.labs : "",
      "—",
      "Ward Board · "+new Date().toLocaleString([],{weekday:"short",hour:"2-digit",minute:"2-digit",day:"2-digit",month:"short"})
    ].filter(Boolean).join("\n");
    return lines;
  }

  function sharePatientSummary(room, bed){
    var text = buildPatientText(room, bed);
    if(!text) return;
    if(navigator.share){
      navigator.share({ title: "Patient Summary", text: text })
        .catch(function(e){ if(e.name !== "AbortError") copyToClipboard(text); });
    } else {
      copyToClipboard(text);
    }
  }

  function copyToClipboard(text){
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){
        showToast("✓ Copied to clipboard");
      });
    } else {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.position="fixed"; ta.style.opacity="0";
      document.body.appendChild(ta); ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast("✓ Copied to clipboard");
    }
  }

  /* ============================================================
     TOAST NOTIFICATION (lightweight feedback)
  ============================================================ */
  function showToast(msg, duration){
    var t = document.getElementById("wbToast");
    if(!t){
      t = document.createElement("div");
      t.id = "wbToast";
      t.style.cssText = "position:fixed;bottom:calc(80px + env(safe-area-inset-bottom));left:50%;transform:translateX(-50%) translateY(20px);background:var(--ink);color:#fff;padding:9px 18px;border-radius:20px;font-size:0.82rem;font-weight:600;z-index:999;opacity:0;transition:opacity 0.2s,transform 0.2s;pointer-events:none;white-space:nowrap;";
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = "1"; t.style.transform = "translateX(-50%) translateY(0)";
    clearTimeout(t._timer);
    t._timer = setTimeout(function(){
      t.style.opacity="0"; t.style.transform="translateX(-50%) translateY(20px)";
    }, duration||2200);
  }
  window.showToast = showToast;

  /* ============================================================
     FEATURE: PRINT INDIVIDUAL CARD
  ============================================================ */
  function printPatientCard(room, bed){
    var w = currentWard();
    var p = w.rooms[bedKey(room, bed)];
    if(!p) return;
    var lastEntry = p.history && p.history.length ? p.history[p.history.length-1] : null;
    var situation = lastEntry ? lastEntry.situation : p.situation;
    var plan      = lastEntry ? lastEntry.plan      : p.plan;
    var nextRev   = lastEntry ? lastEntry.nextReview : p.nextReview;
    var nrStr = "";
    if(nextRev){ var nd=new Date(nextRev); nrStr=!isNaN(nd.getTime())?nd.toLocaleString([],{weekday:"short",hour:"2-digit",minute:"2-digit",day:"2-digit",month:"short"}):nextRev; }

    function r(label, val){ return val ? '<tr><td style="padding:5px 8px;font-size:8pt;color:#555;white-space:nowrap;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;border-bottom:1px solid #eee;">'+label+'</td><td style="padding:5px 8px;font-size:10pt;border-bottom:1px solid #eee;">'+val+'</td></tr>' : ''; }

    var html = '<html><head><title>Patient Card — '+room+bed+'</title><style>'+
      'body{font-family:Arial,sans-serif;padding:20px;color:#111;}'+
      '.header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:3px solid #111;padding-bottom:8px;margin-bottom:14px;}'+
      '.ward{font-size:9pt;color:#555;}'+
      '.bed{font-size:18pt;font-weight:700;}'+
      '.acuity{padding:3px 10px;border-radius:4px;font-size:9pt;font-weight:700;}'+
      '.urgent{background:#fbeae9;color:#b3261e;border:1px solid #e8b9b6;}'+
      '.review{background:#fbf0dd;color:#a8620a;border:1px solid #f0ce8a;}'+
      '.stable{background:#e5eff8;color:#1d5f9e;border:1px solid #93bcde;}'+
      '.allergy{background:#fef2f2;border:2px solid #fca5a5;padding:8px 12px;border-radius:6px;color:#991b1b;font-weight:700;margin-bottom:12px;font-size:11pt;}'+
      '.flags{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;}'+
      '.flag{padding:3px 10px;border-radius:12px;font-size:8pt;font-weight:700;color:#fff;}'+
      'table{width:100%;border-collapse:collapse;}'+
      '.footer{margin-top:16px;font-size:7.5pt;color:#888;border-top:1px solid #ddd;padding-top:8px;text-align:center;}'+
      '@media print{button{display:none!important;}}'+
      '</style></head><body>'+
      '<div class="header">'+
        '<div><div class="ward">'+escapeHtml(w.name)+'</div><div class="bed">Bed '+room+bed+'</div></div>'+
        '<div>'+
          '<span class="acuity '+(p.acuity||"stable")+'">'+(ACUITY_LABEL[p.acuity]||"Stable")+'</span>'+
          '<span style="font-size:9pt;color:#555;margin-left:10px;">'+new Date().toLocaleString([],{weekday:"short",day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"})+'</span>'+
        '</div>'+
      '</div>'+
      (p.allergy ? '<div class="allergy">⚠️ ALLERGY: '+escapeHtml(p.allergy)+'</div>' : '')+
      (p.flags && p.flags.length ? '<div class="flags">'+p.flags.map(function(f){ var d=getFlagDef(f); return '<span class="flag" style="background:'+(d.cls==="flag-nbm"?"#1a1a2e":d.cls==="flag-theatre"?"#6b21a8":d.cls==="flag-scan"?"#0369a1":d.cls==="flag-isolation"?"#b45309":d.cls==="flag-family"?"#065f46":"#9f1239")+'">'+(d.icon)+' '+escapeHtml(f)+'</span>'; }).join("")+'</div>' : '')+
      '<table>'+
        r("Patient", (p.name||"—")+(p.age?" ("+p.age+")":""))+
        r("Type", TYPE_LABEL[p.type]||p.type)+
        r("Diagnosis", p.diagnosis)+
        r("Consultant", p.unit)+
        (p.type==="antenatal" ? r("Gestation / LMP / EDD",
          ((p.lmp ? calcGestationFromLMP(p.lmp) : "") || p.gestation || "") +
          (p.lmp ? " · LMP: "+new Date(p.lmp).toLocaleDateString([],{day:"2-digit",month:"short",year:"numeric"}) : "") +
          (p.edd ? " · EDD: "+new Date(p.edd).toLocaleDateString([],{day:"2-digit",month:"short",year:"numeric"}) : "")) : "")+
        (p.type==="postnatal" ? r("Mode / Day", (p.modeDelivery||"")+(p.dayPostDelivery?" · "+p.dayPostDelivery:"")) : "")+
        (p.type==="gynae" ? r("Procedure", p.procedure) : "")+
        r("Situation", situation)+
        r("Plan", plan)+
        r("Next review", nrStr)+
        r("Labs", p.labs)+
        r("Notes", p.general)+
      '</table>'+
      '<div class="footer">Ward Board v1.0 · Printed '+new Date().toLocaleString()+(p.addedBy?' · Admitted by '+escapeHtml(p.addedBy):'')+'<br>CONFIDENTIAL — For clinical use only. Do not leave unattended.</div>'+
      '</body></html>';

    var win = window.open("","_blank","width=600,height=800");
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(function(){ win.print(); }, 300);
  }

  /* ============================================================
     FEATURE: RESTORE FROM BACKUP
  ============================================================ */
  var _safeEl55 = document.getElementById("hod_restoreBtn"); if(_safeEl55) _safeEl55.onclick = function(){
    document.getElementById("hod_restoreFile").click();
  };
  var _safeEl56 = document.getElementById("hod_restoreFile"); if(_safeEl56) _safeEl56.onchange = function(e){
    var file = e.target.files[0];
    if(!file) return;
    var msg = document.getElementById("hod_restoreMsg");
    var reader = new FileReader();
    reader.onload = function(ev){
      try {
        var data = JSON.parse(ev.target.result);
        // Validate it looks like a Ward Board backup
        if(!data.state || !data.state.wardOrder || !data.state.wards){
          throw new Error("This doesn't look like a Ward Board backup file.");
        }
        showConfirm(
          "Restore backup",
          "This will replace ALL current ward data with the backup from "+
          (data.exportedAt ? new Date(data.exportedAt).toLocaleString() : "unknown date")+
          ". This cannot be undone. Are you sure?",
          "Restore",
          "btn-danger-outline",
          function(){
            _isRestoring = true;
            state = normalizeState(data.state);
            saveState(); // writes localStorage only while _isRestoring = true
            hodLog("restore", "Restored from backup: "+escapeHtml(file.name), "All wards");
            _isRestoring = false;
            // Single Firebase push after restore is fully assembled
            if(window.firebaseSync && window.firebaseSync.save) window.firebaseSync.save(state);
            render();
            msg.textContent = "✓ Backup restored successfully from "+escapeHtml(file.name);
            msg.style.background = "var(--accent-soft)";
            msg.style.color = "var(--accent)";
            msg.style.border = "1px solid #bde3dc";
            msg.style.display = "block";
            setTimeout(function(){ msg.style.display="none"; }, 4000);
          }
        );
      } catch(err){
        msg.textContent = "❌ "+err.message;
        msg.style.background = "var(--red-soft)";
        msg.style.color = "var(--red)";
        msg.style.border = "1px solid var(--red-mid)";
        msg.style.display = "block";
      }
    };
    reader.readAsText(file);
    // Reset so same file can be re-selected
    e.target.value = "";
  };
  /* ============================================================
     FEATURE: PUSH NOTIFICATIONS — header bell for ALL staff
  ============================================================ */
  var INSTALL_DISMISSED_KEY = "wb_install_dismissed";
  var _deferredInstallPrompt = null;

  /* Capture the browser's native "install" event (Android Chrome) */
  window.addEventListener("beforeinstallprompt", function(e){
    e.preventDefault();
    _deferredInstallPrompt = e;
    // Show "Install App" button in modal
    var btn = document.getElementById("installAppBtn");
    if(btn) btn.style.display = "inline-block";
    // Show install option in overflow menu
    var ob = document.getElementById("overflowInstallBtn");
    if(ob) ob.style.display = "block";
  });

  // Wire overflow install button
  (function(){
    var ob = document.getElementById("overflowInstallBtn");
    if(!ob) return;
    ob.onclick = function(){
      document.getElementById("overflowMenu").style.display = "none";
      if(_deferredInstallPrompt){
        _deferredInstallPrompt.prompt();
        _deferredInstallPrompt.userChoice.then(function(r){
          if(r.outcome === "accepted"){
            ob.style.display = "none";
            showToast("✓ Ward Board installed!");
          }
          _deferredInstallPrompt = null;
        });
      } else {
        // iOS or already installed — show the install banner
        showInstallBanner();
      }
    };
    // On iOS, always show the option since there's no beforeinstallprompt
    if(isIOS() && !isStandalone()){
      ob.style.display = "block";
      ob.textContent = "📲 Add to Home Screen";
    }
  })();

  // Hide install button once app is installed
  window.addEventListener("appinstalled", function(){
    var ob = document.getElementById("overflowInstallBtn");
    if(ob) ob.style.display = "none";
    var btn = document.getElementById("installAppBtn");
    if(btn) btn.style.display = "none";
    showToast("✓ Ward Board installed successfully!");
  });

  /* Update bell button appearance for all staff */
  function updateNotifStatus(){
    var headerBtn = document.getElementById("notifHeaderBtn");
    var hodEl  = document.getElementById("hod_notifStatus");
    var hodBtn = document.getElementById("hod_notifBtn");
    var supported = "Notification" in window;

    if(!supported){
      if(headerBtn){ headerBtn.className = "btn-ghost btn-small btn-notif notif-denied"; headerBtn.title = "Notifications not supported on this browser"; }
      if(hodEl) hodEl.textContent = "Not supported on this browser.";
      if(hodBtn){ hodBtn.disabled = true; hodBtn.textContent = "Not supported"; }
      return;
    }

    var perm = Notification.permission;
    if(headerBtn){
      headerBtn.classList.remove("notif-on","notif-off","notif-denied");
      if(perm === "granted"){
        headerBtn.classList.add("notif-on");
        headerBtn.title = "🔔 Urgent alerts ON — tap to manage";
      } else if(perm === "denied"){
        headerBtn.classList.add("notif-denied");
        headerBtn.title = "Notifications blocked — allow in browser settings";
      } else {
        headerBtn.classList.add("notif-off");
        headerBtn.title = "Tap to enable urgent patient alerts";
      }
    }
    if(hodEl) hodEl.textContent = perm==="granted" ? "✓ Enabled on this device" : perm==="denied" ? "Blocked — allow in browser settings" : "Not yet enabled";
    if(hodBtn) hodBtn.textContent = perm==="granted" ? "✓ Alerts enabled" : "Enable notifications on this device";
  }

  function requestNotifPermission(callback){
    if(!("Notification" in window)) return;
    if(Notification.permission === "granted"){ if(callback) callback("granted"); return; }
    if(Notification.permission === "denied"){
      showNotifInfo("🔔 Notifications blocked", "Notifications are blocked on this device.\n\nTo enable:\n• iPhone: Settings → Safari → [this site] → Notifications → Allow\n• Android: Browser menu → Settings → Notifications → Allow\n• Desktop: Click the 🔒 lock icon in the address bar");
      return;
    }
    Notification.requestPermission().then(function(perm){
      updateNotifStatus();
      if(perm === "granted"){
        new Notification("🔔 Ward Board", { body: "Urgent patient alerts are now active on this device.", tag:"wb-welcome" });
      }
      if(callback) callback(perm);
    });
  }

  /* Header bell — for ALL staff */
  var notifHeaderBtn = document.getElementById("notifHeaderBtn");
  if(notifHeaderBtn){
    notifHeaderBtn.onclick = function(){
      if(!("Notification" in window)){
        showNotifInfo("🔔 Not supported", "Push notifications are not supported on this browser.\n\nFor best results:\n• iPhone — add to Home Screen from Safari, then enable\n• Android — use Chrome browser");
        return;
      }
      if(Notification.permission === "granted"){
        showNotifInfo("🔔 Alerts active", "✓ Urgent patient alerts are active on this device.\n\nYou will be notified whenever a patient is marked Urgent.\n\nTo disable, go to your device or browser notification settings.");
        return;
      }
      requestNotifPermission(null);
    };
  }

  /* Lead panel button — same action */
  var _safeEl57 = document.getElementById("hod_notifBtn"); if(_safeEl57) _safeEl57.onclick = function(){
    requestNotifPermission(null);
  };

  /* ============================================================
     INSTALL PROMPT — Add to Home Screen guide
  ============================================================ */
  function isStandalone(){
    return window.navigator.standalone === true ||
           window.matchMedia("(display-mode: standalone)").matches;
  }
  function isIOS(){
    return /iphone|ipad|ipod/i.test(navigator.userAgent);
  }

  function showInstallBanner(){
    var banner = document.getElementById("installBanner");
    if(!banner) return;
    // Adjust instructions for platform
    var steps = document.getElementById("installSteps");
    var note  = document.getElementById("installNote");
    var installBtn = document.getElementById("installAppBtn");
    if(isIOS()){
      if(steps) steps.innerHTML =
        "<li>Tap the <strong>Share ⬆️</strong> button at the bottom of Safari</li>" +
        "<li>Scroll down and tap <strong>\"Add to Home Screen\"</strong></li>" +
        "<li>Tap <strong>Add</strong> — done!</li>";
      if(note) note.textContent = "Requires iOS 16.4+ for push notifications";
    } else if(_deferredInstallPrompt){
      if(steps) steps.innerHTML = "<li>Tap <strong>Install App</strong> below</li><li>Confirm in the popup</li>";
      if(installBtn) installBtn.style.display = "inline-block";
    } else {
      if(steps) steps.innerHTML =
        "<li>Open the browser menu (⋮)</li>" +
        "<li>Tap <strong>\"Add to Home screen\"</strong> or <strong>\"Install app\"</strong></li>";
    }
    banner.style.display = "block";
  }

  function hideInstallBanner(){
    var b = document.getElementById("installBanner");
    if(b) b.style.display = "none";
  }

  var _safeEl58 = document.getElementById("closeInstallBanner"); if(_safeEl58) _safeEl58.onclick = function(){ hideInstallBanner(); localStorage.setItem(INSTALL_DISMISSED_KEY,"1"); };
  var _safeEl59 = document.getElementById("dismissInstallBanner"); if(_safeEl59) _safeEl59.onclick = function(){ hideInstallBanner(); localStorage.setItem(INSTALL_DISMISSED_KEY,"1"); };
  var _safeEl60 = document.getElementById("installAppBtn"); if(_safeEl60) _safeEl60.onclick = function(){
    if(!_deferredInstallPrompt) return;
    _deferredInstallPrompt.prompt();
    _deferredInstallPrompt.userChoice.then(function(r){
      if(r.outcome === "accepted") hideInstallBanner();
      _deferredInstallPrompt = null;
    });
  };

  /* Show install banner once — if not already installed and not dismissed */
  (function(){
    if(isStandalone()) return;                                    // already installed
    if(localStorage.getItem(INSTALL_DISMISSED_KEY)) return;      // user dismissed
    // Show after 5 seconds so it doesn't interrupt first load
    setTimeout(showInstallBanner, 5000);
  })();

  /* Fire a notification when a patient transitions to Urgent */
  function checkUrgentNotifications(){
    if(!("Notification" in window) || Notification.permission !== "granted") return;
    var newUrgentKeys = {};
    state.wardOrder.forEach(function(id){
      var w = state.wards[id]; if(!w||!w.rooms) return;
      Object.keys(w.rooms).forEach(function(bKey){
        var p = w.rooms[bKey];
        if(p && p.acuity === "urgent"){
          var key = id + "_" + bKey;
          newUrgentKeys[key] = p.name || bKey;
          if(!_prevUrgentKeys[key]){
            new Notification("⚠️ Urgent patient — " + w.name, {
              body: "Bed " + bKey + " marked URGENT — open Ward Board for details",
              tag: key
            });
          }
        }
      });
    });
    _prevUrgentKeys = newUrgentKeys;
  }


  /* ============================================================
     FEATURE: OFFLINE BANNER
  ============================================================ */
  window.setOfflineBanner = function(offline){
    var b = document.getElementById("offlineBanner");
    if(b) b.style.display = offline ? "block" : "none";
  };
  window.addEventListener("online",  function(){ window.setOfflineBanner(false); });
  window.addEventListener("offline", function(){ window.setOfflineBanner(true); });
  if(!navigator.onLine) setOfflineBanner(true);

  /* ══════════════════════════════════════════════════════════
     FEATURE 8 — HOD DASHBOARD
     Live summary: occupancy, acuity, LOS, admissions/discharges today
  ══════════════════════════════════════════════════════════ */
  function renderHodDashboard(){
    var el = document.getElementById("hodDashboard");
    var wb = document.getElementById("hodWardBreakdown");
    if(!el) return;

    // Collect stats across all wards
    var totalBeds = 0, occupied = 0, urgent = 0, review = 0, stable = 0;
    var admissionsToday = 0, dischargesToday = 0;
    var losTotal = 0, losCount = 0;
    var labourCount = 0;
    var today = new Date().toDateString();

    // Count discharges from hodLog today
    (state.hodLog || []).forEach(function(e){
      if(!e.time) return;
      var d = new Date(e.time);
      if(d.toDateString() !== today) return;
      if(e.type === "admit")     admissionsToday++;
      if(e.type === "discharge") dischargesToday++;
    });

    var wardRows = [];
    (state.wardOrder || []).forEach(function(wid){
      var w = state.wards[wid];
      if(!w) return;
      var rooms = w.rooms || {};
      var wOcc = 0, wUrgent = 0, wReview = 0, wStable = 0, wLab = 0;
      var cap = w.roomCount ? w.roomCount * 2 : 24;
      totalBeds += cap;
      Object.values(rooms).forEach(function(p){
        if(!p || !p.name) return;
        wOcc++; occupied++;
        if(p.acuity === "urgent")      { wUrgent++; urgent++; }
        else if(p.acuity === "review") { wReview++; review++; }
        else                           { wStable++; stable++; }
        if(p.type === "labour") wLab++;
        if(p.admitted){
          var days = Math.floor((Date.now() - new Date(p.admitted).getTime()) / 86400000);
          losTotal += days; losCount++;
        }
      });
      labourCount += wLab;
      wardRows.push({ name: w.name, occ: wOcc, cap: cap, urgent: wUrgent, review: wReview, stable: wStable, labour: wLab });
    });

    var avgLOS = losCount ? (losTotal / losCount).toFixed(1) : "—";
    var occPct = totalBeds ? Math.round(occupied / totalBeds * 100) : 0;

    // Stat cards
    function statCard(icon, label, value, col, sub){
      return '<div style="background:var(--paper);border:0.5px solid var(--line);border-radius:12px;padding:12px 14px;border-top:3px solid '+col+';">' +
        '<div style="font-size:1.6rem;font-weight:800;color:'+col+';line-height:1;">'+value+'</div>' +
        '<div style="font-size:0.72rem;font-weight:600;color:var(--ink-soft);margin-top:3px;">'+icon+' '+label+'</div>' +
        (sub ? '<div style="font-size:0.68rem;color:var(--ink-mute);margin-top:2px;">'+sub+'</div>' : '') +
      '</div>';
    }

    el.innerHTML =
      statCard("🛏️","Occupied", occupied+"/"+totalBeds, "var(--accent)", occPct+"% occupancy") +
      statCard("🔴","Urgent",   urgent,  "var(--red)",    urgent ? "Needs attention now" : "All clear") +
      statCard("🟡","Review",   review,  "var(--amber)",  review+" patients to review") +
      statCard("📅","Avg LOS",  avgLOS+"d", "var(--purple)", "across "+losCount+" patients") +
      statCard("⬆️","Admitted today",   admissionsToday,  "var(--accent)", "since midnight") +
      statCard("⬇️","Discharged today", dischargesToday,  "var(--gynae)",  "since midnight") +
      (labourCount ? statCard("🤱","In labour", labourCount, "#c0286e", "active labour patients") : "") +
      statCard("🟢","Stable",   stable,  "var(--accent)", stable+" patients stable");

    // Ward breakdown table
    if(wb){
      var tableHtml = '<div style="font-size:0.72rem;font-weight:600;color:var(--ink-mute);text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">Ward breakdown</div>';
      tableHtml += '<div style="display:flex;flex-direction:column;gap:4px;">';
      wardRows.forEach(function(r){
        var pct = r.cap ? Math.round(r.occ/r.cap*100) : 0;
        var barCol = r.urgent ? "var(--red)" : r.review ? "var(--amber)" : "var(--accent)";
        tableHtml += '<div style="background:var(--paper);border:0.5px solid var(--line);border-radius:8px;padding:8px 12px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">' +
            '<span style="font-size:0.82rem;font-weight:600;">'+escapeHtml(r.name)+'</span>' +
            '<span style="font-size:0.78rem;color:var(--ink-mute);">'+r.occ+'/'+r.cap+
              (r.urgent ? ' · <span style="color:var(--red);">'+r.urgent+' urgent</span>' : '')+
              (r.review ? ' · <span style="color:var(--amber);">'+r.review+' review</span>' : '')+
            '</span>' +
          '</div>' +
          '<div style="height:5px;background:var(--line-soft);border-radius:3px;">' +
            '<div style="height:5px;width:'+pct+'%;background:'+barCol+';border-radius:3px;transition:width .3s;"></div>' +
          '</div>' +
        '</div>';
      });
      tableHtml += '</div>';
      wb.innerHTML = tableHtml;
    }
  }

  // Refresh + export buttons
  (function(){
    var rb = document.getElementById("hodDashRefreshBtn");
    var eb = document.getElementById("hodDashExportBtn");
    if(rb) rb.onclick = function(){ renderHodDashboard(); showToast("Dashboard refreshed"); };
    if(eb) eb.onclick = function(){
      var data = { exportedAt: nowISO(), exportedBy: getStaffName()||"Lead", summary: {} };
      var el = document.getElementById("hodDashboard");
      if(el) data.summary.html = el.innerText;
      var blob = new Blob([JSON.stringify(data,null,2)], {type:"application/json"});
      var a = document.createElement("a"); a.href = URL.createObjectURL(blob);
      a.download = "ward-board-dashboard-"+new Date().toISOString().slice(0,10)+".json";
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
    };
  })();

  /* ══════════════════════════════════════════════════════════
     FEATURE 9 — LENGTH OF STAY ALERT
     Configurable per patient type — flag on bed card if exceeded
  ══════════════════════════════════════════════════════════ */
  /* ══════════════════════════════════════════════════════════
     PRIVACY & DATA-SIZE CONTROLS
     - settings are shared by every device (state.settings.privacy)
     - bounded notes / text, anonymous patient id for the audit log
     - local copy of patient data wiped on sign-out; idle auto sign-out
  ══════════════════════════════════════════════════════════ */
  function getPrivacy(src){
    var st = src || state, p = (st && st.settings && st.settings.privacy) || {};
    function num(v, d, lo, hi){ v = parseInt(v, 10); return isNaN(v) ? d : Math.max(lo, Math.min(hi, v)); }
    return { idleMinutes: num(p.idleMinutes, 30, 0, 480), maxNotes: num(p.maxNotes, 14, 5, 60) };
  }
  function clipText(s, n){ s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) : s; }
  function trimHistory(p, src){
    if(!p || !Array.isArray(p.history)) return;
    var max = getPrivacy(src).maxNotes;
    if(p.history.length > max) p.history = p.history.slice(p.history.length - max);
  }
  function clipPatientText(p){
    var limits = { diagnosis:300, situation:600, plan:600, general:600, labs:400, medication:400, procedure:300, birthPlan:400 }, clipped = false;
    Object.keys(limits).forEach(function(k){
      if(typeof p[k] === "string" && p[k].length > limits[k]){ p[k] = p[k].slice(0, limits[k]); clipped = true; }
    });
    if(clipped) showToast("Long text was shortened to fit (max 600 characters per box)");
    return clipped;
  }
  function genPid(){ return Math.random().toString(36).slice(2, 6); }
  function pidOf(p){ if(!p) return "----"; if(!p.pid) p.pid = genPid(); return p.pid; }

  // Remove patient data from this device (called whenever nobody is signed in)
  window.wbWipeLocalData = function(){
    clearTimeout(_persistTimer); clearTimeout(_renderTimer); _remoteSig = null;
    try { ["wb_my_role", "wb_hospital_id", "wb_dept_id"].concat([STORAGE_KEY]).forEach(function(k){ localStorage.removeItem(k); }); } catch(e){}
    try { state = normalizeState({}); } catch(e){ state = { wards:{}, wardOrder:[], hodLog:[] }; }
    ["grid", "statPills", "hodDashboard", "hodWardBreakdown", "auditTimeline", "perfTable", "voiceParsed"].forEach(function(id){
      var el = document.getElementById(id); if(el) el.innerHTML = "";
    });
    document.querySelectorAll(".overlay.show").forEach(function(o){ o.classList.remove("show"); });
    document.querySelectorAll("#patientOverlay input, #patientOverlay textarea, #progressOverlay input, #progressOverlay textarea, #dictBox").forEach(function(el){
      if(el.type !== "checkbox" && el.type !== "radio") el.value = "";
    });
  };

  function loadPrivacySettings(){
    var p = getPrivacy(), a = document.getElementById("priv_idle"), b = document.getElementById("priv_maxNotes");
    if(a) a.value = p.idleMinutes;
    if(b) b.value = p.maxNotes;
  }
  (function(){
    var btn = document.getElementById("priv_saveBtn"), msg = document.getElementById("priv_msg");
    if(!btn) return;
    btn.onclick = function(){
      var idle = parseInt((document.getElementById("priv_idle") || {}).value, 10);
      var maxN = parseInt((document.getElementById("priv_maxNotes") || {}).value, 10);
      idle = isNaN(idle) ? 30 : Math.max(0, Math.min(480, idle));
      maxN = isNaN(maxN) ? 14 : Math.max(5, Math.min(60, maxN));
      var cur = getPrivacy();
      function apply(){
        if(!state.settings || typeof state.settings !== "object") state.settings = {};
        state.settings.privacy = { idleMinutes: idle, maxNotes: maxN };
        state.wardOrder.forEach(function(id){
          var w = state.wards[id]; if(!w || !w.rooms) return;
          Object.keys(w.rooms).forEach(function(k){ trimHistory(w.rooms[k], state); });
        });
        saveState(); render(); loadPrivacySettings();
        if(msg){ msg.style.display = "block"; msg.style.color = "var(--accent)"; msg.textContent = "✓ Saved for all devices"; setTimeout(function(){ msg.style.display = "none"; }, 2500); }
        showToast("✓ Privacy settings saved");
      }
      if(maxN < cur.maxNotes){
        showConfirm("Keep fewer notes?", "Notes older than the latest " + maxN + " per patient will be deleted permanently.", "Reduce", "btn-danger-outline", apply);
      } else apply();
    };
  })();

  // Idle auto sign-out (also checked when the app returns to the foreground)
  (function(){
    var last = Date.now();
    function touch(){ last = Date.now(); }
    ["pointerdown", "keydown", "touchstart", "wheel", "scroll"].forEach(function(ev){ window.addEventListener(ev, touch, { passive:true, capture:true }); });
    function signedIn(){ try { return !!(window.firebaseAuth && window.firebaseAuth.currentUser && window.firebaseAuth.currentUser()); } catch(e){ return false; } }
    function check(){
      var mins = getPrivacy().idleMinutes;
      if(!mins || !signedIn()) return;
      if(Date.now() - last > mins * 60000){
        last = Date.now();
        showToast("🔒 Signed out after " + mins + " minutes of inactivity");
        window.firebaseAuth.signOut();
      }
    }
    setInterval(check, 20000);
    document.addEventListener("visibilitychange", function(){ if(!document.hidden) check(); });
  })();
  /* ══ END PRIVACY ══ */

  var LOS_KEY = "wb_los_thresholds";

  // Thresholds live in the shared board state (state.settings.los) so every device
  // uses the same numbers. Falls back to this device's old local copy, then defaults.
  function getLosThresholds(){
    var def = { antenatal:5, postnatal:3, gynae:5, labour:1 };
    var shared = state && state.settings && state.settings.los;
    if(shared && typeof shared === "object") return Object.assign({}, def, shared);
    try { var local = JSON.parse(localStorage.getItem(LOS_KEY)); if(local && typeof local === "object") return Object.assign({}, def, local); }
    catch(e){}
    return def;
  }

  function loadLosThresholds(){
    var t = getLosThresholds();
    var fields = ["antenatal","postnatal","gynae"];
    fields.forEach(function(f){
      var el = document.getElementById("los_"+f);
      if(el) el.value = t[f] || "";
    });
  }

  function isLosExceeded(patient){
    if(!patient || !patient.admitted) return false;
    var t = getLosThresholds();
    var days = Math.floor((Date.now() - new Date(patient.admitted).getTime()) / 86400000);
    var threshold = t[patient.type];
    return threshold && days >= threshold ? days : false;
  }

  (function(){
    var btn = document.getElementById("los_saveBtn");
    var msg = document.getElementById("los_msg");
    if(!btn) return;
    btn.onclick = function(){
      var t = { antenatal: parseInt(document.getElementById("los_antenatal").value)||5,
                postnatal:  parseInt(document.getElementById("los_postnatal").value)||3,
                gynae:      parseInt(document.getElementById("los_gynae").value)||5,
                labour:     1 };
      localStorage.setItem(LOS_KEY, JSON.stringify(t));
      if(!state.settings || typeof state.settings !== "object") state.settings = {};
      state.settings.los = t;                       // shared with every device via Firebase
      saveState();
      if(msg){ msg.style.display="block"; msg.textContent="✓ Thresholds saved for all devices"; msg.style.color="var(--accent)"; setTimeout(function(){ msg.style.display="none"; },2000); }
      render(); // re-render cards with new thresholds
      showToast("✓ LOS thresholds saved");
    };
  })();

  // Inject LOS badge into bed card rendering
  // This is called from renderBedCard — patch isOverdue to also check LOS
  var _origIsOverdue = isOverdue;
  // Add LOS flag to bed card body — called in renderBedCard after allergy banner
  window.getLosFlag = function(patient){
    var days = isLosExceeded(patient);
    if(!days) return "";
    var t = getLosThresholds();
    var threshold = t[patient.type] || 5;
    return '<div style="display:flex;align-items:center;gap:5px;background:#fff4e5;border:0.5px solid var(--amber);border-radius:7px;padding:4px 8px;font-size:0.75rem;font-weight:600;color:var(--amber);margin-bottom:4px;">' +
      '⏰ Long stay: Day '+days+' <span style="font-weight:400;color:var(--ink-mute);">(threshold: '+threshold+'d)</span>' +
    '</div>';
  };

  /* ══════════════════════════════════════════════════════════
     FEATURE 10 — AUDIT TRAIL VIEWER
     In-app searchable timeline with filters
  ══════════════════════════════════════════════════════════ */
  function renderAuditWardFilter(){
    var sel = document.getElementById("auditWardFilter");
    if(!sel) return;
    // Keep first option
    while(sel.options.length > 1) sel.remove(1);
    (state.wardOrder||[]).forEach(function(id){
      var w = state.wards[id];
      if(!w) return;
      var o = document.createElement("option");
      o.value = w.name; o.textContent = w.name;
      sel.appendChild(o);
    });
  }

  var _auditFiltered = [];

  function renderAuditTimeline(opts){
    opts = opts || {};
    var container = document.getElementById("auditTimeline");
    var countEl   = document.getElementById("auditCount");
    if(!container) return;

    var log = (state.hodLog || []).slice().reverse(); // newest first

    // Apply filters
    var search    = (document.getElementById("auditSearch")     ? document.getElementById("auditSearch").value.trim().toLowerCase()     : "");
    var typeF     = (document.getElementById("auditTypeFilter") ? document.getElementById("auditTypeFilter").value                       : "");
    var wardF     = (document.getElementById("auditWardFilter") ? document.getElementById("auditWardFilter").value                       : "");
    var dateFrom  = (document.getElementById("auditDateFrom")   ? document.getElementById("auditDateFrom").value                        : "");
    var dateTo    = (document.getElementById("auditDateTo")     ? document.getElementById("auditDateTo").value                          : "");

    _auditFiltered = log.filter(function(e){
      if(typeF   && e.type !== typeF) return false;
      if(wardF   && e.ward !== wardF) return false;
      if(search  && !((e.detail||"").toLowerCase().includes(search) ||
                      (e.by||"").toLowerCase().includes(search)     ||
                      (e.ward||"").toLowerCase().includes(search)   ||
                      (e.type||"").toLowerCase().includes(search))) return false;
      if(dateFrom || dateTo){
        var t = new Date(e.time);
        if(dateFrom && t < new Date(dateFrom)) return false;
        if(dateTo   && t > new Date(dateTo + "T23:59:59")) return false;
      }
      return true;
    });

    if(!_auditFiltered.length){
      container.innerHTML = '<div style="color:var(--ink-mute);font-size:0.82rem;padding:12px;text-align:center;">No entries match the filter.</div>';
      if(countEl) countEl.textContent = "0 entries";
      return;
    }

    var TYPE_ICON = { admit:"🛏️", discharge:"🏠", progress:"📝", transfer:"🔀", handover:"📋",
                      approve:"✅", reject:"❌", deactivate:"🔒", reactivate:"🔓", restore:"♻️",
                      "auto-delete":"🗑️", theatre:"🏥", "ward-round":"⏱️", default:"•" };
    var TYPE_COL  = { admit:"var(--accent)", discharge:"var(--gynae)", progress:"var(--purple)",
                      transfer:"var(--amber)", handover:"var(--blue)", urgent:"var(--red)",
                      approve:"var(--accent)", deactivate:"var(--red)", restore:"var(--amber)" };

    var html = "";
    _auditFiltered.forEach(function(e){
      var icon = TYPE_ICON[e.type] || TYPE_ICON.default;
      var col  = TYPE_COL[e.type]  || "var(--ink-mute)";
      var t    = e.time ? new Date(e.time).toLocaleString([],{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"}) : "—";
      html +=
        '<div style="display:flex;gap:10px;padding:8px 10px;border-radius:9px;background:var(--paper);border:0.5px solid var(--line);align-items:flex-start;">' +
          '<div style="font-size:1.1rem;padding-top:1px;flex-shrink:0;">'+icon+'</div>' +
          '<div style="flex:1;min-width:0;">' +
            '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
              '<span style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:'+col+';">'+escapeHtml(e.type||"")+'</span>' +
              (e.ward ? '<span style="font-size:0.7rem;color:var(--ink-mute);">'+escapeHtml(e.ward)+'</span>' : '') +
              '<span style="font-size:0.68rem;color:var(--ink-mute);margin-left:auto;white-space:nowrap;">'+t+'</span>' +
            '</div>' +
            '<div style="font-size:0.8rem;color:var(--ink);margin-top:2px;">'+escapeHtml(e.detail||"")+'</div>' +
            (e.by ? '<div style="font-size:0.72rem;color:var(--ink-mute);margin-top:1px;">by '+escapeHtml(e.by)+'</div>' : '') +
          '</div>' +
        '</div>';
    });
    container.innerHTML = html;
    if(countEl) countEl.textContent = _auditFiltered.length + " of " + log.length + " entries";
  }

  // Wire audit filter controls
  (function(){
    var filterBtn = document.getElementById("auditFilterBtn");
    var resetBtn  = document.getElementById("auditResetBtn");
    var searchEl  = document.getElementById("auditSearch");
    var csvBtn    = document.getElementById("auditExportCSVBtn");
    var jsonBtn   = document.getElementById("auditExportJSONBtn");

    if(filterBtn) filterBtn.onclick = function(){ renderAuditTimeline(); };
    if(resetBtn)  resetBtn.onclick  = function(){
      ["auditSearch","auditTypeFilter","auditWardFilter","auditDateFrom","auditDateTo"].forEach(function(id){
        var el = document.getElementById(id); if(el) el.value = "";
      });
      renderAuditTimeline();
    };
    if(searchEl) searchEl.addEventListener("input", function(){
      clearTimeout(searchEl._t);
      searchEl._t = setTimeout(function(){ renderAuditTimeline(); }, 300);
    });

    // Reuse existing downloadAudit function but filtered
    function exportFiltered(fmt){
      var rows = _auditFiltered.map(function(e, i){
        return { index:i+1, timestamp:e.time||"", type:e.type||"", ward:e.ward||"", detail:e.detail||"", by:e.by||"" };
      });
      var date = new Date().toISOString().slice(0,10);
      var blob, url;
      if(fmt === "json"){
        blob = new Blob([JSON.stringify({ exportedAt:nowISO(), entries:rows },null,2)], {type:"application/json"});
      } else {
        var q=function(v){ v=String(v||""); return /[,"\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v; };
        var hdr = ["#","Timestamp","Type","Ward","Detail","By"].map(q).join(",");
        blob = new Blob([hdr+"\n"+rows.map(function(r){ return [r.index,r.timestamp,r.type,r.ward,r.detail,r.by].map(q).join(","); }).join("\n")], {type:"text/csv"});
      }
      url = URL.createObjectURL(blob);
      var a = document.createElement("a"); a.href=url; a.download="audit-filtered-"+date+"."+fmt;
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
      showToast("✓ Exported "+rows.length+" entries");
    }
    if(csvBtn)  csvBtn.onclick  = function(){ exportFiltered("csv");  };
    if(jsonBtn) jsonBtn.onclick = function(){ exportFiltered("json"); };
  })();

  /* ══════════════════════════════════════════════════════════
     FEATURE 11 — STAFF PERFORMANCE LOG
     Activity counts per staff member from hodLog
  ══════════════════════════════════════════════════════════ */
  function renderStaffPerformance(){
    var container = document.getElementById("perfTable");
    if(!container) return;

    var period = parseInt((document.getElementById("perfPeriod")||{}).value || "7");
    var cutoff = Date.now() - period * 86400000;
    var log    = (state.hodLog || []).filter(function(e){ return e.time && new Date(e.time).getTime() > cutoff; });

    // Aggregate by staff member
    var staffMap = {};
    log.forEach(function(e){
      var name = e.by || "Unknown";
      if(!staffMap[name]) staffMap[name] = { name:name, admit:0, discharge:0, progress:0, handover:0, transfer:0, approve:0, other:0, total:0 };
      var s = staffMap[name];
      s.total++;
      var t = e.type || "other";
      if(s[t] !== undefined) s[t]++; else s.other++;
    });

    var rows = Object.values(staffMap).sort(function(a,b){ return b.total - a.total; });

    if(!rows.length){
      container.innerHTML = '<div style="color:var(--ink-mute);font-size:0.82rem;padding:8px;">No activity in this period.</div>';
      return;
    }

    var maxTotal = rows[0].total || 1;

    var html = '<table style="width:100%;border-collapse:collapse;font-size:0.78rem;">' +
      '<thead><tr style="border-bottom:1px solid var(--line);">' +
        '<th style="text-align:left;padding:5px 6px;color:var(--ink-mute);font-weight:600;">Staff</th>' +
        '<th style="text-align:center;padding:5px 4px;color:var(--ink-mute);">Admits</th>' +
        '<th style="text-align:center;padding:5px 4px;color:var(--ink-mute);">Discharge</th>' +
        '<th style="text-align:center;padding:5px 4px;color:var(--ink-mute);">Progress</th>' +
        '<th style="text-align:center;padding:5px 4px;color:var(--ink-mute);">Handover</th>' +
        '<th style="text-align:center;padding:5px 4px;color:var(--ink-mute);">Total</th>' +
      '</tr></thead><tbody>';

    rows.forEach(function(s){
      var pct = Math.round(s.total / maxTotal * 100);
      var barCol = s.total >= maxTotal * 0.7 ? "var(--accent)" : s.total >= maxTotal * 0.3 ? "var(--amber)" : "var(--line)";
      html += '<tr style="border-bottom:0.5px solid var(--line-soft);">' +
        '<td style="padding:7px 6px;">' +
          '<div style="font-weight:600;color:var(--ink);">'+escapeHtml(s.name)+'</div>' +
          '<div style="height:3px;background:var(--line-soft);border-radius:2px;margin-top:3px;width:120px;">' +
            '<div style="height:3px;width:'+pct+'%;background:'+barCol+';border-radius:2px;"></div>' +
          '</div>' +
        '</td>' +
        '<td style="text-align:center;padding:7px 4px;color:var(--accent);">'+(s.admit||"—")+'</td>' +
        '<td style="text-align:center;padding:7px 4px;color:var(--gynae);">'+(s.discharge||"—")+'</td>' +
        '<td style="text-align:center;padding:7px 4px;color:var(--purple);">'+(s.progress||"—")+'</td>' +
        '<td style="text-align:center;padding:7px 4px;color:var(--blue);">'+(s.handover||"—")+'</td>' +
        '<td style="text-align:center;padding:7px 4px;font-weight:700;color:var(--ink);">'+s.total+'</td>' +
      '</tr>';
    });
    html += '</tbody></table>';
    container.innerHTML = html;
  }

  // Wire perf controls
  (function(){
    var rb  = document.getElementById("perfRefreshBtn");
    var exp = document.getElementById("perfExportBtn");
    var per = document.getElementById("perfPeriod");
    if(rb)  rb.onclick  = function(){ renderStaffPerformance(); };
    if(per) per.onchange = function(){ renderStaffPerformance(); };
    if(exp) exp.onclick = function(){
      var period = parseInt((per||{}).value||"7");
      var cutoff = Date.now() - period * 86400000;
      var log = (state.hodLog||[]).filter(function(e){ return e.time && new Date(e.time).getTime()>cutoff; });
      var staffMap = {};
      log.forEach(function(e){
        var n=e.by||"Unknown";
        if(!staffMap[n]) staffMap[n]={name:n,total:0};
        staffMap[n].total++;
        staffMap[n][e.type||"other"] = (staffMap[n][e.type||"other"]||0)+1;
      });
      var rows = Object.values(staffMap).sort(function(a,b){ return b.total-a.total; });
      var q=function(v){ v=String(v||""); return /[,"\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v; };
      var hdr=["Staff","Admits","Discharge","Progress","Handover","Transfer","Total"].map(q).join(",");
      var csv=rows.map(function(s){ return [s.name,s.admit||0,s.discharge||0,s.progress||0,s.handover||0,s.transfer||0,s.total].map(q).join(","); }).join("\n");
      var blob=new Blob([hdr+"\n"+csv],{type:"text/csv"});
      var a=document.createElement("a"); a.href=URL.createObjectURL(blob);
      a.download="staff-activity-"+new Date().toISOString().slice(0,10)+".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      showToast("✓ Staff activity exported");
    };
  })();

  /* ══════════════════════════════════════════════════════════
     VOICE ADMIT — local speech parsing, zero cost, offline-ready
     Supports: Arabic, English, Hindi, Urdu, mixed
     Flow: tap 🎤 → speak → review parsed fields → confirm → fills form
  ══════════════════════════════════════════════════════════ */
  (function(){

    // ── Arabic-English-Hindi-Urdu word maps ───────────────────
    var ACUITY_WORDS = {
      urgent:   ["urgent","عاجل","حرج","خطر","طارئ","अत्यावश्यक","فوری","critical","خطير"],
      review:   ["review","مراجعة","مراجعه","راجع","समीक्षा","جائزہ","reassess","يراجع"],
      stable:   ["stable","مستقر","ثابت","स्थिर","مستحکم","جيد","بخير"]
    };

    var TYPE_WORDS = {
      antenatal: ["antenatal","حامل","حوامل","pregnancy","pregnant","حمل","गर्भवती","حاملہ","antenatal","prenatal"],
      postnatal: ["postnatal","بعد الولادة","postpartum","نفاس","प्रसवोत्तर","بعد از زایمان","after delivery","بعد الوضع"],
      labour:    ["labour","labor","مخاض","وضع","طلق","प्रसव","زچگی","delivering","في المخاض","active labour"],
      gynae:     ["gynae","gynaecology","gynecology","نسائية","نسائيه","نساء","स्त्री रोग","امراض نسواں","gyne"]
    };

    var GESTATION_TRIGGERS = ["week","weeks","أسبوع","أسابيع","اسبوع","هفته","सप्ताह","ہفتہ","wks","wk","عمر الحمل","gestation"];
    var AGE_TRIGGERS       = ["year","years","سنة","سنوات","عام","عمر","साल","سال","yrs","yr","y","yo"];
    var LMP_TRIGGERS       = ["lmp","last period","آخر دورة","آخر حيضة","last menstrual","dmc","تاريخ"];
    var GRAVIDA_RE         = /\bG\s*(\d+)\s*P\s*(\d+)\b/i;
    var PARA_RE            = /\bP\s*(\d+)\b/i;
    var GESTATION_RE       = /(\d{1,2})\s*[+\-]\s*(\d)\s*(?:week|wk|أسبوع|سप्ताह|ہفتہ|هفته)/i;
    var GESTATION_RE2      = /(\d{1,2})\s*(?:week|weeks|wks|wk|أسبوع|أسابيع|اسبوع|سप्ताह|ہفتہ)/i;
    var AGE_RE             = /(\d{1,3})\s*(?:year|years|سنة|سنوات|عام|عمر|साल|سال|yrs|yr|y\b|yo)/i;
    var NUM_RE             = /\d+/;

    // Common OB-Gyne diagnoses — Arabic + English + Hindi + Urdu
    var DIAGNOSIS_MAP = [
      { keys:["pre-eclampsia","preeclampsia","pre eclampsia","ما قبل الارتعاج","تسمم حمل","تسمم الحمل","प्रीएक्लेम्पसिया","پری ایکلیمپسیا"], val:"Pre-eclampsia" },
      { keys:["eclampsia","ارتعاج","eclampsia","एक्लेम्पसिया","ایکلیمپسیا"], val:"Eclampsia" },
      { keys:["lscs","elective lscs","emergency lscs","قيصرية","عملية قيصرية","سيزارية","لقيصرية","सिजेरियन","سیزرین"], val:"LSCS" },
      { keys:["svd","normal delivery","طبيعي","ولادة طبيعية","وضع طبيعي","सामान्य प्रसव","نارمل ڈیلیوری"], val:"SVD" },
      { keys:["pprom","prom","premature rupture","انفجار أغشية مبكر","كيس مبكر","PPROM"], val:"PPROM" },
      { keys:["placenta previa","placenta praevia","المشيمة المنزاحة","مشيمة منزاحة","अपरा प्रेविया","نال پیشرو"], val:"Placenta praevia" },
      { keys:["abruption","placental abruption","انفصال المشيمة","अपरा विघटन","جفت کی علیحدگی"], val:"Placental abruption" },
      { keys:["gestational diabetes","gdm","سكري حمل","سكري الحمل","गर्भावधि मधुमेह","حمل کی شکر"], val:"Gestational diabetes" },
      { keys:["hypertension","htn","ضغط","ارتفاع ضغط","उच्च रक्तचाप","ہائی بلڈ پریشر","high bp","high blood pressure"], val:"Hypertension in pregnancy" },
      { keys:["threatened miscarriage","threatened abortion","تهديد إجهاض","إجهاض مهدد","खतरे में गर्भपात","مشتبہ اسقاط"], val:"Threatened miscarriage" },
      { keys:["miscarriage","abortion","إجهاض","اجهاض","गर्भपात","اسقاط حمل"], val:"Miscarriage" },
      { keys:["ectopic","خارج الرحم","حمل خارج الرحم","अस्थानिक गर्भावस्था","ایکٹوپک"], val:"Ectopic pregnancy" },
      { keys:["molar","عنب الرحم","حمل عنبي","मोलर गर्भावस्था","مولر حمل"], val:"Molar pregnancy" },
      { keys:["fibroid","uterine fibroid","ورم ليفي","الألياف الرحمية","गर्भाशय फाइब्रॉएड","رحم کی رسولی"], val:"Uterine fibroid" },
      { keys:["ovarian cyst","كيس مبيض","كيسة مبيضية","अंडाशय पुटी","بیضہ دانی کی گلٹی"], val:"Ovarian cyst" },
      { keys:["pcos","متلازمة المبيض المتكيس","تكيس المبايض","पीसीओएस","پی سی او ایس"], val:"PCOS" },
      { keys:["endometriosis","بطانة رحم مهاجرة","انتباذ بطانة الرحم","एंडोमेट्रियोसिस","اینڈومیٹریوسس"], val:"Endometriosis" },
      { keys:["retained placenta","مشيمة ناقصة","احتباس المشيمة","अवधारित अपरा","رکی ہوئی نال"], val:"Retained placenta" },
      { keys:["pph","postpartum haemorrhage","نزيف ما بعد الولادة","نزيف بعد الوضع","प्रसवोत्तर रक्तस्राव","بعد از زایمان خون ریزی"], val:"PPH" },
      { keys:["induction","تحريض الولادة","تحريض طلق","प्रसव प्रेरण","ڈیلیوری انڈکشن"], val:"Induction of labour" },
      { keys:["iugr","fgr","تقييد نمو الجنين","ضعف نمو الجنين","भ्रूण विकास प्रतिबंध","جنین کی نشوونما میں رکاوٹ"], val:"IUGR / FGR" },
      { keys:["preterm","preterm labour","مخاض مبكر","وضع مبكر","समय से पहले प्रसव","قبل از وقت زچگی"], val:"Preterm labour" },
      { keys:["cholestasis","ركود صفراوي","حكة الحمل","गर्भावस्था में कोलेस्टेसिस","حمل میں کولیسٹیسس"], val:"Obstetric cholestasis" }
    ];

    window._wbDxMap = DIAGNOSIS_MAP; // shared with field-by-field voice

    // Whole-word matching so short keywords can't fire inside other words
    function hasKey(low, key){
      var k = String(key).toLowerCase();
      if(/^[a-z0-9 \-]+$/.test(k)){
        var esc = k.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&");
        return new RegExp("(^|[^a-z0-9])" + esc + "($|[^a-z0-9])").test(low);
      }
      if(k.length >= 3) return low.indexOf(k) !== -1;
      return (" " + low.replace(/[،,.؟?!]/g, " ") + " ").indexOf(" " + k + " ") !== -1;
    }

    // ── Core parser — runs locally, zero cost ─────────────────
    function parseVoiceText(text){
      var t   = text.trim();
      var low = t.toLowerCase();
      var result = { name:"", age:"", diagnosis:"", gestation:"", gravida:"", acuity:"", type:"", situation:"", lmp:"" };

      // 1. Gravida/Para — G2P1
      var gm = t.match(GRAVIDA_RE);
      if(gm) result.gravida = "G"+gm[1]+"P"+gm[2];
      else {
        var gmAr = t.match(/جي\s*(\d+)\s*بي\s*(\d+)/);
        if(gmAr) result.gravida = "G"+gmAr[1]+"P"+gmAr[2];
      }

      // 2. Gestation — "36+2 weeks" or "36 weeks"
      var gestm = t.match(GESTATION_RE) || t.match(GESTATION_RE2);
      if(gestm){
        result.gestation = gestm[1] + (gestm[2] !== undefined ? "+"+gestm[2] : "+0") + " weeks";
      }

      // 3. Age — "28 years" / "عمر 28"
      // Arabic: عمر comes BEFORE the number
      var arabicAgeM = t.match(/(?:عمر|سن)\s*(\d{1,3})/);
      if(arabicAgeM){
        result.age = arabicAgeM[1] + "y";
      } else {
        var agem = t.match(AGE_RE);
        if(agem) result.age = agem[1] + "y";
      }

      // 4. Acuity
      ["urgent","review","stable"].forEach(function(ac){
        if(result.acuity) return;
        if(ACUITY_WORDS[ac].some(function(w){ return hasKey(low, w); })) result.acuity = ac;
      });

      // 5. Patient type
      for(var tp in TYPE_WORDS){
        if(result.type) break;
        if(TYPE_WORDS[tp].some(function(w){ return hasKey(low, w); })) result.type = tp;
      }

      // 6. Diagnosis — longest match wins
      var bestDx = null, bestLen = 0;
      DIAGNOSIS_MAP.forEach(function(d){
        d.keys.forEach(function(k){
          if(hasKey(low, k) && k.length > bestLen){
            bestDx = d.val; bestLen = k.length;
          }
        });
      });
      if(bestDx) result.diagnosis = bestDx;

      // 7. Name — heuristic:
      // Remove known non-name tokens, take leading words
      var cleaned = t
        // remove gravida
        .replace(GRAVIDA_RE, "").replace(/جي\s*\d+\s*بي\s*\d+/, "")
        // remove gestation
        .replace(GESTATION_RE, "").replace(GESTATION_RE2, "")
        // remove age
        .replace(AGE_RE, "").replace(/(?:عمر|سن)\s*\d{1,3}/, "")
        // remove acuity words
        .replace(/urgent|عاجل|حرج|review|مراجعة|stable|مستقر|अत्यावश्यक|فوری|समीक्षا|स्थिर/gi, "")
        // remove diagnosis keywords
        .replace(new RegExp(DIAGNOSIS_MAP.map(function(d){ return d.keys.join("|"); }).join("|"), "gi"), "")
        // remove type words
        .replace(/antenatal|postnatal|labour|labor|gynae|حامل|مخاض|نسائية|गर्भवती|زچگی/gi, "")
        // remove numbers
        .replace(/\d+/g, "")
        // remove punctuation
        .replace(/[،,\.،]/g, " ")
        .replace(/\s+/g, " ").trim();

      // Name is the first meaningful segment (2-30 chars)
      var nameWords = cleaned.split(/\s+/).filter(function(w){ return w.length > 1; });
      if(nameWords.length){
        // Take up to 3 words as name
        var nameParts = nameWords.slice(0, 3);
        // Capitalise English words, keep Arabic/Hindi/Urdu as-is
        result.name = nameParts.map(function(w){
          return /^[a-z]/i.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w;
        }).join(" ");
      }

      // 8. Remaining text becomes situation if long enough
      var situationText = cleaned;
      if(result.name) situationText = situationText.replace(result.name, "").trim();
      if(situationText.length > 10) result.situation = situationText;

      return result;
    }

    // ── Build confirmation review card ────────────────────────
    function buildReviewCard(parsed, transcript){
      var fields = [
        { key:"name",      label:"Name",         labelAr:"الاسم",       val: parsed.name },
        { key:"age",       label:"Age",          labelAr:"العمر",       val: parsed.age },
        { key:"diagnosis", label:"Diagnosis",    labelAr:"التشخيص",    val: parsed.diagnosis },
        { key:"gestation", label:"Gestation",    labelAr:"عمر الحمل",  val: parsed.gestation },
        { key:"gravida",   label:"Gravida/Para", labelAr:"الحمل/الولادة", val: parsed.gravida },
        { key:"acuity",    label:"Acuity",       labelAr:"الحالة",     val: parsed.acuity },
        { key:"type",      label:"Type",         labelAr:"النوع",      val: parsed.type },
        { key:"situation", label:"Situation",    labelAr:"الوضع",      val: parsed.situation }
      ];

      var html = '<div style="font-size:0.8rem;font-weight:600;margin-bottom:8px;color:var(--accent);">✅ Review and confirm — edit anything before applying:</div>';
      html += '<div style="font-size:0.72rem;color:var(--ink-mute);margin-bottom:10px;padding:6px 8px;background:var(--paper);border-radius:6px;border:0.5px solid var(--line);">🎤 &ldquo;'+escapeHtml(transcript)+'&rdquo;</div>';
      html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">';
      fields.forEach(function(f){
        var isEmpty = !f.val;
        html += '<div style="display:flex;flex-direction:column;gap:2px;">';
        html += '<label style="font-size:0.68rem;font-weight:600;color:'+(isEmpty?'var(--ink-mute)':'var(--ink-soft)')+';">'+f.label+' / '+f.labelAr+'</label>';
        html += '<input data-vfield="'+f.key+'" value="'+escapeHtml(f.val||'')+'" placeholder="'+(isEmpty?'Not recognised — type here':'')+'" style="font-size:0.82rem;padding:5px 8px;border:0.5px solid '+(isEmpty?'var(--amber)':'var(--accent)')+';border-radius:7px;background:var(--paper);color:var(--ink);width:100%;">';
        html += '</div>';
      });
      html += '</div>';
      return html;
    }

    // ── Apply confirmed fields to the admit form ──────────────
    function applyParsedToForm(parsed){
      function trySet(id, val){ if(val){ var el=document.getElementById(id); if(el) el.value=val; } }
      trySet("f_name",      parsed.name);
      trySet("f_age",       parsed.age);
      trySet("f_diagnosis", parsed.diagnosis);
      trySet("f_gestation", parsed.gestation);
      trySet("f_situation", parsed.situation);
      // Gravida — try both antenatal and labour fields
      if(parsed.gravida){
        trySet("f_gravida",  parsed.gravida);
        trySet("fl_gravida", parsed.gravida);
        trySet("f_indication", parsed.gravida);
      }
      // Gestation also into labour field
      if(parsed.gestation){
        trySet("fl_gestation", parsed.gestation);
      }
      // Acuity
      if(parsed.acuity && typeof setAcuityUI === "function") setAcuityUI(parsed.acuity);
      // Type
      if(parsed.type && typeof setTypeUI === "function") setTypeUI(parsed.type);
      else if(parsed.type){
        // Fallback direct call
        var evt = document.querySelector('#typeToggle .type-btn[data-type="'+parsed.type+'"]');
        if(evt) evt.click();
      }
    }

    window._wbParseVoice  = parseVoiceText;
    window._wbBuildReview = buildReviewCard;
    window._wbApplyParsed = applyParsedToForm;

    // ── Speech recognition setup ──────────────────────────────
    var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    var voiceBtn    = document.getElementById("voiceAdmitBtn");
    var voiceLang   = document.getElementById("voiceLang");
    var voiceStatus = document.getElementById("voiceStatus");
    var voiceTranscriptBox  = document.getElementById("voiceTranscript");
    var voiceTranscriptText = document.getElementById("voiceTranscriptText");
    var voiceInterim        = document.getElementById("voiceInterim");
    var voiceParsed         = document.getElementById("voiceParsed");
    var voiceBtnLabel       = document.getElementById("voiceBtnLabel");

    if(!voiceBtn) return;

    if(!SpeechRecognition){
      voiceBtn.style.display = "none";
      return; // Browser doesn't support speech — hide button silently
    }

    var recognition = new SpeechRecognition();
    var isListening = false;
    var finalTranscript = "";
    var _reviewMode = false;

    function setVoiceStatus(msg, col){
      if(voiceStatus){ voiceStatus.textContent = msg; voiceStatus.style.color = col||"var(--ink-mute)"; }
    }

    function resetVoiceUI(){
      isListening = false; _reviewMode = false;
      if(voiceBtnLabel) voiceBtnLabel.textContent = "Voice admit";
      voiceBtn.style.borderColor = "var(--accent)";
      voiceBtn.style.color = "var(--accent)";
      voiceBtn.style.background = "";
      setVoiceStatus("", "");
      if(voiceInterim) voiceInterim.textContent = "";
    }

    // ── Start listening ───────────────────────────────────────
    function startListening(){
      finalTranscript = "";
      _reviewMode = false;

      // Pick language
      var lang = voiceLang ? voiceLang.value : "ar-SA";
      // For mixed mode, use ar-SA with interimResults — catches English too
      recognition.lang = lang === "ar-SA en-US" ? "ar-SA" : lang;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.start();
      isListening = true;
      voiceBtn.classList.add("recording");
      if(voiceBtnLabel) voiceBtnLabel.textContent = "Listening… tap to stop";
      voiceBtn.style.borderColor = "var(--red)";
      voiceBtn.style.color = "var(--red)";
      voiceBtn.style.background = "var(--red-soft)";
      if(voiceTranscriptBox) voiceTranscriptBox.style.display = "block";
      if(voiceTranscriptText) voiceTranscriptText.textContent = "";
      if(voiceInterim) voiceInterim.textContent = "";
      if(voiceParsed) voiceParsed.style.display = "none";
      setVoiceStatus("🔴 Recording — speak now", "var(--red)");
    }

    // ── Stop listening → show review card ─────────────────────
    function stopListening(){
      recognition.stop();
      isListening = false;
      voiceBtn.classList.remove("recording");
      if(voiceBtnLabel) voiceBtnLabel.textContent = "Voice admit";
      voiceBtn.style.borderColor = "var(--accent)";
      voiceBtn.style.color = "var(--accent)";
      voiceBtn.style.background = "";
    }

    recognition.onresult = function(e){
      var interim = "";
      for(var i = e.resultIndex; i < e.results.length; i++){
        if(e.results[i].isFinal){
          finalTranscript += e.results[i][0].transcript + " ";
        } else {
          interim += e.results[i][0].transcript;
        }
      }
      if(voiceTranscriptText) voiceTranscriptText.textContent = finalTranscript;
      if(voiceInterim) voiceInterim.textContent = interim;
    };

    recognition.onerror = function(e){
      var msg = e.error === "not-allowed" ? "⚠️ Microphone permission denied — tap to allow in browser settings"
              : e.error === "no-speech"   ? "No speech detected — tap and try again"
              : "Error: " + e.error;
      setVoiceStatus(msg, "var(--amber)");
      resetVoiceUI();
    };

    recognition.onend = function(){
      if(!isListening && finalTranscript.trim()){
        showReviewCard(finalTranscript.trim());
      } else if(!isListening){
        setVoiceStatus("Nothing heard — tap 🎤 to try again", "var(--ink-mute)");
      }
    };

    // ── Show review card ──────────────────────────────────────
    function showReviewCard(transcript){
      _reviewMode = true;
      var parsed = parseVoiceText(transcript);

      if(voiceParsed){
        voiceParsed.style.display = "block";
        voiceParsed.innerHTML = buildReviewCard(parsed, transcript);

        // Add Confirm and Re-record buttons
        var foot = document.createElement("div");
        foot.style.cssText = "display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;";

        var confirmBtn = document.createElement("button");
        confirmBtn.className = "btn-primary";
        confirmBtn.textContent = "✓ Confirm and fill form";
        confirmBtn.style.cssText = "font-size:0.82rem;padding:8px 16px;flex:1;";
        confirmBtn.onclick = function(){
          // Read edited values from review inputs
          var edited = Object.assign({}, parsed);
          voiceParsed.querySelectorAll("[data-vfield]").forEach(function(inp){
            edited[inp.dataset.vfield] = inp.value.trim();
          });
          applyParsedToForm(edited);
          // Clear voice UI
          voiceParsed.style.display = "none";
          if(voiceTranscriptBox) voiceTranscriptBox.style.display = "none";
          setVoiceStatus("✓ Fields filled — review and save", "var(--accent)");
          if(voiceBtnLabel) voiceBtnLabel.textContent = "Voice admit";
          _reviewMode = false;
          showToast("✓ Voice data applied — check and save");
        };

        var reRecordBtn = document.createElement("button");
        reRecordBtn.className = "btn-outline";
        reRecordBtn.textContent = "🎤 Re-record";
        reRecordBtn.style.cssText = "font-size:0.82rem;padding:8px 14px;";
        reRecordBtn.onclick = function(){
          voiceParsed.style.display = "none";
          if(voiceTranscriptBox) voiceTranscriptBox.style.display = "none";
          finalTranscript = "";
          startListening();
        };

        var clearBtn = document.createElement("button");
        clearBtn.className = "btn-outline";
        clearBtn.textContent = "✕ Cancel";
        clearBtn.style.cssText = "font-size:0.82rem;padding:8px 10px;color:var(--ink-mute);";
        clearBtn.onclick = function(){
          voiceParsed.style.display = "none";
          if(voiceTranscriptBox) voiceTranscriptBox.style.display = "none";
          resetVoiceUI();
        };

        foot.appendChild(confirmBtn);
        foot.appendChild(reRecordBtn);
        foot.appendChild(clearBtn);
        voiceParsed.appendChild(foot);
      }

      setVoiceStatus("Review the fields below — edit anything wrong, then confirm", "var(--ink-soft)");
      if(voiceBtnLabel) voiceBtnLabel.textContent = "Voice admit";
    }

    // ── Main button toggle ────────────────────────────────────
    voiceBtn.onclick = function(){
      if(_reviewMode) return; // ignore tap during review
      if(isListening){
        stopListening();
      } else {
        // Check mic permission first
        if(navigator.mediaDevices && navigator.mediaDevices.getUserMedia){
          navigator.mediaDevices.getUserMedia({ audio: true }).then(function(stream){
            stream.getTracks().forEach(function(t){ t.stop(); }); // release immediately
            startListening();
          }).catch(function(){
            setVoiceStatus("⚠️ Microphone not allowed — check browser settings", "var(--amber)");
          });
        } else {
          startListening(); // older browsers — try directly
        }
      }
    };

    // Hide voice bar when modal closes
    var closeBtn = document.getElementById("closePatientModal");
    var cancelBtn = document.getElementById("cancelPatientModal");
    function cleanupVoice(){
      if(isListening) recognition.stop();
      resetVoiceUI();
      if(voiceTranscriptBox) voiceTranscriptBox.style.display = "none";
      if(voiceParsed){ voiceParsed.style.display = "none"; voiceParsed.innerHTML = ""; }
      finalTranscript = "";
    }
    if(closeBtn)  closeBtn.addEventListener("click",  cleanupVoice);
    if(cancelBtn) cancelBtn.addEventListener("click", cleanupVoice);

  })();


  /* ══════════════════════════════════════════════════════════
     FIELD-BY-FIELD VOICE — one short phrase, one language, one field
     Names use the "Speaking language" choice; age/diagnosis/notes
     use the "Medical terms" language (English by default).
     Fills the form field directly — still editable, nothing saved
     until the nurse taps Save Patient.
  ══════════════════════════════════════════════════════════ */
  (function(){
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if(!SR) return;

    var FIELD_DEFS = [
      { id:"f_name",      kind:"name" },
      { id:"f_age",       kind:"age"  },
      { id:"f_diagnosis", kind:"med"  },
      { id:"f_allergy",   kind:"med"  },
      { id:"f_situation", kind:"med", append:true },
      { id:"f_plan",      kind:"med", append:true }
    ];

    function normDigits(s){
      return s.replace(/[\u0660-\u0669]/g, function(d){ return String(d.charCodeAt(0)-0x0660); })
              .replace(/[\u06F0-\u06F9]/g, function(d){ return String(d.charCodeAt(0)-0x06F0); })
              .replace(/[\u0966-\u096F]/g, function(d){ return String(d.charCodeAt(0)-0x0966); });
    }
    function lev(a, b){
      var m=a.length, n=b.length, i, j, prev, cur, tmp;
      if(!m) return n; if(!n) return m;
      prev = []; for(j=0;j<=n;j++) prev[j]=j;
      for(i=1;i<=m;i++){
        cur=[i];
        for(j=1;j<=n;j++){
          cur[j] = Math.min(prev[j]+1, cur[j-1]+1, prev[j-1] + (a.charAt(i-1)===b.charAt(j-1)?0:1));
        }
        prev=cur;
      }
      return prev[n];
    }
    function clean(s){ return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu," ").replace(/\s+/g," ").trim(); }

    // Tolerant diagnosis matching — handles mishearing like "pre eclamsia"
    function fuzzyDx(text){
      var map = window._wbDxMap || [];
      var t = clean(text), best = null, bestScore = 1;
      if(!t) return null;
      map.forEach(function(d){
        d.keys.forEach(function(k){
          var kk = clean(k);
          if(!kk) return;
          if(t.indexOf(kk) !== -1){ best = d.val; bestScore = 0; return; }
          var r = lev(t, kk) / Math.max(t.length, kk.length);
          if(r < bestScore){ bestScore = r; best = d.val; }
        });
      });
      return bestScore <= 0.18 ? best : null;
    }

    function langFor(kind){
      var nameSel = document.getElementById("voiceLang");
      var medSel  = document.getElementById("voiceMedLang");
      if(kind === "name") return (nameSel && nameSel.value && nameSel.value.indexOf(" ")===-1) ? nameSel.value : "ar-SA";
      return (medSel && medSel.value) ? medSel.value : "en-US";
    }

    var active = null, activeBtn = null;

    function resetBtn(b){ if(b){ b.classList.remove("on"); b.textContent = "🎤"; } }

    function attach(def){
      var inp = document.getElementById(def.id);
      if(!inp || inp.dataset.micAttached) return;
      var wrap = inp.closest(".form-field");
      var lab  = wrap ? wrap.querySelector("label") : null;
      if(!lab) return;
      inp.dataset.micAttached = "1";

      var b = document.createElement("button");
      b.type = "button"; b.className = "field-mic"; b.textContent = "🎤";
      b.title = "Dictate this field";
      lab.appendChild(b);

      b.onclick = function(ev){
        ev.preventDefault(); ev.stopPropagation();
        if(active){ var wasThis = (activeBtn === b); active.stop(); if(wasThis) return; }

        var rec = new SR();
        var base = def.append ? inp.value.trim() : "";
        var heard = "";
        rec.lang = langFor(def.kind);
        rec.interimResults = true;
        rec.continuous = false;
        rec.maxAlternatives = 1;

        rec.onstart = function(){
          active = rec; activeBtn = b;
          b.classList.add("on"); b.textContent = "⏹";
          showToast("🎤 Listening (" + rec.lang + ") — speak one short phrase");
        };
        rec.onresult = function(e){
          var txt = "";
          for(var i=0;i<e.results.length;i++) txt += e.results[i][0].transcript;
          heard = txt.trim();
          inp.value = (base ? base + " " : "") + heard;
        };
        rec.onerror = function(e){
          var msg = e.error === "not-allowed" || e.error === "service-not-allowed" ? "Microphone blocked — allow it in browser settings"
                  : e.error === "no-speech" ? "Nothing heard — tap 🎤 and try again, closer to the phone"
                  : e.error === "network" ? "Speech recognition needs an internet connection"
                  : e.error === "language-not-supported" ? "This language isn't supported on this device"
                  : e.error === "aborted" ? "" : "Voice error: " + e.error;
          if(msg) showToast("⚠️ " + msg);
          if(!heard) inp.value = base;
        };
        rec.onend = function(){
          active = null; activeBtn = null; resetBtn(b);
          if(!heard) return;
          var norm = normDigits(heard);
          if(def.kind === "age"){
            var m = norm.match(/\d{1,3}/);
            if(m){ inp.value = m[0] + "y"; }
            else { inp.value = base; showToast("⚠️ No number heard for age"); }
          } else if(def.id === "f_diagnosis"){
            var dx = fuzzyDx(heard);
            if(dx){ inp.value = dx; showToast("✓ Matched diagnosis: " + dx); }
            else { showToast("Heard: “" + heard + "” — please check spelling"); }
          } else if(def.kind === "name"){
            inp.value = heard.split(/\s+/).map(function(w){
              return /^[a-z]/i.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : w;
            }).join(" ");
          }
          inp.dispatchEvent(new Event("input", { bubbles:true }));
        };

        try { rec.start(); } catch(err){ showToast("⚠️ Could not start microphone"); }
      };
    }

    FIELD_DEFS.forEach(attach);
  })();

  /* ══════════════════════════════════════════════════════════
     SIMPLE ADMIT — one ⚡ Summary button for Diagnosis + Plan
     (record / photo / type), everything else tucked under "More details".
  ══════════════════════════════════════════════════════════ */
  function splitSummary(text){
    var t = String(text || "").replace(/\r/g, "").trim();
    if(!t) return { dx:"", plan:"" };
    var LABEL = /^\s*(?:diagnosis|dx|d\/x|التشخيص|تشخيص)\s*(?:is|هو)?\s*[:：\-–—]?\s*/i;
    var MARK  = /(^|[\s.,;:؛،\n(\[])(plan|management|الخطة|الخطه|خطة|خطه)(?=$|[\s:：\-–—.,;،])\s*[:：\-–—]?\s*/i;
    function tidy(s){ return s.replace(/^[\s.,;:،؛\-–—]+|[\s.,;:،؛\-–—]+$/g, ""); }
    var m = MARK.exec(t), dx, plan;
    if(m && /(?:birth|care|treatment|delivery)\s*$/i.test(t.slice(0, m.index + m[1].length))) m = null;
    if(m){
      dx = t.slice(0, m.index + m[1].length);
      plan = t.slice(m.index + m[0].length);
    } else {
      var lines = t.split("\n").map(function(x){ return x.trim(); }).filter(Boolean);
      if(lines.length >= 2){ dx = lines[0]; plan = lines.slice(1).join("\n"); }
      else { dx = t; plan = ""; }
    }
    return { dx: tidy(dx.replace(LABEL, "")), plan: tidy(plan) };
  }

  (function(){
    var body = document.querySelector("#patientOverlay .modal-body");
    if(!body) return;
    function $(id){ return document.getElementById(id); }
    function fieldOf(id){ var el = $(id); return el ? el.closest(".form-field") : null; }

    var nameRow   = $("f_name") ? $("f_name").closest(".form-row") : null;
    var dxField   = fieldOf("f_diagnosis"), planField = fieldOf("f_plan"), unitField = fieldOf("f_unit");
    var typeField = $("typeToggle")   ? $("typeToggle").closest(".form-field")   : null;
    var acuField  = $("acuityToggle") ? $("acuityToggle").closest(".form-field") : null;
    if(!nameRow || !dxField || !planField || !typeField || !acuField) return; // layout changed → leave untouched

    var notice = null;
    Array.prototype.forEach.call(body.children, function(c){ if(c.classList.contains("confidentiality-notice")) notice = c; });

    // ── "More details" accordion ──
    var more = document.createElement("details");
    more.id = "moreDetails"; more.className = "more-details";
    more.innerHTML = '<summary>➕ More details <span>تفاصيل أكتر — situation, vitals, labs, team…</span></summary><div class="more-body"></div>';
    var moreBody = more.querySelector(".more-body");
    if(unitField) moreBody.appendChild(unitField);

    // ── Summary card (the one button) ──
    var card = document.createElement("div");
    card.id = "sumCard";
    card.innerHTML =
      '<button type="button" id="sumToggle" class="sum-main"><span class="sum-ic">⚡</span>' +
        '<span><strong>Summary — Diagnosis &amp; Plan</strong><small>سجّل صوت · صوّر · أو اكتب — ويتحط في مكانه</small></span></button>' +
      '<div id="sumPanel" class="sum-panel" style="display:none;">' +
        '<div class="sum-row">' +
          '<button type="button" id="sumMic" class="sum-btn">🎤 <span>تسجيل / Record</span></button>' +
          '<button type="button" id="sumPhotoBtn" class="sum-btn">📷 <span>تصوير / Photo</span></button>' +
          '<select id="sumLang" class="qa-select"><option value="en">English</option><option value="ar">العربية</option><option value="hi">हिन्दी</option><option value="ur">اردو</option></select>' +
          '<input type="file" id="sumFile" accept="image/*" style="display:none;">' +
        '</div>' +
        '<textarea id="sumBox" rows="3" dir="auto" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="Speak, paste or type here…&#10;e.g. Pre-eclampsia 36 weeks. Plan: MgSO4, deliver tomorrow"></textarea>' +
        '<div id="sumPhotoWrap" style="display:none;">' +
          '<div class="sum-hint">اسحب مربع حوالين الكلام المطلوب (أدق) — drag a box around the text you need</div>' +
          '<div class="sum-canvas-wrap"><canvas id="sumCanvas"></canvas></div>' +
          '<div class="sum-row" style="margin-top:6px;"><button type="button" id="sumRead" class="btn-primary" style="font-size:0.82rem;padding:7px 14px;border-radius:999px;">🔍 Read whole image</button>' +
          '<button type="button" id="sumWhole" class="btn-outline" style="font-size:0.8rem;padding:6px 12px;border-radius:999px;">Whole image</button></div>' +
        '</div>' +
        '<div id="sumStatus" class="sum-hint"></div>' +
        '<div class="sum-row"><button type="button" id="sumUse" class="btn-primary" style="flex:1;">✓ حطها في Diagnosis &amp; Plan</button>' +
          '<button type="button" id="sumClear" class="btn-outline">مسح</button></div>' +
        '<div class="sum-hint">💡 قول كلمة <strong>Plan</strong> قبل الخطة: “Pre-eclampsia 36 weeks. Plan: MgSO4, deliver tomorrow”. من غيرها كل الكلام يروح Diagnosis. ميكروفون الكيبورد أدق من زر التسجيل.</div>' +
      '</div>';

    // ── Re-order: essentials on top, the rest inside "More details" ──
    var keep = [notice, nameRow, dxField, planField, typeField, acuField];
    Array.prototype.slice.call(body.children).forEach(function(c){
      if(keep.indexOf(c) === -1) moreBody.appendChild(c);
    });
    [notice, nameRow, card, dxField, planField, typeField, acuField, more].forEach(function(n){ if(n) body.appendChild(n); });

    // ── Other input tools (Quick / Dictate / Photo tabs) collapsed ──
    var bar = $("voiceAdmitBar");
    if(bar && bar.parentNode){
      var tools = document.createElement("details");
      tools.className = "more-details tools-details";
      tools.innerHTML = '<summary>🧰 Other input tools <span>Quick buttons · Dictate · Photo tap-to-assign</span></summary>';
      bar.parentNode.insertBefore(tools, bar);
      tools.appendChild(bar);
    }

    // ── Elements ──
    var toggle=$("sumToggle"), panel=$("sumPanel"), box=$("sumBox"), micBtn=$("sumMic"),
        photoBtn=$("sumPhotoBtn"), fileIn=$("sumFile"), langSel=$("sumLang"), statusEl=$("sumStatus"),
        useBtn=$("sumUse"), clearBtn=$("sumClear"), photoWrap=$("sumPhotoWrap"), canvas=$("sumCanvas"),
        readBtn=$("sumRead"), wholeBtn=$("sumWhole");

    function say(msg, col){ if(statusEl){ statusEl.textContent = msg; statusEl.style.color = col || "var(--ink-soft)"; } }
    function openPanel(show){ panel.style.display = show ? "flex" : "none"; }
    toggle.onclick = function(){ openPanel(panel.style.display === "none"); };

    // ── 🎤 in-app recording (lower accuracy than the keyboard mic) ──
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition, rec = null, listening = false;
    var SPEECH = { en:"en-US", ar:"ar-SA", hi:"hi-IN", ur:"ur-PK" };
    function stopMic(){ if(rec && listening){ try{ rec.stop(); }catch(_){} } }
    micBtn.onclick = function(){
      if(listening){ stopMic(); return; }
      if(!SR){ showToast("Recording isn’t supported here — use your keyboard’s 🎤 in the box"); box.focus(); return; }
      rec = new SR(); rec.lang = SPEECH[langSel.value] || "en-US"; rec.continuous = true; rec.interimResults = true;
      var base = box.value.trim(), finals = "";
      rec.onstart = function(){ listening = true; micBtn.classList.add("rec"); micBtn.innerHTML = "⏹ <span>وقف / Stop</span>"; say("🔴 Recording…", "var(--red)"); };
      rec.onresult = function(e){
        var interim = "";
        for(var i = e.resultIndex; i < e.results.length; i++){
          if(e.results[i].isFinal) finals += e.results[i][0].transcript + " "; else interim += e.results[i][0].transcript;
        }
        box.value = (base ? base + " " : "") + finals + interim;
      };
      rec.onerror = function(e){
        var m = e.error === "not-allowed" || e.error === "service-not-allowed" ? "Microphone blocked — allow it in browser settings"
              : e.error === "no-speech" ? "Nothing heard — try again closer to the phone"
              : e.error === "network" ? "Speech recognition needs internet" : e.error === "aborted" ? "" : "Voice error: " + e.error;
        if(m) say("⚠️ " + m, "var(--amber)");
      };
      rec.onend = function(){ listening = false; micBtn.classList.remove("rec"); micBtn.innerHTML = "🎤 <span>تسجيل / Record</span>"; say("راجع الكلام وعدّل لو فيه غلط، وبعدين دوس ✓", "var(--ink-soft)"); };
      try{ rec.start(); }catch(err){ say("⚠️ Could not start the microphone", "var(--amber)"); }
    };

    // ── 📷 photo → (optional box) → enhance → read → text into the box ──
    var srcImg = null, scale = 1, sel = null, dragging = false, startPt = null, objUrl = null;
    var OCRLANG = { en:"eng", ar:"ara+eng", hi:"hin+eng", ur:"urd+eng" };
    function redraw(){
      if(!srcImg) return;
      var ctx = canvas.getContext("2d"); ctx.clearRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(srcImg, 0, 0, canvas.width, canvas.height);
      if(sel && sel.w > 4 && sel.h > 4){
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillRect(0,0,canvas.width,sel.y); ctx.fillRect(0,sel.y+sel.h,canvas.width,canvas.height-sel.y-sel.h);
        ctx.fillRect(0,sel.y,sel.x,sel.h); ctx.fillRect(sel.x+sel.w,sel.y,canvas.width-sel.x-sel.w,sel.h);
        ctx.strokeStyle = "#1aa088"; ctx.lineWidth = 2; ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      }
    }
    function pt(e){ var r = canvas.getBoundingClientRect(); return { x:(e.clientX-r.left)*canvas.width/r.width, y:(e.clientY-r.top)*canvas.height/r.height }; }
    canvas.addEventListener("pointerdown", function(e){ if(!srcImg) return; dragging = true; startPt = pt(e); sel = null; try{ canvas.setPointerCapture(e.pointerId); }catch(_){} });
    canvas.addEventListener("pointermove", function(e){
      if(!dragging) return; var p = pt(e);
      sel = { x:Math.max(0,Math.min(startPt.x,p.x)), y:Math.max(0,Math.min(startPt.y,p.y)), w:Math.min(canvas.width,Math.abs(p.x-startPt.x)), h:Math.min(canvas.height,Math.abs(p.y-startPt.y)) };
      redraw();
    });
    function endDrag(){ if(!dragging) return; dragging = false; if(sel && (sel.w < 12 || sel.h < 12)) sel = null; redraw(); readBtn.textContent = sel ? "🔍 Read selected area" : "🔍 Read whole image"; }
    canvas.addEventListener("pointerup", endDrag); canvas.addEventListener("pointercancel", endDrag);

    photoBtn.onclick = function(){ fileIn.click(); };
    fileIn.onchange = function(e){
      var f = e.target.files && e.target.files[0]; e.target.value = "";
      if(!f || !/^image\//.test(f.type)){ say("Please choose an image.", "var(--amber)"); return; }
      if(objUrl) URL.revokeObjectURL(objUrl);
      objUrl = URL.createObjectURL(f);
      var img = new Image();
      img.onload = function(){
        srcImg = img; sel = null; photoWrap.style.display = "block";
        var maxW = Math.min(panel.clientWidth || 320, 560), maxH = 320;
        scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
        canvas.width = Math.round(img.naturalWidth * scale); canvas.height = Math.round(img.naturalHeight * scale);
        redraw(); readBtn.textContent = "🔍 Read whole image";
        say("اسحب مربع حوالين الكلام، وبعدين دوس Read.", "var(--ink-soft)");
      };
      img.onerror = function(){ say("Could not open that image.", "var(--red)"); };
      img.src = objUrl;
    };
    wholeBtn.onclick = function(){ sel = null; redraw(); readBtn.textContent = "🔍 Read whole image"; };

    function prepare(){
      var sx=0, sy=0, sw=srcImg.naturalWidth, sh=srcImg.naturalHeight;
      if(sel){ sx = sel.x/scale; sy = sel.y/scale; sw = sel.w/scale; sh = sel.h/scale; }
      var f = Math.max(0.5, Math.min(3, 1800 / sw)); if(sw * f > 2600) f = 2600 / sw;
      var w = Math.max(1, Math.round(sw*f)), h = Math.max(1, Math.round(sh*f));
      var c = document.createElement("canvas"); c.width = w; c.height = h;
      var ctx = c.getContext("2d", { willReadFrequently:true }); ctx.imageSmoothingQuality = "high";
      ctx.drawImage(srcImg, sx, sy, sw, sh, 0, 0, w, h);
      var d = ctx.getImageData(0,0,w,h), px = d.data, hist = new Uint32Array(256), i, g;
      for(i=0;i<px.length;i+=4){ g = Math.round(0.299*px[i]+0.587*px[i+1]+0.114*px[i+2]); px[i]=px[i+1]=px[i+2]=g; hist[g]++; }
      var total = w*h, lo = 0, hi = 255, acc = 0;
      for(i=0;i<256;i++){ acc += hist[i]; if(acc >= total*0.02){ lo = i; break; } }
      acc = 0; for(i=255;i>=0;i--){ acc += hist[i]; if(acc >= total*0.02){ hi = i; break; } }
      if(hi - lo < 20){ lo = 0; hi = 255; }
      for(i=0;i<px.length;i+=4){ g = Math.max(0,Math.min(255,Math.round((px[i]-lo)*255/(hi-lo)))); px[i]=px[i+1]=px[i+2]=g; }
      ctx.putImageData(d,0,0); return c;
    }
    function withTesseract(cb){
      if(window.Tesseract){ cb(); return; }
      var s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
      s.onload = cb; s.onerror = function(){ say("⚠️ Could not load the reader — needs internet the first time.", "var(--red)"); };
      document.head.appendChild(s);
    }
    readBtn.onclick = function(){
      if(!srcImg){ say("Choose a photo first.", "var(--amber)"); return; }
      say("🔍 Reading… (first time downloads language data)", "var(--accent)");
      withTesseract(function(){
        var work; try{ work = prepare(); }catch(err){ say("Could not process image: " + err.message, "var(--red)"); return; }
        Tesseract.recognize(work, OCRLANG[langSel.value] || "eng", { logger:function(m){ if(m.status === "recognizing text") say("🔍 Reading… " + Math.round(m.progress*100) + "%", "var(--accent)"); } })
          .then(function(r){
            var txt = (r.data.text || "").split("\n").map(function(l){ return l.trim(); }).filter(Boolean).join("\n");
            if(!txt){ say("No text found — try a tighter box or less glare.", "var(--amber)"); return; }
            box.value = (box.value.trim() ? box.value.trim() + "\n" : "") + txt;
            say("✓ اتضاف الكلام فوق — امسح أي حاجة مش عايزها وعدّل، وبعدين دوس ✓", "var(--accent)");
          }).catch(function(err){ say("Reading failed: " + (err.message || err), "var(--red)"); });
      });
    };

    // ── ✓ Use: split into Diagnosis + Plan ──
    useBtn.onclick = function(){
      stopMic();
      var r = splitSummary(box.value);
      if(!r.dx && !r.plan){ say("مفيش كلام — سجّل أو صوّر أو اكتب الأول.", "var(--amber)"); return; }
      var dx = $("f_diagnosis"), pl = $("f_plan");
      if(r.dx && dx){ dx.value = r.dx; dx.dispatchEvent(new Event("input", { bubbles:true })); }
      if(r.plan && pl){ pl.value = r.plan; pl.dispatchEvent(new Event("input", { bubbles:true })); }
      openPanel(false);
      showToast("✓ اتحطت — راجع Diagnosis و Plan تحت، وبعدين Save");
      if(dx && dx.scrollIntoView) dx.scrollIntoView({ block:"center", behavior:"smooth" });
    };
    clearBtn.onclick = function(){ stopMic(); box.value = ""; photoWrap.style.display = "none"; srcImg = null; sel = null; say("", ""); };

    // ── reset each time the window opens; auto-open "More" for labour ──
    function curType(){ var b = document.querySelector("#typeToggle .type-btn.active"); return b ? b.dataset.type : "antenatal"; }
    var ov = $("patientOverlay");
    if(ov && window.MutationObserver){
      new MutationObserver(function(){
        if(!ov.classList.contains("show")) return;
        box.value = ""; photoWrap.style.display = "none"; srcImg = null; sel = null; say("", ""); openPanel(false);
        more.open = (curType() === "labour");
      }).observe(ov, { attributes:true, attributeFilter:["class"] });
    }
    typeField.addEventListener("click", function(){ setTimeout(function(){ if(curType() === "labour") more.open = true; }, 0); });
  })();

  /* ══════════════════════════════════════════════════════════
     DICTATION BOX — use the phone keyboard's own 🎤 (far more accurate
     than the browser engine), then parse the TEXT locally and confirm.
  ══════════════════════════════════════════════════════════ */
  (function(){
    var box = document.getElementById("dictBox"), btn = document.getElementById("dictParseBtn"),
        clr = document.getElementById("dictClearBtn"), out = document.getElementById("voiceParsed");
    if(!box || !btn || !out) return;
    function close(){ out.style.display = "none"; out.innerHTML = ""; }
    btn.onclick = function(){
      var text = box.value.trim();
      if(!text){ showToast("Dictate or type the details first"); return; }
      if(!window._wbParseVoice){ showToast("Parser not ready — reload the page"); return; }
      var parsed = window._wbParseVoice(text);
      out.style.display = "block";
      out.innerHTML = window._wbBuildReview(parsed, text);
      var foot = document.createElement("div");
      foot.style.cssText = "display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;";
      var ok = document.createElement("button");
      ok.className = "btn-primary"; ok.textContent = "✓ Confirm and fill form";
      ok.style.cssText = "font-size:0.82rem;padding:8px 16px;flex:1;";
      ok.onclick = function(){
        var edited = Object.assign({}, parsed);
        out.querySelectorAll("[data-vfield]").forEach(function(i){ edited[i.dataset.vfield] = i.value.trim(); });
        window._wbApplyParsed(edited);
        close();
        showToast("✓ Applied — check the form, then Save");
      };
      var no = document.createElement("button");
      no.className = "btn-outline"; no.textContent = "✕ Cancel";
      no.style.cssText = "font-size:0.82rem;padding:8px 12px;";
      no.onclick = close;
      foot.appendChild(ok); foot.appendChild(no); out.appendChild(foot);
    };
    if(clr) clr.onclick = function(){ box.value = ""; close(); };
  })();

  /* ══════════════════════════════════════════════════════════
     QUICK ADMIT — tap type / diagnosis / acuity. No speech, no typing.
  ══════════════════════════════════════════════════════════ */
  (function(){
    var TYPES = [["antenatal","Antenatal"],["postnatal","Postnatal"],["gynae","Gynae"],["labour","🤱 Labour"]];
    var ACU   = [["stable","Stable"],["review","Needs review"],["urgent","Urgent"]];
    var DX = {
      antenatal: ["Pre-eclampsia","Gestational diabetes","Hypertension in pregnancy","PPROM","Preterm labour","Threatened miscarriage","Placenta praevia","Antepartum haemorrhage","IUGR / FGR","Reduced fetal movements","Induction of labour","Elective LSCS","Obstetric cholestasis"],
      postnatal: ["Post-LSCS day care","Post-SVD care","PPH","Post-partum pre-eclampsia","Wound infection","Puerperal sepsis","Retained placenta"],
      gynae:     ["Ovarian cyst","Uterine fibroid","Ectopic pregnancy","Miscarriage","Endometriosis","PCOS","Abnormal uterine bleeding","Pelvic inflammatory disease","Hysterectomy"],
      labour:    ["Active labour","Induction of labour","Augmentation","Prolonged labour","Fetal distress","Emergency LSCS","Preterm labour","PPROM"]
    };
    var elType = document.getElementById("qaType"), elDx = document.getElementById("qaDx"),
        elAcu = document.getElementById("qaAcuity"), elWeeks = document.getElementById("qaWeeks"),
        elWeeksWrap = document.getElementById("qaWeeksWrap");
    if(!elType || !elDx || !elAcu) return;

    function curType(){ var b = document.querySelector("#typeToggle .type-btn.active"); return b ? b.dataset.type : "antenatal"; }
    function curAcu(){ var b = document.querySelector("#acuityToggle .acuity-btn.active"); return b ? b.dataset.acuity : "stable"; }
    function dxList(){
      var el = document.getElementById("f_diagnosis");
      return (el && el.value) ? el.value.split(/\s*,\s*/).filter(Boolean) : [];
    }
    function chip(label, on, cls, fn){
      var b = document.createElement("button");
      b.type = "button"; b.className = "qa-chip" + (cls ? " " + cls : "") + (on ? " on" : ""); b.textContent = label;
      b.onclick = fn; return b;
    }

    function refresh(){
      var t = curType(), a = curAcu(), cur = dxList();
      elType.innerHTML = ""; elDx.innerHTML = ""; elAcu.innerHTML = "";
      TYPES.forEach(function(x){
        elType.appendChild(chip(x[1], x[0] === t, "", function(){
          setTypeUI(x[0]);
          refresh();
        }));
      });
      (DX[t] || []).forEach(function(name){
        var on = cur.indexOf(name) !== -1;
        elDx.appendChild(chip(name, on, "", function(){
          var el = document.getElementById("f_diagnosis"); if(!el) return;
          var list = dxList(), i = list.indexOf(name);
          if(i === -1) list.push(name); else list.splice(i, 1);
          el.value = list.join(", ");
          el.dispatchEvent(new Event("input", { bubbles:true }));
          refresh();
        }));
      });
      var other = chip("Other… (type above)", false, "", function(){
        var el = document.getElementById("f_diagnosis"); if(el){ el.focus(); el.scrollIntoView({ block:"center", behavior:"smooth" }); }
      });
      elDx.appendChild(other);
      ACU.forEach(function(x){
        elAcu.appendChild(chip(x[1], x[0] === a, "acu-" + x[0], function(){ setAcuityUI(x[0]); refresh(); }));
      });
      if(elWeeksWrap) elWeeksWrap.style.display = (t === "antenatal" || t === "labour") ? "block" : "none";
    }

    if(elWeeks){
      for(var w = 12; w <= 42; w++){ var o = document.createElement("option"); o.value = w; o.textContent = w + " weeks"; elWeeks.appendChild(o); }
      elWeeks.onchange = function(){
        if(!elWeeks.value) return;
        var v = elWeeks.value + "+0 weeks";
        ["f_gestation","fl_gestation"].forEach(function(id){ var el = document.getElementById(id); if(el) el.value = v; });
      };
    }

    // keep chips in sync when the form is changed elsewhere / modal reopened
    var ov = document.getElementById("patientOverlay");
    if(ov && window.MutationObserver){
      new MutationObserver(function(){ if(ov.classList.contains("show")) refresh(); }).observe(ov, { attributes:true, attributeFilter:["class"] });
    }
    ["typeToggle","acuityToggle"].forEach(function(id){
      var el = document.getElementById(id);
      if(el) el.addEventListener("click", function(){ setTimeout(refresh, 0); });
    });
    var dxIn = document.getElementById("f_diagnosis");
    if(dxIn) dxIn.addEventListener("input", function(){ clearTimeout(dxIn._qa); dxIn._qa = setTimeout(refresh, 250); });
    refresh();
  })();

  /* ══════════════════════════════════════════════════════════
     SMART ADMIT — Tab switcher (Voice / Photo)
  ══════════════════════════════════════════════════════════ */
  (function(){
    var tabs = document.querySelectorAll(".smart-admit-tab");
    var panes = { quick:"smartTabQuick", voice:"smartTabVoice", photo:"smartTabPhoto" };
    tabs.forEach(function(tab){
      tab.onclick = function(){
        tabs.forEach(function(t){ t.classList.remove("active"); });
        tab.classList.add("active");
        Object.keys(panes).forEach(function(k){
          var p = document.getElementById(panes[k]);
          if(p) p.style.display = (k === tab.dataset.tab) ? "flex" : "none";
        });
      };
    });
  })();

  /* ══════════════════════════════════════════════════════════
     PHOTO OCR — pick/take photo → (optional) drag a box → enhance → read
     → tap words/lines to assign to fields. Tesseract.js, runs in browser.
  ══════════════════════════════════════════════════════════ */
  (function(){
    function $(id){ return document.getElementById(id); }
    var captureBtn=$("photoCaptureBtn"), uploadBtn=$("photoUploadBtn"),
        fileInput=$("photoFileInput"), cameraInput=$("photoCameraInput"),
        previewWrap=$("photoPreviewWrap"), canvas=$("photoCropCanvas"),
        spinner=$("photoOcrSpinner"), readRow=$("photoReadRow"),
        readBtn=$("photoReadBtn"), resetSel=$("photoResetSel"),
        langSel=$("photoLang"), enhanceChk=$("photoEnhance"),
        textArea=$("photoTextArea"), wordCloud=$("photoWordCloud"), lineList=$("photoLineList"),
        fieldTarget=$("photoFieldTarget"), statusEl=$("photoStatus"), clearBtn=$("photoClearBtn"),
        viewWords=$("photoViewWords"), viewLines=$("photoViewLines");
    if(!captureBtn || !canvas) return;

    var srcImg = null, scale = 1, sel = null, dragging = false, startPt = null, objUrl = null;

    function setStatus(msg, col){ if(statusEl){ statusEl.textContent = msg; statusEl.style.color = col || "var(--ink-mute)"; } }

    // ── tesseract loader ──
    var tLoaded = false, tLoading = false;
    function loadTesseract(cb){
      if(tLoaded){ cb(); return; }
      if(tLoading){ setTimeout(function(){ loadTesseract(cb); }, 300); return; }
      tLoading = true;
      var s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
      s.onload = function(){ tLoaded = true; cb(); };
      s.onerror = function(){ tLoading = false; setStatus("⚠️ Could not load the reader. Needs internet the first time.", "var(--red)"); };
      document.head.appendChild(s);
    }

    // ── draw preview + selection box ──
    function redraw(){
      if(!srcImg) return;
      var ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(srcImg, 0, 0, canvas.width, canvas.height);
      if(sel && sel.w > 4 && sel.h > 4){
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillRect(0, 0, canvas.width, sel.y);
        ctx.fillRect(0, sel.y + sel.h, canvas.width, canvas.height - sel.y - sel.h);
        ctx.fillRect(0, sel.y, sel.x, sel.h);
        ctx.fillRect(sel.x + sel.w, sel.y, canvas.width - sel.x - sel.w, sel.h);
        ctx.strokeStyle = "#1aa088"; ctx.lineWidth = 2;
        ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      }
    }
    function layoutCanvas(){
      var maxW = Math.min(previewWrap.clientWidth || 340, 560), maxH = 320;
      scale = Math.min(maxW / srcImg.naturalWidth, maxH / srcImg.naturalHeight, 1);
      canvas.width  = Math.round(srcImg.naturalWidth  * scale);
      canvas.height = Math.round(srcImg.naturalHeight * scale);
      redraw();
    }
    function ptFromEvent(e){
      var r = canvas.getBoundingClientRect();
      return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
    }
    canvas.addEventListener("pointerdown", function(e){
      if(!srcImg) return;
      dragging = true; startPt = ptFromEvent(e); sel = null;
      try { canvas.setPointerCapture(e.pointerId); } catch(_){}
    });
    canvas.addEventListener("pointermove", function(e){
      if(!dragging) return;
      var p = ptFromEvent(e);
      sel = { x: Math.max(0, Math.min(startPt.x, p.x)), y: Math.max(0, Math.min(startPt.y, p.y)),
              w: Math.min(canvas.width,  Math.abs(p.x - startPt.x)), h: Math.min(canvas.height, Math.abs(p.y - startPt.y)) };
      redraw();
    });
    function endDrag(){
      if(!dragging) return; dragging = false;
      if(sel && (sel.w < 12 || sel.h < 12)) sel = null;
      redraw();
      if(readBtn) readBtn.textContent = sel ? "🔍 Read selected area" : "🔍 Read whole image";
    }
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);

    // ── load image file ──
    function loadFile(file){
      if(!file || !/^image\//.test(file.type)){ setStatus("Please choose an image.", "var(--amber)"); return; }
      if(objUrl) URL.revokeObjectURL(objUrl);
      objUrl = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function(){
        srcImg = img; sel = null;
        previewWrap.style.display = "block";
        if(readRow) readRow.style.display = "flex";
        if(textArea) textArea.style.display = "none";
        layoutCanvas();
        if(readBtn) readBtn.textContent = "🔍 Read whole image";
        setStatus("Drag a box around the text you need (best accuracy), then tap Read.", "var(--ink-soft)");
      };
      img.onerror = function(){ setStatus("Could not open that image.", "var(--red)"); };
      img.src = objUrl;
    }

    // ── prepare pixels: crop → resize → grayscale → auto-contrast ──
    function prepare(){
      var sx = 0, sy = 0, sw = srcImg.naturalWidth, sh = srcImg.naturalHeight;
      if(sel){ sx = sel.x / scale; sy = sel.y / scale; sw = sel.w / scale; sh = sel.h / scale; }
      var target = 1800, f = Math.max(0.5, Math.min(3, target / sw));
      if(sw * f > 2600) f = 2600 / sw;
      var w = Math.max(1, Math.round(sw * f)), h = Math.max(1, Math.round(sh * f));
      var c = document.createElement("canvas"); c.width = w; c.height = h;
      var ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(srcImg, sx, sy, sw, sh, 0, 0, w, h);
      if(enhanceChk && enhanceChk.checked){
        var d = ctx.getImageData(0, 0, w, h), px = d.data, hist = new Uint32Array(256), i, g;
        for(i = 0; i < px.length; i += 4){
          g = Math.round(0.299*px[i] + 0.587*px[i+1] + 0.114*px[i+2]);
          px[i] = px[i+1] = px[i+2] = g; hist[g]++;
        }
        var total = w * h, lo = 0, hi = 255, acc = 0;
        for(i = 0; i < 256; i++){ acc += hist[i]; if(acc >= total * 0.02){ lo = i; break; } }
        acc = 0;
        for(i = 255; i >= 0; i--){ acc += hist[i]; if(acc >= total * 0.02){ hi = i; break; } }
        if(hi - lo < 20){ lo = 0; hi = 255; }
        var rng = hi - lo;
        for(i = 0; i < px.length; i += 4){
          g = Math.max(0, Math.min(255, Math.round((px[i] - lo) * 255 / rng)));
          px[i] = px[i+1] = px[i+2] = g;
        }
        ctx.putImageData(d, 0, 0);
      }
      return c;
    }

    function runOCR(){
      if(!srcImg){ setStatus("Choose a photo first.", "var(--amber)"); return; }
      var lang = langSel ? langSel.value : "eng";
      if(spinner) spinner.style.display = "flex";
      if(textArea) textArea.style.display = "none";
      setStatus("🔍 Reading… (first time downloads the language data)", "var(--accent)");
      loadTesseract(function(){
        var work;
        try { work = prepare(); } catch(err){ if(spinner) spinner.style.display = "none"; setStatus("Could not process image: " + err.message, "var(--red)"); return; }
        Tesseract.recognize(work, lang, { logger: function(m){
          if(m.status === "recognizing text") setStatus("🔍 Reading… " + Math.round(m.progress * 100) + "%", "var(--accent)");
        }}).then(function(r){
          if(spinner) spinner.style.display = "none";
          var text = (r.data.text || "").trim();
          if(!text){ setStatus("No text found. Try a tighter box, less glare, or a straighter angle.", "var(--amber)"); return; }
          renderResult(text);
        }).catch(function(err){
          if(spinner) spinner.style.display = "none";
          setStatus("Reading failed: " + (err.message || err), "var(--red)");
        });
      });
    }

    function renderResult(text){
      var lines = text.split("\n").map(function(l){ return l.trim(); }).filter(Boolean);
      var words = [];
      lines.forEach(function(l){ l.split(/\s+/).forEach(function(w){ if(w) words.push(w); }); });
      if(wordCloud){
        wordCloud.innerHTML = "";
        words.forEach(function(w){
          var sp = document.createElement("span"); sp.className = "ocr-word"; sp.textContent = w;
          sp.onclick = function(){ assign(w, sp); }; wordCloud.appendChild(sp);
        });
      }
      if(lineList){
        lineList.innerHTML = "";
        lines.forEach(function(l){
          var dv = document.createElement("div"); dv.className = "ocr-line"; dv.textContent = l;
          dv.onclick = function(){ assign(l, dv); }; lineList.appendChild(dv);
        });
      }
      if(textArea) textArea.style.display = "flex";
      setStatus("✓ " + words.length + " words found — wrong text? just tap the field and type it.", "var(--accent)");
    }

    function assign(text, el){
      var id = fieldTarget ? fieldTarget.value : "f_name", t = document.getElementById(id);
      if(!t){ setStatus("Field not found.", "var(--red)"); return; }
      var existing = t.value.trim();
      t.value = (existing && ["f_situation","f_plan","f_labs","f_labs_general"].indexOf(id) !== -1) ? existing + " " + text : text;
      el.classList.add("assigned"); setTimeout(function(){ el.classList.remove("assigned"); }, 1200);
      var order = ["f_name","f_age","f_diagnosis","f_gestation","f_situation","f_plan"], i = order.indexOf(id);
      if(i !== -1 && i < order.length - 1 && fieldTarget) fieldTarget.value = order[i + 1];
      showToast("✓ Assigned to " + (fieldTarget ? fieldTarget.options[fieldTarget.selectedIndex].text : id));
    }

    if(viewWords) viewWords.onclick = function(){ if(wordCloud) wordCloud.style.display = "block"; if(lineList) lineList.style.display = "none"; };
    if(viewLines) viewLines.onclick = function(){ if(wordCloud) wordCloud.style.display = "none"; if(lineList) lineList.style.display = "flex"; };
    if(readBtn)  readBtn.onclick  = runOCR;
    if(resetSel) resetSel.onclick = function(){ sel = null; redraw(); if(readBtn) readBtn.textContent = "🔍 Read whole image"; };
    if(clearBtn) clearBtn.onclick = function(){
      srcImg = null; sel = null;
      if(wordCloud) wordCloud.innerHTML = ""; if(lineList) lineList.innerHTML = "";
      if(previewWrap) previewWrap.style.display = "none"; if(readRow) readRow.style.display = "none";
      if(textArea) textArea.style.display = "none"; setStatus("", "");
    };
    captureBtn.onclick = function(){ if(cameraInput) cameraInput.click(); };
    if(uploadBtn)   uploadBtn.onclick   = function(){ if(fileInput) fileInput.click(); };
    if(cameraInput) cameraInput.onchange = function(e){ if(e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ""; };
    if(fileInput)   fileInput.onchange   = function(e){ if(e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ""; };
  })();

  /* ══════════════════════════════════════════════════════════
     VOICE → ENGLISH OUTPUT translation layer
     All parsed fields are normalised to English before
     being applied to the form — name stays as spoken,
     diagnosis/acuity/type always output in English.
  ══════════════════════════════════════════════════════════ */
  // This is handled inside parseVoiceText() — DIAGNOSIS_MAP always outputs
  // English values, ACUITY_WORDS and TYPE_WORDS always output English keys.
  // The name field keeps whatever the user spoke (correct for Arabic names).

  /* ── Dark mode toggle ───────────────────────────────────────
     Persists user's preference to localStorage.
     Respects OS preference if no manual override.
  ──────────────────────────────────────────────────────────── */
  (function(){
    var THEME_KEY = "wb_theme";
    var btn = document.getElementById("darkModeToggle");

    function applyTheme(theme){
      document.documentElement.setAttribute("data-theme", theme);
      localStorage.setItem(THEME_KEY, theme);
      if(btn) btn.textContent = theme === "dark" ? "☀️ Light mode" : "🌙 Dark mode";
    }

    function getInitialTheme(){
      var saved = localStorage.getItem(THEME_KEY);
      if(saved) return saved;
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }

    applyTheme(getInitialTheme());

    if(btn){
      btn.onclick = function(){
        var current = document.documentElement.getAttribute("data-theme") || "light";
        applyTheme(current === "dark" ? "light" : "dark");
        document.getElementById("overflowMenu").style.display = "none";
      };
    }

    // Follow OS preference changes if no manual override
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function(e){
      if(!localStorage.getItem(THEME_KEY)){
        applyTheme(e.matches ? "dark" : "light");
      }
    });
  })();

  /* ── Notification permission nudge ─────────────────────────
     Shows a soft banner prompting the user to enable browser
     notifications for urgent patient alerts. Only shown when:
       - Notification API exists
       - Permission is not yet granted
       - User hasn't permanently dismissed it this session
  ──────────────────────────────────────────────────────────── */
  (function(){
    var NUDGE_DISMISSED_KEY = "wb_notif_nudge_dismissed";
    var nudge   = document.getElementById("notifNudge");
    var enableBtn  = document.getElementById("notifNudgeEnable");
    var dismissBtn = document.getElementById("notifNudgeDismiss");
    if(!nudge || !("Notification" in window)) return;

    function updateNudgeVisibility(){
      if(Notification.permission === "granted" ||
         Notification.permission === "denied"  ||
         localStorage.getItem(NUDGE_DISMISSED_KEY)){
        nudge.style.display = "none";
      } else {
        nudge.style.display = "flex";
      }
    }

    if(enableBtn){
      enableBtn.onclick = function(){
        Notification.requestPermission().then(function(perm){
          updateNudgeVisibility();
          if(perm === "granted"){
            showToast("🔔 Urgent patient alerts enabled on this device.");
            // Also request FCM token now that we have permission
            if(window.requestFCMToken){
              window.requestFCMToken().catch(function(e){ console.warn("[FCM]", e.message); });
            }
          }
        });
      };
    }

    if(dismissBtn){
      dismissBtn.onclick = function(){
        localStorage.setItem(NUDGE_DISMISSED_KEY, "1");
        nudge.style.display = "none";
      };
    }

    // Show nudge 4 seconds after login so it doesn't interrupt first load
    setTimeout(updateNudgeVisibility, 4000);
  })();


  /* ============================================================
     OVERDUE: re-check every 60 seconds and re-render if needed
  ============================================================ */
  setInterval(function(){
    // Re-render every minute to update overdue badges, length of stay, and gestation
    render();
  }, 60000);


  /* ROLE_DEFS moved to top of file — see near line 680 */

  /* ── Auto-kick deactivated/rejected users ── */
  var _sessionWatchInterval = null;

  function startSessionWatch(uid){
    if(!uid || !window.firebaseAuth) return;
    // Clear any previous watcher (e.g. after re-login) to prevent duplicates
    if(_sessionWatchInterval) clearInterval(_sessionWatchInterval);
    var _kicked = false; // prevent double-signout if interval fires twice quickly
    // Poll own staff record every 30s — if deactivated, sign out
    _sessionWatchInterval = setInterval(function(){
      if(!window.firebaseAuth || !window.firebaseAuth.getMyStatus) return;
      window.firebaseAuth.getMyStatus(uid).then(function(status){
        if(!_kicked && (status === "inactive" || status === "rejected")){
          _kicked = true;
          clearInterval(_sessionWatchInterval);
          _sessionWatchInterval = null;
          showToast("⚠️ Your access has been revoked. Signing out.");
          setTimeout(function(){
            if(window.firebaseAuth) window.firebaseAuth.signOut().then(function(){
              if(window.showLoginModal) window.showLoginModal();
              var appContent = document.getElementById("appContent");
              if(appContent) appContent.style.display = "none";
            });
          }, 2000);
        }
      }).catch(function(){});
    }, 30000);
  }

  /* ── Delete Account ── */
  (function(){
    var btn     = document.getElementById("deleteAccountBtn");
    var overlay = document.getElementById("deleteAccountOverlay");
    var closeBtn= document.getElementById("closeDeleteAccount");
    var submitBtn= document.getElementById("daSubmitBtn");
    var errEl   = document.getElementById("daError");
    var passInp = document.getElementById("daPassword");

    if(btn) btn.onclick = function(){
      var om = document.getElementById("overflowMenu");
      if(om) om.style.display = "none";
      if(passInp) passInp.value = "";
      if(errEl) errEl.style.display = "none";
      if(overlay) overlay.classList.add("show");
    };
    if(closeBtn) closeBtn.onclick = function(){ if(overlay) overlay.classList.remove("show"); };

    if(submitBtn) submitBtn.onclick = function(){
      var pass = passInp ? passInp.value : "";
      if(!pass){ showDaError("Please enter your password."); return; }
      submitBtn.textContent = "Deleting…"; submitBtn.disabled = true;

      var user = window.firebaseAuth ? window.firebaseAuth.currentUser() : null;
      if(!user){ showDaError("Not signed in."); return; }

      import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js").then(function(m){
        var cred = m.EmailAuthProvider.credential(user.email, pass);
        return m.reauthenticateWithCredential(user, cred).then(function(){
          // Remove staff record from Firebase
          if(window.firebaseAuth && window.firebaseAuth.removeStaffRecord) {
            return window.firebaseAuth.removeStaffRecord(user.uid);
          }
        }).then(function(){
          return m.deleteUser(user);
        });
      }).then(function(){
        if(overlay) overlay.classList.remove("show");
        var appContent = document.getElementById("appContent");
        if(appContent) appContent.style.display = "none";
        localStorage.clear();
        if(window.showLoginModal) window.showLoginModal();
        showToast("Account deleted. Goodbye.");
      }).catch(function(e){
        submitBtn.textContent = "Permanently delete my account";
        submitBtn.disabled = false;
        var msg = e.code === "auth/wrong-password" ? "Incorrect password." :
                  e.code === "auth/too-many-requests" ? "Too many attempts. Try again later." :
                  e.message || "Failed to delete account.";
        showDaError(msg);
      });
    };

    function showDaError(msg){
      if(errEl){ errEl.textContent = msg; errEl.style.display = "block"; }
    }
  })();

  /* ── Change Password ── */
  (function(){
    var btn = document.getElementById("changePasswordBtn");
    var overlay = document.getElementById("changePasswordOverlay");
    var closeBtn = document.getElementById("closeChangePassword");
    var submitBtn = document.getElementById("cpSubmitBtn");
    var errEl = document.getElementById("cpError");

    if(btn) btn.onclick = function(){
      var om = document.getElementById("overflowMenu");
      if(om) om.style.display = "none";
      var cp = document.getElementById("cpCurrentPass");
      var np = document.getElementById("cpNewPass");
      var cnp = document.getElementById("cpConfirmPass");
      if(cp) cp.value = "";
      if(np) np.value = "";
      if(cnp) cnp.value = "";
      if(errEl) errEl.style.display = "none";
      if(overlay) overlay.classList.add("show");
    };
    if(closeBtn) closeBtn.onclick = function(){ if(overlay) overlay.classList.remove("show"); };

    if(submitBtn) submitBtn.onclick = function(){
      var currentPass = (document.getElementById("cpCurrentPass")||{}).value||"";
      var newPass     = (document.getElementById("cpNewPass")||{}).value||"";
      var confirmPass = (document.getElementById("cpConfirmPass")||{}).value||"";

      if(!currentPass){ showCpError("Please enter your current password."); return; }
      if(newPass.length < 6){ showCpError("New password must be at least 6 characters."); return; }
      if(newPass !== confirmPass){ showCpError("Passwords do not match."); return; }

      submitBtn.textContent = "Changing…"; submitBtn.disabled = true;

      // Re-authenticate then update password
      var user = window.firebaseAuth ? window.firebaseAuth.currentUser() : null;
      if(!user){ showCpError("Not signed in."); return; }

      // Use Firebase re-auth
      import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js").then(function(m){
        var cred = m.EmailAuthProvider.credential(user.email, currentPass);
        return m.reauthenticateWithCredential(user, cred).then(function(){
          return m.updatePassword(user, newPass);
        });
      }).then(function(){
        submitBtn.textContent = "Change password"; submitBtn.disabled = false;
        if(overlay) overlay.classList.remove("show");
        showToast("✅ Password changed successfully");
      }).catch(function(e){
        submitBtn.textContent = "Change password"; submitBtn.disabled = false;
        var msg = e.code === "auth/wrong-password" ? "Current password is incorrect." :
                  e.code === "auth/too-many-requests" ? "Too many attempts. Try again later." :
                  e.message || "Failed to change password.";
        showCpError(msg);
      });
    };

    function showCpError(msg){
      if(errEl){ errEl.textContent = msg; errEl.style.display = "block"; }
    }
  })();

  /* ── Request Name Change ── */
  (function(){
    var btn     = document.getElementById("requestNameChangeBtn");
    var overlay = document.getElementById("nameChangeOverlay");
    var closeBtn= document.getElementById("closeNameChange");
    var submitBtn= document.getElementById("ncSubmitBtn");
    var errEl   = document.getElementById("ncError");
    var inp     = document.getElementById("ncNewName");

    if(btn) btn.onclick = function(){
      var om = document.getElementById("overflowMenu");
      if(om) om.style.display = "none";
      if(inp) inp.value = getStaffName() || "";
      if(errEl) errEl.style.display = "none";
      if(overlay) overlay.classList.add("show");
    };
    if(closeBtn) closeBtn.onclick = function(){ if(overlay) overlay.classList.remove("show"); };

    if(submitBtn) submitBtn.onclick = function(){
      var newName = (inp ? inp.value : "").trim();
      if(!newName || newName.length < 2){ if(errEl){ errEl.textContent = "Please enter a valid name."; errEl.style.display = "block"; } return; }

      submitBtn.textContent = "Sending…"; submitBtn.disabled = true;

      // Store name change request in Firebase under staff record
      var uid = window.firebaseAuth ? window.firebaseAuth.getUID() : null;
      if(uid && window.firebaseAuth && window.firebaseAuth.requestNameChange){
        window.firebaseAuth.requestNameChange(uid, newName, getStaffName()).then(function(){
          submitBtn.textContent = "Send request to Lead"; submitBtn.disabled = false;
          if(overlay) overlay.classList.remove("show");
          showToast("✅ Name change request sent to Lead for approval");
          hodLog("nameRequest", "Name change requested: " + getStaffName() + " → " + newName, "Staff");
        }).catch(function(e){
          submitBtn.textContent = "Send request to Lead"; submitBtn.disabled = false;
          if(errEl){ errEl.textContent = e.message || "Failed to send request."; errEl.style.display = "block"; }
        });
      } else {
        submitBtn.textContent = "Send request to Lead"; submitBtn.disabled = false;
        showToast("⚠️ Could not send request — check connection");
      }
    };
  })();

  /* ── Role assignment in staff approval ── */
  window.assignStaffRole = function(uid, name, currentRole){
    var roles = Object.keys(ROLE_DEFS);
    var html = '<div style="padding:16px;">' +
      '<p style="font-size:0.85rem;color:var(--ink-soft);margin-bottom:14px;">Set role for <strong>' + escapeHtml(name) + '</strong>:</p>' +
      roles.map(function(r){
        var d = ROLE_DEFS[r];
        return '<button onclick="window._setRole(\'' + uid + '\',\'' + r + '\',\'' + escapeHtml(name) + '\')" style="width:100%;text-align:left;padding:10px 14px;margin-bottom:6px;border-radius:8px;border:1px solid var(--line);background:' + (r === currentRole ? "var(--accent-soft)" : "var(--card)") + ';color:var(--ink);font-size:0.85rem;cursor:pointer;font-family:inherit;">' +
          d.label + ' <span style="font-size:0.72rem;color:var(--ink-soft);float:right;">Level ' + d.level + '</span></button>';
      }).join("") +
      '</div>';

    // Show in a simple overlay
    var roleModal = document.createElement("div");
    roleModal.id = "roleAssignModal";
    roleModal.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:600;display:flex;align-items:center;justify-content:center;";
    roleModal.innerHTML = '<div style="background:var(--card);border-radius:14px;padding:0;max-width:340px;width:calc(100% - 32px);box-shadow:0 20px 60px rgba(0,0,0,0.3);">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid var(--line);">' +
      '<strong style="font-size:0.95rem;">Assign role</strong>' +
      '<button onclick="document.getElementById(\'roleAssignModal\').remove()" style="background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--ink-soft);">✕</button>' +
      '</div>' + html + '</div>';
    document.body.appendChild(roleModal);
  };

  window._setRole = function(uid, role, name){
    var modal = document.getElementById("roleAssignModal");
    if(modal) modal.remove();
    if(window.firebaseAuth && window.firebaseAuth.setStaffRole){
      window.firebaseAuth.setStaffRole(uid, role).then(function(){
        showToast("✅ " + name + " set as " + getRoleLabel(role));
        hodLog("roleChange", name + " assigned role: " + getRoleLabel(role), "Staff");
        loadStaffList();
      }).catch(function(e){ showToast("Error: " + e.message); });
    }
  };

  loadState();
  if(getStaffName() && staffBtn){ staffBtn.textContent = "👤 " + getStaffName(); }
  updateNotifStatus();
  // Clear search box — browsers (Edge/Chrome) may autofill with email
  // Clear immediately and again after delays to override browser autofill
  function clearSearchBox() {
    var _sb = document.getElementById("searchBox");
    if(_sb && _sb.value && _sb.value.indexOf("@") !== -1) {
      _sb.value = "";
      render();
    }
  }
  clearSearchBox();
  setTimeout(clearSearchBox, 500);
  setTimeout(clearSearchBox, 1500);
  render();

  /* ============================================================
     FEATURE 2 — QR CODES PER BED
     Generates a QR code for the current bed URL, allows printing
     a single QR or a full sheet of all bed QR codes.
  ============================================================ */
  (function(){
    var qrOverlay = document.getElementById("qrOverlay");
    var closeBtn  = document.getElementById("closeQrModal");
    var printBtn  = document.getElementById("qrPrintBtn");
    var printAllBtn = document.getElementById("qrPrintAllBtn");
    var container = document.getElementById("qrCodeContainer");
    var bedLabel  = document.getElementById("qrBedLabel");
    var titleEl   = document.getElementById("qrModalTitle");
    var _currentQRBed = null;

    if(!qrOverlay) return;
    if(closeBtn) closeBtn.onclick = function(){ qrOverlay.classList.remove("show"); };

    window.openQRModal = function(room, bed){
      _currentQRBed = {room:room, bed:bed};
      container.innerHTML = "";
      var bedId = room + bed;
      var url = window.location.origin + window.location.pathname + "?ward=" + encodeURIComponent(activeWardId) + "&bed=" + encodeURIComponent(bedId);
      titleEl.textContent = "QR Code — Bed " + bedId;
      bedLabel.textContent = "Scan to open " + (state.wards[activeWardId] ? state.wards[activeWardId].name : "") + " · Bed " + bedId;

      if(window.QRCode){
        new QRCode(container, { text: url, width: 200, height: 200, colorDark: "#000000", colorLight: "#ffffff", correctLevel: QRCode.CorrectLevel.M });
      } else {
        container.innerHTML = '<p style="color:rgba(255,255,255,0.5);font-size:0.8rem;">QR library not loaded. Check internet connection.</p>';
      }
      qrOverlay.classList.add("show");
    };

    if(printBtn) printBtn.onclick = function(){
      if(!_currentQRBed) return;
      var bedId = _currentQRBed.room + _currentQRBed.bed;
      var url   = window.location.origin + window.location.pathname + "?ward=" + encodeURIComponent(activeWardId) + "&bed=" + encodeURIComponent(bedId);
      var wardName = state.wards[activeWardId] ? state.wards[activeWardId].name : "";
      var win = window.open("","_blank");
      var tmp = document.createElement("div");
      if(window.QRCode) new QRCode(tmp, { text: url, width: 220, height: 220, colorDark: "#000", colorLight: "#fff", correctLevel: QRCode.CorrectLevel.M });
      setTimeout(function(){
        win.document.write('<html><head><title>QR — '+bedId+'</title><style>body{font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#fff;}h2{margin-bottom:4px;font-size:1.1rem;}p{color:#666;font-size:0.85rem;margin-top:8px;}</style></head><body><h2>'+wardName+' · Bed '+bedId+'</h2>'+tmp.innerHTML+'<p>'+url+'</p></body></html>');
        win.document.close(); win.print();
      }, 300);
    };

    if(printAllBtn) printAllBtn.onclick = function(){
      var w = currentWard();
      var wardName = w.name || "";
      var rc = w.roomCount || ROOMS_PER_WARD;
      var beds = [];
      for(var r=1; r<=rc; r++){ beds.push({room:String(r),bed:"A"}); beds.push({room:String(r),bed:"B"}); }

      var win = window.open("","_blank");
      win.document.write('<html><head><title>All QR Codes — '+wardName+'</title><style>body{font-family:sans-serif;margin:0;padding:16px;background:#fff;}h1{font-size:1rem;margin-bottom:16px;}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;}.item{border:1px solid #ddd;border-radius:8px;padding:12px;text-align:center;page-break-inside:avoid;}.item h3{font-size:0.8rem;margin:0 0 8px;}@media print{.no-print{display:none;}}</style></head><body><h1>'+wardName+' — All Bed QR Codes</h1><button class="no-print" onclick="window.print()" style="margin-bottom:12px;padding:8px 16px;background:#0d7a68;color:#fff;border:none;border-radius:6px;cursor:pointer;">Print</button><div class="grid" id="allQrGrid"></div></body></html>');
      win.document.close();

      beds.forEach(function(b){
        var bedId = b.room + b.bed;
        var url   = window.location.origin + window.location.pathname + "?ward=" + encodeURIComponent(activeWardId) + "&bed=" + encodeURIComponent(bedId);
        var item  = win.document.createElement("div");
        item.className = "item";
        item.innerHTML = "<h3>Bed " + bedId + "</h3>";
        win.document.getElementById("allQrGrid").appendChild(item);
        if(window.QRCode) new QRCode(item, { text: url, width: 120, height: 120, colorDark: "#000", colorLight: "#fff", correctLevel: QRCode.CorrectLevel.M });
      });
    };

    // On page load: check URL params and jump to bed
    (function(){
      var params = new URLSearchParams(window.location.search);
      var targetWard = params.get("ward");
      var targetBed  = params.get("bed");
      if(targetWard && targetBed){
        setTimeout(function(){
          if(state.wards[targetWard]){
            activeWardId = targetWard;
            render();
          }
          var card = document.getElementById("card_" + targetBed);
          if(card){
            card.scrollIntoView({behavior:"smooth", block:"center"});
            card.style.outline = "3px solid #0fb898";
            card.style.outlineOffset = "3px";
            setTimeout(function(){ card.style.outline = ""; card.style.outlineOffset = ""; }, 3000);
          }
        }, 800);
      }
    })();
  })();


  /* ============================================================
     FEATURE 3 — DIGITAL HANDOVER SIGN-OFF
     Lead PIN-confirms handover, stored with name + timestamp.
     Signed handovers are locked, viewable in a history modal.
  ============================================================ */
  (function(){
    var signoffOverlay  = document.getElementById("signoffOverlay");
    var closeSignoff    = document.getElementById("closeSignoffModal");
    var signoffPin      = document.getElementById("signoffPin");
    var signoffError    = document.getElementById("signoffError");
    var signoffPreview  = document.getElementById("signoffPreview");
    var confirmSignoff  = document.getElementById("confirmSignoffBtn");
    var signedOverlay   = document.getElementById("signedHandoversOverlay");
    var closeSigned     = document.getElementById("closeSignedHandoversModal");
    var signedBody      = document.getElementById("signedHandoversBody");

    if(!signoffOverlay) return;

    // Initialise signed handover store
    if(!state.signedHandovers) state.signedHandovers = [];

    var _pendingHandoverContent = null;
    var _pendingHandoverWard    = null;

    // Open sign-off modal
    var signBtn = document.getElementById("signHandoverBtn");
    if(signBtn) signBtn.onclick = function(){
      document.getElementById("overflowMenu").style.display = "none";
      // Build a snapshot of current ward handover text
      _pendingHandoverWard    = currentWard().name;
      _pendingHandoverContent = buildHandoverText(activeWardId);
      var now   = new Date();
      var staff = getStaffName() || "Unknown Lead";
      signoffPreview.innerHTML =
        "<strong>" + escapeHtml(staff) + "</strong><br>" +
        "Ward: " + escapeHtml(_pendingHandoverWard) + "<br>" +
        "Date: " + now.toLocaleDateString([], {weekday:"short",day:"2-digit",month:"short",year:"numeric"}) + " · " + now.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
      signoffPin.value = "";
      signoffError.style.display = "none";
      signoffOverlay.classList.add("show");
    };

    if(closeSignoff) closeSignoff.onclick = function(){ signoffOverlay.classList.remove("show"); };

    if(confirmSignoff) confirmSignoff.onclick = function(){
      var pin = (signoffPin.value || "").trim();
      if(!checkPin(pin)){
        signoffError.textContent = "❌ Incorrect PIN. Only the Lead can sign off a handover.";
        signoffError.style.display = "block";
        signoffPin.value = "";
        return;
      }
      signoffError.style.display = "none";

      if(!state.signedHandovers) state.signedHandovers = [];
      var entry = {
        id:        "sh_" + Date.now().toString(36),
        ward:      _pendingHandoverWard,
        content:   _pendingHandoverContent,
        signedBy:  getStaffName() || "Lead",
        signedAt:  nowISO(),
        locked:    true
      };
      state.signedHandovers.unshift(entry);
      // Keep last 60 signed handovers
      if(state.signedHandovers.length > 60) state.signedHandovers = state.signedHandovers.slice(0, 60);

      hodLog("handover", "Signed handover — " + entry.ward + " · " + entry.signedBy, entry.ward);
      saveState();
      signoffOverlay.classList.remove("show");

      // Show a brief confirmation toast
      var toast = document.createElement("div");
      toast.textContent = "✅ Handover signed by " + entry.signedBy;
      toast.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#0d7a68;color:#fff;padding:12px 20px;border-radius:10px;font-weight:600;font-size:0.88rem;z-index:9999;";
      document.body.appendChild(toast);
      setTimeout(function(){ toast.remove(); }, 3000);
    };

    // Helper: build readable handover text from ward state
    function buildHandoverText(wardId){
      var w = state.wards[wardId];
      if(!w) return "";
      var lines = ["HANDOVER — " + w.name + " — " + new Date().toLocaleString(), ""];
      Object.keys(w.rooms).sort().forEach(function(bKey){
        var p = w.rooms[bKey];
        if(!p) return;
        lines.push("Bed " + bKey + ": " + (p.name||"") + (p.age ? " · " + p.age : "") + " — " + (p.diagnosis||"") + (p.gestation ? " [" + p.gestation + "]" : ""));
        if(p.situation) lines.push("  Situation: " + p.situation);
        if(p.plan)      lines.push("  Plan: " + p.plan);
        if(p.acuity)    lines.push("  Acuity: " + p.acuity.toUpperCase());
        lines.push("");
      });
      return lines.join("\n");
    }

    // View signed handovers
    var viewBtn = document.getElementById("viewSignedHandoversBtn");
    if(viewBtn) viewBtn.onclick = function(){
      document.getElementById("overflowMenu").style.display = "none";
      renderSignedHandovers();
      signedOverlay.classList.add("show");
    };
    if(closeSigned) closeSigned.onclick = function(){ signedOverlay.classList.remove("show"); };

    function renderSignedHandovers(){
      var list = (state.signedHandovers || []);
      if(!list.length){
        signedBody.innerHTML = '<div style="padding:32px;text-align:center;color:rgba(255,255,255,0.4);font-size:0.9rem;">No signed handovers yet. Use ✍️ Sign off handover after exporting.</div>';
        return;
      }
      signedBody.innerHTML = list.map(function(entry){
        return '<div style="padding:16px 20px;border-bottom:1px solid rgba(255,255,255,0.08);">' +
          '<div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;">' +
          '<span style="font-size:0.75rem;font-weight:700;background:rgba(13,122,104,0.2);color:#0fb898;padding:3px 10px;border-radius:100px;">✍️ SIGNED</span>' +
          '<span style="font-size:0.82rem;color:rgba(255,255,255,0.6);">' + escapeHtml(entry.ward) + ' · ' + fmtTime(entry.signedAt) + '</span>' +
          '</div>' +
          '<div style="font-size:0.85rem;font-weight:600;color:#fff;margin-bottom:8px;">Signed by: ' + escapeHtml(entry.signedBy) + '</div>' +
          '<pre style="font-size:0.72rem;color:rgba(255,255,255,0.5);white-space:pre-wrap;background:rgba(0,0,0,0.3);border-radius:8px;padding:12px;max-height:160px;overflow-y:auto;">' + escapeHtml(entry.content) + '</pre>' +
          '</div>';
      }).join("");
    }
  })();


  /* ============================================================
     FEATURE 4 — THEATRE LIST
     Patients flagged THEATRE on the board auto-appear.
     Status pipeline: Scheduled → Prep → In Theatre → Recovery → Done
     Updating status syncs back to the ward card acuity.
  ============================================================ */
  (function(){
    var theatreOverlay = document.getElementById("theatreOverlay");
    var closeBtn       = document.getElementById("closeTheatreModal");
    var listBody       = document.getElementById("theatreListBody");
    var dateLabel      = document.getElementById("theatreDateLabel");
    var printBtn       = document.getElementById("theatrePrintBtn");

    if(!theatreOverlay) return;

    var STATUSES = ["Scheduled","Prep","In Theatre","Recovery","Done"];
    var STATUS_COLOR = { "Scheduled":"rgba(52,152,219,0.15)", "Prep":"rgba(240,165,0,0.15)", "In Theatre":"rgba(224,82,82,0.15)", "Recovery":"rgba(155,89,182,0.15)", "Done":"rgba(46,204,113,0.15)" };
    var STATUS_LABEL_COLOR = { "Scheduled":"#3498db", "Prep":"#f0a500", "In Theatre":"#e05252", "Recovery":"#9b59b6", "Done":"#2ecc71" };

    if(!state.theatreList) state.theatreList = {};

    var openTheatreBtn = document.getElementById("theatreListBtn");
    if(openTheatreBtn) openTheatreBtn.onclick = function(){
      document.getElementById("overflowMenu").style.display = "none";
      openTheatreModal();
    };
    if(closeBtn) closeBtn.onclick = function(){ theatreOverlay.classList.remove("show"); };

    function openTheatreModal(){
      dateLabel.textContent = "Today · " + new Date().toLocaleDateString([],{weekday:"long",day:"2-digit",month:"long",year:"numeric"});
      renderTheatreList();
      theatreOverlay.classList.add("show");
    }

    function getTheatrePatients(){
      // Collect all THEATRE-flagged patients across all wards
      var patients = [];
      state.wardOrder.forEach(function(wid){
        var w = state.wards[wid];
        if(!w || !w.rooms) return;
        Object.keys(w.rooms).forEach(function(bKey){
          var p = w.rooms[bKey];
          if(!p) return;
          if(p.flags && p.flags.indexOf("THEATRE") !== -1){
            var tlKey = wid + "_" + bKey;
            patients.push({
              wardId:  wid,
              wardName: w.name,
              bedKey:  bKey,
              tlKey:   tlKey,
              patient: p,
              theatreInfo: state.theatreList[tlKey] || { status:"Scheduled", procedure:"", slot:"", surgeon:"", anaesthetist:"" }
            });
          }
        });
      });
      return patients;
    }

    function renderTheatreList(){
      var patients = getTheatrePatients();
      if(!patients.length){
        listBody.innerHTML = '<div style="padding:32px;text-align:center;color:rgba(255,255,255,0.4);font-size:0.9rem;">No patients flagged 🔪 THEATRE on the board.<br>Add the THEATRE flag to a patient card to include them here.</div>';
        return;
      }

      listBody.innerHTML = patients.map(function(item, idx){
        var p  = item.patient;
        var ti = item.theatreInfo;
        var sc = STATUS_COLOR[ti.status] || STATUS_COLOR["Scheduled"];
        var slc = STATUS_LABEL_COLOR[ti.status] || "#3498db";
        return '<div style="padding:16px 20px;border-bottom:1px solid rgba(255,255,255,0.07);" id="tl_item_'+idx+'">' +
          '<div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;">' +
          '<span style="font-weight:700;font-size:0.9rem;color:#fff;">' + escapeHtml(p.name||item.bedKey) + (p.age?" · "+escapeHtml(p.age):"") + '</span>' +
          '<span style="font-size:0.75rem;color:rgba(255,255,255,0.4);">' + escapeHtml(item.wardName) + ' · Bed ' + item.bedKey + '</span>' +
          '<span style="margin-left:auto;font-size:0.72rem;font-weight:700;padding:3px 10px;border-radius:100px;background:'+sc+';color:'+slc+';">' + escapeHtml(ti.status) + '</span>' +
          '</div>' +
          '<div style="font-size:0.8rem;color:rgba(255,255,255,0.6);margin-bottom:10px;">' + escapeHtml(p.diagnosis||"") + (p.gestation?" · "+escapeHtml(p.gestation):"") + '</div>' +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">' +
          '<div><label style="font-size:0.65rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.35);display:block;margin-bottom:3px;">Procedure</label><input data-tlkey="'+item.tlKey+'" data-field="procedure" value="'+escapeHtml(ti.procedure||"")+'" placeholder="e.g. LSCS" style="width:100%;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:7px 9px;color:#fff;font-size:0.8rem;font-family:inherit;"></div>' +
          '<div><label style="font-size:0.65rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.35);display:block;margin-bottom:3px;">Slot time</label><input data-tlkey="'+item.tlKey+'" data-field="slot" value="'+escapeHtml(ti.slot||"")+'" placeholder="e.g. 14:00" style="width:100%;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:7px 9px;color:#fff;font-size:0.8rem;font-family:inherit;"></div>' +
          '<div><label style="font-size:0.65rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.35);display:block;margin-bottom:3px;">Surgeon</label><input data-tlkey="'+item.tlKey+'" data-field="surgeon" value="'+escapeHtml(ti.surgeon||"")+'" placeholder="Dr …" style="width:100%;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:7px 9px;color:#fff;font-size:0.8rem;font-family:inherit;"></div>' +
          '<div><label style="font-size:0.65rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.35);display:block;margin-bottom:3px;">Anaesthetist</label><input data-tlkey="'+item.tlKey+'" data-field="anaesthetist" value="'+escapeHtml(ti.anaesthetist||"")+'" placeholder="Dr …" style="width:100%;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:7px 9px;color:#fff;font-size:0.8rem;font-family:inherit;"></div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          STATUSES.map(function(s){
            var active = ti.status === s;
            return '<button data-tlkey="'+item.tlKey+'" data-wardid="'+item.wardId+'" data-bedkey="'+item.bedKey+'" data-status="'+s+'" style="padding:5px 11px;border-radius:6px;border:'+(active?"2px solid "+slc:"1px solid rgba(255,255,255,0.1)")+';background:'+(active?sc:"transparent")+';color:'+(active?slc:"rgba(255,255,255,0.5)")+';font-size:0.73rem;font-weight:600;cursor:pointer;font-family:inherit;">'+s+'</button>';
          }).join("") +
          '</div>' +
          '</div>';
      }).join("");

      // Wire inputs
      listBody.querySelectorAll("input[data-tlkey]").forEach(function(inp){
        inp.oninput = function(){
          var key   = inp.getAttribute("data-tlkey");
          var field = inp.getAttribute("data-field");
          if(!state.theatreList[key]) state.theatreList[key] = { status:"Scheduled" };
          state.theatreList[key][field] = inp.value;
          saveState();
        };
      });

      // Wire status buttons
      listBody.querySelectorAll("button[data-status]").forEach(function(btn){
        btn.onclick = function(){
          var key    = btn.getAttribute("data-tlkey");
          var status = btn.getAttribute("data-status");
          var wardId = btn.getAttribute("data-wardid");
          var bedKey = btn.getAttribute("data-bedkey");
          if(!state.theatreList[key]) state.theatreList[key] = {};
          state.theatreList[key].status = status;
          // Sync acuity back to ward card
          if(state.wards[wardId] && state.wards[wardId].rooms[bedKey]){
            var acuityMap = { "In Theatre":"urgent", "Prep":"review", "Recovery":"review", "Scheduled":"stable", "Done":"stable" };
            state.wards[wardId].rooms[bedKey].acuity = acuityMap[status] || "stable";
            hodLog("progress", "Theatre status — bed " + bedKey + " · ID " + pidOf(state.wards[wardId].rooms[bedKey]) + " → " + status, state.wards[wardId].name);
          }
          saveState();
          render();
          renderTheatreList();
        };
      });
    }

    // Print theatre list
    if(printBtn) printBtn.onclick = function(){
      var patients = getTheatrePatients();
      var html = '<html><head><title>Theatre List</title><style>body{font-family:sans-serif;padding:20px;}h1{font-size:1.1rem;margin-bottom:4px;}p.meta{font-size:0.8rem;color:#666;margin-bottom:16px;}table{width:100%;border-collapse:collapse;font-size:0.85rem;}th{text-align:left;padding:8px;border-bottom:2px solid #000;font-size:0.75rem;text-transform:uppercase;letter-spacing:0.04em;}td{padding:8px;border-bottom:1px solid #ddd;}@media print{button{display:none;}}</style></head><body>';
      html += '<h1>🔪 Theatre List — ' + new Date().toLocaleDateString([],{weekday:"long",day:"2-digit",month:"long",year:"numeric"}) + '</h1>';
      html += '<p class="meta">Printed from Ward Board · ' + new Date().toLocaleTimeString() + '</p>';
      html += '<table><thead><tr><th>#</th><th>Patient</th><th>Ward/Bed</th><th>Diagnosis</th><th>Procedure</th><th>Slot</th><th>Surgeon</th><th>Anaesthetist</th><th>Status</th></tr></thead><tbody>';
      patients.forEach(function(item, i){
        var ti = item.theatreInfo;
        var p  = item.patient;
        html += '<tr><td>'+(i+1)+'</td><td>'+(p.name||item.bedKey)+(p.age?" · "+p.age:"")+'</td><td>'+item.wardName+' · '+item.bedKey+'</td><td>'+(p.diagnosis||"")+(p.gestation?" ["+p.gestation+"]":"")+'</td><td>'+(ti.procedure||"")+'</td><td>'+(ti.slot||"")+'</td><td>'+(ti.surgeon||"")+'</td><td>'+(ti.anaesthetist||"")+'</td><td>'+(ti.status||"Scheduled")+'</td></tr>';
      });
      html += '</tbody></table></body></html>';
      var win = window.open("","_blank");
      win.document.write(html);
      win.document.close();
      setTimeout(function(){ win.print(); }, 300);
    };
  })();


})(); // end main IIFE
