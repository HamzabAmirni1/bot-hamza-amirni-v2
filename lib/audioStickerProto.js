/**
 * lib/audioStickerProto.js
 * Production wire-compatible Protobuf patch for Baileys 7.x WhatsApp Audio Stickers:
 *   - Caller relays normal `{ stickerMessage }` so Baileys sets `<message type="media">`
 *     and `<enc v="2" type="msg|skmsg" mediatype="sticker">`.
 *   - At `proto.Message.encode` time, if `stickerMessage` has a pending or attached
 *     `audioMessage`, top-level `stickerMessage` is omitted and re-wrapped into:
 *       Message.134 (FutureProofMessage) -> .1 (Message) -> .26 (StickerMessage + .24: 0 + .25?: emoji + .26: AudioMessage)
 *   - Also supports decoding incoming tag 134 Audio Stickers back into `audioStickerMessage`.
 */
import { proto } from 'baileys';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const $protobuf = require('protobufjs/minimal');

const TAG_MESSAGE_AUDIO_STICKER = (134 << 3) | 2; // 1074
const TAG_FUTURE_PROOF_MESSAGE = (1 << 3) | 2; // 10
const TAG_MESSAGE_STICKER = (26 << 3) | 2; // 210
const TAG_STICKER_FLAG_24 = (24 << 3) | 0; // 192
const TAG_STICKER_EMOJI_25 = (25 << 3) | 2; // 202
const TAG_STICKER_AUDIO_26 = (26 << 3) | 2; // 210

const pendingAudioStickers = new Map();

function shaKey(fileSha256) {
	if (!fileSha256) return '';
	try {
		return Buffer.from(fileSha256).toString('base64');
	} catch (_) {
		return '';
	}
}

export function registerPendingAudioSticker(fileSha256, entry) {
	const key = shaKey(fileSha256);
	if (!key || !entry?.audioMessage) return '';
	pendingAudioStickers.set(key, {
		audioMessage: entry.audioMessage,
		emoji: entry.emoji || '🔊'
	});
	return key;
}

export function unregisterPendingAudioSticker(fileSha256) {
	const key = shaKey(fileSha256);
	if (key) pendingAudioStickers.delete(key);
}

function scanUnknownFields(buf, start, end, onField) {
	if (!buf || end <= start) return;
	const r = $protobuf.Reader.create(buf);
	r.pos = start;
	while (r.pos < end) {
		const tag = r.uint32();
		const fieldNo = tag >>> 3;
		const wireType = tag & 7;
		if (!onField(fieldNo, wireType, r)) {
			r.skipType(wireType);
		}
	}
}

function encodeStickerWithAudioToTag134(stickerMsg, pending, writer) {
	const { StickerMessage, AudioMessage } = proto.Message;

	// Strip custom properties from stickerMsg before running original StickerMessage.encode
	const cleanSticker = { ...stickerMsg };
	delete cleanSticker.audioMessage;
	delete cleanSticker.stickerAudioFlag;
	delete cleanSticker.stickerAudioEmoji;

	const baseStickerBuf = StickerMessage.encode(cleanSticker).finish();
	const audioBuf = AudioMessage.encode(pending.audioMessage).finish();

	const extraParts = [
		baseStickerBuf,
		$protobuf.Writer.create().uint32(TAG_STICKER_FLAG_24).uint32(0).finish()
	];

	if (pending.emoji) {
		extraParts.push(
			$protobuf.Writer.create()
				.uint32(TAG_STICKER_EMOJI_25)
				.bytes(Buffer.from(String(pending.emoji), 'utf8'))
				.finish()
		);
	}

	extraParts.push(
		$protobuf.Writer.create().uint32(TAG_STICKER_AUDIO_26).bytes(audioBuf).finish()
	);

	const stickerWithAudioBytes = Buffer.concat(extraParts);
	const innerMessageBytes = $protobuf.Writer.create()
		.uint32(TAG_MESSAGE_STICKER)
		.bytes(stickerWithAudioBytes)
		.finish();
	const futureProofBytes = $protobuf.Writer.create()
		.uint32(TAG_FUTURE_PROOF_MESSAGE)
		.bytes(innerMessageBytes)
		.finish();

	writer.uint32(TAG_MESSAGE_AUDIO_STICKER).bytes(futureProofBytes);
}

export function ensureAudioStickerProtoPatched() {
	const Message = proto?.Message;
	const StickerMessage = Message?.StickerMessage;
	const AudioMessage = Message?.AudioMessage;
	const FutureProofMessage = Message?.FutureProofMessage;

	if (!Message || !StickerMessage || !AudioMessage || !FutureProofMessage) return false;
	if (Message._audioStickerPatchedV2) return true;

	// ─── 1. Patch StickerMessage (fields 24, 25, 26) ───
	const origStickerEncode = StickerMessage.encode;
	const origStickerDecode = StickerMessage.decode;
	const origStickerFromObject = StickerMessage.fromObject;
	const origStickerToObject = StickerMessage.toObject;

	StickerMessage.prototype.stickerAudioFlag = null;
	StickerMessage.prototype.stickerAudioEmoji = null;
	StickerMessage.prototype.audioMessage = null;

	StickerMessage.encode = function encode(m, w) {
		w = origStickerEncode.call(this, m, w);
		if (!m) return w;
		if (m.stickerAudioFlag != null && Object.prototype.hasOwnProperty.call(m, 'stickerAudioFlag')) {
			w.uint32(TAG_STICKER_FLAG_24).uint32(m.stickerAudioFlag);
		}
		if (m.stickerAudioEmoji != null && Object.prototype.hasOwnProperty.call(m, 'stickerAudioEmoji')) {
			const emojiBytes = typeof m.stickerAudioEmoji === 'string'
				? Buffer.from(m.stickerAudioEmoji, 'utf8')
				: m.stickerAudioEmoji;
			w.uint32(TAG_STICKER_EMOJI_25).bytes(emojiBytes);
		}
		if (m.audioMessage != null && Object.prototype.hasOwnProperty.call(m, 'audioMessage')) {
			AudioMessage.encode(m.audioMessage, w.uint32(TAG_STICKER_AUDIO_26).fork()).ldelim();
		}
		return w;
	};

	StickerMessage.decode = function decode(r, l, e) {
		const reader = r instanceof $protobuf.Reader ? r : $protobuf.Reader.create(r);
		const startPos = reader.pos;
		const msg = origStickerDecode.call(this, reader, l, e);
		const endPos = reader.pos;

		scanUnknownFields(reader.buf, startPos, endPos, (fieldNo, wireType, subReader) => {
			if (fieldNo === 24 && wireType === 0) {
				msg.stickerAudioFlag = subReader.uint32();
				return true;
			}
			if (fieldNo === 25 && wireType === 2) {
				msg.stickerAudioEmoji = subReader.bytes();
				return true;
			}
			if (fieldNo === 26 && wireType === 2) {
				msg.audioMessage = AudioMessage.decode(subReader, subReader.uint32());
				return true;
			}
			return false;
		});

		return msg;
	};

	StickerMessage.fromObject = function fromObject(d) {
		if (d instanceof StickerMessage) return d;
		const m = origStickerFromObject.call(this, d);
		if (d && d.stickerAudioFlag != null) m.stickerAudioFlag = d.stickerAudioFlag >>> 0;
		if (d && d.stickerAudioEmoji != null) {
			m.stickerAudioEmoji = typeof d.stickerAudioEmoji === 'string'
				? Buffer.from(d.stickerAudioEmoji, 'utf8')
				: d.stickerAudioEmoji;
		}
		if (d && d.audioMessage != null) m.audioMessage = AudioMessage.fromObject(d.audioMessage);
		return m;
	};

	StickerMessage.toObject = function toObject(m, o) {
		const d = origStickerToObject.call(this, m, o);
		if (m && m.stickerAudioFlag != null && Object.prototype.hasOwnProperty.call(m, 'stickerAudioFlag')) {
			d.stickerAudioFlag = m.stickerAudioFlag;
		}
		if (m && m.stickerAudioEmoji != null && Object.prototype.hasOwnProperty.call(m, 'stickerAudioEmoji')) {
			d.stickerAudioEmoji = m.stickerAudioEmoji;
		}
		if (m && m.audioMessage != null && Object.prototype.hasOwnProperty.call(m, 'audioMessage')) {
			d.audioMessage = AudioMessage.toObject(m.audioMessage, o);
		}
		return d;
	};

	// ─── 2. Patch Message (tag 134 re-wrap on encode + decode) ───
	const origMessageEncode = Message.encode;
	const origMessageDecode = Message.decode;
	const origMessageFromObject = Message.fromObject;
	const origMessageToObject = Message.toObject;

	Message.prototype.audioStickerMessage = null;

	Message.encode = function encode(m, w) {
		const key = m?.stickerMessage?.fileSha256 ? shaKey(m.stickerMessage.fileSha256) : '';
		const pending = (key && pendingAudioStickers.get(key)) || (
			m?.stickerMessage?.audioMessage
				? { audioMessage: m.stickerMessage.audioMessage, emoji: m.stickerMessage.stickerAudioEmoji || '🔊' }
				: null
		);

		if (pending && m?.stickerMessage) {
			const out = w || $protobuf.Writer.create();
			encodeStickerWithAudioToTag134(m.stickerMessage, pending, out);
			// Encode remaining top-level Message fields (messageContextInfo, senderKeyDistributionMessage, etc.)
			const rest = { ...m };
			delete rest.stickerMessage;
			origMessageEncode.call(this, rest, out);
			return out;
		}

		w = origMessageEncode.call(this, m, w);
		if (m && m.audioStickerMessage != null && Object.prototype.hasOwnProperty.call(m, 'audioStickerMessage')) {
			FutureProofMessage.encode(m.audioStickerMessage, w.uint32(TAG_MESSAGE_AUDIO_STICKER).fork()).ldelim();
		}
		return w;
	};

	Message.decode = function decode(r, l, e) {
		const reader = r instanceof $protobuf.Reader ? r : $protobuf.Reader.create(r);
		const startPos = reader.pos;
		const msg = origMessageDecode.call(this, reader, l, e);
		const endPos = reader.pos;

		scanUnknownFields(reader.buf, startPos, endPos, (fieldNo, wireType, subReader) => {
			if (fieldNo === 134 && wireType === 2) {
				msg.audioStickerMessage = FutureProofMessage.decode(subReader, subReader.uint32());
				return true;
			}
			return false;
		});

		return msg;
	};

	Message.fromObject = function fromObject(d) {
		if (d instanceof Message) return d;
		const m = origMessageFromObject.call(this, d);
		if (d && d.audioStickerMessage != null) {
			m.audioStickerMessage = FutureProofMessage.fromObject(d.audioStickerMessage);
		}
		return m;
	};

	Message.toObject = function toObject(m, o) {
		const d = origMessageToObject.call(this, m, o);
		if (m && m.audioStickerMessage != null && Object.prototype.hasOwnProperty.call(m, 'audioStickerMessage')) {
			d.audioStickerMessage = FutureProofMessage.toObject(m.audioStickerMessage, o);
		}
		return d;
	};

	Message._audioStickerPatchedV2 = true;
	Message._audioStickerPatched = true;
	return true;
}

ensureAudioStickerProtoPatched();
export default ensureAudioStickerProtoPatched;
