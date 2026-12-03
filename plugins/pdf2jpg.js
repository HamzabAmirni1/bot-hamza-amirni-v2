import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import FormData from 'form-data';

const execFileAsync = promisify(execFile);
const BASE = 'https://api.ilovepdf.com';
const MAX_PAGES_PER_RUN = 12;

function parsePageRange(text) {
	const m = String(text || '').match(/(\d+)\s*[-:]\s*(\d+)/);
	if (m) {
		const start = Math.max(1, parseInt(m[1], 10));
		const end = Math.min(start + MAX_PAGES_PER_RUN - 1, Math.max(start, parseInt(m[2], 10)));
		return { first: start, last: end };
	}
	const single = String(text || '').match(/^\s*(\d+)\s*$/);
	if (single) {
		const p = Math.max(1, parseInt(single[1], 10));
		return { first: p, last: p };
	}
	return { first: 1, last: MAX_PAGES_PER_RUN };
}

async function convertWithPdftoppm(pdfPath, outPrefix, first, last) {
	await execFileAsync(
		'pdftoppm',
		['-jpeg', '-r', '130', '-f', String(first), '-l', String(last), pdfPath, outPrefix],
		{ timeout: 45000, maxBuffer: 8 * 1024 * 1024 }
	);
	const dir = path.dirname(outPrefix);
	const base = path.basename(outPrefix);
	const files = fs
		.readdirSync(dir)
		.filter((f) => f.startsWith(base + '-') && /\.jpe?g$/i.test(f))
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
		.map((f) => path.join(dir, f));
	return files;
}

async function convertWithIlovepdf(filePath, outputZip) {
	const pageRes = await axios.get('https://www.ilovepdf.com/pdf_to_jpg', {
		headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36' },
		timeout: 15000
	});
	const match = pageRes.data.match(/"token":"([^"]+)"/);
	if (!match) throw new Error('Unable to obtain public token.');
	const token = match[1];

	const startRes = await axios.get(`${BASE}/v1/start/pdfjpg`, {
		headers: { Authorization: `Bearer ${token}` },
		timeout: 15000
	});
	const server = `https://${startRes.data.server}`;
	const task = startRes.data.task;

	const upForm = new FormData();
	upForm.append('task', task);
	upForm.append('file', fs.createReadStream(filePath), path.basename(filePath));
	const upRes = await axios.post(`${server}/v1/upload`, upForm, {
		headers: { Authorization: `Bearer ${token}`, ...upForm.getHeaders() },
		timeout: 25000
	});
	const serverFilename = upRes.data.server_filename;

	const procForm = new FormData();
	procForm.append('task', task);
	procForm.append('tool', 'pdfjpg');
	procForm.append('pdfjpg_mode', 'pages');
	procForm.append('dpi', '150');
	procForm.append('output_filename', '{filename}_page');
	procForm.append('packaged_filename', 'pdf-pages');
	procForm.append('files[0][server_filename]', serverFilename);
	procForm.append('files[0][filename]', path.basename(filePath));
	await axios.post(`${server}/v1/process`, procForm, {
		headers: { Authorization: `Bearer ${token}`, ...procForm.getHeaders() },
		timeout: 30000
	});

	const dlRes = await axios.get(`${server}/v1/download/${task}`, {
		headers: { Authorization: `Bearer ${token}` },
		responseType: 'arraybuffer',
		timeout: 30000
	});
	fs.writeFileSync(outputZip, dlRes.data);
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
	const q = m.quoted ? m.quoted : m;
	const mime = (q.msg || q).mimetype || '';
	const docName = (q.msg || q)?.fileName || (q.msg || q)?.title || '';
	const isPdf = /pdf/i.test(mime) || /\.pdf$/i.test(docName);

	if (!isPdf) {
		return m.reply(
			`🖼️ *محول PDF إلى صور (.pdf2img)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`صيفط ملف PDF مع الأمر أو جاوب (Reply) عليه بـ:\n` +
			`← \`${usedPrefix + command}\` (أول 12 صفحة مباشرة كصور)\n` +
			`← \`${usedPrefix + command} 13-24\` (لتحديد أرقام الصفحات)\n` +
			`← \`${usedPrefix + command} 5\` (لتحويل صفحة واحدة فقط)\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('⏳');
	await m.reply('⏳ *جاري تحويل صفحات الـ PDF إلى صور وإرسالها...*');

	if (!fs.existsSync('./tmp')) fs.mkdirSync('./tmp', { recursive: true });
	const stamp = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
	const pdfPath = `./tmp/src_${stamp}.pdf`;
	const outPrefix = `./tmp/page_${stamp}`;
	const outputZip = `./tmp/pdf2jpg_${stamp}.zip`;
	let generatedImgs = [];

	try {
		const buffer = await q.download();
		if (!buffer || buffer.length < 100) {
			throw new Error('تعذر تحميل ملف PDF من واتساب.');
		}
		if (buffer.length > 35 * 1024 * 1024) {
			throw new Error('حجم ملف PDF كبير جداً (الحد الأقصى 35 MB لتجنب توقف البوت).');
		}
		fs.writeFileSync(pdfPath, buffer);

		const { first, last } = parsePageRange(text);

		try {
			generatedImgs = await convertWithPdftoppm(pdfPath, outPrefix, first, last);
		} catch (localErr) {
			console.warn('[pdf2jpg] pdftoppm unavailable/failed, trying ilovepdf fallback:', localErr.message);
			await convertWithIlovepdf(pdfPath, outputZip);
			await conn.sendFile(
				m.chat,
				outputZip,
				'pdf-pages.zip',
				`✅ *تم تحويل ملف PDF إلى صور JPG!*\nملف ZIP يحتوي على جميع الصفحات.`,
				m
			);
			await m.react('✅');
			return;
		}

		if (!generatedImgs.length) {
			throw new Error(`لم يتم العثور على صفحات في النطاق (${first}-${last}).`);
		}

		for (let i = 0; i < generatedImgs.length; i++) {
			const imgPath = generatedImgs[i];
			const pageNum = first + i;
			const caption = i === 0
				? `🖼️ *صفحة ${pageNum}* (${generatedImgs.length} صور محولة)`
				: `📄 صفحة ${pageNum}`;
			await conn.sendMessage(
				m.chat,
				{ image: fs.readFileSync(imgPath), caption },
				{ quoted: i === 0 ? m : undefined }
			);
			// Yield briefly to keep event loop responsive
			await new Promise((r) => setTimeout(r, 350));
		}

		await m.react('✅');
	} catch (e) {
		console.error('[pdf2jpg Error]:', e);
		await m.react('❌');
		return m.reply(`❌ تعذر تحويل ملف PDF:\n${e.message || e}`);
	} finally {
		try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (_) {}
		try { if (fs.existsSync(outputZip)) fs.unlinkSync(outputZip); } catch (_) {}
		for (const f of generatedImgs) {
			try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
		}
	}
};

handler.help = ['pdf2img', 'pdf2jpg'];
handler.command = /^(pdf2jpg|pdf2img|pdftoimg|pdftojpg|pdfimg)$/i;
handler.tags = ['tools', 'converter'];
handler.limit = false;

export default handler;
