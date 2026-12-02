import { askGeminiVision, getSmartAIReply } from '../lib/gemini.js';
import { cleanAIResponse } from '../lib/ai.js';
import axios from 'axios';

async function fetchWikipediaSummary(query) {
	if (!query) return null;
	for (const lang of ['ar', 'fr', 'en']) {
		try {
			const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&format=json`;
			const sRes = await fetch(searchUrl, {
				headers: { 'User-Agent': 'BotHamzaAmirni/2.5' },
				signal: AbortSignal.timeout(5000)
			});
			if (!sRes.ok) continue;
			const sJson = await sRes.json();
			const title = sJson?.query?.search?.[0]?.title;
			if (!title) continue;

			const sumUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;
			const r = await fetch(sumUrl, {
				headers: { 'User-Agent': 'BotHamzaAmirni/2.5' },
				signal: AbortSignal.timeout(5000)
			});
			if (!r.ok) continue;
			const data = await r.json();
			if (data?.extract && data.extract.length > 30) {
				return { title: data.title || title, extract: data.extract, lang };
			}
		} catch (_) {}
	}
	return null;
}

async function fetchWebSnippets(query) {
	if (!query) return [];
	const results = [];
	try {
		const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
			headers: {
				'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
				'Accept-Language': 'ar,fr;q=0.9,en;q=0.8'
			},
			signal: AbortSignal.timeout(7000)
		});
		if (!res.ok) return results;
		const html = await res.text();
		const titleRe = /<a[^>]+class="result__a"[^>]*>([\s\S]*?)<\/a>/g;
		const snipRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
		let m1, m2;
		while ((m1 = titleRe.exec(html)) !== null && results.length < 4) {
			m2 = snipRe.exec(html);
			const title = m1[1].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
			const snippet = m2 ? m2[1].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim() : '';
			if (title && snippet) {
				results.push({ title, snippet });
			}
		}
	} catch (_) {}
	return results;
}

async function fallbackOcrText(imgBuffer) {
	try {
		const fd = new (await import('form-data')).default();
		fd.append('base64Image', 'data:image/jpeg;base64,' + imgBuffer.toString('base64'));
		fd.append('language', 'ara');
		fd.append('isOverlayRequired', 'false');
		const ocrRes = await axios.post('https://api.ocr.space/parse/image', fd, {
			headers: { ...fd.getHeaders(), apikey: 'helloworld' },
			timeout: 15000
		});
		return ocrRes.data?.ParsedResults?.[0]?.ParsedText?.trim() || '';
	} catch (_) {
		return '';
	}
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
	const quoted = m.quoted ? m.quoted : m;
	const mime = (quoted.msg || quoted).mimetype || '';

	if (!mime || !mime.startsWith('image')) {
		return m.reply(
			`🔍 *البحث الذكي عن محتوى الصور (.searchimg)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`أرسل أي صورة وسيفحصها البوت ويجمع لك جميع المعلومات والشروحات والنتائج مكتوبة مباشرة داخل واتساب (بدون روابط خارجية — يشتغل حتى بـ *6 وبدون إنترنت للمواقع).\n\n` +
			`📌 *طريقة الاستعمال:*\n` +
			`1. أرسل صورة مع كتابة: *${usedPrefix + command}*\n` +
			`2. أو قم بالرد (Reply) على أي صورة واكتب: *${usedPrefix + command}*\n` +
			`3. ويمكنك إضافة سؤال مع الصورة: *${usedPrefix + command} شنو هاد الشي وفين كاين؟*\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('🔍');
	await m.reply('⏳ *جاري فحص الصورة واستخراج جميع المعلومات من الويب مباشرة هنا...*');

	let imgBuffer = null;
	try {
		imgBuffer = await quoted.download();
	} catch (_) {
		await m.react('❌');
		return m.reply('❌ تعذر تحميل الصورة من واتساب. حاول مجدداً.');
	}

	if (!imgBuffer || imgBuffer.length < 300) {
		await m.react('❌');
		return m.reply('❌ ملف الصورة غير صالح.');
	}

	const visionSystem =
		`أنت محرك بحث بصري وموسوعة شاملة لمستخدمي واتساب الذين لا يملكون إنترنت لفتح المواقع الخارجية. ` +
		`مهمتك إعطاء المستخدم كل المعلومات الكافية مباشرة في النص دون وضع أي روابط أو URLs. ` +
		`في السطر الأول بالضبط اكتب:\nQUERY: <كلمة أو جملة بحث قصيرة ودقيقة تصف اسم الشيء/الشخص/المنتج/المكان بالإنجليزية أو العربية>\n` +
		`ثم اكتب تقريراً شاملاً ومرتباً بالعربية (أو الدارجة الواضحة) يشرح كل التفاصيل: الاسم الكامل، الوصف، الأصل أو العلامة التجارية، الاستخدامات أو المعلومات التاريخية/العلمية، وإجابة سؤال المستخدم إن وجد.`;

	const visionPrompt = text
		? `افحص هذه الصورة وأجب عن سؤال المستخدم التالي بالتفصيل: "${text}"`
		: `افحص هذه الصورة بدقة وتعرّف على ما فيها (شخصية، منتج، مكان، نص، حيوان، أو أي عنصر) واعطني كل المعلومات الكاملة عنه مباشرة في النص بدون روابط.`;

	let aiAnalysis = '';
	let searchQuery = text || '';

	try {
		const rawVision = await askGeminiVision(imgBuffer, mime, visionPrompt, visionSystem);
		if (rawVision) {
			const qMatch = rawVision.match(/^QUERY:\s*(.+)$/im);
			if (qMatch) {
				searchQuery = qMatch[1].trim();
				aiAnalysis = rawVision.replace(/^QUERY:\s*.+\n?/im, '').trim();
			} else {
				aiAnalysis = rawVision.trim();
			}
		}
	} catch (_) {
		// Fallback to OCR if Gemini Vision failed
		const ocrTxt = await fallbackOcrText(imgBuffer);
		if (ocrTxt) {
			searchQuery = ocrTxt.split('\n')[0].slice(0, 80);
			aiAnalysis = `📝 *النص المستخرج من الصورة:*\n${ocrTxt}\n\n` +
				(await getSmartAIReply(`اشرح ولخّص المعلومات المتعلقة بهذا النص:\n${ocrTxt}`).catch(() => '') || '');
		}
	}

	// Fetch real encyclopedic & web search text snippets directly on server (NO links shown to user)
	const [wiki, webSnippets] = await Promise.all([
		fetchWikipediaSummary(searchQuery),
		fetchWebSnippets(searchQuery)
	]);

	if (!aiAnalysis && !wiki && webSnippets.length === 0) {
		await m.react('❌');
		return m.reply('❌ تعذر التعرف على الصورة حالياً، حاول بصورة أوضح أو أضف وصفاً مع الأمر.');
	}

	let msg = `🔍 *نتائج البحث الشاملة عن الصورة:*\n━━━━━━━━━━━━━━━━━━━━\n`;

	if (aiAnalysis) {
		msg += `\n🧠 *التحليل والمعلومات التفصيلية:*\n${cleanAIResponse(aiAnalysis)}\n`;
	}

	if (wiki) {
		msg += `\n📚 *معلومات موسوعية (${wiki.title}):*\n${wiki.extract.slice(0, 550)}${wiki.extract.length > 550 ? '...' : ''}\n`;
	}

	if (webSnippets.length > 0) {
		msg += `\n🌐 *مقتطفات من نتائج البحث في الويب:*\n`;
		webSnippets.forEach((s, i) => {
			msg += `\n*${i + 1}. ${s.title}*\n💬 ${s.snippet}\n`;
		});
	}

	// Strip any stray URLs so *6 users never receive unusable raw links
	msg = msg.replace(/https?:\/\/\S+/gi, '').replace(/\n{3,}/g, '\n\n').trim();
	msg += `\n━━━━━━━━━━━━━━━━━━━━\n⚡ *bot amirni hamza • كل المعلومات مباشرة بدون الحاجة لفتح مواقع*`;

	await m.react('✅');
	return m.reply(msg);
};

handler.help = ['searchimg', 'googlelens'];
handler.tags = ['tools', 'search'];
handler.command = /^(searchimg|reverseimg|googlelens|lens|قلب)$/i;

export default handler;
