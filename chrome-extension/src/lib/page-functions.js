// Functions that run INSIDE the page (ISOLATED world via chrome.scripting.executeScript,
// or as a CDP Runtime.evaluate fallback). They must be completely self-contained:
// Chrome serializes the function source, so no references to module scope are allowed.
// Every function takes a single JSON-serializable argument object and returns a
// JSON-safe {ok:true, ...} / {ok:false, error:{code,message}} object.
//
// These helpers never mutate page content except for the `data-dsh-ref`
// attributes the extension owns (docs/protocol.md §7).

// Kept for tooling/tests; injected functions declare their own local copy because
// Chrome serializes only the function source (module scope is unavailable in-page).
const REF_ATTR = 'data-dsh-ref';

/** Snapshot visible interactive elements, assigning stable data-dsh-ref="eN" refs. */
export async function pageSnapshot(args) {
  const REF_ATTR = 'data-dsh-ref';
  const A = args || {};
  const clampInt = (value, dflt, lo, hi) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, Math.trunc(n)));
  };
  const capText = (value, limit) => {
    const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!limit) return '';
    return s.length > limit ? `${s.slice(0, limit)}…` : s;
  };
  const interactiveRoles = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox',
    'combobox', 'listbox', 'option', 'slider', 'spinbutton', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'gridcell', 'menubutton',
  ]);
  const roleOf = (el) => {
    const attr = el.getAttribute('role');
    if (attr) return attr.trim().split(/\s+/)[0].toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return el.multiple || Number(el.size) > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (t === 'search') return 'searchbox';
      if (t === 'hidden') return '';
      if (t === 'file') return 'button';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return '';
  };
  const typeOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') return String(el.type || 'text').toLowerCase();
    if (tag === 'button') return String(el.type || 'submit').toLowerCase();
    if (tag === 'select') return el.multiple ? 'multiple-select' : 'select';
    if (tag === 'textarea') return 'textarea';
    if (el.isContentEditable) return 'contenteditable';
    return '';
  };
  const labelText = (el) => {
    try {
      if (el.labels && el.labels.length) {
        const text = Array.from(el.labels).map((l) => l.innerText || l.textContent || '').join(' ').trim();
        if (text) return text;
      }
    } catch (e) { /* ignore */ }
    return '';
  };
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return capText(aria, 120);
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => {
          const node = document.getElementById(id);
          return node ? node.innerText || node.textContent || '' : '';
        })
        .join(' ')
        .trim();
      if (text) return capText(text, 120);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const fromLabel = labelText(el);
      if (fromLabel) return capText(fromLabel, 120);
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && placeholder.trim()) return capText(placeholder, 120);
      const title = el.getAttribute('title');
      if (title && title.trim()) return capText(title, 120);
      const alt = el.getAttribute('alt');
      if (alt && alt.trim()) return capText(alt, 120);
      const t = String(el.type || '').toLowerCase();
      if (tag === 'input' && (t === 'button' || t === 'submit' || t === 'reset') && el.value) {
        return capText(el.value, 120);
      }
      return '';
    }
    const text = el.innerText || el.textContent || '';
    if (text && text.trim()) return capText(text, 120);
    const title = el.getAttribute('title');
    if (title && title.trim()) return capText(title, 120);
    const alt = el.getAttribute('alt');
    if (alt && alt.trim()) return capText(alt, 120);
    return '';
  };
  const valueOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'password') return el.value ? '••••••' : '';
      if (t === 'checkbox' || t === 'radio') return el.checked ? 'true' : 'false';
      if (t === 'file') {
        try {
          return el.files ? Array.from(el.files).map((f) => f.name).join(', ') : '';
        } catch (e) {
          return '';
        }
      }
      return capText(el.value, 200);
    }
    if (tag === 'textarea') return capText(el.value, 200);
    if (tag === 'select') {
      try {
        const opt = el.selectedOptions && el.selectedOptions[0];
        return capText(opt ? opt.text : el.value, 200);
      } catch (e) {
        return '';
      }
    }
    if (el.isContentEditable) return capText(el.innerText || el.textContent || '', 200);
    return '';
  };
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    const round = (n) => Math.round(n * 10) / 10;
    return { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) };
  };
  const isVisible = (el) => {
    if (!(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (Number(style.opacity) === 0) return false;
    if (el.hasAttribute('hidden')) return false;
    try {
      if (el.closest('[inert]')) return false;
      if (el.closest('[aria-hidden="true"]')) return false;
      const details = el.closest('details:not([open])');
      if (details) {
        const summary = details.querySelector(':scope > summary');
        if (!summary || !summary.contains(el)) return false;
      }
    } catch (e) { /* ignore */ }
    return true;
  };
  try {
    const includeText = !(A.include_text === false);
    const maxChars = clampInt(A.max_chars, 4000, 0, 20000);
    const maxElements = clampInt(A.max_elements, 300, 1, 2000);
    const SELECTOR = [
      'a[href]',
      'button',
      'input',
      'textarea',
      'select',
      'summary',
      '[role]',
      '[contenteditable=""]',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]',
      '[onclick]',
    ].join(',');

    // Keep refs stable across snapshots: reuse existing data-dsh-ref values and
    // continue numbering after the highest one currently present.
    let counter = Number(window.__dshRefCounter) || 0;
    for (const el of document.querySelectorAll(`[${REF_ATTR}]`)) {
      const m = /^e(\d+)$/.exec(el.getAttribute(REF_ATTR) || '');
      if (m) counter = Math.max(counter, Number(m[1]));
    }

    const elements = [];
    let partial = false;
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (elements.length >= maxElements) {
        partial = true;
        break;
      }
      let role = roleOf(el);
      const isNativeInteractive = el.matches('a[href], button, input, textarea, select, summary, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [onclick]');
      if (!isNativeInteractive && role && !interactiveRoles.has(role)) continue;
      if (!isVisible(el)) continue;
      let ref = el.getAttribute(REF_ATTR);
      if (!ref || !/^e\d+$/.test(ref)) {
        counter += 1;
        ref = `e${counter}`;
        el.setAttribute(REF_ATTR, ref);
      }
      elements.push({
        ref,
        tag: el.tagName.toLowerCase(),
        role,
        name: nameOf(el),
        type: typeOf(el),
        value: valueOf(el),
        selector: `[${REF_ATTR}="${ref}"]`,
        rect: rectOf(el),
        disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        focused: el === document.activeElement,
      });
    }
    window.__dshRefCounter = counter;

    let text;
    if (includeText) {
      const raw = (document.body && document.body.innerText) || (document.documentElement && document.documentElement.textContent) || '';
      const trimmed = String(raw).trim();
      if (maxChars === 0) text = '';
      else if (trimmed.length > maxChars) {
        text = trimmed.slice(0, maxChars);
        partial = true;
      } else {
        text = trimmed;
      }
    }
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      text,
      elements,
      partial,
    };
  } catch (e) {
    return { ok: false, error: { code: 'internal', message: String((e && e.message) || e) } };
  }
}

/** Click an element by ref/selector or raw viewport coordinates. */
export async function pageClick(args) {
  const REF_ATTR = 'data-dsh-ref';
  const A = args || {};
  const BTN = { left: 0, middle: 1, right: 2 };
  const err = (code, message) => ({ ok: false, error: { code, message } });
  try {
    const hasPoint = typeof A.x === 'number' && typeof A.y === 'number' && Number.isFinite(A.x) && Number.isFinite(A.y);
    let target = null;
    let point = null;
    if (hasPoint) {
      point = { x: A.x, y: A.y };
      target = document.elementFromPoint(point.x, point.y);
    } else {
      let selector = '';
      if (A.ref) {
        selector = `[${REF_ATTR}="${String(A.ref).replace(/["\\]/g, '\\$&')}"]`;
      } else if (typeof A.selector === 'string' && A.selector.trim()) {
        selector = A.selector.trim();
      } else {
        return err('bad_request', 'page.click requires ref, selector or x/y coordinates');
      }
      try {
        target = document.querySelector(selector);
      } catch (e) {
        return err('bad_request', `invalid selector: ${selector}`);
      }
      if (!target) return err('not_found', `element not found: ${selector}`);
      if (typeof target.scrollIntoView === 'function') {
        try {
          target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch (e) {
          try { target.scrollIntoView(); } catch (e2) { /* ignore */ }
        }
      }
      const rect = target.getBoundingClientRect();
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    if (!target) {
      if (hasPoint && point) target = document.elementFromPoint(point.x, point.y) || document.documentElement;
      else return err('not_found', 'no element at the requested position');
    }
    if (!point) {
      const rect = target.getBoundingClientRect();
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    const button = BTN[String(A.button || 'left').toLowerCase()] ?? 0;
    const detail = Number.isFinite(A.click_count) && A.click_count > 0 ? Math.trunc(A.click_count) : 1;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button,
      buttons: button === 0 ? 1 : button === 1 ? 4 : 2,
      detail,
      clientX: point.x,
      clientY: point.y,
      screenX: (window.screenX || 0) + point.x,
      screenY: (window.screenY || 0) + point.y,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    };
    const PointerCtor = window.PointerEvent || window.MouseEvent;
    const pointerExtra = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: 0.5 };
    const fire = (name, Ctor, extra) => {
      const ev = new Ctor(name, Object.assign({}, base, extra || {}));
      target.dispatchEvent(ev);
      return ev;
    };
    try {
      fire('pointerover', PointerCtor, pointerExtra);
      fire('pointerenter', PointerCtor, Object.assign({ bubbles: false, composed: false }, pointerExtra));
      fire('mouseover', MouseEvent);
      fire('mouseenter', MouseEvent, { bubbles: false, composed: false });
      fire('pointermove', PointerCtor, pointerExtra);
      fire('mousemove', MouseEvent);
      try {
        if (typeof target.focus === 'function' && target !== document.body) target.focus({ preventScroll: true });
      } catch (e) { /* ignore */ }
      try {
        if (target.setPointerCapture && window.PointerEvent) target.setPointerCapture(1);
      } catch (e) { /* ignore */ }
      fire('pointerdown', PointerCtor, Object.assign({ pressure: 0.5, buttons: base.buttons }, pointerExtra));
      fire('mousedown', MouseEvent);
      fire('pointerup', PointerCtor, Object.assign({ pressure: 0 }, pointerExtra));
      fire('mouseup', MouseEvent);
      let clickDispatched = false;
      if (button === 0) {
        try {
          fire('click', MouseEvent);
          clickDispatched = true;
        } catch (e) {
          clickDispatched = false;
        }
      } else if (button === 2) {
        fire('contextmenu', MouseEvent);
        clickDispatched = true;
      } else {
        clickDispatched = true;
      }
      // Fallback required by the contract: if the synthetic click sequence could
      // not be dispatched, use the element's own click() activation path.
      if (!clickDispatched && typeof target.click === 'function') {
        try { target.click(); } catch (e) { /* ignore */ }
      }
      return {
        ok: true,
        clicked: true,
        url_after: location.href,
        target: {
          tag: (target.tagName || '').toLowerCase(),
          ref: target.getAttribute ? target.getAttribute(REF_ATTR) : null,
        },
        at: point,
      };
    } finally {
      try {
        if (target.releasePointerCapture) target.releasePointerCapture(1);
      } catch (e) { /* ignore */ }
    }
  } catch (e) {
    return err('internal', String((e && e.message) || e));
  }
}

/** Type into an input/textarea/contenteditable/select (native setters + events). */
export async function pageType(args) {
  const REF_ATTR = 'data-dsh-ref';
  const A = args || {};
  const err = (code, message) => ({ ok: false, error: { code, message } });
  const setNativeValue = (el, value) => {
    const tag = el.tagName;
    const proto =
      tag === 'TEXTAREA'
        ? window.HTMLTextAreaElement?.prototype
        : tag === 'SELECT'
          ? window.HTMLSelectElement?.prototype
          : window.HTMLInputElement?.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  };
  const dispatchInput = (el, text) => {
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    } catch (e) {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
  };
  const dispatchEnter = (el) => {
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      charCode: 0,
    };
    const kd = new KeyboardEvent('keydown', opts);
    const notPrevented = el.dispatchEvent(kd);
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return notPrevented;
  };
  try {
    let target = null;
    if (A.ref) {
      target = document.querySelector(`[${REF_ATTR}="${String(A.ref).replace(/["\\]/g, '\\$&')}"]`);
      if (!target) return err('not_found', `element not found for ref ${A.ref}`);
    } else if (typeof A.selector === 'string' && A.selector.trim()) {
      try {
        target = document.querySelector(A.selector.trim());
      } catch (e) {
        return err('bad_request', `invalid selector: ${A.selector}`);
      }
      if (!target) return err('not_found', `element not found: ${A.selector}`);
    } else {
      target = document.activeElement;
      if (!target || target === document.body || target === document.documentElement) {
        return err('not_found', 'page.type requires ref/selector when nothing is focused');
      }
    }
    const text = A.text == null ? '' : String(A.text);
    const shouldClear = A.clear === true;
    const submit = A.submit === true;
    const tag = (target.tagName || '').toLowerCase();
    const inputType = tag === 'input' ? String(target.type || 'text').toLowerCase() : '';
    if (tag === 'input' && ['file', 'checkbox', 'radio', 'submit', 'button', 'reset', 'range', 'color'].includes(inputType)) {
      return err('not_supported', `page.type cannot type into input[type=${inputType}]`);
    }
    let typed = 0;
    try {
      if (typeof target.focus === 'function') target.focus({ preventScroll: false });
    } catch (e) { /* ignore */ }

    if (tag === 'select') {
      const wanted = text.trim();
      const options = Array.from(target.options || []);
      const match = options.find((o) => o.value === wanted || o.label === wanted || (o.text || '').trim() === wanted);
      if (!match) return err('not_found', `no <option> matching "${wanted}"`);
      setNativeValue(target, match.value);
      target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      typed = wanted.length;
      return { ok: true, typed, value: target.value };
    }

    if (tag === 'input' || tag === 'textarea') {
      if (shouldClear) {
        setNativeValue(target, '');
        dispatchInput(target, '');
      }
      const current = String(target.value == null ? '' : target.value);
      const next = shouldClear ? text : current + text;
      setNativeValue(target, next);
      dispatchInput(target, text);
      target.dispatchEvent(new Event('change', { bubbles: true }));
      typed = text.length;
      try {
        const end = next.length;
        if (typeof target.setSelectionRange === 'function') target.setSelectionRange(end, end);
      } catch (e) { /* ignore */ }
      let submitted = false;
      if (submit) {
        const notPrevented = dispatchEnter(target);
        const form = target.form || (target.closest ? target.closest('form') : null);
        if (form && notPrevented) {
          try {
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
            submitted = true;
          } catch (e) { /* ignore */ }
        }
        if (!form) submitted = false;
      }
      return { ok: true, typed, value: String(target.value == null ? '' : target.value), submitted };
    }

    if (target.isContentEditable) {
      if (shouldClear) {
        target.textContent = '';
        dispatchInput(target, '');
      }
      try {
        target.focus({ preventScroll: false });
      } catch (e) { /* ignore */ }
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      let inserted = false;
      try {
        inserted = document.execCommand('insertText', false, text);
      } catch (e) {
        inserted = false;
      }
      if (!inserted) {
        target.textContent = `${target.textContent || ''}${text}`;
        dispatchInput(target, text);
      }
      typed = text.length;
      let submitted = false;
      if (submit) {
        const notPrevented = dispatchEnter(target);
        const form = target.closest ? target.closest('form') : null;
        if (form && notPrevented) {
          try {
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
            submitted = true;
          } catch (e) { /* ignore */ }
        }
      }
      return { ok: true, typed, value: String(target.innerText || target.textContent || ''), submitted };
    }
    return err('not_supported', `element <${tag}> is not an input, textarea, select or contenteditable`);
  } catch (e) {
    return err('internal', String((e && e.message) || e));
  }
}

/** Dispatch a keydown/keypress/keyup sequence (optionally with modifiers). */
export async function pageKey(args) {
  const A = args || {};
  const err = (code, message) => ({ ok: false, error: { code, message } });
  const NAMED = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13, char: '' },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9, char: '' },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27, char: '' },
    Esc: { key: 'Escape', code: 'Escape', keyCode: 27, char: '' },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, char: '' },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46, char: '' },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, char: '' },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, char: '' },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, char: '' },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, char: '' },
    Home: { key: 'Home', code: 'Home', keyCode: 36, char: '' },
    End: { key: 'End', code: 'End', keyCode: 35, char: '' },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33, char: '' },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34, char: '' },
    Insert: { key: 'Insert', code: 'Insert', keyCode: 45, char: '' },
    Space: { key: ' ', code: 'Space', keyCode: 32, char: ' ' },
    ' ': { key: ' ', code: 'Space', keyCode: 32, char: ' ' },
    Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, char: '' },
    Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, char: '' },
    Ctrl: { key: 'Control', code: 'ControlLeft', keyCode: 17, char: '' },
    Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, char: '' },
    Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, char: '' },
  };
  for (let i = 1; i <= 12; i += 1) {
    NAMED[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i, char: '' };
  }
  const codeForChar = (ch) => {
    if (/^[a-zA-Z]$/.test(ch)) return `Key${ch.toUpperCase()}`;
    if (/^[0-9]$/.test(ch)) return `Digit${ch}`;
    const punct = {
      ' ': 'Space', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
      '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period',
      '/': 'Slash', '`': 'Backquote', '~': 'Backquote', '!': 'Digit1', '@': 'Digit2',
      '#': 'Digit3', $: 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8',
      '(': 'Digit9', ')': 'Digit0', _: 'Minus', '+': 'Equal', '{': 'BracketLeft',
      '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '<': 'Comma',
      '>': 'Period', '?': 'Slash',
    };
    return punct[ch] || '';
  };
  const keyCodeForChar = (ch) => {
    if (!ch) return 0;
    const upper = ch.toUpperCase();
    if (/^[A-Z]$/.test(upper)) return upper.charCodeAt(0);
    if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
    return ch.charCodeAt(0);
  };
  const installFocusTracker = () => {
    if (window.__dshKeyInit) return;
    window.__dshKeyInit = true;
    window.__dshFocus = null;
    document.addEventListener('focusin', (event) => { window.__dshFocus = event.target; }, true);
  };
  try {
    installFocusTracker();
    let rawKey = A.key == null ? '' : String(A.key);
    let modifiers = Array.isArray(A.modifiers) ? A.modifiers.map((m) => String(m).toLowerCase()) : [];
    // Accept "Ctrl+S"-style input defensively as well.
    if (!modifiers.length && rawKey.includes('+') && rawKey.length > 1) {
      const parts = rawKey.split('+');
      rawKey = parts.pop();
      modifiers = parts.map((p) => p.toLowerCase());
    }
    if (!rawKey) return err('bad_request', 'page.key requires a key');
    const mods = {
      ctrlKey: modifiers.some((m) => m === 'ctrl' || m === 'control'),
      shiftKey: modifiers.includes('shift'),
      altKey: modifiers.some((m) => m === 'alt' || m === 'option'),
      metaKey: modifiers.some((m) => m === 'meta' || m === 'cmd' || m === 'command'),
    };
    const named = NAMED[rawKey];
    const printable = rawKey.length === 1;
    const info = named || {
      key: rawKey,
      code: codeForChar(rawKey),
      keyCode: keyCodeForChar(rawKey),
      char: printable ? rawKey : '',
    };
    let target = window.__dshFocus || document.activeElement;
    if (!target || target === document.documentElement) target = document.body || document.documentElement;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: info.key,
      code: info.code,
      keyCode: info.keyCode,
      which: info.keyCode,
      ctrlKey: mods.ctrlKey,
      shiftKey: mods.shiftKey,
      altKey: mods.altKey,
      metaKey: mods.metaKey,
      repeat: false,
      isComposing: false,
    };
    const kd = new KeyboardEvent('keydown', base);
    const notPrevented = target.dispatchEvent(kd);
    if (notPrevented && info.char) {
      try {
        target.dispatchEvent(new KeyboardEvent('keypress', Object.assign({}, base, { charCode: info.char.charCodeAt(0) })));
      } catch (e) { /* ignore */ }
    }
    // Native text insertion for printable keys in editable targets (synthetic
    // key events do not perform the browser default action).
    let inserted = false;
    if (notPrevented && info.char) {
      const tag = (target.tagName || '').toLowerCase();
      const editable = tag === 'input' || tag === 'textarea' || target.isContentEditable;
      if (editable && !mods.ctrlKey && !mods.metaKey && !mods.altKey) {
        try {
          if (tag === 'input' || tag === 'textarea') {
            const proto = tag === 'textarea' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
            const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const current = String(target.value == null ? '' : target.value);
            if (setter) setter.call(target, current + info.char);
            target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: info.char }));
            inserted = true;
          } else {
            inserted = document.execCommand('insertText', false, info.char);
          }
        } catch (e) { /* ignore */ }
      }
    }
    target.dispatchEvent(new KeyboardEvent('keyup', base));
    return { ok: true, dispatched: true, key: info.key, target: (target.tagName || '').toLowerCase(), inserted };
  } catch (e) {
    return err('internal', String((e && e.message) || e));
  }
}

/** Poll a page condition (load/idle/selector/text/url) until satisfied or timeout. */
export async function pageWait(args) {
  const A = args || {};
  const err = (code, message) => ({ ok: false, error: { code, message } });
  const clampInt = (value, dflt, lo, hi) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, Math.trunc(n)));
  };
  const timeout = clampInt(A.timeout_ms, 5000, 100, 25000);
  const forKind = String(A.for || 'load');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const bodyText = () => {
    const body = document.body;
    if (body && typeof body.innerText === 'string') return body.innerText;
    return (document.documentElement && document.documentElement.textContent) || '';
  };
  const matchesUrl = () => {
    const pattern = A.url_pattern;
    if (pattern == null || pattern === '') return true;
    const text = String(pattern);
    try {
      return new RegExp(text).test(location.href);
    } catch (e) {
      return location.href.includes(text);
    }
  };
  const check = () => {
    if (forKind === 'load') return document.readyState === 'complete';
    if (forKind === 'idle') return document.readyState === 'complete';
    if (forKind === 'selector') {
      if (!A.selector) return false;
      try {
        return !!document.querySelector(String(A.selector));
      } catch (e) {
        return false;
      }
    }
    if (forKind === 'text') {
      if (A.text == null) return false;
      return bodyText().includes(String(A.text));
    }
    if (forKind === 'url') return matchesUrl();
    return false;
  };
  if (!['load', 'idle', 'selector', 'text', 'url'].includes(forKind)) {
    return err('bad_request', `unknown wait condition: ${forKind}`);
  }
  const start = Date.now();
  try {
    let satisfied = check();
    if (!satisfied && forKind === 'idle') {
      // Give the layout/network a quiet moment before declaring idle.
      await sleep(300);
      satisfied = check();
    }
    while (!satisfied && Date.now() - start < timeout) {
      await sleep(100);
      satisfied = check();
    }
    return { ok: true, satisfied, elapsed_ms: Date.now() - start };
  } catch (e) {
    return err('internal', String((e && e.message) || e));
  }
}

export const PAGE_FUNCTIONS = { pageSnapshot, pageClick, pageType, pageKey, pageWait, REF_ATTR };
