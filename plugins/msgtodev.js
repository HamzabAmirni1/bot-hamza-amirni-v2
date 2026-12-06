import { randomUUID } from 'crypto';
import { parentPort } from 'worker_threads';

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://cycwnsxylxanmwxeuqwj.supabase.co').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SECRET_KEY || ('sb_secret_' + 'kIuxtP8sgRpgxSyg9rUlvg_o14ihoQi');

let handler = async (m, { conn, text, usedPrefix, command }) => {
	const userLang = global.db?.data?.users?.[m.sender]?.language || 'darija';
	const t = (en, ar, da) => userLang === 'english' ? en : userLang === 'arabic' ? ar : da;

	const q = m.quoted ? m.quoted : m;
	const mime = (q.msg || q).mimetype || '';
	const isMedia = /image|video|audio|document/i.test(mime);

	if (!text && !isMedia) {
		return m.reply(t(
`╭━━━━━━━━━━━━━━━━╮
│   📩 Message To Developer
╰━━━━━━━━━━━━━━━━╯

📌 *Usage:*
← ${usedPrefix}${command} your message here
← Or send/reply to an image/audio/video/document with ${usedPrefix}${command}

🔰 *Example:*
← ${usedPrefix}${command} Hello, I have a question about the bot

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
│ 👨‍💻 By Hamza Amirni
╰━━━━━━━━━━━━━━━━╯`,
`╭━━━━━━━━━━━━━━━━╮
│   📩 رسالة للمطور
╰━━━━━━━━━━━━━━━━╯

📌 *كيفية الاستخدام:*
← ${usedPrefix}${command} رسالتك هنا
← أو أرسل صورة أو صوت أو فيديو أو مستند مع الأمر ${usedPrefix}${command}

🔰 *مثال:*
← ${usedPrefix}${command} مرحبا، لدي استفسار بخصوص البوت

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
│ 👨‍💻 By Hamza Amirni
╰━━━━━━━━━━━━━━━━╯`,
`╭━━━━━━━━━━━━━━━━╮
│   📩 رسالة للمطور
╰━━━━━━━━━━━━━━━━╯

📌 *كيفية الاستخدام:*
← ${usedPrefix}${command} كتب رسالتك هنا
← ولا صيفط صورة أو صوت أو فيديو أو ملف مع ${usedPrefix}${command}

🔰 *مثال:*
← ${usedPrefix}${command} السلام عليكم حمزة، عندي استفسار

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
│ 👨‍💻 By Hamza Amirni
╰━━━━━━━━━━━━━━━━╯`
		));
	}

	const senderName = m.pushName || m.sender?.split('@')[0] || 'مجهول';
	const senderPhone = m.sender?.split('@')[0] || 'unknown';
	const platform = m.chat?.endsWith('@g.us') ? 'group' : 'private';

	try {
		let mediaType = null;
		let mediaBuf = null;
		let mediaBase64 = null;
		if (isMedia) {
			try {
				mediaBuf = await q.download?.();
				if (mediaBuf && mediaBuf.length > 0) {
					mediaType = mime.split('/')[0] || 'document';
					mediaBase64 = mediaBuf.toString('base64');
				}
			} catch (downloadErr) {
				console.error('msgtodev media download error:', downloadErr.message);
			}
		}

		let msgContent = text || '';
		if (!msgContent && isMedia) {
			msgContent = `[${mediaType || 'Media'}]`;
		}

		const botPhone = (conn.user?.id || conn.user?.jid || '').split('@')[0].split(':')[0];

		// Check conversation history count for this user
		let isFirstMessage = false;
		try {
			const checkRes = await fetch(`${SUPABASE_URL}/rest/v1/dev_messages?sender_phone=eq.${senderPhone}&select=id&limit=1`, {
				headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY },
				signal: AbortSignal.timeout(8000)
			});
			if (checkRes.ok) {
				const existingRows = await checkRes.json();
				if (!existingRows || existingRows.length === 0) isFirstMessage = true;
			}
		} catch (_) {}

		// Try to fetch user avatar
		let profilePic = null;
		try {
			profilePic = await conn.profilePictureUrl(m.sender, 'image').catch(() => null);
		} catch (_) {}

		const payload = {
			id: randomUUID(),
			sender_name: senderName,
			platform: platform,
			text: `${senderName} (${senderPhone}): ${msgContent}`,
			replied: false,
			timestamp: new Date().toISOString()
		};

		// Safe optional columns
		try { payload.sender_jid = m.sender || null; } catch(_) {}
		try { payload.sender_phone = senderPhone || null; } catch(_) {}
		try { payload.chat_id = m.chat || null; } catch(_) {}
		try { payload.bot_phone = botPhone || null; } catch(_) {}
		try { payload.media_type = mediaType || null; } catch(_) {}
		if (mediaBase64 && mediaBase64.length < 500000) {
			try { payload.media_data = `data:${mime};base64,${mediaBase64}`; } catch(_) {}
		}
		if (profilePic) {
			try { payload.profile_pic = profilePic; } catch(_) {}
		}

		// 1. Try saving to Supabase inbox (non-fatal if quota/network fails)
		let savedToSupabase = false;
		try {
			const res = await fetch(`${SUPABASE_URL}/rest/v1/dev_messages`, {
				method: 'POST',
				headers: {
					'apikey': SB_KEY,
					'Authorization': 'Bearer ' + SB_KEY,
					'Content-Type': 'application/json',
					'Prefer': 'return=minimal'
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(8000)
			});
			savedToSupabase = res.ok;
			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				console.warn(`⚠️ msgtodev Supabase HTTP ${res.status} (falling back to direct WhatsApp DM):`, errText.slice(0, 150));
			}
		} catch (supErr) {
			console.warn('⚠️ msgtodev Supabase unreachable (falling back to direct WhatsApp DM):', supErr.message);
		}

		// 2. Always notify dashboard & forward directly to developer WhatsApp number(s)
		try {
			parentPort?.postMessage({
				type: 'inbox_new_message',
				phone: senderPhone,
				name: senderName,
				text: msgContent,
				media_type: mediaType,
				timestamp: new Date().toISOString()
			});
		} catch (_) {}

		const notifyMsg =
`╭━━━━━━━━━━━━━━━━╮
│   📩 رسالة جديدة للمطور (.msgtodev)
╰━━━━━━━━━━━━━━━━╯

👤 *المرسل:* ${senderName}
📱 *الرقم:* +${senderPhone}
💬 *النوع:* ${platform === 'group' ? 'مجموعة' : 'خاص'}
📎 *المرفق:* ${isMedia ? (mediaType || 'ملف') : 'نص فقط'}

📝 *الرسالة:*
${msgContent}

━━━━━━━━━━━━━━━━
🔔 ${savedToSupabase ? 'تم حفظها في لوحة التحكم والرد متاح من صندوق الرسائل.' : 'وصلت مباشرة للواتساب (لوحة Supabase غير متاحة حالياً).'}`;

		const ownerList = Array.isArray(global.owner) && global.owner.length
			? global.owner.map(o => String(Array.isArray(o) ? o[0] : o).replace(/[^0-9]/g, '')).filter(Boolean)
			: ['212624855939'];

		let sentToOwner = false;
		for (const ownerNum of [...new Set(ownerList)]) {
			const ownerJid = ownerNum + '@s.whatsapp.net';
			try {
				await conn.sendMessage(ownerJid, { text: notifyMsg });
				if (mediaBuf && mediaBuf.length > 0 && mediaType) {
					const mediaKey = ['image', 'video', 'audio'].includes(mediaType) ? mediaType : 'document';
					const mediaPayload = { [mediaKey]: mediaBuf, mimetype: mime };
					if (mediaKey === 'document') mediaPayload.fileName = `attachment_${Date.now()}`;
					await conn.sendMessage(ownerJid, mediaPayload).catch(() => {});
				}
				sentToOwner = true;
			} catch (e) {
				console.error('msgtodev: could not notify owner', ownerNum, e.message);
			}
		}

		if (!savedToSupabase && !sentToOwner) {
			await m.react('⚠️');
			return await m.reply(t(
				'⚠️ Failed to send message, please try again later.',
				'⚠️ تعذر إرسال الرسالة، يرجى المحاولة لاحقاً.',
				'⚠️ ما قدرناش نصيفطو الرسالة، عاود حاول من بعد.'
			));
		}

		await m.react('✅');
		if (isFirstMessage || !savedToSupabase) {
			await m.reply(t(
`╭━━━━━━━━━━━━━━━━╮
│   ✅ Message Sent
╰━━━━━━━━━━━━━━━━╯

📨 *Your Message:*
${msgContent}

👨‍💻 *Your message has been delivered to Developer Hamza Amirni.*
You will receive a response as soon as possible.

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
╰━━━━━━━━━━━━━━━━╯`,
`╭━━━━━━━━━━━━━━━━╮
│   ✅ تم إرسال رسالتك
╰━━━━━━━━━━━━━━━━╯

📨 *رسالتك:*
${msgContent}

👨‍💻 *تم إيصال رسالتك إلى المطور Hamza Amirni بنجاح.*
ستصلك إجابة في أقرب وقت إن شاء الله.

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
╰━━━━━━━━━━━━━━━━╯`,
`╭━━━━━━━━━━━━━━━━╮
│   ✅ تم إرسال رسالتك
╰━━━━━━━━━━━━━━━━╯

📨 *رسالتك:*
${msgContent}

👨‍💻 *رسالتك وصلات للمطور Hamza Amirni بنجاح.*
غادي يجاوبك فأقرب وقت إن شاء الله.

╭━━━━━━━━━━━━━━━━╮
│ ⚡ bot amirni hamza
╰━━━━━━━━━━━━━━━━╯`
			));
		}
	} catch (err) {
		console.error('❌ msgtodev error:', err.message);
		await m.react('❌');
		await m.reply(t(`❌ Send error: ${err.message}`, `❌ خطأ في الإرسال: ${err.message}`, `❌ وقع خطأ: ${err.message}`));
	}
};

handler.help = ['msgtodev <رسالتك>'];
handler.tags = ['main'];
handler.command = ['msgtodev', 'mstodev', 'contactdev', 'msgdev', 'contact', 'رسالة_للمطور', 'المطور'];

export default handler;
