import { ffmpeg, toVideo } from '../lib/converter.js';

let handler = async (m, { conn, usedPrefix, command }) => {
    const notStickerMessage = `✳️ *المرجو الرد على ملصق (Sticker) لتحويله إلى صورة:*\n\n← *${usedPrefix + command}* (رد على الملصق)`;
    
    const q = m.quoted ? m.quoted : m;
    if (!q) throw notStickerMessage;

    const mime = (q.mimetype || q.mediaType || '').toLowerCase();
    const mtype = (q.mtype || '').toLowerCase();
    const isSticker = mtype === 'stickermessage' || /webp|sticker/i.test(mime);

    if (!isSticker) throw notStickerMessage;

    let media = null;
    try {
        media = await q.download();
    } catch (e) {
        throw `❌ تعذر تحميل الملصق: ${e?.message || e}`;
    }

    if (!media || !Buffer.isBuffer(media) || media.length === 0) {
        throw `❌ فشل استخراج بيانات الملصق. المرجو المحاولة مع ملصق آخر.`;
    }

    // If animated sticker, convert to mp4 video
    const isAnimated = q.isAnimated || (q.message?.stickerMessage?.isAnimated);
    if (isAnimated) {
        let out = null;
        try {
            out = await toVideo(media, 'webp');
            if (out?.data) {
                await conn.sendMessage(m.chat, {
                    video: out.data,
                    caption: '⚡ *bot amirni hamza*'
                }, { quoted: m });
                await out.delete?.().catch(() => {});
                return;
            }
        } catch (_) {}
    }

    // Static sticker: convert webp to png for universal WhatsApp rendering
    let out = null;
    try {
        out = await ffmpeg(media, ['-frames:v', '1'], 'webp', 'png');
    } catch (_) {}

    const imgBuffer = out?.data || media;

    await conn.sendMessage(m.chat, {
        image: imgBuffer,
        caption: '⚡ *bot amirni hamza*'
    }, { quoted: m });

    if (out?.delete) await out.delete().catch(() => {});
};

handler.help = ['toimg'];
handler.tags = ['sticker', 'tools'];
handler.command = /^(toimg|toimage|صورة|تحويل_لصورة)$/i;
handler.limit = false;

export default handler;
