/**
 * plugins/stickersound.js — Convert Video into Sticker + Sound (PTT) or Round Video Note (PTV)
 * Note: WhatsApp's native WebP sticker format does not allow embedded audio tracks,
 * so `.stickersawt` / `.sswt` sends the animated sticker paired with its voice note,
 * while `.ptv` / `.svid` sends a circular video note that plays with sound inside chat.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { writeExif } from '../lib/exif.js';

const execFileAsync = promisify(execFile);
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for Koyeb worker RAM

async function cleanupFiles(paths = []) {
	for (const p of paths) {
		if (!p) continue;
		await fs.unlink(p).catch(() => {});
	}
}

async function extractVoiceNoteOgg(inputPath, outputPath) {
	await execFileAsync(
		'ffmpeg',
		[
			'-y',
			'-i', inputPath,
			'-vn',
			'-t', '30',
			'-c:a', 'libopus',
			'-b:a', '96k',
			'-vbr', 'on',
			outputPath
		],
		{ timeout: 30000, maxBuffer: 1024 * 1024 }
	);
	return fs.readFile(outputPath);
}

async function convertToSquarePtvMp4(inputPath, outputPath) {
	await execFileAsync(
		'ffmpeg',
		[
			'-y',
			'-i', inputPath,
			'-t', '30',
			'-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=480:480",
			'-c:v', 'libx264',
			'-preset', 'veryfast',
			'-crf', '28',
			'-pix_fmt', 'yuv420p',
			'-c:a', 'aac',
			'-b:a', '96k',
			'-movflags', '+faststart',
			outputPath
		],
		{ timeout: 45000, maxBuffer: 1024 * 1024 }
	);
	return fs.readFile(outputPath);
}

let handler = async (m, { conn, text, command, usedPrefix }) => {
	const userLang = global.db?.data?.users?.[m.sender]?.language || 'darija';
	const t = (en, ar, da) => (userLang === 'english' ? en : userLang === 'arabic' ? ar : da);

	const q = m.quoted ? m.quoted : m;
	const mime = (q.msg || q).mimetype || q.mediaType || '';

	if (!/video/i.test(mime)) {
		return m.reply(t(
			`🎬 *Video to Sticker with Sound*\n\n` +
			`Reply to or send a video with one of these commands:\n` +
			`• *${usedPrefix}sswt* / *${usedPrefix}stickersound* → Animated sticker + voice note (PTT)\n` +
			`• *${usedPrefix}svid* / *${usedPrefix}ptv* → Round video note with sound\n\n` +
			`💡 _You can also add pack name: ${usedPrefix + command} Pack|Author_`,
			`🎬 *تحويل فيديو إلى ستيكر بالصوت*\n\n` +
			`رد على أي فيديو أو أرسله مع أحد الأوامر:\n` +
			`• *${usedPrefix}sswt* / *${usedPrefix}stickersound* ← ملصق متحرك + رسالة صوتية مرفقة\n` +
			`• *${usedPrefix}svid* / *${usedPrefix}ptv* ← فيديو دائري يشتغل بالصوت داخل المحادثة\n\n` +
			`💡 _يمكنك إضافة اسم الحزمة: ${usedPrefix + command} الاسم|المؤلف_`,
			`🎬 *تحويل الفيديو إلى ستيكر بالصوت*\n\n` +
			`صيفط فيديو ولا ريبوندي عليه بواحد من هاد الأوامر:\n` +
			`• *${usedPrefix}sswt* ولا *${usedPrefix}stickersawt* ← كيعطيك ستيكر متحرك + أوديو الصوت ديالو تحته\n` +
			`• *${usedPrefix}svid* ولا *${usedPrefix}ptv* ← فيديو داير بحال ستيكر كيخدم بالصوت فالشات\n\n` +
			`💡 _تقدر تزيد سمية الباك: ${usedPrefix + command} Hamza|Bot_`
		));
	}

	const isPtvMode = /^(ptv|svid|vsticker|videosticker|circle)$/i.test(command);
	const tmpPrefix = join(tmpdir(), `sswt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
	const tmpIn = `${tmpPrefix}.mp4`;
	const tmpOgg = `${tmpPrefix}.ogg`;
	const tmpPtv = `${tmpPrefix}_ptv.mp4`;

	if (m.react) await m.react('⏳').catch(() => {});

	try {
		const media = await q.download?.();
		if (!Buffer.isBuffer(media) || media.length === 0) {
			throw new Error(t('Failed to download video.', 'تعذر تحميل الفيديو.', 'ما قدرناش نحملو الفيديو.'));
		}
		if (media.length > MAX_VIDEO_BYTES) {
			throw new Error(t(
				'Video is too large (max 25 MB).',
				'حجم الفيديو كبير جداً (الحد الأقصى 25 ميغابايت).',
				'الفيديو كبير بزاف (الحد الأقصى 25 MB).'
			));
		}

		await fs.writeFile(tmpIn, media);

		// Mode 2: Round WhatsApp Video Note (PTV) with embedded sound
		if (isPtvMode) {
			const ptvBuffer = await convertToSquarePtvMp4(tmpIn, tmpPtv);
			await conn.sendMessage(
				m.chat,
				{
					video: ptvBuffer,
					mimetype: 'video/mp4',
					ptv: true
				},
				{ quoted: m }
			);
			if (m.react) await m.react('✅').catch(() => {});
			return;
		}

		// Mode 1: Animated WebP Sticker + Extracted Voice Note (PTT)
		let exif = {
			packName: global.stickpack || 'bot amirni hamza',
			packPublish: global.stickauth || 'Hamza Amirni'
		};
		if (text && text.trim()) {
			const [packname, author] = text.split(/[,|\-+&]/);
			exif = {
				packName: (packname || '').trim() || exif.packName,
				packPublish: (author || '').trim() || exif.packPublish
			};
		}

		const stickerBuffer = await writeExif({ mimetype: 'video/mp4', data: media }, exif);
		const sentStickerMsg = await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m });

		let audioBuffer = null;
		let audioFailed = false;
		try {
			audioBuffer = await extractVoiceNoteOgg(tmpIn, tmpOgg);
		} catch (_) {
			audioFailed = true;
		}

		if (audioBuffer && audioBuffer.length > 0) {
			await conn.sendMessage(
				m.chat,
				{
					audio: audioBuffer,
					mimetype: 'audio/ogg; codecs=opus',
					ptt: true
				},
				{ quoted: sentStickerMsg || m }
			);
		} else if (audioFailed) {
			await m.reply(t(
				'✅ Sticker sent! (This video has no audio track to extract.)',
				'✅ تم إرسال الملصق! (هذا الفيديو لا يحتوي على صوت.)',
				'✅ ها هو الستيكر! (هاد الفيديو مافيهش الصوت باش يتخرج.)'
			));
		}

		if (m.react) await m.react('✅').catch(() => {});
	} catch (e) {
		if (m.react) await m.react('❌').catch(() => {});
		return m.reply(t(
			`❌ Conversion failed: ${e?.message || e}`,
			`❌ فشل التحويل: ${e?.message || e}`,
			`❌ وقع مشكل فالتحويل: ${e?.message || e}`
		));
	} finally {
		await cleanupFiles([tmpIn, tmpOgg, tmpPtv]);
	}
};

handler.help = ['stickersawt', 'sswt', 'svid', 'ptv'];
handler.tags = ['sticker'];
handler.command = /^(stickersound|stickersawt|stikersawt|stikerswt|sswt|svoice|svid|vsticker|videosticker|ptv|circle)$/i;
handler.limit = false;

export default handler;
