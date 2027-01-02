const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { getStationSensorFlags } = require('./name_sv');

function isSupportedPdfImageBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 100) return false;
    const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    return isJpeg || isPng;
}

// =======================================================
// ฟังก์ชันช่วยโหลดรูปภาพผ่าน URL ด้วย Native Node.js
// =======================================================
const fetchImageFromUrl = (url, redirectDepth = 0) => {
    return new Promise((resolve) => {
        if (!url || typeof url !== 'string' || redirectDepth > 5) return resolve(null);
        let client;
        try {
            client = url.startsWith('https') ? https : http;
        } catch (_) {
            return resolve(null);
        }
        const req = client.get(url, { timeout: 10000, headers: { Accept: 'image/jpeg,image/png' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                let redirUrl = res.headers.location;
                if (!redirUrl.startsWith('http')) redirUrl = new URL(redirUrl, url).href;
                res.resume();
                resolve(fetchImageFromUrl(redirUrl, redirectDepth + 1));
            } else if (res.statusCode === 200) {
                const data = [];
                res.on('data', chunk => data.push(chunk));
                res.on('end', () => {
                    const buf = Buffer.concat(data);
                    resolve(isSupportedPdfImageBuffer(buf) ? buf : null);
                });
            } else {
                res.resume();
                resolve(null);
            }
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
};

// =======================================================
// โครงสร้างตารางประวัติครุภัณฑ์ 12 หมวดมาตรฐาน
// =======================================================
const STANDARD_12_EQUIPMENT_ROWS = [
    { no: '1', name: 'RTU', isHeader: true },
    { no: '', name: '1.1 CPU', rtuSubModules: ['cpu'], keywords: ['cpu'], excludeKeywords: ['ai', 'di', 'do', 'i/o', 'mux', 'gprs', 'power'] },
    { no: '', name: '1.2 AI/Mux/IO', rtuSubModules: ['ai', 'io'], keywords: ['rtu ai', 'rtu i/o', 'mux', 'analog', 'i/o'], wordKeywords: ['ai', 'io'] },
    { no: '', name: '1.3 DI/DO', rtuSubModules: ['di', 'do'], keywords: ['rtu di', 'rtu do', 'digital'], wordKeywords: ['di', 'do'] },
    { no: '', name: '1.4 (1) GPRS Module', rtuSubModules: ['gprs'], keywords: ['rtu gprs', 'gprs module', '4g module'], slotIndex: 0 },
    { no: '', name: '1.4 (2) GPRS Module', rtuSubModules: ['gprs'], keywords: ['rtu gprs', 'gprs module', '4g module'], slotIndex: 1 },
    { no: '', name: '1.5 Power Module', rtuSubModules: ['power'], keywords: ['rtu power', 'power module', 'psu'] },
    { no: '', name: '1.6 Display', rtuSubModules: ['display'], keywords: ['display', 'lcd', 'monitor', 'จอแสดงผล'] },
    { no: '2', name: 'Edge / GPRS Modem', isHeader: true },
    { no: '', name: '2.1 เครื่องที่ 1', keywords: ['edge/gprs', 'modem', 'router', 'โมเด็ม'], excludeKeywords: ['rtu gprs'], slotIndex: 0 },
    { no: '', name: '2.2 เครื่องที่ 2', keywords: ['edge/gprs', 'modem', 'router', 'โมเด็ม'], excludeKeywords: ['rtu gprs'], slotIndex: 1 },
    { no: '3', name: 'Data Logger', isHeader: true },
    { no: '', name: '3.1 เครื่องที่ 1', keywords: ['logger', 'data logger', 'บันทึกข้อมูล'], slotIndex: 0 },
    { no: '', name: '3.2 เครื่องที่ 2', keywords: ['logger', 'data logger', 'บันทึกข้อมูล'], slotIndex: 1 },
    { no: '4', name: 'Power Supply / Solar Charger', isHeader: true },
    { no: '', name: '4.1 เครื่องที่ 1', keywords: ['powersupply', 'power supply', 'solar', 'charger', 'โซลาร์', 'แหล่งจ่ายไฟ'], excludeKeywords: ['rtu power', 'power module'], slotIndex: 0 },
    { no: '', name: '4.2 เครื่องที่ 2', keywords: ['powersupply', 'power supply', 'solar', 'charger', 'โซลาร์', 'แหล่งจ่ายไฟ'], excludeKeywords: ['rtu power', 'power module'], slotIndex: 1 },
    { no: '5', name: 'กล้อง CCTV', isHeader: true },
    { no: '', name: '5.1 เครื่องที่ 1', keywords: ['cctv', 'กล้อง', 'camera'], slotIndex: 0 },
    { no: '', name: '5.2 เครื่องที่ 2', keywords: ['cctv', 'กล้อง', 'camera'], slotIndex: 1 },
    { no: '', name: '5.3 เครื่องที่ 3', keywords: ['cctv', 'กล้อง', 'camera'], slotIndex: 2 },
    { no: '6', name: 'เครื่องวัดระดับน้ำ', isHeader: true },
    { no: '', name: '6.1 เครื่องที่ 1', keywords: ['เครื่องวัดระดับน้ำ', 'water level', 'radar', 'bubble', 'float', 'pressure', 'ultrasonic'], excludeKeywords: ['เสาวัด', 'แผ่นวัด'], slotIndex: 0 },
    { no: '', name: '6.2 เครื่องที่ 2', keywords: ['เครื่องวัดระดับน้ำ', 'water level', 'radar', 'bubble', 'float', 'pressure', 'ultrasonic'], excludeKeywords: ['เสาวัด', 'แผ่นวัด'], slotIndex: 1 },
    { no: '', name: '6.3 เครื่องที่ 3', keywords: ['เครื่องวัดระดับน้ำ', 'water level', 'radar', 'bubble', 'float', 'pressure', 'ultrasonic'], excludeKeywords: ['เสาวัด', 'แผ่นวัด'], slotIndex: 2 },
    { no: '7', name: 'เครื่องวัดปริมาณฝน', keywords: ['น้ำฝน', 'ปริมาณฝน', 'rain', 'tipping'] },
    { no: '8', name: 'เครื่องวัดปริมาณน้ำ', keywords: ['ปริมาณน้ำ', 'flow', 'discharge', 'adcp', 'velocity'], excludeKeywords: ['น้ำฝน'] },
    { no: '9', name: 'เครื่องวัดคุณภาพน้ำ', keywords: ['คุณภาพน้ำ', 'water quality', 'wq', 'ph', 'do sensor', 'salinity'] },
    { no: '10', name: 'Surge Protection', keywords: ['surge', 'กันฟ้าผ่า', 'arrester'] },
    { no: '11', name: 'เครื่องวัดระยะยกบาน', isHeader: true },
    { no: '', name: '11.1 เครื่องที่ 1', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 0 },
    { no: '', name: '11.2 เครื่องที่ 2', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 1 },
    { no: '', name: '11.3 เครื่องที่ 3', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 2 },
    { no: '', name: '11.4 เครื่องที่ 4', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 3 },
    { no: '', name: '11.5 เครื่องที่ 5', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 4 },
    { no: '', name: '11.6 เครื่องที่ 6', keywords: ['ระยะยกบาน', 'gate', 'บานประตู'], slotIndex: 5 },
    { no: '12', name: 'แบตเตอรี่', isHeader: true },
    { no: '', name: '12.1 แบตเตอรี่ ก้อนที่ 1', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 0 },
    { no: '', name: '12.2 แบตเตอรี่ ก้อนที่ 2', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 1 },
    { no: '', name: '12.3 แบตเตอรี่ ก้อนที่ 3', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 2 },
    { no: '', name: '12.4 แบตเตอรี่ ก้อนที่ 4', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 3 },
    { no: '', name: '12.5 แบตเตอรี่ ก้อนที่ 5', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 4 },
    { no: '', name: '12.6 แบตเตอรี่ ก้อนที่ 6', keywords: ['battery', 'แบต', 'แบตเตอรี่'], slotIndex: 5 }
];

function normalizeCode(str) {
    if (!str) return '';
    let s = String(str).trim().split('(')[0].trim().replace(/\s+/g, '').toUpperCase();
    if (/^TG\.\d+$/.test(s)) s = s.replace('.', '');
    return s;
}

function parsePeriodNum(periodStr) {
    if (!periodStr) return '';
    const m = String(periodStr).match(/\d+/);
    return m ? m[0] : '';
}

function normalizeEquipStatus(rawStatus, item = null) {
    const isAdded = Boolean(item && item.is_added_missing === true);
    if (rawStatus === false) return 'ชำรุด';
    if (rawStatus === true) return 'ปกติ';
    const s = String(rawStatus || '').trim();
    const sl = s.toLowerCase();
    if (isAdded) {
        if (sl === 'false' || s === 'ชำรุด' || s === 'ขัดข้อง' || s === 'ใช้งานไม่ได้' || s === 'ไม่ผ่าน' || s === 'ไม่ถูกต้อง' || s === '0') return 'ชำรุด';
        return 'ปกติ';
    }
    if (s === 'หายไป' || s === 'สูญหาย' || s === 'อุปกรณ์ที่หายไป') return 'หายไป';
    if (s === 'แก้ไขข้อมูล' || s === 'แก้ไข ข้อมูล') return 'แก้ไขข้อมูล';
    if (sl === 'false' || s === 'ขัดข้อง' || s === 'ชำรุด' || s === 'ใช้งานไม่ได้' || s === 'ไม่ผ่าน' || s === 'ไม่ถูกต้อง' || s === '0') return 'ชำรุด';
    if (sl === 'true' || s === 'ปกติ' || s === 'ใช้งานได้' || s === 'ผ่าน') return 'ปกติ';
    return s || 'ปกติ';
}

function getEquipSavedStatus(it) {
    if (!it) return 'ปกติ';
    if (it.equip_status !== undefined && it.equip_status !== '') return it.equip_status;
    if (it.inspected_status !== undefined && it.inspected_status !== '') return it.inspected_status;
    return 'ปกติ';
}

function getEquipSavedRemark(it) {
    if (!it) return '';
    if (it.equip_remark !== undefined && it.equip_remark !== null && String(it.equip_remark).trim() !== '') return String(it.equip_remark).trim();
    if (it.inspected_remark !== undefined && it.inspected_remark !== null && String(it.inspected_remark).trim() !== '') return String(it.inspected_remark).trim();
    return '';
}

function matchEquipmentToRow(itemsList, rowDef) {
    if (!Array.isArray(itemsList) || (!rowDef.keywords && !rowDef.wordKeywords && !rowDef.rtuSubModules)) return null;
    let matched = itemsList.filter(it => {
        if (!it) return false;
        if (Array.isArray(rowDef.rtuSubModules) && classifyEquipmentGroup(it) === 'rtu') {
            if (rowDef.rtuSubModules.includes(classifyRtuSubModule(it))) return true;
        }
        const cat = String(it.category || '').toLowerCase();
        const text = `${it.category || ''} ${it.location_point || ''} ${it.model || ''} ${it.brand || ''}`.toLowerCase();
        if (Array.isArray(rowDef.excludeKeywords) && rowDef.excludeKeywords.some(ex => cat.includes(ex.toLowerCase()))) {
            return false;
        }
        const hitSub = Array.isArray(rowDef.keywords) && rowDef.keywords.some(kw => text.includes(kw.toLowerCase()));
        const hitWord = Array.isArray(rowDef.wordKeywords) && rowDef.wordKeywords.some(kw => {
            const re = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
            return re.test(cat);
        });
        return hitSub || hitWord;
    });
    if (matched.length === 0) return null;

    // คัดเฉพาะชุดอุปกรณ์ที่ติดตั้งล่าสุดในกลุ่มรายการนี้ (อ้างอิงวันติดตั้งล่าสุดระดับวัน เพื่อคงชุดคู่ที่ติดตั้งวันเดียวกันไว้ครบ)
    let maxDayTs = -1;
    matched.forEach(it => {
        const dTs = parseInstallDateMs(it.install_date);
        if (dTs > maxDayTs) maxDayTs = dTs;
    });
    if (maxDayTs > 0) {
        matched = matched.filter(it => parseInstallDateMs(it.install_date) === maxDayTs);
    }

    // เรียงจากวันเวลาติดตั้งล่าสุดก่อน (รองรับกรณีเพิ่ม/เปลี่ยนรายการวันเดียวกันแต่คนละเวลา)
    matched.sort((a, b) => {
        const dtDiff = parseInstallDateTimeMs(b.install_date) - parseInstallDateTimeMs(a.install_date);
        if (dtDiff !== 0) return dtDiff;
        const score = (x) => {
            const s = String(getEquipSavedStatus(x) || '').trim();
            if (['ปกติ', 'ใช้งานได้', 'ขัดข้อง', 'ชำรุด', 'ใช้งานไม่ได้', 'แก้ไขข้อมูล', 'หายไป'].includes(s)) return 0;
            return 1;
        };
        return score(a) - score(b);
    });
    const idx = rowDef.slotIndex !== undefined ? rowDef.slotIndex : 0;
    return matched[idx] || null;
}

function isBrokenValue(val) {
    if (val === false) return true;
    if (val === true || val === null || val === undefined) return false;
    const v = String(val).trim().toLowerCase();
    // รองรับค่าสถานะชำรุด/ไม่ผ่าน และค่าประวัติเดิมใน DB ("o") เพื่อไม่ให้ข้อมูลเก่าผิดเพี้ยน
    return v === 'false' || v === 'o' || v === 'ชำรุด' || v === 'ขัดข้อง' || v === '0' || v === 'ไม่ผ่าน' || v === 'ไม่ถูกต้อง' || v === 'ใช้งานไม่ได้' || v === 'หายไป' || v === 'สูญหาย';
}

// แปลงวันที่ติดตั้ง (install_date) เป็น timestamp ระดับวันที่ (ms) รองรับทั้ง พ.ศ. และ ค.ศ.
// เปรียบเทียบระดับวัน (YYYY-MM-DD) เพื่อไม่ให้อุปกรณ์คู่ที่ติดตั้งวันเดียวกันแต่ต่างเวลาถูกตัดออกจากกัน
function parseInstallDateMs(dateVal) {
    if (!dateVal) return -1;
    const s = String(dateVal).trim();
    if (!s || s === '-' || s.toLowerCase() === 'null' || s.toLowerCase() === 'n/a') return -1;

    const toCeYear = (y) => (y >= 2400 ? y - 543 : y);

    // 1. YYYY-MM-DD หรือ YYYY/MM/DD
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (m) {
        const yr = toCeYear(parseInt(m[1], 10));
        const mo = parseInt(m[2], 10) - 1;
        const dy = parseInt(m[3], 10);
        const dt = Date.UTC(yr, mo, dy);
        return Number.isFinite(dt) ? dt : -1;
    }

    // 2. DD/MM/YYYY หรือ DD-MM-YYYY
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (m) {
        const dy = parseInt(m[1], 10);
        const mo = parseInt(m[2], 10) - 1;
        const yr = toCeYear(parseInt(m[3], 10));
        const dt = Date.UTC(yr, mo, dy);
        return Number.isFinite(dt) ? dt : -1;
    }

    const parsed = Date.parse(s);
    if (!Number.isFinite(parsed)) return -1;
    const d = new Date(parsed);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

// แปลงวันเวลาที่ติดตั้ง (install_date) เป็น timestamp ละเอียดถึงวินาที (ms) รองรับทั้ง พ.ศ. และ ค.ศ.
function parseInstallDateTimeMs(dateVal) {
    if (!dateVal) return -1;
    const s = String(dateVal).trim();
    if (!s || s === '-' || s.toLowerCase() === 'null' || s.toLowerCase() === 'n/a') return -1;

    const toCeYear = (y) => (y >= 2400 ? y - 543 : y);

    // 1. YYYY-MM-DD[ HH:mm[:ss]] หรือ YYYY/MM/DD[ HH:mm[:ss]]
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (m) {
        const yr = toCeYear(parseInt(m[1], 10));
        const mo = parseInt(m[2], 10) - 1;
        const dy = parseInt(m[3], 10);
        const hr = m[4] ? parseInt(m[4], 10) : 0;
        const mn = m[5] ? parseInt(m[5], 10) : 0;
        const sc = m[6] ? parseInt(m[6], 10) : 0;
        const dt = Date.UTC(yr, mo, dy, hr, mn, sc);
        return Number.isFinite(dt) ? dt : -1;
    }

    // 2. DD/MM/YYYY[ HH:mm[:ss]] หรือ DD-MM-YYYY[ HH:mm[:ss]]
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (m) {
        const dy = parseInt(m[1], 10);
        const mo = parseInt(m[2], 10) - 1;
        const yr = toCeYear(parseInt(m[3], 10));
        const hr = m[4] ? parseInt(m[4], 10) : 0;
        const mn = m[5] ? parseInt(m[5], 10) : 0;
        const sc = m[6] ? parseInt(m[6], 10) : 0;
        const dt = Date.UTC(yr, mo, dy, hr, mn, sc);
        return Number.isFinite(dt) ? dt : -1;
    }

    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : -1;
}

// จัดหมวดหมู่อุปกรณ์ MAM เข้าสู่ 10 หมวดหลัก (ตรงกับ mam_equipment.html)
function classifyEquipmentGroup(item) {
    const rawCat = String((item && item.category) || '').trim();
    const fallbackText = (!rawCat || rawCat === '-')
        ? `${(item && item.brand) || ''} ${(item && item.model) || ''}`.trim()
        : rawCat;
    const text = fallbackText.toLowerCase();
    if (!text) return 'other';

    // 1. RTU (ตรวจก่อน Modem/Power Supply เพื่อไม่ให้ RTU GPRS / RTU POWER หลุดหมวด)
    if (/\brtu\b/i.test(text) || text.includes('rtu ') || /\bplc\b/i.test(text) ||
        ['cpu module', 'ai module', 'di module', 'do module', 'i/o module', 'gprs module', 'power module'].some(k => text.includes(k))) {
        return 'rtu';
    }
    // 2. เครื่องวัดน้ำฝน (ตรวจก่อนเครื่องวัดน้ำ)
    if (['น้ำฝน', 'ปริมาณฝน', 'rain', 'tipping'].some(k => text.includes(k))) {
        return 'rain_sensor';
    }
    // 3. เครื่องวัดน้ำ (ไม่รวมเสาวัด/แผ่นวัดระดับน้ำ)
    const isStaffGauge = text.includes('เสาวัด') || text.includes('แผ่นวัด');
    if (!isStaffGauge && [
        'เครื่องวัดระดับน้ำ', 'เครื่องวัดปริมาณน้ำ', 'เครื่องวัดคุณภาพน้ำ', 'เครื่องวัดน้ำ',
        'water level', 'water quality', 'flow', 'discharge', 'radar', 'bubble', 'ultrasonic', 'adcp'
    ].some(k => text.includes(k))) {
        return 'water_sensor';
    }
    // 4. Modem
    if (['edge/gprs', 'modem', 'router', 'โมเด็ม', 'gprs', 'aircard'].some(k => text.includes(k)) ||
        /\b(4g|5g|gsm)\b/i.test(text)) {
        return 'modem';
    }
    // 5. Power Supply (รวม Solar Charger / Solar cell / UPS)
    if (['powersupply', 'power supply', 'solar', 'charger', 'โซลาร์', 'โซล่า', 'แหล่งจ่ายไฟ', 'เพาเวอร์ซัพพลาย', 'จ่ายไฟ'].some(k => text.includes(k)) ||
        /\b(ups|psu)\b/i.test(text)) {
        return 'power_supply';
    }
    // 6. Data Logger
    if (['data logger', 'datalogger', 'logger', 'บันทึกข้อมูล'].some(k => text.includes(k))) {
        return 'data_logger';
    }
    // 7. Battery
    if (['battery', 'แบต', 'แบตเตอรี่'].some(k => text.includes(k))) {
        return 'battery';
    }
    // 8. กล้อง CCTV
    if (['cctv', 'กล้อง', 'camera', 'ip cam'].some(k => text.includes(k)) || /\bnvr\b/i.test(text)) {
        return 'cctv';
    }
    // 9. ท่อลม สายสลิง
    if (['ท่อลม', 'สลิง', 'สายสลิง', 'sling', 'air tube', 'air pipe', 'ท่ออากาศ'].some(k => text.includes(k))) {
        return 'air_sling';
    }
    // 10. อื่นๆ
    return 'other';
}

function isEquipItemBroken(it) {
    if (!it) return false;
    const raw = getEquipSavedStatus(it);
    if (it.is_added_missing === true) {
        // อุปกรณ์ที่เพิ่มใหม่ (ไม่พบใน MAM): ประเมินจากสถานะการทำงาน ปกติ/ชำรุด เท่านั้น ไม่ถือว่า "หายไป (ไม่พบใน MAM)" คือชำรุด
        if (raw === false) return true;
        if (raw === true || raw === null || raw === undefined) return false;
        const v = String(raw).trim().toLowerCase();
        return v === 'false' || v === 'o' || v === 'ชำรุด' || v === 'ขัดข้อง' || v === '0' || v === 'ไม่ผ่าน' || v === 'ไม่ถูกต้อง' || v === 'ใช้งานไม่ได้';
    }
    return isBrokenValue(raw);
}

// คัดเลือกเฉพาะอุปกรณ์ที่ติดตั้งล่าสุดในแต่ละชนิดอุปกรณ์จาก collection equipmentchecks เท่านั้น (อ้างอิงตาม install_date ล่าสุด)
function filterLatestInstalledEquipment(itemsList) {
    if (!Array.isArray(itemsList) || itemsList.length === 0) return [];

    // จัดกลุ่มตามชนิดอุปกรณ์ (category) เพื่อเทียบวันติดตั้งล่าสุดของอุปกรณ์ชนิดเดียวกัน
    const byCategory = new Map();
    itemsList.filter(Boolean).forEach(it => {
        const catKey = String(it.category || '').trim().toLowerCase().replace(/\s+/g, '') || '__unknown__';
        if (!byCategory.has(catKey)) byCategory.set(catKey, []);
        byCategory.get(catKey).push(it);
    });

    const latestOnly = [];
    byCategory.forEach(groupItems => {
        if (groupItems.length <= 1) {
            latestOnly.push(...groupItems);
            return;
        }
        let maxTs = -1;
        groupItems.forEach(it => {
            const ts = parseInstallDateMs(it.install_date);
            if (ts > maxTs) maxTs = ts;
        });
        if (maxTs > 0) {
            groupItems.forEach(it => {
                if (parseInstallDateMs(it.install_date) === maxTs) {
                    latestOnly.push(it);
                }
            });
        } else {
            latestOnly.push(...groupItems);
        }
    });

    return latestOnly;
}

// แยกประเภทย่อยของโมดูล RTU (cpu, ai, di, do, io, gprs, power, display)
function classifyRtuSubModule(it) {
    if (!it) return 'cpu';
    const cat = String(it.category || '').toLowerCase();
    const text = `${it.category || ''} ${it.model || ''}`.toLowerCase();
    if (/power|psu|แหล่งจ่ายไฟ|จ่ายไฟ/i.test(cat) || /power\s*module|\bpsu\b/i.test(text)) return 'power';
    if (/\bai\b|analog|ms2?[\-_]ai|rtu[\s\-_]?ai/i.test(text)) return 'ai';
    if (/\bdi\b|digital\s*in|ms2?[\-_]di|rtu[\s\-_]?di/i.test(text)) return 'di';
    if (/\bdo\b|digital\s*out|ms2?[\-_]do|rtu[\s\-_]?do/i.test(text)) return 'do';
    if (/gprs|modem|\b4g\b|\b5g\b/i.test(cat) || /gprs\s*module/i.test(text)) return 'gprs';
    if (/i\/o|\bio\b|mux/i.test(cat)) return 'io';
    if (/display|lcd|monitor|จอแสดงผล/i.test(cat)) return 'display';
    return 'cpu';
}

function isTboxLt2Item(it) {
    if (!it) return false;
    const grp = classifyEquipmentGroup(it);
    const text = `${it.category || ''} ${it.brand || ''} ${it.model || ''}`.toLowerCase();
    const isLt2 = /\blt[\s\-_]?2\b/i.test(text) || text.includes('lt2');
    const isTboxOrRtu = /t[\s\-_]?box/i.test(text) || grp === 'rtu';
    return isLt2 && isTboxOrRtu;
}

function isTboxMsOrMs2Item(it) {
    if (!it) return false;
    if (isTboxLt2Item(it)) return false;
    const grp = classifyEquipmentGroup(it);
    const text = `${it.category || ''} ${it.brand || ''} ${it.model || ''}`.toLowerCase();
    const isTbox = /t[\s\-_]?box/i.test(text) || /\btbox\b/i.test(text) || /\bms2?[\-_](cpu|ai|di|do|io|gprs|lite|32|16|8)/i.test(text);
    const isMsModel = /\bms[\s\-_]?2\b/i.test(text) || /\bms\b/i.test(text) || /\bms2?[\-_](cpu|ai|di|do|io|gprs|lite|32|16|8)/i.test(text) || /t[\s\-_]?box[\s\-_]?ms2?\b/i.test(text);
    return (isTbox || grp === 'rtu') && isMsModel && (isTbox || /t[\s\-_]?box/i.test(text));
}

function pickLatestByInstallDate(items) {
    if (!Array.isArray(items) || items.length <= 1) return items || [];
    let maxTs = -1;
    items.forEach(it => { const ts = parseInstallDateMs(it && it.install_date); if (ts > maxTs) maxTs = ts; });
    if (maxTs > 0) return items.filter(it => parseInstallDateMs(it && it.install_date) === maxTs);
    return items;
}

// ตรวจสอบว่าสถานีมี RTU T-Box รุ่น LT2 ที่ยังใช้งานได้หรือไม่ จากข้อมูลที่บันทึกใน equipmentchecks เท่านั้น (รุ่นนี้มี Modem ในตัว)
function hasWorkingTboxLt2(latestItems) {
    if (!Array.isArray(latestItems) || latestItems.length === 0) return false;
    const rtuItems = latestItems.filter(it => it && classifyEquipmentGroup(it) === 'rtu');
    if (rtuItems.length === 0) return false;
    const cpuItems = rtuItems.filter(it => classifyRtuSubModule(it) === 'cpu');
    const activeSet = pickLatestByInstallDate(cpuItems.length > 0 ? cpuItems : rtuItems);
    return activeSet.some(it => isTboxLt2Item(it) && !isEquipItemBroken(it));
}

// ประเมินสถานะ RTU ตามรุ่นอุปกรณ์และประเภทสถานี (อ้างอิงเฉพาะชุดที่ติดตั้งล่าสุดตามวันเวลาติดตั้ง)
// - T-Box รุ่น MS / MS2 (มี 3 โมดูลคือ CPU, AI, DI ไม่มี RTU Power Module):
//   * สถานีน้ำ+น้ำฝน (WL,R) และสถานีน้ำ (WL): ตรวจเฉพาะ CPU และ AI (ตัวใดตัวหนึ่งชำรุด -> RTU ชำรุดทันที, ไม่นับ RTU Power Module และ DI)
//   * สถานีน้ำฝนอย่างเดียว (R): ตรวจเฉพาะ CPU และ DI (ตัวใดตัวหนึ่งชำรุด -> RTU ชำรุดทันที, ไม่นับ RTU Power Module และ AI)
//   * สถานีพิเศษ (NONE): ตรวจเฉพาะ CPU (ไม่นับ RTU Power Module)
// - T-Box รุ่น LT2 (All-in-one): ตรวจจากชุด LT2 ล่าสุด (ไม่นับโมดูลเก่าจากชุดเดิมที่ถูกเปลี่ยนออก)
// - RTU รุ่นอื่น: ตรวจโมดูลย่อยล่าสุดในแต่ละชนิดของชุด RTU ปัจจุบัน
function evaluateRtuStatus(latestItems, sensorFlags) {
    const rtuItems = (Array.isArray(latestItems) ? latestItems : []).filter(it => it && classifyEquipmentGroup(it) === 'rtu');
    if (rtuItems.length === 0) {
        return { rtuOk: true, isTboxMsOrMs2: false, isTboxLt2: false, activeRtuItems: [] };
    }

    const bySub = new Map();
    rtuItems.forEach(it => {
        const sub = classifyRtuSubModule(it);
        if (!bySub.has(sub)) bySub.set(sub, []);
        bySub.get(sub).push(it);
    });
    const latestBySub = new Map();
    bySub.forEach((arr, sub) => {
        latestBySub.set(sub, pickLatestByInstallDate(arr));
    });

    const latestCpuItems = latestBySub.get('cpu') || [];
    const primaryForModelDetect = latestCpuItems.length > 0 ? latestCpuItems : pickLatestByInstallDate(rtuItems);

    const isTboxLt2 = primaryForModelDetect.some(isTboxLt2Item);
    const isTboxMsOrMs2 = !isTboxLt2 && (
        primaryForModelDetect.some(isTboxMsOrMs2Item) ||
        pickLatestByInstallDate(rtuItems).some(isTboxMsOrMs2Item)
    );

    if (isTboxMsOrMs2) {
        const requiredSubs = (sensorFlags && sensorFlags.hasWL)
            ? ['cpu', 'ai']
            : ((sensorFlags && sensorFlags.hasR) ? ['cpu', 'di'] : ['cpu']);

        const activeRtuItems = [];
        let broken = false;
        requiredSubs.forEach(sub => {
            const subItems = latestBySub.get(sub) || [];
            activeRtuItems.push(...subItems);
            if (subItems.some(it => isEquipItemBroken(it))) broken = true;
        });
        return { rtuOk: !broken, isTboxMsOrMs2: true, isTboxLt2: false, activeRtuItems };
    }

    if (isTboxLt2) {
        const activeLt2 = primaryForModelDetect.filter(isTboxLt2Item);
        const broken = activeLt2.some(it => isEquipItemBroken(it));
        return { rtuOk: !broken, isTboxMsOrMs2: false, isTboxLt2: true, activeRtuItems: activeLt2 };
    }

    const activeRtuItems = [];
    latestBySub.forEach(arr => activeRtuItems.push(...arr));
    const broken = activeRtuItems.some(it => isEquipItemBroken(it));
    return { rtuOk: !broken, isTboxMsOrMs2: false, isTboxLt2: false, activeRtuItems };
}

// คัดเฉพาะชุดอุปกรณ์ที่ติดตั้งล่าสุดสำหรับแสดงใน "ตารางประวัติครุภัณฑ์และผลการตรวจสอบอุปกรณ์ประจำสถานี"
// - อ้างอิงจากวันเวลาที่ติดตั้งล่าสุด (install_date) เพื่อตัดชุดอุปกรณ์เก่าที่ถูกเปลี่ยนออกไปแล้ว
// - ชุด RTU: ยึดชุดที่ติดตั้งล่าสุดตาม CPU หลัก (ไม่นำโมดูลเก่าที่วันติดตั้งน้อยกว่า CPU ล่าสุดมาแสดง และตัด RTU Power Module เมื่อเป็น T-Box MS/MS2)
// - ชุดอุปกรณ์หมวดอื่น: คัดเฉพาะชุดที่ติดตั้งล่าสุดในแต่ละชนิด (และ matchEquipmentToRow จะกรองซ้ำตามวันเวลาล่าสุดในกลุ่มแถวเดียวกัน)
function filterLatestEquipmentSetForHistory(itemsList, matrix = null) {
    if (!Array.isArray(itemsList) || itemsList.length === 0) return [];
    const cleanItems = itemsList.filter(Boolean);

    const rtuItems = [];
    const nonRtuItems = [];
    cleanItems.forEach(it => {
        if (classifyEquipmentGroup(it) === 'rtu') rtuItems.push(it);
        else nonRtuItems.push(it);
    });

    const latestRtuResult = [];
    if (rtuItems.length > 0) {
        const bySub = new Map();
        rtuItems.forEach(it => {
            const sub = classifyRtuSubModule(it);
            if (!bySub.has(sub)) bySub.set(sub, []);
            bySub.get(sub).push(it);
        });

        const latestCpuItems = pickLatestByInstallDate(bySub.get('cpu') || []);
        let maxCpuDayTs = -1;
        latestCpuItems.forEach(it => {
            const ts = parseInstallDateMs(it.install_date);
            if (ts > maxCpuDayTs) maxCpuDayTs = ts;
        });

        const primaryForModel = latestCpuItems.length > 0 ? latestCpuItems : pickLatestByInstallDate(rtuItems);
        const isLt2 = primaryForModel.some(isTboxLt2Item);
        const isMsOrMs2 = !isLt2 && (
            Boolean(matrix && matrix.isTboxMsOrMs2) ||
            primaryForModel.some(isTboxMsOrMs2Item) ||
            pickLatestByInstallDate(rtuItems).some(isTboxMsOrMs2Item)
        );

        if (isLt2) {
            const activeLt2 = primaryForModel.filter(isTboxLt2Item);
            activeLt2.sort((a, b) => parseInstallDateTimeMs(b.install_date) - parseInstallDateTimeMs(a.install_date));
            latestRtuResult.push(...activeLt2);
        } else {
            bySub.forEach((arr, sub) => {
                // รุ่น T-Box MS / MS2 ไม่มี RTU Power Module
                if (isMsOrMs2 && sub === 'power') return;

                // ตัดโมดูลของชุด RTU เก่าที่วันติดตั้งเก่ากว่าชุด CPU ปัจจุบัน
                let filtered = arr;
                if (maxCpuDayTs > 0 && sub !== 'cpu') {
                    filtered = arr.filter(it => {
                        const ts = parseInstallDateMs(it.install_date);
                        return ts <= 0 || ts >= maxCpuDayTs;
                    });
                }
                if (filtered.length === 0) return;

                const latestSub = pickLatestByInstallDate(filtered);
                latestSub.sort((a, b) => parseInstallDateTimeMs(b.install_date) - parseInstallDateTimeMs(a.install_date));
                latestRtuResult.push(...latestSub);
            });
        }
    }

    const latestNonRtuResult = filterLatestInstalledEquipment(nonRtuItems);
    return [...latestRtuResult, ...latestNonRtuResult];
}

function getPhotoUploadOrderMs(ph) {
    if (!ph || typeof ph !== 'object') return null;
    const dt = ph.uploadedAt || ph.createdAt || ph.timestamp;
    if (dt) {
        const ms = Date.parse(dt);
        if (Number.isFinite(ms)) return ms;
    }
    const name = String(ph.name || '');
    const m = name.match(/^(\d{13})[-_]/);
    if (m) return Number(m[1]);
    return null;
}

// เรียงลำดับภาพถ่ายจากรูปแรกไปรูปสุดท้ายที่อัปโหลด และเลือกเฉพาะ 4 รูปแรกเท่านั้น
function getOrderedFirst4Photos(rawPhotos) {
    if (!Array.isArray(rawPhotos) || rawPhotos.length === 0) return [];
    const indexed = rawPhotos
        .filter(ph => ph && (typeof ph === 'string' || ph.thumbnailUrl || ph.webViewLink || ph.url || ph.fileId))
        .map((ph, idx) => ({ ph, idx, ts: getPhotoUploadOrderMs(ph) }));
    indexed.sort((a, b) => {
        if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
        return a.idx - b.idx;
    });
    return indexed.slice(0, 4).map(x => x.ph);
}

// รวมรายการอุปกรณ์ที่ชำรุดจริงของแต่ละสถานี (สำหรับตารางสรุปรายละเอียดหน้า 4)
function buildBrokenEquipmentList(item, equipDoc, matrix, equipmentMap) {
    const brokenList = [];
    const seen = new Set();
    const addBroken = (label) => {
        const s = String(label || '').trim();
        if (!s || seen.has(s)) return;
        seen.add(s);
        brokenList.push(s);
    };

    const flags = (matrix && matrix.sensorFlags) ? matrix.sensorFlags : getStationSensorFlags(item && item.id_name);

    if (!matrix.cleanOk) addBroken('ความสะอาด');
    if (flags.hasWL && !matrix.calibWlOk) addBroken('สอบเทียบระดับน้ำ (WL)');
    if (flags.hasR && !matrix.calibROk) addBroken('สอบเทียบน้ำฝน (R)');

    const itemsSource = (matrix && Array.isArray(matrix.latestMamItems) && matrix.latestMamItems.length > 0)
        ? matrix.latestMamItems
        : (matrix && Array.isArray(matrix.mamItems) ? matrix.mamItems : []);

    if (itemsSource.length > 0) {
        itemsSource.forEach(it => {
            if (!it) return;
            if (!isEquipItemBroken(it)) return;
            // สำหรับ T-Box รุ่น MS / MS2 ไม่มี RTU Power Module จึงไม่นำมานับเป็นอุปกรณ์ชำรุด
            if (matrix && matrix.isTboxMsOrMs2 && classifyEquipmentGroup(it) === 'rtu' && classifyRtuSubModule(it) === 'power') return;
            const normSt = normalizeEquipStatus(getEquipSavedStatus(it), it);
            const baseName = it.category || 'อุปกรณ์';
            const suffix = it.is_added_missing
                ? ' (เพิ่มใหม่/ชำรุด)'
                : (normSt === 'หายไป' ? ' (หายไป)' : '');
            addBroken(`${baseName}${suffix}`);
        });
        if (!matrix.powerOk) addBroken('ระบบไฟฟ้า');
    } else if (equipmentMap) {
        Object.keys(equipmentMap).forEach(k => {
            if (k === 'clean') return;
            if (!flags.hasWL && ['wl', 'wl1', 'sta_wl', 'sta_wl1', 'sta_wl2'].includes(k)) return;
            if (!flags.hasR && ['r', 'sta_r'].includes(k)) return;
            if (isBrokenValue(item[k])) {
                addBroken(equipmentMap[k]);
            }
        });
    }

    return brokenList.length > 0 ? brokenList.join(', ') : '-';
}

// =======================================================
// วิเคราะห์สถานะ 17 ช่องเมทริกซ์สำหรับหน้า 3 และหน้า 4 (ตารางสรุป)
// ดึงข้อมูลตรงจาก collection ของระบบเราเท่านั้น (equipmentchecks + torchecks) ไม่ดึง mam_equipment ดิบมาปะปน
// =======================================================
function evaluateStationMatrix(item, equipDoc, torDoc) {
    const mamItems = (equipDoc && Array.isArray(equipDoc.items))
        ? equipDoc.items
        : (Array.isArray(item.equipment_items)
            ? item.equipment_items
            : (Array.isArray(item.mam_items) ? item.mam_items : []));

    const stCodeForType = item.id_name || (torDoc && torDoc.station_id) || (equipDoc && equipDoc.station_code) || '';
    const sensorFlags = getStationSensorFlags(stCodeForType);

    const isBroken = (k) => isBrokenValue(item[k]);

    // คัดเฉพาะอุปกรณ์ที่ติดตั้งล่าสุดจาก equipmentchecks เท่านั้น (อ้างอิงตามวันที่ติดตั้ง install_date ล่าสุด)
    const latestMamItems = filterLatestInstalledEquipment(mamItems);
    const hasLatestItems = latestMamItems.length > 0;
    const isTboxLt2Ok = hasWorkingTboxLt2(latestMamItems);

    const hasBrokenInGroup = (groupId) => latestMamItems.some(it => classifyEquipmentGroup(it) === groupId && isEquipItemBroken(it));
    const hasBrokenMatching = (pred) => latestMamItems.some(it => pred(it) && isEquipItemBroken(it));

    // อุปกรณ์ที่มีตัวสำรอง (Modem, Power Supply): หากมี 2 ตัวขึ้นไปและใช้งานได้อย่างน้อย 1 ตัว (ไม่เสียทั้งหมด) ถือว่าพร้อมใช้งาน
    const isRedundantGroupOk = (groupId) => {
        const grpItems = latestMamItems.filter(it => classifyEquipmentGroup(it) === groupId);
        if (grpItems.length === 0) return true;
        return grpItems.some(it => !isEquipItemBroken(it));
    };
    const isLegacyPairOk = (v1, v2) => {
        const present = [v1, v2].filter(v => v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toUpperCase() !== 'N/A');
        if (present.length === 0) return true;
        return present.some(v => !isBrokenValue(v));
    };

    // 1. ความสะอาด
    const cleanOk = !isBroken('clean');

    // 2. สอบเทียบ WL (ระดับน้ำ) & 3. สอบเทียบ R (น้ำฝน) — แยกตามประเภทสถานี (null = ไม่มีอุปกรณ์นี้ในสถานี)
    const calibWlCol = sensorFlags.hasWL ? (!isBroken('wl') && !isBroken('wl1')) : null;
    const calibRCol = sensorFlags.hasR ? !isBroken('r') : null;
    const calibWlOk = calibWlCol !== false;
    const calibROk = calibRCol !== false;

    // 4. ระบบไฟฟ้า
    const powerOk = !isBroken('power');

    // 5. RTU (รองรับเงื่อนไข T-Box MS/MS2 แยกตามประเภทสถานี, ไม่นับ RTU Power Module, และ T-Box LT2 โดยอ้างอิงชุดที่ติดตั้งล่าสุด)
    const rtuEval = hasLatestItems
        ? evaluateRtuStatus(latestMamItems, sensorFlags)
        : { rtuOk: !['sta_cpu', 'sta_ai', 'sta_di', 'sta_do', 'sta_io', 'plc'].some(isBroken), isTboxMsOrMs2: false, isTboxLt2: false, activeRtuItems: [] };
    const rtuOk = rtuEval.rtuOk;

    // 6. Modem:
    // - หากสถานีเป็น RTU T-Box รุ่น LT2 ที่ใช้งานได้ ถือว่า Modem พร้อมใช้งานเสมอ
    // - หากมี Modem >= 2 ตัว (อ้างอิงตามวันที่ติดตั้งล่าสุด) และใช้งานได้อย่างน้อย 1 ตัว (ไม่เสียทั้งหมด) ถือว่าพร้อมใช้งาน
    const modemOk = isTboxLt2Ok
        ? true
        : (hasLatestItems
            ? isRedundantGroupOk('modem')
            : isLegacyPairOk(item.sta_m1, item.sta_m2));

    // 7. PowerSupply:
    // - หากมี Power Supply >= 2 ตัว (อ้างอิงตามวันที่ติดตั้งล่าสุด) และใช้งานได้อย่างน้อย 1 ตัว (ไม่เสียทั้งหมด) ถือว่าพร้อมใช้งาน
    const powerSupplyOk = hasLatestItems
        ? isRedundantGroupOk('power_supply')
        : isLegacyPairOk(item.sta_p1, item.sta_p2);

    // 8. กล้อง CCTV
    const cctvOk = hasLatestItems
        ? !hasBrokenInGroup('cctv')
        : (!isBroken('sta_cctv1') && !isBroken('sta_cctv2'));

    // 9. เครื่องวัดน้ำฝน (null หากสถานีไม่มีเซ็นเซอร์น้ำฝน)
    const rainCol = sensorFlags.hasR
        ? (hasLatestItems ? !hasBrokenInGroup('rain_sensor') : !isBroken('sta_r'))
        : null;
    const rainOk = rainCol !== false;

    // 10. เครื่องวัดระดับน้ำ (null หากสถานีไม่มีเซ็นเซอร์ระดับน้ำ)
    const wlSensorCol = sensorFlags.hasWL
        ? (hasLatestItems ? !hasBrokenInGroup('water_sensor') : (!isBroken('sta_wl') && !isBroken('sta_wl1') && !isBroken('sta_wl2')))
        : null;
    const wlSensorOk = wlSensorCol !== false;

    // 11. ท่อลม
    const airTubeOk = hasLatestItems
        ? !hasBrokenMatching(it => String(it.category || '').toLowerCase().includes('ท่อลม') || String(it.category || '').toLowerCase().includes('air tube') || String(it.category || '').toLowerCase().includes('air pipe'))
        : !isBroken('sta_tro');

    // 12. สายสลิง
    const slingOk = hasLatestItems
        ? !hasBrokenMatching(it => String(it.category || '').toLowerCase().includes('สลิง') || String(it.category || '').toLowerCase().includes('sling'))
        : !isBroken('sta_saling');

    // 13. แบตเตอรี่
    const batteryOk = hasLatestItems
        ? !hasBrokenInGroup('battery')
        : !isBroken('b2');

    // 14. ข้อมูลอุปกรณ์ผิด (true = ข้อมูลถูกต้อง, false = พบข้อมูลผิด)
    const hasWrongInfo = item.has_wrong_info === true || mamItems.some(it => {
        const st = normalizeEquipStatus(getEquipSavedStatus(it), it);
        return st === 'แก้ไขข้อมูล' || it.is_wrong_info === true;
    });
    const infoOk = !hasWrongInfo;

    // 15. อุปกรณ์ที่หายไป (true = ครบ, false = มีอุปกรณ์หาย หรือมีการเพิ่มอุปกรณ์ไม่พบใน MAM)
    const missingItems = mamItems.filter(it => it && (
        it.is_added_missing === true ||
        Boolean(it.missing_status && String(it.missing_status).trim() !== '') ||
        normalizeEquipStatus(getEquipSavedStatus(it), it) === 'หายไป'
    ));
    const hasMissing = item.has_missing_equip === true || missingItems.length > 0;
    const noMissingOk = !hasMissing;

    // 16. งานเพิ่มเติม (true = ผ่านทั้งหมด/ไม่มีงานไม่ผ่าน, false = มีงานเพิ่มเติมไม่ผ่าน)
    const extraEvals = Array.isArray(item.extra_evaluations)
        ? item.extra_evaluations
        : (torDoc && Array.isArray(torDoc.evaluations) ? torDoc.evaluations.filter(e => e.task_type === 'extra') : []);
    const extraOk = item.extra_tasks_ok !== undefined
        ? Boolean(item.extra_tasks_ok)
        : !extraEvals.some(ev => isBrokenValue(ev.result));

    // 0. พร้อมใช้งาน (ใช้ร่วมกันทั้งหน้า 3 "รายงานสรุปสถานีโทรมาตร" และหน้า 4 "ตารางสรุปรายละเอียดสภาพสถานีและอุปกรณ์ที่ชำรุด")
    // เงื่อนไข:
    // - สถานีวัดน้ำ+น้ำฝน (WL,R) และสถานีวัดน้ำ (WL): ยกเว้น Data Logger, CCTV, เครื่องวัดน้ำฝน และหมวดอื่นๆ
    // - สถานีวัดน้ำฝนอย่างเดียว (R): ยกเว้น Data Logger, CCTV และหมวดอื่นๆ (ตรวจสอบเครื่องวัดน้ำฝน)
    // - คัดเฉพาะอุปกรณ์ที่ติดตั้งล่าสุดตามวันที่ติดตั้ง (install_date)
    // - หากสถานีใช้ RTU T-Box รุ่น LT2 ที่ใช้งานได้ ถือว่า Modem พร้อมใช้งานเสมอ
    // - หาก Modem หรือ Power Supply มี 2 ตัวขึ้นไป และใช้งานได้อย่างน้อย 1 ตัว (ไม่เสียทั้งหมด) ถือว่าอุปกรณ์นั้นพร้อมใช้งาน
    // - อุปกรณ์บังคับหมวดอื่นตัวใดตัวหนึ่งชำรุด -> พร้อมใช้งาน = false (ใช้ไม่ได้)
    const exemptGroups = new Set(['data_logger', 'cctv', 'other']);
    if (sensorFlags.hasWL) {
        // สถานี WL,R และ WL: ยกเว้นเครื่องวัดน้ำฝนด้วย
        exemptGroups.add('rain_sensor');
    } else if (!sensorFlags.hasR) {
        // สถานีพิเศษ (NONE): ไม่มีเซ็นเซอร์วัดน้ำและน้ำฝน
        exemptGroups.add('water_sensor');
        exemptGroups.add('rain_sensor');
    }

    let isSystemBroken = !powerOk || !rtuOk || !modemOk || !powerSupplyOk;

    if (hasLatestItems) {
        for (const eq of latestMamItems) {
            const grp = classifyEquipmentGroup(eq);
            if (exemptGroups.has(grp)) continue;
            // RTU (รวม T-Box MS/MS2/LT2 + แยกตามประเภทสถานี + ไม่นับ RTU Power Module), Modem และ Power Supply ประเมินเรียบร้อยแล้วด้านบน
            if (grp === 'rtu' || grp === 'modem' || grp === 'power_supply') continue;
            if (isEquipItemBroken(eq)) {
                isSystemBroken = true;
                break;
            }
        }
    } else {
        // Fallback กรณีข้อมูลเก่าที่ไม่มีรายการอุปกรณ์ MAM
        const requiredKeys = ['power', 'sta_cpu', 'sta_ai', 'sta_di', 'sta_do', 'sta_io', 'b2', 'sta_tro', 'sta_saling'];
        if (sensorFlags.hasWL) requiredKeys.push('sta_wl', 'sta_wl1', 'sta_wl2');
        else if (sensorFlags.hasR) requiredKeys.push('sta_r');

        if (requiredKeys.some(key => isBroken(key))) isSystemBroken = true;
    }

    const readyOk = !isSystemBroken;

    return {
        sensorFlags,
        readyOk,
        cleanOk,
        calibWlOk,
        calibROk,
        powerOk,
        rtuOk,
        modemOk,
        powerSupplyOk,
        cctvOk,
        rainOk,
        wlSensorOk,
        airTubeOk,
        slingOk,
        batteryOk,
        infoOk,
        noMissingOk,
        extraOk,
        missingItems,
        extraEvals,
        mamItems,
        latestMamItems,
        isTboxLt2Ok,
        isTboxMsOrMs2: rtuEval.isTboxMsOrMs2,
        columns: [
            readyOk,
            cleanOk,
            calibWlCol,
            calibRCol,
            powerOk,
            rtuOk,
            modemOk,
            powerSupplyOk,
            cctvOk,
            rainCol,
            wlSensorCol,
            airTubeOk,
            slingOk,
            batteryOk,
            infoOk,
            noMissingOk,
            extraOk
        ]
    };
}

// =======================================================
// วาดสัญลักษณ์ Vector (✓, ✗, ★) คมชัดทุกโปรแกรมอ่าน PDF
// =======================================================
function drawCheckmark(doc, cx, cy, size = 4.5, color = '#1e293b') {
    doc.save();
    doc.strokeColor(color).lineWidth(1.3).lineCap('round').lineJoin('round');
    doc.moveTo(cx - size * 0.75, cy + size * 0.05)
       .lineTo(cx - size * 0.15, cy + size * 0.65)
       .lineTo(cx + size * 0.85, cy - size * 0.65)
       .stroke();
    doc.restore();
}

function drawCross(doc, cx, cy, size = 4, color = '#ffffff') {
    doc.save();
    doc.strokeColor(color).lineWidth(1.4).lineCap('round');
    doc.moveTo(cx - size * 0.65, cy - size * 0.65)
       .lineTo(cx + size * 0.65, cy + size * 0.65)
       .stroke();
    doc.moveTo(cx + size * 0.65, cy - size * 0.65)
       .lineTo(cx - size * 0.65, cy + size * 0.65)
       .stroke();
    doc.restore();
}

function drawRedStar(doc, cx, cy, outerR = 4.5, color = '#ef4444') {
    const innerR = outerR * 0.45;
    doc.save();
    doc.fillColor(color);
    for (let i = 0; i < 10; i++) {
        const angle = (Math.PI / 5) * i - Math.PI / 2;
        const r = i % 2 === 0 ? outerR : innerR;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) doc.moveTo(x, y);
        else doc.lineTo(x, y);
    }
    doc.closePath().fill();
    doc.restore();
}

async function generateInspectionPDF(
    inspections,
    calibrations,
    term,
    basin,
    res,
    equipmentMap,
    hardcodedBasins,
    _fetchImageBufferDirectly,
    _extractDriveId,
    fixThaiVowels,
    extraData = {}
) {
    try {
        const {
            equipmentChecks = [],
            torChecks = [],
            stationsData = {},
            totalBasinStations = 0,
            maStationCount = 0,
            rawTerm = 'all',
            contractYear = '',
            usersList = []
        } = extraData;

        const doc = new PDFDocument({ size: 'A4', margin: 30, bufferPages: true, compress: true });
        const fontRegular = path.join(__dirname, 'fonts', 'Prompt-Regular.ttf');
        const fontBold = path.join(__dirname, 'fonts', 'Prompt-Bold.ttf');
        const sarabunRegular = path.join(__dirname, 'fonts', 'Sarabun-Regular.ttf');
        const sarabunBold = path.join(__dirname, 'fonts', 'Sarabun-Bold.ttf');

        const formatOfficialBasinName = (b) => {
            const clean = String(b || '').trim();
            if (!clean || clean === '-' || clean.toLowerCase() === 'all') return clean;
            if (clean === 'โขงอีสาน') return 'โขงตะวันออกเฉียงเหนือ';
            return clean;
        };

        const displayBasinForFile = (!basin || String(basin).toLowerCase() === 'all') ? 'ทั้งหมด' : formatOfficialBasinName(basin);
        const encodedFilename = encodeURIComponent(`Report_${displayBasinForFile}_${term}.pdf`);
        // เก็บ PDF buffer ให้ครบสมบูรณ์ก่อนส่งพร้อม Content-Length เพื่อป้องกันไฟล์ขาดกลางทาง (198MB/เปิดไม่ได้) บนเบราว์เซอร์
        const pdfChunks = [];
        const pdfFinishedPromise = new Promise((resolve, reject) => {
            doc.on('data', chunk => pdfChunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(pdfChunks)));
            doc.on('error', reject);
        });

        if (fs.existsSync(fontRegular) && fs.existsSync(fontBold)) {
            doc.registerFont('ThaiRegular', fontRegular);
            doc.registerFont('ThaiBold', fontBold);
        } else if (fs.existsSync(sarabunRegular) && fs.existsSync(sarabunBold)) {
            doc.registerFont('ThaiRegular', sarabunRegular);
            doc.registerFont('ThaiBold', sarabunBold);
        } else {
            doc.registerFont('ThaiRegular', 'Helvetica');
            doc.registerFont('ThaiBold', 'Helvetica-Bold');
        }

        const safeText = (txt) => fixThaiVowels ? fixThaiVowels(txt) : String(txt || '');

        const getThaiDate = (dateString) => {
            if (!dateString) return '-';
            const d = new Date(dateString);
            if (isNaN(d)) return '-';
            const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Bangkok', year: 'numeric', month: 'numeric', day: 'numeric'
            }).formatToParts(d);
            let day, month, year;
            parts.forEach(p => {
                if (p.type === 'day') day = parseInt(p.value, 10);
                if (p.type === 'month') month = parseInt(p.value, 10);
                if (p.type === 'year') year = parseInt(p.value, 10);
            });
            const months = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
            return `${day} ${months[month - 1]} ${year + 543}`;
        };

        const getShortThaiDate = (dateString) => {
            if (!dateString) return '-';
            const d = new Date(dateString);
            if (isNaN(d)) return '-';
            const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Bangkok', year: 'numeric', month: 'numeric', day: 'numeric'
            }).formatToParts(d);
            let day, month, year;
            parts.forEach(p => {
                if (p.type === 'day') day = parseInt(p.value, 10);
                if (p.type === 'month') month = parseInt(p.value, 10);
                if (p.type === 'year') year = parseInt(p.value, 10);
            });
            const shortMonths = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
            return `${day} ${shortMonths[month - 1]} ${(year + 543) % 100}`;
        };

        const getThaiTime = (dateString, addMinutes = 0) => {
            if (!dateString) return '-';
            const d = new Date(dateString);
            if (isNaN(d)) return '-';
            d.setMinutes(d.getMinutes() + addMinutes);
            const timeString = new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false
            }).format(d);
            return timeString.replace(':', '.');
        };

        const lookupStationName = (code, basinHint) => {
            const norm = normalizeCode(code);
            if (!norm || !stationsData) return '';
            if (basinHint && stationsData[basinHint]) {
                for (const k of Object.keys(stationsData[basinHint])) {
                    if (normalizeCode(k) === norm) return stationsData[basinHint][k];
                }
            }
            for (const bKey of Object.keys(stationsData)) {
                const map = stationsData[bKey] || {};
                for (const k of Object.keys(map)) {
                    if (normalizeCode(k) === norm) return map[k];
                }
            }
            return '';
        };

        // โหลดรูปภาพลง PDF พร้อม Cache + ดึงแบบย่อขนาดคมชัด (ลดขนาดไฟล์ PDF และเร่งความเร็ว)
        const imageBufferCache = new Map();

        const resolveImageBuffer = async (fileUrl) => {
            if (!fileUrl || String(fileUrl).trim() === '') return null;
            const pathStr = String(fileUrl).trim();
            if (imageBufferCache.has(pathStr)) return imageBufferCache.get(pathStr);

            let buf = null;
            try {
                let fileId = null;
                if (pathStr.includes('/api/images/')) {
                    const parts = pathStr.split('/api/images/');
                    fileId = parts[parts.length - 1].split(/[/?#]/)[0];
                } else if (pathStr.includes('drive.google.com') || pathStr.includes('drive.usercontent.google.com')) {
                    const matchFileD = pathStr.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
                    if (matchFileD) fileId = matchFileD[1];
                    else {
                        const matchId = pathStr.match(/[?&]id=([a-zA-Z0-9_-]+)/);
                        if (matchId) fileId = matchId[1];
                    }
                }

                if (fileId) {
                    const cacheKey = `gdrive:${fileId}`;
                    if (imageBufferCache.has(cacheKey)) {
                        buf = imageBufferCache.get(cacheKey);
                    } else {
                        if (typeof _fetchImageBufferDirectly === 'function') {
                            buf = await _fetchImageBufferDirectly(fileId);
                        }
                        if (!buf) {
                            buf = await fetchImageFromUrl(`https://drive.google.com/thumbnail?id=${fileId}&sz=w720`);
                        }
                        imageBufferCache.set(cacheKey, buf || null);
                    }
                } else if (/^https?:\/\//i.test(pathStr)) {
                    buf = await fetchImageFromUrl(pathStr);
                } else {
                    let cleanPath = pathStr.replace(/\\/g, '/');
                    if (cleanPath.startsWith('/')) cleanPath = cleanPath.substring(1);
                    const localPath = path.join(__dirname, cleanPath);
                    const decodedPath = path.join(__dirname, decodeURIComponent(cleanPath));
                    if (fs.existsSync(localPath)) buf = fs.readFileSync(localPath);
                    else if (fs.existsSync(decodedPath)) buf = fs.readFileSync(decodedPath);
                }
            } catch (_) {
                buf = null;
            }
            const validBuf = isSupportedPdfImageBuffer(buf) ? buf : null;
            imageBufferCache.set(pathStr, validBuf);
            return validBuf;
        };

        const prefetchImages = async (urls = []) => {
            const unique = [...new Set(urls.filter(u => u && String(u).trim() !== ''))];
            if (unique.length === 0) return;
            await Promise.all(unique.map(u => resolveImageBuffer(u).catch(() => null)));
        };

        const renderImageBox = async (fileUrl, x, y, w, h, emptyText = '[ไม่มีรูปภาพ]') => {
            if (!fileUrl || String(fileUrl).trim() === '') {
                doc.font('ThaiRegular').fontSize(7.5).fillColor('#94a3b8')
                   .text(safeText(emptyText), x + 4, y + Math.floor(h / 2) - 5, { width: w - 8, align: 'center' });
                return;
            }
            try {
                const buf = await resolveImageBuffer(fileUrl);
                if (buf) {
                    doc.image(buf, x + 2, y + 2, { fit: [w - 4, h - 4], align: 'center', valign: 'center' });
                } else {
                    doc.font('ThaiRegular').fontSize(7.5).fillColor('#64748b')
                       .text(safeText('[ไม่พบรูปภาพ]'), x + 4, y + Math.floor(h / 2) - 5, { width: w - 8, align: 'center' });
                }
            } catch (e) {
                doc.font('ThaiRegular').fontSize(7.5).fillColor('#ef4444')
                   .text(safeText('[ภาพขัดข้อง]'), x + 4, y + Math.floor(h / 2) - 5, { width: w - 8, align: 'center' });
            }
        };

        const currentPageIndex = () => doc.bufferedPageRange().count - 1;
        const tocEntries = [];

        const basinLabel = (!basin || String(basin).toLowerCase() === 'all') ? 'ทั้งหมด' : formatOfficialBasinName(basin);
        const termDisplay = (!term || String(term).toLowerCase() === 'all') ? 'ทั้งหมด' : term;
        const reportDateStr = getThaiDate(inspections.length > 0 ? (inspections[0].timestamp || inspections[0].createdAt || new Date()) : new Date());

        const normalizeBasinKey = (b) => {
            const clean = String(b || '').trim();
            if (!clean || clean === '-' || clean.toLowerCase() === 'all') return '';
            const aliasMap = {
                'โขงตะวันออกเฉียงเหนือ': 'โขงอีสาน',
                'ชายฝั่งทะเลตะวันออก': 'ชายทะเลฝั่งตะวันออก',
                'เพชรบุรี - ประจวบคีรีขันธ์': 'เพชรบุรี-ประจวบคีรีขันธ์',
                'โตนเลสาบ': 'โตนเลสาป',
                'โครงการงานจ้างปรับปรุงระบบโทรมาตรติดตามสถานการณ์น้ำในพื้นที่โครงการส่งน้ำและบำรุงรักษาปราณบุรี': 'KRC'
            };
            return aliasMap[clean] || clean;
        };
        const getDocYear = (doc) => {
            if (!doc) return '';
            if (doc.contractYear && String(doc.contractYear).trim() !== '') return String(doc.contractYear).trim();
            const d = new Date(doc.timestamp || doc.createdAt || Date.now());
            if (isNaN(d.getTime())) return '';
            let y = d.getFullYear() + 543;
            if (d.getMonth() >= 9) y += 1;
            return String(y);
        };

        // สร้างแผนที่ค้นหาสมาชิกสำหรับตรวจสอบสิทธิ์กรรมการตามลุ่มน้ำ (ถ้าไม่ได้เป็นกรรมการในลุ่มนั้น แสดงเป็น "ตัวแทนกรรมการ" แทน)
        const usersByUsername = new Map();
        const usersByFullName = new Map();
        (Array.isArray(usersList) ? usersList : []).forEach(u => {
            if (!u) return;
            const uname = String(u.username || '').trim().toLowerCase();
            const fname = String(u.fullName || '').trim();
            if (uname) usersByUsername.set(uname, u);
            if (fname) usersByFullName.set(fname, u);
        });

        const resolveEffectiveRoleForBasin = (username, fullName, savedRole, targetBasin) => {
            const unameKey = String(username || '').trim().toLowerCase();
            const fnameKey = String(fullName || '').trim();
            const matchedUser = (unameKey && usersByUsername.get(unameKey)) || (fnameKey && usersByFullName.get(fnameKey)) || null;
            if (matchedUser) {
                if (matchedUser.role === 'ตัวแทนกรรมการ') return 'ตัวแทนกรรมการ';
                if (matchedUser.role === 'แอดมิน' || matchedUser.role === 'กรรมการ') {
                    const cBasins = Array.isArray(matchedUser.committeeBasins) ? matchedUser.committeeBasins : [];
                    if (cBasins.includes('ALL')) return 'กรรมการ';
                    const targetKey = normalizeBasinKey(targetBasin);
                    if (targetKey && cBasins.some(b => normalizeBasinKey(b) === targetKey)) {
                        return 'กรรมการ';
                    }
                    return 'ตัวแทนกรรมการ';
                }
            }
            const cleanSaved = String(savedRole || '').trim();
            if (cleanSaved === 'แอดมิน') return 'ตัวแทนกรรมการ';
            return cleanSaved;
        };

        // เตรียมข้อมูลวิเคราะห์แต่ละสถานีไว้ล่วงหน้า (จับคู่ตาม ปี >> งวด >> ลุ่ม >> สถานี เป็นลำดับแรก)
        const matchedCalibIds = new Set();
        const stationBundle = inspections.map((item) => {
            const normSt = normalizeCode(item.id_name);
            const itemYear = getDocYear(item);
            const itemPNum = parsePeriodNum(item.saya || item.period || rawTerm);
            const itemBasinKey = normalizeBasinKey(item.code || item.basin);

            const matchByKey = (arr, stField, periodField, basinField) => (
                arr.find(d =>
                    normalizeCode(d[stField]) === normSt &&
                    (!itemPNum || parsePeriodNum(d[periodField]) === itemPNum) &&
                    (!itemYear || getDocYear(d) === itemYear) &&
                    (!itemBasinKey || !normalizeBasinKey(d[basinField]) || normalizeBasinKey(d[basinField]) === itemBasinKey)
                ) ||
                arr.find(d => normalizeCode(d[stField]) === normSt && (!itemPNum || parsePeriodNum(d[periodField]) === itemPNum)) ||
                arr.find(d => normalizeCode(d[stField]) === normSt) ||
                null
            );

            const equipDoc = matchByKey(equipmentChecks, 'station_code', 'period', 'basin');
            const torDoc = matchByKey(torChecks, 'station_id', 'period', 'basin');
            const calibDoc = matchByKey(calibrations, 'myData1', 'myDataPeriod', 'myData0');
            if (calibDoc && calibDoc._id) matchedCalibIds.add(String(calibDoc._id));

            const matrix = evaluateStationMatrix(item, equipDoc, torDoc);
            const stName = lookupStationName(item.id_name, item.code || basin) || item.name_id || item.id_name || '-';
            const stBasin = formatOfficialBasinName(item.code || item.basin || basinLabel);

            // ชื่อผู้ตรวจสอบสถานี = คนทำไฟล์ mam_equipment.html | ชื่อผู้สอบเทียบ = คนทำไฟล์ tor_inspection.html
            const equipInspectorName = String(
                (equipDoc && equipDoc.inspector_name) ||
                item.equip_inspector_name ||
                ''
            ).trim();
            const equipInspectorUsername = String(
                (equipDoc && equipDoc.inspector_username) ||
                item.equip_inspector_username ||
                ''
            ).trim();
            const rawEquipInspectorRole = String(
                (equipDoc && equipDoc.inspector_role) ||
                item.equip_inspector_role ||
                ''
            ).trim();
            const equipInspectorRole = resolveEffectiveRoleForBasin(equipInspectorUsername, equipInspectorName, rawEquipInspectorRole, stBasin);

            const torInspectorName = String(
                (torDoc && torDoc.inspector_name) ||
                item.tor_inspector_name ||
                ''
            ).trim();
            const torInspectorUsername = String(
                (torDoc && torDoc.inspector_username) ||
                item.tor_inspector_username ||
                ''
            ).trim();
            const rawTorInspectorRole = String(
                (torDoc && torDoc.inspector_role) ||
                item.tor_inspector_role ||
                ''
            ).trim();
            const torInspectorRole = resolveEffectiveRoleForBasin(torInspectorUsername, torInspectorName, rawTorInspectorRole, stBasin);

            const inspectorName = equipInspectorName || torInspectorName || String(item.inspector_name || '').trim();
            const inspectorUsername = equipInspectorName
                ? (equipInspectorUsername || String(item.inspector_username || '').trim())
                : (torInspectorUsername || String(item.inspector_username || '').trim());
            const rawInspectorRole = equipInspectorName
                ? (equipInspectorRole || String(item.inspector_role || '').trim())
                : (torInspectorRole || String(item.inspector_role || '').trim());
            const inspectorRole = resolveEffectiveRoleForBasin(inspectorUsername, inspectorName, rawInspectorRole, stBasin);
            const calibratorName = torInspectorName || String((calibDoc && calibDoc.inspector_name) || '').trim();

            const brokenEquipText = buildBrokenEquipmentList(item, equipDoc, matrix, equipmentMap);
            const rawNote = (equipDoc && equipDoc.inspector_note) || (torDoc && torDoc.inspector_note) || item.note || '';
            const rawCommitteeNote = (torDoc && torDoc.committee_note) || item.note2 || '';

            return {
                item,
                normSt,
                itemPNum: itemPNum || '1',
                stCode: item.id_name || '-',
                stName,
                stBasin,
                equipDoc,
                torDoc,
                calibDoc,
                matrix,
                inspectorName,
                inspectorRole,
                equipInspectorName,
                equipInspectorRole,
                torInspectorName,
                calibratorName,
                brokenEquipText,
                noteText: String(rawNote || '').trim() || '-',
                committeeNoteText: String(rawCommitteeNote || '').trim() || '-'
            };
        });

        // ============================================================================
        // หน้า 1: หน้าปก (Cover Page)
        // ============================================================================
        doc.rect(25, 25, 545, 792).lineWidth(2).stroke('#0f172a');
        doc.rect(31, 31, 533, 780).lineWidth(0.75).stroke('#94a3b8');

        // แถบหัวปก
        doc.rect(31, 31, 533, 16).fill('#0284c7');
        doc.rect(31, 795, 533, 16).fill('#0284c7');

        doc.font('ThaiBold').fontSize(13).fillColor('#0369a1');
        doc.text(safeText('กรมชลประทาน  |  ฝ่ายติดตามและพยากรณ์สถานการณ์น้ำ'), 50, 120, { width: 495, align: 'center' });

        doc.moveTo(140, 148).lineTo(455, 148).lineWidth(1.5).stroke('#0284c7');

        doc.font('ThaiBold').fontSize(26).fillColor('#0f172a');
        doc.text(safeText('รายงานสรุปผลการตรวจสอบ'), 50, 220, { width: 495, align: 'center' });
        doc.text(safeText('และบำรุงรักษาสถานีโทรมาตร'), 50, 260, { width: 495, align: 'center' });

        doc.font('ThaiBold').fontSize(20).fillColor('#0284c7');
        doc.text(safeText(`ลุ่มน้ำ${basinLabel}`), 50, 325, { width: 495, align: 'center' });

        // กล่องข้อมูลสรุปบนหน้าปก
        doc.roundedRect(110, 390, 375, 125, 10).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.font('ThaiBold').fontSize(13).fillColor('#dc2626');
        doc.text(safeText(`งวดการตรวจสอบ : ${termDisplay}`), 125, 412, { width: 345, align: 'center' });
        doc.font('ThaiRegular').fontSize(12).fillColor('#334155');
        doc.text(safeText(`ปีงบประมาณ : ${contractYear || '-'}`), 125, 442, { width: 345, align: 'center' });
        doc.text(safeText(`จำนวนสถานีในรายงาน : ${stationBundle.length} สถานี`), 125, 466, { width: 345, align: 'center' });
        doc.text(safeText(`วันที่จัดทำรายงาน : ${reportDateStr}`), 125, 490, { width: 345, align: 'center' });

        doc.font('ThaiRegular').fontSize(11).fillColor('#475569');
        doc.text(safeText('โครงการบำรุงรักษาสถานีโทรมาตร (MA System)'), 50, 710, { width: 495, align: 'center' });
        doc.font('ThaiBold').fontSize(11).fillColor('#1e293b');
        doc.text(safeText('เสนอ คณะกรรมการตรวจรับพัสดุ'), 50, 732, { width: 495, align: 'center' });

        // ============================================================================
        // หน้า 2: สารบัญ (จองหน้าไว้ แล้วกลับมาเติมเลขหน้าจริงในขั้นตอนสุดท้าย)
        // ============================================================================
        doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
        const tocPageIndex = currentPageIndex();

        // ============================================================================
        // หน้า 3: รายงานสรุปภาพรวมสถานีโทรมาตร (KPI Summary + ตารางเมทริกซ์ 19 คอลัมน์)
        // ============================================================================
        doc.addPage({ size: 'A4', layout: 'portrait', margin: 25 });
        const summaryStartPageIdx = currentPageIndex();
        tocEntries.push({
            level: 1,
            title: `ส่วนที่ 1 รายงานสรุปภาพรวมสถานีโทรมาตร ลุ่มน้ำ${basinLabel}`,
            pageIndex: summaryStartPageIdx
        });

        doc.font('ThaiBold').fontSize(17).fillColor('#0f172a');
        doc.text(safeText(`รายงานสรุปสถานีโทรมาตร ลุ่มน้ำ${basinLabel}`), 25, 25, { width: 545, align: 'center' });
        doc.font('ThaiBold').fontSize(12).fillColor('#dc2626');
        doc.text(safeText(`งวดการตรวจสอบ : ${termDisplay}`), 25, 50, { width: 545, align: 'center' });

        // คำนวณตัวเลขสรุป 6 บรรทัด (ตรงตามตัวอย่างหน้า 3)
        const inspectedCount = stationBundle.length;
        const totalStationsVal = totalBasinStations > 0 ? totalBasinStations : inspectedCount;
        const maStationsVal = maStationCount > 0 ? maStationCount : inspectedCount;
        const cleanPassCount = stationBundle.filter(b => b.matrix.cleanOk).length;
        const calibPassCount = stationBundle.filter(b => b.matrix.calibWlOk && b.matrix.calibROk).length;
        const readyCount = stationBundle.filter(b => b.matrix.readyOk).length;

        const kpiRows = [
            { label: 'สถานีทั้งหมด', val: totalStationsVal, unit: 'สถานี' },
            { label: 'สถานีทำ MA', val: maStationsVal, unit: 'สถานี' },
            { label: 'ตรวจงาน MA', val: inspectedCount, unit: 'สถานี' },
            { spacer: true },
            { label: 'การทำความสะอาด กำจัดวัชพืชและแมลง(ผ่าน)', val: cleanPassCount, unit: 'สถานี' },
            { label: 'การตรวจสอบและสอบเทียบอุปกรณ์(ผ่าน)', val: calibPassCount, unit: 'สถานี' },
            { spacer: true },
            { label: 'พร้อมใช้งาน', val: readyCount, unit: 'สถานี' }
        ];

        const kpiX = 112;
        const kpiW = [260, 55, 55];
        const kpiTotalW = kpiW[0] + kpiW[1] + kpiW[2];
        let kpiY = 74;

        kpiRows.forEach(row => {
            const rh = row.spacer ? 12 : 18;
            doc.rect(kpiX, kpiY, kpiTotalW, rh).lineWidth(0.6).stroke('#94a3b8');
            doc.moveTo(kpiX + kpiW[0], kpiY).lineTo(kpiX + kpiW[0], kpiY + rh).stroke('#94a3b8');
            doc.moveTo(kpiX + kpiW[0] + kpiW[1], kpiY).lineTo(kpiX + kpiW[0] + kpiW[1], kpiY + rh).stroke('#94a3b8');
            if (!row.spacer) {
                doc.font('ThaiRegular').fontSize(9).fillColor('#0f172a');
                doc.text(safeText(row.label), kpiX + 6, kpiY + 3, { width: kpiW[0] - 10, align: 'left', lineBreak: false });
                doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
                doc.text(safeText(`${row.val}`), kpiX + kpiW[0], kpiY + 3, { width: kpiW[1], align: 'center', lineBreak: false });
                doc.font('ThaiRegular').fontSize(9).fillColor('#0f172a');
                doc.text(safeText(row.unit), kpiX + kpiW[0] + kpiW[1] + 6, kpiY + 3, { width: kpiW[2] - 8, align: 'left', lineBreak: false });
            }
            kpiY += rh;
        });

        // ตารางเมทริกซ์ 19 คอลัมน์ (หัวตารางแนวตั้งตรงตามตัวอย่างหน้า 3)
        const matrixHeaders = [
            'พร้อมใช้งาน', 'ความสะอาด', 'สอบเทียบ WL', 'สอบเทียบ R', 'ระบบไฟฟ้า',
            'RTU', 'Modem', 'PowerSupply', 'กล้อง CCTV', 'เครื่องวัดน้ำฝน',
            'เครื่องวัดระดับน้ำ', 'ท่อลม', 'สายสลิง', 'แบตเตอรี่',
            'ข้อมูลอุปกรณ์ผิด', 'อุปกรณ์ที่หายไป', 'งานเพิ่มเติม'
        ];
        const mStartX = 25;
        const mWidths = [24, 62, ...Array(17).fill(27)];
        const mX = [];
        let mAccX = mStartX;
        mWidths.forEach(w => { mX.push(mAccX); mAccX += w; });
        const mTotalW = mAccX - mStartX; // 545pt
        const mHeaderH = 92;

        const drawMatrixHeader = (yPos) => {
            doc.rect(mStartX, yPos, mTotalW, mHeaderH).fillAndStroke('#f8fafc', '#94a3b8');
            mX.forEach((x, idx) => {
                if (idx > 0) doc.moveTo(x, yPos).lineTo(x, yPos + mHeaderH).lineWidth(0.6).stroke('#94a3b8');
            });
            doc.font('ThaiBold').fontSize(8.5).fillColor('#0f172a');
            doc.text(safeText('ลำดับ'), mX[0], yPos + mHeaderH - 16, { width: mWidths[0], align: 'center' });
            doc.text(safeText('รหัส'), mX[1], yPos + mHeaderH - 16, { width: mWidths[1], align: 'center' });

            // วาดข้อความหัวตารางหมุนแนวตั้ง 90 องศา
            matrixHeaders.forEach((label, idx) => {
                const colIdx = idx + 2;
                const cellX = mX[colIdx];
                const cellW = mWidths[colIdx];
                doc.save();
                doc.translate(cellX + cellW / 2 - 4, yPos + mHeaderH - 5);
                doc.rotate(-90);
                doc.font('ThaiRegular').fontSize(8).fillColor('#0f172a');
                doc.text(safeText(label), 0, 0, { width: mHeaderH - 10, align: 'left', lineBreak: false });
                doc.restore();
            });
            return yPos + mHeaderH;
        };

        let mY = drawMatrixHeader(kpiY + 12);

        if (stationBundle.length === 0) {
            doc.rect(mStartX, mY, mTotalW, 28).stroke('#94a3b8');
            doc.font('ThaiRegular').fontSize(9.5).fillColor('#64748b');
            doc.text(safeText('ไม่พบข้อมูลการตรวจสอบสถานีตามเงื่อนไขที่เลือก'), mStartX, mY + 8, { width: mTotalW, align: 'center' });
        } else {
            const mRowH = 18;
            stationBundle.forEach((b, idx) => {
                if (mY + mRowH > 795) {
                    doc.addPage({ size: 'A4', layout: 'portrait', margin: 25 });
                    mY = drawMatrixHeader(30);
                }

                doc.rect(mStartX, mY, mTotalW, mRowH).lineWidth(0.5).stroke('#94a3b8');

                // ลำดับ + รหัสสถานี
                doc.font('ThaiRegular').fontSize(8).fillColor('#0f172a');
                doc.text(safeText(`${idx + 1}`), mX[0], mY + 4, { width: mWidths[0], align: 'center', lineBreak: false });
                doc.font('ThaiBold').fontSize(7.5).fillColor('#0f172a');
                doc.text(safeText(String(b.stCode).substring(0, 12)), mX[1] + 2, mY + 4, { width: mWidths[1] - 4, align: 'center', lineBreak: false });

                // 17 ช่องสถานะ ✓ / ✗ / - (ไม่มีอุปกรณ์ตามประเภทสถานี)
                b.matrix.columns.forEach((cellState, cIdx) => {
                    const colIdx = cIdx + 2;
                    const cx = mX[colIdx];
                    const cw = mWidths[colIdx];
                    if (cellState === null) {
                        doc.rect(cx + 0.4, mY + 0.4, cw - 0.8, mRowH - 0.8).fill('#f1f5f9');
                        doc.font('ThaiBold').fontSize(8.5).fillColor('#94a3b8');
                        doc.text('-', cx, mY + 3.5, { width: cw, align: 'center', lineBreak: false });
                    } else if (!cellState) {
                        doc.rect(cx + 0.4, mY + 0.4, cw - 0.8, mRowH - 0.8).fill('#ef4444');
                        drawCross(doc, cx + cw / 2, mY + mRowH / 2, 3.8, '#ffffff');
                    } else {
                        drawCheckmark(doc, cx + cw / 2, mY + mRowH / 2, 4.2, '#1e293b');
                    }
                });

                // เส้นแบ่งคอลัมน์
                mX.forEach((x, cIdx) => {
                    if (cIdx > 0) doc.moveTo(x, mY).lineTo(x, mY + mRowH).lineWidth(0.5).stroke('#94a3b8');
                });

                mY += mRowH;
            });
        }

        // ============================================================================
        // หน้า 4: ตารางสรุปรายละเอียดสภาพสถานี อุปกรณ์ที่ชำรุด หมายเหตุ ข้อคิดเห็นกรรมการ และผู้ตรวจสอบ
        // ============================================================================
        doc.addPage({ size: 'A4', layout: 'portrait', margin: 25 });
        const detailSummaryPageIdx = currentPageIndex();
        tocEntries.push({
            level: 2,
            title: `1.2 ตารางสรุปรายละเอียดสภาพสถานีและอุปกรณ์ที่ชำรุด`,
            pageIndex: detailSummaryPageIdx
        });

        doc.font('ThaiBold').fontSize(14).fillColor('#0f172a');
        doc.text(safeText(`ตารางสรุปรายละเอียดสภาพสถานีและอุปกรณ์ที่ชำรุด — ลุ่มน้ำ${basinLabel}`), 25, 24, { width: 545, align: 'center', lineBreak: false });
        doc.font('ThaiBold').fontSize(10).fillColor('#dc2626');
        doc.text(safeText(`งวดการตรวจสอบ : ${termDisplay}  |  จำนวนสถานีที่ตรวจ : ${stationBundle.length} สถานี`), 25, 44, { width: 545, align: 'center', lineBreak: false });

        const dStartX = 25;
        // ลำดับ | รหัสสถานี | ชื่อสถานี | พร้อมใช้งาน | ความสะอาด | อุปกรณ์ที่ชำรุด | หมายเหตุ | ข้อคิดเห็นกรรมการ | ผู้ตรวจสอบ (รวม 545pt)
        const dWidths = [22, 48, 86, 50, 46, 104, 65, 67, 57];
        const dHeaders = ['ลำดับ', 'รหัสสถานี', 'ชื่อสถานี', 'พร้อมใช้งาน', 'ความสะอาด', 'อุปกรณ์ที่ชำรุด', 'หมายเหตุ', 'ข้อคิดเห็นกรรมการ', 'ผู้ตรวจสอบ'];
        const dX = [];
        let dAccX = dStartX;
        dWidths.forEach(w => { dX.push(dAccX); dAccX += w; });
        const dTotalW = dAccX - dStartX;

        const drawDetailSummaryHeader = (yPos) => {
            const hh = 24;
            doc.rect(dStartX, yPos, dTotalW, hh).fillAndStroke('#f1f5f9', '#334155');
            dX.forEach((x, idx) => {
                if (idx > 0) doc.moveTo(x, yPos).lineTo(x, yPos + hh).lineWidth(0.7).stroke('#334155');
            });
            doc.font('ThaiBold').fontSize(7.1).fillColor('#0f172a');
            dHeaders.forEach((lbl, idx) => {
                doc.text(safeText(lbl), dX[idx] + 1, yPos + 7.5, { width: dWidths[idx] - 2, align: 'center', lineBreak: false });
            });
            return yPos + hh;
        };

        let dY = drawDetailSummaryHeader(64);

        if (stationBundle.length === 0) {
            doc.rect(dStartX, dY, dTotalW, 28).lineWidth(0.6).stroke('#94a3b8');
            doc.font('ThaiRegular').fontSize(9).fillColor('#64748b');
            doc.text(safeText('ไม่พบข้อมูลการตรวจสอบสถานีตามเงื่อนไขที่เลือก'), dStartX, dY + 8, { width: dTotalW, align: 'center' });
        } else {
            stationBundle.forEach((b, idx) => {
                const readyLabel = b.matrix.readyOk ? 'ใช้ได้' : 'ใช้ไม่ได้';
                const cleanLabel = b.matrix.cleanOk ? 'ผ่าน' : 'ไม่ผ่าน';
                const inspectorLabel = b.inspectorName || '-';

                doc.font('ThaiRegular').fontSize(7.4);
                const hName = doc.heightOfString(safeText(b.stName), { width: dWidths[2] - 6 });
                const hBroken = doc.heightOfString(safeText(b.brokenEquipText), { width: dWidths[5] - 6 });
                const hNote = doc.heightOfString(safeText(b.noteText), { width: dWidths[6] - 6 });
                const hComm = doc.heightOfString(safeText(b.committeeNoteText), { width: dWidths[7] - 6 });
                const hInsp = doc.heightOfString(safeText(inspectorLabel), { width: dWidths[8] - 6 });

                const rowH = Math.max(22, Math.ceil(Math.max(hName, hBroken, hNote, hComm, hInsp) + 10));

                if (dY + rowH > 792) {
                    doc.addPage({ size: 'A4', layout: 'portrait', margin: 25 });
                    dY = drawDetailSummaryHeader(28);
                }

                // แถบสีสลับบางๆ อ่านง่าย
                if (idx % 2 === 1) {
                    doc.rect(dStartX, dY, dTotalW, rowH).fill('#fafafa');
                }
                doc.rect(dStartX, dY, dTotalW, rowH).lineWidth(0.6).stroke('#64748b');
                dX.forEach((x, cIdx) => {
                    if (cIdx > 0) doc.moveTo(x, dY).lineTo(x, dY + rowH).lineWidth(0.5).stroke('#94a3b8');
                });

                const padTop = 5;
                // 0. ลำดับ
                doc.font('ThaiRegular').fontSize(7.5).fillColor('#0f172a');
                doc.text(safeText(`${idx + 1}`), dX[0] + 2, dY + padTop, { width: dWidths[0] - 4, align: 'center' });
                // 1. รหัสสถานี
                doc.font('ThaiBold').fontSize(7.5).fillColor('#0f172a');
                doc.text(safeText(b.stCode), dX[1] + 2, dY + padTop, { width: dWidths[1] - 4, align: 'center' });
                // 2. ชื่อสถานี
                doc.font('ThaiRegular').fontSize(7.4).fillColor('#1e293b');
                doc.text(safeText(b.stName), dX[2] + 3, dY + padTop, { width: dWidths[2] - 6, align: 'left' });
                // 3. พร้อมใช้งาน
                doc.font('ThaiBold').fontSize(7.5).fillColor(b.matrix.readyOk ? '#15803d' : '#dc2626');
                doc.text(safeText(readyLabel), dX[3] + 2, dY + padTop, { width: dWidths[3] - 4, align: 'center' });
                // 4. ความสะอาด
                doc.font('ThaiBold').fontSize(7.5).fillColor(b.matrix.cleanOk ? '#15803d' : '#dc2626');
                doc.text(safeText(cleanLabel), dX[4] + 2, dY + padTop, { width: dWidths[4] - 4, align: 'center' });
                // 5. อุปกรณ์ที่ชำรุด
                doc.font(b.brokenEquipText !== '-' ? 'ThaiBold' : 'ThaiRegular').fontSize(7.3).fillColor(b.brokenEquipText !== '-' ? '#b91c1c' : '#64748b');
                doc.text(safeText(b.brokenEquipText), dX[5] + 3, dY + padTop, { width: dWidths[5] - 6, align: b.brokenEquipText === '-' ? 'center' : 'left' });
                // 6. หมายเหตุ
                doc.font('ThaiRegular').fontSize(7.3).fillColor('#334155');
                doc.text(safeText(b.noteText), dX[6] + 3, dY + padTop, { width: dWidths[6] - 6, align: b.noteText === '-' ? 'center' : 'left' });
                // 7. ข้อคิดเห็นกรรมการ
                doc.font('ThaiRegular').fontSize(7.3).fillColor('#334155');
                doc.text(safeText(b.committeeNoteText), dX[7] + 3, dY + padTop, { width: dWidths[7] - 6, align: b.committeeNoteText === '-' ? 'center' : 'left' });
                // 8. ผู้ตรวจสอบ
                doc.font('ThaiBold').fontSize(7.1).fillColor('#0369a1');
                doc.text(safeText(inspectorLabel), dX[8] + 3, dY + padTop, { width: dWidths[8] - 6, align: 'center' });

                dY += rowH;
            });
        }

        // ============================================================================
        // รายละเอียดแต่ละสถานี (หน้า 5+: แบบฟอร์มตรวจรับ, สอบเทียบ, ประวัติครุภัณฑ์, อุปกรณ์ที่หายไป)
        // ============================================================================
        if (stationBundle.length > 0) {
            tocEntries.push({
                level: 1,
                title: 'ส่วนที่ 2 รายละเอียดผลการตรวจสอบรายสถานี',
                pageIndex: null
            });
        }

        // ฟังก์ชันช่วยวาดหน้าสอบเทียบ (ใช้ได้ทั้งสถานีที่มีผลตรวจและสถานีที่มีเฉพาะผลสอบเทียบ)
        const renderCalibrationPages = async (calibDoc, stCode, stFlags, fallbackInspectorName = '') => {
            if (!calibDoc) return;
            const calibDate = calibDoc.timestamp || calibDoc.createdAt || new Date();
            const calibratorDisplay = String(calibDoc.inspector_name || fallbackInspectorName || '').trim() || '-';
            const hasWlData = Boolean(calibDoc.myData4 || calibDoc.myData5 || calibDoc.myData6 || calibDoc.myFileUrl || calibDoc.myFileUrl2 || calibDoc.myFileUrl3);
            const hasRainData = Boolean(calibDoc.myData11 || calibDoc.myData12 || calibDoc.myData13 || calibDoc.myFileUrl7 || calibDoc.myFileUrl8);
            const showWl = (stFlags ? stFlags.hasWL : true) || hasWlData;
            const showRain = (stFlags ? stFlags.hasR : true) || hasRainData;

            // ดึงรูปสอบเทียบของสถานีนี้ล่วงหน้าแบบขนาน
            await prefetchImages([
                calibDoc.myFileUrl, calibDoc.myFileUrl2, calibDoc.myFileUrl3,
                calibDoc.myFileUrl4, calibDoc.myFileUrl5, calibDoc.myFileUrl6,
                calibDoc.myFileUrl7, calibDoc.myFileUrl8
            ]);

            doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });

            let curSectionY = 30;
            if (showWl) {
                doc.font('ThaiBold').fontSize(12.5).fillColor('#0f172a');
                doc.text(safeText(`1. สอบเทียบเซ็นเซอร์อุปกรณ์ตรวจวัดระดับน้ำ สถานี “${calibDoc.myData1 || stCode}”`), 40, curSectionY, { width: 515, lineBreak: false });
                doc.font('ThaiRegular').fontSize(9.5).fillColor('#1e293b');
                doc.text(safeText(`วันที่บันทึกค่า: ${getThaiDate(calibDate)}  |  ครั้งที่ 1 เวลา ${getThaiTime(calibDate)} น.  |  ผู้สอบเทียบ: ${calibratorDisplay}`), 40, curSectionY + 19, { width: 515, lineBreak: false });

                let cY = curSectionY + 38;
                doc.rect(40, cY, 171, 20).stroke('#334155');
                doc.rect(211, cY, 171, 20).stroke('#334155');
                doc.rect(382, cY, 171, 20).stroke('#334155');
                doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
                doc.text(safeText('รูปที่ 1 ค่าแผ่นวัดระดับน้ำ'), 40, cY + 4, { width: 171, align: 'center' });
                doc.text(safeText('รูปที่ 2 ค่า RTU'), 211, cY + 4, { width: 171, align: 'center' });
                doc.text(safeText('รูปที่ 3 Website'), 382, cY + 4, { width: 171, align: 'center' });

                cY += 20;
                doc.rect(40, cY, 171, 130).stroke('#334155');
                doc.rect(211, cY, 171, 130).stroke('#334155');
                doc.rect(382, cY, 171, 130).stroke('#334155');
                await renderImageBox(calibDoc.myFileUrl, 40, cY, 171, 130);
                await renderImageBox(calibDoc.myFileUrl2, 211, cY, 171, 130);
                await renderImageBox(calibDoc.myFileUrl3, 382, cY, 171, 130);

                cY += 130;
                doc.rect(40, cY, 171, 22).stroke('#334155');
                doc.rect(211, cY, 171, 22).stroke('#334155');
                doc.rect(382, cY, 171, 22).stroke('#334155');
                doc.font('ThaiBold').fontSize(10).fillColor('#dc2626');
                doc.text(safeText(`${calibDoc.myData4 || '-'} ม.รสม.`), 40, cY + 5, { width: 171, align: 'center' });
                doc.text(safeText(`${calibDoc.myData5 || '-'} ม.รสม.`), 211, cY + 5, { width: 171, align: 'center' });
                doc.text(safeText(`${calibDoc.myData6 || '-'} ม.รสม.`), 382, cY + 5, { width: 171, align: 'center' });

                cY += 28;
                doc.font('ThaiBold').fontSize(10).fillColor('#0f172a');
                doc.text(safeText(`หมายเหตุ : ${calibDoc.myData7 || '-'}`), 40, cY, { width: 515 });
                curSectionY = 342;
            }

            if (showRain) {
                let rY = curSectionY;
                const rainNo = showWl ? '2.' : '1.';
                doc.font('ThaiBold').fontSize(12.5).fillColor('#0f172a');
                doc.text(safeText(`${rainNo} สอบเทียบเซ็นเซอร์อุปกรณ์ตรวจวัดค่าน้ำฝน สถานี “${calibDoc.myData1 || stCode}”`), 40, rY, { width: 515, lineBreak: false });
                doc.font('ThaiRegular').fontSize(9.5).fillColor('#1e293b');
                doc.text(safeText(`วันที่บันทึกค่า: ${getThaiDate(calibDate)}  |  เวลา ${getThaiTime(calibDate)} น.  |  ผู้สอบเทียบ: ${calibratorDisplay}`), 40, rY + 19, { width: 515, lineBreak: false });
                doc.text(safeText(`จำนวนเคาะจากกระบอกน้ำฝน ${calibDoc.myData11 || '-'} ครั้ง`), 40, rY + 36, { width: 515, lineBreak: false });

                rY += 58;
                doc.rect(40, rY, 256, 20).stroke('#334155');
                doc.rect(296, rY, 256, 20).stroke('#334155');
                doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
                doc.text(safeText('รูปที่ 1 ค่า RTU'), 40, rY + 4, { width: 256, align: 'center' });
                doc.text(safeText('รูปที่ 2 ค่า Website'), 296, rY + 4, { width: 256, align: 'center' });

                rY += 20;
                doc.rect(40, rY, 256, 195).stroke('#334155');
                doc.rect(296, rY, 256, 195).stroke('#334155');
                await renderImageBox(calibDoc.myFileUrl7, 40, rY, 256, 195);
                await renderImageBox(calibDoc.myFileUrl8, 296, rY, 256, 195);

                rY += 195;
                doc.rect(40, rY, 256, 22).stroke('#334155');
                doc.rect(296, rY, 256, 22).stroke('#334155');
                doc.font('ThaiBold').fontSize(10).fillColor('#dc2626');
                doc.text(safeText(`${calibDoc.myData12 || '-'} มม.`), 40, rY + 5, { width: 256, align: 'center' });
                doc.text(safeText(`${calibDoc.myData13 || '-'} มม.`), 296, rY + 5, { width: 256, align: 'center' });

                rY += 28;
                doc.font('ThaiBold').fontSize(10).fillColor('#0f172a');
                doc.text(safeText(`หมายเหตุ : ${calibDoc.myData14 || '-'}`), 40, rY, { width: 515 });
            }

            // หากมีการสอบเทียบระดับน้ำ ครั้งที่ 2 แนบต่ออีก 1 หน้าเพื่อไม่ให้ข้อมูลหาย
            const hasRound2 = Boolean(calibDoc.myData8 || calibDoc.myData9 || calibDoc.myData10 || calibDoc.myFileUrl4 || calibDoc.myFileUrl5 || calibDoc.myFileUrl6);
            if (showWl && hasRound2) {
                doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                doc.font('ThaiBold').fontSize(12.5).fillColor('#0f172a');
                doc.text(safeText(`1. สอบเทียบเซ็นเซอร์อุปกรณ์ตรวจวัดระดับน้ำ (ครั้งที่ 2) สถานี “${calibDoc.myData1 || stCode}”`), 40, 34, { width: 515, lineBreak: false });
                doc.font('ThaiRegular').fontSize(9.5).fillColor('#1e293b');
                doc.text(safeText(`วันที่บันทึกค่า: ${getThaiDate(calibDate)}  |  ครั้งที่ 2 เวลา ${getThaiTime(calibDate, 10)} น.  |  ผู้สอบเทียบ: ${calibratorDisplay}`), 40, 54, { width: 515, lineBreak: false });

                let r2Y = 78;
                doc.rect(40, r2Y, 171, 20).stroke('#334155');
                doc.rect(211, r2Y, 171, 20).stroke('#334155');
                doc.rect(382, r2Y, 171, 20).stroke('#334155');
                doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
                doc.text(safeText('รูปที่ 1 ค่าแผ่นวัดระดับน้ำ'), 40, r2Y + 4, { width: 171, align: 'center' });
                doc.text(safeText('รูปที่ 2 ค่า RTU'), 211, r2Y + 4, { width: 171, align: 'center' });
                doc.text(safeText('รูปที่ 3 Website'), 382, r2Y + 4, { width: 171, align: 'center' });

                r2Y += 20;
                doc.rect(40, r2Y, 171, 150).stroke('#334155');
                doc.rect(211, r2Y, 171, 150).stroke('#334155');
                doc.rect(382, r2Y, 171, 150).stroke('#334155');
                await renderImageBox(calibDoc.myFileUrl4, 40, r2Y, 171, 150);
                await renderImageBox(calibDoc.myFileUrl5, 211, r2Y, 171, 150);
                await renderImageBox(calibDoc.myFileUrl6, 382, r2Y, 171, 150);

                r2Y += 150;
                doc.rect(40, r2Y, 171, 24).stroke('#334155');
                doc.rect(211, r2Y, 171, 24).stroke('#334155');
                doc.rect(382, r2Y, 171, 24).stroke('#334155');
                doc.font('ThaiBold').fontSize(10).fillColor('#dc2626');
                doc.text(safeText(`${calibDoc.myData8 || '-'} ม.รสม.`), 40, r2Y + 6, { width: 171, align: 'center' });
                doc.text(safeText(`${calibDoc.myData9 || '-'} ม.รสม.`), 211, r2Y + 6, { width: 171, align: 'center' });
                doc.text(safeText(`${calibDoc.myData10 || '-'} ม.รสม.`), 382, r2Y + 6, { width: 171, align: 'center' });
            }
        };

        for (let sIdx = 0; sIdx < stationBundle.length; sIdx++) {
            const bundle = stationBundle[sIdx];
            const { item, stCode, stName, stBasin, itemPNum, equipDoc, torDoc, calibDoc, matrix, inspectorName, inspectorRole, equipInspectorName, equipInspectorRole, torInspectorName, calibratorName } = bundle;

            // ------------------------------------------------------------------------
            // หน้า 5+ (ต่อสถานี): แบบฟอร์มบันทึกผลการตรวจสอบอุปกรณ์สนามและตรวจรับงานรายสถานี
            // ------------------------------------------------------------------------
            doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
            tocEntries.push({
                level: 2,
                title: `2.${sIdx + 1} สถานี ${stCode} — ${stName}`,
                pageIndex: currentPageIndex()
            });

            // กรอบหัวกระดาษทางการ (แก้ปัญหาข้อความทับกัน 100%)
            doc.rect(30, 24, 535, 44).fillAndStroke('#f8fafc', '#1e293b');
            doc.font('ThaiBold').fontSize(11.5).fillColor('#0f172a');
            doc.text(safeText('แบบฟอร์มบันทึกผลการตรวจสอบอุปกรณ์สนามและตรวจรับงานรายสถานี (สำหรับคณะกรรมการ)'), 34, 29, { width: 527, align: 'center', lineBreak: false });
            doc.font('ThaiRegular').fontSize(8.5).fillColor('#334155');
            doc.text(safeText(`โครงการบำรุงรักษาสถานีโทรมาตร กรมชลประทาน  |  งวดงาน: ${item.saya || `งวดที่${itemPNum}`}  |  วันที่ตรวจ: ${getThaiDate(item.timestamp || item.createdAt)}`), 34, 48, { width: 527, align: 'center', lineBreak: false });

            // กล่องข้อมูลสถานี + ชื่อจริง-นามสกุลจริงผู้ตรวจสอบ
            let yPos = 73;
            doc.rect(30, yPos, 535, 50).lineWidth(0.75).stroke('#94a3b8');
            const stFlags = matrix.sensorFlags || getStationSensorFlags(stCode);
            const stTypeShort = stFlags.type === 'NONE' ? 'สถานีพิเศษ' : stFlags.type;
            doc.font('ThaiBold').fontSize(9).fillColor('#0f172a');
            doc.text(safeText(`รหัสสถานี: ${stCode} (${stTypeShort})`), 38, yPos + 5, { width: 138, height: 13, ellipsis: true });
            doc.text(safeText(`ชื่อสถานี: ${String(stName).substring(0, 32)}`), 178, yPos + 5, { width: 192, height: 13, ellipsis: true });
            doc.text(safeText(`กลุ่มลุ่มน้ำ: ${stBasin}`), 372, yPos + 5, { width: 188, height: 13, ellipsis: true });

            doc.font('ThaiRegular').fontSize(8).fillColor('#334155');
            const fmtCoord = (v) => {
                const n = Number(v);
                return Number.isFinite(n) && String(v).trim() !== '' ? n.toFixed(6) : String(v || '').trim();
            };
            const latLonStr = (item.lat && item.lon) ? `${fmtCoord(item.lat)}, ${fmtCoord(item.lon)}` : 'ไม่ระบุ';
            const addrText = String(item.geoAddress || '-').replace(/\s+/g, ' ').trim();
            doc.text(safeText(`พิกัด GPS: ${latLonStr}  |  สถานที่: ${addrText}`), 38, yPos + 20, { width: 520, height: 12, ellipsis: true });

            // ผู้ตรวจสอบสถานี = ชื่อคนตรวจจากไฟล์ mam_equipment.html | ผู้สอบเทียบ = ชื่อคนทำจากไฟล์ tor_inspection.html
            const stationInspectorName = equipInspectorName || inspectorName || '';
            const stationInspectorRole = equipInspectorName ? equipInspectorRole : inspectorRole;
            const inspectorDisplay = stationInspectorName
                ? `${stationInspectorName}${stationInspectorRole ? ` (${stationInspectorRole})` : ''}`
                : '-';
            const calibPersonDisplay = torInspectorName || calibratorName || '-';
            doc.font('ThaiBold').fontSize(8).fillColor('#0369a1');
            doc.text(safeText(`ผู้ตรวจสอบสถานี: ${inspectorDisplay}   |   ผู้สอบเทียบ: ${calibPersonDisplay}`), 38, yPos + 34, { width: 520, height: 12, ellipsis: true });

            // ส่วนที่ 1: ตารางผลการตรวจสอบสภาพสถานีและอุปกรณ์สนาม (ข้อหลักตามประเภทสถานี + อุปกรณ์จาก MAM แบ่งซ้าย-ขวา)
            yPos = 128;
            doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
            doc.text(safeText('1. ผลการตรวจสอบสภาพสถานีและอุปกรณ์สนาม (ข้อมูลจากระบบตรวจอุปกรณ์สนาม)'), 30, yPos);
            yPos += 14;

            const checklistRows = [
                { name: 'ความสะอาด', status: matrix.cleanOk ? 'ผ่าน' : 'ไม่ผ่าน', isBad: !matrix.cleanOk, isWrongInfo: false }
            ];
            if (stFlags.hasWL) {
                checklistRows.push({ name: 'สอบเทียบระดับน้ำ (WL)', status: matrix.calibWlOk ? 'ผ่าน' : 'ไม่ผ่าน', isBad: !matrix.calibWlOk, isWrongInfo: false });
            }
            if (stFlags.hasR) {
                checklistRows.push({ name: 'สอบเทียบน้ำฝน (R)', status: matrix.calibROk ? 'ผ่าน' : 'ไม่ผ่าน', isBad: !matrix.calibROk, isWrongInfo: false });
            }

            // ดึงรายการอุปกรณ์จาก collection equipmentchecks เท่านั้น (ไม่ fallback ไป mam_equipment ดิบ)
            const activeEquipItems = Array.isArray(matrix.mamItems) ? matrix.mamItems : [];

            if (activeEquipItems.length > 0) {
                activeEquipItems.slice(0, 27).forEach(eq => {
                    const normSt = normalizeEquipStatus(getEquipSavedStatus(eq), eq);
                    const labelParts = [eq.category || '-'];
                    if (eq.model && eq.model !== '-') labelParts.push(`(${String(eq.model).substring(0, 14)})`);
                    if (eq.is_added_missing) labelParts.push('[เพิ่มใหม่]');
                    checklistRows.push({
                        name: labelParts.join(' '),
                        status: normSt,
                        isBad: isEquipItemBroken(eq),
                        isWrongInfo: !eq.is_added_missing && (normSt === 'แก้ไขข้อมูล' || eq.is_wrong_info === true)
                    });
                });
            } else if (equipmentMap && item.source_type !== 'mam_unified' && item.source_type !== 'app_unified') {
                Object.keys(equipmentMap)
                    .filter(k => !['clean', 'wl', 'wl1', 'r'].includes(k))
                    .slice(0, 27)
                    .forEach(k => {
                        const broken = isBrokenValue(item[k]);
                        checklistRows.push({
                            name: equipmentMap[k],
                            status: broken ? 'ชำรุด' : 'ปกติ',
                            isBad: broken,
                            isWrongInfo: false
                        });
                    });
            }

            const totalRows = checklistRows.length;
            const halfRows = Math.max(Math.ceil(totalRows / 2), 1);
            const cRowH = 12.8;
            let hasAnyStar = false;

            const drawEquipCol = (startXPos, startYPos, rowsSlice, startNum) => {
                doc.rect(startXPos, startYPos, 264, 16).fillAndStroke('#f1f5f9', '#334155');
                doc.moveTo(startXPos + 28, startYPos).lineTo(startXPos + 28, startYPos + 16).stroke('#334155');
                doc.moveTo(startXPos + 196, startYPos).lineTo(startXPos + 196, startYPos + 16).stroke('#334155');
                doc.font('ThaiBold').fontSize(7.5).fillColor('#0f172a');
                doc.text(safeText('ลำดับ'), startXPos, startYPos + 3, { width: 28, align: 'center' });
                doc.text(safeText('รายการตรวจสอบ'), startXPos + 32, startYPos + 3, { width: 162, align: 'left' });
                doc.text(safeText('ผลการตรวจสอบ'), startXPos + 196, startYPos + 3, { width: 68, align: 'center' });

                let curY = startYPos + 16;
                rowsSlice.forEach((r, i) => {
                    doc.rect(startXPos, curY, 264, cRowH).lineWidth(0.5).stroke('#94a3b8');
                    doc.moveTo(startXPos + 28, curY).lineTo(startXPos + 28, curY + cRowH).stroke('#94a3b8');
                    doc.moveTo(startXPos + 196, curY).lineTo(startXPos + 196, curY + cRowH).stroke('#94a3b8');

                    doc.font('ThaiRegular').fontSize(7.2).fillColor('#0f172a');
                    doc.text(safeText(`${startNum + i + 1}`), startXPos, curY + 2, { width: 28, align: 'center', lineBreak: false });

                    const maxNameLen = r.isWrongInfo ? 28 : 34;
                    const displayName = String(r.name || '-').substring(0, maxNameLen);
                    doc.text(safeText(displayName), startXPos + 31, curY + 2, { width: r.isWrongInfo ? 150 : 162, align: 'left', lineBreak: false });

                    if (r.isWrongInfo) {
                        hasAnyStar = true;
                        drawRedStar(doc, startXPos + 188, curY + cRowH / 2, 4, '#ef4444');
                    }

                    const statusColor = r.isBad ? '#dc2626' : (r.isWrongInfo ? '#d97706' : '#15803d');
                    doc.font('ThaiBold').fontSize(7.2).fillColor(statusColor);
                    doc.text(safeText(r.status), startXPos + 196, curY + 2, { width: 68, align: 'center', lineBreak: false });

                    curY += cRowH;
                });
                return curY;
            };

            const leftEnd = drawEquipCol(30, yPos, checklistRows.slice(0, halfRows), 0);
            const rightEnd = drawEquipCol(301, yPos, checklistRows.slice(halfRows), halfRows);
            yPos = Math.max(leftEnd, rightEnd) + 4;

            if (hasAnyStar) {
                drawRedStar(doc, 36, yPos + 5, 3.8, '#ef4444');
                doc.font('ThaiBold').fontSize(7.2).fillColor('#dc2626');
                doc.text(safeText('หมายเหตุ: สัญลักษณ์ดาวแดง หมายถึง ข้อมูลยี่ห้อ/รุ่น/S/N ในทะเบียน MAM ไม่ตรงกับหน้างาน (ต้องแก้ไขข้อมูล)'), 44, yPos + 1);
                yPos += 13;
            }

            // ส่วนงานเพิ่มเติม (Extra TOR Tasks — ตรงตามตัวอย่างหน้า 4)
            yPos += 4;
            doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
            doc.text(safeText('2. งานเพิ่มเติม (ตามข้อกำหนด TOR)'), 30, yPos);
            yPos += 13;

            const drawExtraHeader = (ey) => {
                doc.rect(30, ey, 535, 15).fillAndStroke('#f1f5f9', '#334155');
                doc.moveTo(62, ey).lineTo(62, ey + 15).stroke('#334155');
                doc.moveTo(475, ey).lineTo(475, ey + 15).stroke('#334155');
                doc.font('ThaiBold').fontSize(7.5).fillColor('#0f172a');
                doc.text(safeText('ลำดับ'), 30, ey + 3, { width: 32, align: 'center' });
                doc.text(safeText('รายการตรวจสอบ'), 68, ey + 3, { width: 400, align: 'left' });
                doc.text(safeText('ผลการตรวจสอบ'), 475, ey + 3, { width: 90, align: 'center' });
                return ey + 15;
            };

            yPos = drawExtraHeader(yPos);
            const extraList = matrix.extraEvals || [];
            if (extraList.length === 0) {
                doc.rect(30, yPos, 535, 14).lineWidth(0.5).stroke('#94a3b8');
                doc.font('ThaiRegular').fontSize(7.5).fillColor('#64748b');
                doc.text(safeText('- ไม่มีรายการงานเพิ่มเติมในงวดนี้ -'), 30, yPos + 3, { width: 535, align: 'center' });
                yPos += 14;
            } else {
                const exRowH = 13.2;
                extraList.forEach((ev, eIdx) => {
                    if (yPos + exRowH > 780) {
                        doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                        yPos = drawExtraHeader(30);
                    }
                    const resText = ev.result || 'ผ่าน';
                    const isExFail = isBrokenValue(resText);
                    const isExWait = resText === 'รอดำเนินการ' || resText === 'รอแก้ไข';

                    doc.rect(30, yPos, 535, exRowH).lineWidth(0.5).stroke('#94a3b8');
                    doc.moveTo(62, yPos).lineTo(62, yPos + exRowH).stroke('#94a3b8');
                    doc.moveTo(475, yPos).lineTo(475, yPos + exRowH).stroke('#94a3b8');

                    doc.font('ThaiRegular').fontSize(7.3).fillColor('#0f172a');
                    doc.text(safeText(`${eIdx + 1}`), 30, yPos + 2, { width: 32, align: 'center', lineBreak: false });
                    doc.text(safeText(String(ev.task_name || '-').substring(0, 95)), 66, yPos + 2, { width: 405, align: 'left', lineBreak: false });

                    doc.font('ThaiBold').fontSize(7.3).fillColor(isExFail ? '#dc2626' : (isExWait ? '#d97706' : '#15803d'));
                    doc.text(safeText(resText), 475, yPos + 2, { width: 90, align: 'center', lineBreak: false });
                    yPos += exRowH;
                });
            }

            // ตรวจพื้นที่สำหรับกล่องหมายเหตุ + รูปถ่าย 4 รูป + ลายเซ็น
            if (yPos + 210 > 805) {
                doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                yPos = 30;
            }

            // กล่องหมายเหตุ (สีเทาอ่อนตามตัวอย่างหน้า 4)
            yPos += 8;
            const noteParts = [];
            if (item.note && item.note !== '-') noteParts.push(`ผู้ตรวจสอบ: ${item.note}`);
            const commNote = item.note2 && item.note2 !== '-' ? item.note2 : (torDoc && torDoc.committee_note ? torDoc.committee_note : '');
            if (commNote && commNote !== '-') noteParts.push(`กรรมการ: ${commNote}`);
            const combinedNote = noteParts.join('  |  ') || '-';

            doc.rect(30, yPos, 535, 34).fillAndStroke('#e2e8f0', '#cbd5e1');
            doc.font('ThaiBold').fontSize(8.2).fillColor('#1e293b');
            doc.text(safeText(`หมายเหตุ : `), 38, yPos + 6, { width: 518, continued: true })
               .font('ThaiRegular').text(safeText(combinedNote.substring(0, 170)), { width: 518, height: 24, ellipsis: true });
            yPos += 42;

            // ส่วนที่ 3: ประมวลภาพถ่าย 4 รูป (เลือกเฉพาะ 4 รูปแรก เรียงลำดับจากรูปแรกไปรูปสุดท้ายที่อัปโหลด)
            doc.font('ThaiBold').fontSize(9.5).fillColor('#0f172a');
            doc.text(safeText('3. ประมวลภาพถ่ายการปฏิบัติงานและตรวจสอบอุปกรณ์ประจำสถานี'), 30, yPos);
            yPos += 14;

            const photos = getOrderedFirst4Photos(item.photos);
            const photoUrls = photos.map(ph => typeof ph === 'string'
                ? ph
                : (ph ? (ph.thumbnailUrl || ph.webViewLink || ph.url || (ph.fileId ? `/api/images/${ph.fileId}` : '')) : ''));
            await prefetchImages(photoUrls);

            const boxW = 128;
            const boxH = 82;
            for (let pIdx = 0; pIdx < 4; pIdx++) {
                const bx = 30 + pIdx * (boxW + 7.5);
                doc.rect(bx, yPos, boxW, boxH).lineWidth(0.75).stroke('#94a3b8');
                const phUrl = photoUrls[pIdx] || '';
                await renderImageBox(phUrl, bx, yPos, boxW, boxH, `รูปประกอบที่ ${pIdx + 1}`);
            }

            yPos += boxH + 14;

            // ช่องลงนามคณะกรรมการตรวจรับพัสดุ (ใส่ชื่อจริง-นามสกุลจริงผู้ตรวจสอบอัตโนมัติในช่องที่ 3 หากมี)
            const sigW = 170;
            const sigPositions = [35, 212, 390];
            const sigRoles = ['ประธานกรรมการตรวจรับพัสดุ', 'กรรมการตรวจรับพัสดุ', inspectorRole || 'กรรมการหรือตัวแทนกรรมการ'];
            sigPositions.forEach((sx, idx) => {
                doc.font('ThaiRegular').fontSize(8).fillColor('#0f172a');
                doc.text(safeText('ลงชื่อ ......................................................'), sx, yPos + 6, { width: sigW, align: 'center' });
                const printedName = (idx === 2 && inspectorName)
                    ? `( ${inspectorName} )`
                    : '( ...................................................... )';
                doc.font(idx === 2 && inspectorName ? 'ThaiBold' : 'ThaiRegular').fontSize(8).fillColor('#0f172a');
                doc.text(safeText(printedName), sx, yPos + 22, { width: sigW, align: 'center' });
                doc.font('ThaiBold').fontSize(8).text(safeText(sigRoles[idx]), sx, yPos + 37, { width: sigW, align: 'center' });
                doc.font('ThaiRegular').fontSize(7.5).text(safeText('วันที่ ......... / ......................... / .............'), sx, yPos + 51, { width: sigW, align: 'center' });
            });

            // ------------------------------------------------------------------------
            // รายงานสอบเทียบระดับน้ำ + น้ำฝน (กรองตามประเภทสถานีและแสดงชื่อจริงผู้สอบเทียบ)
            // ------------------------------------------------------------------------
            if (calibDoc) {
                await renderCalibrationPages(calibDoc, stCode, stFlags, torInspectorName || inspectorName);
            }

            // ------------------------------------------------------------------------
            // ตารางประวัติครุภัณฑ์ประจำสถานี (แนวตั้ง A4 รายงวด + เฉพาะชุดอุปกรณ์ที่ติดตั้งล่าสุดตามวันเวลาติดตั้ง)
            // ------------------------------------------------------------------------
            doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });

            doc.font('ThaiBold').fontSize(10.5).fillColor('#0f172a');
            doc.text(safeText('ตารางประวัติครุภัณฑ์และผลการตรวจสอบอุปกรณ์ประจำสถานี (เฉพาะชุดที่ติดตั้งล่าสุด)'), 30, 18, { width: 535, align: 'center', lineBreak: false });
            doc.font('ThaiRegular').fontSize(8.2).fillColor('#334155');
            const eqInspSuffix = equipInspectorName ? `  |  ผู้ตรวจ: ${equipInspectorName}` : '';
            doc.text(safeText(`สถานี ${stCode} (${String(stName).substring(0, 32)})  |  ลุ่มน้ำ: ${stBasin}  |  ปีงบ: ${contractYear || item.contractYear || '-'}  |  งวด ${itemPNum}${eqInspSuffix}`), 30, 34, { width: 535, align: 'center', lineBreak: false });

            // ดึงข้อมูลตารางประวัติครุภัณฑ์ตรงจาก collection equipmentchecks เท่านั้น และคัดเฉพาะชุดอุปกรณ์ที่ติดตั้งล่าสุดตามวันเวลาติดตั้ง
            const chkItemsSourceRaw = (equipDoc && Array.isArray(equipDoc.items)) ? equipDoc.items : (matrix.mamItems || []);
            const latestHistoryEquipItems = filterLatestEquipmentSetForHistory(chkItemsSourceRaw, matrix);

            const hStartX = 30;
            const hWidths = [26, 134, 72, 78, 85, 58, 82]; // รวม 535pt
            const hX = [];
            let hAccX = hStartX;
            hWidths.forEach(w => { hX.push(hAccX); hAccX += w; });
            const hTotalW = hAccX - hStartX;

            const drawEquipHistoryHeader = (y) => {
                doc.rect(hStartX, y, hTotalW, 28).fillAndStroke('#e2e8f0', '#334155');
                doc.font('ThaiBold').fontSize(7.5).fillColor('#0f172a');

                doc.text(safeText('ลำดับ'), hX[0], y + 9, { width: hWidths[0], align: 'center' });
                doc.text(safeText('รายการอุปกรณ์'), hX[1], y + 9, { width: hWidths[1], align: 'center' });

                const groupX = hX[2];
                const groupW = hWidths[2] + hWidths[3] + hWidths[4] + hWidths[5] + hWidths[6];
                doc.moveTo(hX[1], y).lineTo(hX[1], y + 28).stroke('#334155');
                doc.moveTo(groupX, y).lineTo(groupX, y + 28).stroke('#334155');
                doc.text(safeText(`ประวัติครุภัณฑ์ งวด ${itemPNum}`), groupX, y + 2.5, { width: groupW, align: 'center' });
                doc.moveTo(groupX, y + 14).lineTo(groupX + groupW, y + 14).stroke('#334155');

                const subLabels = ['ยี่ห้อ', 'รุ่น', 'Serial No.', 'สถานะ', 'หมายเหตุ/วันที่'];
                subLabels.forEach((lbl, idx) => {
                    const colIdx = 2 + idx;
                    if (idx > 0) doc.moveTo(hX[colIdx], y + 14).lineTo(hX[colIdx], y + 28).stroke('#334155');
                    doc.font('ThaiBold').fontSize(7).fillColor('#0f172a');
                    doc.text(safeText(lbl), hX[colIdx], y + 17, { width: hWidths[colIdx], align: 'center' });
                });
                return y + 28;
            };

            let hY = drawEquipHistoryHeader(54);
            const hRowH = 15.2;

            STANDARD_12_EQUIPMENT_ROWS.forEach((rowDef) => {
                if (hY + hRowH > 795) {
                    doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                    hY = drawEquipHistoryHeader(30);
                }

                if (rowDef.isHeader) {
                    doc.rect(hStartX, hY, hTotalW, hRowH).fillAndStroke('#f1f5f9', '#64748b');
                } else {
                    doc.rect(hStartX, hY, hTotalW, hRowH).lineWidth(0.5).stroke('#94a3b8');
                }

                hX.forEach((x, idx) => {
                    if (idx > 0) doc.moveTo(x, hY).lineTo(x, hY + hRowH).lineWidth(0.5).stroke('#cbd5e1');
                });

                doc.fillColor('#0f172a').font(rowDef.isHeader ? 'ThaiBold' : 'ThaiRegular').fontSize(7);
                doc.text(safeText(rowDef.no || ''), hX[0], hY + 3, { width: hWidths[0], align: 'center', lineBreak: false });
                doc.text(safeText(rowDef.name), hX[1] + 4, hY + 3, { width: hWidths[1] - 6, align: 'left', lineBreak: false });

                if (!rowDef.isHeader) {
                    const eq = latestHistoryEquipItems.length > 0 ? matchEquipmentToRow(latestHistoryEquipItems, rowDef) : null;

                    if (eq) {
                        const normStatus = normalizeEquipStatus(getEquipSavedStatus(eq), eq);
                        const brand = String(eq.brand || '-').substring(0, 14);
                        const model = String(eq.model || '-').substring(0, 15);
                        const sn = String(eq.serial_number || '-').substring(0, 16);
                        const savedRemark = getEquipSavedRemark(eq);

                        let remarkText = '-';
                        if (normStatus === 'แก้ไขข้อมูล') {
                            const corrParts = [];
                            if (eq.corrected_brand) corrParts.push(eq.corrected_brand);
                            if (eq.corrected_model) corrParts.push(eq.corrected_model);
                            if (eq.corrected_sn) corrParts.push(`S/N:${eq.corrected_sn}`);
                            remarkText = corrParts.length > 0 ? corrParts.join(' ') : (savedRemark || 'กรอกข้อมูลผิด');
                        } else {
                            const dStr = getShortThaiDate((equipDoc && equipDoc.timestamp) || item.timestamp);
                            remarkText = savedRemark ? `${savedRemark} (${dStr})` : dStr;
                        }

                        doc.font('ThaiRegular').fontSize(6.6).fillColor('#1e293b');
                        doc.text(safeText(brand), hX[2] + 2, hY + 3, { width: hWidths[2] - 4, align: 'center', lineBreak: false });
                        doc.text(safeText(model), hX[3] + 2, hY + 3, { width: hWidths[3] - 4, align: 'center', lineBreak: false });
                        doc.text(safeText(sn), hX[4] + 2, hY + 3, { width: hWidths[4] - 4, align: 'center', lineBreak: false });

                        const stColor = normStatus === 'ปกติ' ? '#15803d'
                            : (normStatus === 'แก้ไขข้อมูล' ? '#d97706' : '#dc2626');
                        doc.font('ThaiBold').fontSize(6.8).fillColor(stColor);
                        doc.text(safeText(normStatus), hX[5] + 1, hY + 3, { width: hWidths[5] - 2, align: 'center', lineBreak: false });

                        doc.font('ThaiRegular').fontSize(6.3).fillColor('#334155');
                        doc.text(safeText(String(remarkText).substring(0, 18)), hX[6] + 2, hY + 3, { width: hWidths[6] - 4, align: 'center', lineBreak: false });
                    }
                }
                hY += hRowH;
            });

            // ------------------------------------------------------------------------
            // หน้า 7 (ต่อสถานี): อุปกรณ์ที่หายไป / ไม่พบใน MAM + รูปภาพประกอบ 3 ช่องต่อรายการ
            // ------------------------------------------------------------------------
            const missingList = matrix.missingItems || [];
            if (missingList.length > 0) {
                doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                let misY = 24;

                doc.font('ThaiBold').fontSize(14).fillColor('#dc2626');
                doc.text(safeText('อุปกรณ์ที่หายไป / รายการอุปกรณ์เพิ่มเติมไม่พบในระบบ MAM'), 30, misY, { width: 535, lineBreak: false });
                misY += 20;
                doc.font('ThaiRegular').fontSize(9).fillColor('#475569');
                doc.text(safeText(`สถานี ${stCode} — ${stName}  |  กลุ่มลุ่มน้ำ: ${stBasin}  |  งวดงาน: ${item.saya || `งวดที่${itemPNum}`}`), 30, misY, { width: 535, lineBreak: false });
                misY += 18;

                const photoSlotTitles = [
                    'รูปที่ 1: ภาพรวมอุปกรณ์',
                    'รูปที่ 2: ภาพถ่ายยี่ห้อ/รุ่น',
                    'รูปที่ 3: รหัสอุปกรณ์ (S/N)'
                ];

                for (let mIdx = 0; mIdx < missingList.length; mIdx++) {
                    const mItem = missingList[mIdx];
                    if (misY + 205 > 795) {
                        doc.addPage({ size: 'A4', layout: 'portrait', margin: 30 });
                        misY = 30;
                    }

                    // แถวหัวตาราง + ข้อมูลอุปกรณ์ที่หายไป
                    misY = drawEquipHistoryHeader(misY);

                    doc.rect(hStartX, misY, hTotalW, 18).lineWidth(0.6).stroke('#94a3b8');
                    hX.forEach((x, idx) => {
                        if (idx > 0) doc.moveTo(x, misY).lineTo(x, misY + 18).stroke('#cbd5e1');
                    });

                    const normSt = normalizeEquipStatus(getEquipSavedStatus(mItem), mItem);
                    const stColor = normSt === 'ปกติ' ? '#15803d' : (normSt === 'แก้ไขข้อมูล' ? '#d97706' : '#dc2626');
                    const catLabel = `${mItem.category || '-'}${mItem.is_added_missing ? ' [เพิ่มใหม่]' : ''}`;

                    doc.font('ThaiBold').fontSize(7).fillColor('#0f172a');
                    doc.text(safeText(`${mIdx + 1}`), hX[0], misY + 4, { width: hWidths[0], align: 'center', lineBreak: false });
                    doc.text(safeText(String(catLabel).substring(0, 28)), hX[1] + 4, misY + 4, { width: hWidths[1] - 6, align: 'left', lineBreak: false });

                    doc.font('ThaiRegular').fontSize(6.8).fillColor('#1e293b');
                    doc.text(safeText(String(mItem.brand || '-').substring(0, 14)), hX[2] + 2, misY + 4, { width: hWidths[2] - 4, align: 'center', lineBreak: false });
                    doc.text(safeText(String(mItem.model || '-').substring(0, 15)), hX[3] + 2, misY + 4, { width: hWidths[3] - 4, align: 'center', lineBreak: false });
                    doc.text(safeText(String(mItem.serial_number || '-').substring(0, 16)), hX[4] + 2, misY + 4, { width: hWidths[4] - 4, align: 'center', lineBreak: false });

                    doc.font('ThaiBold').fontSize(7).fillColor(stColor);
                    doc.text(safeText(normSt), hX[5] + 1, misY + 4, { width: hWidths[5] - 2, align: 'center', lineBreak: false });

                    const savedMissingRem = getEquipSavedRemark(mItem);
                    const mRemarkCell = mItem.install_date && mItem.install_date !== '-'
                        ? mItem.install_date
                        : (savedMissingRem || (equipDoc ? getShortThaiDate(equipDoc.timestamp) : '-'));
                    doc.font('ThaiRegular').fontSize(6.4).fillColor('#334155');
                    doc.text(safeText(String(mRemarkCell).substring(0, 18)), hX[6] + 2, misY + 4, { width: hWidths[6] - 4, align: 'center', lineBreak: false });

                    misY += 18;

                    // แถบรายละเอียดเพิ่มเติม: สถานะทะเบียน MAM / จุดติดตั้ง (GPS) / วันติดตั้ง / หมายเหตุ
                    doc.rect(hStartX, misY, hTotalW, 16).fillAndStroke('#fff7ed', '#cbd5e1');
                    const gpsStr = (mItem.location_point && String(mItem.location_point).trim() !== '') ? mItem.location_point : '-';
                    const instStr = (mItem.install_date && String(mItem.install_date).trim() !== '') ? mItem.install_date : '-';
                    const remStr = savedMissingRem || '-';
                    const missTag = mItem.is_added_missing
                        ? `${mItem.missing_status || 'หายไป (ไม่พบใน MAM / สูญหาย)'} | `
                        : '';
                    doc.font('ThaiRegular').fontSize(6.8).fillColor('#334155');
                    doc.text(
                        safeText(`${missTag}GPS: ${String(gpsStr).substring(0, 26)} | วันติดตั้ง: ${String(instStr).substring(0, 19)} | หมายเหตุ: ${String(remStr).substring(0, 34)}`),
                        hStartX + 6, misY + 3.5, { width: hTotalW - 12, lineBreak: false }
                    );
                    misY += 22;

                    // กล่องรูปภาพประกอบ 3 ช่องต่อรายการ (ภาพรวม / ยี่ห้อ-รุ่น / S/N)
                    const rawPhotos = Array.isArray(mItem.missing_photos) ? mItem.missing_photos : [];
                    const findSlotPhoto = (slotIdx) => {
                        const bySlot = rawPhotos.find(ph => ph && ph.slot === slotIdx);
                        if (bySlot) return bySlot;
                        const byIndex = rawPhotos[slotIdx];
                        return (byIndex && typeof byIndex === 'object') ? byIndex : null;
                    };

                    const mpW = 170;
                    const capH = 15;
                    const mpH = 104;
                    const slotUrls = [0, 1, 2].map(p => {
                        const ph = findSlotPhoto(p);
                        return ph ? (ph.thumbnailUrl || ph.webViewLink || ph.url || (ph.fileId ? `/api/images/${ph.fileId}` : '')) : '';
                    });
                    await prefetchImages(slotUrls);
                    for (let p = 0; p < 3; p++) {
                        const px = 30 + p * (mpW + 12.5);
                        doc.rect(px, misY, mpW, capH).fillAndStroke('#f1f5f9', '#94a3b8');
                        doc.font('ThaiBold').fontSize(7.2).fillColor('#1e293b');
                        doc.text(safeText(photoSlotTitles[p]), px + 2, misY + 3, { width: mpW - 4, align: 'center', lineBreak: false });

                        const imgY = misY + capH;
                        doc.rect(px, imgY, mpW, mpH).fillAndStroke('#f8fafc', '#94a3b8');
                        await renderImageBox(slotUrls[p], px, imgY, mpW, mpH, '[ไม่มีรูปภาพ]');
                    }
                    misY += capH + mpH + 18;
                }
            }
        }

        // แนบรายงานสอบเทียบเพิ่มเติมสำหรับสถานีที่มีข้อมูลสอบเทียบในระบบแต่ยังไม่มีผลตรวจสถานีในงวดเดียวกัน
        const standaloneCalibs = calibrations.filter(c => !(c && c._id && matchedCalibIds.has(String(c._id))));
        if (standaloneCalibs.length > 0) {
            tocEntries.push({
                level: 1,
                title: 'ส่วนที่ 3 รายงานผลการสอบเทียบอุปกรณ์เพิ่มเติม',
                pageIndex: null
            });
            for (let cIdx = 0; cIdx < standaloneCalibs.length; cIdx++) {
                const cDoc = standaloneCalibs[cIdx];
                const cCode = cDoc.myData1 || '-';
                const cName = lookupStationName(cCode, cDoc.myData0 || basin) || cDoc.myData2 || cCode;
                const cFlags = getStationSensorFlags(cCode);
                const beforePageCount = doc.bufferedPageRange().count;
                await renderCalibrationPages(cDoc, cCode, cFlags, cDoc.inspector_name || '');
                tocEntries.push({
                    level: 2,
                    title: `3.${cIdx + 1} สอบเทียบสถานี ${cCode} — ${cName}`,
                    pageIndex: beforePageCount
                });
            }
        }

        // ============================================================================
        // เติมสารบัญ (หน้า 2) และเลขหน้า (ทุกหน้าตั้งแต่หน้า 3 เป็นต้นไป)
        // ============================================================================
        const pageRange = doc.bufferedPageRange();
        const totalPages = pageRange.count;

        // 1. วาดสารบัญลงหน้า 2 (index = 1)
        doc.switchToPage(tocPageIndex);
        doc.font('ThaiBold').fontSize(22).fillColor('#0f172a');
        doc.text(safeText('สารบัญ'), 30, 42, { width: 535, align: 'center' });
        doc.moveTo(80, 76).lineTo(515, 76).lineWidth(1).stroke('#cbd5e1');

        doc.font('ThaiBold').fontSize(10).fillColor('#475569');
        doc.text(safeText('เรื่อง'), 45, 88);
        doc.text(safeText('หน้า'), 510, 88, { width: 40, align: 'right' });

        let tocY = 110;
        const maxTocY = 785;
        for (const entry of tocEntries) {
            if (tocY > maxTocY) {
                doc.font('ThaiRegular').fontSize(9).fillColor('#64748b');
                doc.text(safeText('... (แสดงรายการสถานีเพิ่มเติมในหน้าถัดไปของเอกสาร) ...'), 45, tocY);
                break;
            }
            const displayPageNo = entry.pageIndex !== null ? (entry.pageIndex - 1) : '';
            if (entry.level === 1) {
                doc.font('ThaiBold').fontSize(10.5).fillColor('#0f172a');
                doc.text(safeText(entry.title), 45, tocY, { width: 455, lineBreak: false });
                if (displayPageNo !== '') {
                    doc.text(safeText(`${displayPageNo}`), 510, tocY, { width: 40, align: 'right', lineBreak: false });
                }
                tocY += 22;
            } else {
                doc.font('ThaiRegular').fontSize(9.5).fillColor('#334155');
                doc.text(safeText(String(entry.title).substring(0, 68)), 62, tocY, { width: 438, lineBreak: false });
                if (displayPageNo !== '') {
                    doc.font('ThaiBold').fontSize(9.5).fillColor('#0369a1');
                    doc.text(safeText(`${displayPageNo}`), 510, tocY, { width: 40, align: 'right', lineBreak: false });
                }
                tocY += 17;
            }
        }

        // 2. เติมเลขหน้าทุกหน้าตั้งแต่หน้า 3 เป็นต้นไป (แสดง "หน้า 1", "หน้า 2", ... ที่มุมขวาล่างโดยไม่ให้ PDFKit ขึ้นหน้าใหม่)
        for (let i = 2; i < totalPages; i++) {
            doc.switchToPage(i);
            const prevBottomMargin = doc.page.margins.bottom;
            doc.page.margins.bottom = 0;
            const displayNum = i - 1;
            doc.font('ThaiRegular').fontSize(9).fillColor('#475569');
            doc.text(safeText(`หน้า ${displayNum}`), 480, 814, { width: 85, align: 'right', lineBreak: false });
            doc.page.margins.bottom = prevBottomMargin;
        }

        doc.flushPages();
        doc.end();

        const pdfBuffer = await pdfFinishedPromise;
        if (!res.headersSent) {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="Report.pdf"; filename*=UTF-8''${encodedFilename}`);
            res.setHeader('Content-Length', pdfBuffer.length);
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.status(200).end(pdfBuffer);
        }
    } catch (error) {
        console.error('PDF Generation Error:', error);
        if (!res.headersSent) res.status(500).send('เกิดข้อผิดพลาดในการสร้าง PDF: ' + error.message);
    }
}

module.exports = {
    generateInspectionPDF,
    evaluateStationMatrix,
    evaluateRtuStatus,
    classifyEquipmentGroup,
    classifyRtuSubModule,
    filterLatestInstalledEquipment,
    filterLatestEquipmentSetForHistory,
    matchEquipmentToRow,
    STANDARD_12_EQUIPMENT_ROWS,
    hasWorkingTboxLt2,
    getOrderedFirst4Photos,
    parseInstallDateMs,
    parseInstallDateTimeMs
};
