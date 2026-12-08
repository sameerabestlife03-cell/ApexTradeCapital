CREATE DATABASE IF NOT EXISTS apex_trade_capital;
USE apex_trade_capital;

CREATE TABLE IF NOT EXISTS settings (
    id INT PRIMARY KEY DEFAULT 1,
    daily_roi_percent DECIMAL(5,2) DEFAULT 0.50,
    ib_commission_percent DECIMAL(5,2) DEFAULT 0.50,
    min_withdrawal DECIMAL(10,2) DEFAULT 10.00,
    withdrawal_fee_percent DECIMAL(5,2) DEFAULT 2.00,
    admin_binance_address VARCHAR(255) DEFAULT 'SET_ADMIN_BINANCE_ADDRESS',
    admin_binance_qr VARCHAR(255) DEFAULT '/uploads/admin_qr.png'
);
INSERT IGNORE INTO settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    full_name VARCHAR(100) NOT NULL,
    email VARCHAR(100) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    referral_code VARCHAR(20) UNIQUE NOT NULL,
    referred_by INT NULL,
    main_wallet DECIMAL(15,4) DEFAULT 0.0000,
    binance_address VARCHAR(255) NULL,
    binance_qr_path VARCHAR(255) NULL,
    is_email_verified BOOLEAN DEFAULT FALSE,
    email_otp VARCHAR(10) NULL,
    otp_expires_at DATETIME NULL,
    withdraw_otp VARCHAR(10) NULL,
    withdraw_otp_expires_at DATETIME NULL,
    role ENUM('user', 'admin') DEFAULT 'user',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (referred_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS packages (
    id INT PRIMARY KEY,
    name VARCHAR(50) NOT NULL,
    amount DECIMAL(10,2) NOT NULL
);
INSERT IGNORE INTO packages (id, name, amount) VALUES
(1, 'Starter', 25.00),
(2, 'Basic', 50.00),
(3, 'Standard', 100.00),
(4, 'Pro', 500.00),
(5, 'VIP', 1000.00);

CREATE TABLE IF NOT EXISTS user_investments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    package_id INT NOT NULL,
    invested_amount DECIMAL(10,2) NOT NULL,
    max_earning_limit DECIMAL(10,2) NOT NULL,
    total_earned DECIMAL(15,4) DEFAULT 0.0000,
    status ENUM('pending', 'active', 'expired', 'rejected') DEFAULT 'pending',
    txid VARCHAR(255) NULL,
    receipt_path VARCHAR(255) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (package_id) REFERENCES packages(id)
);

CREATE TABLE IF NOT EXISTS transactions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    type ENUM('trading_profit', 'ib_commission', 'withdrawal', 'deposit') NOT NULL,
    amount DECIMAL(15,4) NOT NULL,
    description VARCHAR(255),
    status ENUM('pending', 'completed', 'rejected') DEFAULT 'completed',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
);