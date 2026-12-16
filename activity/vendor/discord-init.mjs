/* Discord Embedded App SDK init — المصافحة دي هي اللي بتخلي ديسكورد يشيل
 * شاشة "جاري التحضير" (بدونها الأكتفتي تفضل في حالة preparing للأبد)
 * + (owner request 2026-09-15) هوية المشاهد عبر OAuth identify:
 *   authorize(silent) → code → سيرفرنا يبدله بتوكن → authenticate → user
 *   (دي اللي بتفرق وضع "المتحكم/المشاهد" — مين عمل أمر التشغيل)
 * أي فشل صامت = مش نهاية العالم — الأكتفتي تكمل من غير هوية */
import { DiscordSDK } from '/activity/vendor/discord-sdk.mjs';

const APP_ID = '1482445948931280988';

async function identify(sdk) {
  try {
    const { code } = await sdk.commands.authorize({
      client_id: APP_ID,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    });
    const r = await fetch('/api/activity/oauth-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!r.ok) return null;
    const { access_token } = await r.json();
    if (!access_token) return null;
    const auth = await sdk.commands.authenticate({ access_token });
    if (auth && auth.user) {
      return { id: String(auth.user.id || ''), username: String(auth.user.username || '') };
    }
    return null;
  } catch (e) {
    console.warn('[celestial] identify failed (silent):', e && e.message);
    return null;
  }
}

(async () => {
  try {
    const sdk = new DiscordSDK(APP_ID);
    try {
      sdk.eventBus.once('READY', (data) => {
        try {
          const u = data && data.user;
          if (u) window.__discordUser = { id: String(u.id || ''), username: String(u.username || '') };
          window.__discordReadyData = { hasUser: !!u, readyKeys: Object.keys(data || {}) };
        } catch {}
      });
    } catch {}
    await sdk.ready();
    window.__discordSdk = sdk;
    window.__discordReady = true;
    document.dispatchEvent(new CustomEvent('discord:ready'));
    console.log('[celestial] Discord SDK ready');
    // OAuth identify — بعد الجاهزية مباشرة (مش blocking)
    const user = await identify(sdk);
    if (user && user.id) {
      window.__discordUser = user;
      window.__discordUserIdentified = true;
      document.dispatchEvent(new CustomEvent('discord:identified', { detail: user }));
      console.log('[celestial] identified user=' + user.id);
    } else {
      console.log('[celestial] no identity — controls stay open');
    }
  } catch (e) {
    console.warn('[celestial] Discord SDK handshake failed (outside Discord?)', e);
  }
})();
