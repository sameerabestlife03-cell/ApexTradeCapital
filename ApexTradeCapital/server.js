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

const JWT_SECRET =
    process.env.JWT_SECRET ||
    `${process.env.MYSQLDATABASE || process.env.DB_NAME || 'apextradecapital'}_stable_jwt_key_2026`;

const pool = mysql.createPool({
    host: process.env.MYSQLHOST || process.env.DB_HOST || 'localhost',
    user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
    password: process.env.MYSQLPASSWORD || process.env.DB_PASSWORD || '',
    database: process.env.MYSQLDATABASE || process.env.DB_NAME || 'railway',
    port: process.env.MYSQLPORT || process.env.DB_PORT || 3306,
    waitForConnections: true,
    connectionLimit: 10
});

async function getUserColumns(conn) {
    const [rows] = await conn.query('SHOW COLUMNS FROM users');
    return rows.map(r => r.Field);
}

async function initDB() {
    const conn = await pool.getConnection();
    try {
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
            try { await conn.query(q); } catch (e) { /* already exists */ }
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
            try { await conn.query(q); } catch (e) { /* exists */ }
        }

        await conn.query(`INSERT IGNORE INTO settings (id, daily_roi_percent, ib_commission_percent, withdrawal_fee_percent, register_free_bonus, min_withdrawal) VALUES (1, 0.50, 0.50, 2.00, 25.00, 10.00)`);

        await conn.query(`CREATE TABLE IF NOT EXISTS packages (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(100) NOT NULL,
            amount DECIMAL(15,2) NOT NULL,
            max_multiplier DECIMAL(5,2) DEFAULT 2.00
        )`);

        try {
            await conn.query(`ALTER TABLE packages ADD COLUMN max_multiplier DECIMAL(5,2) DEFAULT 2.00`);
        } catch (e) { /* exists */ }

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
            try { await conn.query(q); } catch (e) { /* exists */ }
        }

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
        res.status(401).json({ error: 'Session expired. Please login again.' });
    }
}

function adminOnly(req, res, next) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    next();
}

// Allocate bonus/earnings into user's active packages so 2X earning cap is respected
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
        const maxLimit = parseFloat(pkg.max_earning_limit) > 0
            ? parseFloat(pkg.max_earning_limit)
            : invested * 2;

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
            const maxLimit = parseFloat(pkg.max_earning_limit) > 0
                ? parseFloat(pkg.max_earning_limit)
                : invested * 2;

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
                    [pkg.user_id, profit, `Daily ROI Profit (Pkg #${pkg.id})`]
                );

                const [uRows] = await conn.query('SELECT referred_by FROM users WHERE id = ?', [pkg.user_id]);
                if (uRows.length > 0 && uRows[0].referred_by) {
                    const sponsorId = uRows[0].referred_by;
                    const ibComm = profit * ibPct;
                    if (ibComm > 0) {
                        await conn.query(
                            'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ?, total_earned = COALESCE(total_earned, 0) + ? WHERE id = ?',
                            [ibComm, ibComm, sponsorId]
                        );
                        await conn.query(
                            'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "ib_commission", ?, ?)',
                            [sponsorId, ibComm, `IB Referral Commission from User #${pkg.user_id}`]
                        );
                    }
                }
            }
        }
    } finally {
        conn.release();
    }
}

// Credit one-time first-package company fee to Admin/Company account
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

// 1. Register
app.post('/api/register', async (req, res) => {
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

        if (cols.includes('password')) { insertCols.push('password'); insertVals.push(hashedPassword); }
        if (cols.includes('password_hash')) { insertCols.push('password_hash'); insertVals.push(hashedPassword); }
        if (cols.includes('withdrawal_password')) { insertCols.push('withdrawal_password'); insertVals.push(hashedWithdrawPw); }
        if (cols.includes('is_verified')) { insertCols.push('is_verified'); insertVals.push(1); }
        if (cols.includes('first_pkg_fee_charged')) { insertCols.push('first_pkg_fee_charged'); insertVals.push(0); }
        if (cols.includes('referral_code')) { insertCols.push('referral_code'); insertVals.push(myRefCode); }
        if (cols.includes('referred_by')) { insertCols.push('referred_by'); insertVals.push(referredBy); }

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

// 2. Login
app.post('/api/login', async (req, res) => {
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
        if (!storedHash) {
            return res.status(400).json({ error: 'Password not set for this account. Please ask Admin to reset password.' });
        }

        const valid = await bcrypt.compare(String(password), String(storedHash));
        if (!valid) return res.status(400).json({ error: 'Invalid password' });

        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
        res.json({
            token,
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
                referral_code: user.referral_code,
                main_wallet: user.main_wallet ?? 0,
                bonus_wallet: user.bonus_wallet ?? 0,
                total_earned: user.total_earned ?? 0,
                binance_address: user.binance_address || '',
                binance_qr: user.binance_qr || '',
                has_withdrawal_password: !!user.withdrawal_password
            }
        });
    } catch (err) {
        console.error('Login Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 3. User Dashboard Data
app.get('/api/dashboard', auth, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.query(`
            UPDATE user_packages
            SET status = 'expired'
            WHERE user_id = ? AND status = 'active' AND total_earned >= max_earning_limit
        `, [req.user.id]);

        const [users] = await conn.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
        if (!users || users.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const rawUser = users[0];
        const user = {
            id: rawUser.id,
            full_name: rawUser.full_name || '',
            email: rawUser.email || '',
            role: rawUser.role || 'user',
            is_verified: rawUser.is_verified ?? 1,
            first_pkg_fee_charged: rawUser.first_pkg_fee_charged ?? 0,
            referral_code: rawUser.referral_code || '',
            main_wallet: rawUser.main_wallet ?? 0,
            bonus_wallet: rawUser.bonus_wallet ?? 0,
            total_earned: rawUser.total_earned ?? 0,
            binance_address: rawUser.binance_address || '',
            binance_qr: rawUser.binance_qr || '',
            has_withdrawal_password: !!rawUser.withdrawal_password
        };

        let packages = [];
        try {
            const [rows] = await conn.query('SELECT * FROM packages ORDER BY amount ASC');
            packages = rows.map(p => ({
                ...p,
                amount: parseFloat(p.amount) || 0,
                max_multiplier: parseFloat(p.max_multiplier) > 0 ? parseFloat(p.max_multiplier) : 2.00
            }));
        } catch (e) { console.error('Packages query warning:', e.message); }

        let myPackages = [];
        try {
            const [rows] = await conn.query(
                `SELECT up.*, p.name as package_name,
                COALESCE(up.max_earning_limit, up.invested_amount * 2) as effective_max_limit,
                COALESCE(up.total_earned, 0) as effective_earned
                FROM user_packages up
                LEFT JOIN packages p ON up.package_id = p.id
                WHERE up.user_id = ?
                ORDER BY up.created_at DESC`,
                [req.user.id]
            );
            myPackages = rows;
        } catch (e) { console.error('UserPackages query warning:', e.message); }

        let myReferrals = [];
        try {
            const [rows] = await conn.query(
                `SELECT u.id, u.full_name, u.email, u.created_at,
                COALESCE((SELECT SUM(invested_amount) FROM user_packages WHERE user_id = u.id AND status IN ('active','expired')), 0) as total_invested
                FROM users u
                WHERE u.referred_by = ?
                ORDER BY u.id DESC`,
                [req.user.id]
            );
            myReferrals = rows;
        } catch (e) { console.error('Referrals query warning:', e.message); }

        let withdrawals = [];
        try {
            const [rows] = await conn.query('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]);
            withdrawals = rows;
        } catch (e) { console.error('Withdrawals query warning:', e.message); }

        let transactions = [];
        try {
            const [rows] = await conn.query('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30', [req.user.id]);
            transactions = rows;
        } catch (e) { console.error('Transactions query warning:', e.message); }

        let settings = {};
        try {
            const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1');
            settings = rows[0] || {};
        } catch (e) { console.error('Settings query warning:', e.message); }

        res.json({
            user,
            packages,
            myPackages,
            myReferrals,
            withdrawals,
            transactions,
            settings
        });
    } catch (err) {
        console.error('Dashboard 500 Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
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
        res.json({ message: 'Profile, wallet & security settings saved!' });
    } catch (err) {
        console.error('Wallet Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 5. Submit Investment (Unlimited packages allowed; first package charges one-time company fee)
app.post('/api/invest', auth, upload.single('receipt'), async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const { package_id, txid } = req.body;
        const [pkgs] = await conn.query('SELECT * FROM packages WHERE id = ?', [package_id]);
        if (pkgs.length === 0) return res.status(400).json({ error: 'Invalid package' });

        const pkg = pkgs[0];
        const amt = parseFloat(pkg.amount) || 0;
        const mult = parseFloat(pkg.max_multiplier) > 0 ? parseFloat(pkg.max_multiplier) : 2.00;
        const maxLimit = amt * mult;
        const receiptPath = req.file ? '/uploads/' + req.file.filename : '';

        await conn.query(
            'INSERT INTO user_packages (user_id, package_id, invested_amount, max_earning_limit, total_earned, txid, receipt_image, status) VALUES (?, ?, ?, ?, 0.00, ?, ?, "pending")',
            [req.user.id, pkg.id, amt, maxLimit, (txid || '').trim(), receiptPath]
        );

        const [uRows] = await conn.query('SELECT email FROM users WHERE id = ?', [req.user.id]);
        const chargedFee = await creditFirstPackageCompanyFee(conn, req.user.id, uRows[0]?.email);

        res.json({
            message: chargedFee > 0
                ? `Investment submitted! First-package company fee ($${chargedFee.toFixed(2)}) recorded once. Future packages have no company fee.`
                : 'Investment submitted! You can buy more packages anytime. Waiting for Admin approval.'
        });
    } catch (err) {
        console.error('Invest Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 6. Request Withdrawal (Calculates Withdrawal Fee & Net Payout)
app.post('/api/withdraw', auth, async (req, res) => {
    try {
        const { amount, withdrawal_password } = req.body;
        const reqAmount = parseFloat(amount);

        const [users] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
        const user = users[0];

        const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
        const minWith = parseFloat(settingsRows[0]?.min_withdrawal || 10);
        const feePct = parseFloat(settingsRows[0]?.withdrawal_fee_percent) || 0;

        if (!reqAmount || reqAmount < minWith) {
            return res.status(400).json({ error: `Minimum withdrawal is $${minWith}` });
        }
        if (reqAmount > parseFloat(user.main_wallet || 0)) {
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

        const feeAmount = Number(((reqAmount * feePct) / 100).toFixed(2));
        const netAmount = Number(Math.max(0, reqAmount - feeAmount).toFixed(2));

        await pool.query('UPDATE users SET main_wallet = COALESCE(main_wallet, 0) - ? WHERE id = ?', [reqAmount, user.id]);
        await pool.query(
            'INSERT INTO withdrawals (user_id, amount, fee_amount, net_amount, binance_address, binance_qr, status) VALUES (?, ?, ?, ?, ?, ?, "pending")',
            [user.id, reqAmount, feeAmount, netAmount, user.binance_address, user.binance_qr || '']
        );
        await pool.query(
            'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "withdrawal", ?, ?)',
            [user.id, -reqAmount, `Withdrawal requested (Fee: $${feeAmount.toFixed(2)}, Net: $${netAmount.toFixed(2)})`]
        );

        res.json({
            message: `Withdrawal submitted! Fee: $${feeAmount.toFixed(2)} (${feePct}%) | Net Payout: $${netAmount.toFixed(2)}`
        });
    } catch (err) {
        console.error('Withdraw Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 7. Admin Panel Data
app.get('/api/admin/data', auth, adminOnly, async (req, res) => {
    try {
        await pool.query(`
            UPDATE user_packages
            SET status = 'expired'
            WHERE status = 'active' AND total_earned >= max_earning_limit
        `);

        const [settings] = await pool.query('SELECT * FROM settings WHERE id = 1');
        const [packages] = await pool.query('SELECT * FROM packages ORDER BY amount ASC');
        const [pendingDeposits] = await pool.query(`
            SELECT up.*, u.full_name, u.email, p.name as package_name
            FROM user_packages up
            JOIN users u ON up.user_id = u.id
            LEFT JOIN packages p ON up.package_id = p.id
            WHERE up.status = 'pending' ORDER BY up.created_at DESC
        `);
        const [allDeposits] = await pool.query(`
            SELECT up.*, u.full_name, u.email, p.name as package_name
            FROM user_packages up
            JOIN users u ON up.user_id = u.id
            LEFT JOIN packages p ON up.package_id = p.id
            ORDER BY up.created_at DESC LIMIT 100
        `);
        const [pendingWithdrawals] = await pool.query(`
            SELECT w.*, u.full_name, u.email
            FROM withdrawals w
            JOIN users u ON w.user_id = u.id
            WHERE w.status = 'pending' ORDER BY w.created_at DESC
        `);
        const [allWithdrawals] = await pool.query(`
            SELECT w.*, u.full_name, u.email
            FROM withdrawals w
            JOIN users u ON w.user_id = u.id
            ORDER BY w.created_at DESC LIMIT 150
        `);
        const [users] = await pool.query(`
            SELECT u.id, u.full_name, u.email, u.role, u.is_verified, u.first_pkg_fee_charged, u.referral_code,
            COALESCE(u.main_wallet, 0) as main_wallet,
            COALESCE(u.bonus_wallet, 0) as bonus_wallet,
            COALESCE(u.total_earned, 0) as total_earned,
            COALESCE((SELECT SUM(invested_amount) FROM user_packages WHERE user_id = u.id AND status IN ('active','expired')), 0) as total_deposit,
            COALESCE((SELECT SUM(COALESCE(NULLIF(net_amount, 0), amount)) FROM withdrawals WHERE user_id = u.id AND status = 'paid'), 0) as total_paid
            FROM users u ORDER BY u.id DESC
        `);

        res.json({
            settings: settings[0] || {},
            packages,
            pendingDeposits,
            allDeposits,
            pendingWithdrawals,
            allWithdrawals,
            users
        });
    } catch (err) {
        console.error('Admin Data Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 8. Admin Wallet Balance Adjust (Bonus credits to bonus_wallet & counts toward 2X cap)
app.post('/api/admin/wallet-adjust', auth, adminOnly, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const { user_id, amount, mode, note } = req.body;
        const val = parseFloat(amount);
        if (!user_id || !val || val <= 0) {
            return res.status(400).json({ error: 'Valid user and positive amount are required' });
        }

        const [uRows] = await conn.query('SELECT * FROM users WHERE id = ?', [user_id]);
        if (!uRows.length) return res.status(404).json({ error: 'User not found' });

        const u = uRows[0];
        const reason = (note || '').trim();

        if (mode === 'deduct') {
            const currentMain = parseFloat(u.main_wallet) || 0;
            if (val > currentMain) {
                return res.status(400).json({ error: 'Deduct amount exceeds user main wallet balance' });
            }
            await conn.query(
                'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) - ? WHERE id = ?',
                [val, user_id]
            );
            await conn.query(
                'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "admin_deduct", ?, ?)',
                [user_id, -val, reason || 'Admin Wallet Deduction']
            );
            return res.json({ message: `Deducted $${val.toFixed(2)} from ${u.full_name}'s wallet.` });
        }

        // Credit Bonus -> goes to bonus_wallet, main_wallet, total_earned, and counts toward 2X earning cap
        await conn.query(
            'UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ?, bonus_wallet = COALESCE(bonus_wallet, 0) + ?, total_earned = COALESCE(total_earned, 0) + ? WHERE id = ?',
            [val, val, val, user_id]
        );
        await applyBonusTo2XCap(conn, user_id, val);
        await conn.query(
            'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "bonus", ?, ?)',
            [user_id, val, reason || 'Admin Bonus (Counts toward 2X Cap)']
        );

        res.json({ message: `Credited $${val.toFixed(2)} Bonus to ${u.full_name} (Bonus Wallet & 2X Cap updated)!` });
    } catch (err) {
        console.error('Wallet Adjust Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 9. Admin Create or Delete Package
app.post('/api/admin/packages', auth, adminOnly, async (req, res) => {
    try {
        const { name, amount, max_multiplier } = req.body;
        const amt = parseFloat(amount);
        const mult = parseFloat(max_multiplier) > 0 ? parseFloat(max_multiplier) : 2.0;
        if (!name || !name.trim() || !amt || amt <= 0) {
            return res.status(400).json({ error: 'Package name and valid amount are required' });
        }
        await pool.query(
            'INSERT INTO packages (name, amount, max_multiplier) VALUES (?, ?, ?)',
            [name.trim(), amt, mult]
        );
        res.json({ message: `Package "${name.trim()}" ($${amt.toFixed(2)}, ${mult}X) added!` });
    } catch (err) {
        console.error('Add Package Error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/admin/packages/:id', auth, adminOnly, async (req, res) => {
    try {
        await pool.query('DELETE FROM packages WHERE id = ?', [req.params.id]);
        res.json({ message: 'Package deleted!' });
    } catch (err) {
        console.error('Delete Package Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 10. Admin Update Settings
app.post('/api/admin/settings', auth, adminOnly, upload.single('admin_binance_qr'), async (req, res) => {
    try {
        const {
            daily_roi_percent,
            ib_commission_percent,
            withdrawal_fee_percent,
            register_free_bonus,
            admin_binance_address
        } = req.body;

        let query = `UPDATE settings SET
            daily_roi_percent = ?,
            ib_commission_percent = ?,
            withdrawal_fee_percent = ?,
            register_free_bonus = ?,
            admin_binance_address = ?`;
        const params = [
            parseFloat(daily_roi_percent) || 0,
            parseFloat(ib_commission_percent) || 0,
            parseFloat(withdrawal_fee_percent) || 0,
            parseFloat(register_free_bonus) || 0,
            admin_binance_address || ''
        ];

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

// 11. Admin Approve / Reject Deposit
app.post('/api/admin/deposit/:id', auth, adminOnly, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const { action } = req.body;
        const status = action === 'approve' ? 'active' : 'rejected';

        const [rows] = await conn.query('SELECT * FROM user_packages WHERE id = ?', [req.params.id]);
        if (!rows.length) return res.status(404).json({ error: 'Deposit not found' });

        await conn.query('UPDATE user_packages SET status = ? WHERE id = ?', [status, req.params.id]);

        if (status === 'active') {
            const [uRows] = await conn.query('SELECT email FROM users WHERE id = ?', [rows[0].user_id]);
            await creditFirstPackageCompanyFee(conn, rows[0].user_id, uRows[0]?.email);
        }

        res.json({ message: `Deposit marked as ${status}` });
    } catch (err) {
        console.error('Deposit Action Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 12. Admin Mark Withdrawal Paid / Reject
app.post('/api/admin/withdraw/:id', auth, adminOnly, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const action = req.body?.action === 'reject' ? 'rejected' : 'paid';
        const [rows] = await conn.query('SELECT * FROM withdrawals WHERE id = ?', [req.params.id]);
        if (rows.length === 0) return res.status(404).json({ error: 'Withdrawal not found' });

        const w = rows[0];
        if (action === 'rejected' && w.status === 'pending') {
            const refundAmt = parseFloat(w.amount) || 0;
            await conn.query('UPDATE users SET main_wallet = COALESCE(main_wallet, 0) + ? WHERE id = ?', [refundAmt, w.user_id]);
            await conn.query(
                'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, "refund", ?, "Withdrawal rejected & refunded")',
                [w.user_id, refundAmt]
            );
        }

        await conn.query('UPDATE withdrawals SET status = ? WHERE id = ?', [action, req.params.id]);
        res.json({ message: action === 'rejected' ? 'Withdrawal rejected & refunded!' : 'Withdrawal marked as Paid!' });
    } catch (err) {
        console.error('Withdraw Action Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 13. Admin Verify User
app.post('/api/admin/verify-user/:id', auth, adminOnly, async (req, res) => {
    try {
        await pool.query('UPDATE users SET is_verified = 1 WHERE id = ?', [req.params.id]);
        res.json({ message: 'User verified!' });
    } catch (err) {
        console.error('Verify User Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 14. Admin Reset User Password & Withdrawal Password
app.post('/api/admin/reset-password/:id', auth, adminOnly, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const { new_password, new_withdrawal_password } = req.body;
        const [targetRows] = await conn.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
        if (targetRows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const cols = await getUserColumns(conn);
        let updatedAny = false;

        if (new_password && String(new_password).trim().length > 0) {
            const hashed = await bcrypt.hash(String(new_password).trim(), 10);
            if (cols.includes('password')) {
                await conn.query('UPDATE users SET password = ? WHERE id = ?', [hashed, req.params.id]);
                updatedAny = true;
            }
            if (cols.includes('password_hash')) {
                await conn.query('UPDATE users SET password_hash = ? WHERE id = ?', [hashed, req.params.id]);
                updatedAny = true;
            }
            if (!updatedAny) {
                return res.status(400).json({ error: `No password column found in users table. Columns: ${cols.join(', ')}` });
            }
        }

        if (new_withdrawal_password && String(new_withdrawal_password).trim().length > 0) {
            if (!cols.includes('withdrawal_password')) {
                await conn.query('ALTER TABLE users ADD COLUMN withdrawal_password VARCHAR(255)');
            }
            const hashedWp = await bcrypt.hash(String(new_withdrawal_password).trim(), 10);
            await conn.query('UPDATE users SET withdrawal_password = ? WHERE id = ?', [hashedWp, req.params.id]);
            updatedAny = true;
        }

        if (!updatedAny) {
            return res.status(400).json({ error: 'Please enter a new password or withdrawal password.' });
        }

        res.json({ message: 'Password updated successfully!' });
    } catch (err) {
        console.error('Reset PW Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 15. Admin Manual Trigger for Daily ROI & Expiry Check
app.post('/api/admin/run-roi', auth, adminOnly, async (req, res) => {
    try {
        await runDailyRoiCycle();
        res.json({ message: 'Daily ROI cycle & package expiry check completed!' });
    } catch (err) {
        console.error('Run ROI Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Cron Job: Mon-Fri Daily ROI & IB Commission
cron.schedule('0 0 * * 1-5', async () => {
    console.log('Running Daily ROI & IB Commission Cron Job...');
    try {
        await runDailyRoiCycle();
    } catch (err) {
        console.error('Cron Error:', err);
    }
});

const PORT = process.env.PORT ||
