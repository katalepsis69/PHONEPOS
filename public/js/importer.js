// Inventory import: header alias matching + a minimal .xlsx reader.
// ponytail: hand-rolled ZIP/OOXML reader (regex on machine-generated XML).
// Covers Excel/WPS/LibreOffice/Google-Sheets .xlsx exports. Legacy .xls
// (binary) is out — users get a "save as .xlsx or .csv" hint; dates land as
// serial numbers (no date columns in the inventory schema). Add SheetJS
// only if real .xls support is ever requested.

export const IMPORT_COLUMNS = ['brand', 'model_name', 'part_type', 'sku_barcode', 'cost_price',
  'price_retail', 'price_technician', 'stock_quantity', 'min_stock_alert', 'supplier', 'location'];

// Canonical names and plain-English labels map identically so old and new
// spreadsheets both import without friction.
const HEADER_ALIASES = {
  brand: ['brand', 'manufacturer', 'make', 'brandname', 'providerbrand', 'providerorbrand'],
  model_name: ['modelname', 'model', 'partname', 'name', 'productname', 'description', 'devicemodel', 'deviceormodel', 'devicemodels', 'item', 'items', 'part', 'parts', 'product', 'device', 'devices', 'models', 'title'],
  part_type: ['parttype', 'type', 'category', 'partcategory', 'componenttype', 'categorytype', 'categoryortype'],
  sku_barcode: ['skubarcode', 'sku', 'barcode', 'code', 'upc', 'ean', 'productcode', 'servicecode'],
  cost_price: ['costprice', 'cost', 'unitcost', 'purchaseprice', 'buyprice', 'capital', 'capitalprice', 'puhunan'],
  price_retail: ['priceretail', 'retail', 'retailprice', 'retailpric', 'price', 'sellingprice', 'sellprice', 'srp', 'unitprice', 'amount'],
  price_technician: ['pricetechnician', 'technician', 'technicianprice', 'techprice', 'wholesale', 'wholesaleprice'],
  stock_quantity: ['stockquantity', 'stock', 'stocks', 'qty', 'quantity', 'stockqty', 'stockcount', 'stockcounts', 'stocktoadd', 'restockqty', 'onhand', 'stockonhand', 'qtyonhand', 'count', 'pcs', 'available', 'balance', 'qtyavailable', 'inventory'],
  min_stock_alert: ['minstockalert', 'minstock', 'lowstockalert', 'lowalert', 'reorderpoint', 'minimumstock', 'alertstock', 'stockalert', 'minalert'],
  supplier: ['supplier', 'vendor', 'distributor'],
  location: ['location', 'bin', 'shelf', 'rack', 'storagelocation', 'shelfbin', 'shelforbin', 'bencharea', 'benchorarea'],
};

const OPTIONAL_HEADER_ALIASES = {
  item_name: ['itemname', 'producttitle', 'itemtitle', 'servicename'],
  category: ['category', 'cat', 'subcategory', 'department'],
  uom: ['uom', 'unitofmeasure', 'unit'],
  allow_fractional: ['allowfractional', 'fractional', 'decimal', 'decimalqty', 'sellbyweightordecimal', 'sellbyweightdecimal'],
  track_serial: ['trackserial', 'serial', 'serialrequired', 'imei', 'requiresserialno', 'requiresserialnumber'],
  profile: ['profile', 'storeprofile', 'lane', 'businesstype', 'shoptype', 'shopprofile'],
};

export function normalizeHeader(h) {
  return String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokenizeHeader(h) {
  return String(h ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const FUZZY_HEADER_RULES = [
  ['cost_price', (toks) => toks.some(t => ['cost', 'capital', 'puhunan', 'buy', 'purchase', 'landed'].includes(t))
    && !toks.some(t => ['wholesale', 'retail', 'sell', 'selling'].includes(t))],
  ['price_technician', (toks) => toks.some(t => ['wholesale', 'technician', 'tech', 'reseller', 'dealer', 'b2b'].includes(t))],
  ['price_retail', (toks) => toks.some(t => ['retail', 'srp', 'selling', 'sell', 'presyo', 'price', 'amount', 'rate'].includes(t))],
  ['min_stock_alert', (toks) => toks.some(t => ['alert', 'reorder', 'threshold', 'minimum'].includes(t))
    || (toks.includes('min') && toks.some(t => ['stock', 'stocks', 'qty', 'quantity', 'level'].includes(t)))],
  ['stock_quantity', (toks) => toks.some(t => ['stock', 'stocks', 'qty', 'quantity', 'onhand', 'oh', 'count', 'pcs', 'pieces', 'bilang', 'available', 'inventory', 'balance', 'restock'].includes(t))
    && !toks.some(t => ['alert', 'min', 'minimum', 'reorder'].includes(t))],
  ['sku_barcode', (toks) => toks.some(t => ['sku', 'barcode', 'upc', 'ean', 'code'].includes(t))],
  ['brand', (toks) => toks.some(t => ['brand', 'manufacturer', 'maker', 'make', 'mfg'].includes(t))],
  ['part_type', (toks) => toks.some(t => ['category', 'cat', 'subcategory', 'department', 'dept', 'type'].includes(t))],
  ['supplier', (toks) => toks.some(t => ['supplier', 'vendor', 'distributor'].includes(t))],
  ['location', (toks) => toks.some(t => ['location', 'loc', 'bin', 'shelf', 'rack', 'aisle', 'drawer', 'warehouse', 'slot', 'area'].includes(t))],
  ['uom', (toks) => toks.some(t => ['uom', 'unit'].includes(t))],
  ['allow_fractional', (toks) => toks.some(t => ['fractional', 'decimal', 'weight'].includes(t))],
  ['track_serial', (toks) => toks.some(t => ['serial', 'imei'].includes(t))],
  ['profile', (toks) => toks.some(t => ['profile', 'lane', 'businesstype', 'shoptype'].includes(t))],
  ['model_name', (toks) => toks.some(t => ['model', 'part', 'item', 'product', 'device', 'description', 'desc', 'particular', 'merchandise', 'service', 'name', 'title'].includes(t))]
];

// headerRow (raw header strings) → { column: headerIndex | -1 }
// Priority: saved custom header mapping -> exact alias match -> keyword token match.
export function matchHeaders(headerRow, savedHeaderMap = null) {
  const map = {};
  for (const col of Object.keys(HEADER_ALIASES)) map[col] = -1;
  const claimedCols = new Set();
  const assign = (col, i) => {
    map[col] = i;
    claimedCols.add(i);
  };

  // Pass 0: user-saved custom header mappings (exact normalized header string)
  if (savedHeaderMap && typeof savedHeaderMap === 'object') {
    headerRow.forEach((h, i) => {
      const n = normalizeHeader(h);
      if (!n || claimedCols.has(i)) return;
      const col = savedHeaderMap[n];
      if (!col || typeof col !== 'string') return;
      if ((Object.prototype.hasOwnProperty.call(HEADER_ALIASES, col) && map[col] === -1)
        || (Object.prototype.hasOwnProperty.call(OPTIONAL_HEADER_ALIASES, col) && map[col] == null)) {
        assign(col, i);
      }
    });
  }

  // Pass 1: exact normalized alias match
  headerRow.forEach((h, i) => {
    const n = normalizeHeader(h);
    if (!n || claimedCols.has(i)) return;
    for (const [col, aliases] of Object.entries(HEADER_ALIASES)) {
      if (map[col] === -1 && aliases.includes(n)) { assign(col, i); return; }
    }
    for (const [col, aliases] of Object.entries(OPTIONAL_HEADER_ALIASES)) {
      if (map[col] == null && aliases.includes(n)) { assign(col, i); return; }
    }
  });

  // Pass 2: keyword token fallback for arbitrary user-phrased headers
  headerRow.forEach((h, i) => {
    if (claimedCols.has(i)) return;
    const toks = tokenizeHeader(h);
    if (!toks.length) return;
    for (const [col, matcher] of FUZZY_HEADER_RULES) {
      const unassigned = Object.prototype.hasOwnProperty.call(HEADER_ALIASES, col)
        ? map[col] === -1
        : map[col] == null;
      if (unassigned && matcher(toks)) {
        assign(col, i);
        return;
      }
    }
  });

  return map;
}

const NUMERIC_CELL_RE = /^(?:₱|PHP|USD|EUR|\$|€)?\s*-?\d+(?:[.,]\d{1,3})*(?:[.,]\d{1,2})?\s*$/i;

function rowLooksLikeData(row) {
  if (!Array.isArray(row) || row.length < 2) return false;
  const cells = row.map(c => String(c ?? '').trim()).filter(Boolean);
  if (cells.length < 2) return false;
  return cells.some(c => NUMERIC_CELL_RE.test(c) && /\d/.test(c));
}

function parseSingleColLine(raw) {
  const s = String(raw || '').trim();
  if (!s || /^z+$/i.test(s)) return null;
  let m;
  if ((m = s.match(/^(.*?)\s+(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*$/))) {
    return [m[1].replace(/\s*-+\s*$/, '').trim(), String(Number(m[2]) + Number(m[3])), '0'];
  }
  if ((m = s.match(/^(.*?)\s+\d+(?:\.\d+)?\s*[\/-]\s*(\d+(?:\.\d+)?)\s*$/))) {
    return [m[1].replace(/\s*-+\s*$/, '').trim(), String(Number(m[2])), '0'];
  }
  if ((m = s.match(/^(.*?)\s+(\d+(?:\.\d+)?)\s+(oled|ca|jk|benjie|huawe.*)$/i))) {
    return [`${m[1]} ${m[3]}`.replace(/\s*-+\s*/g, ' ').trim(), String(Number(m[2])), '0'];
  }
  if ((m = s.match(/^(.*?)\s+(\d+(?:\.\d+)?)$/))) {
    return [m[1].replace(/\s*-+\s*$/, '').trim(), String(Number(m[2])), '0'];
  }
  if ((m = s.match(/^(.*?\D)(\d{2,5})$/))) {
    return [m[1].replace(/\s*-+\s*$/, '').trim(), String(Number(m[2])), '0'];
  }
  return [s, '0', '0'];
}

// Auto-adapts arbitrary user Excel/CSV layouts (single-col inline prices,
// headerless sheets, custom/foreign headers) into { rows, header, auto, hasHeader, singleColNormalized }.
export function smartDetectSheet(rawRows, savedHeaderMap = null) {
  let rows = Array.isArray(rawRows) ? rawRows.slice() : [];
  if (!rows.length) return { rows, header: [], auto: matchHeaders([], savedHeaderMap), hasHeader: true, singleColNormalized: false };

  // 1-column price-list detection (e.g. "bat 12 mini bat foxcon 380")
  const nonEmptyColCounts = rows.map(r => r.filter(v => String(v ?? '').trim() !== '').length);
  const maxCols = Math.max(...rows.map(r => r.length), 1);
  if (Math.max(...nonEmptyColCounts, 0) === 1 && maxCols === 1) {
    const firstVal = String(rows[0]?.[0] ?? '').trim();
    const firstHeader = matchHeaders([firstVal], savedHeaderMap);
    const startIdx = firstHeader.model_name !== -1 ? 1 : 0;
    const priceHits = rows.slice(startIdx).filter(r => /\d{2,}/.test(String(r[0] ?? ''))).length;
    if (rows.length - startIdx > 0 && priceHits / Math.max(rows.length - startIdx, 1) >= 0.4) {
      const converted = [['Device / Model', 'Retail Price', 'Stock Count']];
      for (const r of rows.slice(startIdx)) {
        const parsed = parseSingleColLine(r[0]);
        if (parsed && parsed[0]) converted.push(parsed);
      }
      if (converted.length > 1) {
        return {
          rows: converted,
          header: converted[0],
          auto: matchHeaders(converted[0], savedHeaderMap),
          hasHeader: true,
          singleColNormalized: true
        };
      }
    }
  }

  let hasHeader = true;
  let header = Array.from(rows[0], h => String(h ?? '').trim());
  let auto = matchHeaders(header, savedHeaderMap);

  const hasAnyHeaderMatch = m => Object.values(m).some(v => v != null && v !== -1);
  // Skip leading title/banner rows if an actual header sits within the first 10 rows.
  if (auto.model_name === -1 && (auto.item_name == null || auto.item_name === -1) && rows.length > 1) {
    const scanLimit = Math.min(rows.length, 10);
    for (let i = 1; i < scanLimit; i++) {
      const candidate = Array.from(rows[i], h => String(h ?? '').trim());
      const candMap = matchHeaders(candidate, savedHeaderMap);
      if (candMap.model_name !== -1 || (candMap.item_name != null && candMap.item_name !== -1)) {
        rows = rows.slice(i);
        header = candidate;
        auto = candMap;
        break;
      }
    }
  }

  // If row 0 contains numbers/prices and had zero recognized headers, treat it as headerless data.
  if (!hasAnyHeaderMatch(auto) && rowLooksLikeData(rows[0])) {
    hasHeader = false;
  }

  // Content-based fallback for any remaining unmapped key columns.
  const dataRows = (hasHeader ? rows.slice(1) : rows).slice(0, 25);
  const colCount = Math.max(header.length, ...rows.slice(0, 10).map(r => r.length));
  const usedCols = new Set(Object.values(auto).filter(v => v != null && v !== -1));

  if (dataRows.length > 0 && colCount > 0) {
    const stats = [];
    for (let c = 0; c < colCount; c++) {
      if (usedCols.has(c)) continue;
      const vals = dataRows.map(r => String(r[c] ?? '').trim()).filter(Boolean);
      if (!vals.length) continue;
      const numVals = vals.map(v => {
        const cleaned = v.replace(/^(?:₱|PHP|USD|EUR|\$|€)\s*/i, '').replace(/,/g, '').trim();
        return /^\d+(?:\.\d+)?$/.test(cleaned) ? Number(cleaned) : NaN;
      });
      const numRatio = numVals.filter(Number.isFinite).length / vals.length;
      const intRatio = numVals.filter(n => Number.isInteger(n)).length / vals.length;
      const avgLen = vals.reduce((a, v) => a + v.length, 0) / vals.length;
      const maxNum = Math.max(0, ...numVals.filter(Number.isFinite));
      const codeLike = vals.filter(v => /^[A-Z0-9-]{4,}$/i.test(v) && !/^\d{1,4}$/.test(v)).length / vals.length;
      stats.push({ c, vals, numRatio, intRatio, avgLen, maxNum, codeLike });
    }

    // 1. Item / Model: longest descriptive non-numeric text column
    if (auto.model_name === -1 && (auto.item_name == null || auto.item_name === -1)) {
      const textCol = stats
        .filter(s => s.numRatio < 0.5)
        .sort((a, b) => b.avgLen - a.avgLen)[0];
      if (textCol) {
        auto.model_name = textCol.c;
        usedCols.add(textCol.c);
      }
    }

    // 2. Price & Stock among remaining numeric columns
    const numCols = stats.filter(s => !usedCols.has(s.c) && s.numRatio >= 0.7);
    if (numCols.length >= 2 && auto.price_retail === -1 && auto.stock_quantity === -1) {
      // Larger typical values -> price, smaller integers -> stock
      numCols.sort((a, b) => b.maxNum - a.maxNum);
      auto.price_retail = numCols[0].c;
      usedCols.add(numCols[0].c);
      const qtyCandidate = numCols.slice(1).find(s => s.intRatio >= 0.8);
      if (qtyCandidate) {
        auto.stock_quantity = qtyCandidate.c;
        usedCols.add(qtyCandidate.c);
      }
    } else if (numCols.length === 1) {
      const only = numCols[0];
      if (auto.price_retail === -1 && (!only.intRatio || only.maxNum >= 25)) {
        auto.price_retail = only.c;
        usedCols.add(only.c);
      } else if (auto.stock_quantity === -1) {
        auto.stock_quantity = only.c;
        usedCols.add(only.c);
      }
    }

    // 3. Barcode / SKU code column if still unmapped
    if (auto.sku_barcode === -1) {
      const skuCol = stats.find(s => !usedCols.has(s.c) && s.codeLike >= 0.75);
      if (skuCol) {
        auto.sku_barcode = skuCol.c;
        usedCols.add(skuCol.c);
      }
    }
  }

  return { rows, header, auto, hasHeader, singleColNormalized: false };
}

// ponytail: accept explicit PH/US and decimal-comma formats; never strip arbitrary text.
export function parseMoney(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return '';
  let s = raw.replace(/^(?:₱|PHP|USD|EUR|\$|€)\s*/i, '').trim();
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(s) || !Number.isFinite(Number(s))) {
    throw new Error(`Invalid price: ${raw}. Use a non-negative amount with at most two decimal places.`);
  }
  return Number(s);
}

export function parseSku(v) {
  const s = String(v ?? '').trim();
  if (/^\d+(\.\d+)?e[+-]?\d+$/i.test(s)) {
    throw new Error('Scientific-notation barcode: supply the original full code as Text in Excel. Lost digits cannot be recovered.');
  }
  return s;
}

const unescapeXml = s => String(s)
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

const colIndex = ref => [...ref].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EX = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EX = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function buildHuff(lengths) {
  const counts = new Uint16Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) counts[lengths[i]]++;
  const offs = new Uint16Array(16);
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + counts[len];
  const symbols = new Uint16Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len) symbols[offs[len]++] = sym;
  }
  return { counts, symbols };
}

const MAX_INFLATE_BYTES = 32 * 1024 * 1024;

// Pure-JS RFC 1951 raw DEFLATE decoder for Edge 92 (Chromium < 103 lacks deflate-raw).
function inflateRawJs(src) {
  let pos = 0, bitBuf = 0, bitCnt = 0;
  let out = new Uint8Array(Math.max(256, src.length * 4));
  let outLen = 0;

  const ensure = n => {
    if (outLen + n > MAX_INFLATE_BYTES) throw new Error('Spreadsheet entry is too large to import');
    if (outLen + n <= out.length) return;
    let nextCap = out.length * 2;
    while (nextCap < outLen + n) nextCap *= 2;
    const grown = new Uint8Array(Math.min(nextCap, MAX_INFLATE_BYTES));
    grown.set(out.subarray(0, outLen));
    out = grown;
  };
  const readBits = n => {
    while (bitCnt < n) {
      if (pos >= src.length) throw new Error('Truncated .xlsx stream');
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  };
  const decodeHuff = h => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBits(1);
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('Invalid DEFLATE Huffman code');
  };

  let fixedLit = null, fixedDist = null;
  let bfinal = 0;
  do {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0; bitCnt = 0;
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen || pos + len > src.length) throw new Error('Corrupt stored block in .xlsx');
      ensure(len);
      out.set(src.subarray(pos, pos + len), outLen);
      outLen += len;
      pos += len;
      continue;
    }
    if (btype === 3) throw new Error('Invalid DEFLATE block in .xlsx');

    let litH, distH;
    if (btype === 1) {
      if (!fixedLit) {
        const ll = new Uint8Array(288);
        ll.fill(8, 0, 144); ll.fill(9, 144, 256); ll.fill(7, 256, 280); ll.fill(8, 280, 288);
        fixedLit = buildHuff(ll);
        fixedDist = buildHuff(new Uint8Array(32).fill(5));
      }
      litH = fixedLit;
      distH = fixedDist;
    } else {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
      const clH = buildHuff(clLens);
      const lens = new Uint8Array(hlit + hdist);
      for (let i = 0; i < lens.length;) {
        const sym = decodeHuff(clH);
        if (sym < 16) {
          lens[i++] = sym;
        } else {
          const rep = sym === 16 ? 3 + readBits(2) : (sym === 17 ? 3 + readBits(3) : 11 + readBits(7));
          const val = sym === 16 ? lens[i - 1] : 0;
          for (let r = 0; r < rep && i < lens.length; r++) lens[i++] = val;
        }
      }
      litH = buildHuff(lens.subarray(0, hlit));
      distH = buildHuff(lens.subarray(hlit));
    }

    for (;;) {
      const sym = decodeHuff(litH);
      if (sym < 256) {
        ensure(1);
        out[outLen++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const len = LEN_BASE[sym - 257] + readBits(LEN_EX[sym - 257]);
        const dSym = decodeHuff(distH);
        const dist = DIST_BASE[dSym] + readBits(DIST_EX[dSym]);
        if (dist <= 0 || dist > outLen) throw new Error('Corrupted compressed .xlsx stream');
        ensure(len);
        for (let k = 0; k < len; k++) {
          out[outLen] = out[outLen - dist];
          outLen++;
        }
      }
    }
  } while (!bfinal);
  return out.subarray(0, outLen);
}

async function inflateRaw(comp) {
  if (typeof DecompressionStream === 'function') {
    try {
      const piped = new Response(comp).body.pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(piped).arrayBuffer());
    } catch (_) {}
  }
  return inflateRawJs(comp);
}

async function readZipEntries(bytes, filterFn = null) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a readable .xlsx file — save it as .xlsx or .csv');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (off + 46 > bytes.length) throw new Error('Corrupted .xlsx archive');
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const nextOff = off + 46 + nameLen + extraLen + commentLen;
    if (nextOff > bytes.length) throw new Error('Corrupted .xlsx archive');
    const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    off = nextOff;
    if (filterFn && !filterFn(name)) continue;
    if (lho + 30 > bytes.length) throw new Error('Corrupted .xlsx archive');
    const lNameLen = dv.getUint16(lho + 26, true);
    const lExtraLen = dv.getUint16(lho + 28, true);
    const start = lho + 30 + lNameLen + lExtraLen;
    if (start + csize > bytes.length) throw new Error('Corrupted .xlsx archive');
    if (method !== 0 && method !== 8) throw new Error('Unsupported compression in .xlsx archive');
    const comp = bytes.subarray(start, start + csize);
    entries.push({ name, data: method === 0 ? comp : await inflateRaw(comp) });
  }
  return entries;
}

// .xlsx buffer → rows of string cells (numbers keep their literal text, so
// a numeric barcode like 6941234567890 arrives un-mangled).
export async function parseXlsx(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const decoder = new TextDecoder();
  const xml = {};
  const xmlLower = {};
  const wantXml = n => {
    const l = n.toLowerCase();
    return l === 'xl/workbook.xml' || l === 'xl/_rels/workbook.xml.rels' || l === 'xl/sharedstrings.xml' || /^xl\/worksheets\/[^/]+\.xml$/.test(l) || /^xl\/sheet\d+\.xml$/.test(l);
  };
  for (const { name, data } of await readZipEntries(bytes, wantXml)) {
    const decoded = decoder.decode(data);
    xml[name] = decoded;
    xmlLower[name.toLowerCase()] = decoded;
  }
  const getXml = p => xml[p] || xmlLower[String(p || '').toLowerCase()] || '';

  // First sheet, resolved through workbook rels — internal sheet file
  // numbering does not follow tab order in every producer.
  const wb = getXml('xl/workbook.xml');
  const rels = getXml('xl/_rels/workbook.xml.rels');
  const rid = /r:id="([^"]+)"/.exec(/<(?:[a-z0-9]+:)?sheet\b[^>]*>/i.exec(wb)?.[0] || '')?.[1];
  const relationship = [...rels.matchAll(/<(?:[a-z0-9]+:)?Relationship\b[^>]*>/g)]
    .find(m => /\bId="([^"]+)"/.exec(m[0])?.[1] === rid)?.[0];
  const target = relationship && /\bTarget="([^"]+)"/.exec(relationship)?.[1];
  const targetPath = target ? `xl/${target.replace(/^\/?(xl\/)?/, '')}` : '';
  if (targetPath && !getXml(targetPath)) {
    for (const { name, data } of await readZipEntries(bytes, n => n.toLowerCase() === targetPath.toLowerCase())) {
      const decoded = decoder.decode(data);
      xml[name] = decoded;
      xmlLower[name.toLowerCase()] = decoded;
    }
  }
  const sheetXml = targetPath ? getXml(targetPath) : getXml('xl/worksheets/sheet1.xml');
  if (!sheetXml) throw new Error('No worksheet found inside the .xlsx file');

  const shared = [];
  for (const m of getXml('xl/sharedStrings.xml').matchAll(/<(?:[a-z0-9]+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9]+:)?si>)/g)) {
    const cleanSi = m[1] ? m[1].replace(/<(?:[a-z0-9]+:)?rPh\b[\s\S]*?<\/(?:[a-z0-9]+:)?rPh>/g, '') : '';
    shared.push(cleanSi ? [...cleanSi.matchAll(/<(?:[a-z0-9]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?t>/g)].map(t => unescapeXml(t[1])).join('') : '');
  }

  const rows = [];
  for (const m of sheetXml.matchAll(/<(?:[a-z0-9]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?row>/g)) {
    const row = [];
    for (const c of m[1].matchAll(/<(?:[a-z0-9]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9]+:)?c>)/g)) {
      const attrs = c[1];
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const col = ref ? colIndex(ref) : row.length;
      const t = /\bt="([^"]+)"/.exec(attrs)?.[1];
      const inner = c[2] || '';
      let v;
      if (t === 'inlineStr') {
        v = [...inner.matchAll(/<(?:[a-z0-9]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?t>/g)].map(x => unescapeXml(x[1])).join('');
      } else if (t === 's') {
        v = shared[Number(/<(?:[a-z0-9]+:)?v[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?v>/.exec(inner)?.[1] ?? -1)] ?? '';
      } else {
        v = unescapeXml(/<(?:[a-z0-9]+:)?v[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?v>/.exec(inner)?.[1] ?? '');
      }
      row[col] = v;
    }
    rows.push(row);
  }
  // Drop blank rows so rows[0] is the header wherever the sheet starts.
  return rows.filter(r => r.some(v => v != null && v !== ''));
}
