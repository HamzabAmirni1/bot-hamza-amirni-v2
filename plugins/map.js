const UA = 'BotHamzaAmirni/2.5 (https://github.com/HamzabAmirni1/bot-hamza-amirni-v2)';

const handler = async (m, { conn, text, usedPrefix, command }) => {
	const query = (text || m.quoted?.text || '').trim();

	if (!query) {
		return m.reply(
			`🗺️ *كاشف الخرائط والمواقع (.map)*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`ابحث عن أي دولة، مدينة، حي، أو معلمة وسيعطيك البوت الموقع الجغرافي مباشرة على الخريطة داخل واتساب مع الإحداثيات ورابط Google Maps.\n\n` +
			`📌 *طريقة الاستعمال:*\n` +
			`← ${usedPrefix + command} <اسم الدولة أو المدينة أو المنطقة>\n\n` +
			`💡 *أمثلة:*\n` +
			`• \`${usedPrefix + command} Errachidia Morocco\`\n` +
			`• \`${usedPrefix + command} الدار البيضاء المغرب\`\n` +
			`• \`${usedPrefix + command} Tour Eiffel Paris\`\n\n` +
			`⚡ *bot amirni hamza*`
		);
	}

	await m.react('🗺️');

	try {
		const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=jsonv2&addressdetails=1&limit=3&accept-language=ar,fr,en`;
		const res = await fetch(url, {
			headers: { 'User-Agent': UA, Accept: 'application/json' },
			signal: AbortSignal.timeout(12000)
		});

		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const results = await res.json();

		if (!Array.isArray(results) || results.length === 0) {
			await m.react('❌');
			return m.reply(`❌ لم يتم العثور على موقع مطابق لـ "*${query}*".\nجرّب كتابة اسم المدينة أو الدولة بشكل أوضح.`);
		}

		const top = results[0];
		const lat = parseFloat(top.lat);
		const lon = parseFloat(top.lon);
		const addr = top.address || {};

		const country = addr.country || '—';
		const state = addr.state || addr.region || addr.province || '—';
		const city = addr.city || addr.town || addr.village || addr.municipality || top.name || query;
		const countryCode = (addr.country_code || '').toUpperCase();

		const gmapsUrl = `https://www.google.com/maps?q=${lat},${lon}`;
		const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
		const osmUrl = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=13/${lat}/${lon}`;

		// Send interactive WhatsApp location pin first
		if (!isNaN(lat) && !isNaN(lon)) {
			try {
				await conn.sendMessage(
					m.chat,
					{
						location: {
							degreesLatitude: lat,
							degreesLongitude: lon,
							name: city,
							address: top.display_name || query
						}
					},
					{ quoted: m }
				);
			} catch (_) {}
		}

		const otherList = results.slice(1).map((r, i) => `   ${i + 2}. ${r.display_name}`).join('\n');

		const infoMsg =
			`🗺️ *نتائج الموقع الجغرافي:*\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`📍 *المكان:* ${top.display_name || query}\n` +
			`🏙️ *المدينة / المنطقة:* ${city}\n` +
			`🏛️ *الجهة / الولاية:* ${state}\n` +
			`🌍 *الدولة:* ${country} ${countryCode ? `(${countryCode})` : ''}\n` +
			`🧭 *الإحداثيات:* \`${lat.toFixed(5)}, ${lon.toFixed(5)}\`\n` +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`🔗 *Google Maps:*\n${gmapsUrl}\n\n` +
			`🚗 *الاتجاهات (Itinéraire):*\n${directionsUrl}\n\n` +
			`🌐 *OpenStreetMap:*\n${osmUrl}\n` +
			(otherList ? `\n📌 *نتائج أخرى قريبة:*\n${otherList}\n` : '') +
			`━━━━━━━━━━━━━━━━━━━━\n` +
			`⚡ *bot amirni hamza*`;

		await m.react('✅');
		return m.reply(infoMsg);
	} catch (err) {
		await m.react('❌');
		return m.reply(`❌ تعذر البحث عن الموقع حالياً: ${err.message}`);
	}
};

handler.help = ['map <اسم المكان أو الدولة>'];
handler.tags = ['tools', 'search'];
handler.command = /^(map|maps|location|gps|خريطة|خرائط|موقع)$/i;

export default handler;
