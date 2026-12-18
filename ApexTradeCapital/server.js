require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const cron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || 'apextradecapital_secret_key_2026';

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('UNHANDLED REJECTION:', err);
});

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
    cb(null, `proof_${Date.now()}_${Math.round(Math.random() * 1e6)}${ext}`);
  }
});
const upload = multer({ storage });

const dbUrl = process.env.DATABASE_URL || process.env.MYSQL_URL || '';
const dbConfig = dbUrl
  ? dbUrl
  : {
      host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
      port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),
      user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
      password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD || '',
      database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'railway',
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      connectTimeout: 15000
    };

const pool = typeof dbConfig === 'string' ? mysql.createPool(dbConfig) : mysql.createPool(dbConfig);
let dbReady = false;
let initPromise = null;

async function ensureColumn(conn, table, col, def) {
  const [rows] = await conn.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [col]);
  if (!rows || rows.length === 0) {
    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${col}\` ${def}`);
  }
}

async function initDB() {
  if (dbReady) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const conn = await pool.getConnection();
    try {
      await conn.query(`
        CREATE TABLE IF NOT EXISTS platform_settings (
          id INT PRIMARY KEY,
          daily_roi_rate DECIMAL(6,3) NOT NULL DEFAULT 0.500,
          ib_daily_rate DECIMAL(6,3) NOT NULL DEFAULT 0.500,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);

      await conn.query(`
        INSERT IGNORE INTO platform_settings (id, daily_roi_rate, ib_daily_rate)
        VALUES (1, 0.500, 0.500)
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS users (
          id INT AUTO_INCREMENT PRIMARY KEY,
          full_name VARCHAR(120) NOT NULL,
          email VARCHAR(160) NOT NULL UNIQUE,
          password_hash VARCHAR(255) NOT NULL,
          role VARCHAR(20) NOT NULL DEFAULT 'user',
          referral_code VARCHAR(40) NULL,
          referred_by INT NULL,
          wallet_balance DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          ib_balance DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          total_earned DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          reg_fee_paid TINYINT(1) NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await ensureColumn(conn, 'users', 'referral_code', 'VARCHAR(40) NULL');
      await ensureColumn(conn, 'users', 'referred_by', 'INT NULL');
      await ensureColumn(conn, 'users', 'wallet_balance', 'DECIMAL(14,2) NOT NULL DEFAULT 0.00');
      await ensureColumn(conn, 'users', 'ib_balance', 'DECIMAL(14,2) NOT NULL DEFAULT 0.00');
      await ensureColumn(conn, 'users', 'total_earned', 'DECIMAL(14,2) NOT NULL DEFAULT 0.00');
      await ensureColumn(conn, 'users', 'reg_fee_paid', 'TINYINT(1) NOT NULL DEFAULT 0');

      await conn.query(`
        CREATE TABLE IF NOT EXISTS packages (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          amount DECIMAL(14,2) NOT NULL,
          daily_rate DECIMAL(6,4) NOT NULL DEFAULT 0.0050,
          max_multiplier DECIMAL(6,2) NOT NULL DEFAULT 2.00,
          reg_fee DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          description VARCHAR(255) DEFAULT ''
        )
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS user_packages (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          package_id INT NOT NULL,
          package_name VARCHAR(100) NOT NULL,
          invested_amount DECIMAL(14,2) NOT NULL,
          earned_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          max_earning_limit DECIMAL(14,2) NOT NULL,
          txid VARCHAR(140) DEFAULT '',
          receipt_image VARCHAR(255) DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          approved_at TIMESTAMP NULL
        )
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS user_wallets (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL UNIQUE,
          binance_uid VARCHAR(100) DEFAULT '',
          binance_pay_id VARCHAR(100) DEFAULT '',
          wallet_address VARCHAR(180) DEFAULT '',
          network VARCHAR(40) DEFAULT 'BEP20',
          qr_image VARCHAR(255) DEFAULT '',
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS withdrawals (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          source_wallet VARCHAR(20) NOT NULL DEFAULT 'main',
          amount DECIMAL(14,2) NOT NULL,
          fee_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          net_amount DECIMAL(14,2) NOT NULL,
          destination VARCHAR(200) DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          processed_at TIMESTAMP NULL
        )
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS ib_commissions (
          id INT AUTO_INCREMENT PRIMARY KEY,
          ib_user_id INT NOT NULL,
          from_user_id INT NOT NULL,
          package_id INT NOT NULL,
          invested_amount DECIMAL(14,2) NOT NULL,
          commission_amount DECIMAL(14,2) NOT NULL,
          rate DECIMAL(6,4) NOT NULL DEFAULT 0.0050,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const [pkgCount] = await conn.query('SELECT COUNT(*) AS cnt FROM packages');
      if (Number(pkgCount[0].cnt) === 0) {
        await conn.query(`
          INSERT INTO packages (name, amount, daily_rate, max_multiplier, reg_fee, description) VALUES
          ('Starter Plan', 100.00, 0.0050, 2.00, 10.00, 'Daily ROI up to 200% earning cap'),
          ('Growth Plan', 500.00, 0.0050, 2.00, 10.00, 'Daily ROI up to 200% earning cap'),
          ('Pro Capital', 1000.00, 0.0050, 2.00, 10.00, 'Daily ROI up to 200% earning cap'),
          ('VIP Whale', 5000.00, 0.0050, 2.00, 10.00, 'Daily ROI up to 200% earning cap')
        `);
      }

      const adminEmail = process.env.ADMIN_EMAIL || 'admin@apextradecapital.com';
      const adminPass = process.env.ADMIN_PASSWORD || 'Admin@12345';
      const [admins] = await conn.query('SELECT id FROM users WHERE email = ?', [adminEmail]);
      if (admins.length === 0) {
        const hash = await bcrypt.hash(adminPass, 10);
        await conn.query(
          'INSERT INTO users (full_name, email, password_hash, role, referral_code, reg_fee_paid) VALUES (?, ?, ?, ?, ?, 1)',
          ['Apex Admin', adminEmail, hash, 'admin', 'APEXADMIN']
        );
      } else {
        await conn.query(
          "UPDATE users SET role = 'admin', referral_code = COALESCE(referral_code, 'APEXADMIN'), reg_fee_paid = 1 WHERE email = ?",
          [adminEmail]
        );
      }

      dbReady = true;
    } finally {
      conn.release();
      initPromise = null;
    }
  })();

  return initPromise;
}

async function query(sql, params = []) {
  await initDB();
  const [rows] = await pool.query(sql, params);
  return rows;
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

async function sendEmail(to, subject, html) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      subject,
      html
    });
  } catch (e) {
    console.error('Mail error:', e.message);
  }
}

async function getRates(conn) {
  const [rows] = await conn.query('SELECT daily_roi_rate, ib_daily_rate FROM platform_settings WHERE id = 1');
  const r = rows[0] || { daily_roi_rate: 0.5, ib_daily_rate: 0.5 };
  return {
    dailyRoiPct: Number(r.daily_roi_rate ?? 0.5),
    ibDailyPct: Number(r.ib_daily_rate ?? 0.5)
  };
}

async function runDailyROI() {
  await initDB();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { dailyRoiPct, ibDailyPct } = await getRates(conn);
    const roiFactor = dailyRoiPct / 100;
    const ibFactor = ibDailyPct / 100;

    const [activePkgs] = await conn.query(`
      SELECT up.*, u.referred_by
      FROM user_packages up
      JOIN users u ON u.id = up.user_id
      WHERE up.status = 'active' AND up.earned_amount < up.max_earning_limit
    `);

    for (const pkg of activePkgs) {
      const invested = Number(pkg.invested_amount || 0);
      const earned = Number(pkg.earned_amount || 0);
      const cap = Number(pkg.max_earning_limit || invested * 2);
      const rem = Math.max(0, cap - earned);

      if (rem <= 0) {
        await conn.query("UPDATE user_packages SET status = 'completed' WHERE id = ?", [pkg.id]);
        continue;
      }

      const roiGain = Math.min(Number((invested * roiFactor).toFixed(2)), rem);
      if (roiGain > 0) {
        const nextEarned = Number((earned + roiGain).toFixed(2));
        const nextStatus = nextEarned >= cap ? 'completed' : 'active';
        await conn.query(
          'UPDATE user_packages SET earned_amount = ?, status = ? WHERE id = ?',
          [nextEarned, nextStatus, pkg.id]
        );
        await conn.query(
          'UPDATE users SET wallet_balance = wallet_balance + ?, total_earned = total_earned + ? WHERE id = ?',
          [roiGain, roiGain, pkg.user_id]
        );
      }

      if (pkg.referred_by && ibFactor > 0) {
        const ibGain = Number((invested * ibFactor).toFixed(2));
        if (ibGain > 0) {
          await conn.query(
            'UPDATE users SET ib_balance = ib_balance + ?, total_earned = total_earned + ? WHERE id = ?',
            [ibGain, ibGain, pkg.referred_by]
          );
          await conn.query(
            'INSERT INTO ib_commissions (ib_user_id, from_user_id, package_id, invested_amount, commission_amount, rate) VALUES (?, ?, ?, ?, ?, ?)',
            [pkg.referred_by, pkg.user_id, pkg.id, invested, ibGain, ibFactor]
          );
        }
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('ROI error:', err.message);
  } finally {
    conn.release();
  }
}

cron.schedule('0 0 * * *', () => {
  runDailyROI().catch(console.error);
});

app.get('/api/health', async (req, res) => {
  try {
    await initDB();
    res.json({ ok: true, status: 'online' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/settings', async (req, res) => {
  try {
    const rows = await query('SELECT daily_roi_rate, ib_daily_rate FROM platform_settings WHERE id = 1');
    res.json(rows[0] || { daily_roi_rate: 0.5, ib_daily_rate: 0.5 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings', auth, adminOnly, async (req, res) => {
  try {
    const dailyRoiRate = Number(req.body?.daily_roi_rate);
    const ibDailyRate = Number(req.body?.ib_daily_rate);
    if (Number.isNaN(dailyRoiRate) || dailyRoiRate < 0 || Number.isNaN(ibDailyRate) || ibDailyRate < 0) {
      return res.status(400).json({ error: 'Invalid rate values' });
    }
    await query(
      'UPDATE platform_settings SET daily_roi_rate = ?, ib_daily_rate = ? WHERE id = 1',
      [dailyRoiRate, ibDailyRate]
    );
    res.json({
      message: 'Rates updated!',
      daily_roi_rate: dailyRoiRate,
      ib_daily_rate: ibDailyRate
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function handleRegister(req, res) {
  try {
    const { full_name, email, password, ref_code } = req.body || {};
    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const exists = await query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (exists.length) return res.status(400).json({ error: 'Email already registered' });

    let referredBy = null;
    if (ref_code) {
      const refRows = await query('SELECT id FROM users WHERE referral_code = ?', [String(ref_code).trim().toUpperCase()]);
      if (refRows.length) referredBy = refRows[0].id;
    }

    const refCode = 'APEX' + Math.random().toString(36).substring(2, 7).toUpperCase();
    const hash = await bcrypt.hash(String(password), 10);
    const ins = await query(
      'INSERT INTO users (full_name, email, password_hash, role, referral_code, referred_by) VALUES (?, ?, ?, ?, ?, ?)',
      [String(full_name).trim(), cleanEmail, hash, 'user', refCode, referredBy]
    );
    const token = jwt.sign({ id: ins.insertId, email: cleanEmail, role: 'user' }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, message: 'Registration successful' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function handleLogin(req, res) {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const rows = await query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });

    const user = rows[0];
    const ok = await bcrypt.compare(String(password), user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      token,
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        referral_code: user.referral_code
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.post('/api/auth/register', handleRegister);
app.post('/api/register', handleRegister);
app.post('/api/auth/login', handleLogin);
app.post('/api/login', handleLogin);
app.post('/api', (req, res) => {
  const action = req.body?.action || req.body?.type || '';
  if (action === 'register') return handleRegister(req, res);
  return handleLogin(req, res);
});

app.get('/api/packages', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM packages ORDER BY amount ASC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/user/dashboard', auth, async (req, res) => {
app.get('/api/dashboard', auth, async (req, res) => {
  req.url = '/api/user/dashboard';
  return app._router.handle(req, res, () => {});
});  try {
    const users = await query(
      'SELECT id, full_name, email, role, referral_code, referred_by, wallet_balance, ib_balance, total_earned, reg_fee_paid FROM users WHERE id = ?',
      [req.user.id]
    );
    if (!users.length) return res.status(404).json({ error: 'User not found' });

    const settings = await query('SELECT daily_roi_rate, ib_daily_rate FROM platform_settings WHERE id = 1');
    const packages = await query('SELECT * FROM user_packages WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    const wallets = await query('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    const withdrawals = await query('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    const commissions = await query('SELECT * FROM ib_commissions WHERE ib_user_id = ? ORDER BY id DESC', [req.user.id]);
    const referrals = await query('SELECT id, full_name, email, created_at FROM users WHERE referred_by = ? ORDER BY id DESC', [req.user.id]);

    res.json({
      user: users[0],
      settings: settings[0] || { daily_roi_rate: 0.5, ib_daily_rate: 0.5 },
      packages,
      wallet: wallets[0] || null,
      withdrawals,
      commissions,
      referrals
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/invest', auth, upload.single('receipt'), async (req, res) => {
  try {
    const { package_id, txid } = req.body || {};
    const pkgs = await query('SELECT * FROM packages WHERE id = ?', [package_id]);
    if (!pkgs.length) return res.status(400).json({ error: 'Invalid package' });

    const pkg = pkgs[0];
    const invested = Number(pkg.amount) || 0;
    const maxLim = invested * (Number(pkg.max_multiplier) || 2);
    const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

    await query(
      "INSERT INTO user_packages (user_id, package_id, package_name, invested_amount, max_earning_limit, txid, receipt_image, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')",
      [req.user.id, pkg.id, pkg.name, invested, maxLim, String(txid || ''), receiptPath]
    );
    res.json({ message: 'Investment submitted! Waiting for admin approval.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
  try {
    const { binance_uid, binance_pay_id, wallet_address, network } = req.body || {};
    const qrPath = req.file ? '/uploads/' + req.file.filename : undefined;
    const existing = await query('SELECT id, qr_image FROM user_wallets WHERE user_id = ?', [req.user.id]);

    if (existing.length > 0) {
      const finalQr = qrPath !== undefined ? qrPath : existing[0].qr_image;
      await query(
        'UPDATE user_wallets SET binance_uid = ?, binance_pay_id = ?, wallet_address = ?, network = ?, qr_image = ? WHERE user_id = ?',
        [binance_uid || '', binance_pay_id || '', wallet_address || '', network || 'BEP20', finalQr || '', req.user.id]
      );
    } else {
      await query(
        'INSERT INTO user_wallets (user_id, binance_uid, binance_pay_id, wallet_address, network, qr_image) VALUES (?, ?, ?, ?, ?, ?)',
        [req.user.id, binance_uid || '', binance_pay_id || '', wallet_address || '', network || 'BEP20', qrPath || '']
      );
    }

    const rows = await query('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    res.json({ message: 'Wallet saved successfully!', wallet: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/withdraw', auth, async (req, res) => {
  await initDB();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { amount, source_wallet } = req.body || {};
    const amt = Number(amount);
    const source = source_wallet === 'ib' ? 'ib' : 'main';

    if (!amt || amt <= 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'Enter a valid withdrawal amount' });
    }

    const [users] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [req.user.id]);
    if (!users.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'User not found' });
    }

    const user = users[0];
    const available = source === 'ib' ? Number(user.ib_balance) : Number(user.wallet_balance);
    if (amt > available) {
      await conn.rollback();
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    const fee = Number((amt * 0.05).toFixed(2));
    const net = Number((amt - fee).toFixed(2));
    const [wallets] = await conn.query('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    const w = wallets[0] || {};
    const dest = w.wallet_address || w.binance_pay_id || w.binance_uid || 'Binance Account';

    if (source === 'ib') {
      await conn.query('UPDATE users SET ib_balance = ib_balance - ? WHERE id = ?', [amt, req.user.id]);
    } else {
      await conn.query('UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ?', [amt, req.user.id]);
    }

    await conn.query(
      "INSERT INTO withdrawals (user_id, source_wallet, amount, fee_amount, net_amount, destination, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
      [req.user.id, source, amt, fee, net, dest]
    );

    await conn.commit();
    res.json({ message: 'Withdrawal request submitted!' });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.get('/api/admin/overview', auth, adminOnly, async (req, res) => {
  try {
    const settings = await query('SELECT daily_roi_rate, ib_daily_rate FROM platform_settings WHERE id = 1');
    const users = await query(
      'SELECT id, full_name, email, role, referral_code, referred_by, wallet_balance, ib_balance, total_earned, reg_fee_paid, created_at FROM users ORDER BY id DESC'
    );
    const packages = await query(`
      SELECT up.*, u.full_name, u.email
      FROM user_packages up
      JOIN users u ON u.id = up.user_id
      ORDER BY up.id DESC
    `);
    const withdrawals = await query(`
      SELECT w.*, u.full_name, u.email
      FROM withdrawals w
      JOIN users u ON u.id = w.user_id
      ORDER BY w.id DESC
    `);
    const wallets = await query(`
      SELECT uw.*, u.full_name, u.email
      FROM user_wallets uw
      JOIN users u ON u.id = uw.user_id
    `);
    res.json({
      settings: settings[0] || { daily_roi_rate: 0.5, ib_daily_rate: 0.5 },
      users,
      packages,
      withdrawals,
      wallets
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/packages/:id/approve', auth, adminOnly, async (req, res) => {
  await initDB();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const pkgId = Number(req.params.id);
    const [rows] = await conn.query('SELECT * FROM user_packages WHERE id = ? FOR UPDATE', [pkgId]);
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Package request not found' });
    }
    const up = rows[0];
    if (up.status !== 'pending') {
      await conn.rollback();
      return res.status(400).json({ error: 'Already processed' });
    }

    const [users] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [up.user_id]);
    const user = users[0];

    let netInvested = Number(up.invested_amount);
    if (!user.reg_fee_paid) {
      const regFee = Math.min(10, netInvested * 0.1);
      netInvested = Math.max(0, Number((netInvested - regFee).toFixed(2)));
      await conn.query('UPDATE users SET reg_fee_paid = 1 WHERE id = ?', [user.id]);
    }

    const newMaxCap = Number((netInvested * 2).toFixed(2));
    await conn.query(
      "UPDATE user_packages SET invested_amount = ?, max_earning_limit = ?, status = 'active', approved_at = NOW() WHERE id = ?",
      [netInvested, newMaxCap, pkgId]
    );

    await conn.commit();
    await sendEmail(
      user.email,
      'ApexTradeCapital - Investment Approved',
      `<p>Hello ${user.full_name}, your package <b>${up.package_name}</b> ($${netInvested}) is now active.</p>`
    );
    res.json({ message: 'Package approved and activated!' });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/admin/packages/:id/reject', auth, adminOnly, async (req, res) => {
  try {
    await query("UPDATE user_packages SET status = 'rejected' WHERE id = ?", [Number(req.params.id)]);
    res.json({ message: 'Package rejected' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/withdrawals/:id/approve', auth, adminOnly, async (req, res) => {
  try {
    const wId = Number(req.params.id);
    const rows = await query(`
      SELECT w.*, u.email, u.full_name
      FROM withdrawals w
      JOIN users u ON u.id = w.user_id
      WHERE w.id = ?
    `, [wId]);
    if (!rows.length) return res.status(404).json({ error: 'Withdrawal not found' });

    await query("UPDATE withdrawals SET status = 'approved', processed_at = NOW() WHERE id = ?", [wId]);
    await sendEmail(
      rows[0].email,
      'ApexTradeCapital - Withdrawal Approved',
      `<p>Hello ${rows[0].full_name}, your withdrawal of <b>$${rows[0].net_amount}</b> has been approved.</p>`
    );
    res.json({ message: 'Withdrawal approved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/withdrawals/:id/reject', auth, adminOnly, async (req, res) => {
  await initDB();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const wId = Number(req.params.id);
    const [rows] = await conn.query('SELECT * FROM withdrawals WHERE id = ? FOR UPDATE', [wId]);
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Withdrawal not found' });
    }
    const w = rows[0];
    if (w.status === 'pending') {
      if (w.source_wallet === 'ib') {
        await conn.query('UPDATE users SET ib_balance = ib_balance + ? WHERE id = ?', [w.amount, w.user_id]);
      } else {
        await conn.query('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?', [w.amount, w.user_id]);
      }
      await conn.query("UPDATE withdrawals SET status = 'rejected', processed_at = NOW() WHERE id = ?", [wId]);
    }
    await conn.commit();
    res.json({ message: 'Withdrawal rejected and refunded' });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/admin/users/:id/email', auth, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { email, subject, message } = req.body || {};
    const users = await query('SELECT * FROM users WHERE id = ?', [userId]);
    if (!users.length) return res.status(404).json({ error: 'User not found' });

    const nextEmail = email ? String(email).trim().toLowerCase() : users[0].email;
    if (email) {
      await query('UPDATE users SET email = ? WHERE id = ?', [nextEmail, userId]);
    }
    if (subject || message) {
      await sendEmail(
        nextEmail,
        subject || 'ApexTradeCapital Account Update',
        `<p>${message || 'Your account email has been updated by administration.'}</p>`
      );
    }
    res.json({ message: 'User email updated successfully!', email: nextEmail });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/password', auth, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { password } = req.body || {};
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const hash = await bcrypt.hash(String(password), 10);
    await query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, userId]);
    res.json({ message: 'Password updated successfully!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/run-roi', auth, adminOnly, async (req, res) => {
  try {
    await runDailyROI();
    res.json({ message: 'Daily ROI & IB commission distribution executed!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
  }
  const indexPath = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  return res.status(404).send('Not found');
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ApexTradeCapital server running on port ${PORT}`);
  initDB().catch((err) => console.error('DB init warning:', err.message));
});
