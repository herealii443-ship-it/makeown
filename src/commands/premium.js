'use strict';

const configStore = require('../configStore');

const PANEL_URL = String(process.env.PREMIUM_PANEL_URL || process.env.MINI_PAIR_URL || process.env.PORTAL_URL || process.env.APP_URL || 'https://www.aliwhere.com/').trim().replace(/\/+$/, '');

module.exports = [
    {
        name: 'getpremium',
        aliases: ['premium', 'referpremium', 'premiumlink'],
        category: 'core',
        desc: 'Apna five-day premium referral link hasil karein',
        handler: async (ctx) => {
            const ref = configStore.normalizeDigits(ctx.senderDigits);
            if (!ref) return ctx.reply('❌ Referral link banane ke liye valid WhatsApp number zaroori hai.');
            const link = `${PANEL_URL}/?ref=${encodeURIComponent(ref)}`;
            const until = configStore.getPremiumUntil(ref);
            const active = until > Date.now();
            await ctx.reply(
                `╭━━━〔 ⭐ PREMIUM REFERRAL 〕━━━┈⊷\n` +
                `┃ 🔗 *Tumhara referral link:*\n` +
                `${link}\n` +
                `┃\n` +
                `┃ 👤 Is link se koi naya user successfully pair kare to\n` +
                `┃ tumhara premium *5 din* ke liye unlock hoga.\n` +
                `┃ 🔒 Premium mein *${ctx.prefix}iosout* aur *${ctx.prefix}androidout* available hain.\n` +
                (active ? `┃ ✅ Tumhara current premium active hai.\n` : `┃ ℹ️ Current premium: inactive\n`) +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┈⊷`
            );
        }
    }
];
