/* ============================================================
   SAVILLS PPM · SHARED UI — one vocabulary for every page
   ------------------------------------------------------------
   Formatting and DOM helpers every page controller used to carry
   its own copy of. Loaded on every page right after boot.js, and
   before any controller. Data-layer modules (store.js, staff.js
   internals, exec-reporting/core.js) do not depend on it.

   window.UFC_UI.esc(s)            — HTML-escape & < > " '  (attribute-safe)
   window.UFC_UI.MONTHS            — ['Jan', …, 'Dec']
   window.UFC_UI.ymLabel('2026-09')   → 'Sep-26'   (the one month format)
   window.UFC_UI.monthLabel(2026, 9)  → 'Sep-26'
   window.UFC_UI.money(n, opts)    — '$1,234' · negatives '($1,234)' · null '—'
                                     opts.cents → '$1,234.56' · opts.blank → text for null
                                     opts.zero → text for an amount that rounds to nothing
   window.UFC_UI.debounce(fn, ms)
   window.UFC_UI.emptyState({ title, body, actions: [{ label, href }] })
                                   — HTML for a page that has nothing to show yet
   window.UFC_UI.toast(message, kind)
   window.UFC_UI.debounce(fn, ms)   — trailing-edge debounce for search
                                      boxes that rebuild a whole tab
     kind: 'err' (default — most former alerts are blockers),
           'ok'   (green-teal accent, shorter life),
           'info' (neutral)

   Non-blocking replacement for alert(): the message appears as a
   card bottom-centre, stays long enough to read (errors longer),
   stacks up to 4, dismisses on click. Multi-line messages keep
   their line breaks. Include on any page whose controller calls
   UFC_UI.toast — before that controller.
   ============================================================ */
(function () {
  'use strict';
  if (window.UFC_UI) return;

  const NAVY = '#25273A', TEAL = '#0E7C7B', RED = '#CE181E', YEL = '#FFDF00';

  const css = `
  #ufc-toasts { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
    z-index: 100002; display: flex; flex-direction: column; gap: 10px; align-items: center;
    pointer-events: none; max-width: min(560px, calc(100vw - 32px)); }
  .ufc-toast { pointer-events: auto; cursor: pointer; box-sizing: border-box; width: 100%;
    background: ${NAVY}; color: #fff; padding: 13px 18px 13px 16px;
    border-left: 4px solid ${YEL}; box-shadow: 0 8px 30px rgba(37,39,58,.35);
    font-family: "Helvetica Neue", Arial, sans-serif; font-size: 13px; line-height: 1.5;
    white-space: pre-line; overflow-wrap: break-word;
    animation: ufc-toast-in .18s ease; }
  .ufc-toast.err  { border-left-color: ${RED}; }
  .ufc-toast.ok   { border-left-color: ${TEAL}; }
  .ufc-toast.out  { opacity: 0; transition: opacity .3s; }
  @keyframes ufc-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
  @media print { #ufc-toasts { display: none !important; } }
  `;

  let holder = null;
  function mount() {
    if (holder) return holder;
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
    holder = document.createElement('div'); holder.id = 'ufc-toasts';
    holder.setAttribute('role', 'status'); holder.setAttribute('aria-live', 'polite');
    document.body.appendChild(holder);
    return holder;
  }

  function toast(message, kind) {
    const k = kind || 'err';
    const life = k === 'ok' ? 4500 : k === 'info' ? 6000 : 9000;
    const h = mount();
    while (h.children.length >= 4) h.firstElementChild.remove();
    const el = document.createElement('div');
    el.className = 'ufc-toast ' + k;
    el.textContent = String(message == null ? '' : message);
    const kill = () => { el.classList.add('out'); setTimeout(() => el.remove(), 320); };
    el.addEventListener('click', kill);
    h.appendChild(el);
    setTimeout(kill, life);
    return el;
  }

  /** Trailing-edge debounce: the wrapped function runs once, `ms` after the
      last call. Used where a keystroke would otherwise rebuild a whole tab's
      innerHTML — the rebuild waits until typing pauses. */
  function debounce(fn, ms) {
    let t = null;
    return function () {
      const args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(() => { t = null; fn.apply(self, args); }, ms == null ? 150 : ms);
    };
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /* Months display as mmm-YY everywhere ("Sep-26"). Accepts 'YYYY-MM' or
     'YYYY-M'; anything else labels as a dash rather than throwing. */
  function monthLabel(year, month) {
    const y = +year, m = +month;
    if (!(m >= 1 && m <= 12) || !(y > 0)) return '—';
    return MONTHS[m - 1] + '-' + String(y).slice(-2);
  }
  function ymLabel(ym) {
    const p = /^(\d{4})-(\d{1,2})$/.exec(String(ym || ''));
    return p ? monthLabel(p[1], p[2]) : '—';
  }
  /* THE money format, for every page: dollars with thousands separators,
     a negative in parentheses (finance style), nothing-to-show as an
     em-dash. Before December 2026 a dozen pages each carried their own
     copy and between them used three different negative signs. A signed
     CHANGE ("+$500" / "−$500") is a different thing and pages still build
     those themselves; so do the compact $K / $M grids, which follow the
     same parentheses rule. store.fmtMoney gives the same text for code
     that runs where this file is not loaded. */
  const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const CENTS = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function money(n, opts) {
    const o = opts || {};
    if (n == null || n === '' || isNaN(n)) return o.blank != null ? o.blank : '—';
    const v = Number(n);
    if (o.zero != null && Math.abs(v) < (o.cents ? 0.005 : 0.5)) return o.zero;
    const digits = o.cents ? CENTS.format(Math.abs(v)) : WHOLE.format(Math.abs(Math.round(v)));
    const shown = '$' + digits;
    return (v < 0 && /[1-9]/.test(digits)) ? '(' + shown + ')' : shown;
  }

  /* An empty page should say why it is empty and what to do next, in the
     same voice everywhere — not a blank table or a row of zeros. */
  let emptyCss = false;
  function emptyState(o) {
    if (!emptyCss) {
      emptyCss = true;
      const st = document.createElement('style');
      st.textContent = `
      .ufc-empty { border: 1px dashed rgba(37,39,58,.28); background: #fff; padding: 28px 24px; margin: 8px 0 18px; text-align: center; }
      .ufc-empty h3 { margin: 0 0 6px; font-size: 15px; color: ${NAVY}; }
      .ufc-empty p { margin: 0 auto 12px; max-width: 560px; font-size: 13px; line-height: 1.5; color: #5a6070; }
      .ufc-empty a { display: inline-block; margin: 0 6px; padding: 8px 14px; background: ${NAVY}; color: #fff; text-decoration: none; font-size: 12px; font-weight: 700; letter-spacing: .04em; }
      .ufc-empty a.ghost { background: #fff; color: ${NAVY}; border: 1px solid ${NAVY}; }`;
      document.head.appendChild(st);
    }
    const acts = (o.actions || []).map((a, i) => '<a href="' + esc(a.href) + '"' + (i ? ' class="ghost"' : '') + '>' + esc(a.label) + '</a>').join('');
    return '<div class="ufc-empty" role="status"><h3>' + esc(o.title || 'Nothing here yet') + '</h3>' +
      (o.body ? '<p>' + esc(o.body) + '</p>' : '') + acts + '</div>';
  }

  /* A write refused because the tool is in maintenance mode (store.js
     assertWritable) must never fail silently. Most buttons catch the error
     and toast it themselves; this catches the ones that do not, so the
     person always sees why nothing was saved. */
  const onMaintenance = (err, ev) => {
    if (!err || err.code !== 'MAINTENANCE') return;
    try { toast(err.message); } catch (e) {}
    if (ev && ev.preventDefault) ev.preventDefault();
  };
  try {
    window.addEventListener('error', (ev) => onMaintenance(ev.error, ev));
    window.addEventListener('unhandledrejection', (ev) => onMaintenance(ev.reason, ev));
  } catch (e) {}

  window.UFC_UI = { toast, debounce, esc, MONTHS, monthLabel, ymLabel, money, emptyState };
})();
