import { getSmartAIReply, askGeminiVision } from '../lib/gemini.js';

const handler = async (m, { conn, text, usedPrefix, command }) => {
	const quoted = m.quoted ? m.quoted : m;
	const mime = (quoted.msg || quoted).mimetype || '';

	let itemQuery = text || '';
	let imgBuf = null;

	if (mime && mime.startsWith('image')) {
		await m.react('🔍');
		await m.reply('📸 *جاري فحص صورة المنتج وتحديد الموديل ومقارنة الأسعار في المغرب والعالم...*');
		try {
			imgBuf = await quoted.download();
		} catch (_) {}
	} else if (!itemQuery && m.quoted?.text) {
		itemQuery = m.quoted.text;
	}

	if (!itemQuery && !mime) {
		return m.reply(
			`🏷️ *كاشف أسعار المنتجات والسلع (.pricepic)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`صيفط تصويرة ديال أي منتج (سبرديلة، حوايج، تليفون، بيسي، ساعة، ريحة...) والبوت يجبد ليك سميتو وثمنو فـ المغرب (جديد ومستعمل) وفين كايتباع.\n\n` +
			`📌 *طريقة الاستعمال:*\n` +
			`1. أرسل صورة مع كتابة: *${usedPrefix + command}*\n` +
			`2. أو قم بالرد (Reply) على أي صورة واكتب: *${usedPrefix + command}*\n` +
			`3. أو اكتب اسم المنتج مباشرة:\n` +
			`← \`${usedPrefix + command} iPhone 14 Pro Max 256GB\`\n` +
			`← \`${usedPrefix + command} Nike Air Jordan 4 Retro\`\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('💰');

	const systemPrompt =
		`أنت خبير أسعار وتسوق محترف في السوق المغربي (e-commerce, Avito, Marjane, Derb Ghallef, Jumia, Electroplanet) والأسواق العالمية. ` +
		`المستخدم يسأل عن سعر وقيمة منتج معين سواء من خلال صورته أو اسمه. ` +
		`قم بإعداد تقرير تسعير شامل ومرتب بالدارجة المغربية المفهومة مع العربية الفصحى يتضمن:\n` +
		`1. 🏷️ اسم وموديل المنتج بدقة والماركة المصنعة.\n` +
		`2. 🇲🇦 السعر التقريبي في المغرب بالدرهم (MAD):\n` +
		`   - ثمن الجديد (Neuf / Emballé).\n` +
		`   - ثمن المستعمل النقي (Occasion / Bon état).\n` +
		`3. 💵 السعر العالمي بالدولار ($) أو الأورو (€).\n` +
		`4. 🛒 أشهر أماكن الشراء في المغرب (متاجر رسمية، أسواق معروفة، مواقع).\n` +
		`5. ⚠️ نصائح التحقق من الأصلي (Original) وتجنب التقليد (Fake / الشينوا).\n` +
		`كن دقيقاً وواقعياً في أثمنة السوق المغربي الحالية.`;

	const userPrompt = itemQuery
		? `ما هو السعر التقريبي وتفاصيل المنتج التالي في السوق المغربي والعالمي: "${itemQuery}"؟`
		: `ما هو اسم ومواصفات وثمن هذا المنتج التقديري جديد ومستعمل بالدرهم المغربي؟`;

	try {
		let reply = null;
		if (imgBuf && imgBuf.length > 500) {
			const visionPrompt = itemQuery
				? `تعرّف على المنتج الظاهر في هذه الصورة مع الأخذ بعين الاعتبار الوصف التالي "${itemQuery}"، وقدّم تقرير تسعير مفصل في السوق المغربي والعالمي.`
				: `تعرّف بدقة على المنتج الظاهر في هذه الصورة (الاسم، الماركة، الموديل، المواصفات) وقدّم سعره التقديري في المغرب (جديد ومستعمل بالدرهم) والسعر العالمي وأين يباع.`;
			reply = await askGeminiVision(imgBuf, mime, visionPrompt, systemPrompt).catch(() => null);
		}
		if (!reply) {
			reply = await getSmartAIReply(userPrompt, { systemPrompt });
		}
		if (!reply) throw new Error('الخدمة مشغولة حالياً');
		await m.react('✅');

		const cleanReply = reply.replace(/https?:\/\/\S+/gi, '').trim();
		return m.reply(
			`💰 *تقرير تسعير وقيمة المنتج:*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			cleanReply +
			`\n━━━━━━━━━━━━━━━━━━━━\n` +
			`⚡ *bot amirni hamza • تسوق بذكاء وبأحسن ثمن*`
		);
	} catch (err) {
		await m.react('❌');
		return m.reply(`❌ تعذر جلب السعر حالياً: ${err.message}`);
	}
};

handler.help = ['pricepic <صورة أو اسم منتج>'];
handler.tags = ['shopping', 'tools'];
handler.command = /^(pricepic|price|thaman|chhal|ثمن|شحال)$/i;

export default handler;
