// TrickLine phone app
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const view = $('#view');
  const sheet = $('#sheet');
  const { esc, fmt, api } = TL;

  const ICON = {
    phone: '<svg viewBox="0 0 24 24"><path d="M6.6 10.8a15.1 15.1 0 006.6 6.6l2.2-2.2a1 1 0 011-.25 11.4 11.4 0 003.6.57 1 1 0 011 1V20a1 1 0 01-1 1A17 17 0 013 4a1 1 0 011-1h3.5a1 1 0 011 1c0 1.25.2 2.45.57 3.57a1 1 0 01-.25 1z"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    send: '<svg viewBox="0 0 24 24"><path d="M12 4l7 7h-5v9h-4v-9H5z"/></svg>',
    compose: '<svg viewBox="0 0 24 24"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 00-3-3L5 17v3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
    del: '<svg viewBox="0 0 24 24"><path d="M9 5h11a1 1 0 011 1v12a1 1 0 01-1 1H9l-6-7z M12 9l6 6 M18 9l-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>',
    out: '<svg class="dir-icon" viewBox="0 0 24 24"><path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    in: '<svg class="dir-icon" viewBox="0 0 24 24"><path d="M17 7L7 17M15 17H7V9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M12 15a3 3 0 003-3V6a3 3 0 00-6 0v6a3 3 0 003 3zm5-3a5 5 0 01-10 0H5a7 7 0 006 6.9V21h2v-2.1A7 7 0 0019 12z"/></svg>',
    pad: '<svg viewBox="0 0 24 24"><g><circle cx="6" cy="5" r="2"/><circle cx="12" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="6" cy="11" r="2"/><circle cx="12" cy="11" r="2"/><circle cx="18" cy="11" r="2"/><circle cx="6" cy="17" r="2"/><circle cx="12" cy="17" r="2"/><circle cx="18" cy="17" r="2"/></g></svg>',
    speaker: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9zm12.5 3A4.5 4.5 0 0014 8v8a4.5 4.5 0 002.5-4zM14 3.2v2.1a7 7 0 010 13.4v2.1a9 9 0 000-17.6z"/></svg>',
  };

  const state = { me: null, numberId: null, tab: 'keypad', dial: '', threadPeer: null, unread: 0, device: null, call: null };
  const current = () => state.me?.numbers.find((n) => n.id === state.numberId);
  const initials = (peer) => '#';

  // ---------- boot ----------
  async function boot() {
    try { state.me = await api('/client/me'); } catch { return; }
    const saved = +localStorage.getItem('tl_line');
    state.numberId = (state.me.numbers.find((n) => n.id === saved) || state.me.numbers[0])?.id || null;
    $('#carrier').textContent = state.me.business.name;
    document.title = state.me.business.name + ' Phone';
    renderLine();
    tick(); setInterval(tick, 15000);
    connectEvents();
    if (state.me.browserCalling) setupTwilio();
    switchTab(location.hash.slice(1) || (state.numberId ? 'keypad' : 'account'));
    refreshUnread();
  }
  function tick() { $('#clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M/i, ''); }

  function renderLine() {
    const n = current();
    $('#lineLabel').textContent = n ? fmt(n.e164) + (n.label ? ` · ${n.label}` : '') : 'No number yet';
  }
  $('#linePicker').addEventListener('click', (e) => {
    const menu = $('#pickerMenu');
    if (!menu.hidden) { menu.hidden = true; return; }
    const r = e.currentTarget.getBoundingClientRect();
    menu.innerHTML = state.me.numbers.map((n) => `<button data-id="${n.id}" class="${n.id === state.numberId ? 'on' : ''}">
        <b>${esc(fmt(n.e164))}</b><small>${esc(n.label || n.locality || n.country)}</small></button>`).join('')
      + (state.me.business.selfServe ? '<button data-store="1"><b>+ Get another number</b><small>Rent a new line</small></button>' : '');
    menu.style.top = r.bottom + 6 + 'px';
    menu.style.left = Math.max(8, r.left + r.width / 2 - 120) + 'px';
    menu.hidden = false;
  });
  $('#pickerMenu').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#pickerMenu').hidden = true;
    if (b.dataset.store) return openStore();
    state.numberId = +b.dataset.id; localStorage.setItem('tl_line', state.numberId);
    renderLine(); switchTab(state.tab); refreshUnread();
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#pickerMenu, #linePicker')) $('#pickerMenu').hidden = true; });

  // ---------- tabs ----------
  document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  function switchTab(tab) {
    if (!['keypad', 'recents', 'messages', 'account'].includes(tab)) tab = 'keypad';
    state.tab = tab; history.replaceState(null, '', '#' + tab);
    document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    closeSheet();
    if (!state.numberId && tab !== 'account') return renderNoNumber();
    ({ keypad: renderKeypad, recents: renderRecents, messages: renderThreads, account: renderAccount })[tab]();
  }
  function renderNoNumber() {
    view.innerHTML = `<div class="empty"><p>You don't have a phone number yet.</p>
      ${state.me.business.selfServe ? '<button class="btn primary" id="getNum">Get a number</button>' : '<p>Contact us to get one assigned.</p>'}</div>`;
    $('#getNum')?.addEventListener('click', openStore);
  }

  // ---------- keypad ----------
  const KEYS = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']];
  function renderKeypad() {
    view.innerHTML = `<div class="keypad-wrap">
      <div class="dial-display" id="dialDisplay"></div>
      <div class="dial-hint" id="dialHint"></div>
      <div class="keys">${KEYS.map(([d, l]) => `<button class="key" data-k="${d}"><b>${d}</b><span>${l}</span></button>`).join('')}</div>
      <div class="dial-actions">
        <button class="icon-btn" id="dialMsg" title="Message">${ICON.compose}</button>
        <button class="call-btn" id="dialCall" aria-label="Call">${ICON.phone}</button>
        <button class="icon-btn" id="dialDel" aria-label="Delete">${ICON.del}</button>
      </div></div>`;
    const show = () => {
      $('#dialDisplay').textContent = state.dial;
      $('#dialHint').textContent = state.dial ? `Calling from ${fmt(current().e164)}` : '';
    };
    show();
    view.querySelectorAll('.key').forEach((k) => {
      let timer;
      k.addEventListener('pointerdown', () => { timer = setTimeout(() => { if (k.dataset.k === '0') { state.dial += '+'; show(); timer = 'long'; } }, 550); });
      k.addEventListener('click', () => { if (timer !== 'long') { state.dial += k.dataset.k; show(); } clearTimeout(timer); timer = null; });
    });
    $('#dialDel').addEventListener('click', () => { state.dial = state.dial.slice(0, -1); show(); });
    $('#dialCall').addEventListener('click', () => { if (state.dial) placeCall(state.dial); });
    $('#dialMsg').addEventListener('click', () => openThread(state.dial || null));
  }
  document.addEventListener('keydown', (e) => {
    if (state.tab !== 'keypad' || !sheet.hidden || !$('#callscreen').hidden || e.target.matches('input,textarea')) return;
    if (/^[0-9*#+]$/.test(e.key)) { state.dial += e.key; renderKeypad(); }
    else if (e.key === 'Backspace') { state.dial = state.dial.slice(0, -1); renderKeypad(); }
    else if (e.key === 'Enter' && state.dial) placeCall(state.dial);
  });

  // ---------- recents ----------
  async function renderRecents() {
    view.innerHTML = '<h1 class="title">Recents</h1><div id="callList"></div>';
    const calls = await api('/client/calls?numberId=' + state.numberId);
    if (state.tab !== 'recents') return;
    $('#callList').innerHTML = calls.length ? calls.map((c) => {
      const missed = c.status === 'missed' || c.status === 'declined';
      return `<button class="row-btn" data-peer="${esc(c.peer)}">
        ${c.direction === 'out' ? ICON.out : ICON.in}
        <div class="row-main"><div class="row-name ${missed ? 'missed' : ''}">${esc(fmt(c.peer))}</div>
        <div class="row-sub">${c.direction === 'out' ? 'Outgoing' : missed ? 'Missed' : 'Incoming'}${c.duration_sec ? ' · ' + TL.duration(c.duration_sec) : ''}</div></div>
        <span class="row-time">${esc(TL.when(c.created_at))}</span></button>`;
    }).join('') : '<div class="empty">No calls yet</div>';
    view.querySelectorAll('[data-peer]').forEach((b) => b.addEventListener('click', () => placeCall(b.dataset.peer)));
  }

  // ---------- messages ----------
  async function renderThreads() {
    view.innerHTML = `<div class="list-head"><h1 class="title">Messages</h1><button class="compose-btn" id="newMsg" aria-label="New message">${ICON.compose}</button></div>
      <input class="search" id="threadSearch" placeholder="Search" type="search"><div id="threadList"></div>`;
    $('#newMsg').addEventListener('click', () => openThread(null));
    const threads = await api('/client/threads?numberId=' + state.numberId);
    if (state.tab !== 'messages') return;
    const draw = (q = '') => {
      const list = threads.filter((t) => !q || t.peer.includes(q.replace(/\D/g, '')) || t.body.toLowerCase().includes(q.toLowerCase()));
      $('#threadList').innerHTML = list.length ? list.map((t) => `<button class="row-btn" data-peer="${esc(t.peer)}">
        ${t.unread ? '<span class="unread-dot"></span>' : '<span style="width:10px"></span>'}
        <div class="avatar">${initials(t.peer)}</div>
        <div class="row-main"><div class="row-top"><span class="row-name">${esc(fmt(t.peer))}</span><span class="row-time">${esc(TL.when(t.created_at))}</span></div>
        <div class="row-sub">${t.direction === 'out' ? 'You: ' : ''}${esc(t.body)}</div></div></button>`).join('')
        : `<div class="empty">${q ? 'No matches' : 'No messages yet.<br>Tap the pencil to start one.'}</div>`;
      view.querySelectorAll('#threadList [data-peer]').forEach((b) => b.addEventListener('click', () => openThread(b.dataset.peer)));
    };
    draw();
    $('#threadSearch').addEventListener('input', (e) => draw(e.target.value));
  }

  function openSheet(html) { sheet.innerHTML = html; sheet.hidden = false; }
  function closeSheet() { sheet.hidden = true; sheet.innerHTML = ''; state.threadPeer = null; }

  async function openThread(peer) {
    state.threadPeer = peer;
    openSheet(`<div class="sheet-head"><button class="back" id="back">${ICON.back}Back</button>
        <div class="sheet-title" id="threadTitle">${peer ? esc(fmt(peer)) + '<small>' + esc(TL.fmtIntl(peer)) + '</small>' : 'New message'}</div>
        ${peer ? `<button class="head-call" id="threadCall" aria-label="Call">${ICON.phone}</button>` : ''}</div>
      ${peer ? '' : '<div class="to-field"><span style="color:var(--muted)">To:</span><input id="toInput" inputmode="tel" placeholder="Phone number" autocomplete="off"></div>'}
      <div class="sheet-body"><div class="bubbles" id="bubbles"></div></div>
      <form class="composer" id="composer"><textarea id="msgInput" rows="1" placeholder="Text message"></textarea>
        <button class="send" id="sendBtn" disabled aria-label="Send">${ICON.send}</button></form>`);
    $('#back').addEventListener('click', () => { closeSheet(); if (state.tab === 'messages') renderThreads(); });
    $('#threadCall')?.addEventListener('click', () => placeCall(peer));
    const input = $('#msgInput'), send = $('#sendBtn');
    const canSend = () => { send.disabled = !input.value.trim() || (!state.threadPeer && !$('#toInput')?.value.trim()); };
    input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(120, input.scrollHeight) + 'px'; canSend(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
    $('#toInput')?.addEventListener('input', canSend);
    $('#composer').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (send.disabled) return;
      const to = state.threadPeer || $('#toInput').value;
      const body = input.value;
      send.disabled = true;
      try {
        const msg = await api('/client/messages', { method: 'POST', body: { numberId: state.numberId, to, body } });
        input.value = ''; input.style.height = 'auto';
        if (!state.threadPeer) { openThread(msg.peer); return; }
        loadBubbles();
      } catch (err) { TL.toast(err.message, 'error'); canSend(); }
    });
    if (peer) loadBubbles(); else $('#toInput').focus();
  }

  async function loadBubbles() {
    const peer = state.threadPeer; if (!peer) return;
    const msgs = await api(`/client/messages?numberId=${state.numberId}&peer=${encodeURIComponent(peer)}`);
    if (state.threadPeer !== peer) return;
    let lastDay = '';
    $('#bubbles').innerHTML = msgs.map((m, i) => {
      const d = TL.date(m.created_at);
      const day = d.toDateString();
      const sep = day !== lastDay ? `<div class="day-sep">${d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' })} ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>` : '';
      lastDay = day;
      const isLastOut = m.direction === 'out' && !msgs.slice(i + 1).some((x) => x.direction === 'out');
      const status = isLastOut ? `<div class="msg-status">${m.status === 'failed' ? 'Not delivered' : m.status === 'delivered' ? 'Delivered' : 'Sent'}</div>` : '';
      return `${sep}<div class="bubble ${m.direction} ${m.status === 'failed' ? 'failed' : ''}">${esc(m.body)}</div>${status}`;
    }).join('');
    const body = sheet.querySelector('.sheet-body'); body.scrollTop = body.scrollHeight;
    if (msgs.some((m) => m.direction === 'in' && !m.is_read)) {
      await api('/client/messages/read', { method: 'POST', body: { numberId: state.numberId, peer } });
      refreshUnread();
    }
  }

  async function refreshUnread() {
    if (!state.numberId) return;
    const threads = await api('/client/threads?numberId=' + state.numberId).catch(() => []);
    const n = threads.reduce((a, t) => a + t.unread, 0);
    const b = $('#msgBadge'); b.hidden = !n; b.textContent = n > 99 ? '99+' : n;
  }

  // ---------- account ----------
  async function renderAccount() {
    const [me, billing] = await Promise.all([api('/client/me'), api('/client/billing')]);
    state.me = me;
    if (state.tab !== 'account') return;
    const cur = me.business.currency;
    const n = current();
    view.innerHTML = `<h1 class="title">Account</h1>
      ${n ? `<div class="card"><h3>This line</h3><div class="big-number">${esc(TL.fmtIntl(n.e164))}</div>
        <div class="kv"><span>Type</span><span>${esc(n.type === 'mobile' ? 'Mobile' : 'Landline')} · ${esc(n.country)}</span></div>
        <div class="kv"><span>Plan</span><span>${TL.money(n.price_monthly_cents, cur)} / month</span></div>
        <div class="kv"><span>Next bill</span><span>${n.next_bill_at ? TL.date(n.next_bill_at).toLocaleDateString() : '—'}</span></div></div>` : ''}
      <div class="card"><h3>Balance</h3><div class="big-number">${TL.money(billing.balanceCents, cur)}</div>
        <div class="row-sub" style="margin-bottom:8px">${billing.balanceCents > 0 ? 'Amount owing' : 'All paid up'}</div>
        <div class="kv"><span>Text out</span><span>${TL.money(me.pricing.smsOutCents, cur)}</span></div>
        <div class="kv"><span>Text in</span><span>${TL.money(me.pricing.smsInCents, cur)}</span></div>
        <div class="kv"><span>Calls</span><span>${TL.money(me.pricing.callPerMinCents, cur)} / min</span></div></div>
      <div class="card"><h3>Recent charges</h3>${billing.ledger.slice(0, 12).map((l) => `<div class="ledger-row">
          <div>${esc(l.description || l.kind)}<small>${esc(TL.when(l.created_at))}</small></div>
          <div class="${l.amount_cents < 0 ? 'neg' : ''}">${TL.money(l.amount_cents, cur)}</div></div>`).join('') || '<div class="row-sub">Nothing yet</div>'}</div>
      <div class="card"><h3>Profile</h3>
        <div class="kv"><span>Name</span><span>${esc(me.user.name)}</span></div>
        <div class="kv"><span>Email</span><span>${esc(me.user.email)}</span></div>
        <div class="kv"><span>Status</span><span>${me.user.verified ? '<span class="pill ok">Verified</span>' : '<span class="pill warn">Pending verification</span>'}</span></div>
        <div style="margin-top:12px">${me.business.selfServe ? `<button class="btn primary" id="getNum">${me.numbers.length ? 'Get another number' : 'Get a number'}</button>` : ''}
        <button class="btn danger" id="logout">Sign out</button></div></div>
      ${me.provider === 'mock' ? '<p class="row-sub" style="text-align:center;padding:0 20px 20px">Test mode: numbers are simulated and no real calls or texts are sent.</p>' : ''}`;
    $('#getNum')?.addEventListener('click', openStore);
    $('#logout').addEventListener('click', TL.logout);
  }

  // ---------- number store ----------
  function openStore() {
    const cur = state.me.business.currency;
    openSheet(`<div class="sheet-head"><button class="back" id="back">${ICON.back}Back</button><div class="sheet-title">Get a number</div></div>
      <div class="sheet-body">
        ${state.me.user.verified ? '' : '<div class="card" style="margin:0 0 12px"><span class="pill warn">Verification needed</span><p class="row-sub" style="white-space:normal">Your account must be verified before you can rent a number. We\'ll contact you to confirm your details.</p></div>'}
        <div class="store-filters">
          <select id="sCountry"><option value="AU">Australia</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option></select>
          <select id="sType"><option value="mobile">Mobile</option><option value="local">Landline</option></select>
          <input id="sArea" placeholder="Area code" inputmode="numeric"><input id="sContains" placeholder="Contains digits" inputmode="numeric">
        </div>
        <button class="btn primary" id="sGo">Search</button>
        <div id="sResults" style="margin-top:10px"></div></div>`);
    $('#back').addEventListener('click', closeSheet);
    const search = async () => {
      $('#sResults').innerHTML = '<div class="row-sub">Searching…</div>';
      try {
        const q = new URLSearchParams({ country: $('#sCountry').value, type: $('#sType').value, areaCode: $('#sArea').value, contains: $('#sContains').value });
        const list = await api('/client/store/search?' + q);
        $('#sResults').innerHTML = list.map((n, i) => `<div class="store-item"><div><b>${esc(fmt(n.e164))}</b><div class="row-sub">${esc(n.locality || '')} · ${TL.money(n.priceMonthlyCents, cur)}/mo</div></div>
          <button class="btn primary" data-i="${i}" ${state.me.user.verified ? '' : 'disabled'}>Rent</button></div>`).join('') || '<div class="row-sub">No numbers found. Try another area code.</div>';
        $('#sResults').querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', async () => {
          const n = list[+b.dataset.i];
          if (!confirm(`Rent ${fmt(n.e164)} for ${TL.money(n.priceMonthlyCents, cur)} a month? The first month is charged now.`)) return;
          b.disabled = true;
          try {
            const num = await api('/client/store/rent', { method: 'POST', body: { e164: n.e164, country: n.country, type: n.type, locality: n.locality } });
            state.me = await api('/client/me');
            state.numberId = num.id; localStorage.setItem('tl_line', num.id);
            renderLine(); TL.toast('Your new number is ready'); switchTab('keypad');
          } catch (err) { TL.toast(err.message, 'error'); b.disabled = false; }
        }));
      } catch (err) { $('#sResults').innerHTML = `<div class="row-sub">${esc(err.message)}</div>`; }
    };
    $('#sGo').addEventListener('click', search);
  }

  // ---------- calling ----------
  const cs = $('#callscreen');
  function showCall({ peer, stateText }) {
    $('#callAvatar').textContent = '#';
    $('#callPeer').textContent = fmt(peer);
    $('#callState').textContent = stateText;
    cs.hidden = false;
  }
  function inCallControls(onEnd) {
    let muted = false;
    $('#callMid').innerHTML = `
      <button class="call-tool" id="cMute"><i>${ICON.mute}</i>mute</button>
      <button class="call-tool" id="cPad"><i>${ICON.pad}</i>keypad</button>
      <button class="call-tool" id="cSpk"><i>${ICON.speaker}</i>speaker</button>`;
    $('#callActions').innerHTML = `<div><button class="end-btn" id="cEnd" aria-label="End call">${ICON.phone}</button><div class="call-label">End</div></div>`;
    $('#cMute').addEventListener('click', (e) => { muted = !muted; e.currentTarget.classList.toggle('on', muted); state.call?.mute?.(muted); });
    $('#cSpk').addEventListener('click', (e) => e.currentTarget.classList.toggle('on'));
    $('#cPad').addEventListener('click', () => {
      const d = prompt('Send keypad tones (e.g. 1 or 123#)');
      if (d && state.call?.sendDigits) state.call.sendDigits(d.replace(/[^0-9*#]/g, ''));
    });
    $('#cEnd').addEventListener('click', onEnd);
  }
  function startTimer() {
    const t0 = Date.now();
    clearInterval(state.timer);
    state.timer = setInterval(() => { $('#callState').textContent = TL.duration((Date.now() - t0) / 1000); }, 500);
    return () => (Date.now() - t0) / 1000;
  }
  function endCallUI(text = 'Call ended') {
    clearInterval(state.timer);
    $('#callState').textContent = text;
    $('#callMid').innerHTML = ''; $('#callActions').innerHTML = '';
    setTimeout(() => { cs.hidden = true; state.call = null; if (state.tab === 'recents') renderRecents(); }, 900);
  }

  async function placeCall(raw) {
    if (!state.numberId) return;
    if (/^(000|112|911|999|106)$/.test(String(raw).replace(/\D/g, ''))) {
      TL.toast('Emergency calls aren\'t supported on this line. Use a mobile or landline phone.', 'error'); return;
    }
    if (state.me.browserCalling && state.device) return placeTwilioCall(raw);
    if (state.me.provider !== 'mock') { TL.toast('Calling is not set up yet for this line', 'error'); return; }
    // Mock call: simulated pickup after ~2s.
    let call;
    try { call = await api('/client/calls/start', { method: 'POST', body: { numberId: state.numberId, to: raw } }); }
    catch (err) { TL.toast(err.message, 'error'); return; }
    state.dial = '';
    showCall({ peer: call.peer, stateText: 'calling…' });
    let elapsed = () => 0, ended = false;
    const pickup = setTimeout(() => { if (!ended) elapsed = startTimer(); }, 2000);
    state.call = {};
    inCallControls(async () => {
      ended = true; clearTimeout(pickup);
      const dur = elapsed();
      endCallUI();
      await api(`/client/calls/${call.id}/end`, { method: 'POST', body: { status: dur > 0 ? 'completed' : 'missed', durationSec: dur } }).catch(() => {});
    });
  }

  function showIncoming({ peer, onAnswer, onDecline }) {
    showCall({ peer, stateText: 'incoming call…' });
    $('#callMid').innerHTML = '';
    $('#callActions').innerHTML = `
      <div><button class="end-btn" id="cDecline" aria-label="Decline">${ICON.phone}</button><div class="call-label">Decline</div></div>
      <div><button class="end-btn answer-btn pulse" id="cAnswer" aria-label="Accept">${ICON.phone}</button><div class="call-label">Accept</div></div>`;
    $('#cDecline').addEventListener('click', onDecline);
    $('#cAnswer').addEventListener('click', onAnswer);
  }

  function handleMockIncoming(call) {
    if (!cs.hidden) return; // already on a call
    let done = false;
    const missTimer = setTimeout(async () => {
      if (done) return; done = true; endCallUI('Missed call');
      await api(`/client/calls/${call.id}/end`, { method: 'POST', body: { status: 'missed' } }).catch(() => {});
    }, 25000);
    showIncoming({
      peer: call.peer,
      onDecline: async () => {
        if (done) return; done = true; clearTimeout(missTimer); endCallUI('Declined');
        await api(`/client/calls/${call.id}/end`, { method: 'POST', body: { status: 'declined' } }).catch(() => {});
      },
      onAnswer: async () => {
        if (done) return; done = true; clearTimeout(missTimer);
        await api(`/client/calls/${call.id}/answer`, { method: 'POST', body: {} }).catch(() => {});
        state.call = {};
        const elapsed = startTimer();
        inCallControls(async () => {
          const dur = elapsed(); endCallUI();
          await api(`/client/calls/${call.id}/end`, { method: 'POST', body: { status: 'completed', durationSec: dur } }).catch(() => {});
        });
      },
    });
  }

  // ---------- Twilio Voice (live mode) ----------
  function setupTwilio() {
    const s = document.createElement('script');
    s.src = '/vendor/twilio-voice.min.js';
    s.onload = async () => {
      try {
        const { token } = await api('/client/voice/token');
        const device = new Twilio.Device(token, { closeProtection: true, codecPreferences: ['opus', 'pcmu'] });
        device.on('tokenWillExpire', async () => device.updateToken((await api('/client/voice/token')).token));
        device.on('incoming', (call) => {
          if (!cs.hidden) { call.reject(); return; }
          state.call = call;
          showIncoming({
            peer: call.parameters.From,
            onDecline: () => { call.reject(); endCallUI('Declined'); },
            onAnswer: () => { call.accept(); },
          });
          call.on('accept', () => { const el = startTimer(); inCallControls(() => call.disconnect()); });
          call.on('disconnect', () => endCallUI());
          call.on('cancel', () => endCallUI('Missed call'));
        });
        device.on('error', (e) => TL.toast('Phone error: ' + e.message, 'error'));
        await device.register();
        state.device = device;
      } catch (e) { TL.toast('Could not connect the phone line: ' + e.message, 'error'); }
    };
    document.head.appendChild(s);
  }
  async function placeTwilioCall(raw) {
    state.dial = '';
    showCall({ peer: raw, stateText: 'calling…' });
    try {
      const call = await state.device.connect({ params: { To: raw, NumberId: String(state.numberId) } });
      state.call = call;
      inCallControls(() => call.disconnect());
      call.on('accept', () => startTimer());
      call.on('disconnect', () => endCallUI());
      call.on('error', (e) => { TL.toast(e.message, 'error'); endCallUI('Call failed'); });
    } catch (e) { TL.toast(e.message, 'error'); endCallUI('Call failed'); }
  }

  // ---------- live updates (asks for anything new every few seconds while open) ----------
  function connectEvents() {
    let cursor = null, timer = null, busy = false;
    const poll = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const q = cursor ? `?m=${cursor.m}&c=${cursor.c}` : '';
        const r = await api('/client/updates' + q);
        if (cursor) {
          for (const m of r.messages) onMessage(m);
          for (const c of r.calls) onCall(c);
        }
        cursor = r.cursor;
      } catch { /* offline for a moment: try again next time */ }
      busy = false;
    };
    poll();
    timer = setInterval(poll, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }
  function onMessage(m) {
    if (m.number_id !== state.numberId) { TL.toast(`New message on another line from ${fmt(m.peer)}`); return; }
    if (state.threadPeer === m.peer) loadBubbles();
    else { refreshUnread(); TL.toast(`${fmt(m.peer)}: ${m.body.slice(0, 80)}`); if (state.tab === 'messages' && sheet.hidden) renderThreads(); }
  }
  function onCall(c) {
    if (c.direction === 'in' && c.status === 'ringing' && !state.me.browserCalling) handleMockIncoming(c);
    else if (state.tab === 'recents') renderRecents();
  }

  boot();
})();
