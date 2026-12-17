# What is New in TechParts POS (v1.7)

Here is a simple summary of all the new features and improvements in this release, written for shop owners and cashiers.

### Highlights in this update:
- Documentation: Updated interface text for "..." (README.md, docs/API_REFERENCE.md, docs/ARCHITECTURE.md, docs/DATABASE_SCHEMA.md and 9 more)
- Cloud Sync: Updated interface text for "text/plain" (cloud-deploy/public/app.js, cloud-deploy/public/index.html, cloud-deploy/server.js, cloud/public/app.js and 3 more)
- Security & Licensing: Updated interface text for "standard", "escpos", "false" (docs/SECURITY_AND_LICENSING.md, public/js/auth.js, src/license.js)
- Build & Release: Updated interface text for "1.7" (installer/TechPartsPOS.iss, package.json, publish.bat, scripts/build-artifacts.js and 5 more)
- Counter UI: Updated interface text for "inv.import_tt", "Off", "Cancel" (public/index.html, public/js/api.js, public/js/i18n.js, public/js/main.js and 6 more)
- Inventory & Import: Updated interface text for "${escHtml(sample)}" (public/js/importer.js, public/js/views/inventory.js, src/inventory.js)
- Thermal Printing: Updated interface text for "thermal-80mm", "escpos", "Connected" (public/js/receipts.js, src/printer.js)
- Repair Counter (POS): Updated ensureCatalogMaps, lookupBarcode, lookupPartById (public/js/views/pos.js)
- Reports & Analytics: Updated getReorderList (src/analytics.js)
- Customer Credit (Utang): Updated getCustomerDetails, settleCustomerCredit, setCustomerCreditLimit (src/credits.js)
- Server & Database: Updated interface text for "no-cache" (src/db.js, src/expenses.js, src/reconcile.js, src/repairs.js and 4 more)
- Quality & Tests: Updated test coverage for backdrop dismissal of the first-run store profile modal resolves null; scanning into pos-search-input while typed search text is present strips trailing burst and scans; cloud handles malformed % cookies, zeros prices on import update, and guards refresh races (tests/analytics-parity.test.js, tests/appearance-tones.test.js, tests/audit-regressions.test.js, tests/barcode-scan.test.js and 25 more)

---

### 1. Simple Spreadsheet Import (Excel & CSV)
Import your phone parts catalog in seconds without having to manually match columns.

* **How it works:**
  - Go to **Inventory** and click **Import**.
  - Choose any Excel (.xlsx) or CSV file. The system automatically detects your column headers (Brand, Model, Part Type, Cost, Prices, Stock, Supplier, Location).
  - Preview the parts on screen to make sure everything looks right, then click **Import**.

* **Flexible Price & Column Mapping:**
  - Works with anything from a **Simple 3-Column Sheet** (Device / Model, Retail Price, Stock Count) to a full catalog sheet with Cost, Wholesale Price, Barcode, Supplier, and Shelf / Bin.
  - Blank Cost, Retail, or Wholesale price cells default to 0, and you can review or swap column assignments directly in the import preview before saving.

* **2 Ready-to-Fill Templates:**
  - Click **Template** on the Inventory screen to choose between the **Simple 3-Column Sheet** and the **Full Store Template** matched to your store profile.

---

### 2. Helpful Tips Across Counter & Screens (Bilingual)
We added friendly explanations across the workstation so you and your staff always know what every button and feature does.

* **Clear Guidance:** Helpful tips next to parts search, customer search, retail vs wholesale price tier pills, claim stubs, returns, and bulk editing.
* **English & Tagalog:** Switch languages anytime with a single click in the top navigation bar. Every hint is written in plain, everyday language.

---

### 3. Bulk Parts Editor
Need to change prices or update multiple parts at the same time?

* **How it works:**
  - In **Inventory**, check the boxes next to the parts you want to change.
  - Use the bulk toolbar at the bottom to adjust prices by a fixed amount or percentage, change storage bins, delete empty items, or archive old parts in one click.

---

### 4. Fast Counter & Thermal Receipt Printing
* **Receipts & Claim Stubs:** Prints clear customer slips on standard 58mm and 80mm thermal receipt printers.
* **Automatic Cash Drawer Kick:** Connected cash drawers open automatically when completing a cash transaction.
* **Print Backup:** If the thermal printer is ever unplugged or out of paper, receipts smoothly fall back to your standard computer print dialog.

---

### 5. 100% Offline with Automatic Daily Backups
* **Zero Internet Required:** Ring up sales, look up inventory, and manage repair jobs completely offline.
* **Automatic Peace of Mind:** Your database automatically backs up locally every day you use the system. You can also export full backups anytime from **Settings > Data**.

---

### 6. Repair Counter Keyboard Shortcuts (For Fast Checkout)
Cashiers can ring up sales and handle repair jobs rapidly using keyboard shortcuts without touching the mouse:

* **Tab Navigation:**
  - `F1`: Switch to Repair Counter (POS) / New Repair
  - `F2`: Switch to Customer Credit ("Utang") Ledger
  - `F3`: Switch to Inventory
  - `F4`: Switch to Warranty & Returns
  - `F8`: Switch to Sales History
  - `F7`: Switch to Audit Log (Manager only)

* **Finding Parts & Customers:**
  - `/`: Jump directly to the parts search and barcode box
  - `Alt + C`: Jump to Customer Name field
  - `Alt + T`: Toggle Retail vs Wholesale price tier
  - `Alt + N`: Add or open Job Note (faults, unlock code, physical condition)
  - `Alt + A`: Add a brand new part to inventory

* **Payment & Checkout:**
  - `Alt + 1`: Select Cash payment (jumps to Tendered Amount)
  - `Alt + 2`: Select GCash payment (jumps to GCash Reference #)
  - `Alt + 3`: Select Customer Credit / Utang (jumps to Downpayment)
  - `Alt + 4`: Select Bank Transfer (jumps to Transfer Reference #)
  - `Alt + E`: Exact Amount (automatically enters the exact total due)
  - `F9`: Complete Sale and Print Receipt (or finalize repair order)

* **Holding Jobs & Stubs:**
  - `Alt + P`: Print Claim Stub before the repair starts
  - `Alt + H`: Hold current job (files a repair ticket and frees the counter for the next customer)
  - `Alt + R`: Resume previously held job
  - `Alt + X`: Clear cart / cancel current order
  - `Escape`: Close any open window or confirmation dialog

---

### How to Update

* **If you already have TechParts POS:**
  1. Open the system and go to **Settings** (gear icon) > **Data**.
  2. Click **Check for updates**.
  3. When the new version appears, click **Update Now**. The system safely updates itself and restarts with all your shop data preserved.

* **If this is a fresh installation:**
  1. Download `TechPartsPOS-Setup-1.7.exe` below.
  2. Run the installer to install TechParts POS as a protected background service.
  3. Launch TechParts POS from the Start Menu or Desktop shortcut.