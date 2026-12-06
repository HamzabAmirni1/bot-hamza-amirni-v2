import PhoneNumber from 'awesome-phonenumber';

const SUPABASE_URL = 'https://cycwnsxylxanmwxeuqwj.supabase.co';
const SB_KEY = process.env.SUPABASE_SECRET_KEY || ('sb_secret_' + 'kIuxtP8sgRpgxSyg9rUlvg_o14ihoQi');

// Moroccan Mobile & Fixed Prefix Mapping based on ANRT specifications
const MOROCCAN_OPERATORS = [
	{ name: 'Maroc Telecom (IAM)', emoji: '🔴', prefixes: ['0600', '0606', '0607', '0608', '0610', '0611', '0612', '0613', '0614', '0615', '0616', '0617', '0618', '0620', '0621', '0622', '0623', '0624', '0628', '0636', '0637', '0638', '0639', '0641', '0642', '0643', '0648', '0650', '0651', '0652', '0653', '0654', '0655', '0658', '0659', '0661', '0662', '0666', '0667', '0668', '0670', '0671', '0672', '0673', '0676', '0677', '0678', '0679', '0682', '0688', '0696', '0697', '0700', '0701', '0702', '0707', '0708', '0761', '0762', '0766', '0767', '0768'] },
	{ name: 'Orange Maroc', emoji: '🟠', prefixes: ['0601', '0602', '0603', '0604', '0605', '0619', '0625', '0631', '0632', '0644', '0645', '0649', '0656', '0657', '0660', '0663', '0669', '0674', '0675', '0680', '0681', '0690', '0691', '0693', '0694', '0710', '0711', '0712', '0713', '0714', '0715', '0716', '0717', '0718', '0719', '0720', '0721', '0722', '0760', '0763', '0769', '0770', '0771', '0772', '0773', '0774'] },
	{ name: 'Inwi (Wana Corporate)', emoji: '🟣', prefixes: ['0609', '0626', '0627', '0629', '0630', '0633', '0634', '0635', '0640', '0646', '0647', '0684', '0687', '0689', '0692', '0695', '0698', '0699', '0703', '0704', '0705', '0706', '0709', '0764', '0765', '0775', '0776', '0777', '0778', '0779', '0780', '0781', '0782', '0783'] },
	{ name: 'Maroc Telecom (Fixe)', emoji: '☎️', prefixes: ['0520', '0521', '0522', '0523', '0524', '0526', '0528', '0530', '0531', '0532', '0533', '0534', '0535', '0536', '0537', '0538', '0539'] },
	{ name: 'Inwi (Fixe)', emoji: '☎️', prefixes: ['0529', '0550'] },
	{ name: 'Orange (Fixe)', emoji: '☎️', prefixes: ['0525', '0527'] }
];

const MOROCCAN_REGIONS = {
	'0522': 'الدار البيضاء الكبرى (Casablanca)',
	'0523': 'سطات، المحمدية، بنسليمان، برشيد',
	'0524': 'مراكش، الصويرة، ورزازات، آسفي',
	'0528': 'أكادير، العيون، الداخلة، كلميم، تارودانت',
	'0535': 'فاس، مكناس، تازة، إفران',
	'0536': 'وجدة، بركان، الناظور، تاوريرت',
	'0537': 'الرباط، سلا، تمارة، القنيطرة، الخميسات',
	'0539': 'طنجة، تطوان، العرائش، الحسيمة، أصيلة'
};

function getMoroccoOperator(cleanNum) {
	let local = cleanNum;
	if (local.startsWith('212')) local = '0' + local.slice(3);
	if (!local.startsWith('0')) local = '0' + local;
	const prefix4 = local.slice(0, 4);
	for (const op of MOROCCAN_OPERATORS) {
		if (op.prefixes.includes(prefix4)) return `${op.emoji} *${op.name}*`;
	}
	return '🇲🇦 شبكة اتصالات وطنية';
}

function getMoroccoRegion(cleanNum) {
	let local = cleanNum;
	if (local.startsWith('212')) local = '0' + local.slice(3);
	return MOROCCAN_REGIONS[local.slice(0, 4)] || 'المملكة المغربية 🇲🇦';
}

async function resolveJidToPhone(conn, rawJid) {
	if (!rawJid) return '';
	if (rawJid.endsWith('@lid')) {
		try {
			const pnJid = await conn.signalRepository?.lidMapping?.getPNForLID(rawJid);
			if (pnJid) return String(pnJid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
		} catch (_) {}
	}
	return String(rawJid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function extractWaBio(bioRes) {
	if (!bioRes) return null;
	if (Array.isArray(bioRes)) {
		const first = bioRes[0];
		if (!first) return null;
		if (typeof first.status === 'string') return first.status;
		if (first.status && typeof first.status.status === 'string') return first.status.status;
		return null;
	}
	if (typeof bioRes.status === 'string') return bioRes.status;
	if (bioRes.status && typeof bioRes.status.status === 'string') return bioRes.status.status;
	return null;
}

function isRealName(val, cleanPhone) {
	if (!val || typeof val !== 'string') return false;
	const trimmed = val.trim();
	if (!trimmed || trimmed.length < 2) return false;
	const digitsOnly = trimmed.replace(/[^0-9]/g, '');
	if (digitsOnly && (digitsOnly === cleanPhone || cleanPhone.endsWith(digitsOnly) || digitsOnly.endsWith(cleanPhone))) {
		return false;
	}
	return !/^\+?\d[\d\s\-()]+$/.test(trimmed);
}

async function lookupCallerDetails(conn, targetJid, cleanPhone, natCompact) {
	const foundNames = [];
	const seenLower = new Set();
	const addName = (label, name) => {
		if (!isRealName(name, cleanPhone)) return;
		const key = name.trim().toLowerCase();
		if (seenLower.has(key)) return;
		seenLower.add(key);
		foundNames.push({ label, name: name.trim() });
	};

	// 1. WhatsApp contact store + conn.getName + global.db
	try {
		const cObj = conn?.contacts?.[targetJid];
		if (cObj) {
			addName('واتساب (جهة اتصال)', cObj.verifiedName || cObj.name || cObj.notify);
		}
		const dbUser = global.db?.data?.users?.[targetJid];
		if (dbUser?.name) addName('قاعدة البوت', dbUser.name);

		if (typeof conn?.getName === 'function') {
			const gn = await Promise.resolve(conn.getName(targetJid)).catch(() => null);
			addName('واتساب', gn);
		}
	} catch (_) {}

	// 2. Supabase bot_users (checks pushName captured by any of our bots)
	const supaPromise = fetch(
		`${SUPABASE_URL}/rest/v1/bot_users?phone_number=eq.${cleanPhone}&select=name&limit=1`,
		{ headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }, signal: AbortSignal.timeout(4000) }
	)
		.then((r) => (r.ok ? r.json() : []))
		.then((rows) => {
			if (Array.isArray(rows) && rows[0]?.name) addName('سجل واتساب', rows[0].name);
		})
		.catch(() => {});

	// 3. WhatsApp Business Profile
	let bizInfo = null;
	const bizPromise = (typeof conn?.getBusinessProfile === 'function'
		? conn.getBusinessProfile(targetJid).catch(() => null)
		: Promise.resolve(null)
	).then((bp) => {
		if (bp && (bp.description || bp.category || bp.email || bp.address)) {
			bizInfo = bp;
		}
	});

	// 4. Optional Truecaller API if configured in env
	const tcToken = process.env.TRUECALLER_TOKEN;
	const tcPromise = tcToken
		? fetch(
			`https://search5-noneu.truecaller.com/v2/search?q=${cleanPhone}&countryCode=MA&type=4&encoding=json`,
			{
				headers: { Authorization: `Bearer ${tcToken}`, 'User-Agent': 'Truecaller/11.75.5 (Android;10)' },
				signal: AbortSignal.timeout(5000)
			}
		)
			.then((r) => (r.ok ? r.json() : null))
			.then((j) => {
				const d = j?.data?.[0];
				if (d?.name) addName('Truecaller', d.name);
			})
			.catch(() => {})
		: Promise.resolve();

	// 5. Public Web Mentions (DuckDuckGo HTML search for shops, companies, pages)
	const webMentions = [];
	const webQuery = `"${natCompact}" OR "${cleanPhone}"`;
	const webPromise = fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(webQuery)}`, {
		headers: {
			'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
			'Accept-Language': 'ar,fr;q=0.9,en;q=0.8'
		},
		signal: AbortSignal.timeout(5000)
	})
		.then((r) => (r.ok ? r.text() : ''))
		.then((html) => {
			if (!html) return;
			const titleRe = /<a[^>]+class="result__a"[^>]*>([\s\S]*?)<\/a>/g;
			const snipRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
			let m1, m2;
			while ((m1 = titleRe.exec(html)) !== null && webMentions.length < 3) {
				m2 = snipRe.exec(html);
				const title = m1[1].replace(/<[^>]+>/g, '').trim();
				const snip = m2 ? m2[1].replace(/<[^>]+>/g, '').trim() : '';
				if (title && !/truecaller|sync\.me|tellows|whocallsme/i.test(title)) {
					webMentions.push({ title, snip });
				}
			}
		})
		.catch(() => {});

	await Promise.all([supaPromise, bizPromise, tcPromise, webPromise]);
	return { foundNames, bizInfo, webMentions };
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
	let rawInput = (text || '').trim();

	if (m.mentionedJid && m.mentionedJid.length > 0 && /^@\d+$/.test(rawInput)) {
		rawInput = await resolveJidToPhone(conn, m.mentionedJid[0]);
	} else if (!rawInput && m.quoted) {
		rawInput = m.quoted.sender
			? await resolveJidToPhone(conn, m.quoted.sender)
			: (m.quoted.text || '');
	}

	if (!rawInput) {
		return m.reply(
			`📞 *كاشف هوية ومعلومات الأرقام (Truecaller Style)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`كشف الاسم (عند توفره)، صورة البروفايل، الشركة المشغلة، المدينة، حالة الواتساب والبزنس والبيو.\n\n` +
			`📌 *طريقة الاستعمال:*\n` +
			`← ${usedPrefix + command} 06xxxxxxxx\n` +
			`← ${usedPrefix + command} +2126xxxxxxxx\n` +
			`← أو قم بالرد (Reply) على رسالة أي شخص واكتب: *${usedPrefix + command}*\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('🔍');

	let clean = rawInput.replace(/[^0-9]/g, '');
	if (clean.startsWith('00')) clean = clean.slice(2);
	if (clean.startsWith('2120') && clean.length === 13) {
		clean = '212' + clean.slice(4);
	} else if (clean.startsWith('0') && clean.length === 10) {
		clean = '212' + clean.slice(1);
	}

	if (!clean || clean.length < 7) {
		await m.react('⚠️');
		return m.reply(`⚠️ الرقم غير واضح أو قصير جداً. مثال: \`${usedPrefix + command} 0624855939\``);
	}

	const pn = PhoneNumber('+' + clean);
	const pnData = pn?.toJSON?.() || {};
	const isValid = typeof pn?.isValid === 'function' ? pn.isValid() : !!pnData.valid;
	const countryCode = (typeof pn?.getRegionCode === 'function' ? pn.getRegionCode() : pnData.regionCode) || (clean.startsWith('212') ? 'MA' : 'Unknown');
	const intFormat = (typeof pn?.getNumber === 'function' ? pn.getNumber('international') : pnData.number?.international) || ('+' + clean);
	const natFormat = (typeof pn?.getNumber === 'function' ? pn.getNumber('national') : pnData.number?.national) || clean;
	const natCompact = clean.startsWith('212') ? ('0' + clean.slice(3)) : clean;
	const numType = (typeof pn?.getType === 'function' ? pn.getType() : pnData.type) || 'mobile';

	let operator = 'غير محدد';
	let location = 'غير محدد';
	if (clean.startsWith('212') || countryCode === 'MA') {
		operator = getMoroccoOperator(clean);
		location = getMoroccoRegion(clean);
	} else {
		operator = `شبكة دولية (${countryCode})`;
		location = countryCode;
	}

	let waStatus = '❌ غير مسجل في واتساب';
	let waBio = 'لا يوجد';
	let picUrl = null;
	let targetJid = `${clean}@s.whatsapp.net`;

	try {
		const onWa = await conn.onWhatsApp(targetJid);
		if (onWa && onWa.length > 0 && onWa[0].exists) {
			waStatus = '✅ متصل ومفعل على واتساب';
			targetJid = onWa[0].jid || targetJid;
			const [bioRes, ppRes] = await Promise.all([
				conn.fetchStatus(targetJid).catch(() => null),
				conn.profilePictureUrl(targetJid, 'image').catch(() => null)
			]);
			const parsedBio = extractWaBio(bioRes);
			if (parsedBio) waBio = parsedBio;
			if (ppRes) picUrl = ppRes;
		}
	} catch (_) {}

	const { foundNames, bizInfo, webMentions } = await lookupCallerDetails(conn, targetJid, clean, natCompact);

	const callerDisplay = foundNames.length > 0
		? foundNames.map((n) => `*${n.name}* _(${n.label})_`).join(' / ')
		: 'غير معروف (الرقم غير مسجل علناً أو في قاعدة البوت)';

	const typeLabel = numType === 'mobile'
		? '📱 هاتف محمول (Mobile)'
		: (numType === 'fixed-line' || numType === 'fixed_line' || numType === 'fixed-line-or-mobile')
			? '☎️ هاتف ثابت (Fixe)'
			: '📡 خط رقمي/افتراضي';

	let replyText =
		`📋 *هوية ومعلومات الرقم:* \`${intFormat}\`\n` +
		`━━━━━━━━━━━━━━━━━━━━\n` +
		`👤 *الاسم المكتشف:* ${callerDisplay}\n` +
		`🏷️ *الصيغة المحلية:* \`${natFormat}\`\n` +
		`🌍 *الدولة:* ${countryCode === 'MA' ? 'المغرب 🇲🇦' : countryCode}\n` +
		`📶 *المشغّل / الشركة:* ${operator}\n` +
		`📍 *المنطقة / المدينة:* ${location}\n` +
		`🔌 *نوع الخط:* ${typeLabel}\n` +
		`✔️ *صحة الرقم:* ${isValid ? 'رقم حقيقي وصحيح 🟢' : 'صيغة غير قياسية ⚠️'}\n` +
		`━━━━━━━━━━━━━━━━━━━━\n` +
		`💬 *حالة الواتساب:* ${waStatus}\n` +
		`📝 *الـ Bio / الحالة:* ${waBio}\n` +
		`🖼️ *الصورة الشخصية:* ${picUrl ? 'متوفرة (مرفقة أعلاه) 👤' : 'غير متوفرة أو مخفية'}`;

	if (bizInfo) {
		replyText += `\n\n🏢 *حساب أعمال (WhatsApp Business):*`;
		if (bizInfo.category) replyText += `\n• التخصص: ${bizInfo.category}`;
		if (bizInfo.description) replyText += `\n• الوصف: ${bizInfo.description.slice(0, 180)}`;
		if (bizInfo.address) replyText += `\n• العنوان: ${bizInfo.address}`;
	}

	if (webMentions.length > 0) {
		replyText += `\n\n🌐 *نتائج مرتبطة بالرقم في الويب:*`;
		webMentions.forEach((w, idx) => {
			replyText += `\n${idx + 1}. *${w.title}*` + (w.snip ? `\n   _${w.snip.slice(0, 140)}_` : '');
		});
	}

	replyText += `\n━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza*`;

	await m.react('✅');
	if (picUrl) {
		try {
			return await conn.sendMessage(m.chat, { image: { url: picUrl }, caption: replyText }, { quoted: m });
		} catch (_) {}
	}
	return m.reply(replyText);
};

handler.help = ['numinfo <رقم>'];
handler.tags = ['tools', 'search'];
handler.command = /^(numinfo|numberinfo|whoisnumber|caller|num|nmra|infonum|checknum|truecaller)$/i;

export default handler;
