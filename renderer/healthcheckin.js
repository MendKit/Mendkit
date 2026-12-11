'use strict';
// Health check-in: turned on at hand-back (Technician mode) with the customer's agreement; shown on the
// Dashboard, where the customer can check now or turn it off at any time; and the results screen the
// monthly notification opens, with an email draft to the shop (Get help's own email). Nothing is sent by itself.

const HEALTH_WHAT = [
  'Once a month, after MendKit\'s quiet monthly maintenance, this computer checks its drive health, its backups, free space, updates and virus protection.',
  'If something needs attention, a notification names the problem and the shop\'s phone and email. A button opens an email to the shop, already written, in the customer\'s own mail program: nothing is sent unless they press Send.',
  'Only the shop\'s contact details and the job number are kept on the computer for this, and nothing about the customer\'s files. The customer can turn it off on MendKit\'s Dashboard at any time.',
];

/** The hand-back card: turn it on (the customer agrees) or off. `job` is the shop job number, or null. */
async function healthHandbackCard(box, job) {
  let st;
  try {
    st = await api.healthStatus();
  } catch {
    return;
  }
  if (!box.isConnected) return;
  box.replaceChildren(el('h3', { textContent: 'Health check-in' }));
  const s = st.settings;
  const say = (t) => (typeof jobStatus === 'function' ? jobStatus(t) : migSafeStatus(t));
  if (s.on) {
    const off = el('button', { className: 'ghost', textContent: 'Turn it off' });
    off.onclick = async () => {
      await api.healthDisable();
      healthHandbackCard(box, job);
    };
    box.append(el('p', { className: 'lead', textContent: `On since ${new Date(s.since).toLocaleDateString()}: once a month this computer tells the customer if something needs ${s.shop.name || 'the shop'}'s attention.${s.lastRun ? ` Last check ${new Date(s.lastRun).toLocaleDateString()}.` : ''}` }), el('div', { className: 'toolbar' }, off));
    return;
  }
  box.append(el('p', { className: 'lead', textContent: 'Offer the customer a monthly check of this computer that tells them, and you, when something needs attention. Read this to them and turn it on only if they agree:' }), el('ul', { className: 'found' }, ...HEALTH_WHAT.map((t) => el('li', { textContent: t }))));
  if (state.mode !== 'technician') return;
  if (st.portable) return box.append(el('p', { className: 'lead note', textContent: 'This copy of MendKit runs from a USB stick or a portable folder that leaves with you. Install MendKit on this computer to offer the health check-in.' }));
  if (!st.contactReady) {
    const help = el('button', { className: 'ghost', textContent: 'Technician contact' });
    help.onclick = () => showHelp();
    return box.append(el('p', { className: 'lead note', textContent: 'Fill in Technician contact first (the shop\'s name, and an email or phone number): it is what the customer is told to contact.' }), el('div', { className: 'toolbar' }, help));
  }
  const agree = el('input', { type: 'checkbox' });
  const on = el('button', { className: 'run', textContent: 'Turn on the health check-in' });
  on.onclick = () => {
    if (!agree.checked) return say('Tick the box once the customer has agreed.');
    confirmFirst(on, {
      title: 'Turn on the health check-in?',
      lines: [`The customer has agreed. Notifications will name ${st.contact.name} (${[st.contact.phone, st.contact.email].filter(Boolean).join(', ')}).`, 'MendKit\'s monthly maintenance is turned on as well if it is off (on the 1st of each month at midday, quiet unless something needs attention).'],
      undo: 'The customer turns it off on the Dashboard, or you do here.',
      yes: 'Turn it on',
      danger: false,
    }, async () => {
      try {
        await api.healthEnable(true, job || null);
        const sch = await api.scheduleStatus();
        let extra = '';
        if (sch.supported && !sch.enabled) {
          await api.scheduleSet(true, false);
          extra = ' Monthly maintenance was turned on too.';
        } else if (!sch.supported) extra = ' This system has no scheduler MendKit can use, so the check only runs when MendKit is opened.';
        say(`Health check-in turned on.${extra}`);
      } catch (err) {
        say(errText(err));
      }
      healthHandbackCard(box, job);
    });
  };
  box.append(el('label', { className: 'check' }, agree, ' The customer agrees'), el('div', { className: 'toolbar' }, on));
}

/** The results the monthly notification opens, with the email to the shop. */
async function showHealthResults(logFile) {
  let st;
  try {
    st = await api.healthStatus();
  } catch {
    return;
  }
  const last = st.last;
  if (!last) return;
  const view = $('#view');
  view.replaceChildren();
  view.scrollTop = 0;
  const s = last.summary;
  const shop = st.settings.shop.name ? st.settings.shop : st.contact;
  const need = s.steps.filter((x) => x.friendly.level !== 'good');
  view.append(el('h1', { textContent: need.length ? 'Your computer needs attention' : 'Your computer is in good health' }), el('p', { className: 'lead', textContent: `Monthly health check-in, ${new Date(s.startedAt).toLocaleString()}.` }));
  view.append(resultList(s.steps.map((x) => x.friendly)));
  if (need.length) {
    const mail = el('button', { className: 'run', textContent: `Email ${shop.name || 'the shop'}` });
    mail.onclick = () => api.helpEmail(s.logFile);
    view.append(el('h2', { textContent: 'Who to contact' }), el('div', { className: 'card' }, el('div', { className: 'v', textContent: [shop.name, shop.phone, shop.email].filter(Boolean).join('  |  ') })), el('p', { className: 'lead', textContent: 'The email opens in your own mail program with what was found and your computer\'s model already written in. Nothing is sent until you press Send.' }), el('div', { className: 'toolbar' }, mail));
  }
  const off = el('button', { className: 'ghost', textContent: 'Turn off the health check-in' });
  off.onclick = async () => {
    await api.healthDisable();
    show('dashboard');
  };
  const back = el('button', { className: 'ghost', textContent: 'Back to the Dashboard' });
  back.onclick = () => show('dashboard');
  view.append(el('div', { className: 'result-foot' }, back, off));
  syncButtons();
}

api.onHealth((e) => showHealthResults(e && e.logFile));

// The Dashboard: shown while the health check-in is on, with Check now and Turn off for the customer.
DASH_EXTRAS.push(({ facts }) => {
  api.healthStatus().then((st) => {
    if (!st.settings.on || !facts.isConnected) return;
    const s = st.settings;
    const check = el('button', { className: 'ghost run', textContent: 'Check now' });
    check.onclick = () => run(async () => {
      migSafeStatus('Checking drive health, backups, space, updates and security...');
      const r = await api.healthCheckNow();
      migSafeStatus(r.notification ? r.notification.title : 'Everything the health check-in looks at is fine.');
      showHealthResults(r.summary.logFile);
    });
    const off = el('button', { className: 'ghost', textContent: 'Turn off' });
    off.onclick = () => confirmFirst(off, { title: 'Turn off the health check-in?', lines: [`This computer stops telling you when something needs ${s.shop.name || 'the shop'}'s attention. The monthly maintenance itself carries on.`], yes: 'Turn it off', danger: false }, async () => {
      await api.healthDisable();
      show('dashboard');
    });
    const lastTxt = s.lastRun ? ` Last check ${new Date(s.lastRun).toLocaleDateString()}: ${s.lastLevel === 'good' ? 'all fine' : s.lastLevel === 'problem' ? 'a problem was found' : 'something needs attention'}.` : '';
    const card = el('div', { className: `hero slim${s.lastLevel && s.lastLevel !== 'good' ? ' health-warn' : ''}` }, el('div', {}, el('strong', { textContent: 'Health check-in is on' }), el('p', { textContent: `Once a month this computer checks its drives, backups, space, updates and virus protection, and tells you if something needs ${s.shop.name || 'the shop'}'s attention. Nothing is sent by itself.${lastTxt}` })), check, off);
    if (s.lastLevel && s.lastLevel !== 'good' && st.last) {
      const see = el('button', { className: 'run', textContent: 'See what was found' });
      see.onclick = () => showHealthResults(st.last.logFile);
      card.append(see);
    }
    facts.append(card);
  }).catch(() => {});
});
