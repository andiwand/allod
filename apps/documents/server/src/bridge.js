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
  // A swipe across the page, on a phone: the app goes to the folder's next or previous file. Not
  // where the page itself moves sideways (a wide sheet, a zoomed page, a table that scrolls).
  var swipe = null;
  function scrollsSideways(node) {
    for (let el = node; el && el !== document.documentElement; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1) {
        const overflow = getComputedStyle(el).overflowX;
        if (overflow === "auto" || overflow === "scroll") return true;
      }
    }
    var page = document.scrollingElement || document.documentElement;
    return page.scrollWidth > window.innerWidth + 1;
  }
  document.addEventListener(
    "touchstart",
    (event) => {
      var zoomed = window.visualViewport && window.visualViewport.scale > 1.01;
      swipe =
        event.touches.length === 1 && !zoomed && !scrollsSideways(event.target)
          ? { x: event.touches[0].clientX, y: event.touches[0].clientY, at: Date.now() }
          : null;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (event) => {
      if (!swipe || event.changedTouches.length !== 1) return;
      var dx = event.changedTouches[0].clientX - swipe.x;
      var dy = event.changedTouches[0].clientY - swipe.y;
      var quick = Date.now() - swipe.at < 800;
      swipe = null;
      if (quick && Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy))
        post({ type: "swipe", direction: dx < 0 ? "next" : "previous" });
    },
    { passive: true },
  );
  document.addEventListener("touchcancel", () => {
    swipe = null;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) post({ type: "escape" });
    // Ctrl+P prints the document, as the app's button does; the browser's own print would take
    // the page as it is laid out now, only near the view.
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "p" &&
      facts.printable !== false
    ) {
      event.preventDefault();
      print();
    }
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

  // The calls of the page's API the app's tools make by name (an `id` asks for the answer), as
  // OpenDocument.web's viewer makes them of a page rendered with `hostOrigin`.
  var CALLS = [
    "getPosition",
    "setPosition",
    "setPage",
    "setTextScale",
    "editing.insertImage",
    "editing.insertTable",
    "editing.insertComment",
    "editing.insertTableRow",
    "editing.removeTableRow",
    "editing.insertTableColumn",
    "editing.removeTableColumn",
    "editing.removeTable",
    "annotation.setStamp",
    "annotation.setColor",
    "annotation.setWidth",
    "annotation.setTool",
  ];
  function callOf(name) {
    if (CALLS.indexOf(name) < 0) return null;
    var path = name.split(".");
    var last = path.pop();
    var owner = path.reduce((on, key) => on?.[key], odr);
    var fn = owner?.[last];
    return typeof fn === "function" ? fn.bind(owner) : null;
  }
  // What can be posted of an answer: plain data, never the page's own objects.
  function plainOf(value) {
    try {
      return value === undefined ? null : JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }

  // The page in view of a pdf: its page edits act on it, and the view follows them.
  function pdfPage(edit, step) {
    var at = Number(odr.getPage()) || 0;
    var to = at + step;
    if (edit === "rotatePage") annotation.rotatePage(at);
    else if (edit === "removePage") {
      // Which one went is not always plain to see.
      if (annotation.removePage(at)) post({ type: "page-removed", page: at });
    } else if (edit === "insertPage") {
      annotation.insertPage(at + 1);
      odr.setPage(at + 1);
    } else if (edit === "movePage") {
      // Past either end is no move.
      if (to < 0 || to >= annotation.getPages().length) return;
      annotation.movePage(at, to);
      odr.setPage(to);
    }
  }

  // Printed by the frame itself, once the page has laid out every part of it.
  function print() {
    var ready = typeof odr.preparePrint === "function" ? odr.preparePrint() : null;
    var now = () => {
      try {
        window.print();
      } finally {
        post({ type: "printed" });
      }
    };
    Promise.resolve(ready).then(now, now);
  }

  // The row and column buttons of a text act on the table the caret is in: the app hears when
  // it goes into one and out.
  var inTable = false;
  if (supports("insertTable"))
    document.addEventListener("selectionchange", () => {
      var node = window.getSelection()?.anchorNode;
      var element = node && (node.nodeType === 1 ? node : node.parentElement);
      var now = !!element?.closest("td");
      if (now === inTable) return;
      inTable = now;
      post({ type: "table", inside: now });
    });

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
    "pdf-page": (m) => annotation && pdfPage(String(m.edit), Number(m.step) || 0),
    print: print,
    call: (m) => {
      var fn = callOf(String(m.call));
      var value = null;
      var error;
      try {
        if (!fn) throw new Error("not here");
        value = plainOf(fn.apply(null, Array.isArray(m.args) ? m.args : []));
      } catch (e) {
        error = String(e?.message || e);
      }
      if (m.id !== undefined) post({ type: "answer", id: m.id, value: value, error: error });
      else if (error) post({ type: "refused", message: error });
    },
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
  var capabilities = null;
  try {
    capabilities = typeof odr.getCapabilities === "function" ? odr.getCapabilities() : null;
  } catch {}
  var formatKeys = capabilities?.editing?.formats;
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
    // The keys `format` takes here (list, font, position…), and what goes in at the caret.
    formatKeys: Array.isArray(formatKeys) ? formatKeys.map(String) : [],
    inserts: ["picture", "table", "comment"].filter((what) =>
      supports({ picture: "insertImage", table: "insertTable", comment: "insertComment" }[what]),
    ),
    // A text document's text at another size, wrapping anew; null where it has none.
    textScale:
      capabilities?.textScale && typeof odr.getTextScale === "function"
        ? Number(odr.getTextScale()) || 1
        : null,
    // One page at a time: which kind it is, whether it is, and how many pages there are so far.
    pagedKind: facts.pagedKind || null,
    paged: !!facts.paged,
    pages:
      facts.paged && typeof odr.getPageCount === "function" ? Number(odr.getPageCount()) || 0 : 0,
    printable: facts.printable !== false,
    arrange: !!facts.arrange && !!annotation,
    zoom: typeof odr.getZoom === "function" ? odr.getZoom() : null,
    annotatable: !!annotation && !!facts.annotatable,
    cut: !!facts.cut,
  });
})();
