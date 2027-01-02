require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const stream = require('stream');
const { google } = require('googleapis');
const axios = require('axios');

const { generateInspectionPDF } = require('./pdfGenerator');
const {
    equipmentMap: svEquipmentMap,
    hardcodedBasins: svHardcodedBasins,
    stationsData: svStationsData,
    getStationSensorFlags
} = require('./name_sv');
const {
    Equipment: MamEquipment,
    TorTask: MamTorTask,
    MamSyncMeta,
    cleanExcelFormulaEscape,
    importFromMam
} = require('./mamImporter');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.use(cors({
    exposedHeaders: ['Content-Disposition', 'Content-Length']
}));
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'frontend')));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

// ==========================================
// ฟังก์ชันช่วยเหลือทั่วไป (Helpers)
// ==========================================
function getThaiFiscalYear(dateInput, explicitYear) {
    if (explicitYear && String(explicitYear).trim() !== '' && explicitYear !== 'all' && explicitYear !== 'ALL') {
        return String(explicitYear).trim();
    }
    const d = dateInput ? new Date(dateInput) : new Date();
    if (isNaN(d.getTime())) return String(new Date().getFullYear() + 543);
    let thaiYear = d.getFullYear() + 543;
    if (d.getMonth() >= 9) thaiYear += 1;
    return String(thaiYear);
}

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildStationCodeRegex(stationInput) {
    const norm = normalizeStationCode(stationInput);
    if (!norm) return null;
    // จับคู่รหัสสถานีแบบตรงตัว รองรับทั้งกรณีมี/ไม่มีช่องว่าง (เช่น TMN 02 / TMN02) และวงเล็บต่อท้าย แต่ไม่ให้ TP.1 ตรงกับ TP.10
    const flexiblePattern = Array.from(norm).map(escapeRegex).join('\\s*');
    return new RegExp(`^\\s*${flexiblePattern}(\\s*\\(|\\s*$)`, 'i');
}

function buildPeriodRegex(periodInput) {
    const pNum = parsePeriodNumber(periodInput);
    return new RegExp(`^(งวดที่\\s*)?${escapeRegex(pNum)}$`, 'i');
}

function normalizeStationCode(code) {
    if (!code) return '';
    let s = String(code).trim().split('(')[0].trim().replace(/\s+/g, '').toUpperCase();
    if (/^TG\.\d+$/.test(s)) s = s.replace('.', '');
    return s;
}

// จับคู่ชื่อกลุ่มลุ่มน้ำระหว่างแอปกับฐานข้อมูล MAM (5 ลุ่มน้ำที่ชื่อสะกดต่างกัน)
const BASIN_ALIAS_MAP = {
    'โขงอีสาน': ['โขงอีสาน', 'โขงตะวันออกเฉียงเหนือ'],
    'โขงตะวันออกเฉียงเหนือ': ['โขงตะวันออกเฉียงเหนือ', 'โขงอีสาน'],
    'ชายทะเลฝั่งตะวันออก': ['ชายทะเลฝั่งตะวันออก', 'ชายฝั่งทะเลตะวันออก'],
    'ชายฝั่งทะเลตะวันออก': ['ชายฝั่งทะเลตะวันออก', 'ชายทะเลฝั่งตะวันออก'],
    'เพชรบุรี-ประจวบคีรีขันธ์': ['เพชรบุรี-ประจวบคีรีขันธ์', 'เพชรบุรี - ประจวบคีรีขันธ์'],
    'เพชรบุรี - ประจวบคีรีขันธ์': ['เพชรบุรี - ประจวบคีรีขันธ์', 'เพชรบุรี-ประจวบคีรีขันธ์'],
    'โตนเลสาป': ['โตนเลสาป', 'โตนเลสาบ'],
    'โตนเลสาบ': ['โตนเลสาบ', 'โตนเลสาป'],
    'KRC': ['KRC', 'โครงการงานจ้างปรับปรุงระบบโทรมาตรติดตามสถานการณ์น้ำในพื้นที่โครงการส่งน้ำและบำรุงรักษาปราณบุรี']
};

function getBasinAliases(basin) {
    const clean = String(basin || '').trim();
    if (!clean || clean.toLowerCase() === 'all') return [];
    return BASIN_ALIAS_MAP[clean] || [clean];
}

function parsePeriodNumber(periodInput) {
    if (!periodInput) return '1';
    const match = String(periodInput).match(/\d+/);
    return match ? match[0] : String(periodInput).trim();
}

function formatPeriodLabel(periodInput) {
    const num = parsePeriodNumber(periodInput);
    return `งวดที่${num}`;
}

// แปลงชื่อกลุ่มลุ่มน้ำที่เป็นคำพ้อง (Alias) ให้เป็นชื่อกลางเดียวกันเพื่อใช้จับคู่ ปี >> งวด >> ลุ่ม >> สถานี
const CANONICAL_BASIN_MAP = {
    'โขงอีสาน': 'โขงอีสาน',
    'โขงตะวันออกเฉียงเหนือ': 'โขงอีสาน',
    'ชายทะเลฝั่งตะวันออก': 'ชายทะเลฝั่งตะวันออก',
    'ชายฝั่งทะเลตะวันออก': 'ชายทะเลฝั่งตะวันออก',
    'เพชรบุรี-ประจวบคีรีขันธ์': 'เพชรบุรี-ประจวบคีรีขันธ์',
    'เพชรบุรี - ประจวบคีรีขันธ์': 'เพชรบุรี-ประจวบคีรีขันธ์',
    'โตนเลสาป': 'โตนเลสาป',
    'โตนเลสาบ': 'โตนเลสาป',
    'KRC': 'KRC',
    'โครงการงานจ้างปรับปรุงระบบโทรมาตรติดตามสถานการณ์น้ำในพื้นที่โครงการส่งน้ำและบำรุงรักษาปราณบุรี': 'KRC'
};

function normalizeBasinKey(basin) {
    const clean = String(basin || '').trim();
    if (!clean || clean === '-' || clean.toLowerCase() === 'all') return '';
    return CANONICAL_BASIN_MAP[clean] || clean;
}

function buildCompositeKey(year, period, basin, station) {
    const y = String(year || '').trim();
    const p = parsePeriodNumber(period || '1');
    const b = normalizeBasinKey(basin);
    const s = normalizeStationCode(station);
    return `${y}_${p}_${b}_${s}`;
}

// ค้นหาข้อมูลเดิมตามเงื่อนไข composite key: ปี >> งวด >> ลุ่ม >> สถานี (เรียงล่าสุดขึ้นก่อน)
async function findRecordsByCompositeKey(Model, fieldMap, { year, period, basin, station }) {
    const yearVal = getThaiFiscalYear(new Date(), year);
    const pRegex = buildPeriodRegex(period || '1');
    const rawStation = String(station || '').trim();
    const normStation = normalizeStationCode(rawStation);
    const stRegex = buildStationCodeRegex(rawStation);

    if (!normStation) return [];

    const stationCandidates = [rawStation];
    if (normStation && normStation !== rawStation) stationCandidates.push(normStation);

    const query = {
        [fieldMap.periodField]: pRegex,
        $or: [
            { [fieldMap.stationField]: { $in: stationCandidates } },
            ...(stRegex ? [{ [fieldMap.stationField]: stRegex }] : [])
        ]
    };

    const cleanBasin = String(basin || '').trim();
    const normBasin = normalizeBasinKey(cleanBasin);
    if (normBasin) {
        const aliases = getBasinAliases(cleanBasin);
        const allAliases = [...new Set([...aliases, ...getBasinAliases(normBasin), cleanBasin, normBasin].filter(Boolean))];
        query[fieldMap.basinField] = allAliases.length > 1 ? { $in: allAliases } : allAliases[0];
    }

    const candidates = await Model.find(query).sort({ timestamp: -1, createdAt: -1 }).lean();
    return candidates.filter(doc => {
        const docYear = getThaiFiscalYear(doc.timestamp || doc.createdAt, doc[fieldMap.yearField]);
        if (docYear !== yearVal) return false;
        if (normBasin) {
            const docBasinKey = normalizeBasinKey(doc[fieldMap.basinField]);
            if (docBasinKey && docBasinKey !== normBasin) return false;
        }
        return normalizeStationCode(doc[fieldMap.stationField]) === normStation;
    });
}

// บันทึกข้อมูลแบบทับข้อมูลเดิม (UPSERT + ล้างรายการซ้ำเดิมถ้ามี) ตามเงื่อนไข ปี >> งวด >> ลุ่ม >> สถานี
async function upsertByCompositeKey(Model, fieldMap, keyParts, recordData) {
    const matched = await findRecordsByCompositeKey(Model, fieldMap, keyParts);
    const now = recordData.timestamp || new Date();

    if (matched.length > 0) {
        const latest = matched[0];
        const replacement = {
            ...recordData,
            timestamp: now,
            createdAt: latest.createdAt || now,
            updatedAt: now
        };
        delete replacement._id;
        delete replacement.__v;

        const saved = await Model.findOneAndReplace(
            { _id: latest._id },
            replacement,
            { new: true }
        );

        let removedDuplicates = 0;
        if (matched.length > 1) {
            const dupIds = matched.slice(1).map(d => d._id);
            const delRes = await Model.deleteMany({ _id: { $in: dupIds } });
            removedDuplicates = delRes.deletedCount || 0;
        }

        return { doc: saved, overwritten: true, removedDuplicates };
    }

    const created = await Model.create(recordData);
    return { doc: created, overwritten: false, removedDuplicates: 0 };
}

// กรองรายการซ้ำโดยคงไว้เฉพาะรายการล่าสุดต่อ 1 คีย์ ปี >> งวด >> ลุ่ม >> สถานี
function deduplicateByCompositeKey(docs, fieldMap) {
    if (!Array.isArray(docs) || docs.length <= 1) return docs || [];
    const sorted = [...docs].sort((a, b) => new Date(b.timestamp || b.createdAt || 0) - new Date(a.timestamp || a.createdAt || 0));
    const seen = new Set();
    const unique = [];
    for (const doc of sorted) {
        const y = getThaiFiscalYear(doc.timestamp || doc.createdAt, doc[fieldMap.yearField]);
        const p = parsePeriodNumber(doc[fieldMap.periodField] || '1');
        const b = normalizeBasinKey(doc[fieldMap.basinField]);
        const s = normalizeStationCode(doc[fieldMap.stationField]);
        const key = `${y}_${p}_${b}_${s}`;
        if (!s || !seen.has(key)) {
            if (s) seen.add(key);
            unique.push(doc);
        }
    }
    return unique;
}

// แปลงรายการอุปกรณ์จาก mam_equipment.html และผลประเมินจาก tor_inspection.html
// ให้เป็นคีย์มาตรฐานเดิม (clean, sta_cpu, sta_m1, sta_p1, ...) เพื่อใช้เงื่อนไขเดิมในรายงานทั้งหมด
function mapMamDataToLegacyRecord(torDoc, equipDoc) {
    const base = {};
    const refDoc = torDoc || equipDoc || {};
    const pNum = parsePeriodNumber(refDoc.period || '1');

    base._id = refDoc._id;
    base.source_type = 'mam_unified';
    base.contractYear = refDoc.contractYear || getThaiFiscalYear(refDoc.timestamp);
    base.saya = `งวดที่${pNum}`;
    base.period = pNum;
    base.code = refDoc.basin || '-';
    base.basin = refDoc.basin || '-';
    base.id_name = (torDoc && torDoc.station_id) ? torDoc.station_id : (equipDoc ? equipDoc.station_code : '-');
    base.name_id = (torDoc && torDoc.station_name) ? torDoc.station_name : (equipDoc ? equipDoc.station_name : base.id_name);
    base.timestamp = (torDoc && torDoc.timestamp) ? torDoc.timestamp : (equipDoc ? equipDoc.timestamp : new Date());
    base.createdAt = base.timestamp;

    base.lat = (torDoc && torDoc.lat) ? torDoc.lat : '';
    base.lon = (torDoc && torDoc.lon) ? torDoc.lon : '';
    base.geoAddress = (torDoc && torDoc.geoAddress) ? torDoc.geoAddress : 'ไม่ระบุพิกัด';
    base.photos = (torDoc && Array.isArray(torDoc.photos)) ? torDoc.photos : [];

    // หมายเหตุผู้ตรวจสอบ (จาก mam_equipment) และความเห็นกรรมการ (จาก tor_inspection)
    base.note = (equipDoc && equipDoc.inspector_note) ? equipDoc.inspector_note : ((torDoc && torDoc.inspector_note) ? torDoc.inspector_note : '-');
    base.note2 = (torDoc && torDoc.committee_note) ? torDoc.committee_note : '-';

    // ชื่อจริง-นามสกุลจริงของผู้ตรวจสอบ (ผู้ตรวจสอบสถานี = คนทำ mam_equipment.html, ผู้สอบเทียบ = คนทำ tor_inspection.html)
    base.tor_inspector_name = (torDoc && torDoc.inspector_name) ? String(torDoc.inspector_name).trim() : '';
    base.tor_inspector_username = (torDoc && torDoc.inspector_username) ? String(torDoc.inspector_username).trim() : '';
    base.tor_inspector_role = (torDoc && torDoc.inspector_role) ? String(torDoc.inspector_role).trim() : '';
    base.equip_inspector_name = (equipDoc && equipDoc.inspector_name) ? String(equipDoc.inspector_name).trim() : '';
    base.equip_inspector_username = (equipDoc && equipDoc.inspector_username) ? String(equipDoc.inspector_username).trim() : '';
    base.equip_inspector_role = (equipDoc && equipDoc.inspector_role) ? String(equipDoc.inspector_role).trim() : '';
    base.inspector_name = base.equip_inspector_name || base.tor_inspector_name || '';
    base.inspector_username = base.equip_inspector_username || base.tor_inspector_username || '';
    base.inspector_role = (base.equip_inspector_name ? base.equip_inspector_role : base.tor_inspector_role) || '';

    // ค่าเริ่มต้นให้ทุกคีย์เป็น 'ปกติ' (True)
    const allKeys = [
        'clean', 'pai', 'power', 'power1', 'online', 'wl', 'wl1', 'r',
        'sta_cpu', 'sta_ai', 'sta_di', 'sta_do', 'sta_io', 'plc',
        'sta_m1', 'sta_m2', 'sta_p1', 'sta_p2', 'sta_cctv1', 'sta_cctv2',
        'sta_r', 'sta_s', 'sta_wl', 'sta_tro', 'sta_gass', 'sta_wl1',
        'sta_wl2', 'sta_saling', 'b2', 'sta1', 'sta2', 'pole2'
    ];
    allKeys.forEach(k => { base[k] = 'ปกติ'; });

    // 1. ตรวจสอบจากผลประเมิน TOR และผลตรวจมาตรฐาน (tor_inspection.html)
    const sensorFlags = getStationSensorFlags(base.id_name);
    base.station_type = sensorFlags.type;
    base.has_wl = sensorFlags.hasWL;
    base.has_r = sensorFlags.hasR;

    const stdChecks = (torDoc && torDoc.standard_checks && typeof torDoc.standard_checks === 'object') ? torDoc.standard_checks : null;
    base.standard_checks = stdChecks;

    const isFalseVal = (v) => v === false || ['false', 'ไม่ผ่าน', 'ชำรุด', 'ขัดข้อง', 'ไม่ถูกต้อง', '0'].includes(String(v || '').trim().toLowerCase());
    const isNaVal = (v) => String(v || '').trim().toUpperCase() === 'N/A';

    if (torDoc && Array.isArray(torDoc.evaluations)) {
        base.tor_evaluations = torDoc.evaluations;
        base.extra_evaluations = torDoc.evaluations.filter(ev => ev.task_type === 'extra');
        torDoc.evaluations.forEach(ev => {
            const isFail = isFalseVal(ev.result);
            const nameAndKey = `${ev.task_key || ''} ${ev.task_name || ''}`.toLowerCase();
            if (nameAndKey.includes('step_2') || nameAndKey.includes('ความสะอาด') || nameAndKey.includes('ทำความสะอาด')) {
                base.clean = isFail ? 'ไม่ผ่าน' : 'ผ่าน';
            }
            if (nameAndKey.includes('step_3') || nameAndKey.includes('สอบเทียบ')) {
                if (isFail) {
                    if (sensorFlags.hasWL) base.wl = 'ไม่ผ่าน';
                    if (sensorFlags.hasR) base.r = 'ไม่ผ่าน';
                }
            }
            if (isFail) {
                if (nameAndKey.includes('ป้าย')) base.pai = 'ชำรุด';
                if (nameAndKey.includes('ไฟฟ้า')) base.power = 'ชำรุด';
                if (nameAndKey.includes('หลอดไฟ')) base.power1 = 'ชำรุด';
                if (nameAndKey.includes('ออนไลน์') || nameAndKey.includes('เว็บ')) base.online = 'ชำรุด';
                if (nameAndKey.includes('เสาวัดน้ำ') || nameAndKey.includes('เสาวัดระดับน้ำ') || nameAndKey.includes('staff')) base.pole2 = 'ชำรุด';
            }
        });
    } else {
        base.clean = 'ผ่าน';
        base.extra_evaluations = [];
    }

    // ค่าจากส่วนตรวจสอบมาตรฐาน (สัมพันธ์กับตารางรายงาน PDF) มีลำดับความสำคัญสูงสุด
    if (stdChecks) {
        if (stdChecks.clean !== undefined && stdChecks.clean !== '' && !isNaVal(stdChecks.clean)) {
            base.clean = isFalseVal(stdChecks.clean) ? 'ไม่ผ่าน' : 'ผ่าน';
        }
        if (sensorFlags.hasWL && stdChecks.calib_wl !== undefined && stdChecks.calib_wl !== '' && !isNaVal(stdChecks.calib_wl)) {
            base.wl = isFalseVal(stdChecks.calib_wl) ? 'ไม่ผ่าน' : 'ผ่าน';
            base.wl1 = base.wl;
        }
        if (sensorFlags.hasR && stdChecks.calib_r !== undefined && stdChecks.calib_r !== '' && !isNaVal(stdChecks.calib_r)) {
            base.r = isFalseVal(stdChecks.calib_r) ? 'ไม่ผ่าน' : 'ผ่าน';
        }
        if (stdChecks.power !== undefined && stdChecks.power !== '' && !isNaVal(stdChecks.power)) {
            base.power = isFalseVal(stdChecks.power) ? 'ขัดข้อง' : 'ปกติ';
        }
    }

    // กรณีสถานีไม่มีอุปกรณ์วัดระดับน้ำหรือน้ำฝนตามประเภทสถานี ให้ระบุ N/A เพื่อไม่ให้นับผิดในรายงาน
    if (!sensorFlags.hasWL) {
        base.wl = 'N/A';
        base.wl1 = 'N/A';
        base.sta_wl = 'N/A';
        base.sta_wl1 = 'N/A';
        base.sta_wl2 = 'N/A';
    }
    if (!sensorFlags.hasR) {
        base.r = 'N/A';
        base.sta_r = 'N/A';
    }

    base.extra_tasks_ok = !(base.extra_evaluations || []).some(ev => isFalseVal(ev.result));
    base.has_wrong_info = false;
    base.has_missing_equip = false;
    base.missing_items = [];

    // 2. ตรวจสอบจากรายการอุปกรณ์ที่บันทึกไว้ใน collection equipmentchecks (จากไฟล์ mam_equipment.html เท่านั้น — ไม่ดึง mam_status มาปน)
    if (equipDoc && Array.isArray(equipDoc.items)) {
        base.equipment_items = equipDoc.items;
        base.mam_items = equipDoc.items; // คง alias ไว้เพื่อความเข้ากันได้กับหน้าอื่น
        base.has_equipment_check = true;
        let modemCount = 0;
        let powerCount = 0;
        let cctvCount = 0;

        equipDoc.items.forEach(it => {
            if (!it) return;
            const rawSt = (it.equip_status !== undefined && it.equip_status !== '')
                ? it.equip_status
                : ((it.inspected_status !== undefined && it.inspected_status !== '') ? it.inspected_status : 'ปกติ');
            const st = (rawSt === null || rawSt === undefined) ? '' : String(rawSt).trim();
            const stLower = st.toLowerCase();
            const isWrongInfo = (st === 'แก้ไขข้อมูล' || st === 'แก้ไข ข้อมูล' || it.is_wrong_info === true);
            const isAddedMissing = (it.is_added_missing === true);
            const isMamMissing = (!isAddedMissing && (st === 'หายไป' || st === 'สูญหาย' || st === 'อุปกรณ์ที่หายไป'));
            const hasMissingFlag = isAddedMissing || isMamMissing || Boolean(it.missing_status && String(it.missing_status).trim() !== '');
            // สำหรับอุปกรณ์ที่เพิ่มใหม่ (is_added_missing) ใช้สถานะ ปกติ/ชำรุด เท่านั้น ไม่ถือว่า "หายไป (ไม่พบใน MAM)" คือชำรุด
            const isBroken = isAddedMissing
                ? (rawSt === false || stLower === 'false' || st === 'ชำรุด' || st === 'ขัดข้อง' || st === 'ใช้งานไม่ได้' || st === 'ไม่ผ่าน' || st === '0')
                : (rawSt === false || stLower === 'false' || st === 'ชำรุด' || st === 'ขัดข้อง' || st === 'ใช้งานไม่ได้' || st === 'ไม่ผ่าน' || st === '0' || isMamMissing);

            if (isWrongInfo) base.has_wrong_info = true;
            if (hasMissingFlag) {
                base.has_missing_equip = true;
                base.missing_items.push(it);
            }
            const cat = String(it.category || '').toLowerCase();
            const text = `${it.category || ''} ${it.location_point || ''} ${it.model || ''} ${it.brand || ''}`.toLowerCase();

            // ตรวจสอบหมวดย่อย RTU และอุปกรณ์เฉพาะเจาะจงก่อน เพื่อไม่ให้ RTU AI/DI/DO/IO/POWER/GPRS ไปตกที่ CPU
            if (cat.includes('rtu') && (/\bai\b/.test(cat) || cat.includes('analog'))) {
                if (isBroken) base.sta_ai = 'ชำรุด';
            } else if (cat.includes('rtu') && /\bdi\b/.test(cat)) {
                if (isBroken) base.sta_di = 'ชำรุด';
            } else if (cat.includes('rtu') && /\bdo\b/.test(cat)) {
                if (isBroken) base.sta_do = 'ชำรุด';
            } else if (cat.includes('rtu') && (cat.includes('i/o') || /\bio\b/.test(cat) || cat.includes('mux'))) {
                if (isBroken) base.sta_io = 'ชำรุด';
            } else if (cat.includes('rtu') && cat.includes('gprs')) {
                modemCount++;
                const targetKey = modemCount === 1 ? 'sta_m1' : 'sta_m2';
                if (isBroken) base[targetKey] = 'ชำรุด';
            } else if (cat.includes('rtu') && cat.includes('power')) {
                powerCount++;
                const targetKey = powerCount === 1 ? 'sta_p1' : 'sta_p2';
                if (isBroken) base[targetKey] = 'ชำรุด';
            } else if (/\bcpu\b/.test(text) || (cat.includes('rtu') && !cat.includes('power') && !cat.includes('gprs'))) {
                if (isBroken) base.sta_cpu = 'ชำรุด';
            } else if (/\bai\b/.test(cat) || cat.includes('analog')) {
                if (isBroken) base.sta_ai = 'ชำรุด';
            } else if (/\bdi\b/.test(cat)) {
                if (isBroken) base.sta_di = 'ชำรุด';
            } else if (/\bdo\b/.test(cat)) {
                if (isBroken) base.sta_do = 'ชำรุด';
            } else if (cat.includes('i/o') || /\bio\b/.test(cat) || cat.includes('mux')) {
                if (isBroken) base.sta_io = 'ชำรุด';
            } else if (/\bplc\b/.test(text) || text.includes('logger')) {
                if (isBroken) base.plc = 'ชำรุด';
            } else if (text.includes('modem') || text.includes('router') || text.includes('gprs') || text.includes('โมเด็ม')) {
                modemCount++;
                const targetKey = modemCount === 1 ? 'sta_m1' : 'sta_m2';
                if (isBroken) base[targetKey] = 'ชำรุด';
            } else if (text.includes('powersupply') || text.includes('power') || text.includes('solar') || text.includes('charger') || text.includes('แหล่งจ่ายไฟ') || text.includes('โซลาร์')) {
                powerCount++;
                const targetKey = powerCount === 1 ? 'sta_p1' : 'sta_p2';
                if (isBroken) base[targetKey] = 'ชำรุด';
            } else if (text.includes('cctv') || text.includes('กล้อง') || text.includes('camera')) {
                cctvCount++;
                const targetKey = cctvCount === 1 ? 'sta_cctv1' : 'sta_cctv2';
                if (isBroken) base[targetKey] = 'ชำรุด';
            } else if (text.includes('rain') || text.includes('น้ำฝน') || text.includes('ปริมาณฝน')) {
                if (isBroken) base.sta_r = 'ชำรุด';
            } else if (text.includes('surge') || text.includes('กันฟ้าผ่า') || text.includes('arrester')) {
                if (isBroken) base.sta_s = 'ชำรุด';
            } else if (text.includes('เสาวัดระดับน้ำ') || text.includes('เสาวัดน้ำ') || text.includes('staff')) {
                if (isBroken) base.pole2 = 'ชำรุด';
            } else if (text.includes('แผ่นวัดระดับน้ำ') || text.includes('แผ่นวัดน้ำ')) {
                if (isBroken) {
                    if (text.includes('ลบ')) base.sta2 = 'ชำรุด';
                    else base.sta1 = 'ชำรุด';
                }
            } else if (text.includes('radar') || text.includes('เรดาร์') || text.includes('ultrasonic')) {
                if (isBroken) base.sta_wl1 = 'ชำรุด';
            } else if (text.includes('float') || text.includes('ลูกลอย') || text.includes('shaft')) {
                if (isBroken) base.sta_wl2 = 'ชำรุด';
            } else if (text.includes('bubble') || text.includes('ความดัน') || text.includes('pressure') || text.includes('เครื่องวัดระดับน้ำ') || text.includes('ระดับน้ำ')) {
                if (isBroken) base.sta_wl = 'ชำรุด';
            } else if (text.includes('battery') || text.includes('แบต')) {
                if (isBroken) base.b2 = 'ชำรุด';
            } else if (text.includes('ท่อลม')) {
                if (isBroken) base.sta_tro = 'ชำรุด';
            } else if (text.includes('ถังแก๊ส') || text.includes('ไนโตรเจน')) {
                if (isBroken) base.sta_gass = 'ชำรุด';
            } else if (text.includes('สลิง')) {
                if (isBroken) base.sta_saling = 'ชำรุด';
            }
        });
    }

    return base;
}

// รวมข้อมูลจาก Inspection เดิม + TorCheck + EquipmentCheck โดยไม่ซ้ำสถานีในงวดเดียวกัน
async function buildUnifiedInspections(filterOptions = {}) {
    const { year = 'all', term = 'all', basin = 'all', station = 'all' } = filterOptions;

    let legacyQuery = {};
    let torQuery = {};
    let equipQuery = {};

    if (term && String(term).toLowerCase() !== 'all') {
        const pNum = parsePeriodNumber(term);
        const pLabel = formatPeriodLabel(pNum);
        const pRegex = buildPeriodRegex(term);
        legacyQuery.saya = pRegex;
        torQuery.period = { $in: [pNum, pLabel, `งวดที่ ${pNum}`] };
        equipQuery.period = { $in: [pNum, pLabel, `งวดที่ ${pNum}`, String(term).trim()] };
    }
    if (basin && String(basin).toLowerCase() !== 'all') {
        const aliases = getBasinAliases(basin);
        const basinCond = aliases.length > 1 ? { $in: aliases } : basin;
        legacyQuery.code = basinCond;
        torQuery.basin = basinCond;
        equipQuery.basin = basinCond;
    }
    if (station && String(station).toLowerCase() !== 'all' && String(station).trim() !== '') {
        const stReg = buildStationCodeRegex(station);
        if (stReg) {
            legacyQuery.id_name = stReg;
            torQuery.station_id = stReg;
            equipQuery.station_code = stReg;
        }
    }
    if (year && String(year).toLowerCase() !== 'all') {
        torQuery.contractYear = String(year).trim();
        equipQuery.contractYear = String(year).trim();
    }

    let [legacyList, torList, equipList, allUsersList] = await Promise.all([
        Inspection.find(legacyQuery).sort({ timestamp: -1 }).lean(),
        TorCheck.find(torQuery).sort({ timestamp: -1 }).lean(),
        EquipmentCheck.find(equipQuery).sort({ timestamp: -1 }).lean(),
        User.find().lean()
    ]);

    const userLookup = buildUserLookupMap(allUsersList);

    if (year !== 'all' && year !== 'ALL') {
        legacyList = legacyList.filter(item => getThaiFiscalYear(item.timestamp || item.createdAt, item.contractYear) === String(year));
    }

    // กรองรายการซ้ำของ TorCheck และ EquipmentCheck ตาม ปี >> งวด >> ลุ่ม >> สถานี (คงไว้เฉพาะรายการล่าสุด)
    torList = deduplicateByCompositeKey(torList, {
        yearField: 'contractYear',
        periodField: 'period',
        basinField: 'basin',
        stationField: 'station_id'
    });
    equipList = deduplicateByCompositeKey(equipList, {
        yearField: 'contractYear',
        periodField: 'period',
        basinField: 'basin',
        stationField: 'station_code'
    });
    legacyList = deduplicateByCompositeKey(legacyList, {
        yearField: 'contractYear',
        periodField: 'saya',
        basinField: 'code',
        stationField: 'id_name'
    });

    // แยกฐานข้อมูลชัดเจน: buildUnifiedInspections ดึงเฉพาะข้อมูลจาก collection ของระบบเราเอง
    // ได้แก่ torchecks (จาก tor_inspection.html), equipmentchecks (จาก mam_equipment.html) และ inspections (เดิม)
    // จะไม่นำข้อมูลดิบจาก mam_equipment มาทับหรือปะปนกับข้อมูลที่เราบันทึกไว้เด็ดขาด
    const unifiedMap = new Map();

    // 1. จับคู่ TorCheck กับ EquipmentCheck ตาม ปี >> งวด >> ลุ่ม >> สถานี
    const mamGroupMap = new Map();

    torList.forEach(t => {
        const y = t.contractYear || getThaiFiscalYear(t.timestamp);
        const p = parsePeriodNumber(t.period);
        const b = normalizeBasinKey(t.basin);
        const code = normalizeStationCode(t.station_id);
        const key = `${y}_${p}_${b}_${code}`;
        if (!mamGroupMap.has(key)) mamGroupMap.set(key, { tor: t, equip: null });
        else if (!mamGroupMap.get(key).tor) mamGroupMap.get(key).tor = t;
    });

    equipList.forEach(e => {
        const y = e.contractYear || getThaiFiscalYear(e.timestamp);
        const p = parsePeriodNumber(e.period);
        const b = normalizeBasinKey(e.basin);
        const code = normalizeStationCode(e.station_code);
        const key = `${y}_${p}_${b}_${code}`;
        if (!mamGroupMap.has(key)) mamGroupMap.set(key, { tor: null, equip: e });
        else if (!mamGroupMap.get(key).equip) mamGroupMap.get(key).equip = e;
    });

    for (const [key, pair] of mamGroupMap.entries()) {
        unifiedMap.set(key, mapMamDataToLegacyRecord(pair.tor, pair.equip));
    }

    // 2. เติมข้อมูลจาก Inspection เดิม (กรณีสถานีเก่าที่ยังไม่ได้ตรวจผ่านระบบใหม่)
    legacyList.forEach(leg => {
        const y = getThaiFiscalYear(leg.timestamp || leg.createdAt, leg.contractYear);
        const p = parsePeriodNumber(leg.saya || '1');
        const b = normalizeBasinKey(leg.code || leg.basin);
        const code = normalizeStationCode(leg.id_name);
        const key = `${y}_${p}_${b}_${code}`;
        if (!unifiedMap.has(key)) {
            unifiedMap.set(key, {
                ...leg,
                contractYear: y,
                saya: formatPeriodLabel(p)
            });
        } else {
            // หากใน TorCheck ยังไม่มีรูปภาพหรือพิกัด แต่ใน Inspection เดิมมี ให้ดึงมาเสริม
            const existing = unifiedMap.get(key);
            if ((!existing.photos || existing.photos.length === 0) && Array.isArray(leg.photos) && leg.photos.length > 0) {
                existing.photos = leg.photos;
            }
            if (!existing.lat && leg.lat) {
                existing.lat = leg.lat;
                existing.lon = leg.lon;
                existing.geoAddress = leg.geoAddress || existing.geoAddress;
            }
            if (!existing.inspector_name && leg.inspector_name) {
                existing.inspector_name = leg.inspector_name;
                existing.inspector_username = leg.inspector_username || '';
                existing.inspector_role = leg.inspector_role || '';
            }
        }
    });

    const resultList = Array.from(unifiedMap.values()).map(rec => {
        const recBasin = rec.code || rec.basin || '';
        if (rec.equip_inspector_name || rec.equip_inspector_username) {
            rec.equip_inspector_role = resolveInspectorRoleFromLookup(
                userLookup,
                rec.equip_inspector_username,
                rec.equip_inspector_name,
                rec.equip_inspector_role,
                recBasin
            );
        }
        if (rec.tor_inspector_name || rec.tor_inspector_username) {
            rec.tor_inspector_role = resolveInspectorRoleFromLookup(
                userLookup,
                rec.tor_inspector_username,
                rec.tor_inspector_name,
                rec.tor_inspector_role,
                recBasin
            );
        }
        if (rec.inspector_name || rec.inspector_username) {
            rec.inspector_role = resolveInspectorRoleFromLookup(
                userLookup,
                rec.inspector_username,
                rec.inspector_name,
                rec.inspector_role,
                recBasin
            );
        }
        return rec;
    });
    resultList.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    return {
        unifiedList: resultList,
        torList,
        equipList
    };
}

// ==========================================
// การตรวจสอบสิทธิ์ (Auth) 
// ==========================================
const ADMIN_KEY = 'MAM_Secret_2026';
const CRON_SECRET = 'MAM_Secret_2026';

function checkApiAuth(req, res, next) {
    if (process.env.REQUIRE_API_AUTH !== 'true') {
        return next();
    }
    const token = req.headers['x-api-key'] ||
                  (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : '') ||
                  req.query.key;
    if (token && (token === ADMIN_KEY || token === process.env.APP_ACCESS_KEY)) {
        return next();
    }
    return res.status(401).json({
        success: false,
        error: 'Unauthorized: กรุณาระบุ API Key หรือเข้าสู่ระบบ',
        code: 'UNAUTHORIZED'
    });
}

// ==========================================
// 1. ตั้งค่า File Upload (Memory Storage)
// ==========================================
const upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: (req, file, cb) => /^image\//i.test(file.mimetype) ? cb(null, true) : cb(new Error('รองรับเฉพาะรูปภาพ')),
    limits: { fileSize: 15 * 1024 * 1024, files: 50 }
});

// ==========================================
// 2. Database Setup (MongoDB)
// ==========================================
mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ma_inspection')
  .then(() => console.log('✅ Connected to MongoDB'))
  .catch(err => console.error('❌ MongoDB Connection Error:', err));

// แยก Collection ใน MongoDB ชัดเจนตามไฟล์ใช้งานของเรา (ไม่เขียนทับ collection ของ MAM: mam_equipment / mam_tor_tasks)
const InspectionSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now }
}, { strict: false, timestamps: true, collection: 'inspections' });
const Inspection = mongoose.model('Inspection', InspectionSchema);

const CalibrationSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now }
}, { strict: false, timestamps: true, collection: 'calibrations' });
const Calibration = mongoose.model('Calibration', CalibrationSchema);

const EquipmentCheckSchema = new mongoose.Schema({
    contractYear: String,
    period: String,
    basin: String,
    station_code: String,
    station_name: String,
    items: Array,
    inspector_note: String,
    inspector_name: String,
    inspector_username: String,
    inspector_role: String,
    timestamp: { type: Date, default: Date.now }
}, { strict: false, timestamps: true, collection: 'equipmentchecks' });
const EquipmentCheck = mongoose.model('EquipmentCheck', EquipmentCheckSchema);

const TorCheckSchema = new mongoose.Schema({
    contractYear: String,
    period: String,
    period_label: String,
    basin: String,
    station_id: String,
    station_name: String,
    mam_record_id: String,
    evaluations: Array,
    standard_checks: Object,
    committee_note: String,
    inspector_note: String,
    inspector_name: String,
    inspector_username: String,
    inspector_role: String,
    lat: String,
    lon: String,
    geoAddress: String,
    photos: Array,
    timestamp: { type: Date, default: Date.now }
}, { strict: false, timestamps: true, collection: 'torchecks' });
const TorCheck = mongoose.model('TorCheck', TorCheckSchema);

const OAuthToken = mongoose.model('OAuthToken', new mongoose.Schema({
    key: { type: String, unique: true, default: 'google_drive' },
    refresh_token: String,
    updatedAt: { type: Date, default: Date.now }
}));

const VALID_USER_ROLES = ['แอดมิน', 'กรรมการ', 'ตัวแทนกรรมการ'];
const UserSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true, trim: true },
    passwordHash: { type: String, required: true },
    fullName: { type: String, required: true, trim: true },
    role: { type: String, enum: VALID_USER_ROLES, default: 'กรรมการ' },
    allowedBasins: { type: [String], default: [] },
    committeeBasins: { type: [String], default: [] },
    active: { type: Boolean, default: true }
}, { timestamps: true });
const User = mongoose.model('User', UserSchema);

// ==========================================
// ระบบเข้ารหัสรหัสผ่านและ Token ยืนยันตัวตน (Built-in Node crypto)
// ==========================================
const AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || process.env.WEBHOOK_SECRET || ADMIN_KEY;
const APP_LOGIN_USER = process.env.APP_LOGIN_USER || 'tele_app';
const APP_LOGIN_PASS = process.env.APP_LOGIN_PASS || 'Rid_tele';

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, keyHex] = storedHash.split(':');
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(String(password), salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function signAuthToken(payloadObj) {
    const payload = {
        ...payloadObj,
        iat: Date.now(),
        exp: Date.now() + 30 * 24 * 60 * 60 * 1000 // 30 วัน
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
}

function verifyAuthToken(tokenStr) {
    if (!tokenStr || typeof tokenStr !== 'string' || !tokenStr.includes('.')) return null;
    const parts = tokenStr.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!parsed || (parsed.exp && parsed.exp < Date.now())) return null;
        return parsed;
    } catch (e) {
        return null;
    }
}

function extractBearerToken(req) {
    const auth = req.headers['authorization'] || '';
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    return req.headers['x-auth-token'] || '';
}

function formatUserProfile(userDoc) {
    return {
        id: String(userDoc._id),
        username: userDoc.username,
        fullName: userDoc.fullName,
        role: userDoc.role,
        allowedBasins: Array.isArray(userDoc.allowedBasins) ? userDoc.allowedBasins : [],
        committeeBasins: Array.isArray(userDoc.committeeBasins) ? userDoc.committeeBasins : [],
        active: userDoc.active !== false,
        createdAt: userDoc.createdAt,
        updatedAt: userDoc.updatedAt
    };
}

// คำนวณบทบาทที่ใช้แสดงผลตามกลุ่มลุ่มน้ำที่เข้าตรวจ:
// - สถานะ "แอดมิน" และ "กรรมการ": หากลุ่มน้ำที่ตรวจอยู่ใน committeeBasins (หรือ ALL) -> แสดงเป็น "กรรมการ"
//   หากไม่อยู่ใน committeeBasins (หรือไม่ได้เลือกลุ่มน้ำที่เป็นกรรมการไว้เลย) -> แสดงเป็น "ตัวแทนกรรมการ" แทน
// - สถานะ "ตัวแทนกรรมการ": แสดงเป็น "ตัวแทนกรรมการ" เสมอ
function resolveEffectiveInspectorRole(userDoc, targetBasin = '') {
    if (!userDoc) return '';
    if (userDoc.role === 'ตัวแทนกรรมการ') return 'ตัวแทนกรรมการ';
    if (userDoc.role === 'แอดมิน' || userDoc.role === 'กรรมการ') {
        const cBasins = Array.isArray(userDoc.committeeBasins) ? userDoc.committeeBasins : [];
        if (cBasins.includes('ALL')) return 'กรรมการ';
        const targetKey = normalizeBasinKey(targetBasin);
        if (targetKey && cBasins.some(b => normalizeBasinKey(b) === targetKey)) {
            return 'กรรมการ';
        }
        return 'ตัวแทนกรรมการ';
    }
    return String(userDoc.role || '').trim();
}

function buildUserLookupMap(usersArr) {
    const byUsername = new Map();
    const byFullName = new Map();
    (Array.isArray(usersArr) ? usersArr : []).forEach(u => {
        if (!u) return;
        const uname = String(u.username || '').trim().toLowerCase();
        const fname = String(u.fullName || '').trim();
        if (uname) byUsername.set(uname, u);
        if (fname) byFullName.set(fname, u);
    });
    return { byUsername, byFullName };
}

function resolveInspectorRoleFromLookup(userLookup, username, fullName, savedRole, targetBasin) {
    const uname = String(username || '').trim().toLowerCase();
    const fname = String(fullName || '').trim();
    const matched = (userLookup && uname && userLookup.byUsername.get(uname))
        || (userLookup && fname && userLookup.byFullName.get(fname))
        || null;
    if (matched) {
        return resolveEffectiveInspectorRole(matched, targetBasin);
    }
    const cleanSaved = String(savedRole || '').trim();
    if (cleanSaved === 'แอดมิน') return 'ตัวแทนกรรมการ';
    return cleanSaved;
}

async function resolveSessionUser(req) {
    const token = extractBearerToken(req);
    const decoded = verifyAuthToken(token);
    if (!decoded || !decoded.username) return null;
    const dbUser = await User.findOne({ username: decoded.username }).lean();
    if (dbUser) {
        if (dbUser.active === false) return null;
        return formatUserProfile(dbUser);
    }
    if (decoded.username === APP_LOGIN_USER && decoded.role === 'แอดมิน') {
        return {
            id: 'super_admin',
            username: APP_LOGIN_USER,
            fullName: 'ผู้ดูแลระบบหลัก (Admin)',
            role: 'แอดมิน',
            allowedBasins: ['ALL'],
            committeeBasins: [],
            active: true
        };
    }
    return null;
}

// ดึงชื่อจริง-นามสกุลจริงของผู้ตรวจสอบ/ผู้สอบเทียบจาก User ที่ล็อกอินอยู่ (ยืนยันผ่าน Token + DB)
// พร้อมคำนวณสถานะ (กรรมการ / ตัวแทนกรรมการ) ตามกลุ่มลุ่มน้ำที่เข้าตรวจ
async function extractInspectorInfo(req, targetBasin = '') {
    try {
        const user = await resolveSessionUser(req);
        if (user && user.fullName) {
            return {
                inspector_name: String(user.fullName).trim(),
                inspector_username: String(user.username || '').trim(),
                inspector_role: resolveEffectiveInspectorRole(user, targetBasin)
            };
        }
    } catch (e) {}

    // กรณี fallback จาก Header หรือ Body (หากยังไม่ได้รีเฟรช Token)
    let headerName = '';
    let headerUser = '';
    try {
        if (req.headers['x-inspector-name']) headerName = decodeURIComponent(String(req.headers['x-inspector-name'])).trim();
        if (req.headers['x-inspector-user']) headerUser = decodeURIComponent(String(req.headers['x-inspector-user'])).trim();
    } catch (e) {}

    const bodyName = req.body && req.body.inspector_name ? String(req.body.inspector_name).trim() : '';
    const bodyUser = req.body && req.body.inspector_username ? String(req.body.inspector_username).trim() : '';
    const finalUsername = headerUser || bodyUser;
    if (finalUsername) {
        try {
            const dbUser = await User.findOne({ username: finalUsername }).lean();
            if (dbUser && dbUser.fullName) {
                return {
                    inspector_name: String(dbUser.fullName).trim(),
                    inspector_username: String(dbUser.username || '').trim(),
                    inspector_role: resolveEffectiveInspectorRole(dbUser, targetBasin)
                };
            }
        } catch (e) {}
    }

    return {
        inspector_name: headerName || bodyName || '',
        inspector_username: finalUsername || '',
        inspector_role: ''
    };
}

async function requireAdmin(req, res, next) {
    try {
        const currentUser = await resolveSessionUser(req);
        if (!currentUser) {
            return res.status(401).json({ success: false, message: 'กรุณาเข้าสู่ระบบใหม่อีกครั้ง (Unauthorized)' });
        }
        if (currentUser.role !== 'แอดมิน') {
            return res.status(403).json({ success: false, message: 'เฉพาะผู้ดูแลระบบ (แอดมิน) เท่านั้นที่สามารถจัดการสมาชิกและเปลี่ยนแปลงสิทธิ์ได้' });
        }
        req.currentUser = currentUser;
        next();
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// ==========================================
// 3. Google Drive API & OAuth2
// ==========================================
const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `https://ma-inspection-project.onrender.com/auth/google/callback`;
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID || '1YYa-Cu1vu-Ei9a0qpJMFOTJxmQPN2srv';
const GOOGLE_DRIVE_EQUIPMENT_FOLDER_ID = process.env.GOOGLE_DRIVE_EQUIPMENT_FOLDER_ID || '1bapLITUTiHc1zlpNfhMgqMOfIlkedaL8';

let driveAuthorized = false;
let oauth2Client;
let drive;

if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
    oauth2Client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
    drive = google.drive({ version: 'v3', auth: oauth2Client });

    oauth2Client.on('tokens', (tokens) => {
        if (tokens.refresh_token) {
            saveRefreshToken(tokens.refresh_token).catch(e => console.error('❌ Save token error:', e.message));
        }
    });
} else {
    console.warn('⚠️ Google Drive: ยังไม่ได้ตั้งค่า GOOGLE_CLIENT_ID หรือ GOOGLE_CLIENT_SECRET ใน .env');
}

function applyRefreshToken(refreshToken) {
    if (oauth2Client) {
        oauth2Client.setCredentials({ refresh_token: refreshToken });
        driveAuthorized = true;
    }
}

async function saveRefreshToken(refreshToken) {
    await OAuthToken.findOneAndUpdate(
        { key: 'google_drive' },
        { refresh_token: refreshToken, updatedAt: new Date() },
        { upsert: true }
    );
}

mongoose.connection.once('open', async () => {
    // สร้างบัญชีแอดมินเริ่มต้นอัตโนมัติ (ถ้ายังไม่มีในฐานข้อมูล)
    try {
        const existingAdmin = await User.findOne({ username: APP_LOGIN_USER }).lean();
        if (!existingAdmin) {
            await User.create({
                username: APP_LOGIN_USER,
                passwordHash: hashPassword(APP_LOGIN_PASS),
                fullName: 'ผู้ดูแลระบบหลัก (Admin)',
                role: 'แอดมิน',
                allowedBasins: ['ALL'],
                active: true
            });
            console.log(`✅ สร้างบัญชีแอดมินเริ่มต้น (${APP_LOGIN_USER}) ใน MongoDB เรียบร้อยแล้ว`);
        }
    } catch (e) {
        console.error('❌ สร้างบัญชีแอดมินเริ่มต้นไม่สำเร็จ:', e.message);
    }

    if (process.env.GOOGLE_REFRESH_TOKEN) {
        applyRefreshToken(process.env.GOOGLE_REFRESH_TOKEN);
        console.log('✅ Google Drive: ใช้ Refresh Token จาก Environment');
    } else {
        try {
            const saved = await OAuthToken.findOne({ key: 'google_drive' });
            if (saved && saved.refresh_token) {
                applyRefreshToken(saved.refresh_token);
                console.log('✅ Google Drive: โหลด Refresh Token จาก MongoDB เรียบร้อยแล้ว');
            } else {
                console.warn('⚠️ Google Drive ยังไม่ได้เชื่อมต่อ → กรุณาเปิด /auth/google?key=<ADMIN_KEY> เพื่อล็อกอิน');
            }
        } catch (e) {
            console.error('❌ โหลด Google token ไม่สำเร็จ:', e.message);
        }
    }
});

const pendingStates = new Map();
app.get('/auth/google', (req, res) => {
    if (req.query.key !== ADMIN_KEY) return res.status(403).send('Forbidden: ต้องใช้ Admin Key');
    if (!oauth2Client) return res.status(503).send('ยังไม่ได้ตั้งค่า Google Client ID ใน .env');
    
    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, Date.now() + 10 * 60 * 1000);
    const url = oauth2Client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: DRIVE_SCOPES, state });
    res.redirect(url);
});

app.get('/auth/google/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`เกิดข้อผิดพลาด: ${error}`);

    const expires = pendingStates.get(state);
    pendingStates.delete(state);
    if (!expires || expires < Date.now()) return res.status(400).send('Session ล็อกอินหมดอายุ');

    try {
        const { tokens } = await oauth2Client.getToken(code);
        if (tokens.refresh_token) {
            applyRefreshToken(tokens.refresh_token);
            await saveRefreshToken(tokens.refresh_token);
            const about = await drive.about.get({ fields: 'user(emailAddress)' });
            res.send(`✅ เชื่อมต่อ Google Drive สำเร็จด้วยบัญชี ${about.data.user.emailAddress} — ปิดหน้านี้ได้เลย`);
        } else {
            res.status(400).send('ไม่ได้รับ refresh_token — กรุณาลบสิทธิ์แอพเก่าในบัญชี Google แล้วลองใหม่');
        }
    } catch (e) {
        res.status(500).send('เชื่อมต่อไม่สำเร็จ: ' + e.message);
    }
});

// ==========================================
// 4. API: ล็อกอินใช้งานระบบ และจัดการสมาชิก (เฉพาะแอดมิน)
// ==========================================
app.post('/api/login', async (req, res) => {
    try {
        const rawUser = String((req.body && req.body.username) || '').trim();
        const rawPass = String((req.body && req.body.password) || '');
        if (!rawUser || !rawPass) {
            return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อผู้ใช้งานและรหัสผ่าน' });
        }

        const dbUser = await User.findOne({ username: rawUser }).lean();
        if (dbUser) {
            if (dbUser.active === false) {
                return res.status(403).json({ success: false, message: 'บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อแอดมิน' });
            }
            if (verifyPassword(rawPass, dbUser.passwordHash)) {
                const profile = formatUserProfile(dbUser);
                const token = signAuthToken({
                    id: profile.id,
                    username: profile.username,
                    role: profile.role
                });
                return res.status(200).json({
                    success: true,
                    message: 'เข้าสู่ระบบสำเร็จ',
                    user: profile.username,
                    token,
                    profile
                });
            }
            return res.status(401).json({ success: false, message: 'ชื่อผู้ใช้งานหรือรหัสผ่านไม่ถูกต้อง' });
        }

        // กรณีบัญชีแอดมินเริ่มต้น (Fallback หากยังไม่ได้ Seed)
        if (rawUser === APP_LOGIN_USER && rawPass === APP_LOGIN_PASS) {
            const profile = {
                id: 'super_admin',
                username: APP_LOGIN_USER,
                fullName: 'ผู้ดูแลระบบหลัก (Admin)',
                role: 'แอดมิน',
                allowedBasins: ['ALL'],
                committeeBasins: [],
                active: true
            };
            const token = signAuthToken({ id: profile.id, username: profile.username, role: profile.role });
            return res.status(200).json({
                success: true,
                message: 'เข้าสู่ระบบสำเร็จ',
                user: profile.username,
                token,
                profile
            });
        }

        return res.status(401).json({
            success: false,
            message: 'ชื่อผู้ใช้งานหรือรหัสผ่านไม่ถูกต้อง'
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ดึงข้อมูลสิทธิ์ล่าสุดของผู้ใช้งานที่ล็อกอินอยู่
app.get('/api/me', async (req, res) => {
    try {
        const currentUser = await resolveSessionUser(req);
        if (!currentUser) {
            return res.status(401).json({ success: false, message: 'Session หมดอายุหรือไม่ถูกต้อง' });
        }
        return res.status(200).json({ success: true, profile: currentUser });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// รายชื่อสมาชิกทั้งหมด (เฉพาะแอดมิน)
app.get('/api/admin/users', requireAdmin, async (req, res) => {
    try {
        const users = await User.find().sort({ createdAt: -1 }).lean();
        return res.status(200).json({
            success: true,
            count: users.length,
            data: users.map(formatUserProfile)
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// เพิ่มสมาชิกใหม่ (เฉพาะแอดมิน)
app.post('/api/admin/users', requireAdmin, async (req, res) => {
    try {
        const { username, password, fullName, role, allowedBasins, committeeBasins } = req.body || {};
        const cleanUsername = String(username || '').trim();
        const cleanFullName = String(fullName || '').trim();
        const cleanPass = String(password || '');
        const cleanRole = VALID_USER_ROLES.includes(role) ? role : 'กรรมการ';

        if (!cleanUsername || !cleanPass || !cleanFullName) {
            return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อผู้ใช้งาน (User), รหัสผ่าน และชื่อ-นามสกุล ให้ครบถ้วน' });
        }
        if (cleanUsername.length < 3 || /\s/.test(cleanUsername)) {
            return res.status(400).json({ success: false, message: 'ชื่อผู้ใช้งานต้องมีอย่างน้อย 3 ตัวอักษร และห้ามมีช่องว่าง' });
        }
        if (cleanPass.length < 4) {
            return res.status(400).json({ success: false, message: 'รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร' });
        }

        const exists = await User.findOne({ username: cleanUsername }).lean();
        if (exists) {
            return res.status(409).json({ success: false, message: `ชื่อผู้ใช้งาน "${cleanUsername}" มีอยู่ในระบบแล้ว` });
        }

        const basinsArr = Array.isArray(allowedBasins)
            ? [...new Set(allowedBasins.map(b => String(b).trim()).filter(Boolean))]
            : [];
        const finalBasins = (cleanRole === 'แอดมิน' && basinsArr.length === 0) ? ['ALL'] : basinsArr;

        const committeeBasinsArr = (cleanRole === 'แอดมิน' || cleanRole === 'กรรมการ') && Array.isArray(committeeBasins)
            ? [...new Set(committeeBasins.map(b => String(b).trim()).filter(Boolean))]
            : [];

        const created = await User.create({
            username: cleanUsername,
            passwordHash: hashPassword(cleanPass),
            fullName: cleanFullName,
            role: cleanRole,
            allowedBasins: finalBasins,
            committeeBasins: committeeBasinsArr,
            active: true
        });

        return res.status(201).json({
            success: true,
            message: `เพิ่มสมาชิก "${cleanFullName}" (${cleanUsername}) เรียบร้อยแล้ว`,
            data: formatUserProfile(created)
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// แก้ไขข้อมูล / เปลี่ยนแปลงสิทธิ์สมาชิก (เฉพาะแอดมิน)
app.put('/api/admin/users/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { fullName, password, role, allowedBasins, committeeBasins, active } = req.body || {};

        const targetUser = await User.findById(id);
        if (!targetUser) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลสมาชิกที่ต้องการแก้ไข' });
        }

        const nextRole = (role && VALID_USER_ROLES.includes(role)) ? role : targetUser.role;
        const nextActive = (typeof active === 'boolean') ? active : targetUser.active;

        // ป้องกันการลดสิทธิ์หรือระงับบัญชีแอดมินคนสุดท้ายในระบบ
        if (targetUser.role === 'แอดมิน' && (nextRole !== 'แอดมิน' || nextActive === false)) {
            const otherAdmins = await User.countDocuments({ _id: { $ne: targetUser._id }, role: 'แอดมิน', active: { $ne: false } });
            if (otherAdmins === 0) {
                return res.status(400).json({ success: false, message: 'ไม่สามารถเปลี่ยนสถานะหรือระงับบัญชีแอดมินคนสุดท้ายของระบบได้' });
            }
        }

        if (fullName !== undefined && String(fullName).trim() !== '') {
            targetUser.fullName = String(fullName).trim();
        }
        targetUser.role = nextRole;
        targetUser.active = nextActive;

        if (Array.isArray(allowedBasins)) {
            const basinsArr = [...new Set(allowedBasins.map(b => String(b).trim()).filter(Boolean))];
            targetUser.allowedBasins = (nextRole === 'แอดมิน' && basinsArr.length === 0) ? ['ALL'] : basinsArr;
        }

        if (nextRole === 'ตัวแทนกรรมการ') {
            targetUser.committeeBasins = [];
        } else if (Array.isArray(committeeBasins)) {
            targetUser.committeeBasins = [...new Set(committeeBasins.map(b => String(b).trim()).filter(Boolean))];
        }

        if (password && String(password).trim() !== '') {
            if (String(password).length < 4) {
                return res.status(400).json({ success: false, message: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร' });
            }
            targetUser.passwordHash = hashPassword(String(password));
        }

        await targetUser.save();
        return res.status(200).json({
            success: true,
            message: `อัปเดตข้อมูลและสิทธิ์ของ "${targetUser.fullName}" เรียบร้อยแล้ว`,
            data: formatUserProfile(targetUser)
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ลบสมาชิก (เฉพาะแอดมิน)
app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const targetUser = await User.findById(id);
        if (!targetUser) {
            return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลสมาชิกที่ต้องการลบ' });
        }
        if (targetUser.username === req.currentUser.username) {
            return res.status(400).json({ success: false, message: 'ไม่สามารถลบบัญชีที่กำลังใช้งานอยู่ได้' });
        }
        if (targetUser.role === 'แอดมิน') {
            const otherAdmins = await User.countDocuments({ _id: { $ne: targetUser._id }, role: 'แอดมิน', active: { $ne: false } });
            if (otherAdmins === 0) {
                return res.status(400).json({ success: false, message: 'ไม่สามารถลบแอดมินคนสุดท้ายของระบบได้' });
            }
        }

        await User.deleteOne({ _id: targetUser._id });
        return res.status(200).json({
            success: true,
            message: `ลบสมาชิก "${targetUser.fullName}" (${targetUser.username}) เรียบร้อยแล้ว`
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 5. ฟังก์ชันจัดการโฟลเดอร์และรูปภาพ Google Drive
// ==========================================
const folderCache = new Map();

function extractDriveId(url) {
    if (!url) return null;
    const str = String(url);
    const ucMatch = str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (ucMatch) return ucMatch[1];
    const dMatch = str.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (dMatch) return dMatch[1];
    const apiMatch = str.match(/\/api\/images\/([a-zA-Z0-9_-]+)/);
    if (apiMatch) return apiMatch[1];
    return null;
}

app.get('/api/images/:fileId', async (req, res) => {
    try {
        const fileId = req.params.fileId;
        if (!driveAuthorized) {
            return res.redirect(`https://drive.google.com/thumbnail?id=${fileId}&sz=w800`);
        }
        const response = await drive.files.get(
            { fileId: fileId, alt: 'media' },
            { responseType: 'stream' }
        );
        res.setHeader('Cache-Control', 'public, max-age=86400');
        response.data.on('error', (err) => {
            console.error('❌ Image stream error:', err.message);
            if (!res.headersSent) {
                res.redirect(`https://drive.google.com/thumbnail?id=${fileId}&sz=w800`);
            } else {
                res.end();
            }
        });
        response.data.pipe(res);
    } catch (error) {
        console.error('❌ Fetch image API error:', error.message);
        res.redirect(`https://drive.google.com/thumbnail?id=${req.params.fileId}&sz=w800`);
    }
});

async function getTargetFolderId(folderPathArray, rootFolderId = GOOGLE_DRIVE_FOLDER_ID) {
    if (!driveAuthorized) return null;
    let currentParentId = rootFolderId || GOOGLE_DRIVE_FOLDER_ID;

    for (const folderName of folderPathArray) {
        if (!folderName || String(folderName).trim() === '' || folderName === 'ไม่ระบุ' || folderName === 'null') continue;

        const safeFolderName = String(folderName).trim();
        const cacheKey = `${currentParentId}_${safeFolderName}`;
        
        if (folderCache.has(cacheKey)) {
            currentParentId = folderCache.get(cacheKey);
            continue;
        }

        try {
            const escapedName = safeFolderName.replace(/'/g, "\\'");
            const query = `mimeType='application/vnd.google-apps.folder' and name='${escapedName}' and '${currentParentId}' in parents and trashed=false`;
            const res = await drive.files.list({ q: query, fields: 'files(id, name)', supportsAllDrives: true, includeItemsFromAllDrives: true });

            if (res.data.files && res.data.files.length > 0) {
                currentParentId = res.data.files[0].id;
                folderCache.set(cacheKey, currentParentId);
            } else {
                const folder = await drive.files.create({
                    requestBody: { name: safeFolderName, mimeType: 'application/vnd.google-apps.folder', parents: [currentParentId] },
                    fields: 'id', supportsAllDrives: true
                });
                
                await drive.permissions.create({ fileId: folder.data.id, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true });
                currentParentId = folder.data.id;
                folderCache.set(cacheKey, currentParentId);
            }
        } catch (err) {
            console.error(`❌ Google Drive API Error (สร้างโฟลเดอร์ ${safeFolderName}):`, err.message);
        }
    }
    return currentParentId;
}

async function uploadFileToFolder(file, targetFolderId, customPrefix = '') {
    if (!driveAuthorized) return null;
    try {
        const bufferStream = new stream.PassThrough();
        bufferStream.end(file.buffer);

        const extMatch = String(file.originalname || '').match(/(\.[a-zA-Z0-9]+)$/);
        const ext = extMatch ? extMatch[1] : '.jpg';
        const baseClean = String(file.originalname || 'photo.jpg').replace(/[^a-zA-Z0-9.-]/g, '_');
        const safeName = customPrefix
            ? `${customPrefix}_${Date.now()}${ext}`
            : `${Date.now()}-${baseClean}`;
        
        const response = await drive.files.create({
            requestBody: { name: safeName, parents: targetFolderId ? [targetFolderId] : [GOOGLE_DRIVE_FOLDER_ID] },
            media: { mimeType: file.mimetype, body: bufferStream },
            fields: 'id, name, webViewLink',
            supportsAllDrives: true,
        });

        await drive.permissions.create({
            fileId: response.data.id,
            requestBody: { role: 'reader', type: 'anyone' },
            supportsAllDrives: true,
        });

        const fileId = response.data.id;
        return {
            fileId: fileId,
            name: response.data.name,
            webViewLink: response.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
            thumbnailUrl: `/api/images/${fileId}`,
            uploadedAt: new Date().toISOString()
        };
    } catch (error) {
        console.error('❌ Google Drive Upload API Error:', error.message);
        return null;
    }
}

function isSupportedPdfImageBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 100) return false;
    const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    return isJpeg || isPng;
}

async function fetchImageBufferDirectly(fileId) {
    if (!fileId) return null;

    // 1. ดึงภาพย่อคมชัด (~40-80KB) ผ่าน Google Drive thumbnailLink เพื่อลดขนาด PDF (จากเกือบ 1GB เหลือไม่กี่ MB) และป้องกันไฟล์ขาดกลางทางบนเบราว์เซอร์
    if (driveAuthorized && drive) {
        try {
            const meta = await drive.files.get({
                fileId: fileId,
                fields: 'thumbnailLink',
                supportsAllDrives: true
            });
            const rawThumb = meta && meta.data && meta.data.thumbnailLink;
            if (rawThumb) {
                const resizedThumb = rawThumb.replace(/=s\d+.*$/, '=s720');
                const headers = { Accept: 'image/jpeg,image/png' };
                try {
                    const tokenRes = oauth2Client ? await oauth2Client.getAccessToken() : null;
                    const token = tokenRes && (typeof tokenRes === 'string' ? tokenRes : tokenRes.token);
                    if (token) headers.Authorization = `Bearer ${token}`;
                } catch (_) {}
                const thumbRes = await axios.get(resizedThumb, {
                    responseType: 'arraybuffer',
                    timeout: 10000,
                    headers
                });
                const buf = Buffer.from(thumbRes.data);
                if (isSupportedPdfImageBuffer(buf)) return buf;
            }
        } catch (_) {}
    }

    // 2. สำรอง: ดึงผ่าน Google Drive Public Thumbnail (กว้าง 720px)
    try {
        const pubRes = await axios.get(`https://drive.google.com/thumbnail?id=${fileId}&sz=w720`, {
            responseType: 'arraybuffer',
            timeout: 10000,
            maxRedirects: 5,
            headers: { Accept: 'image/jpeg,image/png' }
        });
        const buf = Buffer.from(pubRes.data);
        if (isSupportedPdfImageBuffer(buf)) return buf;
    } catch (_) {}

    // 3. สำรองสุดท้าย: ดึงไฟล์ต้นฉบับจาก Drive API เฉพาะกรณีดึงภาพย่อไม่สำเร็จ
    if (!driveAuthorized || !drive) return null;
    try {
        const response = await drive.files.get(
            { fileId: fileId, alt: 'media', supportsAllDrives: true },
            { responseType: 'arraybuffer', timeout: 15000 }
        );
        const buf = Buffer.from(response.data);
        return isSupportedPdfImageBuffer(buf) ? buf : null;
    } catch (error) {
        console.error(`❌ PDF Image Fetch Error (${fileId}):`, error.message);
        return null;
    }
}

// ==========================================
// 6. API: ดึงข้อมูลตรวจสอบสถานีแบบรวมศูนย์ (TorCheck + EquipmentCheck + Inspection เดิม)
// ==========================================
app.get('/api/inspections', checkApiAuth, async (req, res) => {
    try {
        const { year, term, basin, station } = req.query;
        const { unifiedList } = await buildUnifiedInspections({ year, term, basin, station });
        res.status(200).json({ success: true, count: unifiedList.length, data: unifiedList });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ดึงข้อมูลเดิมของหน้า inspection.html ตามเงื่อนไข ปี >> งวด >> ลุ่ม >> สถานี
app.get('/api/inspection/existing', checkApiAuth, async (req, res) => {
    try {
        const year = req.query.year || req.query.contractYear;
        const period = req.query.period || req.query.saya;
        const basin = req.query.basin || req.query.code;
        const station = req.query.station || req.query.id_name;

        if (!year || !period || !basin || !station) {
            return res.status(200).json({ success: true, exists: false, data: null });
        }

        const matched = await findRecordsByCompositeKey(
            Inspection,
            { yearField: 'contractYear', periodField: 'saya', basinField: 'code', stationField: 'id_name' },
            { year, period, basin, station }
        );
        const existing = matched[0] || null;
        return res.status(200).json({ success: true, exists: Boolean(existing), data: existing });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// คง Endpoint POST /api/inspection ไว้ โดยอัปเดตทับข้อมูลเดิมตามเงื่อนไข ปี >> งวด >> ลุ่ม >> สถานี
app.post('/api/inspection', upload.array('photos', 10), async (req, res) => {
    try {
        const formData = { ...req.body };
        const now = new Date();
        formData.timestamp = now;
        formData.contractYear = getThaiFiscalYear(now, formData.contractYear);
        formData.saya = formatPeriodLabel(formData.saya || 'งวดที่1');
        formData.code = String(formData.code || '').trim();
        formData.id_name = String(formData.id_name || '').trim();

        const keyParts = {
            year: formData.contractYear,
            period: formData.saya,
            basin: formData.code,
            station: formData.id_name
        };
        const inspectionFieldMap = {
            yearField: 'contractYear',
            periodField: 'saya',
            basinField: 'code',
            stationField: 'id_name'
        };

        const existingMatches = await findRecordsByCompositeKey(Inspection, inspectionFieldMap, keyParts);
        const prevDoc = existingMatches[0] || null;

        let hasExplicitExistingPhotos = false;
        let parsedExistingPhotos = [];
        if (typeof formData.existingPhotos === 'string') {
            hasExplicitExistingPhotos = true;
            if (formData.existingPhotos.trim() !== '') {
                try { parsedExistingPhotos = JSON.parse(formData.existingPhotos); } catch (e) { parsedExistingPhotos = []; }
            }
        } else if (Array.isArray(formData.existingPhotos)) {
            hasExplicitExistingPhotos = true;
            parsedExistingPhotos = formData.existingPhotos;
        }
        delete formData.existingPhotos;

        let geoAddress = (prevDoc && prevDoc.geoAddress) ? prevDoc.geoAddress : "ไม่ระบุพิกัด";
        if (formData.lat && formData.lon) {
            try {
                const osmUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${formData.lat}&lon=${formData.lon}&zoom=18&addressdetails=1`;
                const response = await axios.get(osmUrl, { headers: { 'User-Agent': 'MA_Inspection_App' }, timeout: 5000 });
                if (response.data && response.data.display_name) geoAddress = response.data.display_name;
            } catch (e) { geoAddress = "หาที่อยู่ไม่เจอ"; }
        } else if (prevDoc) {
            formData.lat = prevDoc.lat || '';
            formData.lon = prevDoc.lon || '';
        }
        formData.geoAddress = geoAddress;

        const yearFolder = `ปีงบ_${formData.contractYear}`;
        const term = formData.saya || 'ไม่ระบุงวด';
        const basin = formData.code || 'ไม่ระบุลุ่มน้ำ';
        const station = formData.id_name || 'ไม่ระบุสถานี';
        
        const targetFolderId = await getTargetFolderId([yearFolder, term, basin, station]);

        const uploadedPhotos = [];
        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const uploaded = await uploadFileToFolder(file, targetFolderId);
                if (uploaded) uploadedPhotos.push(uploaded);
            }
        }

        const basePhotos = hasExplicitExistingPhotos
            ? (Array.isArray(parsedExistingPhotos) ? parsedExistingPhotos : [])
            : (prevDoc && Array.isArray(prevDoc.photos) ? prevDoc.photos : []);
        const photos = [...basePhotos, ...uploadedPhotos];
        formData.photos = photos;

        const inspectorInfo = await extractInspectorInfo(req, formData.code || formData.basin || '');
        if (inspectorInfo.inspector_name) {
            formData.inspector_name = inspectorInfo.inspector_name;
            formData.inspector_username = inspectorInfo.inspector_username;
            formData.inspector_role = inspectorInfo.inspector_role;
        } else if (prevDoc && prevDoc.inspector_name) {
            formData.inspector_name = prevDoc.inspector_name;
            formData.inspector_username = prevDoc.inspector_username || '';
            formData.inspector_role = prevDoc.inspector_role || '';
        }

        const { doc: savedInspection, overwritten } = await upsertByCompositeKey(
            Inspection,
            inspectionFieldMap,
            keyParts,
            formData
        );
        
        res.status(200).json({
            success: true,
            overwritten,
            message: overwritten
                ? `อัปเดตทับข้อมูลเดิมสำเร็จ (ปี ${formData.contractYear} / ${formData.saya} / ${formData.code} / ${formData.id_name})`
                : 'บันทึกข้อมูลสำเร็จ',
            photos,
            data: savedInspection
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 7. API: รับ-ส่งข้อมูลสอบเทียบ (Calibration)
// ==========================================
const calibrationUploadFields = [
    { name: 'myFile', maxCount: 1 }, { name: 'myFile2', maxCount: 1 },
    { name: 'myFile3', maxCount: 1 }, { name: 'myFile4', maxCount: 1 },
    { name: 'myFile5', maxCount: 1 }, { name: 'myFile6', maxCount: 1 },
    { name: 'myFile7', maxCount: 1 }, { name: 'myFile8', maxCount: 1 }
];

// ดึงข้อมูลสอบเทียบเดิมตามเงื่อนไข ปี >> งวด >> ลุ่ม >> สถานี
app.get('/api/calibration/existing', checkApiAuth, async (req, res) => {
    try {
        const year = req.query.year || req.query.contractYear;
        const period = req.query.period || req.query.myDataPeriod;
        const basin = req.query.basin || req.query.myData0;
        const station = req.query.station || req.query.myData1;

        if (!year || !period || !basin || !station) {
            return res.status(200).json({ success: true, exists: false, data: null });
        }

        const matched = await findRecordsByCompositeKey(
            Calibration,
            { yearField: 'contractYear', periodField: 'myDataPeriod', basinField: 'myData0', stationField: 'myData1' },
            { year, period, basin, station }
        );
        const existing = matched[0] || null;
        return res.status(200).json({ success: true, exists: Boolean(existing), data: existing });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/calibration', upload.fields(calibrationUploadFields), async (req, res) => {
    try {
        const formData = { ...req.body };
        const now = new Date();
        formData.timestamp = now;
        formData.contractYear = getThaiFiscalYear(now, formData.contractYear);
        formData.myDataPeriod = formatPeriodLabel(formData.myDataPeriod || 'งวดที่1');
        formData.myData0 = String(formData.myData0 || '').trim();
        formData.myData1 = String(formData.myData1 || '').trim();

        const calibFieldMap = {
            yearField: 'contractYear',
            periodField: 'myDataPeriod',
            basinField: 'myData0',
            stationField: 'myData1'
        };
        const keyParts = {
            year: formData.contractYear,
            period: formData.myDataPeriod,
            basin: formData.myData0,
            station: formData.myData1
        };

        const existingMatches = await findRecordsByCompositeKey(Calibration, calibFieldMap, keyParts);
        const prevDoc = existingMatches[0] || null;
        
        const yearFolder = `ปีงบ_${formData.contractYear}`;
        const term = formData.myDataPeriod || 'ไม่ระบุงวด';
        const basin = formData.myData0 || 'ไม่ระบุลุ่มน้ำ';
        const station = formData.myData1 || 'ไม่ระบุสถานี';
        
        const targetFolderId = await getTargetFolderId([yearFolder, term, basin, station]);

        const fileFields = ['myFile', 'myFile2', 'myFile3', 'myFile4', 'myFile5', 'myFile6', 'myFile7', 'myFile8'];
        
        await Promise.all(fileFields.map(async (field, index) => {
            const urlField = index === 0 ? 'myFileUrl' : `myFileUrl${index + 1}`;
            const existingKey = `existing_${urlField}`;
            const hasExplicitExisting = Object.prototype.hasOwnProperty.call(req.body, existingKey);
            const explicitUrl = hasExplicitExisting ? String(req.body[existingKey] || '').trim() : '';
            delete formData[existingKey];
            
            if (req.files && req.files[field] && req.files[field].length > 0) {
                const file = req.files[field][0];
                const uploaded = await uploadFileToFolder(file, targetFolderId);
                formData[urlField] = uploaded ? uploaded.thumbnailUrl : (hasExplicitExisting ? explicitUrl : (prevDoc && prevDoc[urlField] ? prevDoc[urlField] : ''));
            } else if (hasExplicitExisting) {
                formData[urlField] = explicitUrl;
            } else if (prevDoc && prevDoc[urlField]) {
                formData[urlField] = prevDoc[urlField];
            } else {
                formData[urlField] = ''; 
            }
        }));

        const inspectorInfo = await extractInspectorInfo(req, formData.myData0 || '');
        if (inspectorInfo.inspector_name) {
            formData.inspector_name = inspectorInfo.inspector_name;
            formData.inspector_username = inspectorInfo.inspector_username;
            formData.inspector_role = inspectorInfo.inspector_role;
        } else if (prevDoc && prevDoc.inspector_name) {
            formData.inspector_name = prevDoc.inspector_name;
            formData.inspector_username = prevDoc.inspector_username || '';
            formData.inspector_role = prevDoc.inspector_role || '';
        }

        const { doc: savedCalibration, overwritten } = await upsertByCompositeKey(
            Calibration,
            calibFieldMap,
            keyParts,
            formData
        );
        
        res.status(200).json({
            success: true,
            overwritten,
            message: overwritten
                ? `อัปเดตทับข้อมูลสอบเทียบเดิมสำเร็จ (ปี ${formData.contractYear} / ${formData.myDataPeriod} / ${formData.myData0} / ${formData.myData1})`
                : 'บันทึกข้อมูลสอบเทียบสำเร็จ',
            data: savedCalibration
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/calibrations', checkApiAuth, async (req, res) => {
    try {
        const rawData = await Calibration.find().sort({ timestamp: -1, createdAt: -1 }).lean();
        const data = deduplicateByCompositeKey(rawData, {
            yearField: 'contractYear',
            periodField: 'myDataPeriod',
            basinField: 'myData0',
            stationField: 'myData1'
        });
        res.status(200).json({ success: true, data: data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 8. API: ระบบเชื่อมต่อข้อมูล MAM (mam_equipment & mam_tor_tasks)
// ==========================================

app.all('/api/mam/sync', async (req, res) => {
    try {
        const key = req.headers['x-api-key'] ||
                    (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : '') ||
                    req.query.key;

        if (key !== CRON_SECRET && key !== ADMIN_KEY) {
            return res.status(401).json({ success: false, message: 'Forbidden: Invalid Sync Key' });
        }

        const year = req.query.year || req.body?.year || getThaiFiscalYear(new Date());
        const force = req.query.force === 'true' || req.body?.force === true;

        console.log(`[SYNC] เริ่มต้นซิงก์ข้อมูลจาก MAM สำหรับปีงบประมาณ ${year}...`);
        const result = await importFromMam(year, { force });
        res.status(200).json({
            success: true,
            message: `ซิงก์ข้อมูลจากระบบ MAM ปีสัญญา ${year} สำเร็จ`,
            result
        });
    } catch (error) {
        console.error('❌ MAM Sync Error:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/mam/sync-status', checkApiAuth, async (req, res) => {
    try {
        const meta = await MamSyncMeta.find().lean();
        const equipCount = await MamEquipment.countDocuments();
        const taskCount = await MamTorTask.countDocuments();
        res.status(200).json({
            success: true,
            collections: { mam_equipment: equipCount, mam_tor_tasks: taskCount },
            meta
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/mam/categories', checkApiAuth, async (req, res) => {
    try {
        const rawCats = await MamEquipment.distinct('category');
        const categories = [...new Set(
            rawCats
                .map(c => cleanExcelFormulaEscape(c))
                .filter(c => c && String(c).trim() !== '' && String(c).trim() !== '-')
        )].sort((a, b) => String(a).localeCompare(String(b), 'th'));
        res.status(200).json({ success: true, count: categories.length, categories });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/mam/stations', checkApiAuth, async (req, res) => {
    try {
        const { basin } = req.query;
        const stationMap = {};

        const dbCount = await MamEquipment.estimatedDocumentCount();
        if (dbCount > 0) {
            const aliases = getBasinAliases(basin);
            const query = aliases.length > 0 ? { basin: { $in: aliases } } : {};
            const docs = await MamEquipment.find(query, { station_id: 1, station_name: 1 }).lean();
            docs.forEach(item => {
                const stId = cleanExcelFormulaEscape(item.station_id);
                const stName = cleanExcelFormulaEscape(item.station_name);
                if (stId && !stationMap[stId]) {
                    stationMap[stId] = stName || stId;
                }
            });
        }

        res.status(200).json({ success: true, stations: stationMap });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/mam/equipment', checkApiAuth, async (req, res) => {
    try {
        const { basin, station, year, period } = req.query;
        if (!station) {
            return res.status(400).json({ success: false, message: 'กรุณาระบุรหัสสถานี (station)' });
        }

        const rawStation = String(station).trim();
        const normStation = normalizeStationCode(rawStation);
        let mappedItems = [];
        let dataSource = 'mam_equipment';

        const stRegex = buildStationCodeRegex(rawStation);
        let dbDocs = await MamEquipment.find({
            $or: [
                { station_id: rawStation },
                { station_id: normStation },
                ...(stRegex ? [{ station_id: stRegex }] : [])
            ]
        }).lean();

        if (basin && String(basin).toUpperCase() !== 'ALL' && dbDocs.length > 0) {
            const aliases = getBasinAliases(basin);
            const byBasin = dbDocs.filter(d => aliases.includes(d.basin));
            if (byBasin.length > 0) dbDocs = byBasin;
        }

        mappedItems = dbDocs.map(doc => ({
            id: cleanExcelFormulaEscape(doc.equipment_id || doc.id || ''),
            equipment_id: cleanExcelFormulaEscape(doc.equipment_id || doc.id || ''),
            station_id: cleanExcelFormulaEscape(doc.station_id || doc.station_code || ''),
            station_code: cleanExcelFormulaEscape(doc.station_id || doc.station_code || ''),
            station_name: cleanExcelFormulaEscape(doc.station_name || doc.station_id || ''),
            basin: cleanExcelFormulaEscape(doc.basin || ''),
            sub_basin: cleanExcelFormulaEscape(doc.sub_basin || '-'),
            location_point: cleanExcelFormulaEscape(doc.location_point || '-') || '-',
            category: cleanExcelFormulaEscape(doc.category || '-') || '-',
            brand: cleanExcelFormulaEscape(doc.brand || '-') || '-',
            model: cleanExcelFormulaEscape(doc.model || '-') || '-',
            serial_number: cleanExcelFormulaEscape(doc.serial_number || '-') || '-',
            mam_status_code: doc.mam_status_code !== undefined ? String(doc.mam_status_code).trim() : '',
            mam_status: cleanExcelFormulaEscape(doc.mam_status || 'ไม่ทราบ') || 'ไม่ทราบ',
            install_date: cleanExcelFormulaEscape(doc.install_date || '-') || '-',
            mam_remark: cleanExcelFormulaEscape(doc.mam_remark || ''),
            generated_at: doc.generated_at || ''
        }));

        let savedRecord = null;
        if (year && period) {
            const matchedEquip = await findRecordsByCompositeKey(
                EquipmentCheck,
                { yearField: 'contractYear', periodField: 'period', basinField: 'basin', stationField: 'station_code' },
                { year, period, basin: basin || '', station: rawStation }
            );
            savedRecord = matchedEquip[0] || null;
        }

        res.status(200).json({
            success: true,
            source: dataSource,
            count: mappedItems.length,
            data: mappedItems,
            savedRecord: savedRecord
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// รองรับทั้ง JSON และ Multipart Form-Data (อัปโหลดรูปอุปกรณ์ที่หายไปสูงสุด 3 รูปต่อรายการ)
app.post('/api/mam/equipment-check', checkApiAuth, upload.any(), async (req, res) => {
    try {
        let { contractYear, period, basin, station_code, station_name, items, inspector_note } = req.body;
        if (typeof items === 'string') {
            try { items = JSON.parse(items); } catch (e) { items = null; }
        }
        if (!station_code || !Array.isArray(items)) {
            return res.status(400).json({ success: false, message: 'ข้อมูลสถานีหรือรายการอุปกรณ์ไม่ครบถ้วน' });
        }

        const now = new Date();
        const yearVal = getThaiFiscalYear(now, contractYear);
        const periodLabel = formatPeriodLabel(period || 'งวดที่1');
        const cleanStationCode = String(station_code).trim();

        // อัปโหลดรูปภาพประกอบสำหรับอุปกรณ์ที่หายไป / อุปกรณ์ที่เพิ่มใหม่
        // โครงสร้างโฟลเดอร์ Google Drive (equipment): ปีสัญญา >>> งวดที่ >>> ลุ่มน้ำ >>> รหัสสถานี >>> อุปกรณ์ที่เพิ่ม >>> ภาพถ่าย
        const PHOTO_SLOT_META = [
            { slot: 0, label: 'ภาพรวมอุปกรณ์', prefix: '1_overview' },
            { slot: 1, label: 'ภาพถ่ายยี่ห้อ/รุ่น', prefix: '2_brand_model' },
            { slot: 2, label: 'รหัสอุปกรณ์ S/N', prefix: '3_serial_number' }
        ];

        if (Array.isArray(req.files) && req.files.length > 0) {
            const yearFolder = `ปีสัญญา_${yearVal}`;
            for (const file of req.files) {
                const slotMatch = String(file.fieldname || '').match(/^equip_photo_(\d+)_([0-2])$/);
                const legacyMatch = !slotMatch ? String(file.fieldname || '').match(/^missing_photos_(\d+)$/) : null;
                if (!slotMatch && !legacyMatch) continue;

                const itemIdx = parseInt((slotMatch || legacyMatch)[1], 10);
                const itemObj = items[itemIdx];
                if (!itemObj) continue;

                const equipFolderName = String(itemObj.category || 'อุปกรณ์อื่นๆ').trim().replace(/[\\/:*?"<>|]/g, '_') || 'อุปกรณ์อื่นๆ';
                const targetFolderId = await getTargetFolderId(
                    [yearFolder, periodLabel, basin || 'ไม่ระบุลุ่มน้ำ', cleanStationCode, equipFolderName, 'ภาพถ่าย'],
                    GOOGLE_DRIVE_EQUIPMENT_FOLDER_ID
                );

                if (!Array.isArray(itemObj.missing_photos)) {
                    itemObj.missing_photos = [null, null, null];
                }

                if (slotMatch) {
                    const slotIdx = parseInt(slotMatch[2], 10);
                    const meta = PHOTO_SLOT_META[slotIdx] || PHOTO_SLOT_META[0];
                    const uploaded = await uploadFileToFolder(file, targetFolderId, meta.prefix);
                    if (uploaded) {
                        while (itemObj.missing_photos.length < 3) itemObj.missing_photos.push(null);
                        itemObj.missing_photos[slotIdx] = {
                            ...uploaded,
                            slot: slotIdx,
                            label: meta.label
                        };
                    }
                } else {
                    const nextSlot = itemObj.missing_photos.findIndex(x => !x);
                    const slotIdx = nextSlot >= 0 ? nextSlot : itemObj.missing_photos.length;
                    if (slotIdx < 3) {
                        const meta = PHOTO_SLOT_META[slotIdx] || PHOTO_SLOT_META[0];
                        const uploaded = await uploadFileToFolder(file, targetFolderId, meta.prefix);
                        if (uploaded) {
                            while (itemObj.missing_photos.length < 3) itemObj.missing_photos.push(null);
                            itemObj.missing_photos[slotIdx] = {
                                ...uploaded,
                                slot: slotIdx,
                                label: meta.label
                            };
                        }
                    }
                }
            }
        }

        const cleanBasin = String(basin || '-').trim();

        // ปรับโครงสร้างและมาตรฐานข้อมูลของไฟล์ mam_equipment.html ก่อนบันทึกลง collection equipmentchecks
        // แยกตัวแปรออกจาก mam_equipment ชัดเจน (ไม่เก็บ mam_status/mam_remark ดิบมาทับสถานะที่เราตรวจเอง)
        items = items.map(it => {
            if (!it || typeof it !== 'object') return it;
            const isAdded = it.is_added_missing === true;
            const rawSt = (it.equip_status !== undefined && it.equip_status !== '')
                ? it.equip_status
                : it.inspected_status;
            const s = String(rawSt === undefined || rawSt === null ? '' : rawSt).trim();
            const sl = s.toLowerCase();
            const isBrokenOp = rawSt === false || sl === 'false' || s === 'ชำรุด' || s === 'ขัดข้อง' || s === 'ใช้งานไม่ได้' || s === 'ไม่ผ่าน' || s === '0';

            let finalStatus = 'ปกติ';
            if (isAdded) {
                finalStatus = isBrokenOp ? 'ชำรุด' : 'ปกติ';
            } else if (s === 'หายไป' || s === 'สูญหาย' || s === 'อุปกรณ์ที่หายไป') {
                finalStatus = 'หายไป';
            } else if (s === 'แก้ไขข้อมูล' || s === 'แก้ไข ข้อมูล') {
                finalStatus = 'แก้ไขข้อมูล';
            } else {
                finalStatus = isBrokenOp ? 'ชำรุด' : 'ปกติ';
            }

            const finalRemark = String(
                (it.equip_remark !== undefined && it.equip_remark !== null) ? it.equip_remark : (it.inspected_remark || '')
            ).trim();
            const refStatus = String(it.mam_ref_status || it.mam_status || (isAdded ? 'ไม่พบใน MAM' : '')).trim();

            return {
                equipment_id: String(it.equipment_id || it.id || '').trim(),
                station_code: cleanStationCode,
                station_name: station_name || cleanStationCode,
                basin: cleanBasin,
                sub_basin: String(it.sub_basin || '-').trim() || '-',
                location_point: String(it.location_point || '-').trim() || '-',
                category: String(it.category || '-').trim() || '-',
                brand: String(it.brand || '-').trim() || '-',
                model: String(it.model || '-').trim() || '-',
                serial_number: String(it.serial_number || '-').trim() || '-',
                install_date: String(it.install_date || '-').trim() || '-',
                equip_status: finalStatus,
                inspected_status: finalStatus,
                equip_remark: finalRemark,
                inspected_remark: finalRemark,
                mam_ref_status: refStatus,
                is_added_missing: isAdded,
                missing_status: isAdded
                    ? ((it.missing_status && String(it.missing_status).trim() !== '') ? String(it.missing_status).trim() : 'หายไป (ไม่พบใน MAM / สูญหาย)')
                    : '',
                is_wrong_info: !isAdded && finalStatus === 'แก้ไขข้อมูล',
                corrected_brand: String(it.corrected_brand || '').trim(),
                corrected_model: String(it.corrected_model || '').trim(),
                corrected_sn: String(it.corrected_sn || '').trim(),
                missing_photos: Array.isArray(it.missing_photos) ? it.missing_photos : [null, null, null]
            };
        });
        const inspectorInfo = await extractInspectorInfo(req, cleanBasin);
        const recordData = {
            contractYear: yearVal,
            period: periodLabel,
            basin: cleanBasin,
            station_code: cleanStationCode,
            station_name: station_name || cleanStationCode,
            items: items,
            inspector_note: inspector_note || '',
            inspector_name: inspectorInfo.inspector_name || '',
            inspector_username: inspectorInfo.inspector_username || '',
            inspector_role: inspectorInfo.inspector_role || '',
            timestamp: now
        };

        const { doc: saved, overwritten } = await upsertByCompositeKey(
            EquipmentCheck,
            { yearField: 'contractYear', periodField: 'period', basinField: 'basin', stationField: 'station_code' },
            { year: recordData.contractYear, period: recordData.period, basin: recordData.basin, station: recordData.station_code },
            recordData
        );

        res.status(200).json({
            success: true,
            overwritten,
            message: overwritten
                ? `อัปเดตทับข้อมูลการตรวจสอบอุปกรณ์เดิมเรียบร้อยแล้ว (ปี ${recordData.contractYear} / ${recordData.period} / ${recordData.basin} / ${recordData.station_code})`
                : 'บันทึกผลการตรวจสอบอุปกรณ์ประจำสถานีเรียบร้อยแล้ว',
            data: saved
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/mam/tor-tasks', checkApiAuth, async (req, res) => {
    try {
        const { year, period, basin, station } = req.query;
        if (!station) {
            return res.status(400).json({ success: false, message: 'กรุณาระบุรหัสสถานี (station)' });
        }

        const contractYear = String(year || getThaiFiscalYear(new Date())).trim();
        const periodNum = parsePeriodNumber(period || '1');
        const periodLabel = formatPeriodLabel(periodNum);
        const rawStation = String(station).trim();
        const normStation = normalizeStationCode(rawStation);

        const stRegex = buildStationCodeRegex(rawStation);
        let rows = await MamTorTask.find({
            contract_year: contractYear,
            period: { $in: [periodNum, periodLabel] },
            $or: [
                { station_id: rawStation },
                { station_id: normStation },
                ...(stRegex ? [{ station_id: stRegex }] : [])
            ]
        }).lean();

        let dataSource = 'mam_tor_tasks';

        // กรณีไม่มีใบงานใน mam_tor_tasks ของปีนั้น ให้สร้างโครงสร้างพื้นฐาน 3 ขั้นตอนเพื่อให้กรรมการยังสามารถตรวจสถานีถ่ายรูปและจับ GPS ได้
        if (!rows || rows.length === 0) {
            rows = [
                {
                    contract_year: contractYear,
                    period: periodNum,
                    basin: basin || '-',
                    station_id: rawStation,
                    station_name: rawStation,
                    task_type: 'general',
                    task_key: 'step_2',
                    task_name: 'ทำความสะอาดบริเวณสถานีและอุปกรณ์ (มาตรฐาน TOR)'
                },
                {
                    contract_year: contractYear,
                    period: periodNum,
                    basin: basin || '-',
                    station_id: rawStation,
                    station_name: rawStation,
                    task_type: 'general',
                    task_key: 'step_3',
                    task_name: 'สอบเทียบค่าระดับน้ำและน้ำฝน (มาตรฐาน TOR)'
                },
                {
                    contract_year: contractYear,
                    period: periodNum,
                    basin: basin || '-',
                    station_id: rawStation,
                    station_name: rawStation,
                    task_type: 'general',
                    task_key: 'step_4',
                    task_name: 'ตรวจสอบการทำงานของอุปกรณ์ประจำสถานี (มาตรฐาน TOR)'
                }
            ];
            dataSource = 'default_tor_template';
        }

        const cleanedRows = rows.map(r => {
            const obj = {};
            for (const k of Object.keys(r)) {
                if (k === '_id' || k === '__v') continue;
                obj[k] = cleanExcelFormulaEscape(r[k]);
            }
            return obj;
        });

        const first = cleanedRows[0];
        const generalTasks = cleanedRows
            .filter(r => r.task_type === 'general')
            .sort((a, b) => String(a.task_key).localeCompare(String(b.task_key)));
        const extraTasks = cleanedRows.filter(r => r.task_type === 'extra');

        const matchedTor = await findRecordsByCompositeKey(
            TorCheck,
            { yearField: 'contractYear', periodField: 'period', basinField: 'basin', stationField: 'station_id' },
            { year: contractYear, period: periodNum, basin: basin || first.basin || '', station: rawStation }
        );
        const savedCheck = matchedTor[0] || null;

        res.status(200).json({
            success: true,
            source: dataSource,
            summary: {
                contract_year: first.contract_year,
                period: first.period,
                period_label: formatPeriodLabel(first.period),
                basin: first.basin,
                sub_basin: first.sub_basin || '-',
                station_id: first.station_id,
                station_name: first.station_name,
                contract_id: first.contract_id || '-',
                contract_name: first.contract_name || '-',
                mam_record_id: first.mam_record_id || '-',
                job_status_code: first.job_status_code ?? '',
                job_status: first.job_status || '-',
                checked_in_at: first.checked_in_at || '',
                contractor_note: first.contractor_note || '',
                extra_works_status: first.extra_works_status || '-',
                generated_at: first.generated_at || ''
            },
            generalTasks,
            extraTasks,
            rows: cleanedRows,
            savedCheck
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// รองรับทั้ง JSON และ Multipart Form-Data (อัปโหลดรูปถ่ายสภาพสถานีสูงสุด 4 รูป + พิกัด GPS)
app.post('/api/mam/tor-check', checkApiAuth, upload.array('photos', 4), async (req, res) => {
    try {
        let {
            contractYear,
            period,
            basin,
            station_id,
            station_name,
            mam_record_id,
            evaluations,
            standard_checks,
            committee_note,
            inspector_note,
            lat,
            lon,
            existingPhotos
        } = req.body;

        // กรณีส่งมาแบบ FormData ค่า evaluations, standard_checks และ existingPhotos จะเป็น JSON String
        if (typeof evaluations === 'string') {
            try { evaluations = JSON.parse(evaluations); } catch (e) { evaluations = []; }
        }
        if (typeof standard_checks === 'string' && standard_checks.trim() !== '') {
            try { standard_checks = JSON.parse(standard_checks); } catch (e) { standard_checks = null; }
        }
        let hasExplicitExistingPhotos = false;
        let parsedExistingPhotos = [];
        if (typeof existingPhotos === 'string') {
            hasExplicitExistingPhotos = true;
            if (existingPhotos.trim() !== '') {
                try { parsedExistingPhotos = JSON.parse(existingPhotos); } catch (e) { parsedExistingPhotos = []; }
            }
        } else if (Array.isArray(existingPhotos)) {
            hasExplicitExistingPhotos = true;
            parsedExistingPhotos = existingPhotos;
        }

        if (!station_id || !Array.isArray(evaluations)) {
            return res.status(400).json({ success: false, message: 'ข้อมูลการตรวจรับงานตาม TOR ไม่ครบถ้วน' });
        }

        const now = new Date();
        const yearVal = getThaiFiscalYear(now, contractYear);
        const periodNum = parsePeriodNumber(period || '1');
        const periodLabel = formatPeriodLabel(periodNum);
        const cleanStationId = String(station_id).trim();

        // ค้นหาที่อยู่จากพิกัด GPS (Reverse Geocoding)
        let geoAddress = "ไม่ระบุพิกัด";
        if (lat && lon) {
            try {
                const osmUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1`;
                const response = await axios.get(osmUrl, { headers: { 'User-Agent': 'MA_Inspection_App' }, timeout: 5000 });
                if (response.data && response.data.display_name) geoAddress = response.data.display_name;
            } catch (e) {
                geoAddress = "หาที่อยู่ไม่เจอ";
            }
        }

        // รวมรูปเดิมที่เคยอัปโหลดไว้ (ถ้ามี) กับรูปใหม่ — บังคับไม่เกิน 4 รูปตามลำดับแรกไปสุดท้าย
        const cleanBasin = String(basin || '-').trim();
        const torFieldMap = { yearField: 'contractYear', periodField: 'period', basinField: 'basin', stationField: 'station_id' };
        const torKeyParts = { year: yearVal, period: periodNum, basin: cleanBasin, station: cleanStationId };
        const matchedPrevTor = await findRecordsByCompositeKey(TorCheck, torFieldMap, torKeyParts);
        const prevDoc = matchedPrevTor[0] || null;

        const rawBasePhotos = hasExplicitExistingPhotos
            ? parsedExistingPhotos
            : (prevDoc && Array.isArray(prevDoc.photos) ? prevDoc.photos : []);
        const basePhotos = Array.isArray(rawBasePhotos) ? rawBasePhotos.slice(0, 4) : [];

        // อัปโหลดรูปภาพใหม่ขึ้น Google Drive เฉพาะจำนวนที่ยังไม่เกิน 4 รูป
        const uploadedPhotos = [];
        const remainingSlots = Math.max(0, 4 - basePhotos.length);
        const filesToUpload = (req.files && req.files.length > 0 && remainingSlots > 0)
            ? req.files.slice(0, remainingSlots)
            : [];
        if (filesToUpload.length > 0) {
            const yearFolder = `ปีงบ_${yearVal}`;
            const targetFolderId = await getTargetFolderId([yearFolder, periodLabel, cleanBasin || 'ไม่ระบุลุ่มน้ำ', cleanStationId]);
            for (const file of filesToUpload) {
                const uploaded = await uploadFileToFolder(file, targetFolderId);
                if (uploaded) uploadedPhotos.push(uploaded);
            }
        }

        const finalPhotos = [...basePhotos, ...uploadedPhotos].slice(0, 4);

        // ทำความสะอาดโครงสร้าง evaluations ให้เก็บเฉพาะตัวแปรของไฟล์ tor_inspection.html ลงใน collection torchecks
        const cleanEvaluations = evaluations
            .filter(ev => ev && typeof ev === 'object')
            .map(ev => ({
                task_key: String(ev.task_key || '').trim(),
                task_name: String(ev.task_name || '-').trim(),
                task_type: String(ev.task_type || 'extra').trim(),
                field_status: String(ev.field_status || '').trim(),
                quantity: ev.quantity !== undefined && ev.quantity !== null ? String(ev.quantity) : '',
                unit: String(ev.unit || '').trim(),
                contract_required_quantity: ev.contract_required_quantity !== undefined && ev.contract_required_quantity !== null ? String(ev.contract_required_quantity) : '',
                description: String(ev.description || '').trim(),
                result: String(ev.result || 'ผ่าน').trim(),
                comment: String(ev.comment || '').trim()
            }));

        const inspectorInfo = await extractInspectorInfo(req, cleanBasin);
        const recordData = {
            contractYear: yearVal,
            period: periodNum,
            period_label: periodLabel,
            basin: cleanBasin,
            station_id: cleanStationId,
            station_name: station_name || cleanStationId,
            mam_record_id: mam_record_id || '',
            evaluations: cleanEvaluations,
            standard_checks: (standard_checks && typeof standard_checks === 'object') ? standard_checks : (prevDoc ? prevDoc.standard_checks : null),
            committee_note: committee_note || '',
            inspector_note: inspector_note || '',
            inspector_name: inspectorInfo.inspector_name || (prevDoc ? prevDoc.inspector_name : '') || '',
            inspector_username: inspectorInfo.inspector_username || (prevDoc ? prevDoc.inspector_username : '') || '',
            inspector_role: inspectorInfo.inspector_role || (prevDoc ? prevDoc.inspector_role : '') || '',
            lat: lat || (prevDoc ? prevDoc.lat : '') || '',
            lon: lon || (prevDoc ? prevDoc.lon : '') || '',
            geoAddress: (lat && lon) ? geoAddress : ((prevDoc && prevDoc.geoAddress) ? prevDoc.geoAddress : 'ไม่ระบุพิกัด'),
            photos: finalPhotos,
            timestamp: now
        };

        const { doc: saved, overwritten } = await upsertByCompositeKey(
            TorCheck,
            torFieldMap,
            torKeyParts,
            recordData
        );

        res.status(200).json({
            success: true,
            overwritten,
            message: overwritten
                ? `อัปเดตทับข้อมูลตรวจรับงาน TOR เดิมเรียบร้อยแล้ว (ปี ${recordData.contractYear} / ${periodLabel} / ${recordData.basin} / ${recordData.station_id})`
                : 'บันทึกผลการตรวจรับงานตาม TOR พิกัด GPS และภาพถ่ายสถานีเรียบร้อยแล้ว',
            data: saved,
            photos: finalPhotos
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 8.1 API สำหรับหน้ารายงานผลการตรวจสอบอุปกรณ์
// ==========================================
app.get('/api/mam/report/equipment', checkApiAuth, async (req, res) => {
    try {
        const { year, period, basin, station } = req.query;
        let query = {};

        if (year && year !== 'all' && year !== 'ALL') query.contractYear = String(year).trim();
        if (period && period !== 'all' && period !== 'ALL') {
            query.period = buildPeriodRegex(period);
        }
        if (basin && basin !== 'all' && basin !== 'ALL') {
            const aliases = getBasinAliases(basin);
            query.basin = aliases.length > 1 ? { $in: aliases } : basin;
        }
        if (station && station.trim() !== '' && station.toLowerCase() !== 'all') {
            const stReg = buildStationCodeRegex(station);
            if (stReg) query.station_code = stReg;
        }

        const rawData = await EquipmentCheck.find(query).sort({ timestamp: -1, createdAt: -1 }).lean();
        const data = deduplicateByCompositeKey(rawData, {
            yearField: 'contractYear',
            periodField: 'period',
            basinField: 'basin',
            stationField: 'station_code'
        });
        res.status(200).json({ success: true, count: data.length, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 8.2 API สำหรับหน้ารายงานผลการตรวจรับงาน TOR
// ==========================================
app.get('/api/mam/report/tor', checkApiAuth, async (req, res) => {
    try {
        const { year, period, basin, station } = req.query;
        let query = {};

        if (year && year !== 'all' && year !== 'ALL') query.contractYear = String(year).trim();
        if (period && period !== 'all' && period !== 'ALL') {
            query.period = buildPeriodRegex(period);
        }
        if (basin && basin !== 'all' && basin !== 'ALL') {
            const aliases = getBasinAliases(basin);
            query.basin = aliases.length > 1 ? { $in: aliases } : basin;
        }
        if (station && station.trim() !== '' && station.toLowerCase() !== 'all') {
            const stReg = buildStationCodeRegex(station);
            if (stReg) query.station_id = stReg;
        }

        const rawData = await TorCheck.find(query).sort({ timestamp: -1, createdAt: -1 }).lean();
        const data = deduplicateByCompositeKey(rawData, {
            yearField: 'contractYear',
            periodField: 'period',
            basinField: 'basin',
            stationField: 'station_id'
        });
        res.status(200).json({ success: true, count: data.length, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ===============================================
// 8.3 API สถิติจำนวนสถานีทำ MA (สำหรับหน้า report_summary.html และ PDF)
// ===============================================
async function getSummaryBasinStats({ year = 'all', term = 'all', basin = 'all', station = 'all' }) {
    let totalBasinStations = 0;
    if (String(station).toLowerCase() !== 'all' && String(station).trim() !== '') {
        totalBasinStations = 1;
    } else if (svStationsData) {
        if (String(basin).toLowerCase() !== 'all') {
            totalBasinStations = svStationsData[basin] ? Object.keys(svStationsData[basin]).length : 0;
        } else {
            Object.values(svStationsData).forEach(stMap => {
                totalBasinStations += Object.keys(stMap || {}).length;
            });
        }
    }

    const torTaskQuery = {};
    if (String(year).toLowerCase() !== 'all') torTaskQuery.contract_year = String(year).trim();
    if (String(term).toLowerCase() !== 'all') {
        const pNum = parsePeriodNumber(term);
        torTaskQuery.period = { $in: [pNum, formatPeriodLabel(pNum)] };
    }
    if (String(basin).toLowerCase() !== 'all') {
        const aliases = getBasinAliases(basin);
        torTaskQuery.basin = aliases.length > 1 ? { $in: aliases } : basin;
    }
    if (String(station).toLowerCase() !== 'all' && String(station).trim() !== '') {
        const stReg = buildStationCodeRegex(station);
        if (stReg) torTaskQuery.station_id = stReg;
    }

    let maStationCount = 0;
    try {
        const distinctStations = await MamTorTask.distinct('station_id', torTaskQuery);
        const normSet = new Set(distinctStations.map(s => normalizeStationCode(s)).filter(Boolean));
        maStationCount = normSet.size;
    } catch (e) {
        maStationCount = 0;
    }

    return { totalBasinStations, maStationCount };
}

app.get('/api/report/summary-meta', checkApiAuth, async (req, res) => {
    try {
        const { year = 'all', term = 'all', basin = 'all', station = 'all' } = req.query;
        const stats = await getSummaryBasinStats({ year, term, basin, station });
        res.status(200).json({ success: true, ...stats });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ดึงข้อมูลสรุปรายงานตรงจาก collection ของระบบเราเอง (equipmentchecks + torchecks + calibrations + inspections)
// โดยไม่ดึงข้อมูลดิบจาก mam_equipment มาปะปนหรือทับผลการตรวจสอบของเรา
app.get('/api/report/summary-data', checkApiAuth, async (req, res) => {
    try {
        const { year = 'all', term = 'all', basin = 'all', station = 'all' } = req.query;
        let calibQuery = {};
        if (String(term).toLowerCase() !== 'all') {
            calibQuery.myDataPeriod = buildPeriodRegex(term);
        }
        if (String(basin).toLowerCase() !== 'all') {
            const aliases = getBasinAliases(basin);
            calibQuery.myData0 = aliases.length > 1 ? { $in: aliases } : basin;
        }
        if (String(station).toLowerCase() !== 'all' && String(station).trim() !== '') {
            const stReg = buildStationCodeRegex(station);
            if (stReg) calibQuery.myData1 = stReg;
        }

        const [{ unifiedList, torList, equipList }, rawCalibData] = await Promise.all([
            buildUnifiedInspections({ year, term, basin, station }),
            Calibration.find(calibQuery).sort({ timestamp: -1, createdAt: -1 }).lean()
        ]);

        let calibrations = deduplicateByCompositeKey(rawCalibData, {
            yearField: 'contractYear',
            periodField: 'myDataPeriod',
            basinField: 'myData0',
            stationField: 'myData1'
        });
        if (year && String(year).toLowerCase() !== 'all') {
            calibrations = calibrations.filter(item => getThaiFiscalYear(item.timestamp || item.createdAt, item.contractYear) === String(year));
        }

        res.status(200).json({
            success: true,
            sources: {
                equipment: 'equipmentchecks',
                tor: 'torchecks',
                calibration: 'calibrations',
                legacy: 'inspections'
            },
            inspections: unifiedList,
            calibrations,
            equipmentChecks: equipList,
            torChecks: torList
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ===============================================
// 9. การสร้าง PDF (ดึงข้อมูลตรงจาก equipmentchecks + torchecks + calibrations ของระบบเราเท่านั้น)
// ===============================================
app.get('/api/report/pdf', async (req, res) => {
    try {
        req.setTimeout(0);
        res.setTimeout(0);
        const year = req.query.year || 'all';
        const term = req.query.term || 'all';
        const basin = req.query.basin || 'all';
        const station = req.query.station || 'all';

        let calibQuery = {};
        if (String(term).toLowerCase() !== 'all') {
            calibQuery.myDataPeriod = buildPeriodRegex(term);
        }
        if (String(basin).toLowerCase() !== 'all') {
            const aliases = getBasinAliases(basin);
            calibQuery.myData0 = aliases.length > 1 ? { $in: aliases } : basin;
        }
        if (String(station).toLowerCase() !== 'all' && String(station).trim() !== '') {
            const stReg = buildStationCodeRegex(station);
            if (stReg) calibQuery.myData1 = stReg;
        }

        const [{ unifiedList, torList, equipList }, rawCalibData, basinStats, allUsersList] = await Promise.all([
            buildUnifiedInspections({ year, term, basin, station }),
            Calibration.find(calibQuery).sort({ timestamp: -1, createdAt: -1 }).lean(),
            getSummaryBasinStats({ year, term, basin, station }),
            User.find().lean()
        ]);

        let calibrationData = deduplicateByCompositeKey(rawCalibData, {
            yearField: 'contractYear',
            periodField: 'myDataPeriod',
            basinField: 'myData0',
            stationField: 'myData1'
        });
        if (year !== 'all' && year !== 'ALL') {
            calibrationData = calibrationData.filter(item => getThaiFiscalYear(item.timestamp || item.createdAt, item.contractYear) === String(year));
        }

        const fallbackEquipmentMap = svEquipmentMap || {
            clean: "ความสะอาด", pai: "ป้ายสถานี", power: "ระบบไฟฟ้า", power1: "หลอดไฟ",
            online: "เว็บไซต์ไม่ออนไลน์", wl: "ระดับน้ำ(1)", wl1: "ระดับน้ำ(แก้)", r: "ค่าน้ำฝน",
            sta_cpu: "CPU", sta_ai: "AI", sta_di: "DI", sta_do: "DO", sta_io: "IO", plc: "PLC",
            sta_m1: "Modem 1", sta_m2: "Modem 2", sta_p1: "Power 1", sta_p2: "Power 2",
            sta_cctv1: "CCTV1", sta_cctv2: "CCTV2", sta_r: "Rain Gauge", sta_s: "Surge",
            sta_wl: "WL(bubble)", sta_tro: "ท่อลม", sta_gass: "ถังแก๊ส", sta_wl1: "WL(Radar)",
            sta_wl2: "WL(float)", sta_saling: "สายสลิง", b2: "แบตเตอรี่", 
            sta1: "แผ่นวัดน้ำ(บวก)", sta2: "แผ่นวัดน้ำ(ลบ)", pole2: "เสาวัดน้ำ"
        };
        const fixThaiVowels = (text) => text ? String(text).replace(/ำ/g, 'ํา').replace(/ํ/g, 'ํ') : '';

        const termLabel = (year !== 'all' && year !== 'ALL') ? `${term} (ปีงบประมาณ ${year})` : term;

        await generateInspectionPDF(
            unifiedList, 
            calibrationData, 
            termLabel, 
            basin, 
            res, 
            fallbackEquipmentMap, 
            svHardcodedBasins || [], 
            fetchImageBufferDirectly, 
            extractDriveId, 
            fixThaiVowels,
            {
                equipmentChecks: equipList,
                torChecks: torList,
                stationsData: svStationsData || {},
                totalBasinStations: basinStats.totalBasinStations,
                maStationCount: basinStats.maStationCount,
                rawTerm: term,
                contractYear: (year !== 'all' && year !== 'ALL') ? String(year) : getThaiFiscalYear(new Date()),
                usersList: allUsersList
            }
        );

    } catch (error) {
        console.error('Error generating PDF:', error);
        if (!res.headersSent) res.status(500).send('เกิดข้อผิดพลาดในการสร้าง PDF: ' + error.message);
    }
});

// ==========================================
// 10. Webhook (สำหรับทีมรับจ้าง MAM)
// ==========================================
app.post('/webhook/update-station', async (req, res) => {
    try {
        const apiKey = req.headers['x-api-key'];
        const expectedSecret = process.env.WEBHOOK_SECRET || ADMIN_KEY;
        if (!apiKey || apiKey !== expectedSecret) {
            return res.status(401).json({ success: false, message: 'Unauthorized: Invalid API Key' });
        }
        const now = new Date();
        const payload = { 
            ...req.body, 
            timestamp: now,
            contractYear: getThaiFiscalYear(now, req.body.contractYear),
            saya: formatPeriodLabel(req.body.saya || req.body.period || 'งวดที่1'),
            code: String(req.body.code || req.body.basin || '').trim(),
            id_name: String(req.body.id_name || req.body.station_id || req.body.station_code || '').trim()
        };
        const { doc: savedRecord, overwritten } = await upsertByCompositeKey(
            Inspection,
            { yearField: 'contractYear', periodField: 'saya', basinField: 'code', stationField: 'id_name' },
            { year: payload.contractYear, period: payload.saya, basin: payload.code, station: payload.id_name },
            payload
        );
        res.status(200).json({
            success: true,
            overwritten,
            message: overwritten ? 'Webhook received and overwritten existing record' : 'Webhook received and processed',
            data: savedRecord
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.use((err, req, res, next) => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'ไฟล์รูปใหญ่เกิน 15 MB' : err.message;
    res.status(400).json({ success: false, message: msg });
});

app.listen(PORT, () => {
    console.log(`🚀 Server is running on port ${PORT}`);
});