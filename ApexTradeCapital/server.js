// 3. Admin Routes
app.get('/api/admin/data', auth, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const [settings] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const [pendingDeposits] = await pool.query('SELECT ui.*, u.full_name, u.email, p.name as package_name FROM user_investments ui JOIN users u ON ui.user_id = u.id JOIN packages p ON ui.package_id = p.id WHERE ui.status = "pending"');
    const [pendingWithdrawals] = await pool.query('SELECT t.*, u.full_name, u.binance_address, u.binance_qr_path FROM transactions t JOIN users u ON t.user_id = u.id WHERE t.type = "withdrawal" AND t.status = "pending"');

    const [users] = await pool.query(`
        SELECT
            u.id,
            u.full_name,
            u.email,
            u.role,
            u.referral_code,
            u.main_wallet,
            u.is_email_verified,
            u.created_at,
            COALESCE((
                SELECT SUM(ui.invested_amount)
                FROM user_investments ui
                WHERE ui.user_id = u.id AND ui.status IN ('active', 'expired')
            ), 0) AS total_deposited,
            COALESCE((
                SELECT SUM(ui.total_earned)
                FROM user_investments ui
                WHERE ui.user_id = u.id
            ), 0) AS total_earned,
            COALESCE((
                SELECT SUM(t.amount)
                FROM transactions t
                WHERE t.user_id = u.id AND t.type = 'withdrawal' AND t.status = 'completed'
            ), 0) AS total_withdrawn_paid
        FROM users u
        ORDER BY u.id DESC
    `);

    res.json({ settings: settings[0], pendingDeposits, pendingWithdrawals, users });
});

app.post('/api/admin/verify-user/:id', auth, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    await pool.query('UPDATE users SET is_email_verified = TRUE, email_otp = NULL, otp_expires_at = NULL WHERE id = ?', [req.params.id]);
    res.json({ message: 'User email verified!' });
});const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const path = require('path');

const app = express();
app.use(express.json());
app.use(cors());
app.use('/uploads', express.static('uploads'));
app.use(express.static('public'));

const JWT_SECRET = process.env.JWT_SECRET || 'APEX_TRADE_CAPITAL_SECRET_2026';

const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'apex_trade_capital'
});

const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.EMAIL_USER || 'your_email@gmail.com',
        pass: process.env.EMAIL_PASS || 'your_16_char_app_password'
    }
});

async function sendOtpEmail(toEmail, subject, otpCode) {
    try {
        await transporter.sendMail({
            from: `"ApexTradeCapital" <${process.env.EMAIL_USER || 'your_email@gmail.com'}>`,
            to: toEmail,
            subject: subject,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; background: #0f172a; color: #fff; border-radius: 8px;">
                    <h2 style="color: #34d399;">ApexTradeCapital - Verification Code</h2>
                    <p>Your one-time verification code is:</p>
                    <h1 style="letter-spacing: 6px; color: #fbbf24;">${otpCode}</h1>
                    <p style="font-size: 12px; color: #94a3b8;">This code expires in 10 minutes.</p>
                </div>
            `
        });
        return true;
    } catch (err) {
        console.error('Email send error:', err);
        return false;
    }
}

function generateOtp() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

const storage = multer.diskStorage({
    destination: './uploads/',
    filename: (req, file, cb) => cb(null, Date.now() + path.extname(file.originalname))
});
const upload = multer({ storage });

const auth = (req, res, next) => {
    const token = req.headers['authorization']?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access Denied' });
    try {
        req.user = jwt.verify(token, JWT_SECRET);
        next();
    } catch {
        res.status(400).json({ error: 'Invalid Token' });
    }
};

// 1. Register & Verify Email OTP
app.post('/api/register', async (req, res) => {
    const { full_name, email, password, ref_code } = req.body;
    try {
        const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
        if (existing.length > 0) return res.status(400).json({ error: 'Email already registered' });

        const hash = await bcrypt.hash(password, 10);
        const myRefCode = 'ATC' + Math.floor(100000 + Math.random() * 900000);
        const otp = generateOtp();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

        let referredBy = null;
        if (ref_code) {
            const [refUser] = await pool.query('SELECT id FROM users WHERE referral_code = ?', [ref_code]);
            if (refUser.length > 0) referredBy = refUser[0].id;
        }

        await pool.query(
            'INSERT INTO users (full_name, email, password_hash, referral_code, referred_by, is_email_verified, email_otp, otp_expires_at) VALUES (?, ?, ?, ?, ?, FALSE, ?, ?)',
            [full_name, email, hash, myRefCode, referredBy, otp, expiresAt]
        );

        await sendOtpEmail(email, 'ApexTradeCapital - Verify Your Email OTP', otp);
        res.json({ message: 'Registered! Check your email for the 6-digit OTP.', requiresOtp: true, email });
    } catch (err) {
        res.status(400).json({ error: 'Registration failed' });
    }
});

app.post('/api/verify-email-otp', async (req, res) => {
    const { email, otp } = req.body;
    const [users] = await pool.query('SELECT id, email_otp, otp_expires_at FROM users WHERE email = ?', [email]);
    if (users.length === 0) return res.status(400).json({ error: 'User not found' });

    const user = users[0];
    if (!user.email_otp || user.email_otp !== otp) return res.status(400).json({ error: 'Invalid OTP' });
    if (new Date() > new Date(user.otp_expires_at)) return res.status(400).json({ error: 'OTP expired' });

    await pool.query('UPDATE users SET is_email_verified = TRUE, email_otp = NULL, otp_expires_at = NULL WHERE id = ?', [user.id]);
    res.json({ message: 'Email verified! You can now log in.' });
});

app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    const [users] = await pool.query('SELECT * FROM users WHERE email = ?', [email]);
    if (users.length === 0) return res.status(400).json({ error: 'User not found' });

    const valid = await bcrypt.compare(password, users[0].password_hash);
    if (!valid) return res.status(400).json({ error: 'Invalid password' });

    if (!users[0].is_email_verified && users[0].role !== 'admin') {
        return res.status(403).json({ error: 'Verify your email OTP first!', requiresOtp: true, email });
    }

    const token = jwt.sign({ id: users[0].id, role: users[0].role }, JWT_SECRET, { expiresIn: '1d' });
    res.json({ token, role: users[0].role });
});

// 2. User Dashboard, Invest & Withdraw with OTP
app.get('/api/dashboard', auth, async (req, res) => {
    const [user] = await pool.query('SELECT id, full_name, email, referral_code, main_wallet, binance_address, binance_qr_path FROM users WHERE id = ?', [req.user.id]);
    const [activeInv] = await pool.query('SELECT ui.*, p.name as package_name FROM user_investments ui JOIN packages p ON ui.package_id = p.id WHERE ui.user_id = ? AND ui.status = "active" LIMIT 1', [req.user.id]);
    const [transactions] = await pool.query('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', [req.user.id]);
    const [settings] = await pool.query('SELECT admin_binance_address, admin_binance_qr, min_withdrawal, withdrawal_fee_percent FROM settings WHERE id = 1');
    const [packages] = await pool.query('SELECT * FROM packages');

    res.json({ user: user[0], activeInvestment: activeInv[0] || null, transactions, settings: settings[0], packages });
});

app.post('/api/invest', auth, upload.single('receipt'), async (req, res) => {
    const { package_id, txid } = req.body;
    const [existing] = await pool.query('SELECT id FROM user_investments WHERE user_id = ? AND status IN ("active", "pending")', [req.user.id]);
    if (existing.length > 0) return res.status(400).json({ error: 'You already have an active or pending package!' });

    const [pkg] = await pool.query('SELECT amount FROM packages WHERE id = ?', [package_id]);
    if (pkg.length === 0) return res.status(400).json({ error: 'Invalid package' });

    const amount = parseFloat(pkg[0].amount);
    const maxLimit = amount * 2;
    const receiptPath = req.file ? `/uploads/${req.file.filename}` : null;

    await pool.query(
        'INSERT INTO user_investments (user_id, package_id, invested_amount, max_earning_limit, txid, receipt_path) VALUES (?, ?, ?, ?, ?, ?)',
        [req.user.id, package_id, amount, maxLimit, txid, receiptPath]
    );
    res.json({ message: 'Deposit submitted! Waiting for Admin approval.' });
});

app.post('/api/update-wallet', auth, upload.single('qr_image'), async (req, res) => {
    const { binance_address } = req.body;
    const qrPath = req.file ? `/uploads/${req.file.filename}` : null;

    if (qrPath) {
        await pool.query('UPDATE users SET binance_address = ?, binance_qr_path = ? WHERE id = ?', [binance_address, qrPath, req.user.id]);
    } else {
        await pool.query('UPDATE users SET binance_address = ? WHERE id = ?', [binance_address, req.user.id]);
    }
    res.json({ message: 'Binance wallet details updated!' });
});

app.post('/api/withdraw/send-otp', auth, async (req, res) => {
    const { amount } = req.body;
    const reqAmount = parseFloat(amount);

    const [user] = await pool.query('SELECT email, main_wallet, binance_address FROM users WHERE id = ?', [req.user.id]);
    const [settings] = await pool.query('SELECT min_withdrawal FROM settings WHERE id = 1');

    if (!user[0].binance_address) return res.status(400).json({ error: 'Save your Binance Wallet Address & QR first!' });
    if (isNaN(reqAmount) || reqAmount < settings[0].min_withdrawal) return res.status(400).json({ error: `Minimum withdrawal is $${settings[0].min_withdrawal}` });
    if (reqAmount > user[0].main_wallet) return res.status(400).json({ error: 'Insufficient balance' });

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await pool.query('UPDATE users SET withdraw_otp = ?, withdraw_otp_expires_at = ? WHERE id = ?', [otp, expiresAt, req.user.id]);
    await sendOtpEmail(user[0].email, `ApexTradeCapital - Confirm Withdrawal ($${reqAmount})`, otp);

    res.json({ message: 'Withdrawal OTP sent to your email!' });
});

app.post('/api/withdraw', auth, async (req, res) => {
    const { amount, otp } = req.body;
    const reqAmount = parseFloat(amount);

    const [user] = await pool.query('SELECT main_wallet, binance_address, withdraw_otp, withdraw_otp_expires_at FROM users WHERE id = ?', [req.user.id]);
    const [settings] = await pool.query('SELECT min_withdrawal, withdrawal_fee_percent FROM settings WHERE id = 1');

    if (!user[0].withdraw_otp || user[0].withdraw_otp !== otp) return res.status(400).json({ error: 'Invalid Withdrawal OTP' });
    if (new Date() > new Date(user[0].withdraw_otp_expires_at)) return res.status(400).json({ error: 'Withdrawal OTP expired' });
    if (!user[0].binance_address) return res.status(400).json({ error: 'Save your Binance Wallet Address & QR first!' });
    if (reqAmount < settings[0].min_withdrawal) return res.status(400).json({ error: `Minimum withdrawal is $${settings[0].min_withdrawal}` });
    if (reqAmount > user[0].main_wallet) return res.status(400).json({ error: 'Insufficient balance' });

    const fee = (reqAmount * settings[0].withdrawal_fee_percent) / 100;
    const netAmount = reqAmount - fee;

    await pool.query('UPDATE users SET main_wallet = main_wallet - ?, withdraw_otp = NULL, withdraw_otp_expires_at = NULL WHERE id = ?', [reqAmount, req.user.id]);
    await pool.query(
        'INSERT INTO transactions (user_id, type, amount, description, status) VALUES (?, "withdrawal", ?, ?, "pending")',
        [req.user.id, reqAmount, `Net Payable: $${netAmount.toFixed(2)} (Fee: $${fee.toFixed(2)}) to ${user[0].binance_address}`]
    );
    res.json({ message: 'Withdrawal request submitted!' });
});

// 3. Admin Routes
app.get('/api/admin/data', auth, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const [settings] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const [pendingDeposits] = await pool.query('SELECT ui.*, u.full_name, u.email, p.name as package_name FROM user_investments ui JOIN users u ON ui.user_id = u.id JOIN packages p ON ui.package_id = p.id WHERE ui.status = "pending"');
    const [pendingWithdrawals] = await pool.query('SELECT t.*, u.full_name, u.binance_address, u.binance_qr_path FROM transactions t JOIN users u ON t.user_id = u.id WHERE t.type = "withdrawal" AND t.status = "pending"');
    res.json({ settings: settings[0], pendingDeposits, pendingWithdrawals });
});

app.post('/api/admin/settings', auth, upload.single('admin_qr'), async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const { daily_roi_percent, ib_commission_percent, admin_binance_address } = req.body;
    const qrPath = req.file ? `/uploads/${req.file.filename}` : null;

    if (qrPath) {
        await pool.query(
            'UPDATE settings SET daily_roi_percent = ?, ib_commission_percent = ?, admin_binance_address = ?, admin_binance_qr = ? WHERE id = 1',
            [daily_roi_percent, ib_commission_percent, admin_binance_address, qrPath]
        );
    } else {
        await pool.query(
            'UPDATE settings SET daily_roi_percent = ?, ib_commission_percent = ?, admin_binance_address = ? WHERE id = 1',
            [daily_roi_percent, ib_commission_percent, admin_binance_address]
        );
    }
    res.json({ message: 'Settings updated!' });
});

app.post('/api/admin/approve-deposit/:id', auth, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    await pool.query('UPDATE user_investments SET status = "active" WHERE id = ?', [req.params.id]);
    res.json({ message: 'Package Activated!' });
});

app.post('/api/admin/approve-withdrawal/:id', auth, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    await pool.query('UPDATE transactions SET status = "completed" WHERE id = ?', [req.params.id]);
    res.json({ message: 'Withdrawal marked as Paid!' });
});

// 4. Earning + 2X Capping Helper
async function creditUserEarning(userId, amount, type, description) {
    const [invs] = await pool.query('SELECT * FROM user_investments WHERE user_id = ? AND status = "active" LIMIT 1', [userId]);
    if (invs.length === 0) return 0;

    const inv = invs[0];
    const remainingCap = parseFloat(inv.max_earning_limit) - parseFloat(inv.total_earned);
    if (remainingCap <= 0) return 0;

    let actualCredit = amount;
    let isExpiredNow = false;

    if (amount >= remainingCap) {
        actualCredit = remainingCap;
        isExpiredNow = true;
    }

    await pool.query('UPDATE users SET main_wallet = main_wallet + ? WHERE id = ?', [actualCredit, userId]);
    await pool.query(
        'UPDATE user_investments SET total_earned = total_earned + ?, status = ? WHERE id = ?',
        [actualCredit, isExpiredNow ? 'expired' : 'active', inv.id]
    );
    await pool.query(
        'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, ?, ?, ?)',
        [userId, type, actualCredit, description]
    );

    return actualCredit;
}

// 5. Working Days Cron Job (Mon - Fri only)
cron.schedule('0 0 * * 1-5', async () => {
    const [settings] = await pool.query('SELECT daily_roi_percent, ib_commission_percent FROM settings WHERE id = 1');
    const roiRate = parseFloat(settings[0].daily_roi_percent) / 100;
    const ibRate = parseFloat(settings[0].ib_commission_percent) / 100;

    const [activeInvestments] = await pool.query('SELECT * FROM user_investments WHERE status = "active"');

    for (const inv of activeInvestments) {
        const rawProfit = parseFloat(inv.invested_amount) * roiRate;
        const creditedProfit = await creditUserEarning(
            inv.user_id,
            rawProfit,
            'trading_profit',
            `Trading Profit (${settings[0].daily_roi_percent}%)`
        );

        if (creditedProfit > 0) {
            const [user] = await pool.query('SELECT referred_by, full_name FROM users WHERE id = ?', [inv.user_id]);
            const sponsorId = user[0]?.referred_by;

            if (sponsorId) {
                const rawIbCommission = creditedProfit * ibRate;
                await creditUserEarning(
                    sponsorId,
                    rawIbCommission,
                    'ib_commission',
                    `IB Commission (${settings[0].ib_commission_percent}%) from ${user[0].full_name}`
                );
            }
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`ApexTradeCapital server running on port ${PORT}`));
