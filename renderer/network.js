'use strict';
// Network tools: devices on this network, Wi-Fi channels, DNS speed, the router's page and a port check.
// Loaded after app.js and uses its helpers (el, api, run, macFrame, confirmFirst, showResults, migSafeStatus, errText).

const NET_KIND_ICON = { router: 'R', printer: 'P', storage: 'S', camera: 'C', tv: 'T', speaker: 'A', phone: 'M', computer: 'PC', game: 'G', 'smart-home': 'H', unknown: '?' };

async function showNetwork() {
  const f = macFrame('Network tools', 'What is on this network and how well it works: the devices connected, how crowded the Wi-Fi channels are, how fast website names are looked up, the router\'s own page, and whether a device answers on a port. Everything here only looks, and only at this computer\'s own network, except changing DNS servers, which asks first and can be undone.');
  f.bar.append(f.back);
  let o;
  try {
    o = await api.netOverview();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  const mine = o.nets.filter((n) => n.private);
  f.holder.append(el('div', { className: 'cards' },
    el('div', { className: 'card' }, el('div', { className: 'k', textContent: 'This computer' }), el('div', { className: 'v', textContent: mine.map((n) => `${n.address}/${n.cidr} (${n.iface})`).join(', ') || 'Not on a private network' })),
    el('div', { className: 'card' }, el('div', { className: 'k', textContent: 'Router' }), el('div', { className: 'v', textContent: o.gateway || 'Not found' })),
    el('div', { className: 'card' }, el('div', { className: 'k', textContent: 'Looks up websites with' }), el('div', { className: 'v', textContent: o.dns.map((d) => `${d.label} (${d.server})`).join(', ') || 'Unknown' }))));
  if (o.routerUrl) {
    const open = el('button', { className: 'ghost', textContent: 'Open the router\'s page' });
    open.onclick = async () => {
      try {
        const url = await api.netRouterOpen();
        migSafeStatus(`Opened ${url} in the web browser. The router's sign-in is usually on a sticker underneath it.`);
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    f.holder.append(el('div', { className: 'toolbar' }, open), el('p', { className: 'dim', textContent: `The router's settings page is at ${o.routerUrl}. Its user name and password are usually on a sticker on the router, unless someone changed them.` }));
  }
  const sec = (title, about) => {
    const box = el('div', { className: 'net-sec' });
    f.holder.append(el('h2', { textContent: title }), el('p', { className: 'dim', textContent: about }), box);
    return box;
  };
  netDevices(sec('Devices on this network', 'Asks every address on this network to answer (a ping), then reads the names devices announce (Bonjour and UPnP), the maker from each network address, and knocks on a few ports to tell printers from cameras. Only this computer\'s own network is looked at. On a work network, ask its IT department first.'));
  netWifi(sec('Wi-Fi channels', 'Lists the Wi-Fi networks nearby and the channels they use, and says whether the router would do better on another channel.'));
  netDns(sec('DNS speed', 'Times how fast website names are looked up through the servers this computer uses now, and through well-known public ones.'));
  netPorts(sec('Port check', 'Whether a device on this network answers on a port: a printer on 9100, a camera on 554, a NAS on 445. Only devices on this computer\'s own network can be checked.'));
  syncButtons();
}

function netReportButton(what) {
  const b = el('button', { className: 'ghost run', textContent: 'Add to the report' });
  b.onclick = () => run(async () => {
    await api.netReport(what);
    migSafeStatus('Added to Reports, and to the job report of the open check-in.');
  });
  return b;
}

function netDevices(box) {
  const go = el('button', { className: 'big', textContent: 'Find devices' });
  const stop = el('button', { className: 'ghost', textContent: 'Stop', hidden: true });
  const status = el('p', { className: 'lead mig-status', role: 'status' });
  const list = el('div');
  box.append(el('div', { className: 'toolbar' }, go, stop), status, list);
  stop.onclick = () => api.netCancel();
  go.onclick = async () => {
    go.disabled = true;
    stop.hidden = false;
    list.replaceChildren();
    status.textContent = 'Looking. This takes up to a minute...';
    window.mkNetProgress = (p) => {
      if (!status.isConnected) return;
      status.textContent = p.phase === 'ping' ? `Asking each address to answer: ${p.done} of ${p.total}...` : p.phase === 'ports' ? `Finding out what each device is: ${p.done} of ${p.total}...` : p.phase === 'names' ? 'Reading the names devices announce...' : status.textContent;
      setProgress(p.phase === 'ping' ? (p.done / Math.max(1, p.total)) * 0.7 : p.phase === 'ports' ? 0.7 + (p.done / Math.max(1, p.total)) * 0.3 : null);
    };
    let r;
    try {
      r = await api.netDevices();
    } catch (err) {
      status.textContent = errText(err);
      go.disabled = false;
      stop.hidden = true;
      return;
    } finally {
      setProgress(null);
    }
    go.disabled = false;
    stop.hidden = true;
    go.textContent = 'Find again';
    status.textContent = `${r.devices.length} device${r.devices.length === 1 ? '' : 's'} found${r.stopped ? ' before you stopped it' : ''}. ${r.notes.join(' ')}`;
    const t = el('table');
    t.append(el('tr', {}, el('th', { textContent: 'Device' }), el('th', { textContent: 'Address' }), el('th', { textContent: 'Maker and model' }), el('th', { textContent: 'Answers on' })));
    for (const d of r.devices) {
      const ports = d.ports.map((p) => String(p)).join(', ');
      t.append(el('tr', {}, el('td', {}, el('span', { className: 'tag', textContent: NET_KIND_ICON[d.kind] || '?' }), el('strong', { textContent: ` ${d.label}` }), ...(d.names.length ? [el('br'), el('small', { textContent: d.names.slice(0, 3).join(', ') })] : [])), el('td', {}, el('span', { textContent: d.ip }), el('br'), el('small', { className: 'dim', textContent: d.mac || '' })), el('td', { textContent: [d.maker, d.model].filter(Boolean).join(', ') || (d.randomized ? 'Hidden by the device (private address)' : 'Unknown') }), el('td', { textContent: ports || '-' })));
    }
    list.append(t, el('div', { className: 'result-foot' }, netReportButton('devices')), el('p', { className: 'dim', textContent: 'Phones and tablets often use a made-up ("private") address, so their maker is hidden. A device that is asleep or blocks pings may be missing: wake it and find again.' }));
    syncButtons();
  };
}

function netWifi(box) {
  const go = el('button', { className: 'big', textContent: 'Check Wi-Fi channels' });
  const out = el('div');
  box.append(el('div', { className: 'toolbar' }, go), out);
  go.onclick = async () => {
    go.disabled = true;
    out.replaceChildren(el('p', { className: 'lead', textContent: 'Listening for Wi-Fi networks...' }));
    let r;
    try {
      r = await api.netWifi();
    } catch (err) {
      out.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
      go.disabled = false;
      return;
    }
    go.disabled = false;
    out.replaceChildren();
    if (r.locationNeeded) {
      const loc = el('button', { className: 'ghost', textContent: 'Open location settings' });
      loc.onclick = () => api.netOpenLocation();
      out.append(el('div', { className: 'notice' }, el('span', { textContent: 'Windows lists nearby Wi-Fi networks only for apps allowed to use the location. Turn on Location services and "Let desktop apps access your location", then check again. Turn them off afterwards if the owner prefers.' }), loc));
      return;
    }
    if (r.problem) return out.append(el('p', { className: 'lead', textContent: r.problem }));
    if (!r.report) return out.append(el('p', { className: 'lead', textContent: 'No Wi-Fi networks were heard.' }));
    const rep = r.report;
    out.append(el('div', { className: `notice ${/Set your router|busy/.test(rep.advice) ? '' : 'good'}` }, el('span', { textContent: rep.advice })));
    out.append(el('p', { className: 'dim', textContent: `${rep.counts['2.4']} network(s) on 2.4 GHz, ${rep.counts['5']} on 5 GHz${rep.counts['6'] ? `, ${rep.counts['6']} on 6 GHz` : ''}.` }));
    const t = el('table');
    t.append(el('tr', {}, el('th', { textContent: 'Network' }), el('th', { textContent: 'Band' }), el('th', { textContent: 'Channel' }), el('th', { textContent: 'Signal here' })));
    for (const n of [...r.networks].sort((a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal)) {
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: n.ssid || '(hidden network)' }), ...(n.connected ? [el('span', { className: 'tag', textContent: 'this computer' })] : [])), el('td', { textContent: `${n.band} GHz` }), el('td', { textContent: String(n.channel) }), el('td', {}, netMeter(n.signal), el('small', { textContent: ` ${n.signal}%` }))));
    }
    out.append(t, el('div', { className: 'result-foot' }, netReportButton('wifi')));
    syncButtons();
  };
}

/** A small signal bar (the width is set through the style object, which the page's content policy allows). */
function netMeter(pct) {
  const bar = el('div');
  bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return el('div', { className: 'meter net-meter' }, bar);
}

function netDns(box) {
  const go = el('button', { className: 'big', textContent: 'Test DNS speed' });
  const out = el('div');
  box.append(el('div', { className: 'toolbar' }, go), out);
  go.onclick = async () => {
    go.disabled = true;
    out.replaceChildren(el('p', { className: 'lead', textContent: 'Looking up 20 website names through each server...' }));
    let r;
    try {
      r = await api.netDnsTest();
    } catch (err) {
      out.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
      go.disabled = false;
      return;
    }
    go.disabled = false;
    out.replaceChildren();
    const lvl = r.advice.verdict === 'failing' ? '' : r.advice.verdict === 'faster' ? 'info' : 'good';
    out.append(el('div', { className: `notice ${lvl}` }, el('span', { textContent: r.advice.text })));
    const t = el('table');
    t.append(el('tr', {}, el('th', { textContent: 'Server' }), el('th', { textContent: 'Typical lookup' }), el('th', { textContent: 'Failed' })));
    for (const x of [...r.current.map((c) => ({ ...c, now: true })), ...r.publics]) t.append(el('tr', {}, el('td', {}, el('strong', { textContent: x.label }), el('span', { className: 'dim', textContent: ` ${x.server}` }), ...(x.now ? [el('span', { className: 'tag', textContent: 'used now' })] : [])), el('td', { textContent: x.median === null ? '-' : `${x.median} ms` }), el('td', { textContent: String(x.failures) })));
    out.append(t, el('p', { className: 'dim', textContent: `Connection: ${r.target.describe || 'unknown'}.` }));
    if (!r.target.canChange) out.append(el('p', { className: 'dim', textContent: r.target.why }));
    else {
      const pick = el('select', { className: 'text', ariaLabel: 'DNS service' }, ...r.providers.map((p) => el('option', { value: p.id, textContent: `${p.name} (${p.servers.join(', ')}): ${p.note}`, selected: r.advice.suggest && r.advice.suggest.id === p.id })));
      const set = el('button', { className: 'ghost run', textContent: 'Switch this connection to it' });
      set.onclick = () => {
        const p = r.providers.find((x) => x.id === pick.value);
        confirmFirst(set, { title: `Use ${p.name} for website names?`, lines: [`This connection's DNS servers become ${p.servers.join(' and ')}. ${p.note}`, 'Some networks need their own DNS (a work network, a school, a parental-control router): leave those as they are.'], undo: 'Undo Center, "DNS servers MendKit set", puts back exactly what was there.', yes: 'Yes, switch', danger: false }, () => run(async () => showResults(await api.netDnsSet(p.id, true))));
      };
      out.append(el('div', { className: 'toolbar' }, pick, set));
    }
    out.append(el('div', { className: 'result-foot' }, netReportButton('dns')));
    syncButtons();
  };
}

function netPorts(box) {
  const ip = el('input', { className: 'text', placeholder: 'Device address, such as 192.168.1.20' });
  const ports = el('input', { className: 'text', placeholder: 'Ports, such as 9100, 631', value: '80, 443' });
  const presets = [['Printer', '9100, 631, 515'], ['Web page', '80, 443, 8080'], ['File sharing', '445, 139, 548'], ['Camera', '554, 80'], ['Remote Desktop', '3389']];
  const bar = el('div', { className: 'toolbar' });
  for (const [n, v] of presets) {
    const b = el('button', { className: 'ghost', textContent: n });
    b.onclick = () => (ports.value = v);
    bar.append(b);
  }
  const go = el('button', { className: 'big', textContent: 'Check' });
  const out = el('div');
  go.onclick = async () => {
    const list = ports.value.split(/[\s,;]+/).filter(Boolean).map(Number);
    go.disabled = true;
    out.replaceChildren(el('p', { className: 'lead', textContent: 'Checking...' }));
    try {
      const r = await api.netPortCheck(ip.value.trim(), list);
      const word = { open: 'Open: something answers', closed: 'Closed: the device said no', 'no answer': 'No answer: blocked by a firewall, or nothing at that address' };
      out.replaceChildren(el('table', {}, ...r.map((x) => el('tr', {}, el('td', {}, el('strong', { textContent: String(x.port) }), el('span', { className: 'dim', textContent: x.name ? ` ${x.name}` : '' })), el('td', { textContent: word[x.state] || x.state })))));
    } catch (err) {
      out.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
    }
    go.disabled = false;
  };
  box.append(el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'Device' }), ip), el('label', { className: 'field' }, el('span', { textContent: 'Ports' }), ports)), bar, el('div', { className: 'toolbar' }, go), out);
}

/** Undo Center: DNS servers set from Network tools. */
async function netUndoSection(view) {
  let list = [];
  try {
    list = await api.netDnsUndoList();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'DNS servers MendKit set' }), el('p', { className: 'dim', textContent: 'Connections whose DNS servers were switched from Network tools. Put back restores exactly the setting from before, if nothing has changed it since.' }));
  const t = el('table');
  for (const rec of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Put back' });
    b.onclick = () => confirmFirst(b, { title: `Put back: ${rec.title}?`, lines: ['The connection gets the DNS setting it had before MendKit changed it.'], yes: 'Yes, put it back', danger: false }, () => run(async () => showResults(await api.netDnsUndo(rec.id, true))));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rec.title }), el('br'), el('small', { textContent: `Changed ${new Date(rec.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

api.onNet((p) => window.mkNetProgress && window.mkNetProgress(p));
ALL_TOOLS.push(['Network tools', 'What is on the network and how well it works: every device connected (printers, storage, cameras, TVs) with its maker, Wi-Fi channel congestion, DNS speed with a switch to a faster service, the router\'s page, and a port check.', () => showNetwork(), 'network scan devices ip scanner lan wifi channel congestion interference dns slow router admin page port check printer nas camera']);
UNDO_EXTRAS.push(netUndoSection);
