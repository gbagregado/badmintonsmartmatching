/**
 * Dialog — in-app replacement for window.confirm / window.alert.
 * Shared by the QM app and the player app (each styles .app-dialog-* in its own CSS).
 *
 *   if (!(await Dialog.confirm({ title: 'Remove Ann?', message: '…', confirmText: 'Remove', danger: true }))) return;
 *   await Dialog.alert({ title: 'Not linked yet', message: '…' });
 *
 * All text is set with textContent, so player names are safe to pass in.
 * Esc / backdrop click = cancel, Enter = confirm. Calls made while a dialog is
 * open wait their turn.
 */
const Dialog = (() => {
  let chain = Promise.resolve();

  /**
   * @param {object} o
   * @param {string} o.title
   * @param {string} [o.message]        paragraph under the title
   * @param {string[]} [o.details]      short lines shown as a list (e.g. player names)
   * @param {string} [o.note]           smaller muted text at the bottom
   * @param {string} [o.confirmText='OK']
   * @param {string} [o.cancelText='Cancel']
   * @param {boolean} [o.danger]        style the confirm button as destructive
   * @returns {Promise<boolean>}
   */
  function confirm(o) {
    return enqueue(() => open({ cancelText: 'Cancel', ...o }));
  }

  /** @returns {Promise<void>} */
  function alert(o) {
    const opts = typeof o === 'string' ? { title: o } : o;
    return enqueue(() => open({ ...opts, cancelText: null, confirmText: opts.confirmText || 'OK' }).then(() => {}));
  }

  function enqueue(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function open({ title, message, details, note, confirmText = 'OK', cancelText, danger = false }) {
    return new Promise(resolve => {
      const previousFocus = document.activeElement;

      const overlay = el('div', 'app-dialog-overlay');
      const box = el('div', 'app-dialog' + (danger ? ' danger' : ''));
      box.setAttribute('role', cancelText ? 'alertdialog' : 'dialog');
      box.setAttribute('aria-modal', 'true');

      const titleEl = el('h3', 'app-dialog-title', title || '');
      titleEl.id = 'app-dialog-title-' + Date.now();
      box.setAttribute('aria-labelledby', titleEl.id);
      box.appendChild(titleEl);

      if (message) box.appendChild(el('p', 'app-dialog-message', message));
      if (details && details.length) {
        const list = el('ul', 'app-dialog-details');
        for (const d of details) list.appendChild(el('li', null, d));
        box.appendChild(list);
      }
      if (note) box.appendChild(el('p', 'app-dialog-note', note));

      const actions = el('div', 'app-dialog-actions');
      let cancelBtn = null;
      if (cancelText) {
        cancelBtn = el('button', 'app-dialog-btn app-dialog-cancel', cancelText);
        cancelBtn.type = 'button';
        actions.appendChild(cancelBtn);
      }
      const okBtn = el('button', 'app-dialog-btn app-dialog-ok' + (danger ? ' danger' : ''), confirmText);
      okBtn.type = 'button';
      actions.appendChild(okBtn);
      box.appendChild(actions);

      overlay.appendChild(box);
      document.body.appendChild(overlay);
      requestAnimationFrame(() => overlay.classList.add('open'));

      // Destructive confirms focus Cancel so a stray Enter doesn't delete things
      (danger && cancelBtn ? cancelBtn : okBtn).focus();

      function close(result) {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (previousFocus && previousFocus.focus) previousFocus.focus();
        resolve(result);
      }

      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(false); }
        else if (e.key === 'Tab') {
          // keep focus inside the dialog
          const buttons = [cancelBtn, okBtn].filter(Boolean);
          const i = buttons.indexOf(document.activeElement);
          e.preventDefault();
          buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
        }
      }

      okBtn.addEventListener('click', () => close(true));
      cancelBtn?.addEventListener('click', () => close(false));
      overlay.addEventListener('click', e => { if (e.target === overlay) close(false); });
      document.addEventListener('keydown', onKey, true);
    });
  }

  return { confirm, alert };
})();
