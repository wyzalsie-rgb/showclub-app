const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const QRCode = require('qrcode');
const session = require('express-session');
const cookieParser = require('cookie-parser');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ credentials: true, origin: true }));
app.use(express.json());
app.use(cookieParser());
app.use(session({
  secret: 'showclub-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static('public'));

// ==========================================
// BAZA DANYCH SQLite
// ==========================================
if (!fs.existsSync('./data')) fs.mkdirSync('./data');

const db = new Database('./data/tickets.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT DEFAULT '',
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    activated_at INTEGER DEFAULT NULL,
    admitted_at INTEGER DEFAULT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT DEFAULT '',
    email TEXT UNIQUE,
    phone TEXT DEFAULT '',
    avatar TEXT DEFAULT NULL,
    social_fb TEXT DEFAULT '',
    social_ig TEXT DEFAULT '',
    social_yt TEXT DEFAULT '',
    social_tt TEXT DEFAULT '',
    points INTEGER DEFAULT 0,
    referral_code TEXT,
    referred_by INTEGER DEFAULT NULL,
    created_at INTEGER NOT NULL,
    last_login INTEGER DEFAULT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target TEXT NOT NULL,
    type TEXT NOT NULL,
    code TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS discounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    price TEXT DEFAULT '',
    image_path TEXT DEFAULT NULL,
    valid_from INTEGER DEFAULT NULL,
    valid_to INTEGER DEFAULT NULL,
    voucher_minutes INTEGER DEFAULT NULL,
    limit_per_user INTEGER DEFAULT 1,
    active INTEGER DEFAULT 1,
    featured INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS discount_uses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discount_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    activated_at INTEGER DEFAULT NULL,
    used_at INTEGER DEFAULT NULL
  );
  CREATE TABLE IF NOT EXISTS point_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    points INTEGER NOT NULL,
    description TEXT DEFAULT '',
    ref_id INTEGER DEFAULT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS live_promos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    discount_percent INTEGER DEFAULT 0,
    valid_minutes INTEGER DEFAULT 15,
    target_status TEXT DEFAULT 'all',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    active INTEGER DEFAULT 1,
    created_by TEXT DEFAULT 'admin'
  );
`);

// Migracje
[
  'ALTER TABLE tickets ADD COLUMN admitted_at INTEGER DEFAULT NULL',
  'ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT NULL',
  'ALTER TABLE users ADD COLUMN social_fb TEXT DEFAULT ""',
  'ALTER TABLE users ADD COLUMN social_ig TEXT DEFAULT ""',
  'ALTER TABLE users ADD COLUMN social_yt TEXT DEFAULT ""',
  'ALTER TABLE users ADD COLUMN social_tt TEXT DEFAULT ""',
  'ALTER TABLE users ADD COLUMN points INTEGER DEFAULT 0',
  'ALTER TABLE users ADD COLUMN referral_code TEXT',
  'ALTER TABLE users ADD COLUMN referred_by INTEGER DEFAULT NULL',
  'ALTER TABLE discounts ADD COLUMN voucher_minutes INTEGER DEFAULT NULL',
  'ALTER TABLE live_promos ADD COLUMN image_path TEXT DEFAULT NULL',
  'ALTER TABLE live_promos ADD COLUMN featured INTEGER DEFAULT 0',
  'ALTER TABLE discount_uses ADD COLUMN ref_id INTEGER DEFAULT NULL',
  'ALTER TABLE discounts ADD COLUMN points_reward INTEGER DEFAULT NULL',
  'ALTER TABLE live_promos ADD COLUMN points_reward INTEGER DEFAULT NULL',
].forEach(sql => { try { db.exec(sql); } catch(e) {} });

// ==========================================
// HELPERS — PUNKTY I STATUSY
// ==========================================
const DEFAULT_STATUS_LEVELS = [
  { key: 'member',  label: 'Klubowicz', minPoints: 20,  icon: '🥉', multiplier: 2, color: '#c59a69' },
  { key: 'vip',     label: 'VIP',       minPoints: 50,  icon: '🥈', multiplier: 3, color: '#a78bfa' },
  { key: 'diamond', label: 'Diamond',   minPoints: 100, icon: '💎', multiplier: 3, color: '#60d4f7' },
];

function getStatusLevels() {
  try {
    const cfg = getConfig();
    if (cfg.statusLevels && Array.isArray(cfg.statusLevels) && cfg.statusLevels.length > 0) {
      return cfg.statusLevels;
    }
  } catch(e) {}
  return DEFAULT_STATUS_LEVELS;
}

// Alias dla kompatybilności
const STATUS_LEVELS = DEFAULT_STATUS_LEVELS;

function getUserStatus(points) {
  const levels = getStatusLevels();
  try {
    const cfg = getConfig();
    var standard = cfg.standardLevel || { key: 'standard', label: 'Standard', minPoints: 0, icon: '⭐', multiplier: 1, color: '#9a9a9a' };
  } catch(e) {
    var standard = { key: 'standard', label: 'Standard', minPoints: 0, icon: '⭐', multiplier: 1, color: '#9a9a9a' };
  }
  let status = standard;
  for (const lvl of levels) {
    if (points >= lvl.minPoints) status = lvl;
  }
  return status;
}

function addPoints(userId, type, basePoints, description, refId = null) {
  const user = db.prepare('SELECT points FROM users WHERE id = ?').get(userId);
  if (!user) return 0;
  const currentStatus = getUserStatus(user.points || 0);
  const earned = basePoints * (currentStatus.multiplier || 1);
  db.prepare('INSERT INTO point_events (user_id, type, points, description, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, type, earned, description, refId, Date.now());
  db.prepare('UPDATE users SET points = points + ? WHERE id = ?').run(earned, userId);
  return earned;
}

// ==========================================
// UPLOAD — logo/hero
// ==========================================
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'public/img/'),
  filename: (req, file, cb) => {
    const name = req.body.isHero ? 'hero' : 'logo';
    cb(null, name + path.extname(file.originalname));
  }
});
const upload = multer({ storage });

const avatarStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = './public/img/avatars/';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `avatar_${req.session.userId}${path.extname(file.originalname)}`);
  }
});
const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Tylko obrazy'));
  }
});

const discountStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = './public/img/discounts/';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `discount_${Date.now()}${path.extname(file.originalname)}`);
  }
});
const uploadDiscount = multer({
  storage: discountStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Tylko obrazy'));
  }
});

// ==========================================
// CONFIG
// ==========================================
function getConfig() {
  return JSON.parse(fs.readFileSync('./config/club.json', 'utf8'));
}
function saveConfig(data) {
  fs.writeFileSync('./config/club.json', JSON.stringify(data, null, 2));
}

function getVoucherMinutes(discount) {
  const cfg = getConfig();
  return discount.voucher_minutes || cfg.voucherMinutes || 30;
}

app.get('/api/config', (req, res) => res.json(getConfig()));
app.post('/api/config', (req, res) => { saveConfig(req.body); res.json({ ok: true }); });
app.post('/api/upload-logo', upload.single('logo'), (req, res) => {
  res.json({ ok: true, path: '/img/' + req.file.filename });
});

// ==========================================
// SMTP
// ==========================================
function createTransporter(smtpConfig) {
  return nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port || 587,
    secure: smtpConfig.port === 465 || smtpConfig.secure === 'ssl',
    auth: { user: smtpConfig.user, pass: smtpConfig.pass },
    tls: { rejectUnauthorized: false }
  });
}

async function sendEmail(to, subject, html) {
  const cfg = getConfig();
  const smtp = cfg.smtp || {};
  if (!smtp.host) {
    console.log(`\n📧 [DEV] Email do: ${to}\nTemat: ${subject}\n`);
    return;
  }
  const transporter = createTransporter(smtp);
  await transporter.sendMail({ from: `"${cfg.clubName}" <${smtp.user}>`, to, subject, html });
}

app.post('/api/smtp/test', async (req, res) => {
  const cfg = getConfig();
  if (!cfg.smtp || !cfg.smtp.host) return res.json({ ok: false, error: 'Brak konfiguracji SMTP.' });
  try {
    const transporter = createTransporter(cfg.smtp);
    await transporter.verify();
    await transporter.sendMail({
      from: `"${cfg.clubName}" <${cfg.smtp.user}>`,
      to: cfg.smtp.user,
      subject: `✓ Test SMTP — ${cfg.clubName}`,
      html: `<div style="font-family:Arial;padding:30px;background:#000;color:#fff;border-radius:12px;border:1px solid ${cfg.colorGold||'#c59a69'}">
        <h2 style="color:${cfg.colorGold||'#c59a69'}">✓ SMTP działa!</h2>
        <p>Konfiguracja dla <strong>${cfg.clubName}</strong> jest poprawna.</p>
      </div>`
    });
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// ==========================================
// AUTH
// ==========================================
function getFullUser(id) {
  const user = db.prepare('SELECT id, name, email, phone, avatar, social_fb, social_ig, social_yt, social_tt, points FROM users WHERE id = ?').get(id);
  if (!user) return null;
  return { ...user, status: getUserStatus(user.points || 0) };
}

app.get('/api/auth/me', (req, res) => {
  if (req.session.userId) {
    const user = getFullUser(req.session.userId);
    if (user) return res.json({ ok: true, user });
  }
  res.json({ ok: false });
});

app.post('/api/auth/send-email-code', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.json({ ok: false, error: 'Podaj adres email.' });
  db.prepare('DELETE FROM auth_codes WHERE target = ? AND type = ?').run(email, 'email');
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  db.prepare('INSERT INTO auth_codes (target, type, code, created_at) VALUES (?, ?, ?, ?)').run(email, 'email', code, Date.now());
  const cfg = getConfig();
  console.log(`\n📧 [AUTH] Kod dla ${email}: ${code}\n`);
  try {
    await sendEmail(email, `Twój kod logowania — ${cfg.clubName}`,
      `<div style="font-family:Arial;padding:30px;background:#000;color:#fff;border-radius:12px;border:1px solid ${cfg.colorGold||'#c59a69'};max-width:500px;margin:0 auto;text-align:center">
        <h2 style="color:${cfg.colorGold||'#c59a69'};margin-bottom:10px">${cfg.clubName}</h2>
        <p style="color:#aaa;margin-bottom:20px">Twój jednorazowy kod logowania:</p>
        <div style="font-size:48px;font-weight:900;letter-spacing:12px;color:#fff;background:#1c1c1e;border-radius:12px;padding:20px;margin:20px 0">${code}</div>
        <p style="color:#666;font-size:13px">Kod ważny przez 10 minut. Nie udostępniaj go nikomu.</p>
      </div>`
    );
  } catch(e) { console.error('Email error:', e.message); }
  res.json({ ok: true });
});

app.post('/api/auth/send-sms-code', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.json({ ok: false, error: 'Podaj numer telefonu.' });
  db.prepare('DELETE FROM auth_codes WHERE target = ? AND type = ?').run(phone, 'sms');
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  db.prepare('INSERT INTO auth_codes (target, type, code, created_at) VALUES (?, ?, ?, ?)').run(phone, 'sms', code, Date.now());
  console.log(`\n📱 [AUTH] Kod SMS dla ${phone}: ${code}\n`);
  res.json({ ok: true, devCode: code });
});

app.post('/api/auth/verify-code', (req, res) => {
  const { target, code, type } = req.body;
  if (!target || !code) return res.json({ ok: false, error: 'Brak danych.' });
  const authCode = db.prepare('SELECT * FROM auth_codes WHERE target = ? AND type = ? AND used = 0 ORDER BY created_at DESC LIMIT 1').get(target, type || 'email');
  if (!authCode) return res.json({ ok: false, error: 'Kod nie istnieje. Wyślij nowy.' });
  const age = (Date.now() - authCode.created_at) / 1000 / 60;
  if (age > 10) return res.json({ ok: false, error: 'Kod wygasł. Wyślij nowy.' });
  if (authCode.code !== code) return res.json({ ok: false, error: 'Nieprawidłowy kod.' });
  db.prepare('UPDATE auth_codes SET used = 1 WHERE id = ?').run(authCode.id);
  let user = db.prepare('SELECT * FROM users WHERE email = ?').get(target);
  if (!user) {
    const result = db.prepare('INSERT INTO users (email, name, phone, created_at) VALUES (?, ?, ?, ?)').run(
      type === 'email' ? target : '', '', type === 'sms' ? target : '', Date.now()
    );
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
  } else {
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(Date.now(), user.id);
  }
  req.session.userId = user.id;
  const needsName = !user.name || user.name.trim() === '';
  res.json({ ok: true, user: getFullUser(user.id), needsName });
});

app.post('/api/auth/update-profile', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Nie jesteś zalogowany.' });
  const { name, phone, social_fb, social_ig, social_yt, social_tt } = req.body;
  db.prepare('UPDATE users SET name = ?, phone = ?, social_fb = ?, social_ig = ?, social_yt = ?, social_tt = ? WHERE id = ?')
    .run(name||'', phone||'', social_fb||'', social_ig||'', social_yt||'', social_tt||'', req.session.userId);
  res.json({ ok: true, user: getFullUser(req.session.userId) });
});

app.post('/api/auth/upload-avatar', uploadAvatar.single('avatar'), (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Nie jesteś zalogowany.' });
  if (!req.file) return res.json({ ok: false, error: 'Brak pliku.' });
  const avatarPath = `/img/avatars/avatar_${req.session.userId}${path.extname(req.file.originalname)}`;
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatarPath, req.session.userId);
  res.json({ ok: true, avatarPath, user: getFullUser(req.session.userId) });
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy();
  res.json({ ok: true });
});

// ==========================================
// TICKETS API
// ==========================================
app.post('/api/ticket/request', (req, res) => {
  const cfg = getConfig();
  let name, email, phone;
  if (req.session.userId) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (user) { name = user.name; email = user.email; phone = user.phone; }
  }
  if (!name) name = req.body.name;
  if (!email) email = req.body.email;
  if (!phone) phone = req.body.phone;
  if (!name || !email) return res.json({ ok: false, error: 'Imię i email są wymagane.' });
  const daysLimit = cfg.ticketDaysLimit || 7;
  const existing = db.prepare('SELECT created_at FROM tickets WHERE email = ? ORDER BY created_at DESC LIMIT 1').get(email);
  if (existing) {
    const diffDays = (Date.now() - existing.created_at) / (1000 * 60 * 60 * 24);
    if (diffDays < daysLimit) {
      const daysLeft = Math.ceil(daysLimit - diffDays);
      return res.json({ ok: false, error: `Wejściówka już pobrana. Kolejna możliwa za ${daysLeft} ${daysLeft === 1 ? 'dzień' : 'dni'}.` });
    }
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO tickets (name, email, phone, token, created_at) VALUES (?, ?, ?, ?, ?)').run(name, email, phone||'', token, Date.now());
  const smtpCfg = cfg.smtp || {};
  const link = `${smtpCfg.appUrl || 'http://localhost:3000'}/ticket.html?token=${token}`;
  sendEmail(email, `Twoja darmowa wejściówka — ${cfg.clubName}`,
    `<div style="background:#f4f4f4;padding:20px;font-family:Arial,sans-serif">
      <div style="max-width:600px;margin:0 auto;background:#000;padding:30px;border-radius:12px;text-align:center;border:1px solid ${cfg.colorGold||'#c59a69'}">
        <h2 style="color:${cfg.colorGold||'#c59a69'}">${cfg.clubName}</h2>
        <p style="color:#fff;font-size:16px">Cześć <strong>${name}</strong>!</p>
        <p style="color:#aaa;font-size:14px">Twoja darmowa wejściówka jest gotowa.<br><strong style="color:#fff">Nie aktywuj jej z góry!</strong><br>Kliknij przycisk dopiero stojąc przy wejściu.</p>
        <a href="${link}" style="display:inline-block;margin:20px 0;background:${cfg.colorGold||'#c59a69'};color:#000;padding:16px 32px;border-radius:8px;font-weight:bold;font-size:18px;text-decoration:none">ODBIERZ WEJŚCIÓWKĘ</a>
        <p style="color:#666;font-size:13px">Ważna: ${cfg.freeEntryDay||'Piątek'} do ${cfg.freeEntryUntil||'23:00'}<br>Po aktywacji masz ${cfg.freeEntryMinutes||10} minut.</p>
        <p style="color:#444;font-size:11px">Jeśli przycisk nie działa:<br>${link}</p>
      </div>
    </div>`
  ).catch(err => console.error('❌ Email:', err.message));
  console.log(`\n📧 [DEV] Link wejściówki: ${link}\n`);
  res.json({ ok: true });
});

app.get('/api/ticket/check/:token', (req, res) => {
  const ticket = db.prepare('SELECT * FROM tickets WHERE token = ?').get(req.params.token);
  const cfg = getConfig();
  if (!ticket) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  const limitSeconds = (cfg.freeEntryMinutes || 10) * 60;
  if (!ticket.activated_at) return res.json({ ok: true, status: 'pending', name: ticket.name });
  if (ticket.admitted_at) return res.json({ ok: true, status: 'admitted', name: ticket.name });
  const elapsed = Math.floor((Date.now() - ticket.activated_at) / 1000);
  const remaining = limitSeconds - elapsed;
  if (remaining > 0) return res.json({ ok: true, status: 'active', name: ticket.name, remaining, total: limitSeconds });
  return res.json({ ok: true, status: 'expired', name: ticket.name });
});

app.post('/api/ticket/activate/:token', (req, res) => {
  const ticket = db.prepare('SELECT * FROM tickets WHERE token = ?').get(req.params.token);
  if (!ticket) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  if (ticket.activated_at) return res.json({ ok: false, error: 'Token już aktywowany.' });
  db.prepare('UPDATE tickets SET activated_at = ? WHERE token = ?').run(Date.now(), req.params.token);
  const cfg = getConfig();
  const limitSeconds = (cfg.freeEntryMinutes || 10) * 60;
  res.json({ ok: true, remaining: limitSeconds, total: limitSeconds, name: ticket.name });
});

app.get('/api/ticket/door/:token', (req, res) => {
  const ticket = db.prepare('SELECT * FROM tickets WHERE token = ?').get(req.params.token);
  const cfg = getConfig();
  if (!ticket) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  const limitSeconds = (cfg.freeEntryMinutes || 10) * 60;
  if (!ticket.activated_at) return res.json({ ok: true, status: 'pending', name: ticket.name });
  if (ticket.admitted_at) return res.json({ ok: true, status: 'admitted', name: ticket.name });
  const elapsed = Math.floor((Date.now() - ticket.activated_at) / 1000);
  const remaining = limitSeconds - elapsed;
  if (remaining > 0) return res.json({ ok: true, status: 'active', name: ticket.name, remaining, total: limitSeconds });
  return res.json({ ok: true, status: 'expired', name: ticket.name });
});

app.post('/api/ticket/admit/:token', (req, res) => {
  const ticket = db.prepare('SELECT * FROM tickets WHERE token = ?').get(req.params.token);
  if (!ticket) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  if (!ticket.activated_at) return res.json({ ok: false, error: 'Wejściówka nie aktywowana.' });
  if (ticket.admitted_at) return res.json({ ok: false, error: 'Już wpuszczony.', alreadyAdmitted: true });
  const cfg = getConfig();
  const limitSeconds = (cfg.freeEntryMinutes || 10) * 60;
  const elapsed = Math.floor((Date.now() - ticket.activated_at) / 1000);
  if (elapsed > limitSeconds) return res.json({ ok: false, error: 'Wejściówka wygasła.' });
  db.prepare('UPDATE tickets SET admitted_at = ? WHERE token = ?').run(Date.now(), req.params.token);
  // Nalicz punkty za wejście
  const admittedUser = db.prepare('SELECT id, points FROM users WHERE email = ?').get(ticket.email);
  if (admittedUser) {
    const entryCfg = getConfig();
    addPoints(admittedUser.id, 'entry', entryCfg.pointsPerEntry || 10, 'Wejście do klubu');
  }
  res.json({ ok: true, name: ticket.name });
});

app.get('/api/ticket/qr/:token', async (req, res) => {
  const cfg = getConfig();
  const baseUrl = cfg.smtp?.appUrl || 'http://localhost:3000';
  const url = `${baseUrl}/door.html?token=${req.params.token}`;
  try {
    const qr = await QRCode.toDataURL(url, { width: 300, margin: 2, color: { dark: '#000000', light: '#ffffff' } });
    res.json({ ok: true, qr, url });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

app.get('/api/ticket/by-token/:token', (req, res) => {
  const ticket = db.prepare('SELECT * FROM tickets WHERE token = ?').get(req.params.token);
  if (!ticket) return res.json({ ok: false, error: 'Nie znaleziono.' });
  const user = db.prepare('SELECT id, name, email, phone, avatar, points FROM users WHERE email = ?').get(ticket.email);
  if (!user) return res.json({ ok: false, error: 'Użytkownik nie ma konta.' });
  res.json({ ok: true, user, ticket });
});

app.get('/api/tickets', (req, res) => {
  const tickets = db.prepare('SELECT * FROM tickets ORDER BY created_at DESC').all();
  res.json(tickets);
});

app.delete('/api/ticket/:id', (req, res) => {
  db.prepare('DELETE FROM tickets WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/tickets/csv', (req, res) => {
  const cfg = getConfig();
  const tickets = db.prepare('SELECT * FROM tickets ORDER BY created_at DESC').all();
  const rows = [
    ['ID','Imię','Email','Telefon','Data pobrania','Aktywowano','Wpuszczono','Status'],
    ...tickets.map(t => [
      t.id, t.name, t.email, t.phone,
      new Date(t.created_at).toLocaleString('pl-PL'),
      t.activated_at ? new Date(t.activated_at).toLocaleString('pl-PL') : '-',
      t.admitted_at ? new Date(t.admitted_at).toLocaleString('pl-PL') : '-',
      t.admitted_at ? 'Wpuszczony' : !t.activated_at ? 'Nieaktywny' :
        (Date.now()-t.activated_at)/1000 < (cfg.freeEntryMinutes||10)*60 ? 'Aktywny' : 'Wygasły'
    ])
  ];
  const csv = rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=wejsciowki_${new Date().toISOString().slice(0,10)}.csv`);
  res.send('\uFEFF' + csv);
});

// ==========================================
// DISCOUNTS API
// ==========================================

app.get('/api/discounts', (req, res) => {
  const discounts = db.prepare('SELECT * FROM discounts WHERE active = 1 ORDER BY featured DESC, created_at DESC').all();
  res.json(discounts);
});

app.get('/api/discounts/all', (req, res) => {
  const discounts = db.prepare('SELECT * FROM discounts ORDER BY created_at DESC').all();
  const withStats = discounts.map(d => ({
    ...d,
    uses_total: db.prepare('SELECT COUNT(*) as c FROM discount_uses WHERE discount_id = ?').get(d.id)?.c || 0,
    uses_realized: db.prepare('SELECT COUNT(*) as c FROM discount_uses WHERE discount_id = ? AND used_at IS NOT NULL').get(d.id)?.c || 0,
  }));
  res.json(withStats);
});

app.post('/api/discounts', uploadDiscount.single('image'), (req, res) => {
  const { name, description, price, valid_from, valid_to, voucher_minutes, limit_per_user, active, featured, points_reward } = req.body;
  if (!name) return res.json({ ok: false, error: 'Nazwa jest wymagana.' });
  const image_path = req.file ? `/img/discounts/${req.file.filename}` : null;
  const result = db.prepare(`
    INSERT INTO discounts (name, description, price, image_path, valid_from, valid_to, voucher_minutes, limit_per_user, active, featured, points_reward, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name,
    description || '',
    price || '',
    image_path,
    valid_from ? parseInt(valid_from) : null,
    valid_to ? parseInt(valid_to) : null,
    voucher_minutes ? parseInt(voucher_minutes) : null,
    parseInt(limit_per_user) || 1,
    active === '0' ? 0 : 1,
    featured === '1' ? 1 : 0,
    points_reward !== '' && points_reward !== undefined ? parseInt(points_reward) : null,
    Date.now()
  );
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.put('/api/discounts/:id', uploadDiscount.single('image'), (req, res) => {
  const discount = db.prepare('SELECT * FROM discounts WHERE id = ?').get(req.params.id);
  if (!discount) return res.json({ ok: false, error: 'Nie znaleziono.' });
  const { name, description, price, valid_from, valid_to, voucher_minutes, limit_per_user, active, featured, points_reward } = req.body;
  const image_path = req.file ? `/img/discounts/${req.file.filename}` : discount.image_path;
  db.prepare(`
    UPDATE discounts SET name=?, description=?, price=?, image_path=?, valid_from=?, valid_to=?, voucher_minutes=?, limit_per_user=?, active=?, featured=?, points_reward=?
    WHERE id=?
  `).run(
    name || discount.name,
    description !== undefined ? description : discount.description,
    price !== undefined ? price : discount.price,
    image_path,
    valid_from ? parseInt(valid_from) : (valid_from === '' ? null : discount.valid_from),
    valid_to ? parseInt(valid_to) : (valid_to === '' ? null : discount.valid_to),
    voucher_minutes ? parseInt(voucher_minutes) : (voucher_minutes === '' ? null : discount.voucher_minutes),
    limit_per_user ? parseInt(limit_per_user) : discount.limit_per_user,
    active !== undefined ? (active === '1' || active === true ? 1 : 0) : discount.active,
    featured !== undefined ? (featured === '1' || featured === true ? 1 : 0) : discount.featured,
    points_reward !== undefined ? (points_reward === '' ? null : parseInt(points_reward)) : discount.points_reward,
    req.params.id
  );
  res.json({ ok: true });
});

app.delete('/api/discounts/:id', (req, res) => {
  db.prepare('DELETE FROM discount_uses WHERE discount_id = ?').run(req.params.id);
  db.prepare('DELETE FROM discounts WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Pobierz voucher — jeśli użytkownik ma nieużyty, zwróć istniejący
app.post('/api/discounts/:id/claim', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Musisz być zalogowany.' });
  const discount = db.prepare('SELECT * FROM discounts WHERE id = ? AND active = 1').get(req.params.id);
  if (!discount) return res.json({ ok: false, error: 'Zniżka niedostępna.' });

  const now = Date.now();
  if (discount.valid_from && now < discount.valid_from) return res.json({ ok: false, error: 'Zniżka jeszcze nieaktywna.' });
  if (discount.valid_to && now > discount.valid_to) return res.json({ ok: false, error: 'Zniżka wygasła.' });

  // Sprawdź czy użytkownik ma już aktywny/nieużyty voucher tej zniżki
  const activeVoucher = db.prepare(
    'SELECT * FROM discount_uses WHERE discount_id = ? AND user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1'
  ).get(req.params.id, req.session.userId);

  if (activeVoucher) {
    // Sprawdź czy nie wygasł (aktywowany i przekroczony czas)
    if (activeVoucher.activated_at) {
      const voucherSecs = getVoucherMinutes(discount) * 60;
      const elapsed = Math.floor((now - activeVoucher.activated_at) / 1000);
      if (elapsed > voucherSecs) {
        // Wygasł — pozwól pobrać nowy jeśli limit nie osiągnięty
        const usedCount = db.prepare(
          'SELECT COUNT(*) as c FROM discount_uses WHERE discount_id = ? AND user_id = ? AND used_at IS NOT NULL'
        ).get(req.params.id, req.session.userId)?.c || 0;
        if (usedCount >= (discount.limit_per_user || 1)) {
          return res.json({ ok: false, error: 'Wykorzystałeś już limit tej zniżki.', limitReached: true });
        }
        // Stary wygasły voucher — stwórz nowy
        const token = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO discount_uses (discount_id, user_id, token, created_at) VALUES (?, ?, ?, ?)').run(
          req.params.id, req.session.userId, token, now
        );
        return res.json({ ok: true, token });
      }
    }
    // Zwróć istniejący aktywny/pending voucher
    return res.json({ ok: true, token: activeVoucher.token, existing: true });
  }

  // Sprawdź limit zrealizowanych
  const usedCount = db.prepare(
    'SELECT COUNT(*) as c FROM discount_uses WHERE discount_id = ? AND user_id = ? AND used_at IS NOT NULL'
  ).get(req.params.id, req.session.userId)?.c || 0;
  if (usedCount >= (discount.limit_per_user || 1)) {
    return res.json({ ok: false, error: 'Wykorzystałeś już limit tej zniżki.', limitReached: true });
  }

  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO discount_uses (discount_id, user_id, token, created_at) VALUES (?, ?, ?, ?)').run(
    req.params.id, req.session.userId, token, now
  );
  res.json({ ok: true, token });
});

// Sprawdź voucher
app.get('/api/discounts/use/:token', (req, res) => {
  const use = db.prepare('SELECT * FROM discount_uses WHERE token = ?').get(req.params.token);
  if (!use) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  const discount = db.prepare('SELECT * FROM discounts WHERE id = ?').get(use.discount_id);
  const user = db.prepare('SELECT id, name, email, phone, avatar, points FROM users WHERE id = ?').get(use.user_id);
  const voucherSecs = getVoucherMinutes(discount) * 60;
  const now = Date.now();

  if (use.used_at) return res.json({ ok: true, status: 'used', discount, user, use, voucherMinutes: getVoucherMinutes(discount) });

  if (use.activated_at) {
    const elapsed = Math.floor((now - use.activated_at) / 1000);
    const remaining = voucherSecs - elapsed;
    if (remaining <= 0) {
      return res.json({ ok: true, status: 'expired', discount, user, use, voucherMinutes: getVoucherMinutes(discount) });
    }
    return res.json({ ok: true, status: 'active', discount, user, use, remaining, total: voucherSecs, voucherMinutes: getVoucherMinutes(discount) });
  }

  return res.json({ ok: true, status: 'pending', discount, user, use, voucherMinutes: getVoucherMinutes(discount) });
});

// Aktywuj voucher
app.post('/api/discounts/use/:token/activate', (req, res) => {
  const use = db.prepare('SELECT * FROM discount_uses WHERE token = ?').get(req.params.token);
  if (!use) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  if (use.used_at) return res.json({ ok: false, error: 'Voucher już wykorzystany.' });
  if (use.activated_at) return res.json({ ok: false, error: 'Voucher już aktywowany.' });
  const discount = db.prepare('SELECT * FROM discounts WHERE id = ?').get(use.discount_id);
  const voucherSecs = getVoucherMinutes(discount) * 60;
  db.prepare('UPDATE discount_uses SET activated_at = ? WHERE token = ?').run(Date.now(), req.params.token);
  res.json({ ok: true, remaining: voucherSecs, total: voucherSecs, voucherMinutes: getVoucherMinutes(discount) });
});

// Zrealizuj voucher (barman)
app.post('/api/discounts/use/:token/realize', (req, res) => {
  const use = db.prepare('SELECT * FROM discount_uses WHERE token = ?').get(req.params.token);
  if (!use) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  if (use.used_at) return res.json({ ok: false, error: 'Voucher już wykorzystany.', alreadyUsed: true });
  if (!use.activated_at) return res.json({ ok: false, error: 'Voucher nie jest aktywowany.' });
  const discount = db.prepare('SELECT * FROM discounts WHERE id = ?').get(use.discount_id);
  const voucherSecs = getVoucherMinutes(discount) * 60;
  const elapsed = Math.floor((Date.now() - use.activated_at) / 1000);
  if (elapsed > voucherSecs) return res.json({ ok: false, error: 'Voucher wygasł.' });
  db.prepare('UPDATE discount_uses SET used_at = ? WHERE token = ?').run(Date.now(), req.params.token);
  // Nalicz punkty — indywidualne lub globalne
  const discountCfg = getConfig();
  const pts = discount.points_reward !== null && discount.points_reward !== undefined ? discount.points_reward : (discountCfg.pointsPerDiscount || 5);
  addPoints(use.user_id, 'discount_use', pts, `Zniżka: ${discount.name}`, discount.id);
  const user = db.prepare('SELECT name FROM users WHERE id = ?').get(use.user_id);
  res.json({ ok: true, discount, user });
});

// QR dla vouchera
app.get('/api/discounts/use/:token/qr', async (req, res) => {
  const cfg = getConfig();
  const baseUrl = cfg.smtp?.appUrl || 'http://localhost:3000';
  const url = `${baseUrl}/barman.html?token=${req.params.token}`;
  try {
    const qr = await QRCode.toDataURL(url, { width: 300, margin: 2, color: { dark: '#000000', light: '#ffffff' } });
    res.json({ ok: true, qr, url });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// Moje vouchery
app.get('/api/my-discounts', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Nie zalogowany.' });
  const uses = db.prepare(`
    SELECT du.*, d.name as discount_name, d.description, d.price, d.image_path, d.valid_to, d.limit_per_user, d.voucher_minutes
    FROM discount_uses du
    JOIN discounts d ON d.id = du.discount_id
    WHERE du.user_id = ?
    ORDER BY du.created_at DESC
  `).all(req.session.userId);
  res.json({ ok: true, uses });
});

// ==========================================
// USERS ADMIN
// ==========================================
app.get('/api/users', (req, res) => {
  const users = db.prepare('SELECT id, name, email, phone, avatar, points, created_at, last_login FROM users ORDER BY created_at DESC').all();
  res.json(users.map(u => ({ ...u, status: getUserStatus(u.points || 0) })));
});

app.delete('/api/users/:id', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.json({ ok: false, error: 'Nie znaleziono.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/users/:id', (req, res) => {
  const user = db.prepare('SELECT id, name, email, phone, avatar, social_fb, social_ig, social_yt, social_tt, points, created_at, last_login FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.json({ ok: false, error: 'Nie znaleziono.' });
  const tickets = db.prepare('SELECT * FROM tickets WHERE email = ? ORDER BY created_at DESC').all(user.email);
  const discountUses = db.prepare(`
    SELECT du.*, d.name as discount_name FROM discount_uses du
    JOIN discounts d ON d.id = du.discount_id
    WHERE du.user_id = ? ORDER BY du.created_at DESC LIMIT 20
  `).all(user.id);
  const pointHistory = db.prepare('SELECT * FROM point_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 30').all(user.id);
  const status = getUserStatus(user.points || 0);
  const levels = getStatusLevels();
  const nextLevel = levels.find(l => l.minPoints > (user.points || 0)) || null;
  res.json({ ok: true, user: { ...user, status }, tickets, discountUses, pointHistory, nextLevel });
});

// ==========================================
// ENTRY DAYS
// ==========================================
app.get('/api/entry-days', (req, res) => {
  res.json(getConfig().entryDays || []);
});

app.post('/api/entry-days', (req, res) => {
  const cfg = getConfig();
  cfg.entryDays = req.body;
  saveConfig(cfg);
  res.json({ ok: true });
});

// ==========================================
// POINTS & STATUS API
// ==========================================
app.get('/api/status-levels', (req, res) => {
  const cfg = getConfig();
  // Jeśli mamy zapisany standard w configu, użyj go; inaczej domyślny
  const standardLevel = cfg.standardLevel || { key: 'standard', label: 'Standard', minPoints: 0, icon: '⭐', multiplier: 1, color: '#9a9a9a' };
  res.json([standardLevel, ...getStatusLevels()]);
});

app.post('/api/status-levels', (req, res) => {
  const allLevels = req.body;
  if (!Array.isArray(allLevels) || allLevels.length === 0) {
    return res.json({ ok: false, error: 'Nieprawidłowy format.' });
  }
  const cfg = getConfig();
  // Oddziel Standard od pozostałych
  const standard = allLevels.find(l => l.key === 'standard');
  const otherLevels = allLevels.filter(l => l.key !== 'standard');
  if (standard) cfg.standardLevel = standard;
  cfg.statusLevels = otherLevels;
  saveConfig(cfg);
  res.json({ ok: true });
});

app.get('/api/my-points', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Nie zalogowany.' });
  const user = getFullUser(req.session.userId);
  const history = db.prepare('SELECT * FROM point_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.session.userId);
  const levels = getStatusLevels();
  const nextLevel = levels.find(l => l.minPoints > (user?.points || 0)) || null;
  res.json({ ok: true, points: user?.points || 0, status: user?.status, history, nextLevel });
});

app.post('/api/users/:id/points', (req, res) => {
  const raw = req.body.points;
  const pts = parseInt(raw, 10);
  if (raw === undefined || raw === null || raw === '' || isNaN(pts)) {
    return res.json({ ok: false, error: 'Podaj liczbę punktów (może być ujemna).' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.json({ ok: false, error: 'Nie znaleziono użytkownika.' });
  const desc = req.body.description || (pts >= 0 ? 'Ręczne przyznanie przez admina' : 'Ręczne odebranie przez admina');
  db.prepare('INSERT INTO point_events (user_id, type, points, description, created_at) VALUES (?, ?, ?, ?, ?)').run(req.params.id, 'manual', pts, desc, Date.now());
  db.prepare('UPDATE users SET points = MAX(0, points + ?) WHERE id = ?').run(pts, req.params.id);
  res.json({ ok: true, user: getFullUser(parseInt(req.params.id)) });
});

// Upload dla Live Promo
const livePromoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = './public/img/live-promos/';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `livepromo_${Date.now()}${path.extname(file.originalname)}`);
  }
});
const uploadLivePromo = multer({
  storage: livePromoStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Tylko obrazy'));
  }
});

// ==========================================
// LIVE PROMOS API
// ==========================================
app.get('/api/live-promos/active', (req, res) => {
  const now = Date.now();
  let promos = db.prepare('SELECT * FROM live_promos WHERE active = 1 AND expires_at > ? ORDER BY created_at DESC').all(now);
  if (req.session.userId) {
    const user = db.prepare('SELECT points FROM users WHERE id = ?').get(req.session.userId);
    const userStatus = getUserStatus(user?.points || 0);
    const levels = ['standard','member','vip','diamond'];
    const userIdx = levels.indexOf(userStatus.key);
    promos = promos.filter(p => {
      if (p.target_status === 'all') return true;
      const targetIdx = levels.indexOf(p.target_status);
      return userIdx >= targetIdx;
    });
  } else {
    promos = promos.filter(p => p.target_status === 'all');
  }
  res.json(promos.map(p => ({ ...p, remainingSeconds: Math.floor((p.expires_at - now) / 1000) })));
});

app.get('/api/live-promos', (req, res) => {
  const now = Date.now();
  const promos = db.prepare('SELECT * FROM live_promos ORDER BY created_at DESC LIMIT 100').all();
  res.json(promos.map(p => ({ ...p, expired: p.expires_at <= now, remainingSeconds: Math.max(0, Math.floor((p.expires_at - now) / 1000)) })));
});

app.post('/api/upload-livepromo-img', uploadLivePromo.single('logo'), (req, res) => {
  if (!req.file) return res.json({ ok: false, error: 'Brak pliku.' });
  res.json({ ok: true, path: `/img/live-promos/${req.file.filename}` });
});

app.post('/api/live-promos', (req, res) => {
  const { title, description, discount_percent, valid_minutes, target_status, featured, image_path, points_reward } = req.body;
  if (!title) return res.json({ ok: false, error: 'Tytuł jest wymagany.' });
  const mins = parseInt(valid_minutes) || 15;
  const now = Date.now();
  const isFeatured = featured ? 1 : 0;
  const imgPath = image_path || null;
  const lpr = points_reward !== '' && points_reward !== undefined ? parseInt(points_reward) : null;
  const result = db.prepare('INSERT INTO live_promos (title, description, discount_percent, valid_minutes, target_status, created_at, expires_at, active, image_path, featured, points_reward) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)').run(
    title, description || '', parseInt(discount_percent) || 0, mins, target_status || 'all', now, now + mins * 60 * 1000, imgPath, isFeatured, lpr
  );
  console.log(`\n🔥 [LIVE PROMO] "${title}" — ${mins} min, cel: ${target_status||'all'}, featured: ${isFeatured}\n`);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.delete('/api/live-promos/:id', (req, res) => {
  db.prepare('UPDATE live_promos SET active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Live Promo — claim voucher
app.post('/api/live-promos/:id/claim', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Musisz być zalogowany.' });
  const promo = db.prepare('SELECT * FROM live_promos WHERE id = ? AND active = 1 AND expires_at > ?').get(req.params.id, Date.now());
  if (!promo) return res.json({ ok: false, error: 'Promocja wygasła lub nie istnieje.' });
  // Sprawdź czy ma już voucher
  const existing = db.prepare('SELECT * FROM discount_uses WHERE ref_id = ? AND user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1').get(parseInt(req.params.id), req.session.userId);
  if (existing) return res.json({ ok: true, token: existing.token, status: existing.activated_at ? 'active' : 'pending' });
  const token = require('crypto').randomBytes(24).toString('hex');
  db.prepare('INSERT INTO discount_uses (discount_id, user_id, token, created_at, ref_id) VALUES (0, ?, ?, ?, ?)').run(req.session.userId, token, Date.now(), parseInt(req.params.id));
  res.json({ ok: true, token, status: 'pending' });
});

// Live Promo — moj voucher
app.get('/api/live-promos/:id/my-voucher', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const use = db.prepare('SELECT * FROM discount_uses WHERE ref_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1').get(parseInt(req.params.id), req.session.userId);
  if (!use) return res.json({ ok: false });
  const now = Date.now();
  const promo = db.prepare('SELECT * FROM live_promos WHERE id = ?').get(parseInt(req.params.id));
  if (!promo) return res.json({ ok: false });
  const voucherSecs = (promo.valid_minutes || 15) * 60;
  if (use.used_at) return res.json({ ok: true, token: use.token, status: 'used' });
  if (use.activated_at) {
    const elapsed = Math.floor((now - use.activated_at) / 1000);
    const remaining = voucherSecs - elapsed;
    if (remaining <= 0) return res.json({ ok: true, token: use.token, status: 'expired' });
    return res.json({ ok: true, token: use.token, status: 'active', remaining, total: voucherSecs });
  }
  return res.json({ ok: true, token: use.token, status: 'pending' });
});

// Live Promo — aktywuj
app.post('/api/live-promos/:id/activate', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Musisz być zalogowany.' });
  const promo = db.prepare('SELECT * FROM live_promos WHERE id = ?').get(parseInt(req.params.id));
  if (!promo) return res.json({ ok: false, error: 'Nie znaleziono.' });
  const use = db.prepare('SELECT * FROM discount_uses WHERE ref_id = ? AND user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1').get(parseInt(req.params.id), req.session.userId);
  if (!use) return res.json({ ok: false, error: 'Brak vouchera.' });
  if (use.activated_at) return res.json({ ok: false, error: 'Już aktywowany.' });
  db.prepare('UPDATE discount_uses SET activated_at = ? WHERE id = ?').run(Date.now(), use.id);
  const voucherSecs = (promo.valid_minutes || 15) * 60;
  res.json({ ok: true, token: use.token, remaining: voucherSecs, total: voucherSecs });
});

// Live Promo — QR kod
app.get('/api/live-promos/:id/qr', async (req, res) => {
  const cfg = getConfig();
  const baseUrl = cfg.smtp?.appUrl || 'http://localhost:3000';
  const token = req.query.token || '';
  const url = `${baseUrl}/barman.html?livetoken=${token}`;
  try {
    const qr = await QRCode.toDataURL(url, { width: 300, margin: 2, color: { dark: '#000000', light: '#ffffff' } });
    res.json({ ok: true, qr, url });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// Live Promo — status vouchera (polling przez gosća)
app.get('/api/live-promos/:id/voucher-status', (req, res) => {
  const token = req.query.token;
  if (!token) return res.json({ status: 'unknown' });
  const use = db.prepare('SELECT * FROM discount_uses WHERE token = ?').get(token);
  if (!use) return res.json({ status: 'unknown' });
  if (use.used_at) return res.json({ status: 'used' });
  const promo = db.prepare('SELECT * FROM live_promos WHERE id = ?').get(use.ref_id);
  if (!promo) return res.json({ status: 'expired' });
  if (use.activated_at) {
    const elapsed = Math.floor((Date.now() - use.activated_at) / 1000);
    if (elapsed > (promo.valid_minutes||15)*60) return res.json({ status: 'expired' });
    return res.json({ status: 'active', remaining: (promo.valid_minutes||15)*60 - elapsed });
  }
  return res.json({ status: 'pending' });
});

// Live Promo — realizacja przez barmana (skan QR)
app.post('/api/live-promos/realize/:token', (req, res) => {
  const use = db.prepare('SELECT * FROM discount_uses WHERE token = ?').get(req.params.token);
  if (!use) return res.json({ ok: false, error: 'Nieprawidłowy token.' });
  if (use.used_at) return res.json({ ok: false, error: 'Już zrealizowano.', alreadyUsed: true });
  if (!use.activated_at) return res.json({ ok: false, error: 'Nie jest aktywowany.' });
  const promo = db.prepare('SELECT * FROM live_promos WHERE id = ?').get(use.ref_id);
  if (!promo) return res.json({ ok: false, error: 'Nie znaleziono promocji.' });
  const elapsed = Math.floor((Date.now() - use.activated_at) / 1000);
  if (elapsed > (promo.valid_minutes||15)*60) return res.json({ ok: false, error: 'Voucher wygasł.' });
  db.prepare('UPDATE discount_uses SET used_at = ? WHERE token = ?').run(Date.now(), req.params.token);
  const user = db.prepare('SELECT name FROM users WHERE id = ?').get(use.user_id);
  // Nalicz punkty — indywidualne lub globalne
  const cfg = getConfig();
  const lpts = promo.points_reward !== null && promo.points_reward !== undefined ? promo.points_reward : (cfg.pointsPerDiscount || 5);
  addPoints(use.user_id, 'discount_use', lpts, `Live Promo: ${promo.title}`, promo.id);
  res.json({ ok: true, promo, user });
});

app.get('/api/on-site', (req, res) => {
  const cfg = getConfig();
  const windowMs = (cfg.onSiteWindowMinutes || 180) * 60 * 1000;
  const since = Date.now() - windowMs;
  const admitted = db.prepare('SELECT t.*, u.id as user_id, u.name as user_name, u.points as user_points FROM tickets t LEFT JOIN users u ON u.email = t.email WHERE t.admitted_at IS NOT NULL AND t.admitted_at > ? ORDER BY t.admitted_at DESC').all(since);
  const guests = admitted.map(t => ({ ticket_id: t.id, name: t.user_name || t.name, user_id: t.user_id, points: t.user_points || 0, status: getUserStatus(t.user_points || 0), admitted_at: t.admitted_at }));
  res.json({ ok: true, count: guests.length, guests });
});

// ==========================================
// ROUTING
// ==========================================
app.get('/', (req, res) => {
  const cfg = getConfig();
  if (!cfg.setupDone) {
    res.sendFile(path.join(__dirname, 'public', 'setup.html'));
  } else {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.listen(PORT, () => {
  console.log(`\n✅ ShowClub działa na http://localhost:${PORT}\n`);
});