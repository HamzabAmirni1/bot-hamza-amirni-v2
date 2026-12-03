/**
 * plugins/block.js — Block / Unblock / List Blocked Users on WhatsApp
 * Works via mention, reply, phone number (including 06/07 Moroccan format), or inside a private chat.
 */

function normalizePhoneInput(rawText) {
	if (!rawText) return '';
	let digits = String(rawText).replace(/[^\d+]/g, '').replace(/^\+/, '');
	if (!digits) return '';
	if (digits.startsWith('00')) digits = digits.slice(2);
	// Convert Moroccan local format 05/06/07XXXXXXXX -> 2125/6/7XXXXXXXX
	if (/^0[5-7]\d{8}$/.test(digits)) {
		digits = '212' + digits.slice(1);
	}
	if (digits.length < 7 || digits.length > 15) return '';
	return `${digits}@s.whatsapp.net`;
}

async function resolveWhatsAppJid(jid, conn) {
	if (!jid) return '';
	let target = conn.decodeJid ? conn.decodeJid(jid) : jid;

	if (target.endsWith('@lid')) {
		try {
			if (typeof conn.getJid === 'function') {
				const mapped = conn.getJid(target);
				if (mapped && !mapped.endsWith('@lid')) target = mapped;
			}
		} catch (_) {}
	}

	if (target.endsWith('@lid') && conn.signalRepository?.lidMapping?.getPNForLID) {
		try {
			const pn = await conn.signalRepository.lidMapping.getPNForLID(target);
			if (pn && !pn.endsWith('@lid')) {
				target = conn.decodeJid ? conn.decodeJid(pn) : pn;
			}
		} catch (_) {}
	}

	if (target.includes(':')) {
		const [num, domain] = target.split('@');
		target = `${num.split(':')[0]}@${domain || 's.whatsapp.net'}`;
	}

	return target;
}

let handler = async (m, { conn, text, command, usedPrefix, isOwner }) => {
	const userLang = global.db?.data?.users?.[m.sender]?.language || 'darija';
	const t = (en, ar, da) => (userLang === 'english' ? en : userLang === 'arabic' ? ar : da);

	if (!(isOwner || m.isOwner || m.fromMe)) {
		return m.reply(t(
			'❌ This command is reserved for the bot owner only.',
			'❌ هذا الأمر مخصص لمالك البوت فقط.',
			'❌ هاد الأمر خاص غير بمالك البوت.'
		));
	}

	// ─── List all WhatsApp blocked numbers ───
	if (/^(blocklist|listblock)$/i.test(command)) {
		try {
			const list = await conn.fetchBlocklist();
			if (!Array.isArray(list) || list.length === 0) {
				return m.reply(t(
					'✅ Your WhatsApp block list is currently empty.',
					'✅ قائمة الحظر في واتساب فارغة حالياً.',
					'✅ لائحة البلوك فـ واتساب خاوية دابا، ما مبلوكي حتى واحد.'
				));
			}

			const maxShow = 60;
			const shown = list.slice(0, maxShow);
			const lines = shown.map((jid, i) => {
				const num = String(jid).split('@')[0].split(':')[0];
				return `${i + 1}. +${num}`;
			});
			const extra = list.length > maxShow ? `\n... +${list.length - maxShow}` : '';

			return m.reply(
				`${t('🚫 *WhatsApp Block List*', '🚫 *قائمة المحظورين في واتساب*', '🚫 *لائحة اللي مبلوكين فـ واتساب*')} (${list.length})\n` +
				`━━━━━━━━━━━━━━━━\n` +
				`${lines.join('\n')}${extra}\n` +
				`━━━━━━━━━━━━━━━━\n` +
				t(
					`💡 To unblock: *${usedPrefix}unblock <number>*`,
					`💡 لفك الحظر: *${usedPrefix}unblock <الرقم>*`,
					`💡 باش تحيد البلوك: *${usedPrefix}unblock النمرة*`
				)
			);
		} catch (e) {
			return m.reply(t(
				`❌ Failed to fetch WhatsApp block list: ${e?.message || e}`,
				`❌ تعذر جلب قائمة الحظر: ${e?.message || e}`,
				`❌ ما قدرتش نجبد لائحة البلوك: ${e?.message || e}`
			));
		}
	}

	const isUnblock = /^(unblock|unbloki|unblok)$/i.test(command);
	const action = isUnblock ? 'unblock' : 'block';

	// ─── Determine target JID: number > mention > quoted > private chat ───
	let rawTarget = normalizePhoneInput(text);
	if (!rawTarget && m.mentionedJid?.[0]) rawTarget = m.mentionedJid[0];
	if (!rawTarget && m.quoted?.sender) rawTarget = m.quoted.sender;
	if (!rawTarget && !m.isGroup && m.chat && !m.chat.endsWith('@g.us')) rawTarget = m.chat;

	if (!rawTarget) {
		return m.reply(t(
			`❌ *Specify the user to ${action}:*\n\n` +
			`• Reply to their message: *${usedPrefix + command}*\n` +
			`• Mention them in a group: *${usedPrefix + command} @user*\n` +
			`• Write the number: *${usedPrefix + command} +212612345678*\n` +
			`• Or use directly inside their private chat.`,
			`❌ *حدد الشخص لـ ${isUnblock ? 'فك الحظر' : 'الحظر'}:*\n\n` +
			`• رد على رسالته بـ: *${usedPrefix + command}*\n` +
			`• منشنه في المجموعة: *${usedPrefix + command} @user*\n` +
			`• اكتب الرقم: *${usedPrefix + command} +212612345678*\n` +
			`• أو استعمل الأمر داخل محادثته الخاصة مباشرة.`,
			`❌ *حدد الشخص اللي بغيتي ${isUnblock ? 'تحيد ليه البلوك' : 'تبلوكيه'}:*\n\n` +
			`• ريبوندي على الميساج ديالو بـ: *${usedPrefix + command}*\n` +
			`• طاقيه فالكروب: *${usedPrefix + command} @user*\n` +
			`• كتب النمرة نيشان: *${usedPrefix + command} 0612345678*\n` +
			`• ولا كتب *${usedPrefix + command}* نيشان فالبريفي ديالو.`
		));
	}

	if (rawTarget.endsWith('@g.us') || rawTarget.endsWith('@newsletter') || rawTarget.endsWith('@broadcast')) {
		return m.reply(t(
			'❌ You can only block or unblock individual WhatsApp users, not groups or channels.',
			'❌ يمكنك حظر أو فك حظر المستخدمين فقط، وليس المجموعات أو القنوات.',
			'❌ تقدر تبلوكي غير الأشخاص فـ واتساب، ماشي الكروبات ولا القنوات.'
		));
	}

	const targetJid = await resolveWhatsAppJid(rawTarget, conn);
	const botSelfJid = await resolveWhatsAppJid(conn.user?.jid || conn.user?.id || '', conn);
	const targetDigits = targetJid.split('@')[0].split(':')[0];
	const botDigits = botSelfJid.split('@')[0].split(':')[0];

	if (!targetJid || (botDigits && targetDigits === botDigits)) {
		return m.reply(t(
			'❌ You cannot block or unblock the bot itself.',
			'❌ لا يمكن حظر رقم البوت نفسه.',
			'❌ ما يمكنش تبلوكي النمرة ديال البوت راسو.'
		));
	}

	try {
		await conn.updateBlockStatus(targetJid, action);
	} catch (e) {
		const lidHint = targetJid.endsWith('@lid')
			? t(
				`\n💡 This contact uses a WhatsApp LID. Try passing their phone number: *${usedPrefix + command} +2126...*`,
				`\n💡 هذا الحساب يستخدم معرف LID. جرب كتابة رقمه مباشرة: *${usedPrefix + command} +2126...*`,
				`\n💡 هاد الكونط خدام بـ LID، جرب تكتب نمرتو نيشان: *${usedPrefix + command} 06...*`
			)
			: '';
		return m.reply(
			t(
				`❌ Failed to ${action} +${targetDigits}: ${e?.message || e}`,
				`❌ فشل تنفيذ العملية على +${targetDigits}: ${e?.message || e}`,
				`❌ وقع مشكل فـ ${isUnblock ? 'فك البلوك' : 'البلوك'} على +${targetDigits}: ${e?.message || e}`
			) + lidHint
		);
	}

	const displayTag = targetJid.endsWith('@s.whatsapp.net') ? `+${targetDigits} (@${targetDigits})` : `@${targetDigits}`;
	const mentions = targetJid ? [targetJid] : [];

	if (isUnblock) {
		return conn.reply(
			m.chat,
			t(
				`✅ *Unblocked on WhatsApp:* ${displayTag}\nThey can now message and call you normally.`,
				`✅ *تم فك الحظر في واتساب عن:* ${displayTag}\nيمكنه الآن مراسلتك والاتصال بك بشكل طبيعي.`,
				`✅ *تحيد البلوك فـ واتساب على:* ${displayTag}\nدابا يقدر يصيفط ليك ميساجات ويعيط ليك عادي.`
			),
			m,
			{ mentions }
		);
	}

	return conn.reply(
		m.chat,
		t(
			`🚫 *Blocked on WhatsApp:* ${displayTag}\nThey can no longer message or call this WhatsApp.\n\n💡 To unblock later: *${usedPrefix}unblock ${targetDigits}*`,
			`🚫 *تم الحظر في واتساب:* ${displayTag}\nلن يتمكن من مراسلتك أو الاتصال بك بعد الآن.\n\n💡 لفك الحظر لاحقاً: *${usedPrefix}unblock ${targetDigits}*`,
			`🚫 *تبلوكا فـ واتساب:* ${displayTag}\nما غاديش باقي يقدر يصيفط ليك ولا يعيط ليك فهاد الواتساب.\n\n💡 إلا بغيتي تحيد ليه البلوك من بعد: *${usedPrefix}unblock ${targetDigits}*`
		),
		m,
		{ mentions }
	);
};

handler.help = ['block', 'unblock', 'blocklist'];
handler.tags = ['owner'];
handler.command = /^(block|unblock|bloki|unbloki|blok|unblok|blocklist|listblock)$/i;
handler.owner = true;

export default handler;
