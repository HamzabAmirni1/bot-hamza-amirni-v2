/**
 * plugins/stickersound.js — Create native WhatsApp Audio Stickers (Stickers with Sound)
 * Uses WAProto audioStickerMessage (field 134 -> FutureProofMessage -> stickerMessage + audioMessage)
 * Supports:
 *   1. Video -> Animated WebP Sticker (< 850 KB) + embedded Opus Audio + Waveform (max 10s)
 *   2. Image / Sticker + Audio / Voice Note (quoted + message) -> Native Audio Sticker
 *   3. Bonus modes: `.ptv`/`.svid` (circular PTV video note) & `.stickerptt` (sticker + separate voice fallback)
 */
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import webp from 'node-webpmux';
import { prepareWAMessageMedia } from 'baileys';
import {
	ensureAudioStickerProtoPatched,
	registerPendingAudioSticker,
	unregisterPendingAudioSticker
} from '../lib/audioStickerProto.js';

ensureAudioStickerProtoPatched();

const execFileAsync = promisify(execFile);
const MAX_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MB input cap for Koyeb worker RAM
const MAX_STICKER_WEBP_BYTES = 850 * 1024; // WhatsApp requires < 1 MB for animated/audio stickers

async function cleanupFiles(paths = []) {
	for (const p of paths) {
		if (!p) continue;
		await fs.unlink(p).catch(() => {});
	}
}

async function addStickerExif(webpBuffer, metadata = {}) {
	const img = new webp.Image();
	const json = {
		'sticker-pack-id': metadata.packId || `amirni-sound-${Date.now()}`,
		'sticker-pack-name': metadata.packName || global.stickpack || 'bot amirni hamza',
		'sticker-pack-publisher': metadata.packPublish || global.stickauth || 'Hamza Amirni',
		emojis: metadata.emojis || ['🔊', '🎵', '😎'],
		'is-avatar-sticker': 0
	};
	const exifAttr = Buffer.from([
		0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
		0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
		0x00, 0x00, 0x16, 0x00, 0x00, 0x00
	]);
	const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
	const exif = Buffer.concat([exifAttr, jsonBuff]);
	exif.writeUIntLE(jsonBuff.length, 14, 4);
	await img.load(webpBuffer);
	img.exif = exif;
	return img.save(null);
}

async function probeAudioDurationSeconds(audioPath) {
	try {
		const { stdout } = await execFileAsync(
			'ffprobe',
			['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath],
			{ timeout: 10000 }
		);
		const sec = Math.round(parseFloat(String(stdout).trim()));
		if (Number.isFinite(sec) && sec > 0) return Math.min(sec, 10);
	} catch (_) {}
	return 5;
}

async function computeAudioWaveform(audioPath) {
	const samples = 64;
	const waveform = new Uint8Array(samples);
	try {
		const { stdout } = await execFileAsync(
			'ffmpeg',
			['-v', 'error', '-i', audioPath, '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'],
			{ encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
		);
		const totalSamples = Math.floor(stdout.length / 2);
		if (totalSamples >= samples) {
			const blockSize = Math.floor(totalSamples / samples);
			let maxAmp = 1;
			const amps = new Array(samples).fill(0);
			for (let i = 0; i < samples; i++) {
				let sum = 0;
				const start = i * blockSize;
				for (let j = 0; j < blockSize; j++) {
					const val = Math.abs(stdout.readInt16LE((start + j) * 2));
					sum += val;
				}
				const avg = sum / blockSize;
				amps[i] = avg;
				if (avg > maxAmp) maxAmp = avg;
			}
			for (let i = 0; i < samples; i++) {
				waveform[i] = Math.min(100, Math.max(5, Math.round((amps[i] / maxAmp) * 100)));
			}
			return waveform;
		}
	} catch (_) {}

	for (let i = 0; i < samples; i++) {
		waveform[i] = 25 + ((i * 19) % 55);
	}
	return waveform;
}

async function encodeWebpPass(inputPath, outputPath, isVideo, { size, fps, q, duration }) {
	const args = isVideo
		? [
			'-y',
			'-i', inputPath,
			'-t', String(duration),
			'-vf', `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease,fps=${fps},pad=${size}:${size}:-1:-1:color=white@0.0`,
			'-vcodec', 'libwebp',
			'-lossless', '0',
			'-q:v', String(q),
			'-loop', '0',
			'-preset', 'default',
			'-an',
			'-vsync', '0',
			outputPath
		]
		: [
			'-y',
			'-i', inputPath,
			'-vf', `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease,pad=${size}:${size}:-1:-1:color=white@0.0`,
			'-vcodec', 'libwebp',
			'-lossless', '0',
			'-q:v', String(q),
			outputPath
		];

	await execFileAsync('ffmpeg', args, { timeout: 35000, maxBuffer: 1024 * 1024 });
	return fs.readFile(outputPath);
}

async function buildWebpSticker(inputPath, outputPath, isVideo, metadata) {
	const passes = isVideo
		? [
			{ size: 512, fps: 12, q: 45, duration: 5 },
			{ size: 320, fps: 10, q: 32, duration: 4 },
			{ size: 256, fps: 8, q: 22, duration: 3 }
		]
		: [
			{ size: 512, fps: 1, q: 75, duration: 1 },
			{ size: 512, fps: 1, q: 45, duration: 1 }
		];

	let finalBuf = null;
	let finalSize = 512;
	for (const pass of passes) {
		const rawWebp = await encodeWebpPass(inputPath, outputPath, isVideo, pass);
		finalBuf = await addStickerExif(rawWebp, metadata);
		finalSize = pass.size;
		if (finalBuf.length <= MAX_STICKER_WEBP_BYTES) break;
	}

	return { buffer: finalBuf, width: finalSize, height: finalSize };
}

async function extractStickerOpusAudio(inputPath, outputPath) {
	await execFileAsync(
		'ffmpeg',
		[
			'-y',
			'-i', inputPath,
			'-vn',
			'-map', '0:a:0',
			'-t', '10',
			'-c:a', 'libopus',
			'-b:a', '64k',
			'-ar', '48000',
			'-ac', '1',
			'-vbr', 'on',
			outputPath
		],
		{ timeout: 30000, maxBuffer: 1024 * 1024 }
	);
	const audioBuf = await fs.readFile(outputPath);
	const [seconds, waveform] = await Promise.all([
		probeAudioDurationSeconds(outputPath),
		computeAudioWaveform(outputPath)
	]);
	return { audioBuf, seconds, waveform };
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

function getMime(msgObj) {
	if (!msgObj) return '';
	return (msgObj.msg || msgObj).mimetype || msgObj.mediaType || '';
}

function parseExifText(text) {
	const packName = global.stickpack || 'bot amirni hamza';
	const packPublish = global.stickauth || 'Hamza Amirni';
	if (!text || !text.trim()) return { packName, packPublish };
	const [p1, p2] = text.split(/[,|\-+&]/);
	return {
		packName: (p1 || '').trim() || packName,
		packPublish: (p2 || '').trim() || packPublish
	};
}

let handler = async (m, { conn, text, command, usedPrefix }) => {
	ensureAudioStickerProtoPatched();

	const userLang = global.db?.data?.users?.[m.sender]?.language || 'darija';
	const t = (en, ar, da) => (userLang === 'english' ? en : userLang === 'arabic' ? ar : da);

	const selfMime = getMime(m);
	const quotedMime = getMime(m.quoted);

	const isPtvMode = /^(ptv|svid|vsticker|videosticker|circle)$/i.test(command);
	const isLegacyPairMode = /^(stickerptt|stickervoice|svoice)$/i.test(command);

	let videoMsg = /video/i.test(selfMime) ? m : /video/i.test(quotedMime) ? m.quoted : null;
	let visualMsg = null;
	let audioSrcMsg = null;

	if (!videoMsg) {
		if (/image|webp/i.test(selfMime) && /audio/i.test(quotedMime)) {
			visualMsg = m;
			audioSrcMsg = m.quoted;
		} else if (/audio/i.test(selfMime) && /image|webp/i.test(quotedMime)) {
			visualMsg = m.quoted;
			audioSrcMsg = m;
		}
	}

	if (!videoMsg && !(visualMsg && audioSrcMsg)) {
		return m.reply(t(
			`🔊 *WhatsApp Sound Sticker Creator*\n\n` +
			`Create native WhatsApp stickers that play sound when tapped:\n` +
			`• Reply to or send a *video* with *${usedPrefix}sswt* (or *${usedPrefix}stickersawt*)\n` +
			`• Or combine a *photo/sticker + voice/audio*: reply to an audio with a photo + *${usedPrefix}sswt* (or vice versa)\n\n` +
			`📌 *Other modes:*\n` +
			`• *${usedPrefix}ptv* / *${usedPrefix}svid* → Circular video note with sound\n` +
			`• *${usedPrefix}stickerptt* → Sticker + separate voice note`,
			`🔊 *صانع ملصقات واتساب بالصوت*\n\n` +
			`أنشئ ستيكرات واتساب رسمية تشتغل بالصوت عند الضغط عليها:\n` +
			`• أرسل أو رد على *فيديو* بالأمر *${usedPrefix}sswt* (أو *${usedPrefix}stickersawt*)\n` +
			`• أو ادمج *صورة/ملصق + أوديو*: رد على مقطع صوتي بصورة مع كتابة *${usedPrefix}sswt* (أو العكس)\n\n` +
			`📌 *أوضاع إضافية:*\n` +
			`• *${usedPrefix}ptv* / *${usedPrefix}svid* ← فيديو دائري بالصوت\n` +
			`• *${usedPrefix}stickerptt* ← ملصق + رسالة صوتية منفصلة`,
			`🔊 *صانع ستيكرات واتساب بالصوت (الرسمية)*\n\n` +
			`تقدر دير ستيكر كيخدم بالصوت ملي تبرك عليه فـ واتساب بجوج طرق:\n` +
			`1️⃣ صيفط *فيديو* ولا ريبوندي عليه بـ *${usedPrefix}sswt* (أو *${usedPrefix}stickersawt*)\n` +
			`2️⃣ ولا جمع *تصويرة/ستيكر + أوديو*: ريبوندي على أوديو بتصويرة وكتب *${usedPrefix}sswt* (ولا العكس!)\n\n` +
			`📌 *خيارات أخرى:*\n` +
			`• *${usedPrefix}ptv* ولا *${usedPrefix}svid* ← فيديو داير بالصوت فالشات\n` +
			`• *${usedPrefix}stickerptt* ← ستيكر + أوديو تحت منو\n` +
			`💡 _تقدر تزيد سمية الباك: ${usedPrefix + command} Hamza|Bot_`
		));
	}

	if (isPtvMode && !videoMsg) {
		return m.reply(t(
			'❌ Please send or reply to a video for PTV mode.',
			'❌ يرجى إرسال أو الرد على فيديو لوضع PTV.',
			'❌ هاد الأمر خاص غير بالفيديو، صيفط فيديو ولا ريبوندي عليه.'
		));
	}

	const tmpPrefix = join(tmpdir(), `astk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
	const tmpVisualIn = `${tmpPrefix}_vis.bin`;
	const tmpAudioIn = `${tmpPrefix}_aud.bin`;
	const tmpWebpOut = `${tmpPrefix}_out.webp`;
	const tmpOggOut = `${tmpPrefix}_out.ogg`;
	const tmpPtvOut = `${tmpPrefix}_ptv.mp4`;

	if (m.react) await m.react('⏳').catch(() => {});

	try {
		if (isPtvMode) {
			const media = await videoMsg.download?.();
			if (!Buffer.isBuffer(media) || !media.length) throw new Error('Download failed.');
			if (media.length > MAX_MEDIA_BYTES) throw new Error(t('Video > 25 MB.', 'الفيديو أكبر من 25 MB.', 'الفيديو كبير بزاف (الحد الأقصى 25 MB).'));
			await fs.writeFile(tmpVisualIn, media);
			const ptvBuffer = await convertToSquarePtvMp4(tmpVisualIn, tmpPtvOut);
			await conn.sendMessage(m.chat, { video: ptvBuffer, mimetype: 'video/mp4', ptv: true }, { quoted: m });
			if (m.react) await m.react('✅').catch(() => {});
			return;
		}

		const exif = parseExifText(text);
		let stickerBuffer;
		let stickerWidth = 512;
		let stickerHeight = 512;
		let isAnimatedSticker = false;
		let audioInputPath = tmpVisualIn;

		if (videoMsg) {
			const media = await videoMsg.download?.();
			if (!Buffer.isBuffer(media) || !media.length) {
				throw new Error(t('Failed to download video.', 'فشل تحميل الفيديو.', 'ما قدرناش نحملو الفيديو.'));
			}
			if (media.length > MAX_MEDIA_BYTES) {
				throw new Error(t('Video exceeds 25 MB.', 'حجم الفيديو يتجاوز 25 MB.', 'الفيديو كبير بزاف (الحد الأقصى 25 MB).'));
			}
			await fs.writeFile(tmpVisualIn, media);
			isAnimatedSticker = true;
			const built = await buildWebpSticker(tmpVisualIn, tmpWebpOut, true, exif);
			stickerBuffer = built.buffer;
			stickerWidth = built.width;
			stickerHeight = built.height;
		} else {
			const visBuf = await visualMsg.download?.();
			const audBuf = await audioSrcMsg.download?.();
			if (!Buffer.isBuffer(visBuf) || !visBuf.length || !Buffer.isBuffer(audBuf) || !audBuf.length) {
				throw new Error(t('Failed to download image or audio.', 'فشل تحميل الصورة أو الصوت.', 'ما قدرناش نحملو الصورة ولا الأوديو.'));
			}
			if (visBuf.length > MAX_MEDIA_BYTES || audBuf.length > MAX_MEDIA_BYTES) {
				throw new Error(t('File exceeds 25 MB.', 'الملف يتجاوز 25 MB.', 'الملف كبير بزاف (الحد الأقصى 25 MB).'));
			}
			const visMime = getMime(visualMsg);
			const isWebpInput = /webp/i.test(visMime);
			if (isWebpInput) {
				isAnimatedSticker = Boolean((visualMsg.msg || visualMsg).isAnimated);
				stickerBuffer = await addStickerExif(visBuf, exif);
			} else {
				await fs.writeFile(tmpVisualIn, visBuf);
				const built = await buildWebpSticker(tmpVisualIn, tmpWebpOut, false, exif);
				stickerBuffer = built.buffer;
				stickerWidth = built.width;
				stickerHeight = built.height;
			}
			await fs.writeFile(tmpAudioIn, audBuf);
			audioInputPath = tmpAudioIn;
		}

		let audioData;
		try {
			audioData = await extractStickerOpusAudio(audioInputPath, tmpOggOut);
		} catch (_) {
			await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m });
			await m.reply(t(
				'ℹ️ This video has no audio track, so a silent sticker was created.',
				'ℹ️ هذا الفيديو لا يحتوي على صوت، تم إرسال ستيكر عادي.',
				'ℹ️ هاد الفيديو مافيهش الصوت أصلاً، صيفطت ليك غير الستيكر عادي.'
			));
			if (m.react) await m.react('✅').catch(() => {});
			return;
		}

		if (isLegacyPairMode) {
			const sentStk = await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m });
			await conn.sendMessage(
				m.chat,
				{ audio: audioData.audioBuf, mimetype: 'audio/ogg; codecs=opus', ptt: true },
				{ quoted: sentStk || m }
			);
			if (m.react) await m.react('✅').catch(() => {});
			return;
		}

		// Native WhatsApp Audio Sticker (relayed as stickerMessage so Baileys sends mediatype="sticker"
		// and Message.encode wraps into field 134 -> 1 -> 26 + field 24=0 + field 26=audioMessage)
		const [{ audioMessage }, { stickerMessage }] = await Promise.all([
			prepareWAMessageMedia(
				{
					audio: audioData.audioBuf,
					mimetype: 'audio/ogg; codecs=opus',
					ptt: false,
					seconds: audioData.seconds
				},
				{ upload: conn.waUploadToServer }
			),
			prepareWAMessageMedia(
				{
					sticker: stickerBuffer,
					isAnimated: isAnimatedSticker,
					width: stickerWidth,
					height: stickerHeight
				},
				{ upload: conn.waUploadToServer }
			)
		]);

		audioMessage.waveform = audioData.waveform;
		stickerMessage.stickerSentTs = stickerMessage.stickerSentTs || Date.now();
		stickerMessage.isAnimated = isAnimatedSticker;
		stickerMessage.width = stickerWidth;
		stickerMessage.height = stickerHeight;
		stickerMessage.isAvatar = false;
		stickerMessage.isAiSticker = false;
		stickerMessage.isLottie = false;

		registerPendingAudioSticker(stickerMessage.fileSha256, {
			audioMessage,
			emoji: '🔊'
		});

		const messageId = '3EB0' + randomBytes(9).toString('hex').toUpperCase();
		try {
			await conn.relayMessage(m.chat, { stickerMessage }, { messageId });
		} finally {
			unregisterPendingAudioSticker(stickerMessage.fileSha256);
		}

		if (m.react) await m.react('✅').catch(() => {});
	} catch (e) {
		if (m.react) await m.react('❌').catch(() => {});
		return m.reply(t(
			`❌ Failed to create sound sticker: ${e?.message || e}`,
			`❌ فشل إنشاء الملصق الصوتي: ${e?.message || e}`,
			`❌ وقع مشكل فصنع الستيكر بالصوت: ${e?.message || e}`
		));
	} finally {
		await cleanupFiles([tmpVisualIn, tmpAudioIn, tmpWebpOut, tmpOggOut, tmpPtvOut]);
	}
};

handler.help = ['sswt', 'stickersawt', 'svid', 'ptv', 'stickerptt'];
handler.tags = ['sticker'];
handler.command = /^(stickersound|stickersawt|stikersawt|stikerswt|audiosticker|sswt|stickerptt|stickervoice|svoice|svid|vsticker|videosticker|ptv|circle)$/i;
handler.limit = false;

export default handler;
