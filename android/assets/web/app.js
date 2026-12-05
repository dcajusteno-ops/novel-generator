(function () {
  "use strict";

  var SETTINGS_KEY = "novel-reader-phone-settings:v1";
  var THEMES = {
    night: { bg: "#100d16", ink: "#e8e3f2", muted: "#9c93b8" },
    paper: { bg: "#f7f5f1", ink: "#2a2433", muted: "#6e6780" },
    sepia: { bg: "#ede2cc", ink: "#3a2e1e", muted: "#7a6a4c" },
    green: { bg: "#16211a", ink: "#dce8da", muted: "#8aa08c" }
  };

  var state = {
    book: null,
    chapters: [],
    chapterIdx: 0,
    editing: false,
    dirty: false,
    settings: loadSettings(),
    books: [],
    lastRead: null,
    page: 0,
    pages: 1
  };

  function $(id) {
    return document.getElementById(id);
  }

  // ------------------------------------------------------------ 设置

  function loadSettings() {
    var defaults = { theme: "night", fontSize: 19, line: 1.95, width: 34, font: "prose", mode: "scroll" };
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return defaults;
      var saved = JSON.parse(raw);
      for (var k in defaults) {
        if (saved && typeof saved[k] !== "undefined") defaults[k] = saved[k];
      }
    } catch (e) {
      // 用默认值
    }
    return defaults;
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    } catch (e) {
      // 存不上就只影响本次
    }
  }

  function applySettings() {
    var s = state.settings;
    // 主题是全局的：整套 App（顶栏、书架、抽屉、提示）都跟着换色
    document.documentElement.setAttribute("data-theme", s.theme);
    var theme = THEMES[s.theme] || THEMES.night;
    var scroll = $("reader-scroll");
    scroll.style.setProperty("--theme-bg", theme.bg);
    scroll.style.setProperty("--theme-ink", theme.ink);
    scroll.style.setProperty("--theme-muted", theme.muted);
    scroll.style.setProperty("--theme-font-size", s.fontSize + "px");
    scroll.style.setProperty("--theme-line", s.line);
    scroll.style.setProperty("--theme-width", s.width + "em");
    scroll.style.setProperty("--theme-font", s.font === "ui"
      ? '"Noto Sans SC", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
      : '"Noto Serif SC", "Songti SC", "SimSun", serif');

    $("val-fontSize").textContent = s.fontSize;
    $("val-line").textContent = Number(s.line).toFixed(2);
    $("val-width").textContent = s.width;

    var i;
    var swatches = $("theme-list").getElementsByTagName("button");
    for (i = 0; i < swatches.length; i++) {
      swatches[i].className = "swatch sw-" + swatches[i].getAttribute("data-theme") +
        (swatches[i].getAttribute("data-theme") === s.theme ? " active" : "");
    }
    var fontBtns = document.getElementsByClassName("font-btn");
    for (i = 0; i < fontBtns.length; i++) {
      fontBtns[i].className = "font-btn" + (fontBtns[i].getAttribute("data-font") === s.font ? " active" : "");
    }
    var modeBtns = $("mode-list").getElementsByTagName("button");
    for (i = 0; i < modeBtns.length; i++) {
      modeBtns[i].className = "choice-btn" + (modeBtns[i].getAttribute("data-mode") === s.mode ? " active" : "");
    }
    applyMode(false);
  }

  /** 翻页 / 滑动两种排版方式切换（applySettings 也会走到这里） */
  function applyMode(reLayout) {
    var scroll = $("reader-scroll");
    var paged = state.settings.mode === "page";
    if (paged) scroll.className = "reader-scroll paged";
    else scroll.className = "reader-scroll";
    if (!paged) {
      $("reader-body").style.transform = "";
      $("reader-body").style.columnWidth = "";
      $("reader-body").style.height = "";
      state.page = 0;
      updatePos();
      return;
    }
    if (reLayout !== false) {
      $("reader-scroll").scrollTop = 0;
      layoutPages(true);
    }
  }

  /** 翻页式排版：按可视宽度算栏宽，整块横移 */
  function layoutPages(keepPage) {
    if (state.settings.mode !== "page") return;
    var scroll = $("reader-scroll");
    var body = $("reader-body");
    if (body.hidden || !body.children.length || !scroll.clientWidth) return;
    var pad = 56; // 左右 padding 28 * 2
    var gap = 56; // 栏间距与左右 padding 相等，平移一整栏后上一栏刚好完全移出
    // 栏高对齐到整行，避免最后一行被页脚切掉半截
    var lh = parseFloat(window.getComputedStyle(body).lineHeight) || state.settings.fontSize * state.settings.lineHeight;
    var usable = Math.max(lh * 8, scroll.clientHeight - 20);
    body.style.height = Math.floor(usable / lh) * lh + "px";
    var columnWidth = Math.max(200, scroll.clientWidth - pad);
    body.style.columnWidth = columnWidth + "px";
    body.style.columnGap = gap + "px";
    var step = columnWidth + gap;
    var total = body.scrollWidth;
    var pages = Math.max(1, Math.ceil(Math.max(0, total - pad) / step));
    state.pages = pages;
    if (!keepPage) state.page = 0;
    state.page = Math.max(0, Math.min(state.page, pages - 1));
    body.style.transform = "translateX(" + (-state.page * step) + "px)";
    updatePos();
  }

  function updatePos() {
    var i = indexOfChapter(state.chapterIdx);
    if (state.settings.mode === "page") {
      $("reader-pos").textContent = (state.page + 1) + "/" + state.pages + " 页";
    } else {
      $("reader-pos").textContent = (i + 1) + "/" + state.chapters.length;
    }
  }

  // ------------------------------------------------------------ 网络

  function api(method, path, body, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, path, true);
    xhr.setRequestHeader("Accept", "application/json");
    if (typeof body !== "undefined") xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var json = null;
      try {
        json = JSON.parse(xhr.responseText);
      } catch (e) {
        json = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && json && json.ok) {
        cb(null, json.data);
        return;
      }
      var msg = (json && json.error && json.error.message) || ("请求失败（HTTP " + xhr.status + "）");
      cb(new Error(msg));
    };
    xhr.send(typeof body === "undefined" ? null : JSON.stringify(body));
  }

  // ------------------------------------------------------------ 通用 UI

  var toastTimer = 0;
  function toast(message, isError) {
    var el = $("toast");
    el.textContent = message;
    el.className = "toast" + (isError ? " error" : "");
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.hidden = true;
    }, isError ? 3600 : 2000);
  }

  function show(view) {
    var names = ["view-shelf", "view-reader", "view-transfer"];
    for (var i = 0; i < names.length; i++) {
      $(names[i]).hidden = names[i] !== view;
    }
    closeDrawers();
  }

  function closeDrawers() {
    $("toc-drawer").hidden = true;
    $("aa-drawer").hidden = true;
    $("scrim").hidden = true;
  }

  function openDrawer(which) {
    closeDrawers();
    $(which === "toc" ? "toc-drawer" : "aa-drawer").hidden = false;
    $("scrim").hidden = false;
  }

  function fmtTime(ms) {
    if (!ms) return "";
    var d = new Date(ms);
    function p(n) {
      return n < 10 ? "0" + n : "" + n;
    }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  // ------------------------------------------------------------ 书架

  function refreshShelf() {
    api("GET", "/api/books", undefined, function (err, list) {
      if (err) {
        toast(err.message, true);
        return;
      }
      state.books = list || [];
      renderShelf();
    });
  }

  function renderShelf() {
    var box = $("shelf");
    box.innerHTML = "";
    if (!state.books.length) {
      $("shelf-empty").hidden = false;
      return;
    }
    $("shelf-empty").hidden = true;
    for (var i = 0; i < state.books.length; i++) {
      (function (item) {
        var card = document.createElement("button");
        card.className = "shelf-card";
        var title = document.createElement("div");
        title.className = "shelf-title";
        title.textContent = item.title || "未命名";
        var meta = document.createElement("div");
        meta.className = "shelf-meta";
        var a = document.createElement("span");
        a.textContent = (item.chapters || 0) + " 章 ·";
        var b = document.createElement("span");
        b.textContent = "更新 " + fmtTime(item.updatedAt);
        meta.appendChild(a);
        meta.appendChild(b);
        card.appendChild(title);
        card.appendChild(meta);
        card.onclick = function () {
          location.hash = "#/book/" + encodeURIComponent(item.bookId);
        };
        box.appendChild(card);
      })(state.books[i]);
    }
  }

  // ------------------------------------------------------------ 阅读器

  function openBook(bookId, wantedChapter) {
    show("view-reader");
    $("reader-body").innerHTML = "<p style='text-align:center;color:var(--muted)'>正在载入…</p>";
    api("GET", "/api/books/" + encodeURIComponent(bookId), undefined, function (err, book) {
      if (err) {
        toast(err.message, true);
        location.hash = "";
        return;
      }
      book.chapters = book.chapters || [];
      book.chapters.sort(function (a, b) { return a.chapterIdx - b.chapterIdx; });
      state.book = book;
      state.chapters = book.chapters;
      state.lastRead = book.lastRead || null;
      $("reader-title").textContent = book.title || "";
      var idx = wantedChapter > 0
        ? wantedChapter
        : (state.lastRead && state.lastRead.chapterIdx) || (state.chapters.length ? state.chapters[0].chapterIdx : 0);
      renderToc();
      setChapter(idx, state.lastRead && state.lastRead.chapterIdx === idx ? state.lastRead.ratio : 0);
    });
  }

  function indexOfChapter(idx) {
    for (var i = 0; i < state.chapters.length; i++) {
      if (state.chapters[i].chapterIdx === idx) return i;
    }
    return -1;
  }

  function currentChapter() {
    var i = indexOfChapter(state.chapterIdx);
    return i >= 0 ? state.chapters[i] : null;
  }

  function setChapter(idx, scrollRatio) {
    var ch = null;
    var i = indexOfChapter(idx);
    if (i < 0) return;
    ch = state.chapters[i];
    state.chapterIdx = idx;
    state.editing = false;
    $("reader-editor").hidden = true;
    $("reader-editor").value = "";
    $("btn-edit").textContent = "编辑";

    var body = $("reader-body");
    body.hidden = false;
    body.innerHTML = "";
    var h1 = document.createElement("h1");
    h1.textContent = ch.title || ("第 " + idx + " 章");
    body.appendChild(h1);
    var paras = String(ch.content || "").split(/\n+/);
    for (var p = 0; p < paras.length; p++) {
      var text = paras[p].replace(/[ \t\u3000]+$/g, "");
      if (!text) continue;
      var el = document.createElement("p");
      el.textContent = text;
      body.appendChild(el);
    }
    var meta = document.createElement("div");
    meta.className = "reader-meta";
    meta.textContent = countWords(ch.content) + " 字 · 第 " + i + "/" + state.chapters.length + " 章";
    body.appendChild(meta);

    $("btn-prev").disabled = i <= 0;
    $("btn-next").disabled = i >= state.chapters.length - 1;

    var scroll = $("reader-scroll");
    if (state.settings.mode === "page") {
      scroll.scrollTop = 0;
      state.page = 0;
      layoutPages(false);
      if (scrollRatio > 0) {
        state.page = state.pages - 1;
        layoutPages(true);
      }
    } else {
      updatePos();
      scroll.scrollTop = 0;
      if (scrollRatio > 0) {
        var apply = function () {
          scroll.scrollTop = Math.max(0, (scroll.scrollHeight - scroll.clientHeight) * scrollRatio);
        };
        if (window.requestAnimationFrame) requestAnimationFrame(apply);
        else setTimeout(apply, 60);
      }
    }
    markTocActive();
    history.replaceState(null, "", "#/book/" + encodeURIComponent(state.book.bookId) + "/" + idx);
    scheduleProgressSave();
  }

  function markTocActive() {
    var items = document.getElementsByClassName("toc-item");
    for (var i = 0; i < items.length; i++) {
      var on = Number(items[i].getAttribute("data-idx")) === state.chapterIdx;
      items[i].className = "toc-item" + (on ? " active" : "");
    }
  }

  function renderToc() {
    var list = $("toc-list");
    list.innerHTML = "";
    $("toc-count").textContent = "共 " + state.chapters.length + " 章";
    for (var i = 0; i < state.chapters.length; i++) {
      (function (ch, pos) {
        var item = document.createElement("button");
        item.className = "toc-item";
        item.setAttribute("data-idx", ch.chapterIdx);
        var num = document.createElement("span");
        num.className = "toc-num";
        num.textContent = pos + 1;
        item.appendChild(num);
        var t = document.createElement("span");
        t.textContent = ch.title || ("第 " + ch.chapterIdx + " 章");
        item.appendChild(t);
        item.onclick = function () {
          setChapter(ch.chapterIdx, 0);
          closeDrawers();
        };
        list.appendChild(item);
      })(state.chapters[i], i);
    }
    markTocActive();
  }

  var progressTimer = 0;
  function scheduleProgressSave() {
    clearTimeout(progressTimer);
    progressTimer = setTimeout(function () {
      if (!state.book || state.editing) return;
      var scroll = $("reader-scroll");
      var ratio;
      if (state.settings.mode === "page") {
        ratio = state.pages > 1 ? state.page / (state.pages - 1) : 0;
      } else {
        var height = scroll.scrollHeight - scroll.clientHeight;
        ratio = height > 0 ? Math.min(1, Math.max(0, scroll.scrollTop / height)) : 0;
      }
      api("PUT", "/api/books/" + encodeURIComponent(state.book.bookId) + "/lastRead",
        { chapterIdx: state.chapterIdx, ratio: ratio },
        function () { /* 进度存不上不影响阅读 */ });
    }, 600);
  }

  /** 翻页式：翻一页；到边了自动接上一章 / 下一章 */
  function flipPage(dir) {
    if (state.settings.mode !== "page" || state.editing) return;
    var i = indexOfChapter(state.chapterIdx);
    if (dir > 0) {
      if (state.page < state.pages - 1) {
        state.page++;
        layoutPages(true);
      } else if (i >= 0 && i < state.chapters.length - 1) {
        setChapter(state.chapters[i + 1].chapterIdx, 0);
      }
    } else if (state.page > 0) {
      state.page--;
      layoutPages(true);
    } else if (i > 0) {
      setChapter(state.chapters[i - 1].chapterIdx, 1);
    }
    scheduleProgressSave();
  }

  function bindPagedInput() {
    var scroll = $("reader-scroll");
    scroll.addEventListener("click", function (e) {
      if (state.settings.mode !== "page" || state.editing) return;
      var rect = scroll.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var w = rect.width || 1;
      if (x < w * 0.32) flipPage(-1);
      else if (x > w * 0.68) flipPage(1);
    });
    var startX = 0;
    var startY = 0;
    scroll.addEventListener("touchstart", function (e) {
      if (!e.touches || !e.touches.length) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
    }, { passive: true });
    scroll.addEventListener("touchend", function (e) {
      if (state.settings.mode !== "page" || state.editing) return;
      if (!e.changedTouches || !e.changedTouches.length) return;
      var dx = e.changedTouches[0].clientX - startX;
      var dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) flipPage(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  function stepChapter(dir) {
    var i = indexOfChapter(state.chapterIdx);
    if (i < 0) return;
    var next = i + dir;
    if (next < 0 || next >= state.chapters.length) return;
    setChapter(state.chapters[next].chapterIdx, 0);
  }

  function beginEdit() {
    var ch = currentChapter();
    if (!ch) return;
    state.editing = true;
    state.dirty = false;
    // 编辑时不排多栏，否则 textarea 会被裁在页里
    $("reader-scroll").className = "reader-scroll";
    $("reader-body").style.transform = "";
    var editor = $("reader-editor");
    editor.value = ch.content || "";
    editor.hidden = false;
    $("reader-body").hidden = true;
    $("btn-edit").textContent = "保存";
    $("btn-toc").disabled = true;
    editor.focus();
  }

  function cancelEdit() {
    state.editing = false;
    state.dirty = false;
    $("reader-editor").hidden = true;
    $("reader-body").hidden = false;
    $("btn-edit").textContent = "编辑";
    $("btn-toc").disabled = false;
    if (state.settings.mode === "page") layoutPages(false);
  }

  function saveEdit() {
    var ch = currentChapter();
    if (!ch || !state.book) return;
    var editor = $("reader-editor");
    var content = editor.value;
    if (!content.replace(/\s/g, "")) {
      toast("正文不能为空", true);
      return;
    }
    $("btn-edit").disabled = true;
    api("PUT", "/api/books/" + encodeURIComponent(state.book.bookId) + "/chapters/" + ch.chapterIdx,
      { content: content },
      function (err, data) {
        $("btn-edit").disabled = false;
        if (err) {
          toast(err.message, true);
          return;
        }
        ch.content = content.trim();
        ch.updatedAt = Date.now();
        state.editing = false;
        $("btn-edit").textContent = "编辑";
        $("btn-toc").disabled = false;
        toast("已保存 · " + countWords(content) + " 字");
        setChapter(ch.chapterIdx, 0);
      });
  }

  function countWords(text) {
    if (!text) return 0;
    var n = 0;
    for (var i = 0; i < text.length; i++) {
      if (!/\s/.test(text.charAt(i))) n++;
    }
    return n;
  }

  // ------------------------------------------------------------ 传输

  var transferTimer = 0;
  function refreshTransfer() {
    api("GET", "/api/status", undefined, function (err, data) {
      if (err) {
        toast(err.message, true);
        return;
      }
      var ip = data.ip || "127.0.0.1";
      var port = data.port || 8765;
      $("t-ip").textContent = ip;
      $("t-port").textContent = String(port);
      $("t-pin").textContent = data.pin || "（仅本机可见）";
      $("t-addr").textContent = ip + ":" + port;
      $("t-lan").checked = !!data.lanEnabled;
      var box = $("t-books");
      box.innerHTML = "";
      var books = data.books || [];
      if (!books.length) {
        var p = document.createElement("p");
        p.className = "hint";
        p.textContent = "还没有书。让电脑推送，或者用下面的本地导入。";
        box.appendChild(p);
      }
      for (var i = 0; i < books.length; i++) {
        var row = document.createElement("div");
        row.className = "t-book";
        var t = document.createElement("div");
        t.textContent = books[i].title || "未命名";
        var s = document.createElement("span");
        s.textContent = (books[i].chapters || 0) + " 章";
        row.appendChild(t);
        row.appendChild(s);
        box.appendChild(row);
      }
      clearTimeout(transferTimer);
    });
  }

  function bindImportButton(btn) {
    btn.onclick = function () {
      $("file-import").click();
    };
  }

  function handleImportFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var book;
      try {
        book = JSON.parse(String(reader.result));
      } catch (e) {
        toast("不是合法的书文件（JSON 解析失败）", true);
        return;
      }
      api("POST", "/api/import", book, function (err, data) {
        if (err) {
          toast(err.message, true);
          return;
        }
        toast("导入完成：新增 " + data.added + "、更新 " + data.updated + "、未变 " + data.unchanged +
          (data.conflicts && data.conflicts.length ? "、冲突 " + data.conflicts.length : ""));
        refreshShelf();
        if (!$("view-transfer").hidden) refreshTransfer();
      });
    };
    reader.readAsText(file, "utf-8");
  }

  // ------------------------------------------------------------ 路由

  function route() {
    var h = location.hash || "";
    if (h === "#/transfer") {
      show("view-transfer");
      refreshTransfer();
      return;
    }
    var m = /^#\/book\/([^/]+)(?:\/(\d+))?$/.exec(h);
    if (m) {
      openBook(decodeURIComponent(m[1]), m[2] ? parseInt(m[2], 10) : 0);
      return;
    }
    show("view-shelf");
    refreshShelf();
  }

  // ------------------------------------------------------------ 事件

  function bindEvents() {
    $("btn-back").onclick = function () {
      if (state.editing) {
        cancelEdit();
        return;
      }
      location.hash = "";
    };
    $("btn-transfer-back").onclick = function () {
      location.hash = "";
    };
    $("btn-transfer").onclick = function () {
      location.hash = "#/transfer";
    };
    $("btn-transfer-empty").onclick = function () {
      location.hash = "#/transfer";
    };
    $("btn-transfer-refresh").onclick = function () {
      refreshTransfer();
      toast("已刷新");
    };
    $("btn-toc").onclick = function () {
      if ($("toc-drawer").hidden) openDrawer("toc");
      else closeDrawers();
    };
    $("btn-aa").onclick = function () {
      if ($("aa-drawer").hidden) openDrawer("aa");
      else closeDrawers();
    };
    $("scrim").onclick = closeDrawers;
    $("btn-prev").onclick = function () { stepChapter(-1); };
    $("btn-next").onclick = function () { stepChapter(1); };
    $("btn-edit").onclick = function () {
      if (state.editing) saveEdit();
      else beginEdit();
    };

    var steps = document.getElementsByClassName("stepper");
    for (var i = 0; i < steps.length; i++) {
      (function (box) {
        box.onclick = function (ev) {
          var btn = ev.target;
          if (!btn || btn.tagName !== "BUTTON" || !btn.getAttribute("data-step")) return;
          var step = btn.getAttribute("data-step");
          var dir = Number(btn.getAttribute("data-dir"));
          if (step === "fontSize") {
            state.settings.fontSize = Math.min(28, Math.max(14, state.settings.fontSize + dir));
          } else if (step === "line") {
            state.settings.line = Math.round(Math.min(2.6, Math.max(1.4, state.settings.line + dir * 0.1)) * 100) / 100;
          } else if (step === "width") {
            state.settings.width = Math.min(48, Math.max(22, state.settings.width + dir * 2));
          }
          saveSettings();
          applySettings();
          if (state.settings.mode === "page") layoutPages(true);
        };
      })(steps[i]);
    }

    var themes = $("theme-list");
    themes.onclick = function (ev) {
      var btn = ev.target;
      if (!btn || !btn.getAttribute("data-theme")) return;
      state.settings.theme = btn.getAttribute("data-theme");
      saveSettings();
      applySettings();
    };

    var fontBtns = document.getElementsByClassName("font-btn");
    for (var f = 0; f < fontBtns.length; f++) {
      (function (btn) {
        btn.onclick = function () {
          state.settings.font = btn.getAttribute("data-font");
          saveSettings();
          applySettings();
          if (state.settings.mode === "page") layoutPages(true);
        };
      })(fontBtns[f]);
    }

    var modeList = $("mode-list");
    modeList.onclick = function (ev) {
      var btn = ev.target;
      if (!btn || !btn.getAttribute("data-mode")) return;
      state.settings.mode = btn.getAttribute("data-mode");
      saveSettings();
      state.page = 0;
      applySettings();
      if (state.settings.mode === "page") layoutPages(false);
    };

    $("btn-import").onclick = function () { $("file-import").click(); };
    $("btn-import-empty").onclick = function () { $("file-import").click(); };
    $("file-import").onchange = function () {
      handleImportFile(this.files && this.files[0]);
      this.value = "";
    };

    $("t-lan").onchange = function () {
      var on = this.checked;
      api("PUT", "/api/settings", { lanEnabled: on }, function (err) {
        if (err) {
          toast(err.message, true);
          return;
        }
        toast(on ? "局域网已打开：电脑可以连了" : "局域网已关闭：只有这台手机能看");
        refreshTransfer();
      });
    };

    var scroll = $("reader-scroll");
    scroll.onscroll = function () {
      if (!state.editing) scheduleProgressSave();
    };

    document.addEventListener("keydown", function (ev) {
      if (state.editing) return;
      if (ev.key === "ArrowLeft") stepChapter(-1);
      if (ev.key === "ArrowRight") stepChapter(1);
    });
  }

  // ------------------------------------------------------------ 启动

  applySettings();
  bindEvents();
  bindPagedInput();
  window.addEventListener("resize", function () {
    if (state.settings.mode === "page") layoutPages(true);
  });
  window.addEventListener("hashchange", route);
  if (!location.hash) location.hash = "#/shelf";
  route();
})();
