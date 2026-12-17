const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
const cron = require('node-cron');
const path = require('path');
const fs = require('fs');

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

if (!fs.existsSync('./uploads')) {
  fs.mkdirSync('./uploads', { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g, '_'))
});
const upload = multer({ storage });

const JWT_SECRET =
  process.env.JWT_SECRET ||
  `${process.env.MYSQLDATABASE || process.env.DB_NAME || 'apextradecapital'}_stable_jwt_key_2026`;

const pool = mysql.createPool({
  host: process.env.MYSQLHOST || process.env.DB_HOST || 'localhost',
  user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
  password: process.env.MYSQLPASSWORD || process.env.DB_PASSWORD || '',
  database: process.env.MYSQLDATABASE || process.env.DB_NAME || 'railway',
  port: Number(process.env.MYSQLPORT || process.env.DB_PORT || 3306),
  waitForConnections: true,
  connectionLimit: 10,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

let dbReady = false;

async function getUserColumns(conn) {
  const [rows] = await conn.query('SHOW COLUMNS FROM users');
  return rows.map((r) => r.Field);
}

async function initDB() {
  let conn;
  try {
    conn = await pool.getConnection();

    await conn.query(`CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      full_name VARCHAR(100) NOT NULL,
      email VARCHAR(150) UNIQUE NOT NULL,
      password VARCHAR(255),
      password_hash VARCHAR(255),
      withdrawal_password VARCHAR(255),
      role ENUM('user', 'admin') DEFAULT 'user',
      is_verified TINYINT(1) DEFAULT 1,
      first_pkg_fee_charged TINYINT(1) DEFAULT 0,
      otp_code VARCHAR(10),
      referral_code VARCHAR(20) UNIQUE,
      referred_by INT DEFAULT NULL,
      main_wallet DECIMAL(15,2) DEFAULT 0.00,
      bonus_wallet DECIMAL(15,2) DEFAULT 0.00,
      total_earned DECIMAL(15,2) DEFAULT 0.00,
      binance_address VARCHAR(255),
      binance_qr VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    const alterQueries = [
      `ALTER TABLE users ADD COLUMN withdrawal_password VARCHAR(255)`,
      `ALTER TABLE users ADD COLUMN referral_code VARCHAR(20) UNIQUE`,
      `ALTER TABLE users ADD COLUMN referred_by INT DEFAULT NULL`,
      `ALTER TABLE users ADD COLUMN main_wallet DECIMAL(15,2) DEFAULT 0.00`,
      `ALTER TABLE users ADD COLUMN bonus_wallet DECIMAL(15,2) DEFAULT 0.00`,
      `ALTER TABLE users ADD COLUMN total_earned DECIMAL(15,2) DEFAULT 0.00`,
      `ALTER TABLE users ADD COLUMN binance_address VARCHAR(255)`,
      `ALTER TABLE users ADD COLUMN binance_qr VARCHAR(255)`,
      `ALTER TABLE users ADD COLUMN is_verified TINYINT(1) DEFAULT 1`,
      `ALTER TABLE users ADD COLUMN first_pkg_fee_charged TINYINT(1) DEFAULT 0`
    ];
    for (const q of alterQueries) {
      try {
        await conn.query(q);
      } catch (e) {
        // column already exists
      }
    }

    await conn.query(`CREATE TABLE IF NOT EXISTS settings (
      id INT PRIMARY KEY DEFAULT 1,
      daily_roi_percent DECIMAL(5,2) DEFAULT 0.50,
      ib_commission_percent DECIMAL(5,2) DEFAULT 0.50,
      withdrawal_fee_percent DECIMAL(5,2) DEFAULT 2.00,
      register_free_bonus DECIMAL(15,2) DEFAULT 25.00,
      min_withdrawal DECIMAL(15,2) DEFAULT 10.00,
      admin_binance_address VARCHAR(255) DEFAULT '0xc38f3218dfc9422c8bd1ea0d39a',
      admin_binance_qr VARCHAR(255) DEFAULT ''
    )`);

    const settingsAlter = [
      `ALTER TABLE settings ADD COLUMN withdrawal_fee_percent DECIMAL(5,2) DEFAULT 2.00`,
      `ALTER TABLE settings ADD COLUMN register_free_bonus DECIMAL(15,2) DEFAULT 25.00`
    ];
    for (const q of settingsAlter) {
      try {
        await conn.query(q);
      } catch (e) {
        // column already exists
      }
    }

    await conn.query(
      `INSERT IGNORE INTO settings (id, daily_roi_percent, ib_commission_percent, withdrawal_fee_percent, register_free_bonus, min_withdrawal) VALUES (1, 0.50, 0.50, 2.00, 25.00, 10.00)`
    );

    await conn.query(`CREATE TABLE IF NOT EXISTS packages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      amount DECIMAL(15,2) NOT NULL,
      max_multiplier DECIMAL(5,2) DEFAULT 2.00
    )`);

    try {
      await conn.query(`ALTER TABLE packages ADD COLUMN max_multiplier DECIMAL(5,2) DEFAULT 2.00`);
    } catch (e) {
      // column already exists
    }

    const [pkgRows] = await conn.query('SELECT COUNT(*) as cnt FROM packages');
    if (pkgRows[0].cnt === 0) {
      await conn.query(`INSERT INTO packages (name, amount, max_multiplier) VALUES
        ('Starter Plan', 25.00, 2.00),
        ('Bronze Plan', 100.00, 2.00),
        ('Silver Plan', 500.00, 2.00),
        ('Gold Plan', 1000.00, 2.00),
        ('Platinum Plan', 5000.00, 2.00)
      `);
    } else {
      await conn.query(`UPDATE packages SET max_multiplier = 2.00 WHERE max_multiplier IS NULL OR max_multiplier <= 0`);
    }

    await conn.query(`CREATE TABLE IF NOT EXISTS user_packages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      package_id INT NOT NULL,
      invested_amount DECIMAL(15,2) NOT NULL,
      max_earning_limit DECIMAL(15,2) NOT NULL,
      total_earned DECIMAL(15,2) DEFAULT 0.00,
      txid VARCHAR(255),
      receipt_image VARCHAR(255),
      status ENUM('pending', 'active', 'expired', 'rejected') DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    await conn.query(`CREATE TABLE IF NOT EXISTS withdrawals (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      amount DECIMAL(15,2) NOT NULL,
      fee_amount DECIMAL(15,2) DEFAULT 0.00,
      net_amount DECIMAL(15,2) DEFAULT 0.00,
      binance_address VARCHAR(255),
      binance_qr VARCHAR(255),
      status ENUM('pending', 'paid', 'rejected') DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    const wAlter = [
      `ALTER TABLE withdrawals ADD COLUMN fee_amount DECIMAL(15,2) DEFAULT 0.00`,
      `ALTER TABLE withdrawals ADD COLUMN net_amount DECIMAL(15,2) DEFAULT 0.00`
    ];
    for (const q of wAlter) {
      try {
        await conn.query(q);
      } catch (e) {
        // column already exists
      }
    }

    await conn.query(`CREATE TABLE IF NOT EXISTS transactions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      type VARCHAR(50),
      amount DECIMAL(15,2),
      description VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    dbReady = true;
    console.log('Database initialized successfully');
  } catch (err) {
    console.error('Database init warning:', err.message);
  } finally {
    if (conn) conn.release();
  }
}

async function ensureDB() {
  if (!dbReady) {
    await initDB();
  }
}

function auth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    res.status(401).json({ error: 'Session expired. Please login again.' });
  }
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

async function applyBonusTo2XCap(conn, userId, bonusAmount) {
  const amt = parseFloat(bonusAmount) || 0;
  if (amt <= 0) return;

  let remainingBonus = amt;
  const [activePkgs] = await conn.query(
    'SELECT * FROM user_packages WHERE user_id = ? AND status = "active" ORDER BY id ASC',
    [userId]
  );

  for (const pkg of activePkgs) {
    if (remainingBonus <= 0) break;
    const invested = parseFloat(pkg.invested_amount) || 0;
    const currentEarned = parseFloat(pkg.total_earned) || 0;
    const maxLimit =
      parseFloat(pkg.max_earning_limit) > 0 ? parseFloat(pkg.max_earning_limit) : invested * 2;

    const room = Math.max(0, maxLimit - currentEarned);
    if (room <= 0) {
      await conn.query('UPDATE user_packages SET status = "expired" WHERE id = ?', [pkg.id]);
      continue;
    }

    const addToPkg = Math.min(room, remainingBonus);
    const newEarned = currentEarned + addToPkg;
    remainingBonus -= addToPkg;

    await conn.query(
      'UPDATE user_packages SET total_earned = ?, status = ? WHERE id = ?',
      [newEarned, newEarned >= maxLimit ? 'expired' : 'active', pkg.id]
    );
  }
}

async function runDailyRoiCycle() {
  await ensureDB();
  const conn = await pool.getConnection();
  try {
    const [settingsRows] = await conn.query('SELECT * FROM settings WHERE id = 1');
    const roiPct = (parseFloat(settingsRows[0]?.daily_roi_percent) || 0) / 100;
    const ibPct = (parseFloat(settingsRows[0]?.ib_commission_percent) || 0) / 100;

    await conn.query(`
      UPDATE user_packages
      SET status = 'expired'
      WHERE status = 'active' AND total_earned >= max_earning_limit
    `);

    const [activePkgs] = await conn.query('SELECT * FROM user_packages WHERE status = "active"');

    for (const pkg of activePkgs) {
      const invested = parseFloat(pkg.invested_amount) || 0;
      const currentEarned = parseFloat(pkg.total_earned) || 0;
      const maxLimit =
        parseFloat(pkg.max_earning_limit) > 0 ? parseFloat(pkg.max_earning_limit) : invested * 2;

      const remaining = maxLimit - currentEarned;
      if (remaining <= 0) {
        await conn.query('UPDATE user_packages SET status = "expired" WHERE id = ?', [pkg.id]);
        continue;
      }

      let profit = invested * roiPct;
      let willExpire = false;

      if (profit >= remaining) {
        profit = remaining;
        willExpire = true;
      }

      if (profit > 0) {
        const newEarned = currentEarned + profit;
        await conn.query(
          'UPDATE user_packages SET total_earned = ?, status = ? WHERE id = ?',
          [newEarned, willExpire || newEarned >= maxLimit ? 'expired' : 'active', pkg.id]
        );
        await conn.query(
          'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ?, total_earned = COALESCE(total_earned, 0) + ? WHERE id = ?',
          [profit, profit, pkg.user_id]
        );
        await conn.query(
          'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "trading_profit", ?, ?)',
          [pkg.user_id, profit, `Trading Profit / Daily ROI (${pkg.id ? 'Pkg #' + pkg.id : 'Package'})`]
        );

        const [uRows] = await conn.query('SELECT full_name, email, referred_by FROM users WHERE id = ?', [pkg.user_id]);
        if (uRows.length > 0 && uRows[0].referred_by) {
          const sponsorId = uRows[0].referred_by;
          const ibComm = profit * ibPct;
          if (ibComm > 0) {
            const ibName = uRows[0].full_name || uRows[0].email || `User #${pkg.user_id}`;
            await conn.query(
              'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ?, total_earned = COALESCE(total_earned, 0) + ? WHERE id = ?',
              [ibComm, ibComm, sponsorId]
            );
            await conn.query(
              'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "ib_commission", ?, ?)',
              [sponsorId, ibComm, `IB Commission from ${ibName} (ROI Profit)`]
            );
          }
        }
      }
    }
  } finally {
    conn.release();
  }
}

async function creditFirstPackageCompanyFee(conn, buyerUserId, buyerEmail) {
  const [buyerRows] = await conn.query('SELECT first_pkg_fee_charged FROM users WHERE id = ?', [buyerUserId]);
  if (!buyerRows.length || Number(buyerRows[0].first_pkg_fee_charged) === 1) {
    return 0;
  }

  const [settingsRows] = await conn.query('SELECT register_free_bonus FROM settings WHERE id = 1');
  const feeAmt = parseFloat(settingsRows[0]?.register_free_bonus) || 0;

  await conn.query('UPDATE users SET first_pkg_fee_charged = 1 WHERE id = ?', [buyerUserId]);

  if (feeAmt > 0) {
    const [admins] = await conn.query('SELECT id FROM users WHERE role = "admin" ORDER BY id ASC LIMIT 1');
    if (admins.length > 0) {
      const adminId = admins[0].id;
      await conn.query(
        'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ?, total_earned = COALESCE(total_earned, 0) + ? WHERE id = ?',
        [feeAmt, feeAmt, adminId]
      );
      await conn.query(
        'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "company_register_fee", ?, ?)',
        [adminId, feeAmt, `First Package Company Fee from ${buyerEmail || 'User #' + buyerUserId}`]
      );
    }
  }
  return feeAmt;
}

app.get('/health', (req, res) => {
  res.json({ ok: true, dbReady });
});

app.post('/api/register', async (req, res) => {
  await ensureDB();
  const conn = await pool.getConnection();
  try {
    const { full_name, email, password, withdrawal_password, referral_code } = req.body;
    if (!full_name || !email || !password || !withdrawal_password) {
      return res.status(400).json({ error: 'All fields including Withdrawal Password are required' });
    }
    const cleanEmail = email.trim().toLowerCase();
    const [existing] = await conn.query('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(400).json({ error: 'Email already registered. Please login or ask Admin to reset password.' });
    }

    let referredBy = null;
    if (referral_code && referral_code.trim()) {
      const [refUsers] = await conn.query('SELECT id FROM users WHERE UPPER(TRIM(referral_code)) = UPPER(?)', [referral_code.trim()]);
      if (refUsers.length > 0) referredBy = refUsers[0].id;
    }

    const hashedPassword = await bcrypt.hash(String(password), 10);
    const hashedWithdrawPw = await bcrypt.hash(String(withdrawal_password), 10);
    const myRefCode = 'ATC' + Math.floor(100000 + Math.random() * 900000);

    const cols = await getUserColumns(conn);
    const insertCols = ['full_name', 'email'];
    const insertVals = [full_name.trim(), cleanEmail];

    if (cols.includes('password')) {
      insertCols.push('password');
      insertVals.push(hashedPassword);
    }
    if (cols.includes('password_hash')) {
      insertCols.push('password_hash');
      insertVals.push(hashedPassword);
    }
    if (cols.includes('withdrawal_password')) {
      insertCols.push('withdrawal_password');
      insertVals.push(hashedWithdrawPw);
    }
    if (cols.includes('is_verified')) {
      insertCols.push('is_verified');
      insertVals.push(1);
    }
    if (cols.includes('first_pkg_fee_charged')) {
      insertCols.push('first_pkg_fee_charged');
      insertVals.push(0);
    }
    if (cols.includes('referral_code')) {
      insertCols.push('referral_code');
      insertVals.push(myRefCode);
    }
    if (cols.includes('referred_by')) {
      insertCols.push('referred_by');
      insertVals.push(referredBy);
    }

    const placeholders = insertCols.map(() => '?').join(', ');
    await conn.query(`INSERT INTO users (${insertCols.join(', ')}) VALUES (${placeholders})`, insertVals);

    res.json({ message: 'Registration successful! You can login immediately.' });
  } catch (err) {
    console.error('Register Error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/login', async (req, res) => {
  await ensureDB();
  try {
    const { email, password } = req.body;
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const [users] = await pool.query('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?',
