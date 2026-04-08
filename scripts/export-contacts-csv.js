/* eslint-disable no-console */
'use strict';

const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('../index');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableContextError(error) {
    const message = String(error?.message || error);
    return (
        message.includes('Execution context was destroyed') ||
        message.includes('Target closed') ||
        message.includes('Cannot find context with specified id')
    );
}

async function withRetry(operationName, fn, retries = 5, delayMs = 2500) {
    let lastError;
    for (let i = 1; i <= retries; i++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (!isRetryableContextError(error) || i === retries) {
                throw error;
            }
            console.warn(
                `${operationName} failed (attempt ${i}/${retries}), retrying...`,
            );
            await sleep(delayMs);
        }
    }
    throw lastError;
}

async function safeDestroy(client) {
    try {
        await client.destroy();
    } catch (error) {
        console.warn('Browser already closed while shutting down.');
    }
}

function csvEscape(value) {
    const str = String(value ?? '');
    if (str.includes('"') || str.includes(',') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

/** 1:1 user chat (not group / channel). Business chats may use @lid instead of @c.us. */
function isDirectUserChat(waId) {
    if (!waId || typeof waId !== 'string') return false;
    if (waId.endsWith('@g.us')) return false;
    if (waId.includes('newsletter') || waId.includes('@broadcast'))
        return false;
    return waId.endsWith('@c.us') || waId.endsWith('@lid');
}

/**
 * Business profile payload shape varies by WhatsApp Web version; scan safe string fields.
 * @param {object|undefined} bp
 * @returns {string}
 */
function extractBusinessProfileName(bp) {
    if (!bp || typeof bp !== 'object') return '';
    const tryKeys = [
        'businessName',
        'business_name',
        'profileName',
        'displayName',
        'name',
        'verifiedName',
        'title',
    ];
    for (const key of tryKeys) {
        const v = bp[key];
        if (typeof v === 'string' && v.trim() && !isLikelyPhoneLike(v)) {
            return v.trim();
        }
    }
    const po = bp.profileOptions;
    if (po && typeof po === 'object') {
        for (const key of tryKeys) {
            const v = po[key];
            if (typeof v === 'string' && v.trim() && !isLikelyPhoneLike(v)) {
                return v.trim();
            }
        }
    }
    const fromKeyScan = scanBusinessProfileForNamedString(bp);
    return fromKeyScan || '';
}

/**
 * Picks a display string from nested objects when field names include name/title/display.
 * @param {object} bp
 * @returns {string}
 */
function scanBusinessProfileForNamedString(bp) {
    if (!bp || typeof bp !== 'object') return '';
    const stack = [bp];
    while (stack.length) {
        const cur = stack.pop();
        for (const [k, v] of Object.entries(cur)) {
            if (typeof v === 'string') {
                if (
                    /name|title|display|business|profile|verified/i.test(k) &&
                    v.trim() &&
                    !isLikelyPhoneLike(v) &&
                    /[a-zA-Z\u00C0-\u024F]/.test(v)
                ) {
                    return v.trim();
                }
            } else if (v && typeof v === 'object' && !Array.isArray(v)) {
                stack.push(v);
            }
        }
    }
    return '';
}

function getWhatsAppDisplayName(contact) {
    if (!contact) return '';
    const bpName = extractBusinessProfileName(contact.businessProfile);
    return (
        contact.verifiedName ||
        bpName ||
        contact.name ||
        contact.pushname ||
        contact.shortName ||
        ''
    );
}

function isLikelyPhoneLike(value) {
    const clean = String(value || '')
        .trim()
        .replace(/[+\s()-]/g, '');
    return /^\d{6,}$/.test(clean);
}

function needsNameEnrichment(row) {
    const name = String(row.whatsapp_account_name || '').trim();
    const num = String(row.number || '').trim();
    if (!name) return true;
    if (isLikelyPhoneLike(name)) return true;
    if (num && name === num) return true;
    const digitsName = name.replace(/\D/g, '');
    const digitsNum = num.replace(/\D/g, '');
    if (digitsNum.length >= 8 && digitsName === digitsNum) return true;
    return false;
}

function pickBetterAccountName(currentName, nextName) {
    const current = String(currentName || '').trim();
    const next = String(nextName || '').trim();
    if (!current) return next;
    if (!next) return current;
    if (isLikelyPhoneLike(current) && !isLikelyPhoneLike(next)) return next;
    return current;
}

function mergeRow(existingRow, incomingRow) {
    if (!existingRow) return incomingRow;
    return {
        ...existingRow,
        number: existingRow.number || incomingRow.number,
        whatsapp_account_name: pickBetterAccountName(
            existingRow.whatsapp_account_name,
            incomingRow.whatsapp_account_name,
        ),
        is_group:
            existingRow.is_group === 'yes' || incomingRow.is_group === 'yes'
                ? 'yes'
                : 'no',
        source:
            existingRow.source === incomingRow.source
                ? existingRow.source
                : 'contacts+chats',
    };
}

function normalizeContactRowFromContact(contact) {
    return {
        wa_id: contact.id?._serialized ?? '',
        number: contact.number ?? '',
        whatsapp_account_name: getWhatsAppDisplayName(contact),
        is_group: contact.isGroup ? 'yes' : 'no',
        source: 'contacts',
    };
}

async function normalizeContactRowFromChat(chat, client) {
    const waId = chat.id?._serialized ?? '';
    const direct = isDirectUserChat(waId);
    let resolvedContact = null;

    if (direct) {
        try {
            resolvedContact = await withRetry('getContactById', () =>
                client.getContactById(waId),
            );
        } catch (error) {
            // Ignore single-contact lookup failures and keep chat-level fallback data.
        }
    }

    let number = '';
    if (resolvedContact?.number) {
        number = resolvedContact.number;
    } else if (waId.endsWith('@c.us')) {
        number = waId.replace('@c.us', '');
    }

    const fromContact = resolvedContact
        ? getWhatsAppDisplayName(resolvedContact)
        : '';
    const fromChatTitle = String(chat.name || '').trim();
    const whatsapp_account_name =
        fromContact ||
        (fromChatTitle && !isLikelyPhoneLike(fromChatTitle)
            ? fromChatTitle
            : '');

    return {
        wa_id: waId,
        number,
        whatsapp_account_name,
        is_group: chat.isGroup ? 'yes' : 'no',
        source: 'chats',
    };
}

/**
 * Replace `userid` / LID placeholders in `number` with the real phone (PN) digits
 * from WhatsApp's LID↔phone mapping (`Client#getContactLidAndPhone`).
 */
async function resolvePhoneNumbersFromLidMap(client, rows) {
    const directRows = rows.filter(
        (r) => r.is_group !== 'yes' && isDirectUserChat(r.wa_id),
    );
    const uniqueIds = [...new Set(directRows.map((r) => r.wa_id))];
    if (uniqueIds.length === 0) return rows;

    let pairs;
    try {
        pairs = await withRetry('getContactLidAndPhone', () =>
            client.getContactLidAndPhone(uniqueIds),
        );
    } catch (error) {
        console.warn(
            'Could not resolve phone numbers from LID/PN mapping:',
            error.message,
        );
        return rows;
    }

    const waIdToPn = new Map();
    uniqueIds.forEach((id, idx) => {
        const pn = pairs[idx]?.pn;
        if (pn) waIdToPn.set(id, pn);
    });

    return rows.map((row) => {
        if (row.is_group === 'yes' || !isDirectUserChat(row.wa_id)) {
            return row;
        }
        const pn = waIdToPn.get(row.wa_id);
        if (!pn || typeof pn !== 'string') return row;
        const digits = pn.endsWith('@c.us') ? pn.replace('@c.us', '') : '';
        if (!digits) return row;
        return { ...row, number: digits };
    });
}

async function enrichWeakDisplayNames(client, rows) {
    const out = [];
    for (const row of rows) {
        if (row.is_group === 'yes' || !isDirectUserChat(row.wa_id)) {
            out.push(row);
            continue;
        }
        if (!needsNameEnrichment(row)) {
            out.push(row);
            continue;
        }
        try {
            const c = await withRetry('getContactById(enrich)', () =>
                client.getContactById(row.wa_id),
            );
            const name = getWhatsAppDisplayName(c);
            const merged = {
                ...row,
                number: row.number || c.number || '',
            };
            if (name) {
                merged.whatsapp_account_name = pickBetterAccountName(
                    row.whatsapp_account_name,
                    name,
                );
            }
            out.push(merged);
        } catch (error) {
            out.push(row);
        }
    }
    return out;
}

async function main() {
    const disableSandbox = process.env.WWEBJS_DISABLE_SANDBOX !== '0';
    const puppeteerArgs = disableSandbox
        ? ['--no-sandbox', '--disable-setuid-sandbox']
        : [];

    const client = new Client({
        authStrategy: new LocalAuth({ clientId: 'contact-export' }),
        puppeteer: { headless: false, args: puppeteerArgs },
    });

    client.on('qr', () => {
        console.log('QR generated. Scan it with your WhatsApp app.');
    });

    client.on('ready', async () => {
        try {
            // WhatsApp Web may reload right after ready; wait a bit before reading data.
            await sleep(4000);

            const contacts = await withRetry('getContacts', () =>
                client.getContacts(),
            );
            const chats = await withRetry('getChats', () => client.getChats());

            const rowMap = new Map();

            for (const contact of contacts) {
                const waId = contact.id?._serialized;
                if (!waId) continue;
                const row = normalizeContactRowFromContact(contact);
                rowMap.set(waId, mergeRow(rowMap.get(waId), row));
            }

            for (const chat of chats) {
                const waId = chat.id?._serialized;
                if (!waId) continue;
                const row = await normalizeContactRowFromChat(chat, client);
                rowMap.set(waId, mergeRow(rowMap.get(waId), row));
            }
            let rows = Array.from(rowMap.values());
            rows = await enrichWeakDisplayNames(client, rows);
            rows = await resolvePhoneNumbersFromLidMap(client, rows);

            const header = [
                'wa_id',
                'number',
                'whatsapp_account_name',
                'is_group',
                'source',
            ];
            const lines = [
                header.join(','),
                ...rows.map((row) =>
                    header.map((key) => csvEscape(row[key])).join(','),
                ),
            ];

            const outPath = path.resolve(
                process.cwd(),
                'whatsapp_contacts_export.csv',
            );
            fs.writeFileSync(outPath, lines.join('\n'), 'utf8');

            console.log(`Exported ${rows.length} rows to ${outPath}`);
            await safeDestroy(client);
            process.exit(0);
        } catch (error) {
            console.error('Failed to export contacts:', error);
            await safeDestroy(client);
            process.exit(1);
        }
    });

    client.initialize();
}

main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
});
