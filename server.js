// Account Agent: reads every bill (AI), matches bank payments daily, GST-ready ledger
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import mysql from 'mysql2/promise';

const E = process.env;
const TZ = E.TZ_NAME || 'Asia/Kolkata';
const OWN_GSTIN = (E.OWN_GSTIN || '').toUpperCase();
const MODEL = E.OPENAI_MODEL || 'gpt-4.1';
const UPLOADS = path.resolve('uploads');

const db = mysql.createPool({ host: E.DB_HOST, user: E.DB_USER, password: E.DB_PASS, database: E.DB_NAME, dateStrings: true });

// ---------- helpers ----------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const nowTime = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
const num = v => { const n = parseFloat(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };
const rupee = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function gstinValid(g) {
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g || '')) return false;
  let s = 0;
  for (let i = 0; i < 14; i++) { const v = CH.indexOf(g[i]) * (i % 2 ? 2 : 1); s += Math.floor(v / 36) + (v % 36); }
  return CH[(36 - (s % 36)) % 36] === g[14];
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function parseDate(s) {
  s = String(s || '').trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if ((m = s.match(/^(\d{1,2})[\/\-. ](\d{1,2}|[A-Za-z]{3})[A-Za-z]*[\/\-. ](\d{2,4})/))) {
    const mon = /\d/.test(m[2]) ? Number(m[2]) : MONTHS[m[2].toLowerCase()];
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    if (mon) return `${y}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
}

function parseCSV(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell.trim()); cell = ''; }
    else if (c === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows.filter(r => r.some(Boolean));
}

async function ai(messages) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${E.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, response_format: { type: 'json_object' }, messages })
  }).then(r => r.json());
  if (r.error) throw new Error(r.error.message);
  return JSON.parse(r.choices[0].message.content);
}

async function notifyOwner(text) {
  if (!E.WA_TO || !E.WA_TOKEN) return;
  const body = E.WA_TEMPLATE
    ? { messaging_product: 'whatsapp', to: E.WA_TO, type: 'template', template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/\s*\n+\s*/g, ' | ').slice(0, 900) }] }] } }
    : { messaging_product: 'whatsapp', to: E.WA_TO, type: 'text', text: { body: text } };
  const r = await fetch(`https://graph.facebook.com/${E.WA_API_VER || 'v23.0'}/${E.WA_PHONE_ID}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) console.error('WhatsApp:', await r.text());
}

// ---------- 1) read bills ----------
const BILL_PROMPT = `You read Indian GST invoices/bills. Extract exactly what is printed; do not guess missing values (use null).
Return JSON:
{"seller_name":str,"seller_gstin":str|null,"buyer_name":str|null,"buyer_gstin":str|null,
 "invoice_no":str,"invoice_date":"YYYY-MM-DD","place_of_supply":str|null,
 "items":[{"description":str,"hsn":str|null,"qty":num|null,"rate":num|null,"taxable":num,"gst_rate":num}],
 "taxable_value":num,"cgst":num,"sgst":num,"igst":num,"cess":num,"total":num}
Amounts are plain numbers in rupees (no commas). gst_rate is the total rate in % (e.g. 18).`;

async function readBill(buf, mime, filename) {
  const b64 = buf.toString('base64');
  const part = mime === 'application/pdf'
    ? { type: 'file', file: { filename, file_data: `data:application/pdf;base64,${b64}` } }
    : { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } };
  const x = await ai([{ role: 'system', content: BILL_PROMPT }, { role: 'user', content: [{ type: 'text', text: 'Extract this bill.' }, part] }]);

  const seller = (x.seller_gstin || '').toUpperCase().replace(/\s/g, '');
  const buyer = (x.buyer_gstin || '').toUpperCase().replace(/\s/g, '');
  const type = OWN_GSTIN && seller === OWN_GSTIN ? 'sales' : 'purchase';
  const party = type === 'sales' ? { name: x.buyer_name, gstin: buyer } : { name: x.seller_name, gstin: seller };
  const t = { taxable: num(x.taxable_value), cgst: num(x.cgst), sgst: num(x.sgst), igst: num(x.igst), cess: num(x.cess), total: num(x.total) };
  const items = (x.items || []).map(i => ({ ...i, taxable: num(i.taxable), gst_rate: num(i.gst_rate) }));

  // GST checks
  const flags = [];
  if (party.gstin && !gstinValid(party.gstin)) flags.push(`Invalid GSTIN ${party.gstin}`);
  if (type === 'purchase' && !party.gstin) flags.push('No supplier GSTIN, so no ITC can be claimed');
  if (OWN_GSTIN && type === 'purchase' && buyer && buyer !== OWN_GSTIN) flags.push(`Bill is addressed to another GSTIN (${buyer})`);
  if (seller && buyer) {
    const intra = seller.slice(0, 2) === buyer.slice(0, 2);
    if (intra && t.igst > 0) flags.push('Same state but IGST charged (should be CGST+SGST)');
    if (!intra && t.cgst + t.sgst > 0) flags.push('Different states but CGST+SGST charged (should be IGST)');
  }
  if (Math.abs(t.cgst - t.sgst) > 1) flags.push('CGST and SGST are not equal');
  const expTax = items.reduce((s, i) => s + i.taxable * i.gst_rate / 100, 0);
  const tax = t.cgst + t.sgst + t.igst;
  if (items.length && Math.abs(expTax - tax) > 2) flags.push(`Tax ${rupee(tax)} does not match item rates (${rupee(expTax)})`);
  if (Math.abs(t.taxable + tax + t.cess - t.total) > 2) flags.push(`Total ${rupee(t.total)} ≠ taxable + tax ${rupee(t.taxable + tax + t.cess)}`);

  const file = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${path.extname(filename) || ''}`;
  await fs.writeFile(path.join(UPLOADS, file), buf);

  try {
    const [r] = await db.query(`INSERT INTO bills (type, party_name, party_gstin, invoice_no, invoice_date, place_of_supply,
      taxable_value, cgst, sgst, igst, cess, total, file, flags, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [type, party.name || '', party.gstin || null, x.invoice_no || '', parseDate(x.invoice_date), x.place_of_supply || null,
       t.taxable, t.cgst, t.sgst, t.igst, t.cess, t.total, file, flags.join('; ') || null, JSON.stringify(x)]);
    if (items.length) await db.query('INSERT INTO bill_items (bill_id, description, hsn, qty, rate, taxable, gst_rate) VALUES ?',
      [items.map(i => [r.insertId, i.description || '', i.hsn || null, i.qty ?? null, i.rate ?? null, i.taxable, i.gst_rate])]);
    return { id: r.insertId, type, party: party.name, invoice_no: x.invoice_no, total: t.total, flags };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return { duplicate: true, party: party.name, invoice_no: x.invoice_no };
    throw e;
  }
}

// ---------- 2) bank statement ----------
async function importBank(text) {
  const rows = parseCSV(text);
  const sample = rows.slice(0, 20).map((r, i) => `${i}: ${r.join(' | ')}`).join('\n');
  const map = await ai([{ role: 'user', content: `Bank statement CSV rows (index: cells):\n${sample}\n
Find the header row and column indexes. Return JSON {"header_row":n,"date":n,"narration":n,"ref":n|null,"debit":n|null,"credit":n|null,"amount":n|null,"drcr":n|null}
(use amount+drcr only if there are no separate debit/credit columns).` }]);

  let added = 0;
  for (const r of rows.slice(map.header_row + 1)) {
    const date = parseDate(r[map.date]);
    if (!date) continue;
    let debit = map.debit != null ? num(r[map.debit]) : 0, credit = map.credit != null ? num(r[map.credit]) : 0;
    if (map.amount != null) { const a = Math.abs(num(r[map.amount])); /^c/i.test(r[map.drcr] || '') ? (credit = a) : (debit = a); }
    if (!debit && !credit) continue;
    const narration = r[map.narration] || '', ref = map.ref != null ? r[map.ref] || '' : '';
    const uniq = crypto.createHash('sha1').update([date, narration, ref, debit, credit].join('|')).digest('hex');
    const [x] = await db.query('INSERT IGNORE INTO transactions (txn_date, narration, ref, debit, credit, uniq) VALUES (?,?,?,?,?,?)',
      [date, narration, ref, Math.abs(debit), Math.abs(credit), uniq]);
    added += x.affectedRows;
  }
  return { rows: rows.length, added };
}

// ---------- 3) match payments ----------
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function markPaid(txn, billId) {
  await db.query("UPDATE bills SET paid_amount=total, status='paid', paid_on=?, paid_ref=? WHERE id=?", [txn.txn_date, txn.ref || txn.narration.slice(0, 100), billId]);
  await db.query("UPDATE transactions SET bill_id=?, match_status='matched', suggestions=NULL WHERE id=?", [billId, txn.id]);
}

async function runMatching() {
  const [txns] = await db.query("SELECT * FROM transactions WHERE match_status<>'matched' ORDER BY txn_date");
  let matched = 0, review = 0;
  for (const t of txns) {
    const amt = Number(t.debit) || Number(t.credit), type = Number(t.debit) ? 'purchase' : 'sales';
    const [cands] = await db.query(`SELECT * FROM bills WHERE type=? AND status='unpaid' AND ABS(total - paid_amount - ?) <= 1
      AND invoice_date BETWEEN DATE_SUB(?, INTERVAL 180 DAY) AND DATE_ADD(?, INTERVAL 7 DAY)`, [type, amt, t.txn_date, t.txn_date]);
    if (!cands.length) continue;
    const nar = norm(t.narration + ' ' + t.ref);
    const scored = cands.map(b => {
      let s = 1;
      const inv = norm(b.invoice_no);
      if (inv.length >= 3 && nar.includes(inv)) s += 3;
      if (String(b.party_name).toUpperCase().split(/[^A-Z0-9]+/).some(w => w.length >= 4 && nar.includes(w))) s += 2;
      return { b, s };
    }).sort((a, z) => z.s - a.s);
    const top = scored[0], second = scored[1];
    if (cands.length === 1 || (top.s >= 3 && (!second || top.s > second.s))) { await markPaid(t, top.b.id); matched++; }
    else {
      await db.query("UPDATE transactions SET match_status='review', suggestions=? WHERE id=?", [scored.slice(0, 5).map(x => x.b.id).join(','), t.id]);
      review++;
    }
  }
  return { matched, review };
}

async function dailyRun() {
  const m = await runMatching();
  const [[s]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM bills WHERE DATE(created_at)=CURDATE()) bills_today,
    (SELECT COUNT(*) FROM transactions WHERE match_status='unmatched') unmatched,
    (SELECT COUNT(*) FROM transactions WHERE match_status='review') review,
    (SELECT COALESCE(SUM(total-paid_amount),0) FROM bills WHERE type='purchase' AND status='unpaid') payable,
    (SELECT COALESCE(SUM(total-paid_amount),0) FROM bills WHERE type='sales' AND status='unpaid') receivable,
    (SELECT COUNT(*) FROM bills WHERE flags IS NOT NULL AND DATE(created_at)=CURDATE()) flagged`);
  const msg = `📒 Accounts ${today()}\nBills read today: ${s.bills_today} (${s.flagged} with GST issues)\nPayments matched now: ${m.matched}\nNeed review: ${s.review} | Unmatched: ${s.unmatched}\nPayable: ${rupee(s.payable)} | Receivable: ${rupee(s.receivable)}`;
  console.log(msg);
  await notifyOwner(msg).catch(e => console.error('Notify:', e.message));
  return { ...m, ...s };
}

// ---------- 4) GST ledger ----------
async function ledgerRows(month, type) {
  const [bills] = await db.query("SELECT * FROM bills WHERE type=? AND DATE_FORMAT(invoice_date,'%Y-%m')=? ORDER BY invoice_date, id", [type, month]);
  const [items] = bills.length ? await db.query('SELECT * FROM bill_items WHERE bill_id IN (?)', [bills.map(b => b.id)]) : [[]];
  const out = [];
  for (const b of bills) {
    const its = items.filter(i => i.bill_id === b.id);
    const inter = Number(b.igst) > 0;
    const lines = its.length ? its : [{ description: '', hsn: '', taxable: b.taxable_value,
      gst_rate: Number(b.taxable_value) ? Math.round((Number(b.cgst) + Number(b.sgst) + Number(b.igst)) * 100 / Number(b.taxable_value)) : 0 }];
    lines.forEach((i, k) => {
      const tax = Math.round(Number(i.taxable) * Number(i.gst_rate)) / 100;
      out.push({
        invoice_date: b.invoice_date, invoice_no: b.invoice_no, party: b.party_name, gstin: b.party_gstin || '',
        kind: b.party_gstin ? 'B2B' : 'B2C', pos: b.place_of_supply || '', hsn: i.hsn || '', description: i.description || '',
        taxable: Number(i.taxable), rate: Number(i.gst_rate),
        cgst: inter ? 0 : tax / 2, sgst: inter ? 0 : tax / 2, igst: inter ? tax : 0,
        cess: k === 0 ? Number(b.cess) : 0, invoice_total: k === 0 ? Number(b.total) : '',
        status: b.status, paid_on: b.paid_on || '', paid_ref: b.paid_ref || '', flags: b.flags || ''
      });
    });
  }
  return out;
}

async function gstSummary(month) {
  const q = `SELECT COUNT(*) bills, COALESCE(SUM(taxable_value),0) taxable, COALESCE(SUM(cgst),0) cgst, COALESCE(SUM(sgst),0) sgst,
    COALESCE(SUM(igst),0) igst, COALESCE(SUM(cess),0) cess, COALESCE(SUM(total),0) total
    FROM bills WHERE type=? AND DATE_FORMAT(invoice_date,'%Y-%m')=?`;
  const [[sales]] = await db.query(q, ['sales', month]);
  const [[purch]] = await db.query(q + ' AND party_gstin IS NOT NULL', ['purchase', month]);
  const net = k => Math.round((Number(sales[k]) - Number(purch[k])) * 100) / 100;
  const [rates] = await db.query(`SELECT i.gst_rate rate, SUM(i.taxable) taxable FROM bill_items i JOIN bills b ON b.id=i.bill_id
    WHERE b.type='sales' AND DATE_FORMAT(b.invoice_date,'%Y-%m')=? GROUP BY i.gst_rate ORDER BY i.gst_rate`, [month]);
  return {
    month, output_tax_sales: sales, itc_purchases: purch, sales_by_rate: rates,
    net_payable_before_setoff: { igst: net('igst'), cgst: net('cgst'), sgst: net('sgst'), cess: net('cess') },
    note: 'ITC counts only purchase bills with a supplier GSTIN. Match it with GSTR-2B before filing. Cross-head set-off is not applied.'
  };
}

// ---------- server ----------
const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
await app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024, files: 20 } });

const auth = (req, res, key) => {
  if (E.API_KEY && (req.headers['x-api-key'] === E.API_KEY || req.query.key === E.API_KEY || key === E.API_KEY)) return true;
  res.code(401).send({ error: 'unauthorized' }); return false;
};

// simple upload page (works from phone)
app.get('/', async (req, res) => res.type('text/html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Account Agent</title><style>body{font-family:system-ui;max-width:520px;margin:24px auto;padding:0 16px}form{border:1px solid #ddd;border-radius:12px;padding:16px;margin:16px 0}
input,button{display:block;width:100%;margin:8px 0;padding:10px;font-size:16px;box-sizing:border-box}button{background:#4f46e5;color:#fff;border:0;border-radius:8px}pre{white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:8px}</style>
<h2>📒 Account Agent</h2><input id=k placeholder="API key" type=password>
<form data-u="/bills"><b>Upload bills</b> (photo / PDF)<input type=file name=file multiple accept="image/*,application/pdf"><button>Read bills</button></form>
<form data-u="/bank"><b>Bank statement</b> (CSV)<input type=file name=file accept=".csv,text/csv"><button>Import & match</button></form>
<p>Month <input id=m type=month value="${today().slice(0, 7)}"></p>
<button onclick="go('/ledger.csv?type=purchase')">Purchase ledger (CSV)</button><button onclick="go('/ledger.csv?type=sales')">Sales ledger (CSV)</button>
<button onclick="go('/gst-summary')">GST summary</button><pre id=o></pre>
<script>
const k=document.getElementById('k');k.value=localStorage.k||'';k.onchange=()=>localStorage.k=k.value;
const go=u=>location.href=u+(u.includes('?')?'&':'?')+'month='+document.getElementById('m').value+'&key='+encodeURIComponent(k.value);
document.querySelectorAll('form').forEach(f=>f.onsubmit=async e=>{e.preventDefault();o.textContent='Working...';
const r=await fetch(f.dataset.u,{method:'POST',headers:{'x-api-key':k.value},body:new FormData(f)});o.textContent=JSON.stringify(await r.json(),null,2)});
</script>`));

// upload bills: multipart "file" (one or many)
app.post('/bills', async (req, res) => {
  if (!auth(req, res)) return;
  const results = [];
  for await (const p of req.parts()) {
    if (p.type !== 'file') continue;
    const buf = await p.toBuffer();
    const mime = p.mimetype === 'application/pdf' || /\.pdf$/i.test(p.filename) ? 'application/pdf' : p.mimetype;
    if (mime !== 'application/pdf' && !mime.startsWith('image/')) { results.push({ file: p.filename, error: 'only images or PDF' }); continue; }
    try { results.push({ file: p.filename, ...(await readBill(buf, mime, p.filename)) }); }
    catch (e) { results.push({ file: p.filename, error: e.message }); }
  }
  return results;
});

// upload bank statement CSV -> import + match
app.post('/bank', async (req, res) => {
  if (!auth(req, res)) return;
  const f = await req.file();
  if (!f) return res.code(400).send({ error: 'file required' });
  const imp = await importBank((await f.toBuffer()).toString('utf8'));
  return { ...imp, ...(await runMatching()) };
});

app.post('/match/run', async (req, res) => { if (!auth(req, res)) return; return dailyRun(); });

// manual match: {txn_id, bill_id}
app.post('/match', async (req, res) => {
  if (!auth(req, res)) return;
  const [[t]] = await db.query('SELECT * FROM transactions WHERE id=?', [req.body?.txn_id]);
  if (!t) return res.code(404).send({ error: 'txn not found' });
  await markPaid(t, req.body.bill_id);
  return { ok: true };
});

app.get('/bills', async (req, res) => {
  if (!auth(req, res)) return;
  const month = req.query.month || today().slice(0, 7);
  const [rows] = await db.query("SELECT id,type,party_name,party_gstin,invoice_no,invoice_date,taxable_value,cgst,sgst,igst,cess,total,status,paid_on,flags FROM bills WHERE DATE_FORMAT(invoice_date,'%Y-%m')=? ORDER BY invoice_date", [month]);
  return rows;
});

app.get('/transactions', async (req, res) => {
  if (!auth(req, res)) return;
  const [rows] = await db.query('SELECT * FROM transactions WHERE match_status=? ORDER BY txn_date DESC LIMIT 500', [req.query.status || 'review']);
  return rows;
});

app.get('/ledger.csv', async (req, res) => {
  if (!auth(req, res)) return;
  const month = req.query.month || today().slice(0, 7), type = req.query.type === 'sales' ? 'sales' : 'purchase';
  const rows = await ledgerRows(month, type);
  const cols = ['invoice_date', 'invoice_no', 'party', 'gstin', 'kind', 'pos', 'hsn', 'description', 'taxable', 'rate', 'cgst', 'sgst', 'igst', 'cess', 'invoice_total', 'status', 'paid_on', 'paid_ref', 'flags'];
  const csv = [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n');
  res.header('Content-Disposition', `attachment; filename="${type}-ledger-${month}.csv"`).type('text/csv').send('﻿' + csv);
});

app.get('/gst-summary', async (req, res) => { if (!auth(req, res)) return; return gstSummary(req.query.month || today().slice(0, 7)); });

// ---------- daily job ----------
let lastRun = null;
setInterval(() => {
  if (nowTime() === (E.MATCH_TIME || '21:00') && lastRun !== today()) {
    lastRun = today();
    dailyRun().catch(e => console.error('Daily run:', e.message));
  }
}, 30_000);

await fs.mkdir(UPLOADS, { recursive: true });
await app.listen({ port: Number(E.PORT || 5090), host: '0.0.0.0' });
console.log(`Account agent on :${E.PORT || 5090}`);

