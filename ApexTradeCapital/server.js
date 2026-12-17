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
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'apextradecapital_secret_key_2026';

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

const dbConfig = {
  host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
  port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),
  user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
  password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD || '',
  database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'railway',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
};

let pool = null;
let dbInitialized = false;

async function ensureColumn(conn, table, columnName, definition) {
  const [cols] = await conn.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [columnName]);
  if (!cols || cols.length === 0) {
    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${columnName}\` ${definition}`);
  }
}

async function ensureDB() {
  if (!pool) {
    pool = mysql.createPool(dbConfig);
  }
  if (dbInitialized) return;

  const conn = await pool.getConnection();
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        full_name VARCHAR(120) NOT NULL,
        email VARCHAR(160) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(20) NOT NULL DEFAULT 'user',
        referral_code VARCHAR(40) UNIQUE,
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
        rate DECIMAL(6,4) NOT NULL DEFAULT 0.0500,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const [pkgCount] = await conn.query('SELECT COUNT(*) AS cnt FROM packages');
    if (Number(pkgCount[0].cnt) === 0) {
      await conn.query(`
        INSERT INTO packages (name, amount, daily_rate, max_multiplier, reg_fee, description) VALUES
        ('Starter Plan', 100.00, 0.0050, 2.00, 10.00, '0.50% daily ROI up to 200% earning cap'),
        ('Growth Plan', 500.00, 0.0050, 2.00, 10.00, '0.50% daily ROI up to 200% earning cap'),
        ('Pro Capital', 1000.00, 0.0050, 2.00, 10.00, '0.50% daily ROI up to 200% earning cap'),
        ('VIP Whale', 5000.00, 0.0050, 2.00, 10.00, '0.50% daily ROI up to 200% earning cap')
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

    dbInitialized = true;
  } finally {
    conn.release();
  }
}

async function safeQuery(sql, params = []) {
  await ensureDB();
  const [rows] = await pool.query(sql, params);
  return rows;
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

async function sendEmailNotification(to, subject, html) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return;
  }
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      subject,
      html
    });
  } catch (e) {
    console.error('Email send error:', e.message);
  }
}

async function runDailyRoiDistribution() {
  await ensureDB();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [activePkgs] = await conn.query(`
      SELECT up.*, u.total_earned, u.wallet_balance
      FROM user_packages up
      JOIN users u ON u.id = up.user_id
      WHERE up.status = 'active' AND up.earned_amount < up.max_earning_limit
    `);

    for (const pkg of activePkgs) {
      const invested = Number(pkg.invested_amount || 0);
      const currentEarned = Number(pkg.earned_amount || 0);
      const maxLimit = Number(pkg.max_earning_limit || invested * 2);
      const remainingCap = Math.max(0, maxLimit - currentEarned);
      if (remainingCap <= 0) {
        await conn.query("UPDATE user_packages SET status = 'completed' WHERE id = ?", [pkg.id]);
        continue;
      }

      const dailyGain = Math.min(invested * 0.005, remainingCap);
      if (dailyGain > 0) {
        const newPkgEarned = Number((currentEarned + dailyGain).toFixed(2));
        const newStatus = newPkgEarned >= maxLimit ? 'completed' : 'active';
        await conn.query(
          'UPDATE user_packages SET earned_amount = ?, status = ? WHERE id = ?',
          [newPkgEarned, newStatus, pkg.id]
        );
        await conn.query(
          'UPDATE users SET wallet_balance = wallet_balance + ?, total_earned = total_earned + ? WHERE id = ?',
          [dailyGain, dailyGain, pkg.user_id]
        );
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('Daily ROI error:', err);
  } finally {
    conn.release();
  }
}

cron.schedule('0 0 * * *', () => {
  runDailyRoiDistribution().catch(console.error);
});

app.get('/api/health', async (req, res) => {
  try {
    await ensureDB();
    res.json({ ok: true, status: 'online' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/auth/register', async (req, res) => {
  await ensureDB();
  try {
    const { full_name, email, password, ref_code } = req.body || {};
    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const exists = await safeQuery('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (exists.length > 0) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    let referrerId = null;
    if (ref_code) {
      const refRows = await safeQuery('SELECT id FROM users WHERE referral_code = ?', [String(ref_code).trim().toUpperCase()]);
      if (refRows.length > 0) referrerId = refRows[0].id;
    }

    const code = 'APEX' + Math.random().toString(36).substring(2, 7).toUpperCase();
    const hash = await bcrypt.hash(String(password), 10);
    const [result] = await pool.query(
      'INSERT INTO users (full_name, email, password_hash, role, referral_code, referred_by) VALUES (?, ?, ?, ?, ?, ?)',
      [String(full_name).trim(), cleanEmail, hash, 'user', code, referrerId]
    );

    const token = jwt.sign({ id: result.insertId, email: cleanEmail, role: 'user' }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({ token, message: 'Registration successful' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  await ensureDB();
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const rows = await safeQuery('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const user = rows[0];
    const ok = await bcrypt.compare(String(password), user.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({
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
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/packages', async (req, res) => {
  try {
    const rows = await safeQuery('SELECT * FROM packages ORDER BY amount ASC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/user/dashboard', auth, async (req, res) => {
  try {
    const users = await safeQuery(
      'SELECT id, full_name, email, role, referral_code, referred_by, wallet_balance, ib_balance, total_earned, reg_fee_paid FROM users WHERE id = ?',
      [req.user.id]
    );
    if (!users.length) return res.status(404).json({ error: 'User not found' });

    const packages = await safeQuery('SELECT * FROM user_packages WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    const wallets = await safeQuery('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    const withdrawals = await safeQuery('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    const commissions = await safeQuery('SELECT * FROM ib_commissions WHERE ib_user_id = ? ORDER BY id DESC', [req.user.id]);
    const referrals = await safeQuery('SELECT id, full_name, email, created_at FROM users WHERE referred_by = ? ORDER BY id DESC', [req.user.id]);

    res.json({
      user: users[0],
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
  await ensureDB();
  try {
    const { package_id, txid } = req.body || {};
    const pkgs = await safeQuery('SELECT * FROM packages WHERE id = ?', [package_id]);
    if (!pkgs.length) return res.status(400).json({ error: 'Invalid package' });

    const pkg = pkgs[0];
    const invested = Number(pkg.amount) || 0;
    const maxLim = invested * (Number(pkg.max_multiplier) || 2);
    const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

    await pool.query(
      "INSERT INTO user_packages (user_id, package_id, package_name, invested_amount, max_earning_limit, txid, receipt_image, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')",
      [req.user.id, pkg.id, pkg.name, invested, maxLim, String(txid || ''), receiptPath]
    );

    return res.json({ message: 'Investment submitted! Waiting for admin approval.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
  await ensureDB();
  try {
    const { binance_uid, binance_pay_id, wallet_address, network } = req.body || {};
    const qrPath = req.file ? '/uploads/' + req.file.filename : undefined;

    const existing = await safeQuery('SELECT id, qr_image FROM user_wallets WHERE user_id = ?', [req.user.id]);
    if (existing.length > 0) {
      const finalQr = qrPath !== undefined ? qrPath : existing[0].qr_image;
      await pool.query(
        'UPDATE user_wallets SET binance_uid = ?, binance_pay_id = ?, wallet_address = ?, network = ?, qr_image = ? WHERE user_id = ?',
        [binance_uid || '', binance_pay_id || '', wallet_address || '', network || 'BEP20', finalQr || '', req.user.id]
      );
    } else {
      await pool.query(
        'INSERT INTO user_wallets (user_id, binance_uid, binance_pay_id, wallet_address, network, qr_image) VALUES (?, ?, ?, ?, ?, ?)',
        [req.user.id, binance_uid || '', binance_pay_id || '', wallet_address || '', network || 'BEP20', qrPath || '']
      );
    }

    const rows = await safeQuery('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    return res.json({ message: 'Wallet saved successfully!', wallet: rows[0] });
  } catch (err) {
