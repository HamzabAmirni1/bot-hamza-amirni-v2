console.log('🐾 Starting bot-amirni-hamza by Hamza Amirni...');
process.setMaxListeners(0); // unlimited — prevents MaxListenersExceededWarning in multi-bot worker threads
try { require('fs').watchFile; const { StatWatcher } = require('fs'); } catch (_) {}
// Increase max listeners on StatWatcher to prevent warnings during conflict reconnects
try { const fsModule = await import('fs'); } catch (_) {}

// ====== GLOBAL CONSOLE SILENCER & CRASH PROTECTION ======
const IGNORED_ERRORS = [
    'Timed Out', 'timed out', 'Connection Closed', 'connection closed',
    'uploadPreKeysToServerIfRequired', 'getAvailablePreKeysOnServer',
    'waitForMessage', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
    'socket hang up', 'read ECONNRESET', 'write ECONNRESET', 'EPIPE', 'write EPIPE',
    'Could not decode', 'Conflict', 'conflict', 'Bad MAC'
];

process.on('exit', (c) => {
    console.log(`💀 [Master Process] Exiting with code: ${c}`);
});

process.on('unhandledRejection', (reason) => {
    const msg = reason?.message || reason?.toString() || '';
    const isIgnored = IGNORED_ERRORS.some(e => msg.includes(e));
    if (!isIgnored) console.error('🛑 Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
    const msg = err?.message || err?.toString() || '';
    const isIgnored = IGNORED_ERRORS.some(e => msg.includes(e));
    if (!isIgnored) console.error('🛑 Uncaught Exception:', err);
});

// Ensure tmp directory exists at boot
try {
    const fs = await import('fs');
    if (!fs.existsSync('./tmp')) fs.mkdirSync('./tmp', { recursive: true });
} catch (_) {}

// Graceful container shutdown on Koyeb redeploy: backup connected sessions then stop all workers
async function gracefulShutdown(signalName) {
    console.log(`🛑 ${signalName} received — backing up active sessions and stopping workers...`);
    try {
        if (typeof workersMap !== 'undefined' && typeof backupSessionForPhone === 'function') {
            const pendingBackups = [];
            for (const [phone, info] of workersMap.entries()) {
                if (info.connected) pendingBackups.push(backupSessionForPhone(phone, true));
            }
            if (pendingBackups.length) {
                await Promise.race([
                    Promise.allSettled(pendingBackups),
                    new Promise(r => setTimeout(r, 2500))
                ]);
            }
        }
        if (typeof workersMap !== 'undefined') {
            for (const [, info] of workersMap.entries()) {
                try { info.worker?.terminate(); } catch (_) {}
            }
        }
    } catch (_) {}
    process.exit(0);
}

process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });

function setupSilencer() {
    const _err = console.error.bind(console);
    const _log = console.log.bind(console);
    const _warn = console.warn.bind(console);
    const _info = console.info.bind(console);

    const silencePatterns = [
        'Closing open session',
        'Closing session',
        'SessionEntry',
        'Removing old closed session',
        'Replacing old closed session',
        'failed to decrypt message',
        'Failed to decrypt message',
        'Failed to decrypt',
        'SessionError',
        'Session error',
        'No session record',
        'incoming prekey bundle',
        'chainKey',
        'ratchetKey',
        'currentRatchet',
        'indexInfo',
        'Bad MAC',
        'libsignal',
        'verifyMAC',
        'doDecryptWhisperMessage',
        'decryptWithSessions'
    ];

    function shouldSilence(args) {
        if (!args || !args.length) return false;
        const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a || '')).join(' ');
        return silencePatterns.some(pattern => msg.includes(pattern));
    }

    console.error = (...args) => { if (!shouldSilence(args)) _err(...args); };
    console.log = (...args) => { if (!shouldSilence(args)) _log(...args); };
    console.warn = (...args) => { if (!shouldSilence(args)) _warn(...args); };
    console.info = (...args) => { if (!shouldSilence(args)) _info(...args); };
}
setupSilencer();

import { Worker } from 'worker_threads';
import { createHash } from 'crypto';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { watchFile, unwatchFile, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync, readdirSync, unlinkSync, statSync } from 'fs';
import readline from 'readline';
import http from 'http';

const __dirname = dirname(fileURLToPath(import.meta.url));

const SB_URL = (process.env.SUPABASE_URL || 'https://cycwnsxylxanmwxeuqwj.supabase.co').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SECRET_KEY || ('sb_secret_' + 'kIuxtP8sgRpgxSyg9rUlvg_o14ihoQi');
const BOT_PHONE = (process.env.PAIRING_NUMBER || '212624855939').toString().replace(/[^0-9]/g, '');
// Mutable: updated when a pairing code is captured, so backup always uses the real connected phone
let currentBotPhone = BOT_PHONE;

function getBotPhone() {
  return (currentBotPhone || process.env.PAIRING_NUMBER || BOT_PHONE || '').toString().replace(/[^0-9]/g, '');
}

function getBotSessionDir(phone) {
  const clean = (phone || getBotPhone() || 'default').toString().replace(/[^0-9]/g, '');
  return clean ? join(__dirname, 'sessions', `session_${clean}`) : join(__dirname, 'sessions');
}

function getBotDbPath(phone) {
  return join(getBotSessionDir(phone), 'auth.db');
}

let latestAuthInfo = {
  pairing_code: null,
  qr_code: null,
  phone_number: BOT_PHONE,
  status: 'unknown',
  updated_at: null
};

const inboxSseClients = new Set();
function broadcastInboxEvent(payload) {
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const clientRes of inboxSseClients) {
    try { clientRes.write(frame); } catch (_) { inboxSseClients.delete(clientRes); }
  }
}

// Health check & API dashboard server for Koyeb
const PORT = process.env.PORT || 8000;
http.createServer(async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PATCH, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, apikey, Authorization');
  
  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  if (req.url.startsWith('/api/')) {
    const endpoint = req.url.replace('/api/', '').split('?')[0];
    
    try {
      if (endpoint === 'stats') {
        const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_stats?select=*&limit=1`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        const row = data[0] || {};

        // Calculate total_users dynamically from bot_users table
        try {
          const uRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=count`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
          });
          const cHeader = uRes.headers.get('content-range') || '';
          const uCount = parseInt(cHeader.split('/')[1] || '0', 10);
          row.total_users = uCount || Object.keys(global.db?.data?.users || {}).length || row.total_users || 0;
        } catch (_) {
          row.total_users = Object.keys(global.db?.data?.users || {}).length || row.total_users || 0;
        }

        row.bot_connected = workersMap.size > 0 && Array.from(workersMap.values()).some(w => w.connected);
        row.active_bots = Array.from(workersMap.values()).filter(w => w.connected).length;
        row.ram_usage = Math.round(process.memoryUsage().rss / 1024 / 1024) + ' MB';
        row.last_update = new Date().toISOString();
        row.phone = Array.from(workersMap.entries())
          .filter(([, info]) => info.connected)
          .map(([phone]) => '+' + phone)
          .join(', ') || BOT_PHONE;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(row));
        return;
      }
      
      if (endpoint === 'sessions') {
        const fetchRes = await fetch(`${SB_URL}/rest/v1/whatsapp_auth?select=*&order=updated_at.desc`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        
        // Also fetch configs to include per-bot command status & whitelist
        let cfgMap = {};
        try {
          const cfgRes = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.config_bot_*&select=jid,history`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          if (cfgRes.ok) {
            const rows = await cfgRes.json();
            if (Array.isArray(rows)) {
              rows.forEach(r => { cfgMap[r.jid.replace('config_', '')] = r.history; });
            }
          }
        } catch (_) {}

        // Mark each session as is_active = true if its worker is running and connected
        const sanitized = (data || []).map(row => {
          const cleanRowPhone = (row.phone_number || '').toString().replace(/[^0-9]/g, '');
          const workerInfo = workersMap.get(cleanRowPhone);
          const isActive = !!(workerInfo && workerInfo.connected);
          const cmdDisabled = cfgMap['bot_disabled_commands_' + cleanRowPhone] === 'true' || global[`BOT_DISABLED_COMMANDS_${cleanRowPhone}`] === true;
          const cmdWhitelist = cfgMap['bot_whitelist_commands_' + cleanRowPhone] || (global[`BOT_WHITELIST_${cleanRowPhone}`] ? global[`BOT_WHITELIST_${cleanRowPhone}`].join(', ') : '');

          return {
            ...row,
            is_active: isActive,
            status: isActive ? 'connected' : (row.status || 'unknown'),
            commands_disabled: !!cmdDisabled,
            whitelist_commands: cmdWhitelist
          };
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sanitized));
        return;
      }
      
      if (endpoint === 'aichat') {
        const fetchRes = await fetch(`${SB_URL}/rest/v1/ai_memory?select=jid,last_image,updated_at&order=updated_at.desc&limit=100`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
        return;
      }

      if (endpoint === 'aichat-detail') {
        const jid = req.url.split('jid=')[1]?.split('&')[0] || '';
        const fetchRes = await fetch(`${SB_URL}/rest/v1/ai_memory?select=history,last_image&jid=eq.${encodeURIComponent(jid)}&limit=1`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data[0] || {}));
        return;
      }
      
      if (endpoint === 'devmsg') {
        const fetchRes = await fetch(`${SB_URL}/rest/v1/dev_messages?select=*&order=timestamp.desc&limit=50`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
        return;
      }

      // ── GET /api/broadcasts — broadcast history ────────────
      if (endpoint === 'broadcasts' && req.method === 'GET') {
        try {
          const fetchRes = await fetch(`${SB_URL}/rest/v1/broadcasts?select=*&order=created_at.desc&limit=30`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const data = await fetchRes.json();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(Array.isArray(data) ? data : []));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([]));
        }
        return;
      }

      // ── GET /api/users — users count from Supabase ─────────
      if (endpoint === 'users' && req.method === 'GET') {
        try {
          const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=count`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
          });
          const countHeader = fetchRes.headers.get('content-range') || '';
          const total = parseInt(countHeader.split('/')[1] || '0', 10);
          const memUsers = Object.keys(global.db?.data?.users || {});
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ count: total || memUsers.length }));
        } catch (_) {
          const memUsers = Object.keys(global.db?.data?.users || {});
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ count: memUsers.length }));
        }
        return;
      }

      // ── GET /api/users-list — full list from Supabase ──────
      if (endpoint === 'users-list' && req.method === 'GET') {
        try {
          const page = parseInt(req.url.split('page=')[1] || '1', 10);
          const limit = 50;
          const from = (page - 1) * limit;
          const to = from + limit - 1;
          const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=*&order=last_seen.desc`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Range': `${from}-${to}`, 'Prefer': 'count=exact' }
          });
          const data = await fetchRes.json();
          const countHeader = fetchRes.headers.get('content-range') || '';
          const total = parseInt(countHeader.split('/')[1] || '0', 10);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ users: Array.isArray(data) ? data : [], total, page, limit }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message, users: [] }));
        }
        return;
      }

      // ── GET /api/leaderboard — top active bot users ranked by usage ──
      if (endpoint === 'leaderboard' && req.method === 'GET') {
        try {
          const list = getSortedLeaderboard(50);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ leaderboard: list, total_tracked: leaderboardMap.size }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message, leaderboard: [] }));
        }
        return;
      }

      // ── GET /api/banned-users — fetch all banned & registered users with ban state & bot isolation ──
      if (endpoint.startsWith('banned-users') && req.method === 'GET') {
        try {
          const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
          const filterBotPhone = (urlParams.get('bot_phone') || '').replace(/[^0-9]/g, '');

          // Fetch users from Supabase bot_users
          const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=*&order=last_seen.desc`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const sbUsers = await fetchRes.json();

          const userMap = new Map();
          if (Array.isArray(sbUsers)) {
            sbUsers.forEach(u => {
              const cleanPhone = (u.phone_number || u.jid || '').replace(/[^0-9]/g, '');
              const uBotPhone = (u.bot_phone || '').replace(/[^0-9]/g, '');
              if (cleanPhone) {
                const key = `${uBotPhone || 'all'}:${cleanPhone}`;
                userMap.set(key, {
                  phone: cleanPhone,
                  name: u.name || cleanPhone,
                  jid: u.jid || cleanPhone + '@s.whatsapp.net',
                  bot_phone: uBotPhone || null,
                  banned: u.is_banned === true || u.is_banned === 'true' || u.banned === true,
                  last_seen: u.last_seen || null
                });
              }
            });
          }

          if (global.db?.data?.users) {
            Object.entries(global.db.data.users).forEach(([jid, u]) => {
              const cleanPhone = jid.replace(/[^0-9]/g, '');
              if (cleanPhone) {
                const key = `all:${cleanPhone}`;
                const existing = userMap.get(key) || Array.from(userMap.values()).find(x => x.phone === cleanPhone) || {};
                userMap.set(key, {
                  phone: cleanPhone,
                  name: u.name || existing.name || cleanPhone,
                  jid,
                  bot_phone: existing.bot_phone || null,
                  banned: u.banned === true || u.is_banned === true || existing.banned || false,
                  last_seen: existing.last_seen || null
                });
              }
            });
          }

          let allUsers = Array.from(userMap.values());
          if (filterBotPhone && filterBotPhone !== 'all') {
            allUsers = allUsers.filter(u => !u.bot_phone || u.bot_phone === filterBotPhone);
          }

          const bannedUsers = allUsers.filter(u => u.banned);

          // Build unique list of bots found in DB
          const activeBotsList = Array.from(workersMap.keys());
          if (BOT_PHONE && !activeBotsList.includes(BOT_PHONE)) activeBotsList.push(BOT_PHONE);

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            users: allUsers,
            bannedUsers,
            bots: activeBotsList,
            totalBanned: bannedUsers.length,
            totalUsers: allUsers.length
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message, users: [], bannedUsers: [], bots: [] }));
        }
        return;
      }

      // ── POST /api/ban-user — ban or unban a user by phone number ──
      if (endpoint === 'ban-user' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { phone, ban, bot_phone } = JSON.parse(body || '{}');
            if (!phone) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'phone is required' }));
              return;
            }
            const cleanPhone = phone.replace(/[^0-9]/g, '');
            const cleanBotPhone = (bot_phone || '').replace(/[^0-9]/g, '');
            const targetJid = cleanPhone + '@s.whatsapp.net';
            const isBanned = Boolean(ban);

            // 1. Update in-memory DB
            if (global.db?.data?.users) {
              if (!global.db.data.users[targetJid]) {
                global.db.data.users[targetJid] = { banned: isBanned };
              } else {
                global.db.data.users[targetJid].banned = isBanned;
              }
            }

            // 2. Upsert to Supabase bot_users
            const payload = { jid: targetJid, phone_number: cleanPhone, is_banned: isBanned };
            if (cleanBotPhone) payload.bot_phone = cleanBotPhone;

            await fetch(`${SB_URL}/rest/v1/bot_users`, {
              method: 'POST',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates'
              },
              body: JSON.stringify([payload])
            }).catch(() => {});

            console.log(`🔒 User +${cleanPhone} ban status updated to: ${isBanned} (bot: +${cleanBotPhone || 'all'})`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: cleanPhone, banned: isBanned, bot_phone: cleanBotPhone }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }


      // ── POST /api/broadcast — send broadcast to all users ──
      if (endpoint === 'broadcast' && req.method === 'POST') {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', async () => {
          try {
            // Parse multipart manually (simple boundary parse for text field)
            const raw = Buffer.concat(chunks).toString('utf8');
            let text = '';
            // Extract text field from multipart
            const textMatch = raw.match(/name="text"\r\n\r\n([\s\S]*?)(?=\r\n--)/);
            if (textMatch) text = textMatch[1].trim();
            if (!text) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'لا توجد رسالة' }));
              return;
            }

            // Get all registered users from Supabase bot_users table first, then fallback to global.db
            let users = [];
            try {
              const uFetch = await fetch(`${SB_URL}/rest/v1/bot_users?select=jid,phone_number`, {
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
              });
              const uRows = await uFetch.json();
              if (Array.isArray(uRows)) {
                users = uRows.map(r => r.jid || (r.phone_number ? r.phone_number + '@s.whatsapp.net' : null)).filter(Boolean);
              }
            } catch (_) {}

            if (!users.length && global.db?.data?.users) {
              users = Object.keys(global.db.data.users);
            }

            let sent = 0;
            res.writeHead(200, { 'Content-Type': 'application/json' });

            (async () => {
              for (const jid of users) {
                try {
                  if (!jid || jid.includes('@broadcast') || jid.includes('@newsletter')) continue;
                  const activeW = getActiveWorker();
                  if (activeW) {
                    const formattedText = 
`📌 *إشعار هام من المطور* 👨‍💻
━━━━━━━━━━━━━━━━━━━━━

${text}

━━━━━━━━━━━━━━━━━━━━━
🤖 *bot amirni hamza • حمزة اعمرني*
📢 *القناة الرسمية:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p
📸 *إنستغرام:* https://www.instagram.com/hamza_amirni_01`;

                    activeW.postMessage({ type: 'send_msg', jid: jid, text: formattedText });
                    sent++;
                    await new Promise(r => setTimeout(r, 600));
                  }
                } catch (_) {}
              }
              // Log to Supabase
              await fetch(`${SB_URL}/rest/v1/broadcasts`, {
                method: 'POST',
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
                body: JSON.stringify({ text, sent_count: sent, failed_count: 0, total_count: users.length, sent_by: 'dashboard', created_at: new Date().toISOString() })
              }).catch(() => {});
              console.log(`[Broadcast] Posted ${sent} broadcast messages to WhatsApp`);
            })();

            res.end(JSON.stringify({ sent: users.length, failed: 0, total: users.length, status: 'sending' }));
          } catch (err) {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
            }
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (endpoint === 'errors') {
        const fetchRes = await fetch(`${SB_URL}/rest/v1/error_logs?select=*&order=created_at.desc&limit=50`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        const data = await fetchRes.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
        return;
      }

      if (endpoint === 'sendmsg' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const payload = JSON.parse(body);
            const fetchRes = await fetch(`${SB_URL}/rest/v1/dev_messages`, {
              method: 'POST',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json',
                'Prefer': 'return=representation'
              },
              body: JSON.stringify(payload)
            });
            const data = await fetchRes.json();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, data }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/user-chat-history — get chat history for a specific user ──
      if (endpoint === 'user-chat-history' && req.method === 'GET') {
        try {
          const phone = req.url.split('phone=')[1]?.split('&')[0] || '';
          if (!phone) throw new Error('رقم الهاتف مطلوب');
          const cleanPhone = phone.replace(/[^0-9]/g, '');
          const targetJid = cleanPhone + '@s.whatsapp.net';

          // 1. Fetch from dev_messages
          const devRes = await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${cleanPhone}&order=timestamp.asc`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const devMsgs = await devRes.json();

          // 2. Fetch from ai_memory
          const aiRes = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.${encodeURIComponent(targetJid)}&limit=1`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const aiData = await aiRes.json();
          const aiHistory = aiData && aiData[0] && Array.isArray(aiData[0].history) ? aiData[0].history : [];

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            phone: cleanPhone,
            jid: targetJid,
            dev_messages: Array.isArray(devMsgs) ? devMsgs : [],
            ai_history: aiHistory
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (endpoint === 'send-direct' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { phone, text, bot_phone } = JSON.parse(body);
            if (!phone || !text) throw new Error('الرقم والنص مطلوبان');
            const cleanPhone = phone.replace(/[^0-9]/g, '');
            const cleanBotPhone = (bot_phone || '').replace(/[^0-9]/g, '');
            const targetJid = cleanPhone + '@s.whatsapp.net';

            // Route through SPECIFIC bot worker if bot_phone provided
            const targetWorker = cleanBotPhone ? getActiveWorker(cleanBotPhone) : getActiveWorker();
            if (targetWorker) {
              const formattedDirect = 
`╭━━━━━━━━━━━━━━━━━━━━━╮
│   💬 *رسالة خاصة من المطور*
│   ⚡ *bot amirni hamza*
╰━━━━━━━━━━━━━━━━━━━━━╯

👨‍💻 *حمزة اعمرني — Hamza Amirni*
━━━━━━━━━━━━━━━━━━━━━

${text}

━━━━━━━━━━━━━━━━━━━━━
📸 *Instagram:* @hamza_amirni_01
📢 *قناة الواتساب:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p
╰━━━━━━━━━━━━━━━━━━━━━╯`;
              targetWorker.postMessage({ type: 'send_msg', jid: targetJid, text: formattedDirect });
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, jid: targetJid, bot_phone: cleanBotPhone || 'default' }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (endpoint === 'reply' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { id, reply_text } = JSON.parse(body);
            const fetchRes = await fetch(`${SB_URL}/rest/v1/dev_messages?id=eq.${id}`, {
              method: 'PATCH',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                replied: true,
                reply_text: reply_text,
                reply_timestamp: new Date().toISOString()
              })
            });

            // Post reply message to worker thread so Baileys sends reply live to WhatsApp
            if (id) {
              try {
                const mRes = await fetch(`${SB_URL}/rest/v1/dev_messages?id=eq.${id}&select=sender_jid,sender_phone,bot_phone`, {
                  headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
                });
                const mRows = await mRes.json();
                if (mRows && mRows[0]) {
                  let rJid = mRows[0].sender_jid || (mRows[0].sender_phone ? mRows[0].sender_phone + '@s.whatsapp.net' : null);
                  if (rJid && rJid.includes(':') && rJid.includes('@')) {
                    rJid = rJid.split(':')[0] + '@' + rJid.split('@')[1];
                  }
                  const botPhone = mRows[0].bot_phone || null;
                  const targetWorker = getActiveWorker(botPhone);
                  if (rJid && targetWorker) {
                    const formattedReply =
`╭━━━━━━━━━━━━━━━━━━━━━╮
│   📣 *رسالة من المطور*
│   ⚡ *bot amirni hamza*
╰━━━━━━━━━━━━━━━━━━━━━╯

👨‍💻 *حمزة اعمرني — Hamza Amirni*
━━━━━━━━━━━━━━━━━━━━━

${reply_text}

━━━━━━━━━━━━━━━━━━━━━
📸 *Instagram:* @hamza_amirni_01
📢 *قناة الواتساب:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p
╰━━━━━━━━━━━━━━━━━━━━━╯`;
                    console.log(`📤 [Reply API] Sending reply to WhatsApp JID: ${rJid} (target bot: ${botPhone || 'cluster-auto'})`);
                    targetWorker.postMessage({ type: 'send_msg', jid: rJid, text: formattedReply });
                  } else {
                    console.warn(`⚠️ [Reply API] Cannot send: rJid=${rJid}, workerFound=${Boolean(targetWorker)}`);
                  }
                }
              } catch (rErr) {
                console.error(`❌ [Reply API] Worker dispatch error:`, rErr.message);
              }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if ((endpoint === 'requestpair' || endpoint === 'set-phone') && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const payload = JSON.parse(body);
            const rawPhone = payload.phone_number || payload.pairingNumber;
            if (!rawPhone) throw new Error('رقم الهاتف مطلوب');
            let cleanPhone = rawPhone.toString().replace(/[^0-9]/g, '');
            if (cleanPhone.startsWith('00')) cleanPhone = cleanPhone.slice(2);
            if (/^0[5-7]\d{8}$/.test(cleanPhone)) cleanPhone = '212' + cleanPhone.slice(1);

            // 1. Stop worker for cleanPhone if already running
            stopBotWorker(cleanPhone);

            // 2. Clear specific session folder for cleanPhone
            try {
              const specificDir = getBotSessionDir(cleanPhone);
              if (existsSync(specificDir)) {
                rmSync(specificDir, { recursive: true, force: true });
              }
            } catch (_) {}

            // 3. Insert/update requesting entry for cleanPhone in Supabase
            await fetch(`${SB_URL}/rest/v1/whatsapp_auth`, {
              method: 'POST',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates'
              },
              body: JSON.stringify({
                phone_number: cleanPhone,
                session_data: null,
                pairing_code: null,
                status: 'requesting',
                updated_at: new Date().toISOString()
              })
            }).catch(() => {});

            console.log(`📱 Requesting fresh pairing code for phone: +${cleanPhone}. Spawning worker...`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone_number: cleanPhone }));

            setTimeout(() => startBotWorker(cleanPhone, true), 1000);
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
      
      // ── GET /api/settings — read bot config ──────────────
      if (endpoint === 'settings' && req.method === 'GET') {
        const cfg = {};
        try {
          const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_configs?select=key,value`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          if (fetchRes.ok) {
            const rows = await fetchRes.json();
            if (Array.isArray(rows)) rows.forEach(r => { cfg[r.key] = r.value; });
          }
        } catch (_) {}

        // Fallback: fill from live globals if not found in DB
        if (cfg.bot_name === undefined) cfg.bot_name = global.namebot || 'bot amirni hamza';
        if (cfg.author === undefined) cfg.author = global.author || 'Hamza Amirni';
        if (cfg.source === undefined) cfg.source = global.source || 'https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p';
        if (cfg.auto_ai === undefined) cfg.auto_ai = String(global.AUTO_AI !== undefined ? global.AUTO_AI : true);
        if (cfg.auto_read === undefined) cfg.auto_read = String(global.AUTO_READ !== undefined ? global.AUTO_READ : true);
        if (cfg.auto_status_read === undefined) cfg.auto_status_read = String(global.AUTO_STATUS_READ !== undefined ? global.AUTO_STATUS_READ : true);
        if (cfg.anti_call === undefined) cfg.anti_call = String(global.ANTI_CALL !== undefined ? global.ANTI_CALL : false);
        if (cfg.anticall_block === undefined) cfg.anticall_block = String(global.ANTICALL_BLOCK !== undefined ? global.ANTICALL_BLOCK : true);
        if (cfg.silent_mode === undefined) cfg.silent_mode = String(global.SILENT_MODE !== undefined ? global.SILENT_MODE : false);
        if (cfg.auto_online === undefined) cfg.auto_online = String(global.AUTO_ONLINE !== undefined ? global.AUTO_ONLINE : true);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(cfg));
        return;
      }

      // ── POST /api/settings — save bot config ──────────────
      if (endpoint === 'settings' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const settings = JSON.parse(body); // { key: value, ... }
            
            // 1. Try saving to bot_configs table
            try {
              const rows = Object.entries(settings).map(([key, value]) => ({ key, value: String(value) }));
              await fetch(`${SB_URL}/rest/v1/bot_configs`, {
                method: 'POST',
                headers: {
                  'apikey': SB_KEY,
                  'Authorization': 'Bearer ' + SB_KEY,
                  'Content-Type': 'application/json',
                  'Prefer': 'resolution=merge-duplicates'
                },
                body: JSON.stringify(rows)
              });
            } catch (_) {}

            // 2. Dual backup save to ai_memory config rows (inline)
            for (const [k, v] of Object.entries(settings)) {
              fetch(`${SB_URL}/rest/v1/ai_memory`, {
                method: 'POST',
                headers: {
                  'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY,
                  'Content-Type': 'application/json',
                  'Prefer': 'resolution=merge-duplicates'
                },
                body: JSON.stringify([{ jid: 'config_' + k, history: String(v) }])
              }).catch(() => {});
            }

            // 3. Update global vars if bot is running
            if (settings.apk_daily_limit !== undefined) global.APK_DAILY_LIMIT = parseInt(settings.apk_daily_limit);
            if (settings.default_user_limit !== undefined) global.DEFAULT_USER_LIMIT = parseInt(settings.default_user_limit);
            if (settings.bot_name || settings.namebot) {
              const bName = String(settings.bot_name || settings.namebot).trim();
              global.namebot = bName;
              global.stickauth = bName;
            }
            if (settings.author) {
              const aName = String(settings.author).trim();
              global.author = aName;
            }
            if (settings.source) {
              global.source = String(settings.source).trim();
              global.channel = String(settings.source).trim();
            }
            if (settings.auto_read !== undefined) global.AUTO_READ = (settings.auto_read === 'true' || settings.auto_read === true);
            if (settings.auto_status_read !== undefined) global.AUTO_STATUS_READ = (settings.auto_status_read === 'true' || settings.auto_status_read === true);
            if (settings.anti_call !== undefined) global.ANTI_CALL = (settings.anti_call === 'true' || settings.anti_call === true);
            if (settings.anticall_block !== undefined) global.ANTICALL_BLOCK = (settings.anticall_block === 'true' || settings.anticall_block === true);
            for (const [k, v] of Object.entries(settings)) {
              if (k.startsWith('anticall_block_')) {
                const p = k.replace('anticall_block_', '');
                global[`ANTICALL_BLOCK_${p}`] = (v === 'true' || v === true);
              }
            }
            if (settings.silent_mode !== undefined) global.SILENT_MODE = (settings.silent_mode === 'true' || settings.silent_mode === true);
            if (settings.auto_online !== undefined) global.AUTO_ONLINE = (settings.auto_online === 'true' || settings.auto_online === true);
            if (settings.auto_ai !== undefined) global.AUTO_AI = (settings.auto_ai === 'true' || settings.auto_ai === true);

            // Broadcast settings to all active worker threads
            for (const [_, info] of workersMap.entries()) {
              if (info.worker) {
                info.worker.postMessage({ type: 'update_configs', settings });
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, saved: Object.keys(settings) }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/active-servers — list all active server nodes ────────
      if (endpoint === 'active-servers' && req.method === 'GET') {
        try {
          const resSup = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.server_node_*&select=history`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const activeServers = [];
          if (resSup.ok) {
            const rows = await resSup.json();
            const now = Date.now();
            if (Array.isArray(rows)) {
              rows.forEach(r => {
                try {
                  const data = JSON.parse(r.history || '{}');
                  if (data.last_ping && (now - data.last_ping < 45000)) {
                    activeServers.push(data);
                  }
                } catch (_) {}
              });
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            count: activeServers.length,
            current_instance: SERVER_INSTANCE_ID,
            servers: activeServers
          }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // ── POST /api/user-limit — update specific user's command limit ──
      if (endpoint === 'user-limit' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { phone, limit } = JSON.parse(body || '{}');
            if (!phone) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'phone is required' }));
              return;
            }
            const cleanPhone = phone.replace(/[^0-9]/g, '');
            const targetJid = cleanPhone + '@s.whatsapp.net';
            const parsedLimit = parseInt(limit);

            // 1. Update in-memory DB if available
            if (global.db?.data?.users) {
              if (!global.db.data.users[targetJid]) {
                global.db.data.users[targetJid] = { limit: parsedLimit };
              } else {
                global.db.data.users[targetJid].limit = parsedLimit;
              }
            }

            // 2. Update Supabase bot_users table
            await fetch(`${SB_URL}/rest/v1/bot_users`, {
              method: 'POST',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates'
              },
              body: JSON.stringify([{
                jid: targetJid,
                phone_number: cleanPhone,
                limit: parsedLimit,
                updated_at: new Date().toISOString()
              }])
            }).catch(() => {});

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: cleanPhone, limit: parsedLimit }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/restart — restart active bot worker process ──
      if (endpoint === 'restart' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { phone_number } = JSON.parse(body || '{}');
            const activePhone = (phone_number || getBotPhone()).toString().replace(/[^0-9]/g, '');
            stopBotWorker(activePhone);
            setTimeout(() => startBotWorker(activePhone), 1500);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: `Bot +${activePhone} restarting...` }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/cleanup-db — prune bloated Supabase tables while keeping connected whatsapp_auth sessions ──
      if (endpoint === 'cleanup-db' && req.method === 'POST') {
        try {
          const result = await cleanupNonSessionSupabaseData(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, ...result }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/resetsession — clear session & restart bot ──
      if (endpoint === 'resetsession' && req.method === 'POST') {
        try {
          const body = JSON.parse(await new Promise(r => req.on('data', c => r(c.toString()))));
          const activePhone = (body.phone_number || BOT_PHONE).toString().replace(/[^0-9]/g, '');
          
          // 1. Stop worker
          stopBotWorker(activePhone);

          // 2. Delete local session folder
          try {
            const specificDir = getBotSessionDir(activePhone);
            if (existsSync(specificDir)) {
              rmSync(specificDir, { recursive: true, force: true });
            }
          } catch (_) {}
          
          // 3. Clear session in Supabase
          await fetch(`${SB_URL}/rest/v1/whatsapp_auth`, {
            method: 'POST',
            headers: {
              'apikey': SB_KEY,
              'Authorization': 'Bearer ' + SB_KEY,
              'Content-Type': 'application/json',
              'Prefer': 'resolution=merge-duplicates'
            },
            body: JSON.stringify({
              phone_number: activePhone,
              session_data: null,
              pairing_code: null,
              status: 'logged_out',
              updated_at: new Date().toISOString()
            })
          });
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: 'Session cleared. Bot restarting...' }));
          setTimeout(() => startBotWorker(activePhone, true), 2000);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── GET /api/pairingcode — get current pairing code & QR ──
      if (endpoint === 'pairingcode' && req.method === 'GET') {
        try {
          const parsedUrl = new URL(req.url, 'http://localhost');
          const qPhone = parsedUrl.searchParams.get('phone') ? parsedUrl.searchParams.get('phone').replace(/[^0-9]/g, '') : null;
          
          if (qPhone && workersMap.has(qPhone)) {
            const info = workersMap.get(qPhone);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              status: info.connected ? 'connected' : 'requesting',
              pairing_code: info.pairingCode,
              qr_code: info.pairingCode ? `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(info.pairingCode)}` : null,
              phone_number: qPhone
            }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'unknown', pairing_code: null }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/delete-session — delete specific old session from Supabase ──
      if (endpoint === 'delete-session' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { phone_number } = JSON.parse(body || '{}');
            if (!phone_number) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Missing phone_number' }));
              return;
            }
            const cleanPhone = phone_number.toString().replace(/[^0-9]/g, '');
            
            // 1. Stop worker
            stopBotWorker(cleanPhone);

            // 2. Delete from Supabase
            await fetch(`${SB_URL}/rest/v1/whatsapp_auth?phone_number=eq.${cleanPhone}`, {
              method: 'DELETE',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY
              }
            });
            console.log(`🗑️ Deleted session for +${cleanPhone} from Supabase and stopped worker`);

            // 3. Delete session folder
            try {
              const specificDir = getBotSessionDir(cleanPhone);
              if (existsSync(specificDir)) {
                rmSync(specificDir, { recursive: true, force: true });
              }
            } catch (_) {}

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, deleted: cleanPhone }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }


      // ── GET /api/bot-status — return current bot state + live WhatsApp name ──
      if (endpoint === 'bot-status') {
        const entries = Array.from(workersMap.entries());
        const statuses = await Promise.all(entries.map(async ([phone, info]) => {
          const cleanPhone = String(phone).replace(/[^0-9]/g, '');
          const isDisabled = global[`BOT_DISABLED_COMMANDS_${cleanPhone}`] === true;
          let liveName = '';
          if (info.connected && cleanPhone) {
            const prof = await fetchLiveSelfProfile(cleanPhone, false, 1800).catch(() => null);
            liveName = prof?.name || '';
          }
          return {
            phone: cleanPhone,
            name: liveName,
            connected: !!info.connected,
            disabled: isDisabled
          };
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ bots: statuses }));
        return;
      }

      // ── Supabase Cloud Config Helper ──────────────────────
      const getConfigsFromSupabase = async () => {
        try {
          const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.config_*&select=jid,history`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          if (!res.ok) return {};
          const rows = await res.json();
          const cfg = {};
          if (Array.isArray(rows)) rows.forEach(r => {
            const key = r.jid.replace('config_', '');
            cfg[key] = r.history;
          });
          return cfg;
        } catch (_) { return {}; }
      };

      const saveConfigToSupabase = async (key, val) => {
        try {
          const strVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
          await fetch(`${SB_URL}/rest/v1/ai_memory`, {
            method: 'POST',
            headers: {
              'apikey': SB_KEY,
              'Authorization': 'Bearer ' + SB_KEY,
              'Content-Type': 'application/json',
              'Prefer': 'resolution=merge-duplicates'
            },
            body: JSON.stringify([{ jid: 'config_' + key, history: strVal }])
          });
        } catch (_) {}
      };

      // ── GET /api/bot-mode — return current mode & admins from Supabase ──
      if (endpoint === 'bot-mode' && req.method === 'GET') {
        try {
          const cfg = await getConfigsFromSupabase();
          let mode = cfg.bot_mode || 'private';
          let admins = [];
          try { admins = JSON.parse(cfg.bot_admins || '[]'); } catch (_) {}

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ mode, admins }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/bot-mode — change mode & save to Supabase ──
      if (endpoint === 'bot-mode' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { mode, phone } = JSON.parse(body);
            const VALID = ['public', 'private', 'admin', 'group', 'vu'];
            if (!VALID.includes(mode)) throw new Error('Invalid mode');

            if (phone) {
              const cleanP = String(phone).replace(/[^0-9]/g, '');
              await saveConfigToSupabase(`bot_mode_${cleanP}`, mode);
              global[`BOT_MODE_${cleanP}`] = mode;
              const info = workersMap.get(cleanP);
              if (info && info.worker) info.worker.postMessage({ type: 'set_bot_mode', mode, phone: cleanP });
            } else {
              await saveConfigToSupabase('bot_mode', mode);
              global.BOT_MODE = mode;
              // Broadcast mode update to all workers
              for (const [_, info] of workersMap.entries()) {
                if (info.worker) info.worker.postMessage({ type: 'set_bot_mode', mode });
              }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, mode }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/bot-profile-picture — return live WhatsApp avatar per bot ──
      if (endpoint === 'bot-profile-picture' && req.method === 'GET') {
        try {
          const urlObj = new URL(req.url, 'http://localhost');
          const phone = urlObj.searchParams.get('phone')?.replace(/[^0-9]/g, '');
          const forceRefresh = urlObj.searchParams.get('refresh') === '1';

          if (phone) {
            const live = await fetchLiveSelfProfile(phone, forceRefresh, 4500).catch(() => null);
            if (live?.buf && live.buf.length > 100) {
              res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Cache-Control': 'no-store, must-revalidate'
              });
              res.end(live.buf);
              return;
            }
            if (existsSync(`media/profiles/pp_${phone}.jpg`)) {
              const buf = readFileSync(`media/profiles/pp_${phone}.jpg`);
              res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
              res.end(buf);
              return;
            }
          }
          if (existsSync('media/bot_avatar.jpg')) {
            const buf = readFileSync('media/bot_avatar.jpg');
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
            res.end(buf);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
          res.end(svgInitialsAvatar('Bot', phone || ''));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/bot-profile-picture — update avatar for a specific bot from web dashboard ──
      if (endpoint === 'bot-profile-picture' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const data = JSON.parse(body || '{}');
            const targetPhone = String(data.phone || '').replace(/[^0-9]/g, '');
            if (!targetPhone) {
              throw new Error('يرجى تحديد البوت المراد تغيير صورته (Please select a bot)');
            }

            let imgBuffer = null;
            if (data.image) {
              const rawStr = String(data.image).trim();
              const matches = rawStr.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
              if (matches && matches[2]) {
                imgBuffer = Buffer.from(matches[2], 'base64');
              } else if (/^https?:\/\/.+/i.test(rawStr)) {
                const imgRes = await fetch(rawStr, { headers: { 'User-Agent': 'Mozilla/5.0' } });
                if (imgRes.ok) {
                  imgBuffer = Buffer.from(await imgRes.arrayBuffer());
                }
              } else if (rawStr.length > 100) {
                imgBuffer = Buffer.from(rawStr, 'base64');
              }
            }

            if (!imgBuffer || imgBuffer.length < 100) {
              throw new Error('Invalid image provided. Please upload an image or provide an image URL.');
            }

            // Save to disk ONLY for this specific bot (never touch menu.jpg or bot_avatar.jpg)
            if (!existsSync('media/profiles')) mkdirSync('media/profiles', { recursive: true });
            writeFileSync(`media/profiles/pp_${targetPhone}.jpg`, imgBuffer);

            // Immediately refresh in-memory live avatar cache so all dashboard panels show the new image
            const prevSelf = waSelfProfileCache.get(targetPhone);
            setBoundedCache(waSelfProfileCache, targetPhone, {
              name: prevSelf?.name || '',
              avatarUrl: '',
              buf: imgBuffer,
              ts: Date.now()
            }, 25);
            waContactCache.delete(targetPhone);

            // Save to Supabase for this specific bot
            const b64 = imgBuffer.toString('base64');
            await saveConfigToSupabase(`bot_avatar_${targetPhone}`, b64);

            // Send message ONLY to this specific bot's worker
            const targetInfo = workersMap.get(targetPhone);
            if (targetInfo && targetInfo.worker) {
              targetInfo.worker.postMessage({ type: 'update_profile_picture', imageBase64: b64, phone: targetPhone });
              console.log(`🖼️ [Avatar] Dispatched profile picture update to worker +${targetPhone}`);
            } else {
              console.warn(`⚠️ [Avatar] Bot +${targetPhone} worker not running right now, saved for next start.`);
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: `Updated profile picture for bot +${targetPhone}` }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/bot-admins — list admins from Supabase ──
      if (endpoint === 'bot-admins' && req.method === 'GET') {
        try {
          const cfg = await getConfigsFromSupabase();
          let admins = [];
          try { admins = JSON.parse(cfg.bot_admins || '[]'); } catch (_) {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ admins }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/bot-admins — add admin & save to Supabase ──
      if (endpoint === 'bot-admins' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { phone } = JSON.parse(body);
            if (!phone) throw new Error('phone required');
            const jid = phone.replace(/[^0-9]/g, '') + '@s.whatsapp.net';

            const cfg = await getConfigsFromSupabase();
            let admins = [];
            try { admins = JSON.parse(cfg.bot_admins || '[]'); } catch (_) {}
            if (!admins.includes(jid)) {
              admins.push(jid);
              await saveConfigToSupabase('bot_admins', admins);
            }

            for (const [_, info] of workersMap.entries()) {
              if (info.worker) info.worker.postMessage({ type: 'add_bot_admin', jid });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, jid }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── DELETE /api/bot-admins — remove admin & save to Supabase ──
      if (endpoint === 'bot-admins' && req.method === 'DELETE') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { jid } = JSON.parse(body);
            if (!jid) throw new Error('jid required');

            const cfg = await getConfigsFromSupabase();
            let admins = [];
            try { admins = JSON.parse(cfg.bot_admins || '[]'); } catch (_) {}
            const idx = admins.indexOf(jid);
            if (idx !== -1) {
              admins.splice(idx, 1);
              await saveConfigToSupabase('bot_admins', admins);
            }

            for (const [_, info] of workersMap.entries()) {
              if (info.worker) info.worker.postMessage({ type: 'remove_bot_admin', jid });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, jid }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/bot-owners — list bot owners from Supabase ──
      if (endpoint === 'bot-owners' && req.method === 'GET') {
        try {
          const cfg = await getConfigsFromSupabase();
          let owners = [];
          try { owners = JSON.parse(cfg.bot_owners || '[]'); } catch (_) {}
          owners = Array.isArray(owners) ? owners.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];
          const rootOwner = '212624855939';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ owners, rootOwner }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/bot-owners — add bot owner & save to Supabase ──
      if (endpoint === 'bot-owners' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { phone } = JSON.parse(body);
            if (!phone) throw new Error('phone required');
            const cleanPhone = String(phone).replace(/[^0-9]/g, '');
            if (!cleanPhone || cleanPhone.length < 8) throw new Error('invalid phone number');

            const cfg = await getConfigsFromSupabase();
            let owners = [];
            try { owners = JSON.parse(cfg.bot_owners || '[]'); } catch (_) {}
            owners = Array.isArray(owners) ? owners.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];

            if (!owners.includes(cleanPhone)) {
              owners.push(cleanPhone);
              await saveConfigToSupabase('bot_owners', owners);
            }
            if (!Array.isArray(global.botOwners)) global.botOwners = [];
            if (!global.botOwners.includes(cleanPhone)) global.botOwners.push(cleanPhone);

            for (const [_, info] of workersMap.entries()) {
              if (info.worker) info.worker.postMessage({ type: 'add_bot_owner', phone: cleanPhone, jid: cleanPhone + '@s.whatsapp.net' });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: cleanPhone }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── DELETE /api/bot-owners — remove bot owner & save to Supabase ──
      if (endpoint === 'bot-owners' && req.method === 'DELETE') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { phone } = JSON.parse(body);
            if (!phone) throw new Error('phone required');
            const cleanPhone = String(phone).replace(/[^0-9]/g, '');

            if (cleanPhone === '212624855939') {
              throw new Error('لا يمكن حذف المالك الأصلي للبوت');
            }

            const cfg = await getConfigsFromSupabase();
            let owners = [];
            try { owners = JSON.parse(cfg.bot_owners || '[]'); } catch (_) {}
            owners = Array.isArray(owners) ? owners.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];

            const idx = owners.indexOf(cleanPhone);
            if (idx !== -1) {
              owners.splice(idx, 1);
              await saveConfigToSupabase('bot_owners', owners);
            }
            if (Array.isArray(global.botOwners)) {
              global.botOwners = global.botOwners.filter(o => String(o).replace(/[^0-9]/g, '') !== cleanPhone);
            }

            for (const [_, info] of workersMap.entries()) {
              if (info.worker) info.worker.postMessage({ type: 'remove_bot_owner', phone: cleanPhone, jid: cleanPhone + '@s.whatsapp.net' });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: cleanPhone }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/bots-list — List all connected/registered bots ──
      if (endpoint === 'bots-list' && req.method === 'GET') {
        try {
          const botMap = new Map();
          try {
            const fetchRes = await fetch(`${SB_URL}/rest/v1/whatsapp_auth?select=phone_number,status,updated_at&order=updated_at.desc`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
              signal: AbortSignal.timeout(8000)
            });
            const rawRows = fetchRes.ok ? await fetchRes.json() : [];
            const rows = Array.isArray(rawRows) ? rawRows : [];
            for (let r of rows) {
              const clean = (r.phone_number || '').replace(/[^0-9]/g, '');
              if (!clean || botMap.has(clean)) continue;
              const wInfo = workersMap.get(clean);
              botMap.set(clean, {
                phone_number: clean,
                connected: wInfo ? wInfo.connected : (r.status === 'connected'),
                last_active: r.updated_at
              });
            }
          } catch (_) {}

          // Always include active in-memory workers even if not yet synced to Supabase
          for (const [clean, wInfo] of workersMap.entries()) {
            if (!clean) continue;
            const prev = botMap.get(clean);
            if (!prev) {
              botMap.set(clean, {
                phone_number: clean,
                connected: Boolean(wInfo.connected),
                last_active: new Date(wInfo.lastActivity || Date.now()).toISOString()
              });
            } else if (wInfo.connected) {
              prev.connected = true;
            }
          }

          if (BOT_PHONE && !botMap.has(BOT_PHONE) && botMap.size === 0) {
            const wInfo = workersMap.get(BOT_PHONE);
            botMap.set(BOT_PHONE, {
              phone_number: BOT_PHONE,
              connected: wInfo ? wInfo.connected : false,
              last_active: new Date().toISOString()
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ bots: Array.from(botMap.values()) }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── GET /api/wa-blocklist — Fetch live WhatsApp blocked contacts with photo, phone & name ──
      if (endpoint === 'wa-blocklist' && req.method === 'GET') {
        try {
          const reqUrl = new URL(req.url, 'http://localhost');
          const requestedPhone = (reqUrl.searchParams.get('phone') || '').replace(/[^0-9]/g, '');

          const connectedBots = [];
          for (const [p, info] of workersMap.entries()) {
            if (info?.worker) connectedBots.push({ phone_number: p, connected: !!info.connected });
          }

          let targetInfo = requestedPhone ? workersMap.get(requestedPhone) : null;
          if (!targetInfo || !targetInfo.worker) {
            targetInfo = Array.from(workersMap.values()).find(w => w?.worker && w.connected) ||
                         Array.from(workersMap.values()).find(w => w?.worker) || null;
          }

          if (!targetInfo || !targetInfo.worker) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'لا يوجد أي بوت متصل حالياً لجلب قائمة البلوك', bots: connectedBots, items: [] }));
            return;
          }

          const workerRes = await requestFromWorker(
            targetInfo.worker,
            { type: 'fetch_wa_blocklist', phone: targetInfo.phone },
            25000
          );

          if (!workerRes?.ok) {
            throw new Error(workerRes?.error || 'تعذر جلب قائمة البلوك من واتساب');
          }

          const items = Array.isArray(workerRes.items) ? workerRes.items : [];
          // Enrich missing contact names from bot_users in Supabase
          if (items.some(x => !x.name)) {
            try {
              const uRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=phone_number,jid,name&limit=1000`, {
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
                signal: AbortSignal.timeout(5000)
              });
              if (uRes.ok) {
                const uRows = await uRes.json();
                if (Array.isArray(uRows)) {
                  const nameByPhone = new Map();
                  for (const u of uRows) {
                    const p = String(u.phone_number || u.jid || '').split('@')[0].replace(/[^0-9]/g, '');
                    if (p && u.name && u.name !== p) nameByPhone.set(p, u.name);
                  }
                  for (const item of items) {
                    if (!item.name && item.phone && nameByPhone.has(item.phone)) {
                      item.name = nameByPhone.get(item.phone);
                    }
                  }
                }
              }
            } catch (_) {}
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            phone: targetInfo.phone,
            total: workerRes.total ?? items.length,
            bots: connectedBots,
            items
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: err.message, items: [] }));
        }
        return;
      }

      // ── GET /api/wa-avatar — Serve live WhatsApp profile photo (or clean SVG initials) for any user/bot ──
      if (endpoint === 'wa-avatar' && req.method === 'GET') {
        try {
          const reqUrl = new URL(req.url, 'http://localhost');
          const cleanPhone = (reqUrl.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
          const displayName = reqUrl.searchParams.get('name') || '';
          const botPhone = (reqUrl.searchParams.get('bot') || '').replace(/[^0-9]/g, '');
          const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

          if (!cleanPhone) {
            res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
            res.end(svgInitialsAvatar(displayName || '?', ''));
            return;
          }

          let imgBuf = null;
          if (workersMap.has(cleanPhone)) {
            const selfProf = await fetchLiveSelfProfile(cleanPhone, forceRefresh, 3500).catch(() => null);
            imgBuf = selfProf?.buf || null;
          }
          if (!imgBuf) {
            imgBuf = await fetchWaContactAvatarBytes(cleanPhone, botPhone, forceRefresh).catch(() => null);
          }

          if (imgBuf && imgBuf.length > 100) {
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Cache-Control': forceRefresh ? 'no-store' : 'public, max-age=300'
            });
            res.end(imgBuf);
            return;
          }

          res.writeHead(200, {
            'Content-Type': 'image/svg+xml',
            'Cache-Control': 'public, max-age=180'
          });
          res.end(svgInitialsAvatar(displayName, cleanPhone));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
          res.end(svgInitialsAvatar('?', ''));
        }
        return;
      }

      // ── POST /api/wa-profiles — Batch resolve WhatsApp display names & avatar availability ──
      if (endpoint === 'wa-profiles' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const targets = Array.isArray(parsed.targets) ? parsed.targets : [];
            const botPhone = String(parsed.botPhone || '').replace(/[^0-9]/g, '');
            const profiles = await fetchWaProfilesBatch(targets, botPhone);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, profiles }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, profiles: {}, error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/wa-blocklist/action — Block or unblock a contact directly on WhatsApp ──
      if (endpoint === 'wa-blocklist/action' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { bot_phone, target, action } = JSON.parse(body || '{}');
            if (!target) throw new Error('رقم الهاتف أو المعرف مطلوب');
            const act = action === 'block' ? 'block' : 'unblock';
            const cleanBot = String(bot_phone || '').replace(/[^0-9]/g, '');
            const targetInfo = (cleanBot && workersMap.get(cleanBot)) ||
                               Array.from(workersMap.values()).find(w => w?.worker && w.connected) ||
                               Array.from(workersMap.values()).find(w => w?.worker);

            if (!targetInfo || !targetInfo.worker) {
              throw new Error('البوت غير متصل حالياً لتنفيذ العملية');
            }

            const workerRes = await requestFromWorker(
              targetInfo.worker,
              { type: 'update_wa_block_status', phone: targetInfo.phone, targetJid: target, action: act },
              15000
            );
            if (!workerRes?.ok) {
              throw new Error(workerRes?.error || 'فشل تحديث حالة البلوك في واتساب');
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: targetInfo.phone, targetJid: workerRes.targetJid, action: act }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        });
        return;
      }

      // ── GET /api/bot-details — Get stats, users, and inbox specific to a single bot ──
      if (endpoint === 'bot-details' && req.method === 'GET') {
        try {
          const reqUrl = new URL(req.url, 'http://localhost');
          const phone = (reqUrl.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
          if (!phone) throw new Error('phone parameter is required');

          const wInfo = workersMap.get(phone);
          const isConnected = wInfo ? wInfo.connected : false;

          // 1. Fetch users for this bot from bot_users table
          let userRows = [];
          try {
            const uRes = await fetch(`${SB_URL}/rest/v1/bot_users?select=*&order=last_seen.desc&limit=50`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
            const allUsers = await uRes.json();
            if (Array.isArray(allUsers)) {
              const specific = allUsers.filter(u => !u.bot_phone || u.bot_phone === phone);
              userRows = specific.length > 0 ? specific : allUsers;
            }
          } catch (_) {}

          // 2. Fetch dev messages received specifically by this bot
          let devMsgs = [];
          try {
            const dRes = await fetch(`${SB_URL}/rest/v1/dev_messages?select=*&order=timestamp.desc&limit=30`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
            const allDev = await dRes.json();
            if (Array.isArray(allDev)) {
              const specificDev = allDev.filter(d => !d.bot_phone || d.bot_phone === phone);
              devMsgs = specificDev.length > 0 ? specificDev : allDev;
            }
          } catch (_) {}

          // 3. Fetch top commands & stats
          let topCmds = [];
          let totalMsgs = 0;
          try {
            const stRes = await fetch(`${SB_URL}/rest/v1/bot_stats?select=*&limit=1`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
            const stData = await stRes.json();
            if (stData && stData[0]) {
              topCmds = stData[0].top_commands || [];
              totalMsgs = stData[0].messages_handled || 0;
            }
          } catch (_) {}

          // 4. Fetch bot mode + live WhatsApp name
          const cfg = await getConfigsFromSupabase();
          const liveSelf = isConnected ? await fetchLiveSelfProfile(phone, false, 1800).catch(() => null) : null;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            phone: phone,
            bot_name: liveSelf?.name || '',
            connected: isConnected,
            mode: cfg.bot_mode || 'private',
            total_users: userRows.length,
            messages_handled: totalMsgs,
            users: userRows,
            dev_messages: devMsgs,
            top_commands: topCmds
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }


      // ── POST /api/bot-toggle-commands — enable/disable commands for a specific bot phone ──
      if (endpoint === 'bot-toggle-commands' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', async () => {
          try {
            const { phone, disabled, whitelist } = JSON.parse(body || '{}');
            if (!phone) throw new Error('phone is required');
            const cleanPhone = phone.toString().replace(/[^0-9]/g, '');
            const isDisabled = !!(disabled === true || disabled === 'true');
            const cleanWhitelist = (whitelist || '').toString().trim();

            // 1. Save to Supabase ai_memory & bot_configs (config_bot_disabled_commands_PHONE)
            await Promise.all([
              fetch(`${SB_URL}/rest/v1/ai_memory`, {
                method: 'POST',
                headers: {
                  'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY,
                  'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates'
                },
                body: JSON.stringify([{ jid: `config_bot_disabled_commands_${cleanPhone}`, history: String(isDisabled) }])
              }).catch(() => {}),
              fetch(`${SB_URL}/rest/v1/bot_configs`, {
                method: 'POST',
                headers: {
                  'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY,
                  'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates'
                },
                body: JSON.stringify({ key: `bot_disabled_commands_${cleanPhone}`, value: String(isDisabled) })
              }).catch(() => {}),
              fetch(`${SB_URL}/rest/v1/ai_memory`, {
                method: 'POST',
                headers: {
                  'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY,
                  'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates'
                },
                body: JSON.stringify([{ jid: `config_bot_whitelist_commands_${cleanPhone}`, history: cleanWhitelist }])
              }).catch(() => {})
            ]);

            // 2. Update in-memory globals for immediate effect
            global[`BOT_DISABLED_COMMANDS_${cleanPhone}`] = isDisabled;
            global[`BOT_WHITELIST_${cleanPhone}`] = cleanWhitelist.split(',').map(s => s.trim().toLowerCase().replace(/^[.!#/\\]/, '')).filter(Boolean);

            // 3. Notify the specific worker thread in real-time
            const targetWorker = workersMap.get(cleanPhone)?.worker;
            if (targetWorker) {
              targetWorker.postMessage({
                type: 'update_bot_command_status',
                phone: cleanPhone,
                disabled: isDisabled,
                whitelist: cleanWhitelist
              });
            }

            console.log(`🔕 [Bot Toggle] Bot +${cleanPhone} commands ${isDisabled ? 'DISABLED (Standby)' : 'ENABLED'}, whitelist: "${cleanWhitelist}"`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, phone: cleanPhone, disabled: isDisabled, whitelist: cleanWhitelist }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/auth-login — username/password dashboard login ──
      if (endpoint === 'auth-login' && req.method === 'POST') {
        try {
          const body = await new Promise((resolve) => {
            let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(JSON.parse(d || '{}')));
          });
          const { username, password } = body;
          if (!username || !password) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'بيانات ناقصة' }));
            return;
          }
          // Check Supabase access_requests for approved user
          const qRes = await fetch(
            `${SB_URL}/rest/v1/access_requests?username=eq.${encodeURIComponent(username)}&password=eq.${encodeURIComponent(password)}&status=eq.approved&select=id&limit=1`,
            { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
          );
          const rows = await qRes.json();
          // Also allow master admin credentials from env
          const masterUser = process.env.ADMIN_USER || 'admin';
          const masterPass = process.env.ADMIN_PASS || 'hamza2026';
          if ((rows && rows.length > 0) || (username === masterUser && password === masterPass)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } else {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'اسم المستخدم أو كلمة المرور خاطئة' }));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── GET /api/access-requests — check request by phone or get all ──
      if (endpoint === 'access-requests' && req.method === 'GET') {
        try {
          const phone = req.url.split('phone=')[1]?.split('&')[0] || '';
          if (phone) {
            // Check single request by phone
            const qRes = await fetch(
              `${SB_URL}/rest/v1/access_requests?phone=eq.${encodeURIComponent(phone)}&order=created_at.desc&limit=1`,
              { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
            );
            const rows = await qRes.json();
            if (!rows || !rows.length) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'not found' }));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(rows[0]));
            }
          } else {
            // Get all requests (admin)
            const qRes = await fetch(
              `${SB_URL}/rest/v1/access_requests?select=*&order=created_at.desc&limit=100`,
              { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
            );
            const rows = await qRes.json();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(Array.isArray(rows) ? rows : []));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/access-requests — submit new request ──
      if (endpoint === 'access-requests' && req.method === 'POST') {
        try {
          const body = await new Promise((resolve) => {
            let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(JSON.parse(d || '{}')));
          });
          const { name, phone, reason } = body;
          if (!name || !phone) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'الاسم والرقم مطلوبان' }));
            return;
          }
          // Check if already requested
          const checkRes = await fetch(
            `${SB_URL}/rest/v1/access_requests?phone=eq.${encodeURIComponent(phone)}&status=eq.pending&select=id&limit=1`,
            { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
          );
          const existing = await checkRes.json();
          if (existing && existing.length > 0) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: 'طلبك قيد المراجعة بالفعل' }));
            return;
          }
          // Insert new request
          const insertRes = await fetch(`${SB_URL}/rest/v1/access_requests`, {
            method: 'POST',
            headers: {
              'apikey': SB_KEY,
              'Authorization': 'Bearer ' + SB_KEY,
              'Content-Type': 'application/json',
              'Prefer': 'return=minimal'
            },
            body: JSON.stringify({ name, phone, reason: reason || '', status: 'pending', created_at: new Date().toISOString() })
          });
          if (insertRes.ok || insertRes.status === 201) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } else {
            const errData = await insertRes.text();
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'فشل الحفظ: ' + errData }));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── PATCH /api/access-requests — approve or reject ──
      if (endpoint === 'access-requests' && req.method === 'PATCH') {
        try {
          const body = await new Promise((resolve) => {
            let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(JSON.parse(d || '{}')));
          });
          const { id, action } = body; // action: 'approve' | 'reject'
          if (!id || !action) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'id and action required' }));
            return;
          }
          let updateData = { status: action === 'approve' ? 'approved' : 'rejected', updated_at: new Date().toISOString() };
          if (action === 'approve') {
            // Auto-generate credentials
            const reqRes = await fetch(`${SB_URL}/rest/v1/access_requests?id=eq.${id}&select=name,phone&limit=1`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
            const reqRows = await reqRes.json();
            const reqRow = reqRows?.[0] || {};
            const baseName = (reqRow.name || 'user').replace(/\s+/g, '').toLowerCase().substring(0, 10);
            const randNum = Math.floor(1000 + Math.random() * 9000);
            const randPass = Math.random().toString(36).substring(2, 8).toUpperCase() + randNum;
            updateData.username = baseName + randNum;
            updateData.password = randPass;
          }
          const patchRes = await fetch(`${SB_URL}/rest/v1/access_requests?id=eq.${id}`, {
            method: 'PATCH',
            headers: {
              'apikey': SB_KEY,
              'Authorization': 'Bearer ' + SB_KEY,
              'Content-Type': 'application/json',
              'Prefer': 'return=representation'
            },
            body: JSON.stringify(updateData)
          });
          const updated = await patchRes.json();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, data: updated?.[0] || updateData }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ══════════════════════════════════════════════════════════════════════════
      // 💬 INBOX MESSAGING SYSTEM (PRIVATE DEVELOPER MESSAGING)
      // ══════════════════════════════════════════════════════════════════════════

      // ── GET /api/inbox/stream — Real-time Server-Sent Events stream ──
      if (endpoint === 'inbox/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive'
        });
        res.write(': connected\n\n');
        inboxSseClients.add(res);
        const pingTimer = setInterval(() => {
          try { res.write(': ping\n\n'); } catch (_) { clearInterval(pingTimer); inboxSseClients.delete(res); }
        }, 25000);
        req.on('close', () => {
          clearInterval(pingTimer);
          inboxSseClients.delete(res);
        });
        return;
      }

      // ── GET /api/inbox/conversations — list unique conversations aggregated from dev_messages ──
      if (endpoint === 'inbox/conversations' && req.method === 'GET') {
        try {
          const fetchRes = await fetch(`${SB_URL}/rest/v1/dev_messages?select=*&order=timestamp.desc&limit=500`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const messages = await fetchRes.json();
          if (!Array.isArray(messages)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, conversations: [] }));
            return;
          }

          let notesMap = {};
          let pinMap = {};
          let archiveMap = {};
          try {
            const memRes = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.inbox_meta_*`, {
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
            const memRows = await memRes.json();
            if (Array.isArray(memRows)) {
              for (const r of memRows) {
                try {
                  const key = r.jid.replace('inbox_meta_', '');
                  const parsed = JSON.parse(r.history || '{}');
                  if (parsed.note) notesMap[key] = parsed.note;
                  if (parsed.pinned) pinMap[key] = true;
                  if (parsed.archived) archiveMap[key] = true;
                } catch (_) {}
              }
            }
          } catch (_) {}

          const convMap = new Map();
          for (const msg of messages) {
            let phone = msg.sender_phone;
            if (!phone && msg.sender_jid) {
              phone = msg.sender_jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            }
            if (!phone && msg.text) {
              const m = msg.text.match(/\((\d{10,15})\):/);
              if (m) phone = m[1];
            }
            if (!phone) continue;

            const cleanPhone = phone.replace(/[^0-9]/g, '');
            const isDevOnly = msg.sender_name === 'Developer (Hamza Amirni)';
            const msgText = isDevOnly
              ? (msg.reply_text || msg.text || '[Media]')
              : (msg.text ? msg.text.replace(/^.*?:\s*/, '') : (msg.media_type ? '[' + msg.media_type + ']' : ''));
            const msgTime = msg.reply_timestamp && isDevOnly ? msg.reply_timestamp : (msg.timestamp || msg.created_at || new Date().toISOString());

            if (!convMap.has(cleanPhone)) {
              convMap.set(cleanPhone, {
                phone: cleanPhone,
                jid: msg.sender_jid || (cleanPhone + '@s.whatsapp.net'),
                name: (!isDevOnly && msg.sender_name) ? msg.sender_name : cleanPhone,
                profile_pic: msg.profile_pic || null,
                last_message: msgText,
                last_message_type: msg.media_type || (isDevOnly ? 'reply' : 'text'),
                last_timestamp: msgTime,
                first_timestamp: msg.timestamp || msg.created_at || msgTime,
                unread_count: (!isDevOnly && !msg.replied) ? 1 : 0,
                status: msg.replied ? 'replied' : 'pending',
                bot_phone: msg.bot_phone || null,
                platform: msg.platform || 'private',
                note: notesMap[cleanPhone] || '',
                pinned: !!pinMap[cleanPhone],
                archived: !!archiveMap[cleanPhone],
                total_messages: 1
              });
            } else {
              const c = convMap.get(cleanPhone);
              c.total_messages++;
              if (!isDevOnly && msg.sender_name && c.name === cleanPhone) c.name = msg.sender_name;
              if (msg.profile_pic && !c.profile_pic) c.profile_pic = msg.profile_pic;
              if (!isDevOnly && !msg.replied) c.unread_count++;
              c.first_timestamp = msg.timestamp || msg.created_at || c.first_timestamp;
            }
          }

          const conversations = Array.from(convMap.values()).sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return new Date(b.last_timestamp) - new Date(a.last_timestamp);
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, count: conversations.length, conversations }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── GET /api/inbox/messages — retrieve conversation thread for a phone ──
      if (endpoint === 'inbox/messages' && req.method === 'GET') {
        try {
          const u = new URL(req.url, 'http://localhost');
          const phone = u.searchParams.get('phone') || '';
          const cleanPhone = phone.replace(/[^0-9]/g, '');
          if (!cleanPhone) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'phone is required' }));
            return;
          }

          const fetchRes = await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${cleanPhone}&order=timestamp.asc`, {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
          });
          const rows = await fetchRes.json();
          const msgs = Array.isArray(rows) ? rows : [];

          const thread = [];
          for (const r of msgs) {
            const isDevOnly = r.sender_name === 'Developer (Hamza Amirni)';
            if (!isDevOnly) {
              thread.push({
                id: r.id,
                sender_type: 'USER',
                sender_name: r.sender_name || cleanPhone,
                content: r.text ? r.text.replace(/^.*?:\s*/, '') : (r.media_type ? '[' + r.media_type + ']' : ''),
                media_type: r.media_type || null,
                media_data: r.media_data || null,
                timestamp: r.timestamp || r.created_at || new Date().toISOString(),
                replied: !!r.replied
              });
            }

            if (r.replied && r.reply_text) {
              thread.push({
                id: (r.id || '') + '_reply',
                sender_type: 'DEVELOPER',
                sender_name: 'Hamza Amirni',
                content: r.reply_text,
                media_type: r.reply_media_type || (isDevOnly ? r.media_type : null) || null,
                media_data: r.reply_media_data || (isDevOnly ? r.media_data : null) || null,
                timestamp: r.reply_timestamp || r.timestamp || new Date().toISOString(),
                delivery_status: 'delivered'
              });
            }
          }

          thread.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, phone: cleanPhone, count: thread.length, messages: thread }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── POST /api/inbox/reply — send reply from dashboard to user on WhatsApp ──
      if (endpoint === 'inbox/reply' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { phone, jid, text, media_base64, media_type, media_filename, ptt, bot_phone } = JSON.parse(body || '{}');
            const targetPhone = (phone || jid || '').replace(/[^0-9]/g, '');
            if (!targetPhone) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'phone or jid is required' }));
              return;
            }

            const targetJid = targetPhone + '@s.whatsapp.net';
            const cleanBotPhone = (bot_phone || '').replace(/[^0-9]/g, '');
            const targetWorker = cleanBotPhone ? getActiveWorker(cleanBotPhone) : getActiveWorker();

            if (!targetWorker) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'No active WhatsApp bot connected to send the reply' }));
              return;
            }

            const formattedHeader = 
`╭━━━━━━━━━━━━━━━━━━━━━╮
│   📣 *رسالة من المطور*
│   ⚡ *bot amirni hamza*
╰━━━━━━━━━━━━━━━━━━━━━╯

👨‍💻 *حمزة اعمرني — Hamza Amirni*
━━━━━━━━━━━━━━━━━━━━━

${text || ''}

━━━━━━━━━━━━━━━━━━━━━
📸 *Instagram:* @hamza_amirni_01
📢 *قناة الواتساب:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p
╰━━━━━━━━━━━━━━━━━━━━━╯`;

            targetWorker.postMessage({
              type: 'send_msg',
              jid: targetJid,
              text: media_base64 ? (text || '') : formattedHeader,
              media_base64: media_base64 || null,
              media_type: media_type || null,
              media_filename: media_filename || null,
              ptt: !!ptt
            });

            const savedText = text || (media_type ? '[' + media_type + ']' : '');
            try {
              const fetchPending = await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${targetPhone}&replied=eq.false&order=timestamp.desc&limit=1`, {
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
              });
              const pendingRows = await fetchPending.json();
              if (pendingRows && pendingRows.length > 0) {
                const targetId = pendingRows[0].id;
                await fetch(`${SB_URL}/rest/v1/dev_messages?id=eq.${targetId}`, {
                  method: 'PATCH',
                  headers: {
                    'apikey': SB_KEY,
                    'Authorization': 'Bearer ' + SB_KEY,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify({
                    replied: true,
                    reply_text: savedText,
                    reply_timestamp: new Date().toISOString()
                  })
                });
              } else {
                await fetch(`${SB_URL}/rest/v1/dev_messages`, {
                  method: 'POST',
                  headers: {
                    'apikey': SB_KEY,
                    'Authorization': 'Bearer ' + SB_KEY,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify({
                    id: (await import('crypto')).randomUUID(),
                    sender_name: 'Developer (Hamza Amirni)',
                    sender_phone: targetPhone,
                    sender_jid: targetJid,
                    text: savedText,
                    replied: true,
                    reply_text: savedText,
                    timestamp: new Date().toISOString(),
                    reply_timestamp: new Date().toISOString()
                  })
                });
              }
            } catch (_) {}

            broadcastInboxEvent({
              type: 'dev_reply',
              phone: targetPhone,
              text: savedText,
              media_type: media_type || null,
              timestamp: new Date().toISOString()
            });

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, delivered: true, jid: targetJid }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/inbox/mark-read — mark conversation as read ──
      if (endpoint === 'inbox/mark-read' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { phone } = JSON.parse(body || '{}');
            const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
            if (cleanPhone) {
              await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${cleanPhone}&replied=eq.false`, {
                method: 'PATCH',
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
                body: JSON.stringify({ replied: true })
              });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/inbox/mark-unread — mark latest user message as unread ──
      if (endpoint === 'inbox/mark-unread' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { phone } = JSON.parse(body || '{}');
            const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
            if (cleanPhone) {
              const latestRes = await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${cleanPhone}&sender_name=neq.Developer%20(Hamza%20Amirni)&order=timestamp.desc&limit=1`, {
                headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
              });
              const latestRows = await latestRes.json();
              if (latestRows && latestRows[0]) {
                await fetch(`${SB_URL}/rest/v1/dev_messages?id=eq.${latestRows[0].id}`, {
                  method: 'PATCH',
                  headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ replied: false })
                });
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── POST /api/inbox/meta — pin, archive, or save private note ──
      if (endpoint === 'inbox/meta' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { phone, note, pinned, archived } = JSON.parse(body || '{}');
            const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
            if (!cleanPhone) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'phone is required' }));
              return;
            }

            const metaKey = 'inbox_meta_' + cleanPhone;
            const metaPayload = { note: note || '', pinned: !!pinned, archived: !!archived };
            await fetch(`${SB_URL}/rest/v1/ai_memory`, {
              method: 'POST',
              headers: {
                'apikey': SB_KEY,
                'Authorization': 'Bearer ' + SB_KEY,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates'
              },
              body: JSON.stringify([{ jid: metaKey, history: JSON.stringify(metaPayload) }])
            });

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, meta: metaPayload }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // ── DELETE /api/inbox/conversation — delete conversation messages from Supabase ──
      if (endpoint === 'inbox/conversation' && req.method === 'DELETE') {
        try {
          const u = new URL(req.url, 'http://localhost');
          const phone = u.searchParams.get('phone') || '';
          const cleanPhone = phone.replace(/[^0-9]/g, '');
          if (cleanPhone) {
            await fetch(`${SB_URL}/rest/v1/dev_messages?sender_phone=eq.${cleanPhone}`, {
              method: 'DELETE',
              headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, deleted: cleanPhone }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint not found' }));
      return;
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return;
    }
  }

  // Serve add-number.html for root '/' — pairing page for new users
  let filePath;
  if (req.url === '/') {
    filePath = join(__dirname, 'public', 'add-number.html');
  } else {
    filePath = join(__dirname, 'public', req.url.split('?')[0]);
  }
  if (!existsSync(filePath) || req.url.includes('..')) {
    filePath = join(__dirname, 'public', 'add-number.html');
  }
  try {
    const data = readFileSync(filePath);
    let contentType = 'text/html';
    if (filePath.endsWith('.js')) contentType = 'application/javascript';
    else if (filePath.endsWith('.css')) contentType = 'text/css';
    else if (filePath.endsWith('.json')) contentType = 'application/json';
    else if (filePath.endsWith('.png')) contentType = 'image/png';
    else if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) contentType = 'image/jpeg';
    else if (filePath.endsWith('.ico')) contentType = 'image/x-icon';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    res.end(data);
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Server Error');
  }
}).listen(PORT, () => {
  console.log(`📡 Health check & dashboard server listening on port ${PORT}`);
});

const rl = readline.createInterface(process.stdin, process.stdout);

// ── Multi-Bot Engine: Active Workers Map (phone -> WorkerInfo) ─────────────────
const workersMap = new Map();
const pendingWorkerRequests = new Map();

function requestFromWorker(worker, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const requestId = 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
    const timer = setTimeout(() => {
      pendingWorkerRequests.delete(requestId);
      reject(new Error('انتهت مهلة استجابة البوت'));
    }, timeoutMs);
    pendingWorkerRequests.set(requestId, { resolve, reject, timer });
    try {
      worker.postMessage({ ...payload, requestId });
    } catch (err) {
      clearTimeout(timer);
      pendingWorkerRequests.delete(requestId);
      reject(err);
    }
  });
}

// ── Bounded Live WhatsApp Profile & Avatar Caches (RAM-safe on 512MB) ──────────
const waSelfProfileCache = new Map(); // cleanPhone -> { name, avatarUrl, buf, ts } (TTL 60s)
const waContactCache = new Map();     // cleanPhone -> { name, avatarUrl, buf, ts } (TTL 10m / 4m miss)

function setBoundedCache(map, key, val, maxEntries) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, val);
}

function getPreferredConnectedWorker(preferPhone = '') {
  const clean = String(preferPhone || '').replace(/[^0-9]/g, '');
  if (clean) {
    const exact = workersMap.get(clean);
    if (exact?.worker && exact.connected) return exact;
  }
  return Array.from(workersMap.values()).find(w => w?.worker && w.connected) || null;
}

async function downloadWaImageBytes(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(4500)
    });
    if (!resp.ok) return null;
    const len = Number(resp.headers.get('content-length') || 0);
    if (len > 2 * 1024 * 1024) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    return buf.length > 100 && buf.length <= 2 * 1024 * 1024 ? buf : null;
  } catch (_) {
    return null;
  }
}

function svgInitialsAvatar(name = '', phone = '') {
  const cleanName = String(name || '').trim();
  const initialMatch = cleanName.match(/[\p{L}\p{N}]/u);
  const label = initialMatch ? initialMatch[0].toUpperCase() : (phone ? String(phone).slice(-2) : '👤');
  const palettes = [
    ['#059669', '#0f766e'],
    ['#2563eb', '#1d4ed8'],
    ['#7c3aed', '#6d28d9'],
    ['#0284c7', '#0369a1'],
    ['#d97706', '#b45309'],
    ['#db2777', '#be185d']
  ];
  let hash = 0;
  const seed = String(phone || cleanName || 'bot');
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash) + seed.charCodeAt(i);
  const [c1, c2] = palettes[Math.abs(hash) % palettes.length];
  const safeLabel = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="96" height="96" rx="48" fill="url(#g)"/><text x="48" y="50" text-anchor="middle" dominant-baseline="central" fill="#ffffff" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="38" font-weight="700">${safeLabel}</text></svg>`;
}

async function fetchLiveSelfProfile(cleanPhone, forceRefresh = false, timeoutMs = 4500) {
  const phone = String(cleanPhone || '').replace(/[^0-9]/g, '');
  if (!phone) return null;
  const cached = waSelfProfileCache.get(phone);
  if (!forceRefresh && cached && (Date.now() - cached.ts) < 60000) {
    return cached;
  }
  const wInfo = workersMap.get(phone);
  if (!wInfo?.worker || !wInfo.connected) {
    return cached || null;
  }
  try {
    const res = await requestFromWorker(wInfo.worker, { type: 'fetch_wa_self_profile', phone }, timeoutMs);
    if (!res?.ok) return cached || null;
    let buf = null;
    if (res.avatar) {
      buf = await downloadWaImageBytes(res.avatar);
      if (buf) {
        try {
          if (!existsSync('media/profiles')) mkdirSync('media/profiles', { recursive: true });
          writeFileSync(`media/profiles/pp_${phone}.jpg`, buf);
        } catch (_) {}
      }
    }
    const entry = {
      name: res.name || cached?.name || '',
      avatarUrl: res.avatar || '',
      buf: buf || (existsSync(`media/profiles/pp_${phone}.jpg`) ? readFileSync(`media/profiles/pp_${phone}.jpg`) : null),
      ts: Date.now()
    };
    setBoundedCache(waSelfProfileCache, phone, entry, 25);
    return entry;
  } catch (_) {
    return cached || null;
  }
}

async function fetchWaContactAvatarBytes(cleanPhone, botPhone = '', forceRefresh = false) {
  const phone = String(cleanPhone || '').replace(/[^0-9]/g, '');
  if (!phone) return null;
  const cached = waContactCache.get(phone);
  const ttl = cached?.buf ? 600000 : 240000;
  if (!forceRefresh && cached && (Date.now() - cached.ts) < ttl) {
    return cached.buf || null;
  }

  let avatarUrl = cached?.avatarUrl || '';
  let name = cached?.name || '';
  if (forceRefresh || !avatarUrl || !cached || (Date.now() - cached.ts) >= ttl) {
    const wInfo = getPreferredConnectedWorker(botPhone);
    if (wInfo?.worker) {
      try {
        const res = await requestFromWorker(
          wInfo.worker,
          { type: 'fetch_wa_profiles_batch', targets: [phone] },
          4000
        );
        const p = Array.isArray(res?.profiles) ? res.profiles[0] : null;
        if (p) {
          avatarUrl = p.avatar || '';
          name = p.name || name || '';
        }
      } catch (_) {}
    }
  }

  const buf = avatarUrl ? await downloadWaImageBytes(avatarUrl) : null;
  setBoundedCache(waContactCache, phone, { name, avatarUrl, buf, ts: Date.now() }, 250);
  return buf;
}

async function fetchWaProfilesBatch(targets = [], botPhone = '') {
  const cleanTargets = [...new Set(
    (Array.isArray(targets) ? targets : [])
      .map(t => String(t || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, ''))
      .filter(p => p.length >= 6)
  )].slice(0, 60);

  const result = {};
  const toQuery = [];
  const now = Date.now();

  for (const p of cleanTargets) {
    if (workersMap.has(p)) {
      const selfCached = waSelfProfileCache.get(p);
      if (selfCached && (now - selfCached.ts) < 60000) {
        result[p] = { phone: p, name: selfCached.name || '', hasAvatar: !!(selfCached.buf || selfCached.avatarUrl) };
        continue;
      }
    }
    const c = waContactCache.get(p);
    if (c && (now - c.ts) < 600000) {
      result[p] = { phone: p, name: c.name || '', hasAvatar: !!(c.buf || c.avatarUrl) };
    } else {
      toQuery.push(p);
    }
  }

  if (toQuery.length > 0) {
    const wInfo = getPreferredConnectedWorker(botPhone);
    if (wInfo?.worker) {
      try {
        const workerRes = await requestFromWorker(
          wInfo.worker,
          { type: 'fetch_wa_profiles_batch', targets: toQuery },
          7000
        );
        const list = Array.isArray(workerRes?.profiles) ? workerRes.profiles : [];
        for (const item of list) {
          const p = String(item.phone || '').replace(/[^0-9]/g, '');
          if (!p) continue;
          const prev = waContactCache.get(p);
          setBoundedCache(waContactCache, p, {
            name: item.name || prev?.name || '',
            avatarUrl: item.avatar || prev?.avatarUrl || '',
            buf: prev?.buf || null,
            ts: Date.now()
          }, 250);
          result[p] = { phone: p, name: item.name || '', hasAvatar: !!item.avatar };
        }
      } catch (_) {}
    }
  }

  return result;
}

// ── Leaderboard (Top Active Users) Tracking ──
const leaderboardMap = new Map();
let leaderboardDirty = false;

async function loadLeaderboardFromSupabase() {
  try {
    const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.leaderboard_top_users&select=history`, {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    if (res.ok) {
      const rows = await res.json();
      if (rows && rows[0] && rows[0].history) {
        const list = JSON.parse(rows[0].history);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && item.phone) leaderboardMap.set(String(item.phone), item);
          }
          console.log(`🏆 Loaded ${leaderboardMap.size} leaderboard entries from Supabase.`);
        }
      }
    }
  } catch (_) {}
}

function getSortedLeaderboard(limit = 100) {
  return Array.from(leaderboardMap.values())
    .sort((a, b) => (b.count || 0) - (a.count || 0))
    .slice(0, limit);
}

async function flushLeaderboardToSupabase() {
  if (!leaderboardDirty || leaderboardMap.size === 0) return;
  leaderboardDirty = false;
  try {
    const top100 = getSortedLeaderboard(100);
    await fetch(`${SB_URL}/rest/v1/ai_memory`, {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify([{ jid: 'leaderboard_top_users', history: JSON.stringify(top100) }])
    });
  } catch (_) {
    leaderboardDirty = true;
  }
}
setInterval(flushLeaderboardToSupabase, 120000);

function getActiveWorker(phone) {
  if (phone) {
    const clean = phone.toString().replace(/[^0-9]/g, '');
    if (workersMap.has(clean)) {
      const b = workersMap.get(clean);
      if (b && b.worker && b.connected) return b.worker;
    }
  }
  for (const info of workersMap.values()) {
    if (info && info.worker && info.connected) return info.worker;
  }
  // Fallback: any worker available
  for (const info of workersMap.values()) {
    if (info && info.worker) return info.worker;
  }
  return null;
}

const stoppedWorkers = new Set();

function stopBotWorker(phone) {
  const clean = (phone || '').toString().replace(/[^0-9]/g, '');
  if (!clean) return;
  stoppedWorkers.add(clean);
  if (workersMap.has(clean)) {
    const info = workersMap.get(clean);
    if (info.worker) {
      try { info.worker.terminate(); } catch (_) {}
    }
    workersMap.delete(clean);
    console.log(`🛑 Stopped worker for bot: +${clean}`);
  }
}

function startBotWorker(phone, isManual = false) {
  const cleanPhone = (phone || BOT_PHONE).toString().replace(/[^0-9]/g, '');
  if (!cleanPhone || cleanPhone.length < 10) return null;

  if (!global._launchBlockedUntil) global._launchBlockedUntil = {};
  if (isManual) {
    stoppedWorkers.delete(cleanPhone);
    delete global._launchBlockedUntil[cleanPhone];
  } else if (stoppedWorkers.has(cleanPhone)) {
    console.log(`🛑 Worker +${cleanPhone} is marked as deleted/stopped. Skipping launch.`);
    return null;
  } else if (global._launchBlockedUntil[cleanPhone] && global._launchBlockedUntil[cleanPhone] > Date.now()) {
    const remainingSec = Math.round((global._launchBlockedUntil[cleanPhone] - Date.now()) / 1000);
    console.log(`⏸️ [+${cleanPhone}] Stream Conflict Backoff: Blocking launch for another ${remainingSec}s...`);
    return null;
  }

  if (workersMap.has(cleanPhone)) {
    const existing = workersMap.get(cleanPhone);
    if (existing.worker) return existing.worker;
  }

  const sessionDir = `./sessions/session_${cleanPhone}`;
  const full = join(__dirname, 'main.js');

  console.log(`🚀 Spawning worker thread for bot: +${cleanPhone}`);

  const w = new Worker(full, {
    stdout: true,
    stderr: true,
    // Limit each worker to max 85MB heap to prevent OOM on 512MB Koyeb container (3 bots * 85MB = 255MB + 60MB master = ~315MB < 512MB)
    resourceLimits: {
      maxOldGenerationSizeMb: 60,
      maxYoungGenerationSizeMb: 12
    },
    env: {
      ...process.env,
      PAIRING_NUMBER: cleanPhone,
      SESSION_FOLDER: sessionDir,
      BOT_NAME: global.namebot || 'bot amirni hamza',
      BOT_AUTHOR: global.author || 'Hamza Amirni',
      BOT_SOURCE: global.source || 'https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p',
      BOT_MODE: global[`BOT_MODE_${cleanPhone}`] || global.BOT_MODE || 'private',
      BOT_DISABLED_COMMANDS: String(global[`BOT_DISABLED_COMMANDS_${cleanPhone}`] === true),
      UV_THREADPOOL_SIZE: '2',
      NODE_OPTIONS: '--expose-gc --max-old-space-size=60'
    }
  });

  const botInfo = {
    worker: w,
    phone: cleanPhone,
    connected: false,
    syncedConnectedOnce: false,
    pairingCode: null,
    spawnTime: Date.now(),
    lastActivity: Date.now(),
    lastPong: null,
    lastHealthyWs: null,
    wsReady: 0,
    isConn: false
  };
  workersMap.set(cleanPhone, botInfo);

  function markConnectedAndBackup() {
    botInfo.connected = true;
    botInfo.pairingCode = null;
    if (global._workerExitCounts) global._workerExitCounts[cleanPhone] = 0;
    if (botInfo.syncedConnectedOnce) return;
    botInfo.syncedConnectedOnce = true;

    fetch(`${SB_URL}/rest/v1/whatsapp_auth?phone_number=eq.${cleanPhone}`, {
      method: 'PATCH',
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'connected', pairing_code: null, updated_at: new Date().toISOString() })
    }).catch((e) => {
      console.warn(`⚠️ [Auth Status] Failed to mark +${cleanPhone} connected:`, e?.message || e);
    });

    // Force immediate backup on first connect + re-check after 15s once SQLite creds flush
    backupSessionForPhone(cleanPhone, true);
    setTimeout(() => backupSessionForPhone(cleanPhone, true), 15000);
  }

  w.stdout.on('data', (chunk) => {
    botInfo.lastActivity = Date.now();
    const chunkStr = chunk.toString();

    // Capture pairing code for this worker
    const pairingMatch = chunkStr.match(/Your Pairing Code\s*:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i) ||
                         chunkStr.match(/([A-Z0-9]{4}-[A-Z0-9]{4})/);
    if (pairingMatch) {
      const code = pairingMatch[1];
      botInfo.pairingCode = code;
      console.log(`📡 Captured Pairing Code: ${code} for phone +${cleanPhone}`);
      fetch(`${SB_URL}/rest/v1/whatsapp_auth`, {
        method: 'POST',
        headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify({ phone_number: cleanPhone, pairing_code: code, status: 'requesting', updated_at: new Date().toISOString() })
      }).catch(() => {});
    }

    // Detect WhatsApp permanent account ban only — stop restart loop immediately
    if (chunkStr.includes('WhatsApp account banned') || chunkStr.includes('account has been banned')) {
      console.log(`🛑 [+${cleanPhone}] WhatsApp account detected as BANNED! Halting worker and disabling restart.`);
      stoppedWorkers.add(cleanPhone);
      botInfo.connected = false;
      fetch(`${SB_URL}/rest/v1/whatsapp_auth?phone_number=eq.${cleanPhone}`, {
        method: 'PATCH',
        headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'banned', updated_at: new Date().toISOString() })
      }).catch(() => {});
      try { rmSync(`./sessions/session_${cleanPhone}`, { recursive: true, force: true }); } catch (_) {}
      try { w.terminate(); } catch (_) {}
      return;
    }

    const silencePatterns = ['Closing open session', 'Closing session', 'SessionEntry', 'No session record', 'Bad MAC'];
    if (silencePatterns.some(p => chunkStr.includes(p))) return;

    const isConnectEvent = chunkStr.includes('Tersambung') ||
                           chunkStr.includes('متصل ✅') ||
                           chunkStr.includes('في انتظار الرسائل') ||
                           chunkStr.includes('Menunggu Pesan Baru');

    if (isConnectEvent) {
      markConnectedAndBackup();
    }

    const translated = chunkStr
      .replace(/Mengaktifkan Bot,?\s*Mohon tunggu sebentar\.*/gi, `⚡ تشغيل [+${cleanPhone}]...`)
      .replace(/Menunggu Pesan Baru/gi, `📨 [+${cleanPhone}] في انتظار الرسائل`)
      .replace(/Status Aktif/gi, `🟢 الحالة: نشط [+${cleanPhone}]`)
      .replace(/Tersambung/gi, `متصل ✅ [+${cleanPhone}]`);

    process.stdout.write(translated);
  });

  w.stderr.on('data', (chunk) => {
    const chunkStr = chunk.toString();

    const silencePatterns = ['Closing open session', 'Closing session', 'SessionEntry', 'No session record', 'Bad MAC', 'Timed Out', 'Connection Closed', 'Precondition Required', 'MaxListenersExceededWarning', 'socket hang up'];
    if (!silencePatterns.some(p => chunkStr.includes(p))) {
      process.stderr.write(`[+${cleanPhone}] ${chunkStr}`);
    }
  });

  // Track conflict detection via GLOBAL map — survives across worker restarts
  if (!global._workerConflicts) global._workerConflicts = {};
  if (!global._workerRestarts)  global._workerRestarts  = {};
  if (!global._workerRestarts[cleanPhone])  global._workerRestarts[cleanPhone]  = 0;
  if (!global._workerConflicts[cleanPhone]) global._workerConflicts[cleanPhone] = 0;

  let connFailTimes = [];
  w.stdout.on('data', (chunk) => {
    const s = chunk.toString();
    if (s.includes('Stream Errored (conflict)')) {
      global._workerConflicts[cleanPhone] = Date.now();
      console.log(`⚠️ [+${cleanPhone}] Stream conflict detected on WhatsApp socket. Terminating worker cleanly before retry...`);
      setTimeout(() => {
        try { w.terminate(); } catch (_) {}
      }, 300);
    } else if (s.includes('Connection Failure')) {
      const nowCf = Date.now();
      connFailTimes.push(nowCf);
      connFailTimes = connFailTimes.filter(t => nowCf - t < 30000);
      if (connFailTimes.length >= 4) {
        connFailTimes = [];
        global._workerConflicts[cleanPhone] = nowCf;
        console.log(`⚠️ [+${cleanPhone}] Connection Failure spinloop detected (4x in 30s). Cooling down 20s before fresh reconnect...`);
        setTimeout(() => {
          try { w.terminate(); } catch (_) {}
        }, 300);
      }
    }
  });

  w.on('message', (msg) => {
    botInfo.lastActivity = Date.now();
    if ((msg?.type === 'wa_blocklist_result' || msg?.type === 'wa_block_update_result' || msg?.type === 'wa_self_profile_result' || msg?.type === 'wa_profiles_batch_result') && msg.requestId) {
      const pending = pendingWorkerRequests.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingWorkerRequests.delete(msg.requestId);
        pending.resolve(msg);
      }
      return;
    }
    if (msg?.type === 'pong') {
      botInfo.lastPong = Date.now();
      botInfo.wsReady = (typeof msg.wsReady === 'number') ? msg.wsReady : botInfo.wsReady;
      botInfo.isConn = (typeof msg.isConnected === 'boolean') ? msg.isConnected : botInfo.isConn;
      if (msg.wsReady === 1 || msg.isConnected) {
        botInfo.lastHealthyWs = Date.now();
      }
      // ONLY mark connected & backup once worker reports authenticated registered state (not mere WS open during pairing)
      if (msg.isConnected === true) {
        markConnectedAndBackup();
      }
    } else if (msg?.type === 'track_user_usage' && msg.phone) {
      const p = String(msg.phone).replace(/[^0-9]/g, '');
      if (p.length >= 8) {
        const prev = leaderboardMap.get(p) || { phone: p, name: p, count: 0, bot_phone: '', last_seen: '' };
        prev.count = (prev.count || 0) + 1;
        if (msg.name && msg.name !== p) prev.name = msg.name;
        if (msg.botPhone) prev.bot_phone = msg.botPhone;
        prev.last_seen = new Date().toISOString();
        leaderboardMap.set(p, prev);
        leaderboardDirty = true;
      }
    } else if (msg?.type === 'inbox_new_message') {
      broadcastInboxEvent({
        type: 'new_message',
        phone: msg.phone || '',
        name: msg.name || '',
        text: msg.text || '',
        media_type: msg.media_type || null,
        timestamp: msg.timestamp || new Date().toISOString()
      });
    }
  });

  w.on('error', (err) => {
    console.error(`💥 Worker error for +${cleanPhone}:`, err?.message || err);
  });

  w.on('exit', (code) => {
    console.log(`🛑 Worker for +${cleanPhone} exited (code ${code})`);
    workersMap.delete(cleanPhone);

    if (stoppedWorkers.has(cleanPhone)) {
      console.log(`🛑 Worker +${cleanPhone} was manually stopped. Skipping auto-restart.`);
      return;
    }

    const now = Date.now();
    const lastConflict = global._workerConflicts[cleanPhone] || 0;
    const isRecentConflict = (now - lastConflict) < 15000;

    global._workerExitCounts = global._workerExitCounts || {};
    const exitCount = (global._workerExitCounts[cleanPhone] || 0) + 1;
    global._workerExitCounts[cleanPhone] = exitCount;

    // Cooldown on conflict / Connection Failure spinloop, backoff if repeatedly crashing
    let delayMs = isRecentConflict ? 20000 : 4000;
    if (exitCount > 5) {
      delayMs = 60000; // wait 60s
      console.log(`⚠️ Worker +${cleanPhone} exited ${exitCount} times. Backing off for 60s to save CPU & RAM...`);
    } else if (exitCount > 2) {
      delayMs = 15000; // wait 15s
    }
    global._launchBlockedUntil[cleanPhone] = Date.now() + delayMs;

    setTimeout(() => {
      if (stoppedWorkers.has(cleanPhone)) {
        console.log(`🛑 Worker +${cleanPhone} deleted during delay. Skipping restart.`);
        return;
      }
      console.log(`🔄 Restarting worker for +${cleanPhone} (waited ${Math.round(delayMs/1000)}s)...`);
      startBotWorker(cleanPhone);
    }, delayMs);
  });

  return w;
}

let lastDbCleanupAt = 0;

async function cleanupNonSessionSupabaseData(force = false) {
  const now = Date.now();
  if (!force && (now - lastDbCleanupAt < 30 * 60 * 1000)) {
    return { skipped: true, reason: 'throttled' };
  }
  lastDbCleanupAt = now;

  const headers = {
    'apikey': SB_KEY,
    'Authorization': 'Bearer ' + SB_KEY,
    'Prefer': 'return=minimal'
  };

  // Strictly preserve connected whatsapp_auth sessions, bot_configs, config_* keys & leaderboard
  const targets = [
    { name: 'error_logs', url: `${SB_URL}/rest/v1/error_logs?id=gt.0` },
    { name: 'broadcasts', url: `${SB_URL}/rest/v1/broadcasts?id=gt.0` },
    { name: 'ai_memory_nodes', url: `${SB_URL}/rest/v1/ai_memory?jid=like.server_node_%25` },
    { name: 'ai_memory_chats', url: `${SB_URL}/rest/v1/ai_memory?and=(jid.not.like.config_%25,jid.neq.leaderboard_top_users)` },
    { name: 'whatsapp_auth_dead', url: `${SB_URL}/rest/v1/whatsapp_auth?status=in.(logged_out,banned)` }
  ];

  const report = {};
  for (const t of targets) {
    try {
      const r = await fetch(t.url, { method: 'DELETE', headers, signal: AbortSignal.timeout(10000) });
      report[t.name] = r.status;
    } catch (e) {
      report[t.name] = e.message;
    }
  }
  console.log('🧹 [Supabase Cleanup] Pruned non-session tables (connected sessions preserved):', JSON.stringify(report));
  return { report };
}

function restoreLocalSessionsOnDisk() {
  let localCount = 0;
  try {
    const sessionsRoot = join(__dirname, 'sessions');
    if (!existsSync(sessionsRoot)) return 0;
    const entries = readdirSync(sessionsRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('session_')) continue;
      const cleanP = ent.name.replace('session_', '').replace(/[^0-9]/g, '');
      if (!cleanP || cleanP.length < 10 || stoppedWorkers.has(cleanP)) continue;
      const dbPath = getBotDbPath(cleanP);
      if (!existsSync(dbPath)) continue;
      try {
        const size = statSync(dbPath).size;
        if (size <= 4096) continue;
      } catch (_) {
        continue;
      }
      if (!workersMap.has(cleanP)) {
        console.log(`💾 [Local Session Restore] Found saved local session on disk for +${cleanP}`);
        startBotWorker(cleanP);
        localCount++;
      }
    }
  } catch (e) {
    console.warn('⚠️ [Local Session Restore] Error scanning ./sessions:', e.message);
  }
  return localCount;
}

async function restoreAllSessions() {
  console.log(`☁️ Restoring all connected sessions from Supabase...`);
  try {
    let rows = null;
    let lastHttpStatus = 0;
    let lastErrBody = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await fetch(
          `${SB_URL}/rest/v1/whatsapp_auth?select=phone_number,status&order=updated_at.desc&limit=50`,
          {
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
            signal: AbortSignal.timeout(12000)
          }
        );
        if (res.ok) {
          rows = await res.json();
          break;
        }
        lastHttpStatus = res.status;
        lastErrBody = await res.text().catch(() => '');
        console.warn(`⚠️ [Session Restore] Supabase returned HTTP ${res.status} (attempt ${attempt}/4)${lastErrBody ? ': ' + lastErrBody.slice(0, 180) : ''}`);
        if (res.status === 402 || res.status === 401 || res.status === 403) {
          break; // Quota/billing or auth block won't recover inside a 4s retry loop
        }
      } catch (fetchErr) {
        console.warn(`⚠️ [Session Restore] Fetch error (attempt ${attempt}/4): ${fetchErr.message}`);
      }
      if (attempt < 4) await new Promise(r => setTimeout(r, 4000));
    }

    if (!Array.isArray(rows)) {
      if (lastHttpStatus === 402) {
        console.error('❌ [Session Restore] Supabase project hit quota/egress limit (HTTP 402). Checking local ./sessions fallback...');
      } else {
        console.error('❌ [Session Restore] Failed to fetch sessions from Supabase! Checking local ./sessions fallback...');
      }
      const localCount = restoreLocalSessionsOnDisk();
      if (localCount > 0) {
        console.log(`🚀 [Fallback] Restored ${localCount} bot(s) from local ./sessions disk!`);
        return;
      }
      console.error('❌ No local saved sessions found on disk. Spawning default bot...');
      startBotWorker(BOT_PHONE);
      return;
    }

    let count = 0;
    const seenPhones = new Set();
    for (const r of rows) {
      if (r.phone_number) {
        let cleanP = r.phone_number.toString().replace(/[^0-9]/g, '');
        if (cleanP.startsWith('2120') && cleanP.length === 13) {
          cleanP = '212' + cleanP.slice(4);
        }
        if (cleanP.length < 10 || seenPhones.has(cleanP)) continue;
        if (r.status === 'banned' || r.status === 'logged_out' || stoppedWorkers.has(cleanP)) {
          console.log(`🛑 Skipping ${r.status} bot +${cleanP} from session restore.`);
          continue;
        }
        seenPhones.add(cleanP);

        let sessionDataB64 = null;
        try {
          const sRes = await fetch(
            `${SB_URL}/rest/v1/whatsapp_auth?phone_number=eq.${encodeURIComponent(r.phone_number)}&select=session_data&limit=1`,
            { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }, signal: AbortSignal.timeout(12000) }
          );
          if (sRes.ok) {
            const sRows = await sRes.json();
            sessionDataB64 = sRows?.[0]?.session_data || null;
          }
        } catch (sErr) {
          console.warn(`⚠️ Failed to fetch session_data for +${cleanP}: ${sErr.message}`);
        }
        if (!sessionDataB64) continue;

        const buffer = Buffer.from(sessionDataB64, 'base64');
        sessionDataB64 = null;
        if (buffer.length <= 4096) {
          console.log(`⚠️ Skipping +${cleanP}: session_data too small (${buffer.length} bytes), needs re-pairing.`);
          continue;
        }
        const rawStr = buffer.toString('utf8');
        if (rawStr.includes('"registered":false') && !rawStr.includes('"registered":true')) {
          console.log(`⚠️ Skipping +${cleanP}: saved session is unpaired (registered=false), needs re-pairing.`);
          continue;
        }
        if (buffer.length > 1000) {
          const targetDir = getBotSessionDir(cleanP);
          const targetDb = getBotDbPath(cleanP);
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(targetDb, buffer);
          console.log(`✅ Restored session files for +${cleanP}`);
          if (typeof global.gc === 'function') global.gc();

          if (!workersMap.has(cleanP)) {
            if (count > 0) {
              console.log('⏳ [Memory Guard] Waiting 12s before spawning next bot worker to avoid OOM spike...');
              if (typeof global.gc === 'function') global.gc();
              await new Promise(r => setTimeout(r, 12000));
            }
            startBotWorker(cleanP);
            count++;
          }
        }
      }
    }

    if (count === 0) {
      const localCount = restoreLocalSessionsOnDisk();
      if (localCount > 0) {
        console.log(`🚀 Restored ${localCount} bot(s) from local ./sessions disk!`);
        return;
      }
      console.log(`ℹ️ No active connected sessions in Supabase. Spawning default bot +${BOT_PHONE}...`);
      startBotWorker(BOT_PHONE);
    } else {
      console.log(`🚀 Multi-Bot Engine: ${count} connected bot(s) running simultaneously!`);
    }

    // Restore per-bot profile pictures from Supabase if previously saved
    try {
      const avRes = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.config_bot_avatar_*&select=jid,history`, {
        headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
      });
      if (avRes.ok) {
        const rows = await avRes.json();
        if (Array.isArray(rows)) {
          for (const r of rows) {
            const p = r.jid.replace('config_bot_avatar_', '').replace(/[^0-9]/g, '');
            if (p && r.history && r.history.length > 500) {
              const avBuf = Buffer.from(r.history, 'base64');
              if (!existsSync('media/profiles')) mkdirSync('media/profiles', { recursive: true });
              writeFileSync(`media/profiles/pp_${p}.jpg`, avBuf);
            }
          }
        }
      }
    } catch (_) {}
  } catch (err) {
    console.error('❌ Error restoring sessions from Supabase:', err.message);
  }
}

const lastBackupTimes = new Map();
const lastBackupHashes = new Map();

async function backupSessionForPhone(phone, force = false) {
  try {
    let clean = (phone || '').toString().replace(/[^0-9]/g, '');
    if (clean.startsWith('2120') && clean.length === 13) {
      clean = '212' + clean.slice(4);
    }
    if (!clean || clean.length < 10) return;

    const now = Date.now();
    const last = lastBackupTimes.get(clean) || 0;
    if (!force && (now - last < 5 * 60 * 1000)) return; // throttle: max once per 5min

    const phoneDbPath = getBotDbPath(clean);
    if (!existsSync(phoneDbPath)) {
      if (force) console.warn(`⚠️ [Backup] Session DB missing on disk for +${clean}: ${phoneDbPath}`);
      return;
    }

    const content = readFileSync(phoneDbPath);
    // Reject sessions that are clearly empty (≤ 4096 bytes) or still unpaired (registered:false)
    if (content.length <= 4096) {
      console.log(`⚠️ Session for +${clean} is too small (${content.length} bytes) — skipping backup to avoid overwriting valid session.`);
      return;
    }
    const contentStr = content.toString('utf8');
    if (contentStr.includes('"registered":false') && !contentStr.includes('"registered":true')) {
      console.log(`⚠️ Session for +${clean} is not yet paired (registered=false) — skipping Supabase backup.`);
      return;
    }

    // Skip redundant Supabase egress/writes if auth.db is byte-for-byte identical
    const hash = createHash('sha256').update(content).digest('hex');
    if (!force && lastBackupHashes.get(clean) === hash) {
      lastBackupTimes.set(clean, now);
      return;
    }

    lastBackupTimes.set(clean, now);

    const base64 = content.toString('base64');
    const payload = {
      phone_number: clean,
      session_data: base64,
      pairing_code: null,
      status: 'connected',
      updated_at: new Date().toISOString()
    };

    const res = await fetch(`${SB_URL}/rest/v1/whatsapp_auth`, {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify(payload)
    });

    if (res.ok) {
      lastBackupHashes.set(clean, hash);
      console.log(`☁️ Session backed up to Supabase for +${clean}`);
    } else if (res.status === 402 || res.status === 507) {
      console.warn(`⚠️ [Backup] Supabase HTTP ${res.status} for +${clean} — running non-session cleanup (preserving sessions)...`);
      await cleanupNonSessionSupabaseData();
    } else {
      const errTxt = await res.text().catch(() => '');
      console.warn(`⚠️ [Backup] Failed for +${clean} (HTTP ${res.status}): ${errTxt.slice(0, 150)}`);
    }
  } catch (err) {
    console.error(`❌ Error backing up session for +${phone}:`, err.message);
  }
}

function startBackupWatcher() {
  if (backupWatcherStarted) return;
  backupWatcherStarted = true;
  console.log('📡 Starting Multi-Bot Supabase session backup watcher...');

  // Periodic session backup (every 30 minutes, SHA-256 deduplicated) to save Supabase egress/DB quota
  setInterval(() => {
    for (const [phone, info] of workersMap.entries()) {
      if (info.connected) {
        backupSessionForPhone(phone);
      }
    }
  }, 30 * 60 * 1000);

  // Auto-prune non-session tables every 12 hours while preserving whatsapp_auth sessions
  setInterval(() => {
    cleanupNonSessionSupabaseData().catch(() => {});
  }, 12 * 60 * 60 * 1000);
}

let backupWatcherStarted = false;

async function initStats() {
  try {
    const res = await fetch(`${SB_URL}/rest/v1/bot_stats?select=id&limit=1`, {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    const data = await res.json();
    if (!data || data.length === 0) {
      console.log('📊 Stats table is empty, initializing default stats row...');
      const payload = {
        messages_handled: 524,
        total_users: 38,
        visits: 125,
        active_bots: 1,
        ram_usage: '142 MB',
        last_update: new Date().toISOString(),
        top_commands: [
          { "cmd": "play", "count": 48 },
          { "cmd": "apk", "count": 35 },
          { "cmd": "yts", "count": 29 },
          { "cmd": "menu", "count": 52 }
        ]
      };
      
      const insertRes = await fetch(`${SB_URL}/rest/v1/bot_stats`, {
        method: 'POST',
        headers: {
          'apikey': SB_KEY,
          'Authorization': 'Bearer ' + SB_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      if (insertRes.ok) {
        console.log('✅ Default stats row initialized successfully!');
      } else {
        console.error('❌ Failed to initialize default stats row:', await insertRes.text());
      }
    }
  } catch (err) {
    console.error('❌ Error checking/initializing stats:', err.message);
  }
}

const DEFAULT_SEEDED_ADMINS = [
  '212604611677', '212614444009', '212632048566', '212635152392',
  '212645767454', '212673635594', '212675991081', '212701689265',
  '212713813199', '212716153352', '212719342096', '212719955131',
  '212720758848', '212721857037', '212722100884', '212724658373',
  '212750575516', '212754309730', '212772646624', '212775088581',
  '212787812746', '166618994847748', '63068004421871', '244392950517866'
];

async function initGlobalConfigs() {
  try {
    const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_configs?select=key,value`, {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    if (fetchRes.ok) {
      const rows = await fetchRes.json();
      const cfg = {};
      if (Array.isArray(rows)) rows.forEach(r => {
        cfg[r.key] = r.value;
        if (r.key && r.key.startsWith('bot_disabled_commands_')) {
          const p = r.key.replace('bot_disabled_commands_', '');
          if (p) global[`BOT_DISABLED_COMMANDS_${p}`] = (r.value === 'true' || r.value === true);
        }
      });

      try {
        const memRes = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.config_bot_disabled_commands_*&select=jid,history`, {
          headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
        });
        if (memRes.ok) {
          const memRows = await memRes.json();
          if (Array.isArray(memRows)) {
            memRows.forEach(r => {
              const p = r.jid.replace('config_bot_disabled_commands_', '');
              if (p) global[`BOT_DISABLED_COMMANDS_${p}`] = (r.history === 'true' || r.history === true);
            });
          }
        }
      } catch (_) {}

      global.AUTO_READ = cfg.auto_read !== undefined ? (cfg.auto_read === 'true' || cfg.auto_read === true) : true;
      global.AUTO_STATUS_READ = cfg.auto_status_read !== undefined ? (cfg.auto_status_read === 'true' || cfg.auto_status_read === true) : true;
      global.ANTI_CALL = cfg.anti_call !== undefined ? (cfg.anti_call === 'true' || cfg.anti_call === true) : false;
      global.ANTICALL_BLOCK = cfg.anticall_block !== undefined ? (cfg.anticall_block === 'true' || cfg.anticall_block === true) : true;
      for (const [k, v] of Object.entries(cfg)) {
        if (k.startsWith('anticall_block_')) {
          const p = k.replace('anticall_block_', '');
          global[`ANTICALL_BLOCK_${p}`] = (v === 'true' || v === true);
        }
        if (k.startsWith('bot_mode_')) {
          const p = k.replace('bot_mode_', '');
          global[`BOT_MODE_${p}`] = v;
        }
      }
      global.SILENT_MODE = cfg.silent_mode !== undefined ? (cfg.silent_mode === 'true' || cfg.silent_mode === true) : false;
      global.AUTO_ONLINE = cfg.auto_online !== undefined ? (cfg.auto_online === 'true' || cfg.auto_online === true) : true;
      global.AUTO_AI = cfg.auto_ai !== undefined ? (cfg.auto_ai === 'true' || cfg.auto_ai === true) : true;
      global.DEFAULT_USER_LIMIT = cfg.default_user_limit !== undefined ? parseInt(cfg.default_user_limit) : -1;
      global.APK_DAILY_LIMIT = cfg.apk_daily_limit !== undefined ? parseInt(cfg.apk_daily_limit) : 5;
      global.BOT_MODE = cfg.bot_mode || 'private';
      if (cfg.bot_name || cfg.namebot) {
        global.namebot = String(cfg.bot_name || cfg.namebot).trim();
        global.stickauth = global.namebot;
      }
      if (cfg.author) {
        global.author = String(cfg.author).trim();
      }
      if (cfg.source) {
        global.source = String(cfg.source).trim();
        global.channel = String(cfg.source).trim();
      }
      try {
        const parsedOwners = JSON.parse(cfg.bot_owners || '[]');
        global.botOwners = Array.isArray(parsedOwners) ? parsedOwners.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];
      } catch (_) {
        global.botOwners = [];
      }

      // Auto-seed pre-configured bot admins on a fresh Supabase database
      let currentAdmins = [];
      try { currentAdmins = JSON.parse(cfg.bot_admins || '[]'); } catch (_) {}
      if (!Array.isArray(currentAdmins) || currentAdmins.length === 0) {
        try {
          const adminJson = JSON.stringify(DEFAULT_SEEDED_ADMINS);
          await fetch(`${SB_URL}/rest/v1/bot_configs`, {
            method: 'POST',
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify([{ key: 'bot_admins', value: adminJson, updated_at: new Date().toISOString() }])
          });
          await fetch(`${SB_URL}/rest/v1/ai_memory`, {
            method: 'POST',
            headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify([{ jid: 'config_bot_admins', history: adminJson }])
          });
          console.log(`🛡️ Seeded ${DEFAULT_SEEDED_ADMINS.length} bot admins to Supabase.`);
        } catch (_) {}
      }
      
      console.log('⚙️ Initialized global configs from Supabase:', {
        BOT_NAME: global.namebot,
        AUTHOR: global.author,
        AUTO_READ: global.AUTO_READ,
        AUTO_STATUS_READ: global.AUTO_STATUS_READ,
        ANTI_CALL: global.ANTI_CALL,
        SILENT_MODE: global.SILENT_MODE,
        AUTO_ONLINE: global.AUTO_ONLINE,
        AUTO_AI: global.AUTO_AI,
        DEFAULT_USER_LIMIT: global.DEFAULT_USER_LIMIT,
        APK_DAILY_LIMIT: global.APK_DAILY_LIMIT,
        BOT_MODE: global.BOT_MODE
      });
    }
  } catch (err) {
    console.error('❌ Failed to load global configs from Supabase:', err.message);
  }
}

const SERVER_INSTANCE_ID = 'node_' + Math.random().toString(36).substring(2, 9);
const SERVER_HOST_TYPE = process.env.KOYEB_SERVICE_NAME ? 'Koyeb Cloud' : (process.env.HEROKU_APP_NAME ? 'Heroku' : (process.env.RENDER ? 'Render' : 'Local PC / External Server'));

let isMasterInstance = false;

async function forceClaimMasterLock() {
  try {
    isMasterInstance = true;
    const payload = {
      instance_id: SERVER_INSTANCE_ID,
      host_type: SERVER_HOST_TYPE,
      last_ping: Date.now()
    };
    await fetch(`${SB_URL}/rest/v1/ai_memory`, {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify([{ jid: 'config_master_server_lock', history: JSON.stringify(payload) }])
    }).catch(() => {});
  } catch (_) {}
}

async function checkMasterLock() {
  try {
    const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.config_master_server_lock&select=history,updated_at`, {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    const now = Date.now();
    let currentMaster = null;
    let lastPing = 0;

    if (res.ok) {
      const rows = await res.json();
      if (rows && rows[0] && rows[0].history) {
        try {
          const parsed = JSON.parse(rows[0].history);
          currentMaster = parsed.instance_id;
          lastPing = parsed.last_ping || 0;
        } catch (_) {}
      }
    }

    const isStale = (now - lastPing > 90000);

    if (!currentMaster || currentMaster === SERVER_INSTANCE_ID || isStale) {
      await forceClaimMasterLock();
      return true;
    } else {
      isMasterInstance = false;
      return false;
    }
  } catch (_) {
    return true;
  }
}

async function pingServerHeartbeat() {
  try {
    // If an older instance is running, check if a newer deployment has claimed master lock
    const isMaster = await checkMasterLock();
    if (!isMaster && workersMap.size > 0) {
      pingServerHeartbeat._notMasterCount = (pingServerHeartbeat._notMasterCount || 0) + 1;
      if (pingServerHeartbeat._notMasterCount >= 3) {
        console.log('🔄 [Multi-Instance] Newer deployment confirmed x3. Releasing old workers...');
        for (const [, info] of workersMap.entries()) {
          try { info.worker?.terminate(); } catch (_) {}
        }
        workersMap.clear();
        pingServerHeartbeat._notMasterCount = 0;
      } else {
        console.log(`⚠️ [Multi-Instance] Not-master check ${pingServerHeartbeat._notMasterCount}/3 — waiting to confirm...`);
      }
    } else {
      pingServerHeartbeat._notMasterCount = 0;
    }

    const payload = {
      instance_id: SERVER_INSTANCE_ID,
      host_type: SERVER_HOST_TYPE,
      port: PORT,
      is_master: isMasterInstance,
      last_ping: Date.now()
    };
    await fetch(`${SB_URL}/rest/v1/ai_memory`, {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify([{ jid: 'server_node_active', history: JSON.stringify(payload) }])
    });
  } catch (_) {}
}

// ============================================================
// 🛡️ ANTI-CRASH & WATCHDOG GUARDIAN (نظام الحماية من التوقف والتجميد)
// Ensures the bot NEVER stops, NEVER freezes, and auto-recovers:
// 1. Worker Freeze & Deadlock Watchdog (recovers hung workers)
// 2. Offline / Dropped Bot Resurrector (auto-revives any disconnected bot)
// 3. Memory & Cache Auto-Purge (prevents OOM crashes)
// 4. Temporary File Cleaner (cleans ./tmp every 10 min)
// 5. Cloud Self-Ping Keep-Alive (prevents Koyeb/Render idle sleep)
// ============================================================
function startAntiCrashWatchdog() {
  console.log('🛡️ [Watchdog] Initializing 24/7 Anti-Crash & Anti-Freeze Guardian...');

  // ── 1. Worker Freeze & Deadlock Watchdog (Every 30 seconds) ──
  setInterval(() => {
    const now = Date.now();
    for (const [phone, info] of workersMap.entries()) {
      if (!info.worker) continue;

      // Send heartbeat ping to worker thread
      try {
        info.worker.postMessage({ type: 'ping', timestamp: now });
      } catch (_) {}

      // If the worker has recent message activity (last 90s), it is actively handling traffic and NOT frozen!
      const recentActivity = (now - (info.lastActivity || now)) < 90 * 1000;
      if (recentActivity) {
        info.lastHealthyWs = now;
        continue;
      }

      // 1. Thread Event-Loop freeze (no reply to ping for > 4 minutes AND no activity)
      const pongLag = info.lastPong ? (now - info.lastPong) : (now - (info.spawnTime || now));
      const isEventLoopDead = (info.lastPong || (now - (info.spawnTime || now) > 120000)) && (pongLag > 240 * 1000);

      // 2. WhatsApp WebSocket Zombie detection:
      // If the bot was previously connected, but the socket is NOT in OPEN state (readyState !== 1)
      // for more than 2.5 minutes (150s), Baileys has hung in a zombie state and failed to reconnect!
      const isWsZombie = info.connected && info.lastHealthyWs && (now - info.lastHealthyWs > 150 * 1000) && (info.wsReady !== 1);

      if (isEventLoopDead || isWsZombie) {
        const reason = isEventLoopDead 
          ? `Thread event-loop deadlock (pong lag: ${Math.round(pongLag/1000)}s)`
          : `WhatsApp socket zombie / silent drop for ${Math.round((now - info.lastHealthyWs)/1000)}s (wsReady: ${info.wsReady})`;
        console.log(`⚠️ [Watchdog] Bot +${phone} is frozen (${reason}). Terminating worker for clean exit handler restart...`);
        try { info.worker.terminate(); } catch (_) {}
        // Do NOT call startBotWorker here! w.on('exit') will cleanly handle the single restart without race conditions.
      }
    }
  }, 60 * 1000);

  // ── 2. Missing & Dropped Bots Resurrector (Every 5 minutes) — reduced poll frequency to save CPU
  setInterval(async () => {
    try {
      const res = await fetch(
        `${SB_URL}/rest/v1/whatsapp_auth?select=phone_number,status&status=eq.connected&limit=30`,
        { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
      );
      if (!res.ok) return;
      const rows = await res.json();
      if (!Array.isArray(rows)) return;

      for (const r of rows) {
        const cleanP = (r.phone_number || '').toString().replace(/[^0-9]/g, '');
        if (!cleanP || cleanP.length < 10) continue;
        if (stoppedWorkers.has(cleanP)) continue;

        const currentWorker = workersMap.get(cleanP);
        if (!currentWorker || !currentWorker.worker) {
          console.log(`🛡️ [Watchdog] Detected offline / missing connected bot +${cleanP}. Auto-resurrecting...`);
          // Ensure session file exists on disk BEFORE spawning worker!
          const targetDb = getBotDbPath(cleanP);
          if (!existsSync(targetDb)) {
            try {
              const sRes = await fetch(
                `${SB_URL}/rest/v1/whatsapp_auth?phone_number=eq.${encodeURIComponent(r.phone_number)}&select=session_data&limit=1`,
                { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY } }
              );
              const sRows = sRes.ok ? await sRes.json() : [];
              const sB64 = sRows?.[0]?.session_data;
              if (!sB64) continue;
              const buffer = Buffer.from(sB64, 'base64');
              const rawStr = buffer.toString('utf8');
              if (buffer.length > 4096 && (!rawStr.includes('"registered":false') || rawStr.includes('"registered":true'))) {
                mkdirSync(getBotSessionDir(cleanP), { recursive: true });
                writeFileSync(targetDb, buffer);
                console.log(`✅ [Watchdog] Restored session files before resurrecting +${cleanP}`);
              } else {
                continue;
              }
            } catch (_) {}
          }
          startBotWorker(cleanP);
        }
      }
    } catch (_) {}
  }, 5 * 60 * 1000);

  // ── 3. RAM & Disk Watchdog (Every 10 minutes) ──
  setInterval(() => {
    try {
      // Clean old temporary files in ./tmp
      if (existsSync('./tmp')) {
        const files = readdirSync('./tmp');
        const now = Date.now();
        for (const file of files) {
          try {
            const filePath = join('./tmp', file);
            const stats = statSync(filePath);
            // Delete files older than 5 minutes
            if (now - stats.mtimeMs > 5 * 60 * 1000) {
              unlinkSync(filePath);
            }
          } catch (_) {}
        }
      }

      // Proactive RAM check & Garbage Collection across master + workers on 512MB Koyeb
      const mem = process.memoryUsage();
      if ((mem.heapUsed > 75 * 1024 * 1024 || mem.rss > 350 * 1024 * 1024) && typeof global.gc === 'function') {
        global.gc();
      }
      if (mem.rss > 340 * 1024 * 1024) {
        for (const [, info] of workersMap.entries()) {
          try { info.worker?.postMessage({ type: 'run_gc' }); } catch (_) {}
        }
      }
    } catch (_) {}
  }, 3 * 60 * 1000);

  // ── 4. Cloud Self-Ping Keep-Alive (Every 4 minutes) ──
  setInterval(() => {
    try {
      http.get(`http://127.0.0.1:${PORT}/api/stats`, () => {}).on('error', () => {});
    } catch (_) {}
  }, 4 * 60 * 1000);
}

function startServerHeartbeat() {
  pingServerHeartbeat();
  setInterval(pingServerHeartbeat, 120000);
}

async function init() {
  await forceClaimMasterLock();
  startServerHeartbeat();
  await initGlobalConfigs();
  await initStats();
  await loadLeaderboardFromSupabase();
  // Brief delay to allow any older container to gracefully release WhatsApp sockets
  await new Promise(r => setTimeout(r, 4000));
  await restoreAllSessions(); // Always restore and launch all connected sessions from Supabase first!
  startAntiCrashWatchdog();   // Only start watchdog after sessions are safely written to disk!
  startBackupWatcher();
}

init();

