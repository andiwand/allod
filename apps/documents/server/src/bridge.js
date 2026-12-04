// Runs inside a rendered document, after the renderer's own scripts. The frame is sandboxed
// with `allow-scripts` and without `allow-same-origin`: the document has an opaque origin, so
// nothing in it can reach the app, and the app talks to it only by `postMessage`. After the
// bridge of OpenDocument.web. Plain JavaScript, inlined verbatim: it must never spell a
// closing script tag.
(() => {
  var odr = window.odr || {};
  function post(message) {
    message.allodDocument = true;
    window.parent.postMessage(message, "*");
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
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (m?.allodDocument !== true) return;
    // Editing: the app turns it on, asks for what changed, and says when it is saved.
    var editing = odr.editing;
    var live = window.allodLive;
    if (m.type === "edit-start" && window.allodEditing && editing) {
      try {
        editing.enable();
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
    if (typeof odr.search !== "function" || m.type !== "search") return;
    if (!m.text) odr.resetSearch();
    else if (m.step > 0) odr.searchNext(m.text);
    else if (m.step < 0) odr.searchPrevious(m.text);
    else odr.search(m.text);
  });
  post({
    type: "ready",
    searchable: typeof odr.search === "function",
    editable: !!window.allodEditable,
    editing: !!window.allodEditing,
    live: window.allodLive || null,
  });
})();
