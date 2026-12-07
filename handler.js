import { parentPort } from 'worker_threads';
import { smsg } from './lib/simple.js';
import { format } from 'util';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { unwatchFile, watchFile } from 'fs';
import { getSmartAIReply, isValidReply, cleanAIResponse, buildBotSystemPrompt } from './lib/ai.js';

// Listen for direct messages/broadcasts & config updates requested from Web Dashboard via worker.postMessage (registered ONCE)
if (parentPort && !global.__parentPortListenerAdded) {
	global.__parentPortListenerAdded = true;

	/** Resolves a WhatsApp contact/user's phone, display name, and live profile picture URL. */
	const resolveWaProfile = async (sock, rawJid, timeoutMs = 2500) => {
		let jid = sock.decodeJid ? sock.decodeJid(rawJid) : String(rawJid || '');
		if (jid.endsWith('@lid')) {
			try {
				if (typeof sock.getJid === 'function') {
					const mapped = sock.getJid(jid);
					if (mapped && !mapped.endsWith('@lid')) jid = mapped;
				}
				if (jid.endsWith('@lid') && sock.signalRepository?.lidMapping?.getPNForLID) {
					const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
					if (pn && !pn.endsWith('@lid')) jid = sock.decodeJid ? sock.decodeJid(pn) : pn;
				}
			} catch (_) {}
		}
		const phone = jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
		let name = '';
		try {
			const chatRec = sock.chats?.[jid] || sock.chats?.[rawJid];
			const dbRec = global.db?.data?.users?.[jid] || global.db?.data?.users?.[rawJid];
			name = chatRec?.name || chatRec?.notify || chatRec?.verifiedName || dbRec?.name || '';
			if (!name && typeof sock.getName === 'function') {
				const gn = await Promise.resolve(sock.getName(jid));
				if (gn && gn !== phone && !gn.includes('@')) name = gn;
			}
		} catch (_) {}

		let avatar = '';
		try {
			const ppUrl = await Promise.race([
				sock.profilePictureUrl(jid, 'image'),
				new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))
			]);
			if (ppUrl && typeof ppUrl === 'string' && !ppUrl.includes('24fa902ead26340f3df2c.png')) {
				avatar = ppUrl;
			}
		} catch (_) {}

		return { jid, rawJid, phone: phone || jid.split('@')[0], name: name || '', avatar };
	};

	parentPort.on('message', async (msg) => {
		try {
			if (typeof msg === 'object' && msg) {
				if (msg.type === 'send_msg') {
					let { jid, text, media_base64, media_type, media_filename, ptt } = msg;
					if (jid && jid.includes(':') && jid.includes('@')) {
						jid = jid.split(':')[0] + '@' + jid.split('@')[1];
					}
					const sock = global.conn;
					if (sock && jid) {
						try {
							if (media_base64) {
								const buf = Buffer.from(media_base64, 'base64');
								const mType = (media_type || 'image').toLowerCase();
								let payload = {};
								if (mType.includes('image')) {
									payload = { image: buf, caption: text || '' };
								} else if (mType.includes('video')) {
									payload = { video: buf, caption: text || '' };
								} else if (mType.includes('audio') || ptt) {
									payload = { audio: buf, ptt: !!ptt, mimetype: 'audio/mp4' };
								} else {
									payload = { document: buf, mimetype: media_type || 'application/octet-stream', fileName: media_filename || 'document.pdf', caption: text || '' };
								}
								await sock.sendMessage(jid, payload);
								console.log(`✅ [Dashboard -> WhatsApp] Media (${mType}) delivered to ${jid}`);
							} else if (text) {
								await sock.sendMessage(jid, { text: text });
								console.log(`✅ [Dashboard -> WhatsApp] Message delivered to ${jid}`);
							}
						} catch (sendErr) {
							console.error(`❌ [Dashboard -> WhatsApp] Failed to send to ${jid}:`, sendErr.message);
						}
					} else {
						console.error(`⚠️ [Dashboard -> WhatsApp] Cannot send message: sock=${Boolean(sock)}, jid=${jid}`);
					}
				} else if (msg.type === 'update_configs' && msg.settings) {
					for (const [k, v] of Object.entries(msg.settings)) {
						const boolVal = (v === 'true' || v === true);
						if (k === 'bot_name' || k === 'namebot') {
							const bName = String(v || '').trim();
							if (bName) {
								global.namebot = bName;
								global.stickauth = bName;
							}
						}
						if (k === 'author') {
							const aName = String(v || '').trim();
							if (aName) global.author = aName;
						}
						if (k === 'source') {
							const sLink = String(v || '').trim();
							if (sLink) {
								global.source = sLink;
								global.channel = sLink;
							}
						}
						if (k === 'auto_ai') global.AUTO_AI = boolVal;
						if (k.startsWith('auto_ai_')) global[k.toUpperCase()] = boolVal;
						if (k === 'auto_read') global.AUTO_READ = boolVal;
						if (k === 'auto_status_read') global.AUTO_STATUS_READ = boolVal;
						if (k === 'anti_call') global.ANTI_CALL = boolVal;
						if (k === 'anticall_block' || k === 'anti_call_block') global.ANTICALL_BLOCK = boolVal;
						if (k.startsWith('anticall_block_')) {
							const p = k.replace('anticall_block_', '');
							global[`ANTICALL_BLOCK_${p}`] = boolVal;
						}
						if (k === 'silent_mode') global.SILENT_MODE = boolVal;
						if (k === 'auto_online') global.AUTO_ONLINE = boolVal;
						if (k.startsWith('bot_disabled_commands_')) {
							const p = k.replace('bot_disabled_commands_', '');
							global[`BOT_DISABLED_COMMANDS_${p}`] = boolVal;
						}
						if (k.startsWith('bot_whitelist_commands_')) {
							const p = k.replace('bot_whitelist_commands_', '');
							global[`BOT_WHITELIST_${p}`] = String(v || '').split(',').map(s => s.trim().toLowerCase().replace(/^[.!#/\\]/, '')).filter(Boolean);
						}
					}
					console.log('⚙️ [Worker] Real-time Configs Updated via parentPort:', msg.settings);
				} else if (msg.type === 'set_bot_mode') {
					const workerPhone = (process.env.PAIRING_NUMBER || '').replace(/[^0-9]/g, '');
					if (!msg.phone || msg.phone === workerPhone) {
						if (global.db?.data) {
							if (!global.db.data.settings) global.db.data.settings = {};
							global.db.data.settings.botMode = msg.mode;
							if (msg.phone) global.db.data.settings[`botMode_${msg.phone}`] = msg.mode;
						}
						global.BOT_MODE = msg.mode;
						if (msg.phone) global[`BOT_MODE_${msg.phone}`] = msg.mode;
						console.log(`⚙️ [Worker +${workerPhone}] Bot mode updated to: ${msg.mode}`);
					}
				} else if (msg.type === 'add_bot_admin') {
					if (global.db?.data) {
						if (!global.db.data.settings) global.db.data.settings = {};
						if (!Array.isArray(global.db.data.settings.botAdmins)) global.db.data.settings.botAdmins = [];
						if (!global.db.data.settings.botAdmins.includes(msg.jid)) {
							global.db.data.settings.botAdmins.push(msg.jid);
						}
					}
					console.log(`👑 [Worker] Added bot admin: ${msg.jid}`);
				} else if (msg.type === 'remove_bot_admin') {
					if (global.db?.data?.settings?.botAdmins) {
						const idx = global.db.data.settings.botAdmins.indexOf(msg.jid);
						if (idx !== -1) global.db.data.settings.botAdmins.splice(idx, 1);
					}
					console.log(`👑 [Worker] Removed bot admin: ${msg.jid}`);
				} else if (msg.type === 'add_bot_owner') {
					if (!Array.isArray(global.botOwners)) global.botOwners = [];
					const clean = String(msg.phone || msg.jid || '').replace(/[^0-9]/g, '');
					if (clean && !global.botOwners.includes(clean)) {
						global.botOwners.push(clean);
					}
					console.log(`👑 [Worker] Added bot owner: ${clean}`);
				} else if (msg.type === 'remove_bot_owner') {
					const clean = String(msg.phone || msg.jid || '').replace(/[^0-9]/g, '');
					if (Array.isArray(global.botOwners) && clean) {
						global.botOwners = global.botOwners.filter(o => String(o).replace(/[^0-9]/g, '') !== clean);
					}
					console.log(`👑 [Worker] Removed bot owner: ${clean}`);
				} else if (msg.type === 'update_bot_command_status') {
					const cleanP = String(msg.phone || '').replace(/[^0-9]/g, '');
					if (cleanP) {
						global[`BOT_DISABLED_COMMANDS_${cleanP}`] = !!msg.disabled;
						global[`BOT_WHITELIST_${cleanP}`] = (msg.whitelist || '').split(',').map(s => s.trim().toLowerCase().replace(/^[.!#/\\]/, '')).filter(Boolean);
						console.log(`⚙️ [Worker] Bot +${cleanP} command status updated: disabled=${msg.disabled}, whitelist=${msg.whitelist}`);
					}
				} else if (msg.type === 'update_profile_picture') {
					const sock = global.conn;
					if (sock && msg.imageBase64) {
						const currentPhone = (sock.user?.id || sock.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
						if (msg.phone && msg.phone !== 'all') {
							const cleanTarget = String(msg.phone).replace(/[^0-9]/g, '');
							if (cleanTarget && cleanTarget !== currentPhone) return;
						}
						try {
							const buf = Buffer.from(msg.imageBase64, 'base64');
							const targetJid = sock.user?.id || sock.user?.jid;
							if (targetJid) {
								await sock.updateProfilePicture(targetJid, buf);
								console.log(`📸 [Worker +${currentPhone}] Profile picture updated successfully for ${targetJid}`);
								try {
									if (!fs.existsSync('media/profiles')) fs.mkdirSync('media/profiles', { recursive: true });
									fs.writeFileSync(`media/profiles/pp_${currentPhone}.jpg`, buf);
								} catch (_) {}
							}
						} catch (err) {
							console.error(`❌ [Worker +${currentPhone}] Failed to update profile picture:`, err.message);
						}
					}
				} else if (msg.type === 'fetch_wa_blocklist') {
					const sock = global.conn;
					const currentPhone = (sock?.user?.id || sock?.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
					if (msg.phone && currentPhone && String(msg.phone).replace(/[^0-9]/g, '') !== currentPhone) return;
					try {
						if (!sock || typeof sock.fetchBlocklist !== 'function') {
							throw new Error('WhatsApp socket not connected yet.');
						}
						const rawList = await sock.fetchBlocklist();
						const list = Array.isArray(rawList) ? rawList : [];
						const items = [];
						const maxFetch = list.slice(0, 120);

						for (let i = 0; i < maxFetch.length; i += 8) {
							const batch = await Promise.all(maxFetch.slice(i, i + 8).map(j => resolveWaProfile(sock, j, 3500)));
							items.push(...batch);
						}

						parentPort?.postMessage({
							type: 'wa_blocklist_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: true,
							total: list.length,
							items
						});
					} catch (err) {
						parentPort?.postMessage({
							type: 'wa_blocklist_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: false,
							error: err?.message || String(err)
						});
					}
				} else if (msg.type === 'update_wa_block_status') {
					const sock = global.conn;
					const currentPhone = (sock?.user?.id || sock?.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
					if (msg.phone && currentPhone && String(msg.phone).replace(/[^0-9]/g, '') !== currentPhone) return;
					try {
						if (!sock || typeof sock.updateBlockStatus !== 'function') {
							throw new Error('WhatsApp socket not connected yet.');
						}
						let targetJid = String(msg.targetJid || '').trim();
						if (!targetJid.includes('@')) {
							let digits = targetJid.replace(/[^\d]/g, '');
							if (digits.startsWith('00')) digits = digits.slice(2);
							if (/^0[5-7]\d{8}$/.test(digits)) digits = '212' + digits.slice(1);
							targetJid = digits ? `${digits}@s.whatsapp.net` : '';
						}
						if (!targetJid) throw new Error('Invalid target WhatsApp number/JID.');
						if (targetJid.endsWith('@lid') && sock.signalRepository?.lidMapping?.getPNForLID) {
							try {
								const pn = await sock.signalRepository.lidMapping.getPNForLID(targetJid);
								if (pn && !pn.endsWith('@lid')) targetJid = sock.decodeJid ? sock.decodeJid(pn) : pn;
							} catch (_) {}
						}
						const action = msg.action === 'block' ? 'block' : 'unblock';
						await sock.updateBlockStatus(targetJid, action);
						parentPort?.postMessage({
							type: 'wa_block_update_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: true,
							targetJid,
							action
						});
					} catch (err) {
						parentPort?.postMessage({
							type: 'wa_block_update_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: false,
							error: err?.message || String(err)
						});
					}
				} else if (msg.type === 'fetch_wa_self_profile') {
					const sock = global.conn;
					const currentPhone = (sock?.user?.id || sock?.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
					if (msg.phone && currentPhone && String(msg.phone).replace(/[^0-9]/g, '') !== currentPhone) return;
					try {
						if (!sock || !(sock.user?.id || sock.user?.jid)) {
							throw new Error('WhatsApp socket not connected');
						}
						const selfJid = currentPhone ? `${currentPhone}@s.whatsapp.net` : (sock.user?.id || sock.user?.jid);
						const profile = await resolveWaProfile(sock, selfJid, 3000);
						const liveName = sock.user?.name || sock.user?.verifiedName || profile.name || global.namebot || '';
						parentPort?.postMessage({
							type: 'wa_self_profile_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: true,
							name: liveName,
							avatar: profile.avatar || ''
						});
					} catch (err) {
						parentPort?.postMessage({
							type: 'wa_self_profile_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: false,
							error: err?.message || String(err)
						});
					}
				} else if (msg.type === 'fetch_wa_profiles_batch') {
					const sock = global.conn;
					const currentPhone = (sock?.user?.id || sock?.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
					try {
						if (!sock || !(sock.user?.id || sock.user?.jid)) {
							throw new Error('WhatsApp socket not connected');
						}
						const rawInputs = Array.isArray(msg.targets) ? msg.targets.slice(0, 60) : [];
						const jids = rawInputs.map(t => {
							const s = String(t || '').trim();
							if (!s) return '';
							if (s.includes('@')) return s;
							const clean = s.replace(/[^0-9]/g, '');
							return clean ? `${clean}@s.whatsapp.net` : '';
						}).filter(Boolean);
						const profiles = [];
						for (let i = 0; i < jids.length; i += 8) {
							const batch = await Promise.all(jids.slice(i, i + 8).map(j => resolveWaProfile(sock, j, 2200)));
							profiles.push(...batch);
						}
						parentPort?.postMessage({
							type: 'wa_profiles_batch_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: true,
							profiles
						});
					} catch (err) {
						parentPort?.postMessage({
							type: 'wa_profiles_batch_result',
							requestId: msg.requestId,
							phone: currentPhone,
							ok: false,
							error: err?.message || String(err)
						});
					}
				} else if (msg.type === 'run_gc') {
					if (typeof global.gc === 'function') {
						try { global.gc(); } catch (_) {}
					}
				} else if (msg.type === 'ping') {
					// Heartbeat Watchdog response: reports real authenticated WhatsApp connection state
					if (parentPort) {
						const sock = global.conn;
						const wsReady = sock?.ws?.readyState;
						const isRegistered = Boolean(sock?.authState?.creds?.registered);
						const isConn = !!(sock?.user?.id || sock?.user?.jid) && isRegistered;
						parentPort.postMessage({
							type: 'pong',
							timestamp: Date.now(),
							wsReady: (typeof wsReady === 'number') ? wsReady : (global.__wsConnected ? 1 : 0),
							isConnected: isConn,
							lastActivity: global.__lastMsgReceived || Date.now()
						});
					}
				}
			}
		} catch (err) {
			console.error('❌ [Worker] ParentPort Error:', err.message);
		}
	});
}

// Auto-Online periodic presence heartbeat (keeps WhatsApp status Always Online)
if (!global.__autoOnlineHeartbeatSet) {
	global.__autoOnlineHeartbeatSet = true;
	let _lastOnlineLog = 0;
	setInterval(() => {
		try {
			const isOnline = global.AUTO_ONLINE !== undefined ? global.AUTO_ONLINE : true;
			if (isOnline && global.conn && typeof global.conn.sendPresenceUpdate === 'function') {
				global.conn.sendPresenceUpdate('available').catch(() => {});
				// Log only once every 5 minutes to avoid spam
				const now = Date.now();
				if (now - _lastOnlineLog > 300000) {
					_lastOnlineLog = now;
					const phone = global.conn?.user?.id?.split(':')[0]?.split('@')[0] || (process.env.PAIRING_NUMBER || '').replace(/[^0-9]/g, '');
					if (phone) {
						console.log(`🟢 [Auto-Online] Heartbeat active for +${phone}`);
					}
				}
			}
		} catch (_) {}
	}, 120000);
}

// In-memory cache to de-duplicate double triggers (e.g. template button click + text reply fallback)
const recentMessages = new Map();

const SB_URL = (process.env.SUPABASE_URL || 'https://cycwnsxylxanmwxeuqwj.supabase.co').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SECRET_KEY || ('sb_secret_' + 'kIuxtP8sgRpgxSyg9rUlvg_o14ihoQi');

const _initDisabled = process.env.BOT_DISABLED_COMMANDS === 'true';
const _workerPhone = (process.env.PAIRING_NUMBER || '').replace(/[^0-9]/g, '');
if (_workerPhone && _initDisabled) {
	global[`BOT_DISABLED_COMMANDS_${_workerPhone}`] = true;
}

async function incrementStats(cmd) {
	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		const res = await fetch(`${SB_URL}/rest/v1/bot_stats?select=*&limit=1`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		const data = await res.json();
		if (data && data[0]) {
			const row = data[0];
			const newMsgs = (row.messages_handled || 0) + 1;

			let topCmds = Array.isArray(row.top_commands) ? row.top_commands : [];
			let found = false;
			for (let c of topCmds) {
				if (c.cmd === cmd) {
					c.count = (c.count || 0) + 1;
					found = true;
					break;
				}
			}
			if (!found) {
				topCmds.push({ cmd: cmd, count: 1 });
			}
			topCmds.sort((a, b) => (b.count || 0) - (a.count || 0));
			topCmds = topCmds.slice(0, 10);

			const pController = new AbortController();
			const pTimeoutId = setTimeout(() => pController.abort(), 3000);
			await fetch(`${SB_URL}/rest/v1/bot_stats?id=eq.${row.id}`, {
				method: 'PATCH',
				headers: {
					'apikey': SB_KEY,
					'Authorization': 'Bearer ' + SB_KEY,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					messages_handled: newMsgs,
					top_commands: topCmds,
					last_update: new Date().toISOString()
				}),
				signal: pController.signal
			});
			clearTimeout(pTimeoutId);
		}
	} catch (err) {
		// Non-critical, ignore timeout or fetch errors
	}
}

// In-memory set to avoid hammering Supabase on every message — sync once per session
const registeredUsersCache = new Set();

async function upsertUserToSupabase(jid, name, botPhone) {
	try {
		if (registeredUsersCache.size > 2000) registeredUsersCache.clear();
		// Cache key includes botPhone so same user on different bots is registered separately
		const cacheKey = `${botPhone || ''}:${jid}`;
		if (registeredUsersCache.has(cacheKey)) return;
		registeredUsersCache.add(cacheKey);
		const phone = jid.replace('@s.whatsapp.net', '');
		const cleanBotPhone = (botPhone || '').replace(/[^0-9]/g, '');
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		await fetch(`${SB_URL}/rest/v1/bot_users`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json',
				'Prefer': 'resolution=merge-duplicates'
			},
			body: JSON.stringify({
				phone_number: phone,
				jid: jid,
				name: name || phone,
				bot_phone: cleanBotPhone || null,
				first_seen: new Date().toISOString(),
				last_seen: new Date().toISOString()
			}),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
	} catch (_) {}
}

async function logErrorToSupabase(cmd, errorMsg) {
	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		await fetch(`${SB_URL}/rest/v1/error_logs`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				command: cmd || 'unknown',
				error_message: String(errorMsg || '').substring(0, 500),
				created_at: new Date().toISOString()
			}),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
	} catch (_) {}
}

// ── AI Conversation Memory (Instant In-Memory Cache + Supabase Persistence) ──
const _aiMemoryCache = new Map();

async function getAiMemoryFromSupabase(senderJid) {
	if (_aiMemoryCache.has(senderJid)) {
		return _aiMemoryCache.get(senderJid) || [];
	}
	try {
		const key = 'ai_hist_' + senderJid;
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.${encodeURIComponent(key)}&select=history`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		if (!res.ok) return [];
		const rows = await res.json();
		if (Array.isArray(rows) && rows[0]?.history) {
			const parsed = JSON.parse(rows[0].history);
			_aiMemoryCache.set(senderJid, parsed);
			return parsed;
		}
	} catch (_) {}
	return [];
}

async function saveAiMemoryToSupabase(senderJid, historyArr) {
	try {
		const key = 'ai_hist_' + senderJid;
		const trimmed = historyArr.slice(-14);
		_aiMemoryCache.set(senderJid, trimmed);
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		await fetch(`${SB_URL}/rest/v1/ai_memory`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json',
				'Prefer': 'resolution=merge-duplicates'
			},
			body: JSON.stringify([{ jid: key, history: JSON.stringify(trimmed) }]),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
	} catch (_) {}
}

// ── User Name Memory: Save & Get name per user from Supabase ──────────────────
const _nameCache = new Map(); // in-memory cache so we don't hit Supabase every msg

async function getUserNameFromSupabase(senderJid) {
	if (_nameCache.has(senderJid)) return _nameCache.get(senderJid);
	try {
		const key = 'name_' + senderJid;
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.${encodeURIComponent(key)}&select=history`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		if (!res.ok) return null;
		const rows = await res.json();
		if (Array.isArray(rows) && rows[0]?.history) {
			const name = rows[0].history;
			_nameCache.set(senderJid, name);
			return name;
		}
	} catch (_) {}
	return null;
}

async function saveUserNameToSupabase(senderJid, name) {
	try {
		_nameCache.set(senderJid, name); // update cache immediately
		const key = 'name_' + senderJid;
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		await fetch(`${SB_URL}/rest/v1/ai_memory`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json',
				'Prefer': 'resolution=merge-duplicates'
			},
			body: JSON.stringify([{ jid: key, history: name }]),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
	} catch (_) {}
}

/**
 * Detect if the user is telling the bot their name.
 * Returns the extracted name string or null.
 */
function detectUserName(text) {
	if (!text || text.length > 120) return null;
	const t = text.trim();
	// Patterns: English, French, Arabic, Darija, Arabizi
	const patterns = [
		/(?:my name is|i am|i'm|call me|name's)\s+([a-zA-Z\u00C0-\u024F]{2,30})/i,
		/(?:je m'appelle|je suis|mon nom est|appelle.?moi)\s+([a-zA-Z\u00C0-\u024F]{2,30})/i,
		/(?:اسمي|انا|أنا|اسمك|سميتي|سميتك)\s+([\u0600-\u06FFa-zA-Z]{2,20})/,
		/(?:smiti|smiya|smitk|ismi|ana)\s+([a-zA-Z\u0600-\u06FF]{2,20})/i,
	];
	for (const re of patterns) {
		const m = t.match(re);
		if (m && m[1]) {
			const name = m[1].trim();
			// Ignore common false positives
			if (['bot', 'chatgpt', 'ai', 'you', 'me', 'ok', 'yes', 'no'].includes(name.toLowerCase())) return null;
			return name;
		}
	}
	return null;
}


let lastConfigSync = 0;

// ── One-time startup: push auto_ai=true to Supabase bot_configs so it always starts enabled ──
let __autoAiPushed = false;
async function ensureAutoAiEnabledInSupabase() {
	if (__autoAiPushed) return;
	__autoAiPushed = true;
	try {
		// Upsert auto_ai = true in bot_configs
		await fetch(`${SB_URL}/rest/v1/bot_configs`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json',
				'Prefer': 'resolution=merge-duplicates'
			},
			body: JSON.stringify({ key: 'auto_ai', value: 'true' })
		}).catch(() => {});
		// Also clear any ai_memory config_auto_ai that might set it to false
		await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.config_auto_ai`, {
			method: 'DELETE',
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
		}).catch(() => {});
		console.log('✅ [Config] auto_ai forced to TRUE in Supabase on startup');
	} catch (_) {}
}
// Fire on startup
ensureAutoAiEnabledInSupabase();

async function ensureDefaultBotModeInSupabase() {
	try {
		const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_configs?key=eq.bot_mode&select=key,value`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
		});
		if (fetchRes.ok) {
			const rows = await fetchRes.json();
			const current = rows?.[0]?.value;
			if (!current || current === 'group') {
				await fetch(`${SB_URL}/rest/v1/bot_configs`, {
					method: 'POST',
					headers: {
						'apikey': SB_KEY,
						'Authorization': 'Bearer ' + SB_KEY,
						'Content-Type': 'application/json',
						'Prefer': 'resolution=merge-duplicates'
					},
					body: JSON.stringify({ key: 'bot_mode', value: 'private' })
				}).catch(() => {});
				await fetch(`${SB_URL}/rest/v1/ai_memory`, {
					method: 'POST',
					headers: {
						'apikey': SB_KEY,
						'Authorization': 'Bearer ' + SB_KEY,
						'Content-Type': 'application/json',
						'Prefer': 'resolution=merge-duplicates'
					},
					body: JSON.stringify({ jid: 'config_bot_mode', history: 'private' })
				}).catch(() => {});
				if (global.db?.data?.settings) global.db.data.settings.botMode = 'private';
				global.BOT_MODE = 'private';
				console.log('🔒 [Config] bot_mode set to default PRIVATE (DMs only) in Supabase');
			}
		}
	} catch (_) {}
}
ensureDefaultBotModeInSupabase();

async function syncGlobalConfigsFromSupabase() {
	const now = Date.now();
	if (now - lastConfigSync < 8000) return;
	lastConfigSync = now;
	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 3000);
		const fetchRes = await fetch(`${SB_URL}/rest/v1/bot_configs?select=key,value`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		if (fetchRes.ok) {
			const rows = await fetchRes.json();
			if (Array.isArray(rows)) {
				rows.forEach(r => {
					if (r.key === 'bot_mode') {
						if (global.db?.data) {
							if (!global.db.data.settings) global.db.data.settings = {};
							global.db.data.settings.botMode = r.value;
						}
						global.BOT_MODE = r.value;
					}
					if (r.key && r.key.startsWith('bot_mode_')) {
						const p = r.key.replace('bot_mode_', '');
						if (global.db?.data) {
							if (!global.db.data.settings) global.db.data.settings = {};
							global.db.data.settings[`botMode_${p}`] = r.value;
						}
						global[`BOT_MODE_${p}`] = r.value;
					}
					if (r.key === 'bot_admins') {
						try {
							const admList = JSON.parse(r.value || '[]');
							if (global.db?.data) {
								if (!global.db.data.settings) global.db.data.settings = {};
								global.db.data.settings.botAdmins = admList;
							}
						} catch (_) {}
					}
					if (r.key === 'bot_owners') {
						try {
							const ownerList = JSON.parse(r.value || '[]');
							global.botOwners = Array.isArray(ownerList) ? ownerList.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];
						} catch (_) {}
					}
					if (r.key === 'auto_read') global.AUTO_READ = (r.value === 'true' || r.value === true);
					if (r.key === 'auto_status_read') global.AUTO_STATUS_READ = (r.value === 'true' || r.value === true);
					if (r.key === 'anti_call') global.ANTI_CALL = (r.value === 'true' || r.value === true);
					if (r.key === 'anticall_block') global.ANTICALL_BLOCK = (r.value === 'true' || r.value === true);
					if (r.key.startsWith('anticall_block_')) {
						const p = r.key.replace('anticall_block_', '');
						global[`ANTICALL_BLOCK_${p}`] = (r.value === 'true' || r.value === true);
					}
					if (r.key === 'silent_mode') global.SILENT_MODE = (r.value === 'true' || r.value === true);
					if (r.key === 'auto_online') global.AUTO_ONLINE = (r.value === 'true' || r.value === true);
					if (r.key === 'auto_ai') global.AUTO_AI = (r.value === 'true' || r.value === true);
					if (r.key.startsWith('auto_ai_')) global[r.key.toUpperCase()] = (r.value === 'true' || r.value === true);
					if (r.key.startsWith('bot_disabled_commands_')) {
						const p = r.key.replace('bot_disabled_commands_', '');
						global[`BOT_DISABLED_COMMANDS_${p}`] = (r.value === 'true' || r.value === true);
					}
					if (r.key.startsWith('bot_whitelist_commands_')) {
						const p = r.key.replace('bot_whitelist_commands_', '');
						global[`BOT_WHITELIST_${p}`] = (r.value || '').split(',').map(s => s.trim().toLowerCase().replace(/^[.!#/\\]/, '')).filter(Boolean);
					}
				});
				// ── DEFAULT: If auto_ai not found in Supabase, keep it true ──
				const hasAutoAi = rows.some(r => r.key === 'auto_ai');
				if (!hasAutoAi) global.AUTO_AI = true;
			}
		}

		// Also check ai_memory cloud config backup (jid = 'config_auto_ai' or config_*)
		const c2 = new AbortController();
		const t2 = setTimeout(() => c2.abort(), 3000);
		const fetchRes2 = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=like.config_*&select=jid,history`, {
			headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
			signal: c2.signal
		});
		clearTimeout(t2);
		if (fetchRes2.ok) {
			const rows2 = await fetchRes2.json();
			if (Array.isArray(rows2)) {
				rows2.forEach(r => {
					const k = r.jid.replace('config_', '');
					if (k === 'bot_mode') {
						if (global.db?.data) {
							if (!global.db.data.settings) global.db.data.settings = {};
							global.db.data.settings.botMode = r.history;
						}
						global.BOT_MODE = r.history;
					}
					if (k.startsWith('bot_mode_')) {
						const p = k.replace('bot_mode_', '');
						if (global.db?.data) {
							if (!global.db.data.settings) global.db.data.settings = {};
							global.db.data.settings[`botMode_${p}`] = r.history;
						}
						global[`BOT_MODE_${p}`] = r.history;
					}
					if (k === 'bot_admins') {
						try {
							const admList = JSON.parse(r.history || '[]');
							if (global.db?.data) {
								if (!global.db.data.settings) global.db.data.settings = {};
								global.db.data.settings.botAdmins = admList;
							}
						} catch (_) {}
					}
					if (k === 'bot_owners') {
						try {
							const ownerList = JSON.parse(r.history || '[]');
							global.botOwners = Array.isArray(ownerList) ? ownerList.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')) : [];
						} catch (_) {}
					}
					if (k === 'auto_ai') global.AUTO_AI = (r.history === 'true' || r.history === true);
					if (k.startsWith('auto_ai_')) global[k.toUpperCase()] = (r.history === 'true' || r.history === true);
					if (k === 'auto_read') global.AUTO_READ = (r.history === 'true' || r.history === true);
					if (k === 'auto_status_read') global.AUTO_STATUS_READ = (r.history === 'true' || r.history === true);
					if (k === 'anti_call') global.ANTI_CALL = (r.history === 'true' || r.history === true);
					if (k === 'anticall_block') global.ANTICALL_BLOCK = (r.history === 'true' || r.history === true);
					if (k.startsWith('anticall_block_')) {
						const p = k.replace('anticall_block_', '');
						global[`ANTICALL_BLOCK_${p}`] = (r.history === 'true' || r.history === true);
					}
					if (k === 'silent_mode') global.SILENT_MODE = (r.history === 'true' || r.history === true);
					if (k === 'auto_online') global.AUTO_ONLINE = (r.history === 'true' || r.history === true);
					if (k.startsWith('bot_disabled_commands_')) {
						const p = k.replace('bot_disabled_commands_', '');
						global[`BOT_DISABLED_COMMANDS_${p}`] = (r.history === 'true' || r.history === true);
					}
					if (k.startsWith('bot_whitelist_commands_')) {
						const p = k.replace('bot_whitelist_commands_', '');
						global[`BOT_WHITELIST_${p}`] = (r.history || '').split(',').map(s => s.trim().toLowerCase().replace(/^[.!#/\\]/, '')).filter(Boolean);
					}
				});
			}
		}
		// Always guarantee AUTO_AI = true unless explicitly set to false in Supabase
		if (global.AUTO_AI === undefined) global.AUTO_AI = true;
	} catch (_) {}
}

/**
 * Handle messages upsert
 * @param {import('baileys').BaileysEventMap<unknown>['messages.upsert']} groupsUpdate
 */
export async function handler(chatUpdate) {
	if (!chatUpdate) return;
	const conn = this;
	global.conn = this;
	this.pushMessage(chatUpdate.messages).catch(console.error);
	let m = chatUpdate.messages[chatUpdate.messages.length - 1];
	if (!m) return;

	// ── Guard: Skip offline / historical messages delivered upon reconnect ──
	if (chatUpdate.type === 'append') return;

	const rawTs = m.messageTimestamp;
	const msgTs = typeof rawTs === 'object' && rawTs !== null
		? (rawTs.low || Number(rawTs))
		: Number(rawTs || 0);

	if (msgTs > 0) {
		const ageSeconds = Math.floor(Date.now() / 1000) - msgTs;
		// If message is older than 2 minutes (120s), it was sent while bot was offline/disconnected — skip to avoid replay spam
		if (ageSeconds > 120) {
			return;
		}
	}

	// Ensure this.user is populated even before connectionUpdate event
	if (!this.user || (!this.user.id && !this.user.jid)) {
		this.user = this.authState?.creds?.me || {
			id: (process.env.PAIRING_NUMBER || '212619416368') + '@s.whatsapp.net',
			jid: (process.env.PAIRING_NUMBER || '212619416368') + '@s.whatsapp.net'
		};
	}

	// ── Auto Status Read (مشاهدة الستوري تلقائياً) ──
	if (m.key?.remoteJid === 'status@broadcast' || m.chat === 'status@broadcast') {
		const isAutoStatusOn = global.AUTO_STATUS_READ !== undefined ? global.AUTO_STATUS_READ : true;
		if (isAutoStatusOn) {
			await this.readMessages([m.key]).catch(() => {});
			console.log(`👁️ [Auto-Status] Viewed status story from ${m.key?.participant || m.sender}`);
		}
		return;
	}

	// ── Guard: skip CIPHERTEXT / undecryptable messages (arrive after reconnect) ──
	const mtype = Object.keys(m.message || {})[0] || '';
	if (!mtype) return;
	if (mtype === 'senderKeyDistributionMessage' || mtype === 'protocolMessage') return;
	if (mtype === 'ciphertextMessage') return;
	if (m.message?.messageStubType) return; // server-generated stubs (e-2-e, group updates etc.)

	if (global.db.data == null) await global.loadDatabase();
	await syncGlobalConfigsFromSupabase().catch(() => {});
	try {
		m = smsg(this, m) || m;
		if (!m) return;

		// ── Guarantee interactive button ID / text extraction ──
		if (!m.text) {
			const nativeFlow = m.message?.interactiveResponseMessage?.nativeFlowResponseMessage
				|| m.msg?.nativeFlowResponseMessage
				|| m.message?.templateButtonReplyMessage
				|| m.msg?.templateButtonReplyMessage;
			if (nativeFlow?.paramsJson) {
				try {
					const parsed = JSON.parse(nativeFlow.paramsJson);
					m.text = parsed.id || parsed.selected_id || parsed.rowId || '';
				} catch (_) {}
			} else if (nativeFlow?.selectedId) {
				m.text = nativeFlow.selectedId;
			}
			if (!m.text) {
				m.text = m.message?.buttonsResponseMessage?.selectedButtonId
					|| m.message?.listResponseMessage?.singleSelectReply?.selectedRowId
					|| m.message?.templateButtonReplyMessage?.selectedId
					|| '';
			}
		}

		const isNoiseMsg = m.chat?.endsWith('@newsletter') || m.mtype === 'reactionMessage' || (m.isGroup && (!m.text || !/^[.!#/\\]/.test(m.text.trim())));
		if (!isNoiseMsg) {
			console.log(`📩 [Handler Msg] From: ${m.sender} | Chat: ${m.chat} | Text: "${(m.text || '').slice(0, 120)}"`);
		}

		// Keep bot presence online on message activity (throttled to once per 45s to save CPU/WebSocket)
		const isAutoOnline = global.AUTO_ONLINE !== undefined ? global.AUTO_ONLINE : true;
		global.conn = this;
		const _nowPresence = Date.now();
		if (isAutoOnline && typeof this.sendPresenceUpdate === 'function' && (_nowPresence - (global.__lastPresenceSent || 0) > 45000)) {
			global.__lastPresenceSent = _nowPresence;
			this.sendPresenceUpdate('available').catch(() => {});
		}

		// Auto Read incoming message (skip newsletter/reactions to reduce socket/CPU churn)
		const isAutoRead = global.AUTO_READ !== undefined ? global.AUTO_READ : true;
		if (isAutoRead && m?.key && !m.chat?.endsWith('@newsletter') && m.mtype !== 'reactionMessage' && typeof this.readMessages === 'function') {
			this.readMessages([m.key]).catch(() => {});
		}

		// De-duplicate fast identical commands within 800ms window (skip for Baileys buttons)
		if (m.text && m.text.startsWith('.') && !m.isBaileys) {
			const msgKey = `${m.chat}_${m.sender}_${m.text.trim()}`;
			const now = Date.now();
			if (recentMessages.has(msgKey)) {
				const lastTime = recentMessages.get(msgKey);
				if (now - lastTime < 800) {
					console.log(`[Handler] Ignored fast duplicate command: "${m.text.trim()}"`);
					return;
				}
			}
			recentMessages.set(msgKey, now);
			// Keep cache size small
			if (recentMessages.size > 200) {
				for (const [k, t] of recentMessages.entries()) {
					if (now - t > 10000) recentMessages.delete(k);
				}
			}
		}

		m.exp = 0;
		m.limit = false;

		if (m.sender.endsWith('@broadcast') || m.sender.endsWith('@newsletter')) return;
		await (await import(`./lib/database.js?v=${Date.now()}`)).default(m, this);

		// Register user to Supabase with bot_phone isolation (fire-and-forget, non-blocking)
		if (m.sender.endsWith('@s.whatsapp.net') && !m.fromMe) {
			const _botJid = global.conn?.user?.id || global.conn?.user?.jid || '';
			const _botPhone = _botJid.split(':')[0].replace(/[^0-9]/g, '');
			upsertUserToSupabase(m.sender, m.name || m.pushName || '', _botPhone).catch(() => {});
		}

		if (typeof m.text !== 'string') m.text = '';

		const _botId = global.conn?.user?.id || global.conn?.user?.jid || '';
		const _dynamicOwners = (global.botOwners || []).map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, ''));
		const _staticOwners = (global.owner || []).map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, ''));
		const _allOwners = [...new Set([..._staticOwners, ..._dynamicOwners])];
		const isROwner = [conn.decodeJid(_botId).replace(/[^0-9]/g, ''), ..._allOwners].map((v) => v + '@s.whatsapp.net').includes(m.sender);
		const isOwner = isROwner || m.fromMe;
		const isPrems = isROwner || db.data.users[m.sender]?.premiumTime > 0;

		// Allow bot to work for everyone in private chats and groups
		// if (global.db.data.settings[this.user.jid].gconly && !m.isGroup && !isOwner && !isPrems) return;
		// if (!global.db.data.settings[this.user.jid].public && !isOwner && !m.fromMe) return;

		// Only skip messages that the bot itself sent (fromMe = true) AND are Baileys-generated
		// Do NOT skip messages from real users — modern WA IDs may not match old device regex
		if (m.isBaileys && m.fromMe) return;
		m.exp += Math.ceil(Math.random() * 10);

		let usedPrefix = '';
		let command = '';
		let _user = global.db.data && global.db.data.users && global.db.data.users[m.sender];
		
		// ── Sync user language preference from Supabase if not in RAM cache ──
		if (_user && !_user.hasSelectedLang && !registeredUsersCache.has('lang_' + m.sender)) {
			registeredUsersCache.add('lang_' + m.sender);
			try {
				const controller = new AbortController();
				const timeoutId = setTimeout(() => controller.abort(), 2500);
				const res = await fetch(`${SB_URL}/rest/v1/ai_memory?jid=eq.lang_${m.sender}&select=history`, {
					headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
					signal: controller.signal
				});
				clearTimeout(timeoutId);
				const data = await res.json();
				if (data && data[0] && data[0].history) {
					const parsed = JSON.parse(data[0].history);
					if (parsed && parsed.hasSelectedLang) {
						_user.language = parsed.language || 'darija';
						_user.hasSelectedLang = true;
					}
				}
			} catch (_) {}
		}

		// ── Language default: ensure user language is set (defaults to darija) ──
		if (_user) {
			if (!_user.language) _user.language = 'darija';
			_user.hasSelectedLang = true;
		}

		// ── Ban Gate: check if user is banned ──
		if (_user && _user.banned && !isOwner) {
			console.log(`[Handler] Ignored command from banned user: ${m.sender}`);
			if (m.text && m.text.startsWith('.')) {
				await this.reply(m.chat, `⛔ عفواً @${m.sender.split('@')[0]}، حسابك محظور من استخدام البوت!\nتواصل مع المالك لفك الحظر.`, m, { mentions: [m.sender] }).catch(() => {});
			}
			return;
		}

		// Language gate DISABLED: bot replies to ALL users without requiring lang selection
		// (Language defaults to darija, user can change with .lang command anytime)


		const _cleanPhoneNum = (j) => String(j || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
		const _senderPhone = _cleanPhoneNum(m.sender);
		const _botPhone = _cleanPhoneNum(this.user?.jid || this.user?.id);

		let groupMetadata = (m.isGroup ? (conn.chats[m.chat] || {}).metadata || (await this.groupMetadata(m.chat).catch((_) => null)) : {}) || {};
		let participants = (m.isGroup ? groupMetadata.participants : []) || [];

		let user = (m.isGroup ? participants.find((u) => {
			const uNum = _cleanPhoneNum(u.id || u.jid);
			return (uNum && uNum === _senderPhone) || (u.id === m.sender);
		}) : {}) || {};

		let bot = (m.isGroup ? participants.find((u) => {
			const uNum = _cleanPhoneNum(u.id || u.jid);
			return (uNum && uNum === _botPhone) || (u.id === this.user?.jid);
		}) : {}) || {};

		let isRAdmin = user?.admin == 'superadmin' || false;
		let isAdmin = isRAdmin || user?.admin == 'admin' || false; // Is User Admin?
		let isBotAdmin = bot?.admin || false; // Are you Admin?

		// ─── Auto-Refresh Group Metadata on Cache Miss ───
		// If cached metadata indicates not admin, refresh from WhatsApp directly to catch recent promotions
		if (m.isGroup && (!isAdmin || !isBotAdmin)) {
			try {
				const freshMeta = await this.groupMetadata(m.chat).catch(() => null);
				if (freshMeta?.participants) {
					groupMetadata = freshMeta;
					participants = freshMeta.participants;
					if (conn.chats[m.chat]) conn.chats[m.chat].metadata = freshMeta;

					user = participants.find((u) => {
						const uNum = _cleanPhoneNum(u.id || u.jid);
						return (uNum && uNum === _senderPhone) || (u.id === m.sender);
					}) || {};

					bot = participants.find((u) => {
						const uNum = _cleanPhoneNum(u.id || u.jid);
						return (uNum && uNum === _botPhone) || (u.id === this.user?.jid);
					}) || {};

					isRAdmin = user?.admin == 'superadmin' || false;
					isAdmin = isRAdmin || user?.admin == 'admin' || false;
					isBotAdmin = bot?.admin || false;
				}
			} catch (_) {}
		}

		// ─── Global & Per-Bot Mode Enforcement (public | private | group | admin) ───
		const _settings = global.db?.data?.settings || {};
		const _currentBotPhone = (this.user?.id || this.user?.jid || process.env.PAIRING_NUMBER || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
		const _botMode = (_currentBotPhone && _settings[`botMode_${_currentBotPhone}`]) || 
		                 (_currentBotPhone && global[`BOT_MODE_${_currentBotPhone}`]) || 
		                 _settings.botMode || global.BOT_MODE || 'private';
		const _botAdmins = Array.isArray(_settings.botAdmins) ? _settings.botAdmins : [];
		const _matchPhone = (a, b) => {
			if (!a || !b) return false;
			const na = String(a).replace(/[^0-9]/g, '');
			const nb = String(b).replace(/[^0-9]/g, '');
			if (!na || !nb) return false;
			if (na === nb) return true;
			if (na.length >= 9 && nb.length >= 9 && na.slice(-9) === nb.slice(-9)) return true;
			return false;
		};

		const _senderNum = _cleanPhoneNum(m.sender);
		let _resolvedPhone = _senderNum;
		if (m.sender && m.sender.endsWith('@lid')) {
			try {
				let pn = null;
				if (this.signalRepository?.lidMapping?.getPNForLID) {
					pn = await this.signalRepository.lidMapping.getPNForLID(m.sender);
				}
				if ((!pn || pn.endsWith('@lid')) && typeof this.getJid === 'function') {
					const mapped = this.getJid(m.sender);
					if (mapped && !mapped.endsWith('@lid')) pn = mapped;
				}
				if ((!pn || pn.endsWith('@lid')) && this.chats) {
					for (const chat of Object.values(this.chats)) {
						const p = chat?.metadata?.participants?.find(p => p.lid === m.sender || p.id === m.sender);
						if (p) {
							const phone = p.phoneNumber || p.jid || p.id;
							if (phone && !phone.endsWith('@lid')) {
								pn = phone;
								break;
							}
						}
					}
				}
				if (pn && !pn.endsWith('@lid')) _resolvedPhone = _cleanPhoneNum(pn);
			} catch (_) {}
		}

		const _isOwnerUser = isOwner || isROwner || _allOwners.some(o => {
			const cleanO = _cleanPhoneNum(o);
			return o === m.sender || o === m.chat || cleanO === _senderNum || (_resolvedPhone && cleanO === _resolvedPhone) || _matchPhone(o, _senderNum) || _matchPhone(o, _resolvedPhone);
		});
		let _isBotAdminUser = _botAdmins.some(a => {
			const cleanA = _cleanPhoneNum(a);
			return a === m.sender || a === m.chat || cleanA === _senderNum || (_resolvedPhone && cleanA === _resolvedPhone) || _matchPhone(a, _senderNum) || _matchPhone(a, _resolvedPhone);
		});

		// Reverse LID check: for any admin phone number, check if Baileys maps it to this sender's LID
		if (!_isBotAdminUser && m.sender && m.sender.endsWith('@lid') && this.signalRepository?.lidMapping?.getLIDForPN) {
			for (const adm of _botAdmins) {
				try {
					const cleanA = _cleanPhoneNum(adm);
					if (cleanA) {
						const lid = await this.signalRepository.lidMapping.getLIDForPN(cleanA + '@s.whatsapp.net');
						if (lid && (_cleanPhoneNum(lid) === _senderNum || lid === m.sender)) {
							_isBotAdminUser = true;
							break;
						}
					}
				} catch (_) {}
			}
		}

		// Owners and Bot Admins are always recognized as admins everywhere
		if (_isOwnerUser || _isBotAdminUser) {
			isAdmin = true;
			if (global.__modeNotifyCache && m.chat) global.__modeNotifyCache.delete(m.chat);
		}

		m.isAdmin = isAdmin;
		m.isBotAdmin = isBotAdmin;
		m.isOwner = _isOwnerUser;

		// ─── Per-Bot Deactivation / Standby Mode Enforcement ───
		const _isBotCommandsDisabled = _currentBotPhone && (global[`BOT_DISABLED_COMMANDS_${_currentBotPhone}`] === true);

		if (_isBotCommandsDisabled && !_isOwnerUser && !m.fromMe) {
			const _botWhitelist = global[`BOT_WHITELIST_${_currentBotPhone}`] || [];
			// Extract command name (e.g. ".ping" -> "ping", "#menu" -> "menu")
			const _rawCmdMatch = (m.text || '').trim().match(/^[.!#/\\]?([a-zA-Z0-9_\u0600-\u06FF]+)/);
			const _rawCmd = _rawCmdMatch ? _rawCmdMatch[1].toLowerCase() : '';
			const _isAllowedCmd = _rawCmd && _botWhitelist.includes(_rawCmd);

			if (!_isAllowedCmd) {
				// Standby Mode:
				// 1. Message already marked as read ("Vu" / Blue tick) at line 443.
				// 2. Incoming voice & video calls rejected automatically by callUpdate (Anti-Call).
				// 3. Unwhitelisted commands and AI chat are silently ignored (bot stays quiet in standby).
				return;
			}
		}

		const _isDevCmd = m.text && /^[.!#/\\]?(msgtodev|mstodev|contactdev|msgdev|contact|owner|مطور|رسالة_للمطور)(\s|$)/i.test(m.text.trim());

		if (!_isOwnerUser && !_isBotAdminUser && !m.fromMe && !_isDevCmd) {
			let blockedReason = null;

			if ((_botMode === 'admin' || _botMode === 'self' || _botMode === 'owner' || _botMode === 'vu') && !_isBotAdminUser) {
				blockedReason = 'admin';
			} else if ((_botMode === 'private' || _botMode === 'pm') && m.isGroup) {
				blockedReason = 'private';
			} else if ((_botMode === 'group' || _botMode === 'gc') && !m.isGroup) {
				blockedReason = 'group';
			}

			if (blockedReason) {
				// Only send notice in private DM if user actually typed a command
				const isCommandAttempt = m.isCommand || (m.text && /^[.!#/\\]/.test(m.text.trim()));
				if (!m.isGroup && m.text) {
					const now = Date.now();
					global.__modeNotifyCache = global.__modeNotifyCache || new Map();
					const lastNotified = global.__modeNotifyCache.get(m.chat) || 0;

					if (now - lastNotified > 600000) { // 10 minutes cooldown
						global.__modeNotifyCache.set(m.chat, now);

						const ownerNum = '212624855939';
						const igLink = 'https://instagram.com/hamza_amirni_01';
						const channelLink = 'https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p';
						const uLang = _user?.language || 'darija';
						const t = (en, ar, da) => uLang === 'english' ? en : uLang === 'arabic' ? ar : da;

						let modeNotice = '';
						if (blockedReason === 'admin') {
							modeNotice = t(
								`🛡️ *Bot is in ADMIN MODE*\n━━━━━━━━━━━━━━━━━━━━━\nSorry, the bot is currently in *Admin Mode* and only works for the owner.\n\n📩 *Contact Developer Directly:*\nSend your message using:\n← *.msgtodev* your message here\n\n📢 *Join our WhatsApp Channel to stay updated:*\n🔗 ${channelLink}\n\n📸 *Follow on Instagram:*\n👉 ${igLink}\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`,

								`🛡️ *البوت في وضع المشرفين (Admin Mode)*\n━━━━━━━━━━━━━━━━━━━━━\nعذراً! البوت حالياً في وضع المشرفين فقط.\n\n📩 *للتواصل المباشر مع المطور (حمزة اعمرني):*\nأرسل رسالتك مباشرة عبر الأمر:\n← *.msgtodev* رسالتك هنا\n\n📢 *انضم لقناتنا على واتساب لتعرف آخر الأخبار:*\n🔗 ${channelLink}\n\n📸 *تابعنا على إنستغرام:*\n👉 ${igLink}\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`,

								`🛡️ *البوت فـ وضع الأدمينات (Admin Mode)*\n━━━━━━━━━━━━━━━━━━━━━\nسمح لينا! البوت دابا خدام غير للأدمينات ديالو.\n\n📩 *تقدر تواصل معايا مباشرة من هنا:*\nصيفط رسالتك بهاد الأمر:\n← *.msgtodev* كتب رسالتك هنا\n\n📢 *دخل الشانيل ديالنا فـ واتساب باش تعرف شنو الوضع:*\n🔗 ${channelLink}\n\n📸 *فولوو علينا فـ انستغرام:*\n👉 ${igLink}\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`
							);
						} else {
							modeNotice = t(
								`🔒 *Bot is currently restricted!*\n━━━━━━━━━━━━━━━━━━━━━\n👑 *Contact Owner (Hamza Amirni):*\n💬 *WhatsApp:* https://wa.me/${ownerNum}\n📸 *Instagram:* ${igLink}\n\n✉️ *Or send a direct message using:*\n← *.msgtodev* your message here\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza*`,

								`🔒 *البوت محظور مؤقتاً بهذه المحادثة!*\n━━━━━━━━━━━━━━━━━━━━━\n👑 *للتواصل مع المالك (Hamza Amirni):*\n💬 *واتساب:* https://wa.me/${ownerNum}\n📸 *إنستغرام:* ${igLink}\n\n✉️ *أو أرسل رسالة مباشرة عبر:* \n← *.msgtodev* رسالتك هنا\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza*`,

								`🔒 *البوت محدود دابا فهاد المحادثة!*\n━━━━━━━━━━━━━━━━━━━━━\n👑 *لتواصل مع الأونر (Hamza Amirni):*\n💬 *WhatsApp:* https://wa.me/${ownerNum}\n📸 *Instagram:* ${igLink}\n\n✉️ *ولا صيفط ليه ميساج مباشرة بأمر:*\n← *.msgtodev* كتب الرسالة ديالك هنا\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza*`
							);
						}

						const buttons = [
							{
								name: 'cta_url',
								buttonParamsJson: JSON.stringify({
									display_text: t('📢 WhatsApp Channel', '📢 قناة واتساب', '📢 شانيل واتساب'),
									url: channelLink,
									merchant_url: channelLink
								})
							},
							{
								name: 'cta_url',
								buttonParamsJson: JSON.stringify({
									display_text: t('📸 Instagram', '📸 انستغرام', '📸 انستغرام'),
									url: igLink,
									merchant_url: igLink
								})
							}
						];

						try {
							await this.sendButton(
								m.chat,
								{
									text: modeNotice,
									footer: 'bot amirni hamza • حمزة اعمرني',
									buttons: buttons
								},
								{ quoted: m }
							);
						} catch (_) {
							await this.sendMessage(m.chat, {
								text: modeNotice,
								mentions: [ownerNum + '@s.whatsapp.net']
							}, { quoted: m });
						}
					}
				}

				return; // Block non-bot-admins when in restricted mode
			}
		}

		const ___dirname = path.join(path.dirname(fileURLToPath(import.meta.url)), './plugins');
		for (let name in global.plugins) {
			let plugin = global.plugins[name];
			if (!plugin) continue;
			if (plugin.disabled) continue;
			const __filename = path.join(___dirname, name);
			if (typeof plugin.all === 'function') {
				try {
					await plugin.all.call(this, m, {
						chatUpdate,
						__dirname: ___dirname,
						__filename,
					});
				} catch (e) {
					// if (typeof e === 'string') continue
					console.error(e);
					logErrorToSupabase('all:' + name, e?.message || format(e)).catch(() => {});
					for (let [jid] of global.owner.filter(([number, _, isDeveloper]) => isDeveloper && number)) {
						let data = (await conn.onWhatsApp(jid))[0] || {};
						if (data.exists) m.reply(`*Plugin:* ${name}\n*Sender:* ${m.sender}\n*Chat:* ${m.chat}\n*Command:* ${m.text}\n\n\`\`\`${format(e)}\`\`\``.trim(), data.jid);
					}
				}
			}
			if (plugin.tags && plugin.tags.includes('admin')) {
				// global.dfail('restrict', m, this)
				continue;
			}
			if ((global.opts?.['mode'] || global.opts?.['self']) && !m.isOwner && !m.fromMe) return;
			const str2Regex = (str) => str.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
			let _prefix = plugin.customPrefix ? plugin.customPrefix : conn.prefix ? conn.prefix : global.prefix;
			let match = (
				_prefix instanceof RegExp // RegExp Mode?
					? [[_prefix.exec(m.text), _prefix]]
					: Array.isArray(_prefix) // Array?
						? _prefix.map((p) => {
								let re =
									p instanceof RegExp // RegExp in Array?
										? p
										: new RegExp(str2Regex(p));
								return [re.exec(m.text), re];
							})
						: typeof _prefix === 'string' // String?
							? [[new RegExp(str2Regex(_prefix)).exec(m.text), new RegExp(str2Regex(_prefix))]]
							: [[[], new RegExp()]]
			).find((p) => p[1]);
			if (typeof plugin.before === 'function') {
				if (
					await plugin.before.call(this, m, {
						match,
						conn: this,
						participants,
						groupMetadata,
						user,
						bot,
						isROwner,
						isOwner,
						isRAdmin,
						isAdmin,
						isBotAdmin,
						isPrems,
						chatUpdate,
						__dirname: ___dirname,
						__filename,
					})
				)
					continue;
			}
			if (typeof plugin !== 'function') continue;
			if ((usedPrefix = (match[0] || '')[0])) {
				let noPrefix = m.text.replace(usedPrefix, '');
				let args;
				[command, ...args] = noPrefix.trim().split` `.filter((v) => v);
				args = args || [];
				let _args = noPrefix.trim().split` `.slice(1);
				let text = _args.join` `;
				command = (command || '').toLowerCase();
				let fail = plugin.fail || global.dfail; // When failed
				let isAccept =
					plugin.command instanceof RegExp // RegExp Mode?
						? plugin.command.test(command)
						: Array.isArray(plugin.command) // Array?
							? plugin.command.some((cmd) =>
									cmd instanceof RegExp // RegExp in Array?
										? cmd.test(command)
										: cmd === command
								)
							: typeof plugin.command === 'string' // String?
								? plugin.command === command
								: false;

				if (!isAccept) continue;
				m.plugin = name;
				if (!isOwner && (m.chat in global.db.data.chats || m.sender in global.db.data.users)) {
					let chat = global.db.data.chats[m.chat];
					if (name != 'tools-delete.js' && chat?.isBanned) return; // Except this
				}
				if (plugin.rowner && plugin.owner && !(isROwner || isOwner)) {
					// Both Owner
					fail('owner', m, this);
					continue;
				}
				if (plugin.rowner && !isROwner) {
					// Real Owner
					fail('rowner', m, this);
					continue;
				}
				if (plugin.owner && !isOwner) {
					// Number Owner
					fail('owner', m, this);
					continue;
				}
				if (plugin.premium && !isPrems) {
					// Premium
					fail('premium', m, this);
					continue;
				}
				if (plugin.group && !m.isGroup) {
					// Group Only
					fail('group', m, this);
					continue;
				} else if (plugin.botAdmin && !isBotAdmin) {
					// Bot Admin check (with fresh lookup on failure)
					if (m.isGroup) {
						try {
							const freshMeta = await this.groupMetadata(m.chat).catch(() => null);
							if (freshMeta?.participants) {
								const _b = freshMeta.participants.find((u) => {
									const uNum = _cleanPhoneNum(u.id || u.jid);
									return (uNum && uNum === _botPhone) || (u.id === this.user?.jid);
								});
								if (_b?.admin) isBotAdmin = true;
							}
						} catch (_) {}
					}
					if (!isBotAdmin) {
						fail('botAdmin', m, this);
						continue;
					}
				} else if (plugin.admin && !isAdmin) {
					// User Admin check (with fresh lookup on failure)
					if (m.isGroup) {
						try {
							const freshMeta = await this.groupMetadata(m.chat).catch(() => null);
							if (freshMeta?.participants) {
								const _u = freshMeta.participants.find((u) => {
									const uNum = _cleanPhoneNum(u.id || u.jid);
									return (uNum && uNum === _senderPhone) || (u.id === m.sender);
								});
								if (_u?.admin === 'admin' || _u?.admin === 'superadmin') {
									isAdmin = true;
								}
							}
						} catch (_) {}
					}
					if (!isAdmin) {
						fail('admin', m, this);
						continue;
					}
				}
				if (plugin.private && m.isGroup) {
					// Private Chat Only
					fail('private', m, this);
					continue;
				}
				if (plugin.register == true && _user?.registered == false) {
					// Butuh daftar?
					fail('unreg', m, this);
					continue;
				}
				m.isCommand = true;
				let xp = 'exp' in plugin ? parseInt(plugin.exp) : 17; // XP Earning per command
				if (xp > 200)
					m.reply('Ngecit -_-'); // Hehehe
				else m.exp += xp;
				const globalDefaultLimit = (global.DEFAULT_USER_LIMIT !== undefined && !isNaN(global.DEFAULT_USER_LIMIT)) ? parseInt(global.DEFAULT_USER_LIMIT) : -1;
				const isGlobalUnlimited = globalDefaultLimit === -1 || globalDefaultLimit >= 100;
				const userLimit = _user?.limit !== undefined ? _user.limit : globalDefaultLimit;
				const isAdminUser = isAdmin || isRAdmin || isBotAdmin || _isBotAdminUser || _isOwnerUser || isOwner || isROwner || isPrems;
				const isUserUnlimited = isAdminUser || userLimit === -1 || userLimit >= 999999 || isGlobalUnlimited;

				if (!isPrems && !isUserUnlimited && plugin.limit && userLimit < plugin.limit * 1) {
					this.reply(m.chat, `[❗] Your limit has run out!`, m);
					continue; // Limit habis
				}
				const userLevel = _user?.level || 1;
				if (plugin.level > userLevel) {
					this.reply(m.chat, `[💬] Level required ${plugin.level} to use this command\n*Your level:* ${userLevel} 📊`, m);
					continue; // If the level has not been reached
				}
				let extra = {
					match,
					usedPrefix,
					noPrefix,
					_args,
					args,
					command,
					text,
					conn: this,
					participants,
					groupMetadata,
					user,
					bot,
					isROwner,
					isOwner,
					isRAdmin,
					isAdmin,
					isBotAdmin,
					isPrems,
					chatUpdate,
					__dirname: ___dirname,
					__filename,
				};
				// Anti-Freeze Shield: Maximum 60 seconds execution time per command
				const CMD_TIMEOUT_MS = 60000;
				let _cmdTimeoutHandle = null;
				const _timeoutPromise = new Promise((_, reject) => {
					_cmdTimeoutHandle = setTimeout(() => {
						const err = new Error('COMMAND_TIMEOUT');
						err.userTimeout = true;
						reject(err);
					}, CMD_TIMEOUT_MS);
				});

				try {
					await Promise.race([
						plugin.call(this, m, extra),
						_timeoutPromise
					]);
					if (_cmdTimeoutHandle) clearTimeout(_cmdTimeoutHandle);
					incrementStats(command).catch(() => {});
					try {
						const _uPhone = String(m.sender || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
						if (parentPort && _uPhone) {
							parentPort.postMessage({ type: 'track_user_usage', phone: _uPhone, name: m.pushName || _uPhone, botPhone: _botPhone || '' });
						}
					} catch (_) {}
					if (!isPrems && !isUserUnlimited) m.limit = m.limit || plugin.limit || false;
				} catch (e) {
					if (_cmdTimeoutHandle) clearTimeout(_cmdTimeoutHandle);
					// Error occured
					m.error = e;

					// If plugin threw a plain string (usage instruction or friendly validation message)
					if (typeof e === 'string') {
						m.reply(e).catch(() => {});
						return;
					}

					if (e?.message !== 'COMMAND_TIMEOUT') {
						console.error(e);
						logErrorToSupabase(command || m.plugin, e?.message || format(e)).catch(() => {});
					}
					if (e) {
						let errText = format(e);
						if (e.name && e?.message !== 'COMMAND_TIMEOUT') {
							for (let [jid] of global.owner.filter(([number, _, isDeveloper]) => isDeveloper && number)) {
								try {
									let data = (await conn.onWhatsApp(jid))[0] || {};
									if (data.exists) {
										conn.sendMessage(
											data.jid,
											{ text: `*🗂️ Plugin:* ${m.plugin}\n*👤 Sender:* ${m.sender}\n*💬 Chat:* ${m.chat}\n*💻 Command:* ${usedPrefix}${command} ${args.join(' ')}\n📄 *Error Logs:*\n\n\`\`\`${errText}\`\`\``.trim() }
										).catch(() => {});
									}
								} catch (_) {}
							}
						}
						// User gets a polite, graceful message instead of raw crash trace
						try {
							await m.react('❌').catch(() => {});
							const userLang = global.db?.data?.users?.[m.sender]?.language || 'darija';
							let msg = '';
							if (e?.message === 'COMMAND_TIMEOUT') {
								msg = userLang === 'english'
									? '⏱️ *Command Timeout!* This request took longer than 60s and was stopped to keep the bot fast & responsive.'
									: userLang === 'arabic'
									? '⏱️ *انتهت المهلة!* استغرق هذا الأمر أكثر من 60 ثانية وتم إيقافه لحماية البوت من التعليق.'
									: '⏱️ *تعطل هاد الأمر بزاف!* فات 60 ثانية وحبسناه تلقائياً باش البوت يبقى خفيف وما يتبلوكاش ⚡';
							} else {
								msg = userLang === 'english'
									? '❌ An unexpected error occurred while processing this command. The developer has been notified.'
									: userLang === 'arabic'
									? '❌ حدث خطأ غير متوقع أثناء تنفيذ هذا الأمر. تم إشعار المطور للإصلاح.'
									: '❌ وقع شي مشكل أثناء تنفيذ هذا الأمر، تم إشعار المطور باش يقادو 🛠️';
							}
							m.reply(msg).catch(() => {});
						} catch (_) {}
					}
				} finally {
					if (typeof plugin.after === 'function') {
						try {
							await plugin.after.call(this, m, extra);
						} catch (e) {
							console.error(e);
						}
					}
					if (m.limit && !isUserUnlimited) m.reply(+m.limit + ' Limit used ✔️');
				}
				break;
			}
		}

		// ── Unknown command reply (multilingual) ─────────────────────────
		if (!m.isCommand && usedPrefix && command) {
			const __u = global.db.data.users[m.sender] || {};
			const __lang = __u.language || 'darija';
			const __unknownMsg = {
				darija: `❌ *أ صاحبي، هذا الأمر مكاينش!* 😅\n\nهاد الأمر مكتوبش عندي فالقاموس ديالي:\n← *${usedPrefix}${command}*\n\n📋 كتب باش تشوف جميع الأوامر المتاحة:\n← *${usedPrefix}menu*\n\n⚡ *bot amirni hamza*`,
				arabic: `❌ *الأمر غير موجود!*\n\nهذا الأمر غير متاح في البوت:\n← *${usedPrefix}${command}*\n\n📋 أرسل لعرض جميع الأوامر المتاحة:\n← *${usedPrefix}menu*\n\n⚡ *bot amirni hamza*`,
				english: `❌ *Command not found!*\n\nThe command doesn't exist:\n← *${usedPrefix}${command}*\n\n📋 Type *${usedPrefix}menu* to see all available commands.\n\n⚡ *bot amirni hamza*`,
			};
			await m.reply(__unknownMsg[__lang] || __unknownMsg['darija']);
		}

		// ── Auto AI Chatbot (الرد التلقائي بالذكاء الاصطناعي مع حفظ المحادثة فـ Supabase) ──
		const rawJid = this.user?.jid || conn.user?.jid || process.env.PAIRING_NUMBER || '';
		const myPhone = rawJid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
		const perBotKey = `AUTO_AI_${myPhone}`;
		const isAutoAiOn = (global[perBotKey] !== undefined)
			? global[perBotKey]
			: (global.AUTO_AI !== undefined ? global.AUTO_AI : true);

		const botJid = this.user?.jid || conn.user?.jid || '';
		const isBotMentionedInGroup = m.isGroup && ((m.mentionedJid || []).includes(botJid) || (m.quoted && m.quoted.sender === botJid));

		// ── Auto Voice-to-Text Transcription for Auto AI (قراءة الأوديو بالذكاء الاصطناعي) ──
		let isFromVoiceAudio = false;
		let voiceTranscript = '';
		const isAudioMessage = !m.isCommand && !usedPrefix && !m.isBaileys &&
			(m.mtype === 'audioMessage' || (m.msg?.mimetype && m.msg.mimetype.includes('audio')));

		if (isAutoAiOn && isAudioMessage && (!m.isGroup || isBotMentionedInGroup)) {
			try {
				await m.react('🎧').catch(() => {});
				const audioBuffer = await m.download().catch(() => null);
				if (audioBuffer && audioBuffer.length > 500) {
					const { transcribeAudio } = await import('./lib/stt.js');
					voiceTranscript = await transcribeAudio(audioBuffer, 'ar-MA');
					if (voiceTranscript) {
						isFromVoiceAudio = true;
						m.text = voiceTranscript;
						console.log(`🎤 [Voice Auto-AI] Transcribed voice from ${m.sender}: "${voiceTranscript}"`);
					}
				}
			} catch (vErr) {
				console.log('[Voice Auto-AI] Transcription failed:', vErr.message);
			}
		}

		const isSocialUrl = /(https?:\/\/(www\.)?(facebook\.com|fb\.watch|instagram\.com|instagr\.am|tiktok\.com|douyin\.com|youtube\.com|youtu\.be|pin\.it|pinterest\.com|twitter\.com|x\.com)[^\s]*)/i.test(m.text || '');
		const shouldProcessAi = isAutoAiOn && !m.isCommand && m.text && !m.isBaileys && !usedPrefix && !m.text.startsWith('.') && !isSocialUrl && (!m.isGroup || isBotMentionedInGroup);

		if (shouldProcessAi) {
			console.log(`🤖 [Auto AI] Processing message from ${m.sender} in ${m.chat}: "${m.text}"`);
			try {
				// 1. Mark message as read (Blue tick / Vu)
				await this.readMessages([m.key]).catch(() => {});

				// 2. Start Typing indicator ("يكتب الآن..." / "composing")
				await this.sendPresenceUpdate('composing', m.chat).catch(() => {});

				// 3. Detect if user is telling us their name → save to Supabase
				const detectedName = detectUserName(m.text);
				if (detectedName) {
					await saveUserNameToSupabase(m.sender, detectedName).catch(() => {});
					console.log(`📛 [Name Memory] Saved name "${detectedName}" for ${m.sender}`);
				}

				// 4. Load known user name from Supabase (with in-memory cache)
				const knownName = detectedName || await getUserNameFromSupabase(m.sender).catch(() => null);
				// Also try WhatsApp pushName as fallback
				const displayName = knownName || m.pushName || m.name || null;

				let history = await getAiMemoryFromSupabase(m.sender);
				let aiReply = '';

				const userLang = (global.db?.data?.users?.[m.sender]?.language) || 'darija';
				const AI_SYSTEM_PROMPT = buildBotSystemPrompt(userLang, displayName);

				// ── Google Gemini Web & Multi-Provider AI Engine ──
				aiReply = await getSmartAIReply(m.text, {
					systemPrompt: AI_SYSTEM_PROMPT,
					history
				});

				// Keep typing indicator active if still processing
				await this.sendPresenceUpdate('composing', m.chat).catch(() => {});

				// ── Smart Conversational Fallback (Guarantees immediate response with exact style!) ──
				if (!isValidReply(aiReply)) {
					const lower = m.text.trim().toLowerCase();
					const isEn = userLang === 'english' || /^[a-zA-Z0-9\s.,!?'"()-]+$/.test(m.text);
					const isAr = userLang === 'arabic';

					if (/^(hi|hello|hey|greetings)/i.test(lower)) {
						if (isEn) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nHello! 👋 How can I help you today?\nAsk me anything or type *.menu* to see all commands!\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else if (isAr) {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأهلاً وسهلاً بك! 👋 كيف يمكنني مساعدتك اليوم؟\nاسألني أي سؤال أو اكتب *.menu* لعرض كافة الأوامر!\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأهلاً بك أ عشيري! 👋 كيف نقدر نعاونك اليوم؟\nسولني على أي حاجة أو كتب *.menu* باش تشوف كاع الأوامر!\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					} else if (/^(bonjour|salut|coucou|bonsoir)/i.test(lower)) {
						aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nBonjour! 👋 Comment puis-je vous aider aujourd'hui ?\nPosez-moi votre question ou tapez *.menu* !\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
					} else if (/^(salam|مرحبا|سلام|أهلا|اهلا)/i.test(lower)) {
						if (isEn) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nHello and welcome! 👋\nHow can I help you today?\n\n📌 *To view commands:*\n← .menu\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else if (isAr) {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأهلاً وسهلاً بك! 👋\nكيف يمكنني مساعدتك اليوم؟\n\n📌 *لعرض الأوامر:*\n← .menu\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nوعليكم السلام ورحمة الله! أهلاً بك أ عشيري! 👋\nكيف نقدر نعاونك اليوم؟\n\n📌 *لعرض الأوامر:*\n← .menu\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					} else if (/^(who are you|who r u|what is your name)/i.test(lower)) {
						aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nI am a smart WhatsApp assistant created by the Moroccan developer *Hamza Amirni*!\n\n📌 *Main Commands:*\n← .menu : Show all commands\n← .play <song> : Download music\n← .video <url> : Download video\n\n📸 *Instagram:* https://www.instagram.com/hamza_amirni_01\n📢 *WhatsApp Channel:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
					} else if (/^(qui es tu|qui est tu|c'est qui)/i.test(lower)) {
						aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nJe suis un assistant WhatsApp intelligent créé par le développeur marocain *Hamza Amirni* !\n\n📌 *Commandes:*\n← .menu : Voir toutes les commandes\n← .play <titre> : Télécharger de la musique\n\n📸 *Instagram:* https://www.instagram.com/hamza_amirni_01\n📢 *Canal WhatsApp:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
					} else if (/^(chkon|chkoun|من انت|شكون انت|شكون نتا)/i.test(lower)) {
						if (isAr) {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأنا مساعد ذكي متعدد المهام في واتساب طورني المطور المغربي *حمزة اعمرني* (Hamza Amirni) لمساعدتك!\n\n📌 *أبرز الأوامر:*\n← .menu : عرض قائمة الأوامر\n← .play <اسم الأغنية> : تحميل صوت MP3\n← .video <اسم أو رابط> : تحميل فيديو MP4\n← .imagine <وصف> : رسم صور بالذكاء الاصطناعي\n← .apkm <اسم التطبيق> : تحميل ألعاب وتطبيقات مهكرة\n\n📸 *إنستغرام:* https://www.instagram.com/hamza_amirni_01\n📢 *قناة الواتساب:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأنا بوت ذكي متعدد المهام طورني المطور المغربي *حمزة اعمرني* (Hamza Amirni) باش نعاونك فـ واتساب فـ كلشي!\n\n📌 *أبرز الأوامر لي نقدر ندير ليك:*\n← .menu : باش تشوف كاع الأوامر\n← .play <اسم الأغنية> : تحميل أوديو MP3 فوري\n← .video <اسم أو رابط> : تحميل فيديو MP4 بجودة عالية\n← .imagine <وصف> : رسم وتوليد صور بالذكاء الاصطناعي\n← .apkm <اسم اللعبة> : ألعاب وتطبيقات مهكرة وبريميوم\n\n📸 *إنستغرام:* https://www.instagram.com/hamza_amirni_01\n📢 *قناة الواتساب:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					} else if (/^(how are you|how r u|ca va|comment ca va)/i.test(lower)) {
						if (/^(ca va|comment ca va)/i.test(lower)) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nJe vais très bien, merci ! 😊 Comment puis-je vous aider aujourd'hui ?\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else if (isEn) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nI'm doing great, thank you! 😊 How can I assist you today?\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nالحمد لله كلو تمام وأنت كيداير؟ كاين شي خدمة نقدر نعاونك فيها اليوم؟ 😊\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					} else if (/^(kidayr|labas|cv|kif dayr|كيداير|لاباس|كيفك|شخبارك)/i.test(lower)) {
						aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nالحمد لله كلو بخير وأنت كيداير؟ كاين شي خدمة نقدر نعاونك فيها اليوم؟ 😊\n\n📌 *جرب تكتب:* .menu\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
					} else if (/^(thanks|thank you|merci|chokran|شكرا|بارك الله فيك)/i.test(lower)) {
						if (isEn) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nYou're very welcome! Always happy to help ❤️✨\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nالعفو أخي العزيز! في خدمتك دائماً وفي أي وقت ❤️✨\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					} else {
						if (isEn) {
							aiReply = `🤖 *Bot Amirni Hamza*\n━━━━━━━━━━━━━━━━━━━━━\nI am currently processing your request. Feel free to use direct commands or try:\n← .ai ${m.text.trim()}\n← .menu\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • Hamza Amirni*`;
						} else if (isAr) {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأنا في خدمتك دائماً! يمكنك سؤالي مباشرة أو استخدام الأوامر السريعة:\n← .ai ${m.text.trim()}\n← .menu : لعرض كافة الأوامر\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						} else {
							aiReply = `🤖 *بوت حمزة اعمرني*\n━━━━━━━━━━━━━━━━━━━━━\nأنا فـ خدمتك دائماً أ خويا! تقدر تسولني أو تستعمل الأوامر السريعة:\n← .ai ${m.text.trim()}\n← .menu : باش تشوف كاع الأوامر\n\n━━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • حمزة اعمرني*`;
						}
					}
				}

				let cleanReply = cleanAIResponse(aiReply || '');
				if (isFromVoiceAudio && voiceTranscript) {
					cleanReply = `🎤 *[أوديو مسموع]*: _"${voiceTranscript}"_\n\n${cleanReply}`;
				}
				console.log(`🤖 [Auto AI Reply to ${m.sender}]: "${cleanReply}"`);
				history.push({ role: 'user', content: m.text });
				history.push({ role: 'assistant', content: cleanReply });
				saveAiMemoryToSupabase(m.sender, history).catch(() => {});
				try {
					const _uPhoneAi = String(m.sender || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
					if (parentPort && _uPhoneAi) {
						parentPort.postMessage({ type: 'track_user_usage', phone: _uPhoneAi, name: m.pushName || _uPhoneAi, botPhone: _botPhone || '' });
					}
				} catch (_) {}

				await this.reply(m.chat, cleanReply, m).catch(() => {});
				if (isFromVoiceAudio) {
					await m.react('✅').catch(() => {});
				}
			} catch (e) {
				console.error('Auto AI Chatbot Error:', e);
			}
		}

	} catch (e) {
		console.error(e);
	} finally {
		let user,
			stats = global.db.data.stats;

		if (m) {
			if (m.sender && (user = global.db.data.users[m.sender])) {
				user.exp += Number(m.exp || 0);
				user.limit -= Number(m.limit || 0);
			}

			if (m.plugin) {
				const now = Date.now();

				stats[m.plugin] = {
					total: 0,
					success: 0,
					last: 0,
					lastSuccess: 0,
					...stats[m.plugin],
				};

				stats[m.plugin].total++;
				stats[m.plugin].last = now;

				if (!m.error) {
					stats[m.plugin].success++;
					stats[m.plugin].lastSuccess = now;
				}
			}
		}

		if (m.plugin || !m.isGroup) {
			try {
				await (await import(`./lib/print.js`)).default(m, this);
			} catch (e) {
				console.log(m, m.quoted, e);
			}
		}
	}
}

/**
 * Handle groups participants update
 * @param {import('baileys').BaileysEventMap<unknown>['group-participants.update']} groupsUpdate
 */
export async function participantsUpdate({ id, participants, action, simulate = false }) {
	const conn = this;
	if (this.isInit && !simulate) return;
	if (global.db.data == null) await loadDatabase();
	let chat = global.db.data.chats[id] || {};
	let text = '';
	const groupMetadata = (conn.chats[id] || {}).metadata || (await this.groupMetadata(id));
	switch (action) {
		case 'add':
		case 'remove':
			if (chat.welcome) {
				for (let user of participants) {
					user = this.getJid(user?.phoneNumber || user.id);
					const tamnel = await this.profilePictureUrl(user, 'image', 'buffer');
					text = (action === 'add' ? chat.sWelcome || this.welcome || conn.welcome || 'Welcome, @user!' : chat.sBye || this.bye || conn.bye || 'Bye, @user!')
						.replace('@user', `@${user.split('@')[0]}`)
						.replace('@subject', this.getName(id))
						.replace('@desc', groupMetadata.desc || '');
					this.adReply(id, text, tamnel, null, { title: action == 'add' ? '💌 WELCOME' : '🐾 BYE', description: action == 'add' ? 'YES THE LOAD OF THE GROUP INCREASED1 :(' : 'BYE ! :)' });
				}
			}
			break;
		case 'promote':
		case 'demote':
			for (let users of participants) {
				let user = this.getJid(users?.phoneNumber || users.id);
				text = (
					action === 'promote'
						? chat.sPromote || this.spromote || conn.spromote || '@user ```is now Admin```'
						: chat.sDemote || this.sdemote || conn.sdemote || '@user ```is no longer Admin```'
				)
					.replace('@user', '@' + user.split('@')[0])
					.replace('@subject', this.getName(id))
					.replace('@desc', groupMetadata.desc || '');
				if (chat.detect) this.sendMessage(id, { text, mentions: this.parseMention(text) });
			}
			break;
	}
}
/**
 * Handle groups update
 * @param {import('baileys').BaileysEventMap<unknown>['groups.update']} groupsUpdate
 */
export async function groupsUpdate(groupsUpdate) {
	const conn = this;
	for (const groupUpdate of groupsUpdate) {
		const id = groupUpdate.id;
		if (!id) continue;
		let chats = global.db.data.chats[id],
			text = '';
		if (!chats?.detect) continue;
		if (groupUpdate.desc) text = (chats.sDesc || this.sDesc || conn.sDesc || '```Description has been changed to```\n@desc').replace('@desc', groupUpdate.desc);
		if (groupUpdate.subject) text = (chats.sSubject || this.sSubject || conn.sSubject || '```Subject has been changed to```\n@subject').replace('@subject', groupUpdate.subject);
		if (groupUpdate.icon) text = (chats.sIcon || this.sIcon || conn.sIcon || '```Icon has been changed to```').replace('@icon', groupUpdate.icon);
		if (groupUpdate.revoke) text = (chats.sRevoke || this.sRevoke || conn.sRevoke || '```Group link has been changed to```\n@revoke').replace('@revoke', groupUpdate.revoke);
		if (!text) continue;
		await this.sendMessage(id, { text, mentions: this.parseMention(text) });
	}
}

export async function deleteUpdate(message) {
	const conn = this;
	try {
		const { fromMe, id, participant } = message;
		if (fromMe) return;
		let msg = this.serializeM(this.loadMessage(id));
		if (!msg) return;
		let chat = global.db.data.chats[msg.chat];
		if (!chat.delete) return;
		await this.reply(
			msg.chat,
			`Detected @${participant.split`@`[0]} has deleted a message\nTo disable this feature, type\n*.enable delete*\n\nتم رصد @${participant.split`@`[0]} قام بحذف رسالة\nلإيقاف هذه الميزة، اكتب\n*.enable delete*`.trim(),
			msg,
			{
				mentions: [participant],
			}
		);
		this.copyNForward(msg.chat, msg).catch((e) => console.log(e, msg));
	} catch (e) {
		console.error(e);
	}
}

global.dfail = (type, m, conn) => {
	let user = global.db.data.users[m.sender] || {};
	let lang = user.language || 'darija';

	let msgs = {
		darija: {
			rowner: '⚠️ أ العشير، هذا الأمر مخصص غير للمطور البوت بوحدو! 👨‍💻',
			owner: '⛔ إيححح! هذا الأمر مخصص لمالك البوت بوحدو أ الساط 👑',
			premium: '💎 صاحبي، خاصك تكون VIP / Premium باش تستعمل هذه الخدمة المريقلة!',
			group: '👥 أ الخاوة، هذا الأمر خدام غير وسط الجروبات ماشي فالخاص!',
			private: '🔒 أ سيدي، هذا الأمر خدام غير فالخاص بيني وبينك!',
			admin: '🛡️ وا الساط، خاصك تكون أدمن فالجروب باش تحكم فآدارتي!',
			botAdmin: '🤖 وا راني ماشي أدمن فالجروب أ الشريف! ردني أدمن هو الأول باش نخدم لك!',
			unreg: '👋 مرحباً أ الزين! خاصك تسجل فالبوت باش تمتع بالأوامر كاملين!\nاكتب .daftar الاسم.العمر',
			restrict: '🚫 الميزة غير مفعلة فالجروب أ السي.'
		},
		arabic: {
			rowner: '⚠️ هذا الأمر مخصص لمطور البوت فقط 👨‍💻',
			owner: '⛔ هذا الأمر مخصص لمالك البوت فقط 👑',
			premium: '💎 هذا الأمر مخصص للمستخدمين المميزين (Premium) فقط!',
			group: '👥 هذا الأمر يعمل داخل المجموعات فقط!',
			private: '🔒 هذا الأمر يعمل في المحادثات الخاصة فقط!',
			admin: '🛡️ هذا الأمر مخصص لمشرفي المجموعة فقط!',
			botAdmin: '🤖 يجب أن يكون البوت مشرفاً (Admin) في المجموعة لاستخدام هذا الأمر!',
			unreg: '👋 يجب عليك التسجيل في قاعدة البيانات أولاً قبل استخدام هذه الميزة!\nاكتب .daftar الاسم.العمر للتسجيل',
			restrict: '🚫 هذه الميزة غير مفعّلة في هذه المحادثة.'
		},
		english: {
			rowner: '⚠️ This command is restricted to the Bot Developer only 👨‍💻',
			owner: '⛔ This command is for the Bot Owner only 👑',
			premium: '💎 This command is for Premium users only!',
			group: '👥 This command can only be used in Group chats!',
			private: '🔒 This command can only be used in Private chat!',
			admin: '🛡️ This command is for Group Admins only!',
			botAdmin: '🤖 The bot needs to be an Admin in this group to perform this action!',
			unreg: '👋 You need to register first before using this feature!\nType .daftar Name.age to register',
			restrict: '🚫 This feature is disabled in this chat.'
		}
	};

	let dict = msgs[lang] || msgs['darija'];
	let msg = dict[type] || dict['owner'];
	if (msg) return conn.reply(m.chat, msg, m);
};

/**
 * Shared VoIP helper and Anti-Call Voice Streamer
 */
global.__voipInstances = global.__voipInstances || new WeakMap();

export async function getVoip(conn) {
	let voip = global.__voipInstances.get(conn);
	if (!voip) {
		const { default: Voip } = await import('./lib/voip/index.js');
		voip = new Voip(conn, { voipLogLevel: 'warn' });
		global.__voipInstances.set(conn, voip);
		voip.listen().catch(() => {});
	}
	return voip;
}

let _antiCallAudioPromise = null;
async function getAntiCallAudioPath() {
	const audioFile = path.join(os.tmpdir(), 'anticall_voice.mp3');
	if (fs.existsSync(audioFile) && fs.statSync(audioFile).size > 1000) {
		return audioFile;
	}
	if (!_antiCallAudioPromise) {
		_antiCallAudioPromise = (async () => {
			const voiceText = "حمزة اعمرني مكاينش دابا. هاد النمرة ما كتستقبلش المكالمات الصوتية أو مكالمات الفيديو. المرجو ترك رسالة نصية.";
			const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(voiceText)}&tl=ar&client=tw-ob`;
			const { default: axios } = await import('axios');
			const audioRes = await axios.get(ttsUrl, {
				responseType: 'arraybuffer',
				headers: {
					'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
					'Referer': 'https://translate.google.com/'
				},
				timeout: 10000
			});
			fs.writeFileSync(audioFile, Buffer.from(audioRes.data));
			return audioFile;
		})().finally(() => {
			_antiCallAudioPromise = null;
		});
	}
	return _antiCallAudioPromise;
}

/**
 * Handle incoming call updates (Auto-Answer with VoIP Engine, Stream Voice Note, Auto-Reply)
 * @param {Array} callEvents
 */
export async function callUpdate(callEvents = []) {
	const conn = this;
	const defaultSettings = { public: true, autoread: true, anticall: false, gconly: false };

	if (global.db?.data) {
		if (!global.db.data.settings) global.db.data.settings = {};
		const botJids = [
			this?.user?.jid,
			this?.user?.id,
			this?.user?.id?.split(':')[0] + '@s.whatsapp.net',
			global.conn?.user?.jid,
			global.conn?.user?.id,
			global.conn?.user?.id?.split(':')[0] + '@s.whatsapp.net',
		].filter(Boolean);

		for (const jid of botJids) {
			if (!global.db.data.settings[jid]) {
				global.db.data.settings[jid] = { ...defaultSettings };
			}
		}

		if (!global.db.data.settings.__isProxy) {
			global.db.data.settings = new Proxy(global.db.data.settings, {
				get(target, prop) {
					if (prop === '__isProxy') return true;
					if (typeof prop === 'string' && !target[prop]) {
						target[prop] = { ...defaultSettings };
					}
					return target[prop];
				}
			});
		}
	}

	const myPhone = (this.user?.id || this.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
	const perBotBlock = myPhone ? global[`ANTICALL_BLOCK_${myPhone}`] : undefined;
	const shouldBlockCaller = perBotBlock !== undefined ? perBotBlock : (global.ANTICALL_BLOCK !== undefined ? global.ANTICALL_BLOCK : true);
	const isAntiCallOn = global.ANTI_CALL !== undefined ? global.ANTI_CALL : true;

	if (!isAntiCallOn && !shouldBlockCaller) return;

	for (const call of callEvents) {
		if (call.status === 'offer') {
			try {
				const callTypeLabel = call.isVideo ? 'مكالمة فيديو 📹' : 'مكالمة صوتية 📞';
				const callTypeEn = call.isVideo ? 'Video Call 📹' : 'Voice Call 📞';

				const cleanCallerNum = (call.from || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
				const isOwnerCaller = (
					cleanCallerNum === '212624855939' || 
					cleanCallerNum === '212631342792' || 
					cleanCallerNum === '212708869993' ||
					(global.owner && global.owner.some(([id]) => id === cleanCallerNum)) ||
					(Array.isArray(global.db?.data?.settings?.botAdmins) && global.db.data.settings.botAdmins.includes(cleanCallerNum))
				);

				let callAnswered = false;
				let wasBlocked = false;

				// ── 1. AUTO-BLOCK MODE: If enabled for this bot and caller is not owner ──
				if (shouldBlockCaller && !isOwnerCaller) {
					// Reject incoming call immediately
					await this.rejectCall(call.id, call.from).catch(() => {});

					// Send block notice to caller
					const blockNotice = `🚫 *ممنوع الاتصال بالبوت منعاً باتاً / Calls Forbidden*\n━━━━━━━━━━━━━━━━\n⚠️ *تم حظرك تلقائياً من استخدام البوت بسبب الاتصال (صوت أو فيديو).*\n_You have been automatically blocked for calling the bot._\n\nللتواصل المباشر مع المطور:\n📸 *Instagram:* https://instagram.com/hamza_amirni_01\n📢 *WhatsApp Channel:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p\n━━━━━━━━━━━━━━━━\n_⚡ bot amirni hamza • حمزة اعمرني_`;
					await this.sendMessage(call.from, { text: blockNotice }).catch(() => {});

					// Block caller in WhatsApp
					let blockTarget = call.from;
					if (blockTarget.endsWith('@lid') && this.signalRepository?.lidMapping?.getPNForLID) {
						try {
							const pn = await this.signalRepository.lidMapping.getPNForLID(blockTarget);
							if (pn && !pn.endsWith('@lid')) blockTarget = pn;
						} catch (_) {}
					}
					await this.updateBlockStatus(blockTarget, 'block').catch(() => {});
					wasBlocked = true;
					console.log(`🚫 [Anti-Call Auto-Block] Blocked caller ${blockTarget} on bot +${myPhone}`);
				} else if (isAntiCallOn) {
					// ── 2. STANDARD ANTI-CALL (No block): Answer via VoIP or stream audio ──
					let audioPath = null;
					try {
						audioPath = await getAntiCallAudioPath();
					} catch (err) {
						console.error('[Anti-Call Audio Cache Error]:', err?.message || err);
					}

					try {
						const voip = await getVoip(this);
						await voip.listen();

						// Wait up to 3.5s for call coordinator to register the incoming offer and become ready to accept
						let info = voip.coordinator?.getCall?.(call.id);
						for (let i = 0; i < 35; i++) {
							if (info && info.canAccept) break;
							await new Promise(r => setTimeout(r, 100));
							info = voip.coordinator?.getCall?.(call.id);
						}

						if (info && info.canAccept) {
							console.log(`📞 [Anti-Call] Answering incoming call ${call.id} from ${call.from} to stream voice note...`);
							const acceptedCall = await voip.accept(call.id, audioPath || 'silence', undefined, { autoEndCall: true });
							callAnswered = true;

							acceptedCall.on('ended', (reason) => {
								console.log(`⏹️ [Anti-Call] Call ended (${reason}) after streaming audio for ${call.from}`);
							});
						} else {
							console.log(`⚠️ [Anti-Call] Call ${call.id} stateData=${info ? JSON.stringify(info.stateData) : 'not found in coordinator'}`);
						}
					} catch (acceptErr) {
						console.error('[Anti-Call VoIP Accept Error]:', acceptErr?.message || acceptErr);
					}

					// If VoIP auto-answer couldn't connect, reject cleanly
					if (!callAnswered) {
						await this.rejectCall(call.id, call.from).catch(() => {});
						console.log(`📵 [Anti-Call] Rejected incoming ${call.isVideo ? 'video' : 'audio'} call from ${call.from}`);
					}

					// Send Voice Note in chat as well (so caller has the recording)
					if (audioPath && fs.existsSync(audioPath)) {
						try {
							const audioBuffer = fs.readFileSync(audioPath);
							let sentPtt = false;

							try {
								const { toPTT } = await import('./lib/converter.js');
								const ptt = await toPTT(audioBuffer, 'mp3');
								if (ptt?.data) {
									await this.sendMessage(call.from, {
										audio: ptt.data,
										mimetype: 'audio/ogg; codecs=opus',
										ptt: true
									});
									sentPtt = true;
								}
							} catch (_) {}

							if (!sentPtt) {
								await this.sendMessage(call.from, {
									audio: audioBuffer,
									mimetype: 'audio/mpeg',
									ptt: false
								}).catch(() => {});
							}
						} catch (audioErr) {
							console.error('[Anti-Call Chat Audio Error]:', audioErr?.message || audioErr);
						}
					}

					// Send structured text message with social accounts
					const statusTitle = callAnswered ? '📞 *تمت الإجابة على المكالمة وبث التسجيل الصوتي / Call Answered*' : '⚠️ *مكالمة مرفوضة تلقائياً / Call Rejected*';
					const statusDesc = callAnswered 
						? '🤖 *تم فتح المكالمة وتسميعك التسجيل الصوتي بالكامل.*'
						: '🚫 *هاد النمرة ما كتستقبلش المكالمات المباشرة.*';

					const warnMsg = `${statusTitle}
━━━━━━━━━━━━━━━━

👤 *حمزة اعمرني (Hamza Amirni) مكاينش دابا.*
${statusDesc}

📝 *المرجو ترك رسالة نصية هنا وسيقوم بالرد عليك في أقرب وقت.*

━━━━━━━━━━━━━━━━
🔗 *حسابات وقنوات المطور الرسمية:*
📸 *Instagram:* https://www.instagram.com/hamza_amirni_01
📢 *WhatsApp Channel:* https://whatsapp.com/channel/0029ValXRoHCnA7yKopcrn1p
━━━━━━━━━━━━━━━━
⚡ _bot amirni hamza • حمزة اعمرني_`;

					await this.sendMessage(call.from, { text: warnMsg }).catch(() => {});
				}

				// 4. Notify Owner Hamza Amirni on his personal WhatsApp (212624855939)
				const ownerJid = '212624855939@s.whatsapp.net';

				// Comprehensive caller identity & phone resolution (handling regular JIDs, LIDs, and push names)
				const rawFrom = call.from || '';
				const isLid = rawFrom.includes('@lid');
				let callerNum = rawFrom.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
				let callerName = '';
				let resolvedJid = rawFrom;

				// 1. Try Baileys internal signalRepository / lidMapping
				if (isLid) {
					try {
						const pnJid = await this.signalRepository?.lidMapping?.getPNForLID?.(rawFrom);
						if (pnJid && !pnJid.includes('@lid')) {
							resolvedJid = pnJid;
							callerNum = pnJid.split('@')[0].replace(/[^0-9]/g, '');
						}
					} catch (_) {}
				}

				// 2. Try conn.getJid(rawFrom)
				if (isLid && resolvedJid.includes('@lid') && typeof this.getJid === 'function') {
					try {
						const mapped = this.getJid(rawFrom);
						if (mapped && !mapped.includes('@lid')) {
							resolvedJid = mapped;
							callerNum = mapped.split('@')[0].replace(/[^0-9]/g, '');
						}
					} catch (_) {}
				}

				// 3. Search conn.chats or group participants if caller is in any group with the bot
				if (isLid && resolvedJid.includes('@lid') && this.chats) {
					try {
						for (const chat of Object.values(this.chats)) {
							const participant = chat?.metadata?.participants?.find(p => p.lid === rawFrom || p.id === rawFrom);
							if (participant) {
								const phone = participant.phoneNumber || participant.jid || participant.id;
								if (phone && !phone.includes('@lid')) {
									resolvedJid = phone;
									callerNum = phone.split('@')[0].replace(/[^0-9]/g, '');
									if (participant.name || participant.notify) {
										callerName = participant.name || participant.notify;
									}
									break;
								}
							}
						}
					} catch (_) {}
				}

				// 4. Extract Name / PushName from conn.getName or chats cache
				try {
					if (!callerName && typeof this.getName === 'function') {
						const fetched = this.getName(resolvedJid) || this.getName(rawFrom);
						if (fetched && !fetched.includes('@') && !/^\+?[0-9\s-]+$/.test(fetched)) {
							callerName = fetched;
						}
					}
				} catch (_) {}

				if (!callerName && this.chats) {
					const cData = this.chats[resolvedJid] || this.chats[rawFrom];
					callerName = cData?.name || cData?.notify || cData?.vname || cData?.verifiedName || '';
				}

				// 5. Check global.db users
				if (!callerName && global.db?.data?.users) {
					const uData = global.db.data.users[resolvedJid] || global.db.data.users[rawFrom];
					if (uData?.name) callerName = uData.name;
				}

				// 6. Check call event metadata
				if (!callerName && (call.name || call.pushName || call.notify)) {
					callerName = call.name || call.pushName || call.notify;
				}

				const botNum = (this.user?.id || this.user?.jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '') || 'Bot';
				const timeStr = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });

				// Don't send notification to owner if caller is owner himself
				if (callerNum !== '212624855939') {
					const isRealPhone = callerNum.length >= 8 && !resolvedJid.includes('@lid');
					const displayNum = isRealPhone ? `+${callerNum}` : `${callerNum} _(رقم خاص / LID)_`;
					const displayName = callerName ? `*${callerName}*` : '_غير محدد في جهات الاتصال_';
					const waLink = isRealPhone 
						? `📲 *رابط الدردشة المباشر:* https://wa.me/${callerNum}\n`
						: `📲 *محادثة المتصل مباشرة في واتساب:* https://wa.me/?text=Hello&phone_id=${callerNum}\n`;

					const actionTaken = wasBlocked
						? '🚫 تم رفض المكالمة وحظر المتصل تلقائياً (BLOCKED)'
						: (callAnswered ? 'تمت الإجابة عليها وبث الصوت 🔊' : 'تم رفضها تلقائياً 📵');

					const ownerAlert = `🚨 *تنبيه: شخص اتصل بأحد بوتاتك* 📞
━━━━━━━━━━━━━━━━━━━━

👤 *الاسم:* ${displayName}
📱 *الرقم:* ${displayNum}
🤖 *البوت المستلم:* +${botNum}
📡 *نوع المكالمة:* ${callTypeLabel}
⚙️ *الإجراء:* ${actionTaken}
⏰ *الوقت:* ${timeStr}

${waLink}
━━━━━━━━━━━━━━━━━━━━
_⚡ ${wasBlocked ? 'تم رفض المكالمة وحظر المتصل فوراً من الواتساب.' : (callAnswered ? 'تم فتح المكالمة وبث الصوت للمتصل ثم إغلاقها تلقائياً.' : 'تم رفض المكالمة وإرسال التسجيل الصوتي وروابطك.')}_
_bot amirni hamza • حمزة اعمرني_`;

					await this.sendMessage(ownerJid, { text: ownerAlert }).catch(() => {});

					// If we have a real phone number and name, also share contact card (vCard)
					if (isRealPhone) {
						try {
							const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${callerName || ('المتصل ' + callerNum)}\nTEL;type=CELL;type=VOICE;waid=${callerNum}:+${callerNum}\nEND:VCARD`;
							await this.sendMessage(ownerJid, {
								contacts: {
									displayName: callerName || ('المتصل ' + callerNum),
									contacts: [{ vcard }]
								}
							}).catch(() => {});
						} catch (_) {}
					}
				}

			} catch (err) {
				console.error('❌ [Anti-Call Handler Error]:', err);
			}
		}
	}
}


if (!process.env.PORT && !process.env.KOYEB_SERVICE_NAME) {
	let file = global.__filename(import.meta.url, true);
	watchFile(file, async () => {
		unwatchFile(file);
		console.log(chalk.redBright("Update 'handler.js'"));
		if (global.reloadHandler) console.log(await global.reloadHandler());
	});
}
