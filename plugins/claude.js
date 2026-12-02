import { getSmartAIReply, askGeminiVision, isValidReply } from '../lib/gemini.js';
import { cleanAIResponse } from '../lib/ai.js';

async function askClaudeProvider(prompt, systemPrompt, timeoutMs = 12000) {
	const ctrl = new AbortController();
	const tid = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		// 1. Try DuckDuckGo DuckChat with Claude 3 Haiku
		const statusRes = await fetch('https://duckduckgo.com/duckchat/v1/status', {
			headers: {
				'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
				'x-vqd-accept': '1'
			},
			signal: ctrl.signal
		});
		const vqd = statusRes.headers.get('x-vqd-4');
		if (!vqd) throw new Error('No VQD');

		const chatRes = await fetch('https://duckduckgo.com/duckchat/v1/chat', {
			method: 'POST',
			headers: {
				'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
				'Content-Type': 'application/json',
				'x-vqd-4': vqd
			},
			body: JSON.stringify({
				model: 'claude-3-haiku-20240307',
				messages: [
					{ role: 'user', content: `${systemPrompt}\n\n${prompt}` }
				]
			}),
			signal: ctrl.signal
		});
		clearTimeout(tid);
		if (!chatRes.ok) throw new Error('DuckChat Claude HTTP ' + chatRes.status);

		const raw = await chatRes.text();
		let out = '';
		for (const line of raw.split('\n')) {
			if (line.startsWith('data: ') && !line.includes('[DONE]')) {
				try {
					const json = JSON.parse(line.slice(6));
					if (json.message) out += json.message;
				} catch (_) {}
			}
		}
		if (isValidReply(out)) return out.trim();
		throw new Error('Empty Claude response');
	} finally {
		clearTimeout(tid);
	}
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
	const quoted = m.quoted ? m.quoted : m;
	const mime = (quoted.msg || quoted).mimetype || '';
	const hasImage = mime && mime.startsWith('image');
	const promptText = (text || (!hasImage ? m.quoted?.text : '') || '').trim();

	if (!promptText && !hasImage) {
		return m.reply(
			`🧠 *مساعد Claude الذكي (.claude)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`نموذج ذكاء اصطناعي احترافي للتحليل العميق، البرمجة، الكتابة الإبداعية، وحل التمارين المعقدة.\n\n` +
			`📌 *طريقة الاستعمال:*\n` +
			`← ${usedPrefix + command} <سؤالك أو الكود أو النص>\n` +
			`← أو قم بالرد على صورة/كود واكتب: *${usedPrefix + command} اشرح هذا*\n\n` +
			`💡 *أمثلة:*\n` +
			`• \`${usedPrefix + command} اكتب كود Python لتحليل ملف CSV\`\n` +
			`• \`${usedPrefix + command} لخص الفرق بين الاقتصاد الكلي والجزئي\`\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('🧠');

	const systemPrompt =
		`أنت مساعد ذكي متقدم يعمل بأسلوب Claude (دقيق، تحليلي، منظم، وواضح جداً) ضمن بوت *Hamza Amirni*. ` +
		`أجب بنفس لغة المستخدم (الدارجة المغربية بالحروف العربية إذا كتب بالدارجة أو الأرابيزي، العربية الفصحى، الفرنسية، أو الإنجليزية). ` +
		`رتّب الجواب بعناوين واضحة (*عريض*) ونقاط (•) وتجنب تماماً روابط Markdown مثل [text](url).`;

	let answer = null;

	try {
		if (hasImage) {
			const imgBuf = await quoted.download();
			if (imgBuf && imgBuf.length > 200) {
				answer = await askGeminiVision(
					imgBuf,
					mime,
					promptText || 'حلّل هذه الصورة واشرح ما فيها بدقة ووضوح.',
					systemPrompt
				).catch(() => null);
			}
		}

		if (!answer) {
			answer = await Promise.any([
				askClaudeProvider(promptText, systemPrompt, 11000),
				getSmartAIReply(promptText, { systemPrompt, timeoutMs: 12000 }).then((r) => {
					if (!r) throw new Error('empty');
					return r;
				})
			]).catch(() => null);
		}

		if (!answer) {
			await m.react('❌');
			return m.reply('❌ الخدمة مشغولة حالياً، حاول مرة أخرى بعد لحظات.');
		}

		await m.react('✅');
		return m.reply(
			`🧠 *Claude Assistant*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n\n` +
			cleanAIResponse(answer) +
			`\n\n━━━━━━━━━━━━━━━━━━━━\n` +
			`⚡ *bot amirni hamza • @hamza_amirni_01*`
		);
	} catch (err) {
		await m.react('❌');
		return m.reply(`❌ خطأ: ${err.message}`);
	}
};

handler.help = ['claude <سؤال أو نص>'];
handler.tags = ['ai', 'tools'];
handler.command = /^(claude|sonnet|opus|كلود)$/i;

export default handler;
