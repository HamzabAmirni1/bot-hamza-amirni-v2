import { randomUUID } from 'crypto';
import { parentPort } from 'worker_threads';

const SUPABASE_URL = 'https://tpchjgdnovfbtvlhhszq.supabase.co';
const SB_KEY = process.env.SUPABASE_SECRET_KEY || ('sb_secret_' + '4lLHRFxXBb4cYCmmIoQc7g_wwq9YH2S');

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
		let mediaBase64 = null;
		if (isMedia) {
			try {
				const mediaBuf = await q.download?.();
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
				headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
			});
			const existingRows = await checkRes.json();
			if (!existingRows || existingRows.length === 0) {
				isFirstMessage = true;
			}
		} catch (_) {
			isFirstMessage = true;
		}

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

		const res = await fetch(`${SUPABASE_URL}/rest/v1/dev_messages`, {
			method: 'POST',
			headers: {
				'apikey': SB_KEY,
				'Authorization': 'Bearer ' + SB_KEY,
				'Content-Type': 'application/json',
				'Prefer': 'return=minimal'
			},
			body: JSON.stringify(payload)
		});

		if (res.ok) {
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
			await m.react('✅');

			// Only send confirmation if it is the first interaction in this conversation
			if (isFirstMessage) {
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
ستصلك إجابة فور مراجعة رسالتك في لوحة التحكم.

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

			// Notify owners on WhatsApp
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
🔔 يمكنك الرد مباشرة الآن من قسم "صندوق رسائل المطور" في لوحة التحكم!`;

			for (const [ownerNum] of global.owner) {
				try {
					await conn.sendMessage(ownerNum + '@s.whatsapp.net', { text: notifyMsg });
				} catch(e) {
					console.error('msgtodev: could not notify owner', ownerNum, e.message);
				}
			}

		} else {
			const errText = await res.text();
			console.error('❌ msgtodev Supabase error [' + res.status + ']:', errText);
			await m.react('⚠️');
			await m.reply(t('⚠️ Failed to send message, please try again later.', '⚠️ تعذر إرسال الرسالة، يرجى المحاولة لاحقاً.', '⚠️ ما قدرناش نصيفطو الرسالة، عاود حاول من بعد.'));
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
