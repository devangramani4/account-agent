CREATE TABLE IF NOT EXISTS bills (
  id INT AUTO_INCREMENT PRIMARY KEY,
  type ENUM('purchase','sales') NOT NULL,
  party_name VARCHAR(200),
  party_gstin VARCHAR(15),
  invoice_no VARCHAR(60) NOT NULL,
  invoice_date DATE,
  place_of_supply VARCHAR(60),
  taxable_value DECIMAL(14,2) DEFAULT 0,
  cgst DECIMAL(14,2) DEFAULT 0,
  sgst DECIMAL(14,2) DEFAULT 0,
  igst DECIMAL(14,2) DEFAULT 0,
  cess DECIMAL(14,2) DEFAULT 0,
  total DECIMAL(14,2) DEFAULT 0,
  paid_amount DECIMAL(14,2) DEFAULT 0,
  status ENUM('unpaid','paid') NOT NULL DEFAULT 'unpaid',
  paid_on DATE NULL,
  paid_ref VARCHAR(120),
  file VARCHAR(120),
  flags TEXT,
  raw JSON,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_bill (type, party_gstin, invoice_no),
  INDEX (type, status),
  INDEX (invoice_date)
);

CREATE TABLE IF NOT EXISTS bill_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  bill_id INT NOT NULL,
  description VARCHAR(255),
  hsn VARCHAR(12),
  qty DECIMAL(12,3),
  rate DECIMAL(14,2),
  taxable DECIMAL(14,2) DEFAULT 0,
  gst_rate DECIMAL(5,2) DEFAULT 0,
  INDEX (bill_id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  txn_date DATE NOT NULL,
  narration VARCHAR(500),
  ref VARCHAR(120),
  debit DECIMAL(14,2) DEFAULT 0,
  credit DECIMAL(14,2) DEFAULT 0,
  bill_id INT NULL,
  match_status ENUM('unmatched','review','matched') NOT NULL DEFAULT 'unmatched',
  suggestions VARCHAR(100),
  uniq CHAR(40) NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX (match_status)
);
