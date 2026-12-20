// Shared helpers for the phone app and admin panel.
const TL = {
  async api(path, { method = 'GET', body } = {}) {
    const res = await fetch('/api' + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    if (res.status === 401) { location.href = '/?next=' + encodeURIComponent(location.pathname); throw new Error('Signed out'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  },

  esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  // Pretty-print E.164 numbers for common countries.
  fmt(e164) {
    const s = String(e164 || '');
    let m;
    if ((m = s.match(/^\+614(\d{2})(\d{3})(\d{3})$/))) return `04${m[1]} ${m[2]} ${m[3]}`;
    if ((m = s.match(/^\+61([2378])(\d{4})(\d{4})$/))) return `(0${m[1]}) ${m[2]} ${m[3]}`;
    if ((m = s.match(/^\+1(\d{3})(\d{3})(\d{4})$/))) return `(${m[1]}) ${m[2]}-${m[3]}`;
    if ((m = s.match(/^\+447(\d{3})(\d{6})$/))) return `07${m[1]} ${m[2]}`;
    return s;
  },
  fmtIntl(e164) {
    const s = String(e164 || '');
    let m;
    if ((m = s.match(/^\+61(4\d{2})(\d{3})(\d{3})$/))) return `+61 ${m[1]} ${m[2]} ${m[3]}`;
    if ((m = s.match(/^\+1(\d{3})(\d{3})(\d{4})$/))) return `+1 ${m[1]} ${m[2]} ${m[3]}`;
    return s;
  },

  money(cents, currency = 'AUD') {
    return new Intl.NumberFormat('en-AU', { style: 'currency', currency }).format((cents || 0) / 100);
  },

  // SQLite stores UTC "YYYY-MM-DD HH:MM:SS".
  date(s) {
    if (!s) return null;
    const t = String(s);
    return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z');
  },
  when(s) {
    const d = TL.date(s); if (!d) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (sameDay) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' });
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  },
  duration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  },

  toast(msg, kind = '') {
    let el = document.getElementById('tl-toast');
    if (!el) { el = document.createElement('div'); el.id = 'tl-toast'; document.body.appendChild(el); }
    el.textContent = msg; el.className = 'show ' + kind;
    clearTimeout(el._t); el._t = setTimeout(() => (el.className = ''), 3200);
  },

  async logout() { await TL.api('/logout', { method: 'POST', body: {} }).catch(() => {}); location.href = '/'; },
};
