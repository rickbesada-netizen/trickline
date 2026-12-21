// TrickLine admin panel
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const page = $('#page');
  const { esc, fmt, api, money: m } = TL;
  let settings = {};
  let overview = {};
  const money = (c) => m(c, settings.currency || 'AUD');
  const toCents = (v) => Math.round(parseFloat(String(v).replace(/[^\d.-]/g, '')) * 100);
  const dollars = (c) => ((c || 0) / 100).toFixed(2);

  // ---------- modal ----------
  function modal(html, bind) {
    $('#modal').innerHTML = html; $('#modalBg').hidden = false;
    bind?.($('#modal'));
    $('#modal').querySelector('[data-close]')?.addEventListener('click', closeModal);
    $('#modal').querySelector('input, select')?.focus();
  }
  function closeModal() { $('#modalBg').hidden = true; $('#modal').innerHTML = ''; }
  $('#modalBg').addEventListener('click', (e) => { if (e.target.id === 'modalBg') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  const act = (fn) => async (e) => {
    const b = e?.currentTarget; if (b) b.disabled = true;
    try { await fn(e); } catch (err) { TL.toast(err.message, 'error'); } finally { if (b && document.contains(b)) b.disabled = false; }
  };

  // ---------- routing ----------
  const PAGES = { overview: renderOverview, numbers: renderNumbers, clients: renderClients, activity: renderActivity, settings: renderSettings, test: renderTest };
  $('#nav').addEventListener('click', (e) => { const a = e.target.closest('a'); if (a) go(a.dataset.page); });
  function go(p) {
    if (!PAGES[p]) p = 'overview';
    location.hash = p;
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.page === p));
    page.innerHTML = '<p class="muted">Loading…</p>';
    PAGES[p]().catch((err) => { page.innerHTML = `<p class="muted">${esc(err.message)}</p>`; });
  }

  function showMode(providerName) {
    const live = providerName !== 'mock';
    $('#mode').textContent = live ? 'Live · Twilio' : 'Test mode (simulated)';
    $('#mode').classList.toggle('live', live);
    $('#testNav').hidden = live;
  }

  async function boot() {
    const s = await api('/session');
    if (!s.user || s.user.role !== 'admin') { location.href = '/?next=/admin'; return; }
    [settings, overview] = await Promise.all([api('/admin/settings'), api('/admin/overview')]);
    $('#bizName').textContent = settings.business_name;
    showMode(overview.provider);
    go(location.hash.slice(1));
  }

  // ---------- overview ----------
  async function renderOverview() {
    overview = await api('/admin/overview');
    const o = overview;
    const margin = o.monthlyRevenueCents - o.monthlyCostCents;
    page.innerHTML = `<h1>Overview</h1><p class="lead">Your number rental business at a glance.</p>
      ${o.provider === 'mock' ? `<div class="note"><b>You're in test mode.</b> Numbers are simulated and nothing is charged by a provider. To use real numbers, connect your Twilio account in <a href="#settings" style="color:var(--accent)">Settings → Phone service</a>.</div>` : ''}
      <div class="stats">
        <div class="stat"><span>Monthly rental revenue</span><b>${money(o.monthlyRevenueCents)}</b></div>
        <div class="stat"><span>Monthly number cost</span><b>${money(o.monthlyCostCents)}</b></div>
        <div class="stat"><span>Rental margin</span><b style="color:${margin >= 0 ? 'var(--accent)' : 'var(--red)'}">${money(margin)}</b></div>
        <div class="stat"><span>Owed by clients</span><b>${money(o.outstandingCents)}</b></div>
        <div class="stat"><span>Clients</span><b>${o.clients}</b></div>
        <div class="stat"><span>Numbers rented / in stock</span><b>${o.numbersAssigned} / ${o.numbersInStock}</b></div>
        <div class="stat"><span>Texts (30 days)</span><b>${o.messages30d}</b></div>
        <div class="stat"><span>Calls (30 days)</span><b>${o.calls30d}</b></div>
      </div>
      <div class="actions"><button class="btn primary" id="qBuy">Buy numbers</button><button class="btn" id="qClient">Add client</button></div>`;
    $('#qBuy').addEventListener('click', openBuy);
    $('#qClient').addEventListener('click', () => openAddClient());
  }

  // ---------- numbers ----------
  async function renderNumbers() {
    const [nums, clients] = await Promise.all([api('/admin/numbers'), api('/admin/clients')]);
    page.innerHTML = `<div class="head"><div><h1>Numbers</h1><p class="lead">Numbers you own, who's renting them, and what you charge.</p></div>
      <button class="btn primary" id="buy">Buy numbers</button></div>
      <div class="panel"><table><thead><tr><th>Number</th><th>Type</th><th>Client</th><th>Your cost</th><th>Price</th><th>Next bill</th><th></th></tr></thead><tbody>
      ${nums.map((n) => `<tr>
        <td><b>${esc(fmt(n.e164))}</b><div class="muted mono">${esc(n.e164)}${n.label ? ' · ' + esc(n.label) : ''}</div></td>
        <td>${n.type === 'mobile' ? 'Mobile' : 'Landline'} · ${esc(n.country)}<div class="muted">${esc(n.locality || '')}</div></td>
        <td>${n.client_id ? `${esc(n.client_name)}<div class="muted">${esc(n.client_email)}</div>` : '<span class="pill info">In stock</span>'}</td>
        <td class="num">${money(n.cost_monthly_cents)}</td>
        <td class="num">${money(n.price_monthly_cents)}</td>
        <td class="muted">${n.next_bill_at ? TL.date(n.next_bill_at).toLocaleDateString() : '—'}</td>
        <td><div class="actions">
          ${n.client_id ? `<button class="btn sm" data-unassign="${n.id}">Unassign</button>` : `<button class="btn sm primary" data-assign="${n.id}">Assign</button>`}
          <button class="btn sm" data-edit="${n.id}">Edit</button>
          <button class="btn sm danger" data-release="${n.id}">Release</button></div></td></tr>`).join('')
        || '<tr><td colspan="7" class="empty">No numbers yet. Click <b>Buy numbers</b> to get your first one.</td></tr>'}
      </tbody></table></div>`;
    $('#buy').addEventListener('click', openBuy);
    const byId = (id) => nums.find((n) => n.id === +id);
    page.querySelectorAll('[data-assign]').forEach((b) => b.addEventListener('click', () => openAssign(byId(b.dataset.assign), clients)));
    page.querySelectorAll('[data-unassign]').forEach((b) => b.addEventListener('click', act(async () => {
      const n = byId(b.dataset.unassign);
      if (!confirm(`Take ${fmt(n.e164)} back from ${n.client_name}? They'll lose access to it and billing stops.`)) return;
      await api(`/admin/numbers/${n.id}/unassign`, { method: 'POST', body: {} });
      TL.toast('Number unassigned'); renderNumbers();
    })));
    page.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openEditNumber(byId(b.dataset.edit))));
    page.querySelectorAll('[data-release]').forEach((b) => b.addEventListener('click', act(async () => {
      const n = byId(b.dataset.release);
      if (!confirm(`Release ${fmt(n.e164)} back to the provider? You'll stop paying for it, the client loses it, and you may not get it back.`)) return;
      await api(`/admin/numbers/${n.id}`, { method: 'DELETE' });
      TL.toast('Number released'); renderNumbers();
    })));
  }

  function openBuy() {
    modal(`<h3>Buy numbers</h3>
      <div class="grid2">
        <label class="f">Country<select id="bCountry"><option value="AU">Australia</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option></select></label>
        <label class="f">Type<select id="bType"><option value="mobile">Mobile</option><option value="local">Landline (local)</option></select></label>
        <label class="f">Area code<input id="bArea" placeholder="optional" inputmode="numeric"></label>
        <label class="f">Contains digits<input id="bContains" placeholder="optional" inputmode="numeric"></label>
        <label class="f">Your cost / month (${esc(settings.currency)})<input id="bCost" placeholder="from provider pricing"></label>
        <label class="f">Price to client / month<input id="bPrice" value="${dollars(+settings.default_price_monthly_cents)}"></label>
      </div>
      <button class="btn primary" id="bSearch">Search available numbers</button>
      <div id="bResults" style="margin-top:14px"></div>
      <div class="foot"><button class="btn" data-close>Done</button></div>`, (el) => {
      $('#bSearch', el).addEventListener('click', act(async () => {
        const q = new URLSearchParams({ country: $('#bCountry').value, type: $('#bType').value, areaCode: $('#bArea').value, contains: $('#bContains').value });
        $('#bResults').innerHTML = '<p class="muted">Searching…</p>';
        const list = await api('/admin/numbers/search?' + q);
        // What the phone company charges you each month, in its currency and (roughly) in yours.
        const usd = (c) => (c / 100).toFixed(2);
        const costText = (n) => {
          if (n.providerCostCents == null) return n.costMonthlyCents != null ? money(n.costMonthlyCents) + '/mo' : 'price not available';
          const theirs = (n.providerCurrency === 'USD' ? 'US$' : n.providerCurrency + ' ') + usd(n.providerCostCents) + '/mo';
          return n.providerCurrency === settings.currency || n.costMonthlyCents == null ? theirs : `${theirs} (about ${money(n.costMonthlyCents)})`;
        };
        const first = list[0];
        const price = toCents($('#bPrice').value);
        const summary = first && first.costMonthlyCents != null
          ? `<p class="muted" style="margin:0 0 8px">Each number costs you <b>${esc(costText(first))}</b>${overview.provider === 'mock' ? ' (pretend price, test mode)' : ' from Twilio'}, plus texts and calls.
             ${price ? ` You charge ${money(price)}, so you make about <b>${money(price - first.costMonthlyCents)}</b> a month per number.` : ''}</p>`
          : (first && overview.provider !== 'mock' ? '<p class="muted" style="margin:0 0 8px">Twilio didn\'t send a price this time. You can see it in the Twilio Console under Phone Numbers, then Buy a number.</p>' : '');
        $('#bResults').innerHTML = list.length ? summary + `<table>${list.map((n, i) => `<tr><td><b>${esc(fmt(n.e164))}</b><div class="muted">${esc(n.locality || '')}</div></td>
          <td class="muted">${esc(costText(n))}</td>
          <td style="text-align:right"><button class="btn sm primary" data-i="${i}">Buy</button></td></tr>`).join('')}</table>`
          : '<p class="muted">Nothing available with those filters.</p>';
        $('#bResults').querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', act(async () => {
          const n = list[+b.dataset.i];
          const cost = $('#bCost').value ? toCents($('#bCost').value) : n.costMonthlyCents;
          if (!confirm(`Buy ${fmt(n.e164)}? ${overview.provider === 'mock' ? '(Test mode: nothing is charged.)' : 'Your provider will start charging you for it.'}`)) return;
          await api('/admin/numbers/buy', { method: 'POST', body: { e164: n.e164, country: n.country, type: n.type, locality: n.locality, costMonthlyCents: cost ?? 0, priceMonthlyCents: toCents($('#bPrice').value) } });
          b.textContent = 'Bought'; b.disabled = true; b.classList.remove('primary');
          TL.toast(`${fmt(n.e164)} added to your stock`);
          if (location.hash === '#numbers') renderNumbers();
        })));
      }));
    });
  }

  function openAssign(n, clients) {
    if (!clients.length) { TL.toast('Add a client first', 'error'); return; }
    modal(`<h3>Assign ${esc(fmt(n.e164))}</h3>
      <label class="f">Client<select id="aClient">${clients.filter((c) => !c.suspended).map((c) => `<option value="${c.id}">${esc(c.name)} — ${esc(c.email)}${c.verified ? '' : ' (unverified)'}</option>`).join('')}</select></label>
      <label class="f">Monthly price (${esc(settings.currency)})<input id="aPrice" value="${dollars(n.price_monthly_cents)}"></label>
      <p class="muted">The first month is charged to the client now. After that it's billed monthly.</p>
      <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="aGo">Assign</button></div>`, (el) => {
      $('#aGo', el).addEventListener('click', act(async () => {
        await api(`/admin/numbers/${n.id}/assign`, { method: 'POST', body: { clientId: +$('#aClient').value, priceMonthlyCents: toCents($('#aPrice').value) } });
        closeModal(); TL.toast('Number assigned'); renderNumbers();
      }));
    });
  }

  function openEditNumber(n) {
    modal(`<h3>Edit ${esc(fmt(n.e164))}</h3>
      <label class="f">Label (shown to client)<input id="eLabel" value="${esc(n.label || '')}" placeholder="e.g. Sales line"></label>
      <div class="grid2"><label class="f">Your cost / month<input id="eCost" value="${dollars(n.cost_monthly_cents)}"></label>
      <label class="f">Price / month<input id="ePrice" value="${dollars(n.price_monthly_cents)}"></label></div>
      <p class="muted">A price change applies from the next billing date.</p>
      <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="eGo">Save</button></div>`, (el) => {
      $('#eGo', el).addEventListener('click', act(async () => {
        await api(`/admin/numbers/${n.id}`, { method: 'PATCH', body: { label: $('#eLabel').value, costMonthlyCents: toCents($('#eCost').value), priceMonthlyCents: toCents($('#ePrice').value) } });
        closeModal(); renderNumbers();
      }));
    });
  }

  // ---------- clients ----------
  async function renderClients() {
    const clients = await api('/admin/clients');
    page.innerHTML = `<div class="head"><div><h1>Clients</h1><p class="lead">Check each client's identity before you mark them verified. Only verified clients can rent numbers themselves.</p></div>
      <button class="btn primary" id="add">Add client</button></div>
      <div class="panel"><table><thead><tr><th>Client</th><th>Status</th><th>Numbers</th><th>Balance</th><th>Joined</th><th></th></tr></thead><tbody>
      ${clients.map((c) => `<tr>
        <td><b>${esc(c.name)}</b>${c.company ? ` <span class="muted">· ${esc(c.company)}</span>` : ''}<div class="muted">${esc(c.email)}</div></td>
        <td>${c.suspended ? '<span class="pill bad">Suspended</span>' : c.verified ? '<span class="pill ok">Verified</span>' : '<span class="pill warn">Unverified</span>'}</td>
        <td class="num">${c.numbers}</td>
        <td class="num" style="color:${c.balance_cents > 0 ? 'var(--amber)' : 'inherit'}">${money(c.balance_cents)}</td>
        <td class="muted">${TL.date(c.created_at).toLocaleDateString()}</td>
        <td><div class="actions">
          <button class="btn sm" data-ledger="${c.id}">Billing</button>
          ${c.verified ? '' : `<button class="btn sm primary" data-verify="${c.id}">Verify</button>`}
          <button class="btn sm ${c.suspended ? '' : 'danger'}" data-suspend="${c.id}">${c.suspended ? 'Unsuspend' : 'Suspend'}</button></div></td></tr>`).join('')
        || '<tr><td colspan="6" class="empty">No clients yet.</td></tr>'}
      </tbody></table></div>`;
    $('#add').addEventListener('click', () => openAddClient());
    const byId = (id) => clients.find((c) => c.id === +id);
    page.querySelectorAll('[data-verify]').forEach((b) => b.addEventListener('click', act(async () => {
      const c = byId(b.dataset.verify);
      if (!confirm(`Mark ${c.name} as verified? Only do this after you've checked their ID and business details.`)) return;
      await api(`/admin/clients/${c.id}`, { method: 'PATCH', body: { verified: true } }); renderClients();
    })));
    page.querySelectorAll('[data-suspend]').forEach((b) => b.addEventListener('click', act(async () => {
      const c = byId(b.dataset.suspend);
      if (!c.suspended && !confirm(`Suspend ${c.name}? They'll be signed out and can't use their numbers until you unsuspend them.`)) return;
      await api(`/admin/clients/${c.id}`, { method: 'PATCH', body: { suspended: !c.suspended } }); renderClients();
    })));
    page.querySelectorAll('[data-ledger]').forEach((b) => b.addEventListener('click', () => openLedger(byId(b.dataset.ledger))));
  }

  function openAddClient() {
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(9)), (x) => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join('');
    modal(`<h3>Add client</h3>
      <div class="grid2"><label class="f">Name<input id="cName"></label><label class="f">Company<input id="cCompany" placeholder="optional"></label></div>
      <label class="f">Email<input id="cEmail" type="email"></label>
      <label class="f">Temporary password<input id="cPw" value="${pw}"></label>
      <p class="muted">Send the client their email, this password and the link to <span class="mono">${esc(location.origin)}/phone</span>.</p>
      <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="cGo">Create client</button></div>`, (el) => {
      $('#cGo', el).addEventListener('click', act(async () => {
        await api('/admin/clients', { method: 'POST', body: { name: $('#cName').value, company: $('#cCompany').value, email: $('#cEmail').value, password: $('#cPw').value } });
        closeModal(); TL.toast('Client created'); if (location.hash === '#clients') renderClients();
      }));
    });
  }

  async function openLedger(c) {
    const rows = await api(`/admin/clients/${c.id}/ledger`);
    const bal = rows.reduce((a, r) => a + r.amount_cents, 0);
    modal(`<h3>${esc(c.name)} — billing</h3>
      <div class="stats" style="grid-template-columns:1fr 1fr"><div class="stat"><span>Balance owing</span><b>${money(bal)}</b></div>
      <div class="stat"><span>Record a payment</span><div style="display:flex;gap:6px;margin-top:6px"><input id="pAmt" placeholder="0.00" style="width:100%"><button class="btn primary sm" id="pGo">Add</button></div></div></div>
      <table>${rows.map((r) => `<tr><td>${esc(r.description || r.kind)}<div class="muted">${TL.date(r.created_at).toLocaleString()}</div></td>
        <td class="num" style="text-align:right;color:${r.amount_cents < 0 ? 'var(--accent)' : 'inherit'}">${money(r.amount_cents)}</td></tr>`).join('') || '<tr><td class="empty">No charges yet</td></tr>'}</table>
      <div class="foot"><button class="btn" data-close>Close</button></div>`, (el) => {
      $('#pGo', el).addEventListener('click', act(async () => {
        await api(`/admin/clients/${c.id}/payments`, { method: 'POST', body: { amountCents: toCents($('#pAmt').value) } });
        TL.toast('Payment recorded'); openLedger(c); if (location.hash === '#clients') renderClients();
      }));
    });
  }

  // ---------- activity ----------
  async function renderActivity() {
    const a = await api('/admin/activity');
    page.innerHTML = `<h1>Activity</h1><p class="lead">Latest texts and calls across all numbers.</p>
      <div class="panel"><h2>Texts</h2><table><thead><tr><th>Line</th><th></th><th>Other party</th><th>Message</th><th>Status</th><th>When</th></tr></thead><tbody>
      ${a.messages.map((x) => `<tr><td>${esc(fmt(x.e164))}</td><td>${x.direction === 'out' ? '→' : '←'}</td><td>${esc(fmt(x.peer))}</td>
        <td style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.body)}</td><td class="muted">${esc(x.status)}</td><td class="muted">${esc(TL.when(x.created_at))}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No texts yet</td></tr>'}
      </tbody></table></div>
      <div class="panel"><h2>Calls</h2><table><thead><tr><th>Line</th><th></th><th>Other party</th><th>Status</th><th>Length</th><th>When</th></tr></thead><tbody>
      ${a.calls.map((x) => `<tr><td>${esc(fmt(x.e164))}</td><td>${x.direction === 'out' ? '→' : '←'}</td><td>${esc(fmt(x.peer))}</td>
        <td class="muted">${esc(x.status)}</td><td class="num">${TL.duration(x.duration_sec)}</td><td class="muted">${esc(TL.when(x.created_at))}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No calls yet</td></tr>'}
      </tbody></table></div>`;
  }

  // ---------- settings ----------
  // ---------- phone service (connect Twilio) ----------
  function phoneServiceHtml(st) {
    const pill = (ok, yes, no, warn) => `<span class="pill ${ok ? 'ok' : warn ? 'warn' : 'bad'}">${ok ? yes : no}</span>`;
    const tunnel = st.tunnel || {};
    const addr = st.hosted ? `<span class="mono">${esc(st.publicUrl || location.origin)}</span> (always on)` : st.customUrl ? `<span class="mono">${esc(st.customUrl)}</span> (your own address)`
      : tunnel.status === 'on' ? `<span class="mono">${esc(tunnel.url)}</span> (built-in tunnel from this PC)`
      : tunnel.status === 'downloading' ? 'Setting up the tunnel (first time only, about 30 seconds)…'
      : tunnel.status === 'starting' || tunnel.status === 'restarting' ? 'Starting the tunnel…'
      : tunnel.status === 'error' ? `<span style="color:var(--red)">${esc(tunnel.error)}</span>` : '—';
    const bundleText = {
      approved: pill(true, 'Approved'),
      pending: pill(false, '', 'Waiting for Twilio to approve', true) + '<div class="muted" style="margin-top:4px">Usually up to 3 business days. Click Check again later.</div>',
      draft: pill(false, '', 'Started but not submitted', true) + '<div class="muted" style="margin-top:4px">Finish it in the Twilio Console: Phone Numbers → Regulatory Compliance → Bundles.</div>',
      rejected: pill(false, '', 'Rejected') + '<div class="muted" style="margin-top:4px">Open the bundle in the Twilio Console to see why, fix it and resubmit.</div>',
      none: pill(false, '', 'Not created yet', true) + '<div class="muted" style="margin-top:4px">Create one in the Twilio Console: Phone Numbers → Regulatory Compliance → Bundles (Australia, Mobile, Business).</div>',
      unknown: pill(false, '', "Couldn't check", true),
    }[st.bundle?.status || 'none'];
    const test = st.testData || {};
    const testNote = (test.numbers || test.demoClient)
      ? `<div class="note" style="margin-top:14px">Test data is still here: ${test.numbers} simulated number(s)${test.demoClient ? ' and the demo client' : ''}.
          <button class="btn sm" id="psClear" style="margin-left:6px">Remove test data</button></div>` : '';
    if (!st.live) {
      return `<h3 style="margin:0 0 6px;font-size:15px">Phone service</h3>
        <p class="muted" style="margin:0 0 14px">You're in <b>test mode</b>. Connect your Twilio account to buy real numbers and make real calls and texts.
        Find both keys on the home page of the <a href="https://console.twilio.com" target="_blank" rel="noopener" style="color:var(--accent)">Twilio Console</a>, under <b>Account Info</b>.</p>
        <div class="grid2"><label class="f">Account SID<input id="psSid" name="twilio-account-sid" placeholder="AC…" autocomplete="off" data-lpignore="true" data-1p-ignore spellcheck="false"></label>
        <label class="f">Auth Token<input id="psToken" name="twilio-auth-token" type="text" class="masked" placeholder="32 characters" autocomplete="off" data-lpignore="true" data-1p-ignore spellcheck="false"></label></div>
        <button class="btn primary" id="psConnect">Connect Twilio</button>${testNote}`;
    }
    return `<h3 style="margin:0 0 6px;font-size:15px">Phone service ${pill(true, 'Live')}</h3>
      <table style="margin:6px 0 12px">
        <tr><td class="muted">Twilio account</td><td>${esc(st.account?.name || st.account?.sid || '')}
          ${st.account?.type === 'Trial' ? ' ' + pill(false, '', 'Trial: upgrade it to buy numbers', true) : ''}</td></tr>
        <tr><td class="muted">Australian approval</td><td>${bundleText}</td></tr>
        <tr><td class="muted">Calling from the app</td><td>${st.calling ? pill(true, 'Ready') : pill(false, '', 'Not set up', true)}</td></tr>
        <tr><td class="muted">Public address</td><td>${addr}</td></tr>
      </table>
      <p class="muted" style="margin:0 0 12px">${st.customUrl || st.hosted ? '' : 'The built-in tunnel only works while TrickLine is open on this PC. Texts that arrive while it\'s closed are collected next time you open it. Calls made to your numbers while it\'s closed won\'t ring.'}</p>
      <div class="actions">
        <button class="btn" id="psRecheck">Check approval again</button>
        <button class="btn" id="psImport">Import numbers from Twilio</button>
        ${st.hosted ? '' : `<button class="btn" id="psUrl">${st.customUrl ? 'Change public address' : 'Use my own address'}</button>`}
        ${st.fromEnv ? '' : '<button class="btn danger" id="psDisconnect">Disconnect</button>'}
      </div>${testNote}`;
  }
  async function renderPhoneService() {
    const box = $('#phoneService'); if (!box) return;
    const st = await api('/admin/live');
    box.innerHTML = phoneServiceHtml(st);
    showMode(st.provider);
    const after = async (p) => { const r = await p; await renderPhoneService(); return r; };
    $('#psConnect')?.addEventListener('click', act(async () => {
      const sid = $('#psSid').value.trim();
      if (!/^AC[0-9a-f]{32}$/i.test(sid)) {
        $('#psSid').focus();
        throw new Error(sid.includes('@') ? 'Your browser filled in your email there. Clear it and paste the Account SID (it starts with AC).'
          : 'The Account SID starts with AC and is 34 characters long. Copy it from the Twilio Console home page.');
      }
      const btn = $('#psConnect'), label = btn.textContent;
      btn.textContent = 'Connecting…';
      try {
        await after(api('/admin/live/connect', { method: 'POST', body: { accountSid: sid, authToken: $('#psToken').value.trim() } }));
      } catch (e) {
        if (document.contains(btn)) btn.textContent = label;   // don't leave it stuck on "Connecting…"
        throw e;
      }
      TL.toast('Twilio connected');
    }));
    $('#psRecheck')?.addEventListener('click', act(async () => { await after(api('/admin/live/recheck', { method: 'POST', body: {} })); TL.toast('Checked'); }));
    $('#psImport')?.addEventListener('click', act(async () => {
      const r = await after(api('/admin/live/import', { method: 'POST', body: {} }));
      TL.toast(r.added ? `Imported ${r.added} number(s). Find them under Numbers.` : `No new numbers (your Twilio account has ${r.total}).`);
    }));
    $('#psUrl')?.addEventListener('click', act(async () => {
      const url = prompt('Your own public https address (for example from Render). Leave empty to use the built-in tunnel.', st.customUrl || '');
      if (url === null) return;
      await after(api('/admin/live/public-url', { method: 'POST', body: { url } }));
    }));
    $('#psDisconnect')?.addEventListener('click', act(async () => {
      if (!confirm('Disconnect Twilio and go back to test mode? Your numbers stay in your Twilio account (and keep costing money) until you release them.')) return;
      await after(api('/admin/live/disconnect', { method: 'POST', body: {} }));
    }));
    $('#psClear')?.addEventListener('click', act(async () => {
      if (!confirm('Remove all simulated numbers, their test texts and calls, and the demo client? Your real data is not touched.')) return;
      await after(api('/admin/live/clear-test-data', { method: 'POST', body: {} }));
      TL.toast('Test data removed');
    }));
    // Keep the tunnel status fresh while it starts up.
    if (st.live && !st.hosted && !st.customUrl && st.tunnel?.status !== 'on' && location.hash === '#settings') setTimeout(renderPhoneService, 3000);
  }

  // ---------- Trickster link ----------
  async function renderExtLink(newKey) {
    const box = $('#extLink'); if (!box) return;
    const st = await api('/admin/ext-key');
    box.innerHTML = `<h3 style="margin:0 0 6px;font-size:15px">Trickster link ${st.set ? '<span class="pill ok">On</span>' : ''}</h3>
      <p class="muted" style="margin:0 0 12px">Lets Trickster show each profile's number and the codes it receives. In Trickster, open <b>TrickLine</b>, then paste this website's address and the key.</p>
      ${newKey ? `<div class="note" style="margin-bottom:12px"><b>Your key (copy it now, it's only shown once):</b>
        <div class="mono" style="margin:8px 0;word-break:break-all;font-size:15px">${esc(newKey)}</div>
        <div class="muted" style="margin-bottom:8px">Website address: <span class="mono">${esc(location.origin)}</span></div>
        <button class="btn sm" id="extCopy">Copy key</button></div>` : ''}
      <div class="actions">
        <button class="btn ${st.set ? '' : 'primary'}" id="extMake">${st.set ? 'Make a new key' : 'Make a key'}</button>
        ${st.set ? '<button class="btn danger" id="extOff">Turn off</button>' : ''}
      </div>`;
    $('#extCopy')?.addEventListener('click', () => navigator.clipboard.writeText(newKey).then(() => TL.toast('Key copied'), () => TL.toast('Select the key and copy it', 'error')));
    $('#extMake').addEventListener('click', act(async () => {
      if (st.set && !confirm('Make a new key? The old one stops working, so you\'ll need to paste the new one into Trickster.')) return;
      const r = await api('/admin/ext-key', { method: 'POST', body: {} });
      await renderExtLink(r.key);
    }));
    $('#extOff')?.addEventListener('click', act(async () => {
      if (!confirm('Turn off the Trickster link? Trickster will stop showing texts until you make a new key.')) return;
      await api('/admin/ext-key', { method: 'DELETE' });
      await renderExtLink();
    }));
  }

  async function renderSettings() {
    settings = await api('/admin/settings');
    const s = settings;
    page.innerHTML = `<h1>Settings</h1><p class="lead">Your phone service, branding and the prices your clients pay.</p>
      <div class="panel" id="phoneService" style="padding:18px;max-width:640px"><p class="muted">Loading…</p></div>
      <div class="panel" id="extLink" style="padding:18px;max-width:640px"><p class="muted">Loading…</p></div>
      <div class="panel" style="padding:18px;max-width:640px">
        <div class="grid2">
          <label class="f">Business name (shown in the phone app)<input id="sName" value="${esc(s.business_name)}"></label>
          <label class="f">Currency<select id="sCur">${['AUD', 'USD', 'GBP', 'NZD', 'CAD', 'EUR'].map((c) => `<option ${c === s.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
          <label class="f">Default monthly price per number<input id="sPrice" value="${dollars(+s.default_price_monthly_cents)}"></label>
          <label class="f">Call price per minute<input id="sCall" value="${dollars(+s.call_per_min_cents)}"></label>
          <label class="f">Outgoing text price<input id="sOut" value="${dollars(+s.sms_out_cents)}"></label>
          <label class="f">Incoming text price<input id="sIn" value="${dollars(+s.sms_in_cents)}"></label>
        </div>
        <label class="f" style="flex-direction:row;align-items:center;gap:8px;color:var(--text)"><input type="checkbox" id="sSignup" ${s.allow_signup === '1' ? 'checked' : ''}> Let new clients create their own account from the sign-in page</label>
        <label class="f" style="flex-direction:row;align-items:center;gap:8px;color:var(--text)"><input type="checkbox" id="sSelf" ${s.self_serve === '1' ? 'checked' : ''}> Let verified clients rent numbers themselves from the phone app</label>
        <div class="actions" style="margin-top:8px"><button class="btn primary" id="sSave">Save settings</button><button class="btn" id="sBill">Run billing now</button></div>
      </div>
`;

    renderPhoneService().catch((e) => { $('#phoneService').innerHTML = `<p class="muted">${esc(e.message)}</p>`; });
    renderExtLink().catch((e) => { $('#extLink').innerHTML = `<p class="muted">${esc(e.message)}</p>`; });
    $('#sSave').addEventListener('click', act(async () => {
      settings = await api('/admin/settings', { method: 'PUT', body: {
        business_name: $('#sName').value.trim() || 'TrickLine', currency: $('#sCur').value,
        default_price_monthly_cents: toCents($('#sPrice').value), call_per_min_cents: toCents($('#sCall').value),
        sms_out_cents: toCents($('#sOut').value), sms_in_cents: toCents($('#sIn').value), self_serve: $('#sSelf').checked ? '1' : '0', allow_signup: $('#sSignup').checked ? '1' : '0' } });
      $('#bizName').textContent = settings.business_name;
      TL.toast('Settings saved');
    }));
    $('#sBill').addEventListener('click', act(async () => {
      const r = await api('/admin/billing/run', { method: 'POST', body: {} });
      TL.toast(r.charged ? `Charged ${r.charged} rental(s)` : 'No rentals due right now');
    }));
  }

  // ---------- test tools (mock mode) ----------
  async function renderTest() {
    const nums = (await api('/admin/numbers')).filter((n) => n.client_id);
    const opts = nums.map((n) => `<option value="${n.id}">${esc(fmt(n.e164))} — ${esc(n.client_name)}</option>`).join('');
    page.innerHTML = `<h1>Test tools</h1><p class="lead">Pretend to be someone outside texting or calling one of your clients' numbers. Open the phone app in another tab to see it arrive.</p>
      ${nums.length ? `<div class="panel" style="padding:18px;max-width:640px">
        <div class="grid2"><label class="f">To (client's number)<select id="tNum">${opts}</select></label>
        <label class="f">From<input id="tFrom" value="0498 765 432"></label></div>
        <label class="f">Message<input id="tBody" value="Hi, is this still available?"></label>
        <div class="actions"><button class="btn primary" id="tSms">Send test text</button><button class="btn" id="tCall">Ring this number</button>
        <a class="btn" href="/phone" target="_blank" rel="noopener">Open phone app</a></div>
        <p class="muted">Demo client login: demo@trickline.local / demo12345</p></div>` : '<div class="note">Assign a number to a client first.</div>'}`;
    $('#tSms')?.addEventListener('click', act(async () => {
      await api('/admin/simulate/sms', { method: 'POST', body: { numberId: +$('#tNum').value, from: $('#tFrom').value, body: $('#tBody').value } });
      TL.toast('Text delivered to the client\'s phone app');
    }));
    $('#tCall')?.addEventListener('click', act(async () => {
      await api('/admin/simulate/call', { method: 'POST', body: { numberId: +$('#tNum').value, from: $('#tFrom').value } });
      TL.toast('Ringing… answer it in the phone app');
    }));
  }

  boot().catch((e) => { page.innerHTML = `<p class="muted">${esc(e.message)}</p>`; });
})();
