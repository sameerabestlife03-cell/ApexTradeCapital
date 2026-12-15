const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
const cron = require('node-cron');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'uploads/'),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g, '_'))
});
const upload = multer({ storage });

const JWT_SECRET = process.env.JWT_SECRET || 'apextradecapital_secret_key_2026';

const pool = mysql.createPool({
    host: process.env.MYSQLHOST || process.env.DB_HOST || 'localhost',
    user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
    password: process.env.MYSQLPASSWORD || process.env.DB_PASSWORD || '',
    database: process.env.MYSQLDATABASE || process.env.DB_NAME || 'railway',
    port: process.env.MYSQLPORT || process.env.DB_PORT || 3306,
    waitForConnections: true,
    connectionLimit: 10
});

async function initDB() {
    const conn = await pool.getConnection();
    try {
        await conn.query(`CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            full_name VARCHAR(100) NOT NULL,
            email VARCHAR(150) UNIQUE NOT NULL,
            password VARCHAR(255) NOT NULL,
            withdrawal_password VARCHAR(255),
            role ENUM('user', 'admin') DEFAULT 'user',
            is_verified TINYINT(1) DEFAULT 1,
            otp_code VARCHAR(10),
            referral_code VARCHAR(20) UNIQUE,
            referred_by INT DEFAULT NULL,
            main_wallet DECIMAL(15,2) DEFAULT 0.00,
            total_earned DECIMAL(15,2) DEFAULT 0.00,
            binance_address VARCHAR(255),
            binance_qr VARCHAR(255),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);

        const alterQueries = [
            `ALTER TABLE users ADD COLUMN withdrawal_password VARCHAR(255) AFTER password`,
            `ALTER TABLE users ADD COLUMN referral_code VARCHAR(20) UNIQUE`,
            `ALTER TABLE users ADD COLUMN referred_by INT DEFAULT NULL`,
            `ALTER TABLE users ADD COLUMN main_wallet DECIMAL(15,2) DEFAULT 0.00`,
            `ALTER TABLE users ADD COLUMN total_earned DECIMAL(15,2) DEFAULT 0.00`,
            `ALTER TABLE users ADD COLUMN binance_address VARCHAR(255)`,
            `ALTER TABLE users ADD COLUMN binance_qr VARCHAR(255)`,
            `ALTER TABLE users ADD COLUMN is_verified TINYINT(1) DEFAULT 1`
        ];
        for (const q of alterQueries) {
            try {
                await conn.query(q);
            } catch (e) { /* column already exists */ }
        }

        await conn.query(`CREATE TABLE IF NOT EXISTS settings (
            id INT PRIMARY KEY DEFAULT 1,
            daily_roi_percent DECIMAL(5,2) DEFAULT 0.30,
            ib_commission_percent DECIMAL(5,2) DEFAULT 0.25,
            min_withdrawal DECIMAL(15,2) DEFAULT 10.00,
            admin_binance_address VARCHAR(255) DEFAULT '0xc38f3218dfc9422c8bd1ea0d39a',
            admin_binance_qr VARCHAR(255) DEFAULT ''
        )`);

        await conn.query(`INSERT IGNORE INTO settings (id, daily_roi_percent, ib_commission_percent, min_withdrawal) VALUES (1, 0.30, 0.25, 10.00)`);

        await conn.query(`CREATE TABLE IF NOT EXISTS packages (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(100) NOT NULL,
            amount DECIMAL(15,2) NOT NULL,
            max_multiplier DECIMAL(5,2) DEFAULT 2.00
        )`);

        const [pkgRows] = await conn.query('SELECT COUNT(*) as cnt FROM packages');
        if (pkgRows[0].cnt === 0) {
            await conn.query(`INSERT INTO packages (name, amount, max_multiplier) VALUES
                ('Starter Plan', 50.00, 2.00),
                ('Bronze Plan', 100.00, 2.00),
                ('Silver Plan', 500.00, 2.00),
                ('Gold Plan', 1000.00, 2.00),
                ('Platinum Plan', 5000.00, 2.00)
            `);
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
            binance_address VARCHAR(255),
            binance_qr VARCHAR(255),
            status ENUM('pending', 'paid', 'rejected') DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);

        await conn.query(`CREATE TABLE IF NOT EXISTS transactions (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NOT NULL,
            type VARCHAR(50),
            amount DECIMAL(15,2),
            description VARCHAR(255),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);
        console.log('Database initialized successfully');
    } finally {
        conn.release();
    }
}
initDB().catch(console.error);

function auth(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    try {
        req.user = jwt.verify(token, JWT_SECRET);
        next();
    } catch (err) {
        console.error('Auth error:', err.message);
        res.status(401).json({ error: 'Invalid token' });
    }
}

function adminOnly(req, res, next) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    next();
}

// 1. Register (Auto-Verified + Withdrawal Password)
app.post('/api/register', async (req, res) => {
    try {
        const { full_name, email, password, withdrawal_password, referral_code } = req.body;
        if (!full_name || !email || !password || !withdrawal_password) {
            return res.status(400).json({ error: 'All fields including Withdrawal Password are required' });
        }
        const cleanEmail = email.trim().toLowerCase();
        const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
        if (existing.length > 0) {
            return res.status(400).json({ error: 'Email already registered. Please login or ask Admin to reset password.' });
        }

        let referredBy = null;
        if (referral_code) {
            const [refUsers] = await pool.query('SELECT id FROM users WHERE referral_code = ?', [referral_code.trim()]);
            if (refUsers.length > 0) referredBy = refUsers[0].id;
        }

        const hashedPassword = await bcrypt.hash(String(password), 10);
        const hashedWithdrawPw = await bcrypt.hash(String(withdrawal_password), 10);
        const myRefCode = 'APEX' + Math.floor(100000 + Math.random() * 900000);

        await pool.query(
            'INSERT INTO users (full_name, email, password, withdrawal_password, is_verified, referral_code, referred_by) VALUES (?, ?, ?, ?, 1, ?, ?)',
            [full_name.trim(), cleanEmail, hashedPassword, hashedWithdrawPw, myRefCode, referredBy]
        );

        res.json({ message: 'Registration successful! You can login immediately.' });
    } catch (err) {
        console.error('Register Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 2. Login (Safe password check)
app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const cleanEmail = (email || '').trim().toLowerCase();
        if (!cleanEmail || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }

        const [users] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
        if (users.length === 0) return res.status(400).json({ error: 'Email not found' });

        const user = users[0];
        const storedHash = user.password || user.password_hash || '';
        if (!storedHash) {
            return res.status(400).json({ error: 'Password not set for this account. Please ask Admin to reset password.' });
        }

        const valid = await bcrypt.compare(String(password), String(storedHash));
        if (!valid) return res.status(400).json({ error: 'Invalid password' });

        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
        res.json({
            token,
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
                referral_code: user.referral_code,
                main_wallet: user.main_wallet,
                total_earned: user.total_earned,
                binance_address: user.binance_address,
                binance_qr: user.binance_qr,
                has_withdrawal_password: !!user.withdrawal_password
            }
        });
    } catch (err) {
        console.error('Login Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 3. User Dashboard Data (Safe against missing columns)
app.get('/api/dashboard', auth, async (req, res) => {
    try {
        const [users] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
        if (!users || users.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const rawUser = users[0];
        const user = {
            id: rawUser.id,
            full_name: rawUser.full_name || '',
            email: rawUser.email || '',
            role: rawUser.role || 'user',
            referral_code: rawUser.referral_code || '',
            main_wallet: rawUser.main_wallet ?? 0,
            total_earned: rawUser.total_earned ?? 0,
            binance_address: rawUser.binance_address || '',
            binance_qr: rawUser.binance_qr || '',
            has_withdrawal_password: !!rawUser.withdrawal_password
        };

        let packages = [];
        try {
            const [rows] = await pool.query('SELECT * FROM packages ORDER BY amount ASC');
            packages = rows;
        } catch (e) { console.error('Packages query warning:', e.message); }

        let myPackages = [];
        try {
            const [rows] = await pool.query(
                'SELECT up.*, p.name as package_name FROM user_packages up JOIN packages p ON up.package_id = p.id WHERE up.user_id = ? ORDER BY up.created_at DESC',
                [req.user.id]
            );
            myPackages = rows;
        } catch (e) { console.error('UserPackages query warning:', e.message); }

        let withdrawals = [];
        try {
            const [rows] = await pool.query('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]);
            withdrawals = rows;
        } catch (e) { console.error('Withdrawals query warning:', e.message); }

        let transactions = [];
        try {
            const [rows] = await pool.query('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30', [req.user.id]);
            transactions = rows;
        } catch (e) { console.error('Transactions query warning:', e.message); }

        let settings = {};
        try {
            const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1');
            settings = rows[0] || {};
        } catch (e) { console.error('Settings query warning:', e.message); }

        res.json({
            user,
            packages,
            myPackages,
            withdrawals,
            transactions,
            settings
        });
    } catch (err) {
        console.error('Dashboard 500 Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 4. Update Wallet & Withdrawal Password
app.post('/api/user/wallet', auth, upload.single('binance_qr'), async (req, res) => {
    try {
        const { binance_address, new_withdrawal_password } = req.body;
        let query = 'UPDATE users SET binance_address = ?';
        const params = [binance_address || ''];

        if (req.file) {
            query += ', binance_qr = ?';
            params.push('/uploads/' + req.file.filename);
        }
        if (new_withdrawal_password && new_withdrawal_password.trim().length >= 4) {
            const hashedWp = await bcrypt.hash(new_withdrawal_password.trim(), 10);
            query += ', withdrawal_password = ?';
            params.push(hashedWp);
        }
        query += ' WHERE id = ?';
        params.push(req.user.id);

        await pool.query(query, params);
        res.json({ message: 'Wallet & security settings saved!' });
    } catch (err) {
        console.error('Wallet Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 5. Submit Investment
app.post('/api/invest', auth, upload.single('receipt'), async (req, res) => {
    try {
        const { package_id, txid } = req.body;
        const [pkgs] = await pool.query('SELECT * FROM packages WHERE id = ?', [package_id]);
        if (pkgs.length === 0) return res.status(400).json({ error: 'Invalid package' });

        const pkg = pkgs[0];
        const maxLimit = pkg.amount * pkg.max_multiplier;
        const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

        await pool.query(
            'INSERT INTO user_packages (user_id, package_id, invested_amount, max_earning_limit, txid, receipt_image, status) VALUES (?, ?, ?, ?, ?, ?, "pending")',
            [req.user.id, pkg.id, pkg.amount, maxLimit, txid || '', receiptPath]
        );
        res.json({ message: 'Investment submitted! Waiting for Admin approval.' });
    } catch (err) {
        console.error('Invest Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 6. Request Withdrawal (Verified with Withdrawal Password)
app.post('/api/withdraw', auth, async (req, res) => {
    try {
        const { amount, withdrawal_password } = req.body;
        const reqAmount = parseFloat(amount);

        const [users] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
        const user = users[0];

        const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
        const minWith = parseFloat(settingsRows[0].min_withdrawal || 10);

        if (!reqAmount || reqAmount < minWith) {
            return res.status(400).json({ error: `Minimum withdrawal is $${minWith}` });
        }
        if (reqAmount > parseFloat(user.main_wallet)) {
            return res.status(400).json({ error: 'Insufficient wallet balance' });
        }
        if (!user.binance_address) {
            return res.status(400).json({ error: 'Please save your Binance Wallet address first' });
        }
        if (!user.withdrawal_password) {
            return res.status(400).json({ error: 'Please set a Withdrawal Password in Wallet settings first' });
        }
        if (!withdrawal_password) {
            return res.status(400).json({ error: 'Withdrawal Password is required' });
        }

        const validWp = await bcrypt.compare(String(withdrawal_password), String(user.withdrawal_password));
        if (!validWp) {
            return res.status(400).json({ error: 'Incorrect Withdrawal Password' });
        }

        await pool.query('UPDATE users SET main_wallet = main_wallet - ? WHERE id = ?', [reqAmount, user.id]);
        await pool.query(
            'INSERT INTO withdrawals (user_id, amount, binance_address, binance_qr, status) VALUES (?, ?, ?, ?, "pending")',
            [user.id, reqAmount, user.binance_address, user.binance_qr || '']
        );
        await pool.query(
            'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "withdrawal", ?, "Withdrawal requested")',
            [user.id, -reqAmount]
        );

        res.json({ message: 'Withdrawal request submitted successfully!' });
    } catch (err) {
        console.error('Withdraw Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 7. Admin Panel Data
app.get('/api/admin/data', auth, adminOnly, async (req, res) => {
    try {
        const [settings] = await pool.query('SELECT * FROM settings WHERE id = 1');
        const [pendingDeposits] = await pool.query(`
            SELECT up.*, u.full_name, u.email, p.name as package_name
            FROM user_packages up
            JOIN users u ON up.user_id = u.id
            JOIN packages p ON up.package_id = p.id
            WHERE up.status = 'pending' ORDER BY up.created_at DESC
        `);
        const [pendingWithdrawals] = await pool.query(`
            SELECT w.*, u.full_name, u.email
            FROM withdrawals w
            JOIN users u ON w.user_id = u.id
            WHERE w.status = 'pending' ORDER BY w.created_at DESC
        `);
        const [users] = await pool.query(`
            SELECT u.id, u.full_name, u.email, u.role, u.is_verified, u.main_wallet, u.total_earned,
            COALESCE((SELECT SUM(invested_amount) FROM user_packages WHERE user_id = u.id AND status IN ('active','expired')), 0) as total_deposit,
            COALESCE((SELECT SUM(amount) FROM withdrawals WHERE user_id = u.id AND status = 'paid'), 0) as total_paid
            FROM users u ORDER BY u.id DESC
        `);

        res.json({ settings: settings[0], pendingDeposits, pendingWithdrawals, users });
    } catch (err) {
        console.error('Admin Data Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 8. Admin Update Settings
app.post('/api/admin/settings', auth, adminOnly, upload.single('admin_binance_qr'), async (req, res) => {
    try {
        const { daily_roi_percent, ib_commission_percent, admin_binance_address } = req.body;
        let query = 'UPDATE settings SET daily_roi_percent = ?, ib_commission_percent = ?, admin_binance_address = ?';
        const params = [daily_roi_percent, ib_commission_percent, admin_binance_address];
        if (req.file) {
            query += ', admin_binance_qr = ?';
            params.push('/uploads/' + req.file.filename);
        }
        query += ' WHERE id = 1';
        await pool.query(query, params);
        res.json({ message: 'Settings updated!' });
    } catch (err) {
        console.error('Admin Settings Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 9. Admin Approve / Reject Deposit
app.post('/api/admin/deposit/:id', auth, adminOnly, async (req, res) => {
    try {
        const { action } = req.body;
        const status = action === 'approve' ? 'active' : 'rejected';
        await pool.query('UPDATE user_packages SET status = ? WHERE id = ?', [status, req.params.id]);
        res.json({ message: `Deposit marked as ${status}` });
    } catch (err) {
        console.error('Deposit Action Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 10. Admin Mark Withdrawal Paid
app.post('/api/admin/withdraw/:id', auth, adminOnly, async (req, res) => {
    try {
        await pool.query('UPDATE withdrawals SET status = "paid" WHERE id = ?', [req.params.id]);
        res.json({ message: 'Withdrawal marked as Paid!' });
    } catch (err) {
        console.error('Withdraw Paid Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 11. Admin Verify User
app.post('/api/admin/verify-user/:id', auth, adminOnly, async (req, res) => {
    try {
        await pool.query('UPDATE users SET is_verified = 1 WHERE id = ?', [req.params.id]);
        res.json({ message: 'User verified!' });
    } catch (err) {
        console.error('Verify User Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 12. Admin Reset User Password & Withdrawal Password
app.post('/api/admin/reset-password/:id', auth, adminOnly, async (req, res) => {
    try {
        const { new_password, new_withdrawal_password } = req.body;
        if (new_password && new_password.trim()) {
            const hashed = await bcrypt.hash(new_password.trim(), 10);
            await pool.query('UPDATE users SET password = ? WHERE id = ?', [hashed, req.params.id]);
        }
        if (new_withdrawal_password && new_withdrawal_password.trim()) {
            const hashedWp = await bcrypt.hash(new_withdrawal_password.trim(), 10);
            await pool.query('UPDATE users SET withdrawal_password = ? WHERE id = ?', [hashedWp, req.params.id]);
        }
        res.json({ message: 'Password updated successfully!' });
    } catch (err) {
        console.error('Reset PW Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Cron Job: Mon-Fri Daily ROI & IB Commission
cron.schedule('0 0 * * 1-5', async () => {
    console.log('Running Daily ROI & IB Commission Cron Job...');
    try {
        const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
        const roiPct = parseFloat(settingsRows[0].daily_roi_percent) / 100;
        const ibPct = parseFloat(settingsRows[0].ib_commission_percent) / 100;

        const [activePkgs] = await pool.query('SELECT * FROM user_packages WHERE status = "active"');

        for (const pkg of activePkgs) {
            let profit = parseFloat(pkg.invested_amount) * roiPct;
            const remaining = parseFloat(pkg.max_earning_limit) - parseFloat(pkg.total_earned);
            if (remaining <= 0) {
                await pool.query('UPDATE user_packages SET status = "expired" WHERE id = ?', [pkg.id]);
                continue;
            }
            if (profit >= remaining) {
                profit = remaining;
                await pool.query('UPDATE user_packages SET status = "expired" WHERE id = ?', [pkg.id]);
            }

            await pool.query('UPDATE user_packages SET total_earned = total_earned + ? WHERE id = ?', [profit, pkg.id]);
            await pool.query('UPDATE users SET main_wallet = main_wallet + ?, total_earned = total_earned + ? WHERE id = ?', [profit, profit, pkg.user_id]);
            await pool.query('INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "trading_profit", ?, "Daily ROI Profit")', [pkg.user_id, profit]);

            const [uRows] = await pool.query('SELECT referred_by FROM users WHERE id = ?', [pkg.user_id]);
            if (uRows.length > 0 && uRows[0].referred_by) {
                const sponsorId = uRows[0].referred_by;
                const ibComm = profit * ibPct;
                if (ibComm > 0) {
                    await pool.query('UPDATE users SET main_wallet = main_wallet + ?, total_earned = total_earned + ? WHERE id = ?', [ibComm, ibComm, sponsorId]);
                    await pool.query('INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "ib_commission", ?, "IB Referral Commission")', [sponsorId, ibComm]);
                }
            }
        }
    } catch (err) {
        console.error('Cron Error:', err);
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
