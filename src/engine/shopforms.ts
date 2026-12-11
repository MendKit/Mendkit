/**
 * Printed paperwork for the shop job queue: the intake form the customer reads and signs, and the label
 * stuck on the computer. The shop's name and contact come from Get help, Technician contact on the
 * computer printing it; nothing about any shop is built in. The form has a line for the customer to write
 * a password by hand: it is never typed into MendKit, and the form says so.
 */
import { encodeQr, qrSvg } from './qr';
import { LabelSize, qrPayload, ShopJob, STATUS_LABEL } from './shopqueue';

export interface Shop {
  name: string;
  phone: string;
  email: string;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const para = (s: string) => esc(s.trim()).replace(/\n+/g, '<br>');
const day = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString();
};

/** The tick boxes the customer agrees to, in the order printed. The fee text comes from the shop's settings. */
export function consentLines(fee: string): string[] {
  const f = fee.trim();
  return [
    'I understand that a drive that is already failing can stop working completely during diagnosis or repair, and that files on it may be lost.',
    'I have a backup of the files I need, or I have asked the shop to back them up before any work starts.',
    f ? `I agree to the diagnostic fee: ${f}.` : 'I agree to the diagnostic fee of ________________, payable even if I decide not to go ahead with the repair.',
    'The shop will contact me with a price before doing any work beyond the diagnosis.',
  ];
}

/** Accessories the form lists with a box each; ticked when the job says they were left with the computer. */
const ACCESSORIES: [string, RegExp][] = [
  ['Charger or power cable', /charg|power|adapter|cable|cord/i],
  ['Bag or case', /\bbag|case|sleeve/i],
  ['Mouse or keyboard', /mouse|keyboard/i],
  ['USB drive or disc', /usb|stick|flash|disc|dvd|cd\b/i],
];

export function intakeFormHtml(j: ShopJob, shop: Shop, o: { fee: string; version: string }): string {
  const shopLine = [shop.phone, shop.email].filter((x) => x && x.trim()).map(esc).join(' &middot; ');
  const qr = qrSvg(encodeQr(qrPayload(j.id), 'M'), { title: `Job ${j.number}` });
  const filled = (v: string, lines = 1) => (v.trim() ? `<div class="val">${para(v)}</div>` : '<div class="line"></div>'.repeat(lines));
  const row = (k: string, v: string, lines = 1) => `<tr><th>${esc(k)}</th><td>${filled(v, lines)}</td></tr>`;
  const machine = [j.computer.maker, j.computer.model].filter(Boolean).join(' ');
  const acc = ACCESSORIES.map(([label, re]) => `<span class="box">${re.test(j.accessories) ? '&#9745;' : '&#9744;'} ${esc(label)}</span>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Intake form, job ${j.number}</title><style>
@page{size:letter;margin:14mm}
body{font:12px/1.45 "Segoe UI",Helvetica,Arial,sans-serif;color:#1c2b2d;margin:0}
.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #1c2b2d;padding-bottom:8px;margin-bottom:10px;gap:16px}
.shop{font-size:17px;font-weight:700}.shopline{color:#4d6164}h1{font-size:19px;margin:2px 0 0}
.job{text-align:right}.num{font-size:22px;font-weight:700}.qr{width:86px;height:86px;display:block;margin-left:auto}
h2{font-size:13.5px;margin:14px 0 5px;padding-bottom:2px;border-bottom:1px solid #d5e0e0}
table{border-collapse:collapse;width:100%}th{text-align:left;width:24%;vertical-align:top;padding:4px 10px 4px 0;color:#4d6164;font-weight:600}td{padding:4px 0;vertical-align:top}
.line{border-bottom:1px solid #7a8b8d;height:20px}.val{min-height:18px}
.box{display:inline-block;margin:2px 16px 2px 0}.boxes{margin:4px 0}
.pw{border:1.5px solid #1c2b2d;border-radius:4px;padding:8px 10px;margin-top:6px}.pw .line{height:24px}
.small{color:#4d6164;font-size:10.5px}
ul.consent{list-style:none;padding:0;margin:4px 0}ul.consent li{margin:5px 0;padding-left:22px;text-indent:-22px}
.sign{margin-top:26px;display:flex;gap:28px;page-break-inside:avoid}.sign div{flex:1;border-top:1px solid #1c2b2d;padding-top:4px;font-size:11px}
.foot{margin-top:14px;color:#7a8b8d;font-size:10px}
</style></head><body>
<div class="head"><div>${shop.name.trim() ? `<div class="shop">${esc(shop.name)}</div>` : ''}${shopLine ? `<div class="shopline">${shopLine}</div>` : ''}<h1>Repair intake form</h1><div class="small">Checked in ${esc(day(j.created))}${j.technician ? ` by ${esc(j.technician)}` : ''}</div></div>
<div class="job"><div class="num">Job ${j.number}</div>${qr.replace('<svg ', '<svg class="qr" ')}</div></div>
<h2>Customer</h2>
<table>${row('Name', j.customer.name)}${row('Phone', j.customer.phone)}${row('Email', j.customer.email)}</table>
<h2>Computer</h2>
<table>${row('Computer', j.computer.description)}${machine ? row('Model', machine) : ''}${j.computer.serial ? row('Serial number', j.computer.serial) : ''}</table>
<h2>What is wrong</h2>
${filled(j.problem, 3)}
<h2>Left with the computer</h2>
<div class="boxes">${acc}<span class="box">&#9744; Other: ____________________</span></div>
${j.accessories.trim() ? `<div class="val small">Written at check-in: ${para(j.accessories)}</div>` : ''}
<h2>Condition when it came in</h2>
${filled(j.condition, 2)}
<h2>Sign-in password</h2>
<div class="pw"><div class="small">Only if the shop needs to sign in to test or repair the computer. Please write it here by hand. It is never typed into the shop's software or stored on a computer, and this part of the form is shredded when you collect the computer.</div>
<table><tr><th>Account name</th><td><div class="line"></div></td></tr><tr><th>Password or PIN</th><td><div class="line"></div></td></tr></table></div>
<h2>Please read and tick</h2>
<ul class="consent">${consentLines(o.fee).map((c) => `<li>&#9744;&nbsp; ${esc(c)}</li>`).join('')}</ul>
<div class="sign"><div>Customer signature</div><div>Date</div><div>Received by</div></div>
<div class="foot">Job ${j.number} &middot; ${esc(STATUS_LABEL[j.status])} &middot; Made with MendKit ${esc(o.version)}.</div>
</body></html>`;
}

const LABEL_PAGE: Record<LabelSize, { page: string; w: string; h: string; qr: string; num: string; text: string }> = {
  // Brother DK-11209 and similar small address labels on a label printer.
  small: { page: '62mm 29mm', w: '62mm', h: '29mm', qr: '25mm', num: '15px', text: '9px' },
  // Dymo 30252 address labels (3.5 x 1.125 in).
  address: { page: '3.5in 1.125in', w: '3.5in', h: '1.125in', qr: '1in', num: '16px', text: '10px' },
  // One label at the top of a normal sheet, to cut out and tape on.
  sheet: { page: 'letter', w: '90mm', h: '38mm', qr: '32mm', num: '20px', text: '12px' },
};

/** The label for the computer: job number, customer name, date and a QR code holding the job's id. */
export function labelHtml(j: ShopJob, size: LabelSize, shopName = ''): string {
  const s = LABEL_PAGE[size] ?? LABEL_PAGE.small;
  const qr = qrSvg(encodeQr(qrPayload(j.id), 'M'), { border: 2, title: `Job ${j.number}` });
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Label, job ${j.number}</title><style>
@page{size:${s.page};margin:${size === 'sheet' ? '12mm' : '0'}}
html,body{margin:0;padding:0}
.label{width:${s.w};height:${s.h};box-sizing:border-box;padding:1.5mm 2mm;display:flex;align-items:center;gap:2mm;font-family:"Segoe UI",Helvetica,Arial,sans-serif;color:#000;overflow:hidden${size === 'sheet' ? ';border:1px dashed #888' : ''}}
.qr{width:${s.qr};height:${s.qr};flex:none}
.txt{min-width:0;line-height:1.2}.num{font-size:${s.num};font-weight:700}.name{font-size:${s.text};font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.small{font-size:${s.text}}
</style></head><body><div class="label">${qr.replace('<svg ', '<svg class="qr" ')}<div class="txt"><div class="num">Job ${j.number}</div><div class="name">${esc(j.customer.name)}</div><div class="small">${esc(day(j.created))}</div>${shopName.trim() ? `<div class="small">${esc(shopName)}</div>` : ''}</div></div></body></html>`;
}
