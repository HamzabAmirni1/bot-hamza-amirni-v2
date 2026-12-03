/**
 * lib/audioStickerProto.js
 * Runtime Protobuf patch for Baileys WAProto to support WhatsApp's native Audio Stickers:
 *   - Message field 134: optional FutureProofMessage audioStickerMessage = 134
 *   - StickerMessage field 24: optional uint32 stickerAudioFlag = 24
 *   - StickerMessage field 25: optional bytes stickerAudioEmoji = 25
 *   - StickerMessage field 26: optional AudioMessage audioMessage = 26
 */
import { proto } from 'baileys';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const $protobuf = require('protobufjs/minimal');

const TAG_MESSAGE_AUDIO_STICKER = (134 << 3) | 2; // 1074
const TAG_STICKER_AUDIO_FLAG = (24 << 3) | 0; // 192
const TAG_STICKER_AUDIO_EMOJI = (25 << 3) | 2; // 202
const TAG_STICKER_AUDIO_MESSAGE = (26 << 3) | 2; // 210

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

export function ensureAudioStickerProtoPatched() {
	const Message = proto?.Message;
	const StickerMessage = Message?.StickerMessage;
	const AudioMessage = Message?.AudioMessage;
	const FutureProofMessage = Message?.FutureProofMessage;

	if (!Message || !StickerMessage || !AudioMessage || !FutureProofMessage) return false;
	if (Message._audioStickerPatched) return true;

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
			w.uint32(TAG_STICKER_AUDIO_FLAG).uint32(m.stickerAudioFlag);
		}
		if (m.stickerAudioEmoji != null && Object.prototype.hasOwnProperty.call(m, 'stickerAudioEmoji')) {
			const emojiBytes = typeof m.stickerAudioEmoji === 'string'
				? Buffer.from(m.stickerAudioEmoji, 'utf8')
				: m.stickerAudioEmoji;
			w.uint32(TAG_STICKER_AUDIO_EMOJI).bytes(emojiBytes);
		}
		if (m.audioMessage != null && Object.prototype.hasOwnProperty.call(m, 'audioMessage')) {
			AudioMessage.encode(m.audioMessage, w.uint32(TAG_STICKER_AUDIO_MESSAGE).fork()).ldelim();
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
		if (d && d.stickerAudioFlag != null) {
			m.stickerAudioFlag = d.stickerAudioFlag >>> 0;
		}
		if (d && d.stickerAudioEmoji != null) {
			m.stickerAudioEmoji = typeof d.stickerAudioEmoji === 'string'
				? Buffer.from(d.stickerAudioEmoji, 'utf8')
				: d.stickerAudioEmoji;
		}
		if (d && d.audioMessage != null) {
			m.audioMessage = AudioMessage.fromObject(d.audioMessage);
		}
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

	// ─── 2. Patch Message (field 134: audioStickerMessage) ───
	const origMessageEncode = Message.encode;
	const origMessageDecode = Message.decode;
	const origMessageFromObject = Message.fromObject;
	const origMessageToObject = Message.toObject;

	Message.prototype.audioStickerMessage = null;

	Message.encode = function encode(m, w) {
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

	Message._audioStickerPatched = true;
	return true;
}

ensureAudioStickerProtoPatched();
export default ensureAudioStickerProtoPatched;
