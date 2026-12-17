require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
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
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'))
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
async function ensureDB() {
  if (dbReady) return;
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
  await pool.query(`INSERT IGNORE INTO settings (id) VALUES (1)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS packages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      max_multiplier DECIMAL(5,2) DEFAULT 2.00
    )
  `);
  const [pkgCount] = await pool.query('SELECT COUNT(*) AS cnt FROM packages');
  if (pkgCount[0].cnt === 0) {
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
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

function generateRefCode() {
  return 'ATC' + Math.floor(100000 + Math.random() * 900000);
}

// REGISTER
app.post('/api/register', async (req, res) => {
  await ensureDB();
  try {
    const { full_name, email, password, withdrawal_password, referral_code } = req.body;
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!full_name || !cleanEmail || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    const [existing] = await pool.query('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?', [cleanEmail]);
    if (existing.length > 0) return res.status(400).json({ error: 'Email already registered' });

    let referredBy = null;
    if (referral_code && referral_code.trim()) {
      const [refUser] = await pool.query('SELECT id FROM users WHERE referral_code = ?', [referral_code.trim()]);
      if (refUser.length > 0) referredBy = refUser[0].id;
    }

    const hash = await bcrypt.hash(String(password), 10);
    const wpHash = withdrawal_password ? await bcrypt.hash(String(withdrawal_password), 10) : null;
    const myRef = generateRefCode();

    await pool.query(
      `INSERT INTO users (full_name, email, password, withdrawal_password, referral_code, referred_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [full_name.trim(), cleanEmail, hash, wpHash, myRef, referredBy]
    );
    res.json({ message: 'Account created! You can login now.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// LOGIN
app.post('/api/login', async (req, res) => {
  await ensureDB();
  try {
    const { email, password } = req.body;
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const [users] = await pool.query('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?', [cleanEmail]);
    if (users.length === 0) return res.status(400).json({ error: 'Email not found' });

    const user = users[0];
    const storedHash = user.password || user.password_hash || '';
    if (!storedHash) return res.status(400).json({ error: 'Password not set for this account' });

    const valid = await bcrypt.compare(String(password), String(storedHash));
    if (!valid) return res.status(400).json({ error: 'Invalid password' });

    const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({
      token,
      user: { id: user.id, full_name: user.full_name, email: user.email, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// USER DASHBOARD
app.get('/api/dashboard', auth, async (req, res) => {
  await ensureDB();
  try {
    const [uRows] = await pool.query(
      `SELECT id, full_name, email, role, referral_code, main_wallet, bonus_wallet,
              binance_address, binance_qr, is_verified, first_pkg_fee_charged,
              (withdrawal_password IS NOT NULL AND withdrawal_password <> '') AS has_withdrawal_password
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!uRows.length) return res.status(404).json({ error: 'User not found' });
    const user = uRows[0];

    const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const settings = settingsRows[0] || {};
    const [packages] = await pool.query('SELECT * FROM packages ORDER BY amount ASC');
    const [myPackages] = await pool.query(
      'SELECT * FROM user_packages WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    const [withdrawals] = await pool.query(
      'SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    const [transactions] = await pool.query(
      'SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100',
      [req.user.id]
    );
    const [myReferrals] = await pool.query(
      `SELECT u.id, u.full_name, u.email,
              COALESCE(SUM(CASE WHEN up.status IN ('active','expired') THEN up.invested_amount ELSE 0 END), 0) AS total_invested
       FROM users u
       LEFT JOIN user_packages up ON up.user_id = u.id
       WHERE u.referred_by = ?
       GROUP BY u.id`,
      [req.user.id]
    );
    const [ibSum] = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type = 'ib_commission'`,
      [req.user.id]
    );

    res.json({
      user,
      settings,
      packages,
      myPackages,
      withdrawals,
      transactions,
      myReferrals,
      ibCommissionTotal: parseFloat(ibSum[0]?.total || 0)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// INVEST
app.post('/api/invest', auth, upload.single('receipt'), async (req, res) => {
  await ensureDB();
  try {
    const { package_id, txid } = req.body;
    const [pkgs] = await pool.query('SELECT * FROM packages WHERE id = ?', [package_id]);
    if (!pkgs.length) return res.status(400).json({ error: 'Invalid package' });
    const pkg = pkgs[0];
    const maxLim = parseFloat(pkg.amount) * parseFloat(pkg.max_multiplier || 2);
    const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

    await pool.query(
      `INSERT INTO user_packages (user_id, package_id, package_name, invested_amount, max_earning_limit, txid, receipt_image, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [req.user.id, pkg.id, pkg.name, pkg.amount, maxLim, txid || '', receiptPath]
    );
    res.json({ message: 'Investment submitted! Waiting for admin approval.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SAVE WALLET
app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
  await ensureDB();
  try {
    const { binance_address, new_withdrawal_password } = req.body;
    const fields = ['binance_address = ?'];
    const params = [binance_address || ''];
    if (req.file) {
      fields.push('binance_qr = ?');
      params.push('/uploads/' + req.file.filename);
    }
    if (new_withdrawal_password && new_withdrawal_password.trim().length >= 4) {
      const wpHash = await bcrypt.hash(new_withdrawal_password.trim(), 10);
      fields.push('withdrawal_password = ?');
      params.push(wpHash);
    }
    params.push(req.user.id);
    await pool.query(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, params);
    res.json({ message: 'Wallet & security updated!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// WITHDRAW
app.post('/api/withdraw', auth, async (req, res) => {
  await ensureDB();
  try {
    const amount = parseFloat(req.body.amount);
    const wp = req.body.withdrawal_password || '';
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Invalid amount' });

    const [uRows] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    const user = uRows[0];
    if (!user.withdrawal_password) return res.status(400).json({ error: 'Please set a Withdrawal Password first' });
    const wpOk = await bcrypt.compare(String(wp), String(user.withdrawal_password));
    if (!wpOk) return res.status(400).json({ error: 'Incorrect Withdrawal Password' });

    const [sRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const settings = sRows[0] || {};
    const minW = parseFloat(settings.min_withdrawal || 10);
    const feePct = parseFloat(settings.withdrawal_fee_percent || 2);
    if (amount < minW) return res.status(400).json({ error: `Minimum withdrawal is $${minW.toFixed(2)}` });
    if (parseFloat(user.main_wallet) < amount) return res.status(400).json({ error: 'Insufficient Main Wallet balance' });

    const feeAmt = Number(((amount * feePct) / 100).toFixed(2));
    const netAmt = Number(Math.max(0, amount - feeAmt).toFixed(2));

    await pool.query('UPDATE users SET main_wallet = main_wallet - ? WHERE id = ?', [amount, user.id]);
    await pool.query(
      `INSERT INTO withdrawals (user_id, amount, fee_amount, net_amount, binance_address, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
      [user.id, amount, feeAmt, netAmt, user.binance_address || '']
    );
    await pool.query(
      `INSERT INTO transactions (user_id, type, amount, description)
       VALUES (?, 'withdrawal', ?, ?)`,
      [user.id, -amount, `Withdrawal request ($${amount.toFixed(2)}, fee $${feeAmt.toFixed(2)})`]
    );
    res.json({ message: 'Withdrawal request submitted!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ADMIN DATA
app.get('/api/admin/data', auth, adminOnly, async (req, res) => {
  await ensureDB();
  try {
    const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const [packages] = await pool.query('SELECT * FROM packages ORDER BY amount ASC');
    const [users] = await pool.query(`
      SELECT u.id, u.full_name, u.email, u.role, u.is_verified, u.main_wallet, u.bonus_wallet,
             COALESCE((SELECT SUM(invested_amount) FROM user_packages WHERE user_id = u.id AND status IN ('active','expired')), 0) AS total_deposit,
             COALESCE((SELECT SUM(amount) FROM transactions WHERE user_id = u.id AND type IN ('trading_profit','ib_commission','bonus')), 0) AS total_earned,
             COALESCE((SELECT SUM(amount) FROM withdrawals WHERE user_id = u.id AND status = 'paid'), 0) AS total_paid
      FROM users u ORDER BY u.id DESC
    `);
    const [pendingDeposits] = await pool.query(`
      SELECT up.*, u.full_name, u.email FROM user_packages up
      JOIN users u ON u.id = up.user_id WHERE up.status = 'pending' ORDER BY up.created_at DESC
    `);
    const [allDeposits] = await pool.query(`
      SELECT up.*, u.full_name, u.email FROM user_packages up
      JOIN users u ON u.id = up.user_id ORDER BY up.created_at DESC
    `);
    const [pendingWithdrawals] = await pool.query(`
      SELECT w.*, u.full_name, u.email FROM withdrawals w
      JOIN users u ON u.id = w.user_id WHERE w.status = 'pending' ORDER BY w.created_at DESC
    `);
    const [allWithdrawals] = await pool.query(`
      SELECT w.*, u.full_name, u.email FROM withdrawals w
      JOIN users u ON u.id = w.user_id ORDER BY w.created_at DESC
    `);

    res.json({
      settings: settingsRows[0] || {},
      packages,
      users,
      pendingDeposits,
      allDeposits,
      pendingWithdrawals,
      allWithdrawals
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ADMIN APPROVE/REJECT DEPOSIT
app.post('/api/admin/deposit/:id', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const status = req.body.action === 'approve' ? 'active' : 'rejected';
  await pool.query('UPDATE user_packages SET status = ? WHERE id = ?', [status, req.params.id]);
  res.json({ message: 'Deposit updated' });
});

// ADMIN APPROVE/REJECT WITHDRAWAL
app.post('/api/admin/withdraw/:id', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const [wRows] = await pool.query('SELECT * FROM withdrawals WHERE id = ?', [req.params.id]);
  if (!wRows.length) return res.status(404).json({ error: 'Not found' });
  const w = wRows[0];
  if (req.body.action === 'reject' && w.status === 'pending') {
    await pool.query('UPDATE users SET main_wallet = main_wallet + ? WHERE id = ?', [w.amount, w.user_id]);
    await pool.query('UPDATE withdrawals SET status = "rejected" WHERE id = ?', [w.id]);
  } else if (req.body.action === 'paid') {
    await pool.query('UPDATE withdrawals SET status = "paid" WHERE id = ?', [w.id]);
  }
  res.json({ message: 'Withdrawal updated' });
});

// ADMIN RUN ROI
app.post('/api/admin/run-roi', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const [sRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
  const s = sRows[0] || {};
  const roiPct = parseFloat(s.daily_roi_percent || 0.5);
  const ibPct = parseFloat(s.ib_commission_percent || 0.5);
  const [activePkgs] = await pool.query("SELECT * FROM user_packages WHERE status = 'active'");

  for (const p of activePkgs) {
    const invested = parseFloat(p.invested_amount);
    const maxLim = parseFloat(p.max_earning_limit || invested * 2);
    const dailyProfit = Number(((invested * roiPct) / 100).toFixed(2));
    const newTotal = parseFloat(p.total_earned) + dailyProfit;

    await pool.query('UPDATE users SET main_wallet = main_wallet + ? WHERE id = ?', [dailyProfit, p.user_id]);
    await pool.query(
      'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "trading_profit", ?, ?)',
      [p.user_id, dailyProfit, `Daily ROI (${roiPct}%) on ${p.package_name}`]
    );
    const nextStatus = newTotal >= maxLim ? 'expired' : 'active';
    await pool.query('UPDATE user_packages SET total_earned = ?, status = ? WHERE id = ?', [newTotal, nextStatus, p.id]);

    const [u] = await pool.query('SELECT referred_by FROM users WHERE id = ?', [p.user_id]);
    if (u.length && u[0].referred_by && ibPct > 0) {
      const ibAmt = Number(((dailyProfit * ibPct) / 100).toFixed(2));
      if (ibAmt > 0) {
        await pool.query('UPDATE users SET main_wallet = main_wallet + ? WHERE id = ?', [ibAmt, u[0].referred_by]);
        await pool.query(
          'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "ib_commission", ?, ?)',
          [u[0].referred_by, ibAmt, `IB Commission (${ibPct}%) from downline ROI`]
        );
      }
    }
  }
  res.json({ message: `Daily ROI (${roiPct}%) distributed to ${activePkgs.length} active packages!` });
});

// ADMIN SETTINGS
app.post('/api/admin/settings', auth, adminOnly, upload.single('admin_binance_qr'), async (req, res) => {
  await ensureDB();
  const { daily_roi_percent, ib_commission_percent, withdrawal_fee_percent, register_free_bonus, admin_binance_address } = req.body;
  const fields = [
    'daily_roi_percent = ?',
    'ib_commission_percent = ?',
    'withdrawal_fee_percent = ?',
    'register_free_bonus = ?',
    'admin_binance_address = ?'
  ];
  const params = [daily_roi_percent, ib_commission_percent, withdrawal_fee_percent, register_free_bonus, admin_binance_address];
  if (req.file) {
    fields.push('admin_binance_qr = ?');
    params.push('/uploads/' + req.file.filename);
  }
  await pool.query(`UPDATE settings SET ${fields.join(', ')} WHERE id = 1`, params);
  res.json({ message: 'Settings saved!' });
});

// ADMIN PACKAGES
app.post('/api/admin/packages', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const { name, amount, max_multiplier } = req.body;
  await pool.query('INSERT INTO packages (name, amount, max_multiplier) VALUES (?, ?, ?)', [name, amount, max_multiplier || 2]);
  res.json({ message: 'Package added!' });
});
app.delete('/api/admin/packages/:id', auth, adminOnly, async (req, res) => {
  await ensureDB();
  await pool.query('DELETE FROM packages WHERE id = ?', [req.params.id]);
  res.json({ message: 'Package deleted!' });
});

// ADMIN VERIFY & RESET PASSWORD
app.post('/api/admin/verify-user/:id', auth, adminOnly, async (req, res) => {
  await ensureDB();
  await pool.query('UPDATE users SET is_verified = 1 WHERE id = ?', [req.params.id]);
  res.json({ message: 'User verified!' });
});
app.post('/api/admin/reset-password/:id', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const { new_password, new_withdrawal_password } = req.body;
  if (new_password) {
    const h = await bcrypt.hash(String(new_password), 10);
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [h, req.params.id]);
  }
  if (new_withdrawal_password) {
    const h2 = await bcrypt.hash(String(new_withdrawal_password), 10);
    await pool.query('UPDATE users SET withdrawal_password = ? WHERE id = ?', [h2, req.params.id]);
  }
  res.json({ message: 'Password updated!' });
});

// ADMIN WALLET ADJUST
app.post('/api/admin/wallet-adjust', auth, adminOnly, async (req, res) => {
  await ensureDB();
  const { user_id, mode, amount, note } = req.body;
  const amt = parseFloat(amount);
  if (mode === 'bonus') {
    await pool.query('UPDATE users SET main_wallet = main_wallet + ?, bonus_wallet = bonus_wallet + ? WHERE id = ?', [amt, amt, user_id]);
    await pool.query('INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "bonus", ?, ?)', [user_id, amt, note || 'Admin Bonus']);
  } else {
    await pool.query('UPDATE users SET main_wallet = main_wallet - ? WHERE id = ?', [amt, user_id]);
    await pool.query('INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "deduct", ?, ?)', [user_id, -amt, note || 'Admin Deduction']);
  }
  res.json({ message: 'Wallet adjusted!' });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
