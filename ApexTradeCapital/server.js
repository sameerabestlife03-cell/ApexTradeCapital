require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
  await ensureDB();
  try {
    const { binance_uid, binance_pay_id, wallet_address, network } = req.body || {};
    const qrPath = req.file ? '/uploads/' + req.file.filename : undefined;

    const [existing] = await pool.query('SELECT id, qr_image FROM user_wallets WHERE user_id = ?', [req.user.id]);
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

    const [rows] = await pool.query('SELECT * FROM user_wallets WHERE user_id = ?', [req.user.id]);
    return res.json({ message: 'Wallet saved successfully!', wallet: rows[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

async function startServer() {
  await ensureDB();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ApexTradeCapital server running on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'apextradecapital_secret_key_2026';

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
app.use('/uploads', express.static(uploadDir));
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) =>
    cb(null, Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'))
});
const upload = multer({ storage });

const pool = mysql.createPool({
  host: process.env.MYSQLHOST || process.env.DB_HOST || 'localhost',
  port: Number(process.env.MYSQLPORT || process.env.DB_PORT || 3306),
  user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
  password: process.env.MYSQLPASSWORD || process.env.DB_PASSWORD || '',
  database: process.env.MYSQLDATABASE || process.env.DB_NAME || 'railway',
  waitForConnections: true,
  connectionLimit: 10
});

let dbReady = false;

async function safeQuery(sql, params = []) {
  try {
    const [rows] = await pool.query(sql, params);
    return rows;
  } catch (err) {
    console.warn('SafeQuery fallback:', err.message);
    return [];
  }
}

async function ensureDB() {
  if (dbReady) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        full_name VARCHAR(150) NOT NULL,
        email VARCHAR(150) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        withdrawal_password VARCHAR(255) DEFAULT NULL,
        role ENUM('user','admin') DEFAULT 'user',
        referral_code VARCHAR(50) UNIQUE,
        referred_by INT DEFAULT NULL,
        main_wallet DECIMAL(12,2) DEFAULT 0.00,
        bonus_wallet DECIMAL(12,2) DEFAULT 0.00,
        binance_address VARCHAR(255) DEFAULT '',
        binance_qr VARCHAR(255) DEFAULT '',
        is_verified TINYINT(1) DEFAULT 0,
        first_pkg_fee_charged TINYINT(1) DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS settings (
        id INT PRIMARY KEY DEFAULT 1,
        daily_roi_percent DECIMAL(6,2) DEFAULT 0.50,
        ib_commission_percent DECIMAL(6,2) DEFAULT 0.50,
        withdrawal_fee_percent DECIMAL(6,2) DEFAULT 2.00,
        register_free_bonus DECIMAL(10,2) DEFAULT 25.00,
        min_withdrawal DECIMAL(10,2) DEFAULT 10.00,
        admin_binance_address VARCHAR(255) DEFAULT '',
        admin_binance_qr VARCHAR(255) DEFAULT ''
      )
    `);
    await pool.query('INSERT IGNORE INTO settings (id) VALUES (1)');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS packages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        amount DECIMAL(12,2) NOT NULL,
        max_multiplier DECIMAL(5,2) DEFAULT 2.00
      )
    `);

    const [pkgCount] = await pool.query('SELECT COUNT(*) AS cnt FROM packages');
    if (Number(pkgCount[0]?.cnt || 0) === 0) {
      await pool.query(`
        INSERT INTO packages (name, amount, max_multiplier) VALUES
        ('Starter', 100.00, 2.00),
        ('Pro', 500.00, 2.00),
        ('VIP', 1000.00, 2.00)
      `);
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_packages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        package_id INT NOT NULL,
        package_name VARCHAR(100) NOT NULL,
        invested_amount DECIMAL(12,2) NOT NULL,
        max_earning_limit DECIMAL(12,2) NOT NULL,
        total_earned DECIMAL(12,2) DEFAULT 0.00,
        txid VARCHAR(255) DEFAULT '',
        receipt_image VARCHAR(255) DEFAULT '',
        status ENUM('pending','active','expired','rejected') DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS withdrawals (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        amount DECIMAL(12,2) NOT NULL,
        fee_amount DECIMAL(12,2) DEFAULT 0.00,
        net_amount DECIMAL(12,2) DEFAULT 0.00,
        binance_address VARCHAR(255) DEFAULT '',
        status ENUM('pending','paid','rejected') DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        type VARCHAR(50) NOT NULL,
        amount DECIMAL(12,2) NOT NULL,
        description VARCHAR(255) DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    dbReady = true;
  } catch (err) {
    console.warn('ensureDB warning:', err.message);
  }
}

async function hasActivePackage(userId) {
  const rows = await safeQuery(
    "SELECT COUNT(*) AS cnt FROM user_packages WHERE user_id = ? AND status = 'active'",
    [userId]
  );
  return Number(rows[0]?.cnt || 0) > 0;
}

async function syncUserCapAndExpiry(userId) {
  const pkgs = await safeQuery(
    "SELECT * FROM user_packages WHERE user_id = ? AND status IN ('active','expired') ORDER BY id ASC",
    [userId]
  );
  if (!pkgs.length) return;

  const uRows = await safeQuery('SELECT bonus_wallet FROM users WHERE id = ?', [userId]);
  const bonusAmt = parseFloat(uRows[0]?.bonus_wallet || 0) || 0;

  const txRows = await safeQuery(
    "SELECT type, COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type IN ('trading_profit','ib_commission') GROUP BY type",
    [userId]
  );
  let roiPlusIb = 0;
  for (const r of txRows) {
    roiPlusIb += parseFloat(r.total || 0) || 0;
  }

  const totalCountedTowardCap = Math.max(0, roiPlusIb + bonusAmt);
  const totalMaxCap = pkgs.reduce((sum, p) => {
    const inv = parseFloat(p.invested_amount || 0) || 0;
    const lim = parseFloat(p.max_earning_limit || inv * 2) || inv * 2;
    return sum + lim;
  }, 0);

  let remainingCredit = totalCountedTowardCap;
  for (const p of pkgs) {
    const inv = parseFloat(p.invested_amount || 0) || 0;
    const lim = parseFloat(p.max_earning_limit || inv * 2) || inv * 2;
    const allocated = Math.min(lim, Math.max(0, remainingCredit));
    remainingCredit = Math.max(0, remainingCredit - allocated);
    const reachedCap = lim > 0 && allocated >= lim;
    const nextStatus = reachedCap ? 'expired' : 'active';

    await safeQuery(
      'UPDATE user_packages SET total_earned = ?, max_earning_limit = ?, status = ? WHERE id = ?',
      [allocated.toFixed(2), lim.toFixed(2), nextStatus, p.id]
    );
  }

  if (totalMaxCap > 0 && totalCountedTowardCap >= totalMaxCap) {
    await safeQuery(
      "UPDATE user_packages SET status = 'expired' WHERE user_id = ? AND status = 'active'",
      [userId]
    );
  }
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  return next();
}

function generateRefCode() {
  return 'ATC' + Math.floor(100000 + Math.random() * 900000);
}

app.get('/api/health', async (req, res) => {
  await ensureDB();
  res.json({ ok: true });
});

app.post('/api/register', async (req, res) => {
  await ensureDB();
  try {
    const { full_name, email, password, withdrawal_password, referral_code } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!full_name || !cleanEmail || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    const existing = await safeQuery('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    let referredBy = null;
    if (referral_code && String(referral_code).trim()) {
      const refUser = await safeQuery('SELECT id FROM users WHERE referral_code = ?', [
        String(referral_code).trim()
      ]);
      if (refUser.length > 0) referredBy = refUser[0].id;
    }

    const hash = await bcrypt.hash(String(password), 10);
    const wpHash = withdrawal_password ? await bcrypt.hash(String(withdrawal_password), 10) : null;
    const myRef = generateRefCode();

    await pool.query(
      `INSERT INTO users (full_name, email, password, withdrawal_password, referral_code, referred_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [String(full_name).trim(), cleanEmail, hash, wpHash, myRef, referredBy]
    );

    return res.json({ message: 'Account created! You can login now.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  await ensureDB();
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPass = String(password || '');
    if (!cleanEmail || !rawPass) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const users = await safeQuery('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?', [cleanEmail]);
    if (!users.length) return res.status(400).json({ error: 'Email not found' });

    const user = users[0];
    const storedHash = String(user.password || user.password_hash || '').trim();
    if (!storedHash) return res.status(400).json({ error: 'Password not set for this account' });

    let valid = false;
    if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
      valid = await bcrypt.compare(rawPass, storedHash);
    } else {
      valid = rawPass === storedHash;
    }

    if (!valid) return res.status(400).json({ error: 'Invalid password' });

    const token = jwt.sign({ id: user.id, role: user.role || 'user' }, JWT_SECRET, { expiresIn: '30d' });
    return res.json({
      token,
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role || 'user'
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Server login error: ' + err.message });
  }
});

app.get('/api/dashboard', auth, async (req, res) => {
  await ensureDB();
  try {
    await syncUserCapAndExpiry(req.user.id);

    const uRows = await safeQuery('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!uRows.length) return res.status(404).json({ error: 'User not found' });
    const rawUser = uRows[0];

    const user = {
      id: rawUser.id,
      full_name: rawUser.full_name || 'User',
      email: rawUser.email || '',
      role: rawUser.role || 'user',
      referral_code: rawUser.referral_code || '',
      main_wallet: rawUser.main_wallet ?? 0,
      bonus_wallet: rawUser.bonus_wallet ?? 0,
      binance_address: rawUser.binance_address || '',
      is_verified: rawUser.is_verified ?? 0
    };

    const settingsRows = await safeQuery('SELECT * FROM settings WHERE id = 1');
    const settings = settingsRows[0] || {
      daily_roi_percent: 0.5,
      ib_commission_percent: 0.5,
      withdrawal_fee_percent: 2.0,
      register_free_bonus: 25.0,
      min_withdrawal: 10.0,
      admin_binance_address: ''
    };

    const packages = await safeQuery('SELECT * FROM packages ORDER BY id ASC');
    const rawPkgs = await safeQuery('SELECT * FROM user_packages WHERE user_id = ? ORDER BY id DESC', [
      req.user.id
    ]);
    const pkgMap = {};
    for (const p of packages) pkgMap[p.id] = p.name;

    const myPackages = rawPkgs.map((up) => ({
      ...up,
      display_package_name: up.package_name || up.name || pkgMap[up.package_id] || 'Package'
    }));

    const withdrawals = await safeQuery('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC', [
      req.user.id
    ]);
    const transactions = await safeQuery(
      'SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100',
      [req.user.id]
    );

    const refRows = await safeQuery('SELECT id, full_name, email FROM users WHERE referred_by = ?', [
      req.user.id
    ]);
    const myReferrals = refRows.map((r) => ({ ...r, total_invested: 0 }));

    const tradingProfitTotal = transactions
      .filter((t) => String(t.type || '').toLowerCase() === 'trading_profit')
      .reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);

    const ibCommissionTotal = transactions
      .filter((t) => String(t.type || '').toLowerCase() === 'ib_commission')
      .reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);

    const bonusWalletTotal = parseFloat(user.bonus_wallet || 0) || 0;
    const activeCount = await hasActivePackage(req.user.id);

    return res.json({
      user,
      settings,
      packages,
      myPackages,
      withdrawals,
      transactions,
      myReferrals,
      tradingProfitTotal,
      ibCommissionTotal,
      bonusWalletTotal,
      hasActivePackage: activeCount
    });
  } catch (err) {
    return res.status(500).json({ error: 'Dashboard error: ' + err.message });
  }
});

app.post('/api/invest', auth, upload.single('receipt'), async (req, res) => {
  await ensureDB();
  try {
    const { package_id, txid } = req.body || {};
    const pkgs = await safeQuery('SELECT * FROM packages WHERE id = ?', [package_id]);
    if (!pkgs.length) return res.status(400).json({ error: 'Invalid package' });

    const pkg = pkgs[0];
    const invested = parseFloat(pkg.amount) || 0;
    const maxLim = invested * (parseFloat(pkg.max_multiplier || 2) || 2);
    const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

    await pool.query(
      `INSERT INTO user_packages (user_id, package_id, package_name, invested_amount, max_earning_limit, txid, receipt_image, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [req.user.id, pkg.id, pkg.name, invested, maxLim, String(txid || ''), receiptPath]
    );

    return res.json({ message: 'Investment submitted! Waiting for admin approval.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
  await ensureDB();
  try
