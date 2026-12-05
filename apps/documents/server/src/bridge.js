// Runs inside a rendered document, after the renderer's own scripts. The frame is sandboxed
// with `allow-scripts` and without `allow-same-origin`: the document has an opaque origin, so
// nothing in it can reach the app, and the app talks to it only by `postMessage`. After the
// bridge of OpenDocument.web. Plain JavaScript, inlined verbatim: it must never spell a
// closing script tag.
//
// The page's own callbacks (`odr.on*`: the selection's style, what can be undone, the sheet
// shown, the zoom, search hits, refused edits, marks) don't pass through here:
// the renderer hands each to `allodHost.post`, set in the head, which posts it to the app.
(() => {
  var odr = window.odr || {};
  var editing = odr.editing || null;
  var annotation = odr.annotation || null;
  var facts = window.allodPage || {};
  var live = facts.live || null;
  function post(message) {
    message.allodDocument = true;
    window.parent.postMessage(message, "*");
  }
  function supports(gesture) {
    return editing && typeof editing.supports === "function" && editing.supports(gesture) === true;
  }
  // Writing with others: the edit sent last and not answered yet (0: none), and whether the app
  // waits for the answers to leave.
  var unanswered = 0;
  var finishing = false;
  function settled() {
    if (finishing && !unanswered) post({ type: "live-finished" });
  }
  // A link to a place in the document scrolls there, instead of navigating the frame away.
  document.addEventListener(
    "click",
    (event) => {
      var link = event.target.closest?.('a[href^="#"]');
      if (!link) return;
      event.preventDefault();
      var target = document.getElementById((link.getAttribute("href") || "").slice(1));
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    true,
  );
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) post({ type: "escape" });
    // Ctrl+F opens the viewer's find: the page lays out only what is near the viewport, so the
    // browser's own find doesn't reach the rest, but odr.search does.
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "f" &&
      typeof odr.search === "function"
    ) {
      event.preventDefault();
      post({ type: "find" });
    }
  });

  // The slide the caret is in, or else the one shown: a move counts from it.
  function slides() {
    return Array.prototype.slice.call(document.querySelectorAll(".odr-pages > [data-odr-page]"));
  }
  function currentSlide() {
    var all = slides();
    var selection = window.getSelection();
    var node = selection?.rangeCount ? selection.getRangeAt(0).startContainer : null;
    var element = node && (node.nodeType === 1 ? node : node.parentElement);
    var page = element?.closest("[data-odr-page]");
    var at = page ? all.indexOf(page) : -1;
    if (at >= 0) return at;
    var shown = typeof odr.getPage === "function" ? Number(odr.getPage()) : 0;
    return Math.max(0, Math.min(all.length - 1, shown || 0));
  }

  // Past either end is no move, and no refusal either.
  function moveSlide(at, step) {
    if (at + step >= 0 && at + step < slides().length)
      editing.moveSlide({ page: at, index: at + step });
  }
  function moveSheet(to) {
    if (to >= 0 && to < sheetNames().length) editing.moveSheet({ index: to });
  }
  function sheetNames() {
    if (editing && typeof editing.sheetNames === "function") return editing.sheetNames();
    return Array.isArray(facts.sheets) ? facts.sheets : [];
  }

  // What the app's toolbar asks for, by name. Each is one undo step in the page, and goes to
  // the others like any other edit.
  var commands = {
    undo: () => (annotation ? annotation.undo() : editing?.undo()),
    redo: () => (annotation ? annotation.redo() : editing?.redo()),
    format: (m) => editing?.format(m.style),
    toggle: (m) => editing?.toggle(m.property),
    structure: (m) => {
      if (editing && /^(insert|delete)(Rows|Columns)$/.test(m.call))
        editing[m.call](m.where || undefined);
    },
    slide: (m) => {
      if (!editing) return;
      if (m.call === "insertSlide") editing.insertSlide({ layout: Number(m.layout) || 0 });
      else if (m.call === "insertTextBox") editing.insertTextBox({});
      else if (m.call === "removeSlide") editing.removeSlide({});
      else if (m.call === "moveSlide") moveSlide(currentSlide(), Number(m.step) || 0);
    },
    sheet: (m) => {
      if (!editing) return;
      if (m.call === "insertSheet") editing.insertSheet({});
      else if (m.call === "removeSheet") editing.removeSheet({});
      else if (m.call === "moveSheet") moveSheet(Number(odr.getPage()) + (Number(m.step) || 0));
    },
    "get-sheets": () => post({ type: "sheets", names: sheetNames() }),
    "set-page": (m) => typeof odr.setPage === "function" && odr.setPage(Number(m.page) || 0),
    zoom: (m) => typeof odr.setZoom === "function" && odr.setZoom(Number(m.value) || 1),
    "zoom-reset": () => typeof odr.resetZoom === "function" && odr.resetZoom(),
    follow: (m) => editing?.follow?.(m.client ?? null),
    // A marking tool: with text selected it marks that once; otherwise it arms the tool, and a
    // second press disarms it. A new colour recolours an armed tool.
    tool: (m) => {
      if (!annotation) return;
      var style = {};
      if (m.color) style.color = m.color;
      if (m.width) style.width = m.width;
      if (m.recolor) annotation.recolor(m.tool, style);
      else if (m.tool) annotation.press(m.tool, style);
      else annotation.setTool(null);
    },
    "annotations-get": () =>
      post({ type: "annotations", annotations: annotation ? annotation.getAnnotations() : null }),
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (m?.allodDocument !== true) return;
    // Editing: the app turns it on, asks for what changed, and says when it is saved.
    if (m.type === "edit-start" && facts.editing && editing) {
      try {
        editing.enable();
        // A sheet computes its formulas in the page: the module loads now, not at the first edit.
        if (typeof editing.loadFormulas === "function") editing.loadFormulas();
        // Together with others: each edit goes out as it is made, theirs come in.
        if (
          live &&
          !editing.connect({
            client: live.client,
            revision: live.revision,
            submit: (message) => {
              if (message.type === "transaction") unanswered = message.id;
              post({ type: "live-out", message: message });
            },
          })
        )
          throw new Error("not connected");
        post({ type: "editing" });
      } catch (e) {
        post({ type: "edit-refused", message: String(e?.message || e) });
      }
      return;
    }
    if (m.type === "live-in" && editing) {
      // Answered; noted before the page takes it, as it may send its next edit at once.
      if (m.message.id === unanswered) unanswered = 0;
      editing.receive(m.message);
      settled();
      // Something it couldn't follow: the app opens the document again.
      if (!editing.isConnected()) post({ type: "live-lost" });
      return;
    }
    // Done: what is being typed is finished, and answered, first.
    if (m.type === "live-finish") {
      document.activeElement?.blur?.();
      setTimeout(() => {
        finishing = true;
        settled();
      }, 50);
      return;
    }
    if (m.type === "edit-get" && editing) {
      post({ type: "operations", operations: editing.getOperations() });
      return;
    }
    if (m.type === "edit-committed" && editing) {
      editing.committed();
      return;
    }
    if (m.type === "search") {
      if (typeof odr.search !== "function") return;
      if (!m.text) odr.resetSearch();
      else if (m.step > 0) odr.searchNext(m.text);
      else if (m.step < 0) odr.searchPrevious(m.text);
      else odr.search(m.text);
      return;
    }
    var command = Object.hasOwn(commands, m.type) ? commands[m.type] : null;
    if (command) {
      try {
        command(m);
      } catch (e) {
        post({ type: "refused", message: String(e?.message || e) });
      }
    }
  });
  var layouts = editing && typeof editing.slideLayouts === "function" ? editing.slideLayouts() : [];
  post({
    type: "ready",
    searchable: typeof odr.search === "function",
    editable: !!facts.editable,
    editing: !!facts.editing,
    live: live,
    // A sheet shows one at a time, under tabs; a csv is one sheet and stays one.
    sheet: !!odr.sheet,
    sheets: sheetNames(),
    sheetEdits: supports("insertSheet"),
    page: typeof odr.getPage === "function" ? Number(odr.getPage()) || 0 : 0,
    // Styles: not in a txt or a csv, which state none.
    formats: supports("format"),
    slideLayouts: Array.isArray(layouts) ? layouts.map(String) : [],
    textBoxes: supports("insertTextBox"),
    zoom: typeof odr.getZoom === "function" ? odr.getZoom() : null,
    annotatable: !!annotation && !!facts.annotatable,
    cut: !!facts.cut,
  });
})();
