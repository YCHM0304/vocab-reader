/**
 * Watches the page for the kind of change that invalidates our word list.
 *
 * The observer sits on <body>, not on the article root: sites like the
 * Economist swap the whole article node when you click through to the next
 * piece, and an observer attached to the old node would never hear about it.
 * Everything is debounced, and the caller decides whether the change actually
 * mattered (see the signature check in index.js).
 */

globalThis.VK ??= {};

(() => {
  const DEBOUNCE_MS = 1000;

  /**
   * @param {() => void} onChange
   * @returns {{ silence: (fn: Function) => any, disconnect: () => void }}
   */
  VK.watchPage = function watchPage(onChange) {
    let timer = null;
    let muted = false;

    const observer = new MutationObserver(() => {
      if (muted) return;
      clearTimeout(timer);
      timer = setTimeout(onChange, DEBOUNCE_MS);
    });

    observer.observe(document.body, { childList: true, subtree: true });

    return {
      /**
       * Runs fn with the observer deaf, then drops the records fn generated.
       * T4 wraps its <mark> injection in this so marking cannot retrigger a
       * re-scan, which would mark again, forever.
       */
      silence(fn) {
        muted = true;
        try {
          return fn();
        } finally {
          observer.takeRecords();
          muted = false;
        }
      },
      disconnect() {
        observer.disconnect();
        clearTimeout(timer);
      },
    };
  };
})();
