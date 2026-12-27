/* 训练台：① 逐句听写工作台（笔试听力）② 口译段落台（只放一遍 + 录音 + 及格制自评）
   纯前端，音频与录音数据不出本机。
   安全约定：全文件不使用 innerHTML；历史存储 v2 = 句级记录（重评按键覆盖，不重复计数）。
   依赖 assets/main.js 提供 window.SIA（esc/safeUrl/dayAgg）。 */
(function () {
  "use strict";

  var $ = function (s) { return document.querySelector(s); };
  var SIA = window.SIA || {};
  var hooks = {};          // 供本机音频库回调：hooks.dictLoad / hooks.oralLoad / hooks.dictFile / hooks.oralFile

  /* ---------- 本机音频库（IndexedDB）：音频不出本机、不进公开仓库 ----------
     v2 起分两个仓：clips 存音频本体，meta 只存名称/大小/日期——
     列表与同步去重都只读 meta，不必把上百个音频（上 GB）整批读进内存。 */
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open("sia-audio", 2);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("clips")) {
          db.createObjectStore("clips", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("meta")) {
          var meta = db.createObjectStore("meta", { keyPath: "id" });
          // 从 v1 升级：给已有音频补一份元数据。必须用打开请求自带的升级事务——
          // 升级期间 db.transaction() 的作用域若不含全部仓会抛异常、导致整个升级中止
          req.transaction.objectStore("clips").openCursor().onsuccess = function (e) {
            var cursor = e.target.result;
            if (!cursor) return;
            meta.put(libMeta(cursor.value));
            cursor.continue();
          };
        }
      };
      var gaveUp = false;
      req.onsuccess = function () {
        req.result.onversionchange = function () { this.close(); };   // 别的标签页要升级库时主动让路
        if (gaveUp) { req.result.close(); return; }
        resolve(req.result);
      };
      req.onerror = function () { reject(req.error); };
      req.onblocked = function () {
        // 另一个标签页正占着旧版本且没让路：不干等，直接提示
        gaveUp = true;
        reject(new Error("本机音频库被另一个打开的训练台标签页占用——请关闭或刷新那个标签页再试"));
      };
    });
  }
  function idbStore(db, name, mode) { return db.transaction(name, mode).objectStore(name); }
  // 按扩展名推断音频类型：m4a/aac 若标成 audio/mpeg，Safari 等浏览器会拒绝播放
  var MIME = { mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "video/mp4", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac", flac: "audio/flac" };
  function mimeFor(name) {
    var m = /\.([a-z0-9]+)$/i.exec(name || "");
    return (m && MIME[m[1].toLowerCase()]) || "audio/mpeg";
  }
  function libMeta(rec) { return { id: rec.id, name: rec.name, size: rec.size, type: rec.type, added: rec.added }; }
  function libSave(file) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(["clips", "meta"], "readwrite");
        var rec = {
          id: file.name + " · " + file.size,
          name: file.name,
          size: file.size,
          type: file.type || mimeFor(file.name),
          added: Date.now(),
          blob: file,
        };
        tx.objectStore("clips").put(rec);
        tx.objectStore("meta").put(libMeta(rec));
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
        tx.onabort = function () { db.close(); reject(tx.error || new Error("写入被中止（可能是浏览器存储空间不足）")); };
      });
    });
  }
  function libAll() {
    // 只返回元数据（不含音频本体）
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = idbStore(db, "meta", "readonly").getAll();
        req.onsuccess = function () { db.close(); resolve(req.result || []); };
        req.onerror = function () { db.close(); reject(req.error); };
      });
    });
  }
  function libGet(id) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = idbStore(db, "clips", "readonly").get(id);
        req.onsuccess = function () { db.close(); resolve(req.result || null); };
        req.onerror = function () { db.close(); reject(req.error); };
      });
    });
  }
  function libDelete(id) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(["clips", "meta"], "readwrite");
        tx.objectStore("clips").delete(id);
        tx.objectStore("meta").delete(id);
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
        tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }
  function fmtSize(bytes) {
    return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  // 本地日期（不用 toISOString：那是 UTC，北京时间 0–8 点会显示成前一天）
  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function todayKey() { return dayKey(Date.now()); }

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }
  function writeJSON(key, val) { localStorage.setItem(key, JSON.stringify(val)); }

  /* ---------- 数据导出（全部 sia-* 键 + 当前会话） ---------- */
  var exportBtn = $("#btn-export");
  if (exportBtn) {
    exportBtn.addEventListener("click", function () {
      var payload = { exported: new Date().toISOString(), site: "sia-spring2027", data: {} };
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf("sia-") === 0) {
          try { payload.data[k] = JSON.parse(localStorage.getItem(k)); } catch (e) { payload.data[k] = localStorage.getItem(k); }
        }
      }
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "sia-练习数据-" + todayKey() + ".json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    });
  }

  /* ================= ① 听写工作台 ================= */
  var audio = $("#audio");
  if (audio) {
    var lines = [];          // { text, status: null|'ok'|'close'|'miss' }
    var idx = 0;
    var loopOn = false;
    var ptA = null, ptB = null;
    var sessionId = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    var SESSION_KEY = "sia-dictation-session";

    function loadFile(file) {
      if (!file) return;
      if (audio.src) URL.revokeObjectURL(audio.src);
      audio.src = URL.createObjectURL(file);
      $("#file-hint").textContent = "🎵 " + file.name;
      $("#bench-body").style.display = "";
      hooks.dictFile = file;
      hooks.dictLoad = loadFile;
      $("#save-dict").style.display = "";
      $("#save-dict").textContent = "💾 存入本机音频库";
    }
    $("#save-dict").addEventListener("click", function () {
      if (!hooks.dictFile) return;
      var btn = this;
      libSave(hooks.dictFile).then(function () {
        btn.textContent = "✅ 已存入本机库";
        if (hooks.libRender) hooks.libRender();
      }).catch(function (e) {
        alert("存入失败（可能是空间不足或隐私模式）：" + e);
      });
    });
    $("#audio-file").addEventListener("change", function (e) { loadFile(e.target.files[0]); });
    hooks.dictLoad = loadFile;   // 供本机音频库直接载入
    var drop = $("#drop-zone");
    drop.addEventListener("click", function () { $("#audio-file").click(); });
    ["dragover", "dragenter"].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.style.borderColor = "var(--accent)"; });
    });
    drop.addEventListener("dragleave", function () { drop.style.borderColor = ""; });
    drop.addEventListener("drop", function (e) {
      e.preventDefault(); drop.style.borderColor = "";
      loadFile(e.dataTransfer.files[0]);
    });

    /* ----- 会话持久化：进度刷新不丢 ----- */
    function saveSession() {
      try {
        writeJSON(SESSION_KEY, {
          sessionId: sessionId,
          idx: idx,
          lines: lines.map(function (l) { return { text: l.text, status: l.status }; }),
        });
      } catch (e) {}
    }
    (function restoreSession() {
      var saved = readJSON(SESSION_KEY, null);
      if (saved && saved.lines && saved.lines.length) {
        lines = saved.lines;
        idx = saved.idx || 0;
        sessionId = saved.sessionId || sessionId;
        $("#bench-body").style.display = "";
        $("#file-hint").textContent = "已恢复上次听写进度（" + lines.length + " 句）——音频不会自动恢复，请重新拖入同一段音频继续。";
        renderList();
        showCurrent();
      }
    })();

    $("#load-text").addEventListener("click", function () {
      var raw = $("#transcript").value;
      var next = raw.split("\n").map(function (s) { return s.trim(); })
        .filter(function (s) { return s.length > 0; })
        .map(function (s) { return { text: s, status: null }; });
      if (!next.length) { alert("请先粘贴原文，每行一句。"); return; }
      lines = next;
      idx = 0;
      sessionId = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      saveSession();
      renderList();
      showCurrent();
      $("#bench-body").style.display = "";
    });

    $("#speed").addEventListener("change", function () { audio.playbackRate = parseFloat(this.value); });

    function fmt(t) {
      if (t == null) return "--.-";
      return t.toFixed(1) + "s";
    }
    $("#btn-a").addEventListener("click", function () { ptA = audio.currentTime; refreshAB(); });
    $("#btn-b").addEventListener("click", function () { ptB = audio.currentTime; refreshAB(); });
    $("#btn-clear-ab").addEventListener("click", function () { ptA = ptB = null; refreshAB(); });
    function refreshAB() {
      $("#mark-a").textContent = "A: " + fmt(ptA);
      $("#mark-b").textContent = "B: " + fmt(ptB);
    }
    $("#btn-loop").addEventListener("click", function () {
      loopOn = !loopOn;
      this.classList.toggle("primary", loopOn);
      this.textContent = loopOn ? "🔁 循环开" : "🔁 循环关";
    });
    audio.addEventListener("timeupdate", function () {
      if (loopOn && ptA != null && ptB != null && ptB > ptA && audio.currentTime >= ptB) {
        audio.currentTime = ptA;
      }
    });

    function renderList() {
      var box = $("#line-list");
      box.textContent = "";
      lines.forEach(function (l, i) {
        var icon = l.status === "ok" ? "✅" : l.status === "close" ? "🟡" : l.status === "miss" ? "❌" : "·";
        var div = document.createElement("div");
        div.className = "line" + (i === idx ? " current" : "");
        div.textContent = icon + " " + (i + 1) + ". " + (l.status ? l.text : "……");
        if (i === idx) div.style.fontWeight = "700";
        div.addEventListener("click", function () { idx = i; showCurrent(); });
        box.appendChild(div);
      });
      refreshProgress();
    }

    function refreshProgress() {
      var done = lines.filter(function (l) { return l.status; }).length;
      var ok = lines.filter(function (l) { return l.status === "ok"; }).length;
      var close = lines.filter(function (l) { return l.status === "close"; }).length;
      $("#progress").textContent = done + " / " + lines.length + " 句";
      $("#acc").textContent = done ? Math.round((ok + close * 0.5) / done * 100) + "%" : "--";
    }

    function showCurrent() {
      var cur = lines[idx];
      $("#idx-label").textContent = "第 " + (idx + 1) + " / " + lines.length + " 句";
      $("#answer-input").value = "";
      var box = $("#answer-box");
      box.textContent = "";
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "听完后点「对答案」查看原文";
      box.appendChild(empty);
      $("#mark-btns").style.display = "none";
      renderList();
      $("#answer-input").focus();
    }

    function reveal() {
      var cur = lines[idx];
      var box = $("#answer-box");
      box.textContent = "";
      var ans = document.createElement("div");
      ans.className = "answer";
      ans.textContent = cur.text;   // 用户粘贴的原文：只经 textContent 进 DOM，杜绝注入
      box.appendChild(ans);
      $("#mark-btns").style.display = "";
    }
    $("#btn-reveal").addEventListener("click", reveal);
    $("#btn-replay").addEventListener("click", function () {
      if (ptA != null) audio.currentTime = ptA;
      else audio.currentTime = Math.max(0, audio.currentTime - 5);
      audio.play();
    });
    $("#answer-input").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); reveal(); }
    });
    $("#answer-box").addEventListener("click", function (e) {
      if (e.target.closest(".answer")) reveal();
    });

    /* ----- 句级记录：键 = 会话:句号，重评覆盖，不重复累计 ----- */
    function saveMark(lineIdx, status) {
      var store = readJSON("sia-dictation", {});
      var day = store[todayKey()] || {};
      if (!day.marks) day.marks = {};
      day.marks[sessionId + ":" + lineIdx] = status;
      store[todayKey()] = day;
      writeJSON("sia-dictation", store);
      renderHist();
    }

    function mark(status) {
      if (!lines.length) return;
      lines[idx].status = status;
      saveMark(idx, status);
      saveSession();
      if (idx < lines.length - 1) { idx++; }
      showCurrent();
    }
    $("#m-ok").addEventListener("click", function () { mark("ok"); });
    $("#m-close").addEventListener("click", function () { mark("close"); });
    $("#m-miss").addEventListener("click", function () { mark("miss"); });
    $("#btn-prev").addEventListener("click", function () { if (idx > 0) { idx--; saveSession(); showCurrent(); } });
    $("#btn-next").addEventListener("click", function () { if (idx < lines.length - 1) { idx++; saveSession(); showCurrent(); } });

    function renderHist() {
      var store = readJSON("sia-dictation", {});
      var days = Object.keys(store).sort().slice(-7).reverse();
      var row = $("#hist");
      row.textContent = "";
      days.forEach(function (d) {
        var agg = (SIA.dayAgg || function (s) { return s; })(store[d]);
        var total = agg.ok + agg.close + agg.miss;
        var acc = total ? Math.round((agg.ok + agg.close * 0.5) / total * 100) : 0;
        var cell = document.createElement("div");
        cell.className = "stat";
        var b = document.createElement("b");
        b.textContent = acc + "%";
        var span = document.createElement("span");
        span.textContent = d.slice(5) + " · " + total + " 句";
        cell.appendChild(b);
        cell.appendChild(span);
        row.appendChild(cell);
      });
      if (!days.length) {
        var p = document.createElement("p");
        p.className = "small";
        p.textContent = "完成第一句听写后，这里会出现最近 7 天的正确率。";
        row.appendChild(p);
      }
    }
    renderHist();

    document.addEventListener("keydown", function (e) {
      if (e.target.matches("textarea,input,select")) return;
      if (e.key === " " && audio.src) { e.preventDefault(); audio.paused ? audio.play() : audio.pause(); }
      if (e.altKey && e.key.toLowerCase() === "q") { e.preventDefault(); $("#btn-a").click(); }
      if (e.altKey && e.key.toLowerCase() === "w") { e.preventDefault(); $("#btn-b").click(); }
    });
  }

  /* ================= ② 口译段落台 ================= */
  var oralAudio = $("#oral-audio");
  if (oralAudio) {
    var oA = null, oB = null;
    var playCount = 0;
    var segments = [];       // { status: null|'pass'|'fail', note: "" }
    var recorder = null, chunks = [];
    var oralSessionId = "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    var ORAL_SESSION_KEY = "sia-oral-session";

    function oSaveSession() {
      try {
        writeJSON(ORAL_SESSION_KEY, {
          sessionId: oralSessionId,
          segments: segments,
        });
      } catch (e) {}
    }

    function renderSegs() {
      var box = $("#oline-list");
      if (!segments.length) {
        box.textContent = "载入音频后，每播放一遍计为一段。";
      } else {
        box.textContent = "";
        segments.forEach(function (s, i) {
          var div = document.createElement("div");
          var icon = s.status === "pass" ? "✅" : s.status === "fail" ? "❌" : "⏳";
          div.textContent = icon + " 第 " + (i + 1) + " 遍" + (s.note ? " · " + s.note : "");
          if (i === segments.length - 1) { div.style.fontWeight = "700"; div.style.color = "var(--ink)"; }
          box.appendChild(div);
        });
      }
      var pass = segments.filter(function (s) { return s.status === "pass"; }).length;
      var fail = segments.filter(function (s) { return s.status === "fail"; }).length;
      var done = pass + fail;
      $("#opass").textContent = pass;
      $("#ofail").textContent = fail;
      $("#oratio").textContent = done ? Math.round(pass / done * 100) + "%" : "--";
    }

    // 会话恢复（进度刷新不丢段落与笔记）
    (function oRestore() {
      var saved = readJSON(ORAL_SESSION_KEY, null);
      if (saved && saved.segments && saved.segments.length) {
        segments = saved.segments;
        oralSessionId = saved.sessionId || oralSessionId;
        playCount = segments.length;
        $("#oplay-count").textContent = playCount;
        $("#oral-body").style.display = "";
        $("#oral-empty").style.display = "none";
        $("#oral-hint").textContent = "已恢复上次口译练习（" + segments.length + " 段）——音频不会自动恢复，请重新拖入同一段音频。";
        renderSegs();
      }
    })();

    function oLoad(file) {
      if (!file) return;
      if (oralAudio.src) URL.revokeObjectURL(oralAudio.src);
      oralAudio.src = URL.createObjectURL(file);
      $("#oral-hint").textContent = "🎵 " + file.name;
      $("#oral-body").style.display = "";
      $("#oral-empty").style.display = "none";
      segments = [];
      playCount = 0;
      $("#oplay-count").textContent = "0";
      oralSessionId = "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      oSaveSession();
      renderSegs();
      hooks.oralFile = file;
      hooks.oralLoad = oLoad;
      $("#save-oral").style.display = "";
      $("#save-oral").textContent = "💾 存入本机音频库";
    }
    $("#save-oral").addEventListener("click", function () {
      if (!hooks.oralFile) return;
      var btn = this;
      libSave(hooks.oralFile).then(function () {
        btn.textContent = "✅ 已存入本机库";
        if (hooks.libRender) hooks.libRender();
      }).catch(function (e) {
        alert("存入失败（可能是空间不足或隐私模式）：" + e);
      });
    });
    $("#oral-file").addEventListener("change", function (e) { oLoad(e.target.files[0]); });
    hooks.oralLoad = oLoad;      // 供本机音频库直接载入
    var odrop = $("#oral-drop");
    odrop.addEventListener("click", function () { $("#oral-file").click(); });
    ["dragover", "dragenter"].forEach(function (ev) {
      odrop.addEventListener(ev, function (e) { e.preventDefault(); odrop.style.borderColor = "var(--accent)"; });
    });
    odrop.addEventListener("dragleave", function () { odrop.style.borderColor = ""; });
    odrop.addEventListener("drop", function (e) {
      e.preventDefault(); odrop.style.borderColor = "";
      oLoad(e.dataTransfer.files[0]);
    });

    $("#ospeed").addEventListener("change", function () { oralAudio.playbackRate = parseFloat(this.value); });

    $("#obtn-a").addEventListener("click", function () { oA = oralAudio.currentTime; });
    $("#obtn-b").addEventListener("click", function () { oB = oralAudio.currentTime; });
    $("#obtn-clear").addEventListener("click", function () { oA = oB = null; });

    // 模拟考场：从起点（或 A 点）放到终点（或 B 点）自动停，播放一次计一段
    $("#obtn-once").addEventListener("click", function () {
      if (!oralAudio.src) { alert("请先载入音频。"); return; }
      if (oA != null) oralAudio.currentTime = oA;
      playCount++;
      $("#oplay-count").textContent = playCount;
      segments.push({ status: null, note: "" });
      $("#onote").value = "";
      oSaveSession();
      renderSegs();
      oralAudio.play();
    });
    oralAudio.addEventListener("timeupdate", function () {
      var end = oB != null ? oB : oralAudio.duration;
      if (!oralAudio.paused && end && oralAudio.currentTime >= end) {
        oralAudio.pause();
        $("#onote").focus();
      }
    });

    // 录音（本地 Blob，不上传；提供下载）
    $("#obtn-rec").addEventListener("click", function () {
      if (recorder && recorder.state === "recording") {
        recorder.stop();
        return;
      }
      if (!navigator.mediaDevices || !window.MediaRecorder) {
        alert("当前浏览器不支持录音，请用 Chrome / Edge / Safari 最新版。");
        return;
      }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        chunks = [];
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = function (e) { if (e.data.size) chunks.push(e.data); };
        recorder.onstop = function () {
          stream.getTracks().forEach(function (t) { t.stop(); });
          var mime = recorder.mimeType || "audio/webm";
          var blob = new Blob(chunks, { type: mime });
          var url = URL.createObjectURL(blob);
          var box = $("#orec-playback");
          box.textContent = "";
          var hint = document.createElement("p");
          hint.className = "small";
          hint.style.margin = "6px 0 4px";
          hint.textContent = "🎙 你的口译录音（先回放原音，再听自己这段）：";
          var player = document.createElement("audio");
          player.controls = true;
          player.style.width = "100%";
          player.src = url;
          var dl = document.createElement("a");
          dl.href = url;
          dl.download = "口译录音-" + todayKey() + "-" + String(segments.length).padStart(2, "0") +
            (mime.indexOf("mp4") >= 0 ? ".m4a" : ".webm");
          dl.textContent = "⬇️ 下载本段录音";
          dl.style.display = "inline-block";
          dl.style.marginTop = "6px";
          box.appendChild(hint);
          box.appendChild(player);
          box.appendChild(dl);
          $("#obtn-rec").textContent = "🎙 开始录音";
          $("#orec-hint").textContent = "已生成录音，仅存在本机，可下载备份";
        };
        recorder.start();
        $("#obtn-rec").textContent = "⏹ 停止录音";
        $("#orec-hint").textContent = "● 录音中——译完点停止";
      }).catch(function () {
        $("#orec-hint").textContent = "无法访问麦克风，请检查浏览器权限";
      });
    });

    /* ----- 段级记录：键 = 会话:段号，重评覆盖，不重复累计 ----- */
    function saveSegMark(segIdx, status) {
      var store = readJSON("sia-oral", {});
      var day = store[todayKey()] || {};
      if (!day.marks) day.marks = {};
      day.marks[oralSessionId + ":" + segIdx] = status;
      store[todayKey()] = day;
      writeJSON("sia-oral", store);
    }

    function markSeg(status) {
      if (!segments.length) { alert("先播放一遍再标记。"); return; }
      var i = segments.length - 1;
      segments[i].status = status;
      segments[i].note = $("#onote").value.trim();
      saveSegMark(i, status);
      oSaveSession();
      renderSegs();
    }
    $("#omark-pass").addEventListener("click", function () { markSeg("pass"); });
    $("#omark-fail").addEventListener("click", function () { markSeg("fail"); });
    $("#onext").addEventListener("click", function () { $("#obtn-once").click(); });
  }

  /* ================= ③ 私有源（GitHub 私有仓库 → 本机音频库 / 私有资料清单） ================= */
  if ($("#source-pull")) {
    var CFG_KEY = "sia-audio-source";
    var DOCS_KEY = "sia-private-docs";
    var cfg = readJSON(CFG_KEY, {});
    var srcRepo = $("#source-repo"), srcToken = $("#source-token"), srcStatus = $("#source-status");
    if (cfg.repo) srcRepo.value = cfg.repo;
    if (cfg.token) srcToken.value = cfg.token;

    var AUDIO_RE = /\.(mp3|m4a|wav|ogg|aac|flac)$/i;
    function fileName(path) { return path.split("/").pop(); }
    function safeName(name) { return (name || "file").replace(/[\\/:*?"<>|]/g, "_"); }

    function ghJson(url, token) {
      return fetch(url, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
      }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status + "——检查仓库名、token 与仓库 Private 状态");
        return r.json();
      });
    }
    var PART_RE = /^(.*)\.part(\d{2,3})$/;
    function typeFor(path) { return AUDIO_RE.test(path) ? mimeFor(path) : "application/octet-stream"; }
    function b64ToBytes(b64) {
      var bin = atob((b64 || "").replace(/\s/g, ""));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    function ghBlobRaw(repo, sha, token) {
      // 取原始二进制（比 base64 少 1/4 流量）；若服务端仍返回 JSON 则回退 base64 解码
      return fetch("https://api.github.com/repos/" + repo + "/git/blobs/" + sha, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github.raw+json" },
      }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        var isJson = /json/i.test(r.headers.get("content-type") || "");
        return r.blob().then(function (b) { return isJson ? b.text() : b; });
      }).then(function (res) {
        if (typeof res !== "string") return res;
        return new Blob([b64ToBytes(JSON.parse(res).content)]);
      });
    }
    function retry(fn, times) {
      return fn().catch(function (e) {
        if (times <= 0) throw e;
        return new Promise(function (r) { setTimeout(r, 1500); }).then(function () { return retry(fn, times - 1); });
      });
    }
    /* 取一个逻辑文件：逐片下载后拼接。
       仓库里超过 16 MB 的文件是切片存放的（xxx.part01、.part02…）：浏览器经 api.github.com 取大响应时
       HTTP/2 流约 60 秒会被掐断，按片取每片十几秒就完成，单片失败也只需重传那一小片。 */
    function ghFile(repo, f, token, onPart) {
      var blobs = [];
      var chain = Promise.resolve();
      f.parts.forEach(function (p, i) {
        chain = chain.then(function () {
          return retry(function () { return ghBlobRaw(repo, p.sha, token); }, 2).then(function (b) {
            if (b.size !== p.size) throw new Error("第 " + (i + 1) + " 片大小不符（" + b.size + "≠" + p.size + "）");
            blobs.push(b);
            if (onPart) onPart(i + 1, f.parts.length);
          });
        });
      });
      return chain.then(function () {
        var blob = new Blob(blobs, { type: typeFor(f.path) });
        if (blob.size !== f.size) throw new Error("总大小不符（" + blob.size + "≠" + f.size + "）");
        return blob;
      });
    }
    /* 把 git/trees 的条目整理成逻辑文件：分片合并回原文件，序列不完整（上传到一半）的跳过 */
    function collectFiles(blobs) {
      var singles = [], groups = {};
      blobs.forEach(function (t) {
        var m = PART_RE.exec(t.path);
        if (!m) { singles.push(t); return; }
        (groups[m[1]] = groups[m[1]] || {})[parseInt(m[2], 10)] = { sha: t.sha, size: t.size };
      });
      var joined = {};
      var files = [];
      Object.keys(groups).forEach(function (base) {
        var g = groups[base], parts = [], n = 1;
        while (g[n]) { parts.push(g[n]); n++; }
        if (Object.keys(g).length !== n - 1) { console.warn("分片不完整，已跳过:", base); return; }
        joined[base] = true;
        files.push({
          path: base, parts: parts,
          size: parts.reduce(function (s, p) { return s + p.size; }, 0),
        });
      });
      singles.forEach(function (t) {
        if (joined[t.path]) return;    // 同一路径既有整体旧文件又有完整分片时，以分片为准
        files.push({ path: t.path, size: t.size, parts: [{ sha: t.sha, size: t.size }] });
      });
      return files;
    }
    function saveCfg() {
      writeJSON(CFG_KEY, { repo: srcRepo.value.trim(), token: srcToken.value.trim() });
    }

    /* ----- 私有资料清单（PDF 等）：只列清单、按需下载，不占用本机音频库 ----- */
    function renderDocs() {
      var box = $("#docs-list"), status = $("#docs-status");
      if (!box || !status) return;
      var data = readJSON(DOCS_KEY, null);
      var items = (data && data.items) || [];
      box.textContent = "";
      status.textContent = items.length
        ? (data.repo || "") + " · " + items.length + " 份 · 清单更新于 " + (data.updated || "")
        : "尚未同步——点上方「同步到本机音频库」后，这里会列出仓库里的 PDF 等资料";
      items.slice().sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; }).forEach(function (f) {
        var row = document.createElement("div");
        row.className = "lib-row";
        var name = document.createElement("span");
        name.className = "lib-name";
        name.textContent = f.path;
        name.title = f.path;
        var meta = document.createElement("span");
        meta.className = "lib-meta";
        meta.textContent = fmtSize(f.size);
        var btn = document.createElement("button");
        btn.textContent = "⬇ 下载";
        btn.addEventListener("click", function () { downloadDoc(f, btn); });
        row.appendChild(name);
        row.appendChild(meta);
        row.appendChild(btn);
        box.appendChild(row);
      });
    }
    function downloadDoc(f, btn) {
      var repo = srcRepo.value.trim(), token = srcToken.value.trim();
      if (!repo || !token) { alert("请先在上方填写仓库名与 token。"); return; }
      var old = btn.textContent;
      btn.disabled = true;
      btn.textContent = "下载中…";
      $("#docs-status").textContent = "正在下载 " + f.path + " …";
      ghFile(repo, f, token, function (i, n) {
        if (n > 1) $("#docs-status").textContent = "正在下载 " + f.path + "（第 " + i + "/" + n + " 片）…";
      }).then(function (blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = safeName(fileName(f.path));
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
        $("#docs-status").textContent = "✅ 已下载 " + f.path;
      }).catch(function (e) {
        $("#docs-status").textContent = "❌ 下载失败：" + (e && e.message ? e.message : e);
      }).then(function () {
        btn.disabled = false;
        btn.textContent = old;
      });
    }
    renderDocs();

    $("#source-pull").addEventListener("click", function () {
      var repo = srcRepo.value.trim(), token = srcToken.value.trim();
      if (!repo || !token) { alert("请先填写仓库名与 token（fine-grained、只读该仓库即可）。"); return; }
      saveCfg();
      srcStatus.textContent = "拉取清单中…";
      // git/trees 一次拿全部 blob（path+sha+size），无需 manifest、无 contents 缓存问题
      ghJson("https://api.github.com/repos/" + repo + "/git/trees/main?recursive=1", token)
        .then(function (j) {
          var blobs = (j.tree || []).filter(function (t) {
            return t.type === "blob" && typeof t.size === "number" && t.path !== "manifest.json";
          });
          var all = collectFiles(blobs);
          var files = all.filter(function (f) { return AUDIO_RE.test(f.path); });
          var docs = all.filter(function (f) { return !AUDIO_RE.test(f.path); });
          writeJSON(DOCS_KEY, { repo: repo, updated: todayKey(), items: docs });
          renderDocs();
          return libAll().then(function (rows) {
            var have = {};
            rows.forEach(function (r) { have[r.id] = true; });
            var todo = files.filter(function (f) {
              return !(fileName(f.path) + " · " + f.size in have);
            });
            var done = 0, failed = 0;
            var docNote = docs.length ? "；另有 " + docs.length + " 份资料见下方清单" : "";
            srcStatus.textContent = "待同步 " + todo.length + " / 共 " + files.length + " 个音频";
            if (!todo.length) { srcStatus.textContent = "✅ 本机库已是最新（" + files.length + " 个音频）" + docNote; return null; }
            var chain = Promise.resolve();
            todo.forEach(function (f) {
              chain = chain.then(function () {
                return ghFile(repo, f, token, function (i, n) {
                  if (n > 1) srcStatus.textContent = "同步 " + fileName(f.path) + "（第 " + i + "/" + n + " 片）";
                }).then(function (blob) {
                  return libSave(new File([blob], fileName(f.path), { type: mimeFor(f.path) }));
                }).then(function () {
                  done++;
                  srcStatus.textContent = "同步中 " + done + "/" + todo.length + (failed ? "（失败 " + failed + "）" : "");
                  if (hooks.libRender) hooks.libRender();
                }).catch(function (e) {
                  failed++;
                  srcStatus.textContent = "同步中 " + done + "/" + todo.length + "（失败 " + failed + "）";
                  console.warn("同步失败:", f.path, e);
                });
              });
            });
            return chain.then(function () {
              srcStatus.textContent = failed
                ? "⚠️ 完成，" + done + " 成功 / " + failed + " 失败——点「↻ 刷新列表」查看"
                : "✅ 全部同步完成：" + done + " 个音频已进入本机音频库" + docNote;
              if (hooks.libRender) hooks.libRender();
            });
          });
        })
        .catch(function (e) {
          srcStatus.textContent = "❌ " + (e && e.message ? e.message : e);
        });
    });
  }

  /* ================= ④ 本机音频库管理 ================= */
  if ($("#lib-list")) {
    var libFilter = $("#lib-filter");
    function libRender() {
      libAll().then(function (rows) {
        var box = $("#lib-list");
        box.textContent = "";
        var raw = libFilter ? libFilter.value.trim() : "";
        var q = raw.toLowerCase();
        var total = rows.length;
        if (q) {
          rows = rows.filter(function (r) { return String(r.name || "").toLowerCase().indexOf(q) !== -1; });
        }
        if (!rows.length) {
          var empty = document.createElement("p");
          empty.className = "small";
          empty.textContent = q
            ? "没有名称含「" + raw + "」的音频（本机库共 " + total + " 个）。"
            : "还没有保存的音频——把音频拖入上方任一工作台后点「💾 存入本机音频库」，或用「☁️ 私有源」同步。";
          box.appendChild(empty);
          return;
        }
        rows.sort(function (a, b) { return String(a.name || "").localeCompare(String(b.name || ""), "zh", { numeric: true }); });
        var count = document.createElement("p");
        count.className = "small";
        count.textContent = q ? "符合「" + raw + "」的 " + rows.length + " 个（共 " + total + " 个）" : "共 " + rows.length + " 个音频";
        box.appendChild(count);
        rows.forEach(function (rec) {
          var row = document.createElement("div");
          row.className = "lib-row";
          var name = document.createElement("span");
          name.className = "lib-name";
          name.textContent = rec.name;
          var meta = document.createElement("span");
          meta.className = "lib-meta";
          meta.textContent = fmtSize(rec.size || 0) + " · " + dayKey(rec.added || Date.now());
          var bDict = document.createElement("button");
          bDict.textContent = "→ 听写台";
          bDict.addEventListener("click", function () { libLoad(rec.id, "dict"); });
          var bOral = document.createElement("button");
          bOral.textContent = "→ 口译台";
          bOral.addEventListener("click", function () { libLoad(rec.id, "oral"); });
          var bDel = document.createElement("button");
          bDel.className = "danger";
          bDel.textContent = "删除";
          bDel.addEventListener("click", function () {
            if (!confirm("从本机音频库删除「" + rec.name + "」？")) return;
            libDelete(rec.id).then(libRender);
          });
          row.appendChild(name);
          row.appendChild(meta);
          row.appendChild(bDict);
          row.appendChild(bOral);
          row.appendChild(bDel);
          box.appendChild(row);
        });
      }).catch(function (e) {
        var box = $("#lib-list");
        box.textContent = "";
        var warn = document.createElement("p");
        warn.className = "small";
        warn.textContent = "读取本机音频库失败：" + (e && e.message ? e.message : e);
        box.appendChild(warn);
      });
    }
    hooks.libRender = libRender;
    libRender();

    function libLoad(id, target) {
      libGet(id).then(function (rec) {
        if (!rec || !rec.blob) { alert("记录不存在，请刷新列表。"); return; }
        var file = new File([rec.blob], rec.name, { type: rec.type });
        if (target === "dict" && hooks.dictLoad) {
          hooks.dictLoad(file);
          document.getElementById("dictation").scrollIntoView({ behavior: "smooth" });
        }
        if (target === "oral" && hooks.oralLoad) {
          hooks.oralLoad(file);
          document.getElementById("oral").scrollIntoView({ behavior: "smooth" });
        }
      });
    }
    $("#lib-refresh").addEventListener("click", libRender);
    if (libFilter) libFilter.addEventListener("input", libRender);
  }
})();
