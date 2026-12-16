/* Celestial Watch — مشغل الأكتفتي (تجربة يوتيوب كاملة + مزامنة جماعية)
 * (owner request 2026-09-15) كل شيء vanilla — بدون فريم ورك.
 */
"use strict";

/* ── أدوات عامة ─────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const API = "/api/activity";

function fmtTime(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
               : `${m}:${String(ss).padStart(2, "0")}`;
}

let toastTimer = null;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
}

/* ── سياق ديسكورد (باراميترات الأكتفتي) ─────────────────────── */
const params = new URLSearchParams(location.search);
const guildId = params.get("guild_id") || "";
const channelId = params.get("channel_id") || "";
const isEmbedded = !!guildId && !!channelId;

// (owner request 2026-09-15) ثيم السيرفر بيتخزن محليًا — يتطبق فورًا مع أول
// ميلي ثانية في التحميل (بدل ما اللودنج يفضل بالأحمر الافتراضي لحد ما
// الجلسة توصل) — أول مرة بيتحفظ من الجلسة نفسها
try {
  const cached = localStorage.getItem("celestial-theme-" + guildId);
  if (cached) applyTheme(JSON.parse(cached));
} catch {}

/* ── الحالة ─────────────────────────────────────────────────── */
let session = null;          // بيانات الجلسة من السيرفر
let backend = null;          // واجهة المشغل الموحدة
let controlsVisible = true;
let hideTimer = null;
let lastTapTime = 0;
let suppressSyncUntil = 0;   // تجاهل المزامنة بعد فعل محلي
let viewerMode = false;      // (owner request 2026-09-15) غير اللي طلب التشغيل — مشاهدة فقط
let myUserId = "";           // هويتي من الـ SDK (لو متاحة)
/* (owner request 2026-09-15) منتقي الجودة — زي اليوتيوب:
 * activeHls = نسخة hls.js النشطة للتحكم في المستويات */
let activeHls = null;
let qualityMode = "auto";
/* (owner request 2026-09-15 #own-quality) انتظار التدفق المولّد (جوداتنا) —
 * من زمان انتظار البداية + علم للمزامنة لما يجهز */
let streamWaitSince = 0;
let pendingStreamWait = false;

function applyViewerMode(isViewer) {
  if (isViewer === viewerMode) return;
  viewerMode = isViewer;
  document.body.classList.toggle("viewer-mode", viewerMode);
  if (viewerMode) toast(`وضع المشاهدة — المتحكم: ${session?.requesterName || "صاحب الجلسة"}`);
}

/* ── واجهة المشغل الموحدة ───────────────────────────────────── */
/* كل باك إند بيوفر: load(url), play(), pause(), seek(ms), getPosition(), 
   getDuration(), setRate(x), setVolume(v), destroy(), isReady() */

function createHlsBackend(video) {
  let hls = null;
  return {
    type: "hls",
    async load(url) {
      /* (fix 2026-09-15 #native-hls-trap) — سبب التجمّد عند ~14 ثانية!
       * كروم/ديسكورد بيرجّعوا "maybe" من canPlayType للـ HLS رغم إنهم
       * مش بيدعموه فعليًا — فالمشغل كان بياخد مسار سفاري (video.src = m3u8)
       * والفيديو بيتجمد بعد ثواني مع بفر مليان! الحل: hls.js دايمًا الأول
       * لو MSE متاح. المسار الأصلي بس لما MSE يكون مش متاح (iOS سفاري). */
      if (window.Hls && Hls.isSupported()) {
        // (fix v3 2026-09-15) تقطيع كل ~30 ثانية: البفر كان 30 ثانية بس —
        // لو الـ CDN بطيء البفر بيفرغ و الفيديو يقف. زودناه لدقيقة ونص
        // قدام (بسقف 5 دقايق) + 80MB + إعادة محاولة أعلى للمقاطع
        hls = new Hls({
          maxBufferLength: 90,
          maxMaxBufferLength: 300,
          backBufferLength: 60,
          maxBufferSize: 80 * 1000 * 1000,
          enableWorker: true,
          lowLatencyMode: false,
          fragLoadingMaxRetry: 6,
          fragLoadingRetryDelay: 800,
          manifestLoadingMaxRetry: 4,
          /* (fix 2026-09-15 #level-order) ابدأ بأقل جودة واطلع تدريجيًا —
           * بداية تشغيل فورية على أي نت (زي يوتيوب بالظبط) */
          startLevel: 0,
          abrEwmaDefaultEstimate: 500000,
          abrBandWidthFactor: 0.8,
          abrBandWidthUpFactor: 0.6,
        });
        hls.loadSource(url);
        hls.attachMedia(video);
        // (owner request 2026-09-15) منتقي الجودة — سجّل النسخة وابنِ القائمة
        // أول ما المستويات تظهر (MANIFEST_PARSED)
        activeHls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, (_ev, data) => {
          try { buildQualityMenu((data && data.levels) || hls.levels || []); } catch {}
          try {
            const levels = (data && data.levels) || hls.levels || [];
            let cap = -1;
            levels.forEach((l, i) => { if ((l.height || 0) <= 480) cap = i; });
            if (cap >= 0 && cap < levels.length - 1) {
              hls.autoLevelCapping = cap;
              setTimeout(() => { try { hls.autoLevelCapping = -1; } catch {} }, 75000);
            }
          } catch {}
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              /* (fix 2026-09-15 #live-edge-jump) startLoad() الأعمى كان بيقفز
               * لحافة البث (نهاية الجودات المولّدة) = تخطي دقائق من الفيلم!
               * الحل: استئناف من الموضع الحالي بالظبط */
              hls.startLoad(video.currentTime || 0);
            }
            else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
            else { toast("تعذر تحميل البث — جارٍ إعادة المحاولة"); hls.destroy(); setTimeout(() => this.load(url), 3000); }
          }
        });
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = url; // سفاري iOS — MSE مش متاح
      } else { video.src = url; }
    },
    play: async () => {
      try { await video.play(); }
      catch (e) {
        if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) {
          // (fix 2026-09-15) سياسة autoplay على الموبايل — شغّل مكتوم وفعّل زرار الصوت
          video.muted = true;
          try {
            await video.play();
            toast("اضغط زرار الصوت 🔊 لسماع الفيلم");
            const vb = $("btn-vol"); if (vb) vb.classList.add("on");
          } catch {
            // حتى المكتوم مرفوض — السبلاش تبقى زرار 'اضغط للتشغيل'
            splashTapToPlay = true;
            $("splash").classList.remove("hidden");
            $("splash-msg").textContent = "اضغط هنا للتشغيل ▶";
          }
        } else { throw e; }
      }
    },
    pause: () => video.pause(),
    seek: (ms) => { try { video.currentTime = ms / 1000; } catch {} },
    getPosition: () => (video.currentTime || 0) * 1000,
    getDuration: () => isFinite(video.duration) ? video.duration * 1000 : 0,
    setRate: (x) => { try { video.playbackRate = x; } catch {} },
    setVolume: (v) => { video.volume = v; video.muted = v === 0; },
    getBuffered: () => {
      try {
        if (video.buffered.length) return video.buffered.end(video.buffered.length - 1) * 1000;
      } catch {}
      return 0;
    },
    destroy() { try { if (activeHls === hls) activeHls = null; hls && hls.destroy(); } catch {} video.removeAttribute("src"); video.load(); },
    get isReady() { return video.readyState >= 2; },
  };
}

function createVideoBackend(video) {
  const b = createHlsBackend(video);
  b.type = "mp4";
  return b;
}

function createYouTubeBackend(stage) {
  const frame = document.createElement("iframe");
  frame.className = "embed-frame";
  frame.allow = "autoplay; encrypted-media; fullscreen";
  frame.src = "about:blank";
  stage.appendChild(frame);
  let player = null, ready = false, ytState = -1;

  return {
    type: "youtube",
    async load(url) {
      const m = url.match(/(?:youtu\.be\/|v=|shorts\/|embed\/)([\w-]{11})/) || url.match(/^([\w-]{11})$/);
      const vid = m ? m[1] : "";
      await new Promise((res) => {
        if (window.YT && window.YT.Player) return res();
        const tag = document.createElement("script");
        tag.src = "https://www.youtube.com/iframe_api";
        window.onYouTubeIframeAPIReady = () => res();
        document.head.appendChild(tag);
        setTimeout(res, 6000);
      });
      player = new YT.Player(frame, {
        videoId: vid,
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
        events: {
          onReady: () => { ready = true; },
          // (fix 2026-09-15 v3) حالة التشغيل الحقيقية — كانت مفقودة فالمزامنة
          // كانت تنادي playVideo على طول مهما الحالة
          onStateChange: (e) => { ytState = e.data; },
        },
      });
    },
    play: () => player && player.playVideo(),
    pause: () => player && player.pauseVideo(),
    seek: (ms) => player && player.seekTo(ms / 1000, true),
    getPosition: () => (player && player.getCurrentTime ? player.getCurrentTime() * 1000 : 0),
    getDuration: () => (player && player.getDuration ? player.getDuration() * 1000 : 0),
    setRate: (x) => player && player.setPlaybackRate(x),
    setVolume: (v) => player && player.setVolume(Math.round(v * 100)),
    getBuffered: () => 0,
    destroy() { try { player && player.destroy(); } catch {} frame.remove(); },
    get isReady() { return ready; },
    ytState: () => ytState,
  };
}

function createEmbedBackend(stage, buildUrl) {
  const frame = document.createElement("iframe");
  frame.className = "embed-frame";
  frame.allow = "autoplay; fullscreen";
  stage.appendChild(frame);
  return {
    type: "embed",
    async load(url) { frame.src = buildUrl(url); },
    play() {}, pause() {}, seek() {},
    getPosition: () => 0, getDuration: () => 0,
    setRate() {}, setVolume() {}, getBuffered: () => 0,
    destroy() { frame.remove(); },
    get isReady() { return true; },
  };
}

/* ── بناء الباك إند حسب نوع المصدر ──────────────────────────── */
function buildBackend(srcType, url) {
  const stage = $("stage"), video = $("video");
  if (backend) { backend.destroy(); backend = null; }
  video.style.display = "none";
  switch (srcType) {
    case "youtube":
      backend = createYouTubeBackend(stage);
      break;
    case "twitch":
      backend = createEmbedBackend(stage, (u) => {
        const ch = u.match(/twitch\.tv\/([\w_]+)/);
        return ch ? `https://player.twitch.tv/?channel=${ch[1]}&parent=${location.hostname}&autoplay=true` : u;
      });
      break;
    case "kick":
      backend = createEmbedBackend(stage, (u) => {
        const ch = u.match(/kick\.com\/([\w_-]+)/);
        return ch ? `https://player.kick.com/${ch[1]}` : u;
      });
      break;
    case "hls":
      video.style.display = "";
      backend = createHlsBackend(video);
      break;
    default:
      video.style.display = "";
      // (fix 2026-09-15 #txt-hls) الرابط مش بامتداد فيديو واضح؟ يبقى ده
      // قائمة HLS متنكرة (سيرفرات ماي سيما بترجع urlset/master.txt) —
      // استخدم hls.js بدل تحميله كفيديو مباشر (كان بيفشل بصمت)
      if (!/\.(mp4|webm|mov|mkv)(\?|$)/i.test(String(url || ""))) {
        backend = createHlsBackend(video);
      } else {
        backend = createVideoBackend(video);
      }
  }
  return backend.load(url);
}

/* ── المزامنة ───────────────────────────────────────────────── */
async function fetchSession() {
  const res = await fetch(`${API}/session/${guildId}/${channelId}`, { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function sendControl(action, positionMs) {
  const body = { action };
  if (myUserId) body.userId = myUserId;
  if (typeof positionMs === "number") body.positionMs = Math.floor(positionMs);
  try {
    const res = await fetch(`${API}/session/${guildId}/${channelId}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
  } catch {}
  return null;
}

let syncOk = false;
function setSyncDot(ok) {
  if (ok === syncOk) return;
  syncOk = ok;
  const d = $("sync-dot");
  d.classList.toggle("show", session && !session.isLive ? true : ok);
  d.classList.toggle("bad", !ok);
}

/* (fix 2026-09-15 #stutter) كان فيه عاصفة seeks: المزامنة بتقذف seek عند
 * فرق 1 ثانية بس كل 1.5 ثانية — أي توقيف بسيط للفيديو (بفر) يخلق فرق
 * > 1ث فبيتعمل seek جديدة، وكل seek بتلغي تحميلات المقاطع الجارية في
 * النص (شبه المقاطع المبتورة في السيرفر) وتقفز لموضع مش موجود في البفر
 * → تقطيع أكتر → فرق أكبر → seek أكتر. الحل:
 *   1) المتحكم مصدر الحقيقة — عمره ما بيتقذف seek من السيرفر
 *   2) المشاهدون: عتبة 6 ثواني + ممنوع الseek وقت البفر + cooldown 6ث */
let lastAutoSeekAt = 0;
function applyRemoteState(s) {
  if (!backend || !backend.isReady || !s) return;
  // لا مزامنة موضع للمصادر المباشرة أو اليوتيوب/التويتش المدمجة
  if (session.isLive || backend.type === "embed") return;
  if (Date.now() < suppressSyncUntil) return;

  // حالة التشغيل — للجميع (تشغيل/إيقاف)
  const video = $("video");
  const actuallyPlaying = backend.type === "youtube" ? (playerStateYT() === 1) : !video.paused;
  if (s.isPlaying && !actuallyPlaying) backend.play().catch(() => {});
  if (!s.isPlaying && actuallyPlaying) backend.pause();

  // الموضع — المشاهدون فقط يتزامنوا مع المتحكم
  if (viewerMode) {
    const myPos = backend.getPosition();
    const remotePos = s.positionMs;
    const drift = Math.abs(myPos - remotePos);
    const SEEK_THRESHOLD = backend.type === "youtube" ? 3000 : 6000;
    if (s.isPlaying && drift > SEEK_THRESHOLD) {
      const buffering = backend.type !== "youtube" && video.readyState < 3;
      const onCooldown = Date.now() - lastAutoSeekAt < 6000;
      if (!buffering && !onCooldown) {
        lastAutoSeekAt = Date.now();
        backend.seek(remotePos);
      }
    }
  }
}

function playerStateYT() {
  // (fix 2026-09-15 v3) اقرأ الحالة من دالة الباك إند الفعلية — الفلترة كانت
  // بترجع undefined دايمًا فكل الأكواد اللي بتعتمد عليها كانت غلطانة
  try {
    if (backend && typeof backend.ytState === "function") return backend.ytState();
    return -1;
  } catch { return -1; }
}

let sessionMisses = 0;
function showSessionGone() {
  /* (fix 2026-09-17 #session-404-wait) الجلسة ضاعت (restart للـ API أو انتهت)
   * — المشغل كان بيفضل شاشة «جاري تجهيز الجودات» للأبد. دلوقتي رسالة واضحة. */
  const vid = document.getElementById("video");
  if (vid) { try { vid.pause(); } catch {} }
  document.querySelectorAll(".wait-screen, .wait, [data-wait]").forEach(el => { try { el.remove(); } catch {} });
  let overlay = document.getElementById("session-gone");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "session-gone";
    overlay.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;background:rgba(0,0,0,.88);z-index:9999;text-align:center;padding:24px";
    overlay.innerHTML = '<div style="font-size:44px;margin-bottom:12px">⚠️</div>' +
      '<div style="font-size:17px;font-weight:700;color:#fff;margin-bottom:6px">انتهت جلسة المشاهدة</div>' +
      '<div style="font-size:13px;color:#b8b8b8;max-width:420px;line-height:1.7">الجلسة اتقفلت (إعادة تشغيل للخدمة أو انتهاء تلقائي).<br>اطلب من المشرف تشغيل المحتوى تاني وادخل من اللينك الجديد.</div>';
    (document.body || document.documentElement).appendChild(overlay);
  }
}

async function syncLoop() {
  try {
    const s = await fetchSession();
    if (!s) {
      sessionMisses++;
      setSyncDot(false);
      /* (fix 2026-09-17) 12 فشل متتالي (~18 ثانية) = الجلسة راحت فعلاً */
      if (sessionMisses >= 12 && session) showSessionGone();
      return;
    }
    sessionMisses = 0;
    if (!session || s.id !== session.id || s.sourceUrl !== session.sourceUrl) {
      // جلسة جديدة/تغيّر المصدر
      if (!session || s.id !== session.id) initPlayer(s);
      else {
        session = s;
        const sc2 = String(s.requesterId || "");
        applyViewerMode(!!sc2 && !!myUserId && myUserId !== sc2);
        buildBackend(s.sourceType, relaySourceUrl(s));
      }
    } else {
      session = s;
      /* (fix 2026-09-16 #subs-async) الترجمة وصلت بعد بدء التشغيل —
       * اعرضها فورًا (بتيجي في الخلفية وبتتدفع للجلسة من البوت) */
      if (s.hasSubtitles && subsShownFor !== s.id) {
        try { attachSessionSubtitles(s); } catch {}
      }
      /* (owner request 2026-09-15 #own-quality) التدفق المولّد جهز بعد
       * الانتظار — ابدأ التشغيل عليه (جوداتنا الحقيقية) */
      if (pendingStreamWait && s.streamReady) {
        pendingStreamWait = false;
        streamWaitSince = 0;
        initPlayer(s);
        return;
      }
      /* (owner request 2026-09-15 #own-quality) لسه بنستنى — حدّث الرسالة */
      if (pendingStreamWait && !s.streamReady) {
        const waited = Date.now() - streamWaitSince;
        const msg = $("splash-msg");
        if (msg && waited > 4000) msg.textContent = "لسه بنجهّز الجودات ⚙️ — شوية كمان…";
      }
    }
    applyRemoteState(s);
    setSyncDot(true);
  } catch { setSyncDot(false); }
}

/* ── التهيئة والتشغيل ───────────────────────────────────────── */
function applyTheme(theme) {
  const r = document.documentElement.style;
  r.setProperty("--primary", theme?.primary || "#dc2626");
  r.setProperty("--accent", theme?.accent || "#ef4444");
  r.setProperty("--bg", theme?.bg || "#0b0d10");
  // (owner request 2026-09-15) خزّن ثيم السيرفر — التحميل الجاي يبدأ بيه فورًا
  try {
    localStorage.setItem("celestial-theme-" + guildId, JSON.stringify({
      primary: theme?.primary || "#dc2626",
      accent: theme?.accent || "#ef4444",
      bg: theme?.bg || "#0b0d10",
    }));
  } catch {}
}

// (owner request 2026-09-15) شاشة التحضير: بوستر + اسم الفيلم + ثيم السيرفر
// — وبتفضل ظاهرة لحد ما الفيديو يبقى جاهز فعلاً (بدل شاشة سودة صامتة)
function dressSplash(s) {
  const poster = String(s.poster || "").trim();
  // (fix v3 2026-09-15) الفحص كان على الرابط المُبروكَن (/api/...) بنمط https?://
  // فمكانش بيتحقق أبداً — البوستر عمره ما كان بيظهر! الصح: افحص الأصلي ثم بروكِنه
  if (poster && /^https?:\/\//i.test(poster)) {
    const proxied = posterProxyUrl(poster);
    if (proxied) {
      $("splash-poster").src = proxied;
      $("splash-poster").classList.add("show");
      $("splash-poster-bg").style.backgroundImage = `url("${proxied}")`;
      $("splash-poster-bg").classList.add("show");
    }
  }
  if (s.title) {
    $("splash-title").textContent = s.title;
    $("splash-title").classList.add("show");
  }
  $("splash-msg").textContent = s.isLive ? "جاري فتح البث…" : "جاري التشغيل…";
}

function hideSplashWhenReady() {
  const video = $("video");
  const hide = () => { $("splash").classList.add("hidden"); };
  if (!backend || backend.type === "youtube" || backend.type === "embed") {
    setTimeout(hide, 2200);
    return;
  }
  // (fix 2026-09-15) الإخفاء عند التشغيل الفعلي — مش مجرد جاهزية البيانات.
  // لو autoplay اتحظر تفضل شاشة البوستر ظاهرة (أحسن كتير من السودة)
  video.addEventListener("playing", hide, { once: true });
  const onProgress = () => {
    if (video.currentTime > 0.1) { hide(); video.removeEventListener("timeupdate", onProgress); }
  };
  video.addEventListener("timeupdate", onProgress);

  /* (fix 2026-09-15 #poster-play) كان فيه مؤقت أمان 15 ث بيقفل السبلاش حتى
   * لو الفيديو عمره ما اشتغل — فالمستخدم يشوف البوستر وسودة من غير أي
   * توضيح ولا إعادة محاولة. الآن: مراقبة حقيقية — الفيديو لازم يشتغل،
   * ولو اتأخر بنوضّح الحالة، ولو فشل بنعيد التحميل تلقائيًا (لحد 3 مرات)
   * وبعدها رسالة واضحة للمستخدم. */
  const startedAt = Date.now();
  const watch = setInterval(() => {
    if (!backend || !session) { clearInterval(watch); return; }
    if (video.currentTime > 0.1 || !video.paused) { clearInterval(watch); return; }
    const waited = Date.now() - startedAt;
    if (waited < 12000) return; // استنى شوية — الجلسات الأولية بتاخد وقت
    if (waited < 30000) {
      $("splash-msg").textContent = "لسه بنجهّز الفيلم… ثواني";
      return;
    }
    clearInterval(watch);
    if (playerReloadCount < 3) {
      playerReloadCount++;
      $("splash-msg").textContent = `المصدر بطيء — إعادة محاولة (${playerReloadCount}/3)…`;
      try { initPlayer(session); } catch {}
    } else {
      $("splash-msg").textContent = "المصدر مش راضي يشتغل — شغّل الفيلم تاني من البوت";
    }
  }, 2000);
  video.addEventListener("playing", () => clearInterval(watch), { once: true });
}

/* (fix 2026-09-15 #poster-play) عدّاد إعادة تحميل المشغل — عشان ما نلفش
 * على إعادة محاولة لا نهائية لو المصدر ميت فعلاً */
let playerReloadCount = 0;

/* (fix 2026-09-15) لو المتصفح رفض التشغيل حتى مكتوم — السبلاش تبقى زرار تشغيل */
let splashTapToPlay = false;
$("splash").addEventListener("click", () => {
  if (!splashTapToPlay || !backend) return;
  splashTapToPlay = false;
  const video = $("video");
  if (video) video.muted = false;
  backend.play().catch(() => {});
  $("splash-msg").textContent = "جاري التشغيل…";
  showControls();
});

function initPlayer(s) {
  // (fix 2026-09-15 #poster-play) جلسة جديدة = تصفير عدّاد إعادة المحاولة
  if (!session || session.id !== s.id) playerReloadCount = 0;
  session = s;
  applyTheme(s.theme);
  // (owner request 2026-09-15) هوية المشاهد من الـ SDK + وضع المتحكم/المشاهد
  myUserId = (window.__discordUser && window.__discordUser.id) || myUserId;
  const sessionController = String(s.requesterId || "");
  applyViewerMode(!!sessionController && !!myUserId && myUserId !== sessionController);
  $("title").textContent = s.title || "مشاهدة";
  $("req-badge").textContent = s.requesterName ? `طلبها: ${s.requesterName}` : "";
  $("live-badge").style.display = s.isLive ? "inline-block" : "none";
  // (owner request 2026-09-15 v3) البوستر بيتحط كـ poster attribute على الفيديو
  // نفسه — فيظهر مكان الشاشة السودة وقت الوقوف أو البفرينج
  try {
    const vp = posterProxyUrl(String(s.poster || "").trim());
    if (vp && (/^https?:\/\//i.test(vp) || vp.startsWith("/api/"))) $("video").poster = vp;
  } catch {}
  // (owner request 2026-09-15) املأ شاشة التحضير بالبوستر والاسم — وسيبها
  // ظاهرة لحد ما الفيديو يجهز (بديل الشاشة السودة)
  dressSplash(s);

  // (owner request 2026-09-15 #kisskh-subs) ترجمة kisskh — الجلسة بتوصل
  // بترجمة عربية جاهزة (VTT عبر سيرفرنا) — تتحط كـ track على الفيديو
  // وتشتغل تلقائيًا + زرار CC للتغيير
  try { attachSessionSubtitles(s); } catch {}

  /* (owner request 2026-09-15 #own-quality) التدفق المولّد أولى — جوداتنا
   * المضغوطة (طلب الأونر: الضغط قبل التشغيل) بتضمن بداية سلسة على أي نت.
   * لو لسه بيتجهز: انتظر على شاشة التحضير (سقف 60 ثانية وبعدها نكمل
   * على ريلي المصدر مباشرة). */
  if (s.streamUrl && !s.streamReady) {
    if (!streamWaitSince) streamWaitSince = Date.now();
    const waited = Date.now() - streamWaitSince;
    if (waited < 60000) {
      pendingStreamWait = true;
      $("splash").classList.remove("hidden");
      $("splash-msg").textContent = waited < 25000
        ? "جاري ضغط الفيلم وتجهيز الجودات ⚙️ — ثواني…"
        : "لسه بنجهّز — بنضمن أعلى سلاسة 🎯";
      return; // syncLoop هيعيد initPlayer أول ما الجلسة تظهر streamReady
    }
    // 60 ثانية ولسه مش جاهز — اكمل على ريلي المصدر مباشرة
    pendingStreamWait = false;
    streamWaitSince = 0;
  }

  buildBackend(s.sourceType, bestSourceUrl(s)).then(() => {
    if (s.positionMs > 3000) backend.seek(s.positionMs);
    if (s.isPlaying) backend.play().catch(() => {});
    // (owner request 2026-09-15) لوحة التحكم تنزل فورًا أول ما الفيلم يشتغل
    showControls();
    hideControlsSoon(6000);
    hideSplashWhenReady();
  }).catch((e) => {
    $("splash").classList.remove("hidden");
    $("splash-msg").textContent = "تعذر تحميل المصدر — هنعيد المحاولة";
    setTimeout(() => initPlayer(s), 5000);
  });
}

/* ── أزرار التحكم ───────────────────────────────────────────── */
function setPlayIcons(playing) {
  $("ic-play").style.display = playing ? "none" : "";
  $("ic-pause").style.display = playing ? "" : "none";
}

function togglePlay(local) {
  if (!backend) return;
  if (viewerMode && local !== false) { toast("وضع المشاهدة — المشاهدة فقط"); return; }
  const video = $("video");
  const playing = backend.type === "youtube" ? playerStateYT() === 1 : !video.paused;
  if (playing) {
    backend.pause();
    setPlayIcons(false);
    if (local !== false) sendControl("pause");
  } else {
    backend.play().catch(() => {});
    setPlayIcons(true);
    if (local !== false) sendControl("play", backend.getPosition());
  }
  suppressSyncUntil = Date.now() + 2500;
}

function seekBy(deltaMs, zoneEl) {
  if (!backend || session?.isLive || backend.type === "embed") return;
  const cur = backend.getPosition();
  const dur = backend.getDuration() || Infinity;
  const target = Math.max(0, Math.min(cur + deltaMs, dur - 500));
  backend.seek(target);
  sendControl("seek", target);
  suppressSyncUntil = Date.now() + 2500;
  showRipple(zoneEl, deltaMs > 0 ? "10+" : "10−", "ثانية");
}

function showRipple(zone, big, small) {
  const r = document.createElement("div");
  r.className = "ripple";
  r.innerHTML = `<span>${big}</span><small>${small}</small>`;
  zone.appendChild(r);
  setTimeout(() => r.remove(), 600);
}

function showCenterIcon(playing) {
  const c = $("center-icon");
  c.innerHTML = playing
    ? '<svg width="30" height="30" viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>'
    : '<svg width="30" height="30" viewBox="0 0 24 24" fill="#fff"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  c.classList.remove("show");
  void c.offsetWidth; // restart animation
  c.classList.add("show");
  setTimeout(() => c.classList.remove("show"), 700);
}

/* ── إظهار/إخفاء عناصر التحكم ───────────────────────────────── */
function showControls() {
  controlsVisible = true;
  $("controls").classList.remove("hidden");
  $("header").classList.remove("hidden");
  hideControlsSoon();
}
function hideControls() {
  controlsVisible = false;
  $("controls").classList.add("hidden");
  $("header").classList.add("hidden");
  $("speed-menu").classList.remove("open");
  $("quality-menu").classList.remove("open");
}
function hideControlsSoon(delay = 3000) {
  clearTimeout(hideTimer);
  const video = $("video");
  const playing = backend && backend.type !== "youtube" ? !video.paused : true;
  // (v3) على اللمس سيبها ثانية زيادة — المستخدم لسه بيدور على الأزرار
  const isTouch = matchMedia && matchMedia("(hover: none)").matches;
  if (session && (session.isPlaying || session.isLive) && playing) {
    hideTimer = setTimeout(hideControls, isTouch ? delay + 1500 : delay);
  }
}

/* ── الإيماءات (زي يوتيوب) ──────────────────────────────────── */
function handleTap(zone, e) {
  const now = Date.now();
  const dt = now - lastTapTime;
  lastTapTime = now;

  if (dt < 300) {
    // نقر مزدوج
    lastTapTime = 0;
    // (v3 2026-09-15) مراّة زي يوتيوب العربي: يمين = رجوع 10، شمال = تقديم 10
    // (متوافقة مع سهم يمين = رجوع من الكيبورد)
    if (zone === "left") seekBy(10000, $("gz-left"));
    else if (zone === "right") seekBy(-10000, $("gz-right"));
    else {
      // النص: تشغيل/إيقاف
      const playing = backend && backend.type !== "youtube" ? !$("video").paused : (playerStateYT() === 1);
      togglePlay();
      showCenterIcon(!playing);
    }
  } else {
    // نقرة واحدة — إظهار/إخفاء الأزرار (بعد انتظار لو جت تانية)
    setTimeout(() => {
      if (lastTapTime === 0) return; // حصلت نقرة تانية
      if (controlsVisible) hideControls(); else showControls();
    }, 280);
  }
}

["left", "center", "right"].forEach((z) => {
  const el = $(`gz-${z}`);
  // (fix v3 2026-09-15) passive:false + منع السلوك الافتراضي على اللمس —
  // يقفل زووم النقر المزدوج بتاع iOS ويخلي اللمسة تستجيب فوراً
  el.addEventListener("pointerdown", (e) => {
    if (e.button === 2) return;
    handleTap(z === "center" ? "center" : z, e);
  }, { passive: true });
  el.addEventListener("touchstart", () => {}, { passive: true });
  el.style.touchAction = "manipulation";
});

// تحريك الماوس يظهر الأزرار
// (fix v3 2026-09-15) الماوس بس! على الموبايل pointermove بينذر مع أي لمسة
// فكان بيفتح الأزرار فور إخفائها — عناصر التحكم كانت "بالعافية تفتح"
$("stage").addEventListener("pointermove", (e) => {
  if (e.pointerType === "mouse") showControls();
});

/* ── شريط التقدم ────────────────────────────────────────────── */
const seekWrap = $("seek-wrap"), seekBar = $("seek-bar"), seekThumb = $("seek-thumb");
let dragging = false;

function seekFracToMs(frac) {
  const dur = backend ? backend.getDuration() : 0;
  return Math.max(0, Math.min(1, frac)) * dur;
}
function updateSeekUI(posMs) {
  const dur = backend ? backend.getDuration() : 0;
  const frac = dur > 0 ? Math.min(1, posMs / dur) : 0;
  $("seek-played").style.width = (frac * 100) + "%";
  seekThumb.style.left = (frac * 100) + "%";
  const buf = backend && backend.getBuffered ? backend.getBuffered() : 0;
  $("seek-buffered").style.width = (dur > 0 ? Math.min(100, (buf / dur) * 100) : 0) + "%";
}

function fracFromEvent(e) {
  const r = seekBar.getBoundingClientRect();
  // الشريط باتجاه LTR داخليًا (الفيديو عالمي)
  return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
}

seekWrap.addEventListener("pointerdown", (e) => {
  if (!backend || session?.isLive || backend.type === "embed") return;
  dragging = true;
  seekWrap.classList.add("dragging");
  seekWrap.setPointerCapture(e.pointerId);
  const frac = fracFromEvent(e);
  const ms = seekFracToMs(frac);
  updateSeekUI(ms);
  const st = $("seek-time");
  st.style.display = "block";
  st.style.left = (frac * 100) + "%";
  st.textContent = fmtTime(ms);
});
seekWrap.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  const frac = fracFromEvent(e);
  const ms = seekFracToMs(frac);
  updateSeekUI(ms);
  const st = $("seek-time");
  st.style.left = (frac * 100) + "%";
  st.textContent = fmtTime(ms);
});
seekWrap.addEventListener("pointerup", (e) => {
  if (!dragging) return;
  dragging = false;
  seekWrap.classList.remove("dragging");
  $("seek-time").style.display = "none";
  const ms = seekFracToMs(fracFromEvent(e));
  backend.seek(ms);
  sendControl("seek", ms);
  suppressSyncUntil = Date.now() + 2500;
});

/* ── الأزرار ────────────────────────────────────────────────── */
$("btn-play").addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });

/* (v3 2026-09-15) فول سكرين قوي — كل المتصفحات + تغيير أيقونة الزرار */
function fsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
function updateFsIcon() {
  const on = !!fsElement();
  $("ic-fs-enter").style.display = on ? "none" : "";
  $("ic-fs-exit").style.display = on ? "" : "none";
}
document.addEventListener("fullscreenchange", updateFsIcon);
document.addEventListener("webkitfullscreenchange", updateFsIcon);

async function toggleFullscreen() {
  try {
    if (fsElement()) {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } else {
      const el = document.documentElement;
      if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: "hide" });
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      else if ($("video").webkitEnterFullscreen) $("video").webkitEnterFullscreen(); // iOS
      else { toast("المتصفح مش بيدعم ملء الشاشة هنا"); return; }
    }
    updateFsIcon();
  } catch (e) {
    toast("ملء الشاشة اترفض — جرب زرار الأكتفتي فوق");
  }
}
$("btn-fs").addEventListener("click", async (e) => {
  e.stopPropagation();
  await toggleFullscreen();
});

let lastVol = 1;
function applyVolumeUI(v) {
  $("ic-vol").style.display = v > 0 ? "" : "none";
  $("ic-mute").style.display = v > 0 ? "none" : "";
  const sl = $("vol-slider");
  sl.value = Math.round(v * 100);
  // (v3) تعبئة السلايدر لونه أبيض لحد درجة الصوت
  sl.style.setProperty("--vol", Math.round(v * 100) + "%");
  if (backend) backend.setVolume(v);
}
$("vol-slider").addEventListener("input", (e) => {
  const v = parseInt(e.target.value, 10) / 100;
  lastVol = v > 0 ? v : lastVol;
  applyVolumeUI(v);
});
$("btn-vol").addEventListener("click", (e) => {
  e.stopPropagation();
  const cur = parseInt($("vol-slider").value, 10) / 100;
  applyVolumeUI(cur > 0 ? 0 : (lastVol || 1));
});

/* ── (owner request 2026-09-15 #kisskh-subs) ترجمة الجلسة + زرار CC ── */
/* الجلسة ممكن توصل بترجمة عربية (kisskh) — تتحول VTT على السيرفر
 * وتتعرض هنا كـ track على عنصر الفيديو (المتصفح بيرسمها بنفسه).
 * زرار CC بيشغل/بيقفل الترجمة. */
let ccOn = true;
let subsShownFor = ""; // (fix 2026-09-16 #subs-async) آخر جلسة اتعرضت ترجمتها
function attachSessionSubtitles(s) {
  const video = $("video");
  // امسح ترجمات الجلسة السابقة (track الخاصة بينا فقط)
  video.querySelectorAll("track[data-sess]").forEach((t) => t.remove());
  const ccBtn = $("btn-cc");
  if (!s || !s.hasSubtitles) {
    if (ccBtn) ccBtn.style.display = "none";
    return;
  }
  subsShownFor = s.id;
  if (ccBtn) ccBtn.style.display = "";
  const tr = document.createElement("track");
  tr.kind = "subtitles";
  tr.srclang = "ar";
  tr.label = "العربية";
  tr.default = true;
  tr.setAttribute("data-sess", s.id);
  tr.src = `${API}/subs/${s.id}`;
  video.appendChild(tr);
  // المتصفح ساعات محتاج تفعيل وضع العرض يدويًا بعد التحميل
  tr.addEventListener("load", () => { applyCcMode(); });
  setTimeout(applyCcMode, 800);
  setTimeout(applyCcMode, 2500);
}
function applyCcMode() {
  const video = $("video");
  const btn = $("btn-cc");
  try {
    for (const t of video.textTracks) {
      if (t.language === "ar" || t.label === "العربية") t.mode = ccOn ? "showing" : "hidden";
    }
  } catch {}
  if (btn) btn.classList.toggle("on", ccOn);
}
$("btn-cc").addEventListener("click", (e) => {
  e.stopPropagation();
  ccOn = !ccOn;
  applyCcMode();
  showControls();
  toast(ccOn ? "الترجمة: شغالة" : "الترجمة: مقفولة");
});

/* ── (owner request 2026-09-15) منتقي الجودة — زي اليوتيوب بالظبط ── */
/* 3 خيارات سريعة + اختيار يدوي (360/480/720/1080 حسب المتاح من المصدر):
 *   اوتوماتيك = hls.js ABR بيختار الجودة حسب سرعة النت لحظيًا (الافتراضي)
 *   موفر البيانات = أقل جودة + بفر أصغر — أقل استهلاك
 *   أعلى جودة = أعلى مستوى متاح مهما كانت السرعة */
function buildQualityMenu(levels) {
  const box = $("quality-levels");
  if (!box) return;
  box.innerHTML = "";
  const note = $("quality-note");
  if (!activeHls || !levels || !levels.length) {
    // مصدر بجودة واحدة (mp4 مباشر / بلايليست مفرد / سفاري أصلي)
    if (note) {
      note.style.display = "";
      note.textContent = "المصدر ده بجودة واحدة";
    }
    return;
  }
  if (note) note.style.display = "none";
  // رتب من الأعلى للأقل زي يوتيوب
  const idxs = levels.map((_, i) => i).sort((a, b) => (levels[b].height || levels[b].bitrate || 0) - (levels[a].height || levels[a].bitrate || 0));
  for (const i of idxs) {
    const l = levels[i];
    const btn = document.createElement("button");
    btn.dataset.q = String(i);
    btn.textContent = l.height ? l.height + "p" : "مستوى " + (i + 1);
    box.appendChild(btn);
  }
}

function setQualityMode(mode) {
  qualityMode = mode;
  if (!activeHls || !(activeHls.levels || []).length) {
    toast("المصدر ده بجودة واحدة بس");
    return;
  }
  const levels = activeHls.levels;
  /* (fix 2026-09-15 #level-order) الاختيار بالارتفاع مش بالفهرس —
   * كان «موفر البيانات» بياخد المستوى 0 وهو أعلى جودة (قبل ترتيب الماستر
   * التصاعدي) فيشتغل 1040p على نت موبايل = تقطيع. الآن: أدنى/أعلى بالارتفاع */
  const levelByHeight = (wantLowest) => {
    let best = 0;
    for (let i = 1; i < levels.length; i++) {
      const cur = levels[i].height || levels[i].bitrate || 0;
      const bst = levels[best].height || levels[best].bitrate || 0;
      if (wantLowest ? cur < bst : cur > bst) best = i;
    }
    return best;
  };
  if (mode === "auto") {
    activeHls.currentLevel = -1; // ABR — الجودة المناسبة حسب سرعة النت (يبدأ أدنى ويطلع)
    activeHls.config.maxBufferLength = 90;
  } else if (mode === "saver") {
    activeHls.currentLevel = levelByHeight(true); // أقل جودة فعلًا
    activeHls.config.maxBufferLength = 30;
  } else if (mode === "high") {
    activeHls.currentLevel = levelByHeight(false); // أعلى جودة فعلًا
    activeHls.config.maxBufferLength = 90;
  } else {
    const idx = parseInt(mode, 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < levels.length) {
      activeHls.currentLevel = idx;
      activeHls.config.maxBufferLength = 90;
    }
  }
}

$("btn-quality").addEventListener("click", (e) => {
  e.stopPropagation();
  $("quality-menu").classList.toggle("open");
  $("speed-menu").classList.remove("open");
  showControls();
});
$("quality-menu").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-q]");
  if (!btn) return;
  e.stopPropagation();
  document.querySelectorAll("#quality-menu button[data-q]").forEach((x) => x.classList.remove("active"));
  btn.classList.add("active");
  setQualityMode(btn.dataset.q);
  $("quality-menu").classList.remove("open");
  const label = btn.textContent.trim();
  toast(label === "اوتوماتيك ✦" ? "الجودة: اوتوماتيك — حسب سرعة نتك" : "الجودة: " + label);
});

$("btn-speed").addEventListener("click", (e) => {
  e.stopPropagation();
  $("speed-menu").classList.toggle("open");
  $("quality-menu").classList.remove("open");
});
document.querySelectorAll("#speed-menu button").forEach((b) => {
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    document.querySelectorAll("#speed-menu button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    const rate = parseFloat(b.dataset.s);
    if (backend) backend.setRate(rate);
    $("speed-menu").classList.remove("open");
    toast("السرعة: " + b.textContent);
  });
});

/* ── حلقة الواجهة (تحديث الوقت والشريط) ────────────────────── */
setInterval(() => {
  if (!backend) return;
  const video = $("video");
  const pos = backend.getPosition();
  const dur = backend.getDuration();
  $("t-cur").textContent = session?.isLive ? "مباشر" : fmtTime(pos);
  $("t-dur").textContent = session?.isLive ? "" : fmtTime(dur);
  if (!dragging) updateSeekUI(pos);
  if (backend.type !== "youtube") {
    setPlayIcons(!video.paused);
  }
  // نبضة للمزامنة الدقيقة كل ~3 ثواني (الموضع المحلي يرفع للسيرفر)
  // (fix 2026-09-15 #stutter) أسرع شوية — السيرفر بياخد موضع المتحكم
  // مباشرة دلوقتي فالمشاهدين بيشوفوا موضعه الحقيقي أدق
  if (!session?.isLive && backend.type !== "embed") {
    if ((!suppressSyncUntil || Date.now() > suppressSyncUntil) && Date.now() - (window.__lastHb || 0) > 3000) {
      window.__lastHb = Date.now();
      sendControl("heartbeat", pos);
    }
  }
}, 500);


/* (fix 2026-09-15) الريلي نفس-الأصل: CDN الأفلام بيرفض بدون Referer صحيح
 * ومفيش CORS — فالمصدر بيمر عبر سيرفرنا بالهيدرز الصحيحة وروابط الـ playlist
 * بتتكتب من تاني عشان المقاطع كلها تمر عبر نفس المسار. */

/* (fix 2026-09-15) البوستر عبر سيرفرنا — يظهر دايمًا مهما كان المتصفح */
function posterProxyUrl(url) {
  try {
    if (!url || !/^https?:\/\//i.test(url)) return url || "";
    const b64 = btoa(url).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `/api/activity/poster/${b64}`;
  } catch { return url; }
}

function relaySourceUrl(s) {
  try {
    if (!s || !s.id || !s.sourceUrl || !/^https?:\/\//i.test(s.sourceUrl)) return s ? s.sourceUrl : "";
    if (s.sourceType !== "hls" && s.sourceType !== "mp4") return s.sourceUrl;
    const b64 = btoa(s.sourceUrl).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `/api/activity/hls/${s.id}/${b64}`;
  } catch { return s ? s.sourceUrl : ""; }
}

/* (owner request 2026-09-15 #own-quality) أفضل مصدر للمشغل:
 * التدفق المولّد (جوداتنا) لو جاهز — وإلا ريلي المصدر مباشرة */
function bestSourceUrl(s) {
  if (s && s.streamUrl && s.streamReady) return s.streamUrl;
  return relaySourceUrl(s);
}

/* (fix 2026-09-15 #static-master) الماستر بقى ثابت من البداية (السلم
 * كامل — الجودات غير الجاهزة بتيجي stub) — مفيش إعادة بناء أبدًا.
 * كانت refreshGrowingMaster بتعيد بناء hls كل ما جودة تظهر = تجميدات
 * متكررة أثناء المشاهدة (سبب التقطيع اللي شافه المستخدم!) — اتشالت. */

/* ── البداية ────────────────────────────────────────────────── */
(async function boot() {
  if (!isEmbedded) {
    $("splash-msg").textContent = "افتح من داخل ديسكورد";
    return;
  }
  try {
    const s = await fetchSession();
    if (!s) {
      $("splash-msg").textContent = "مفيش محتوى شغال — اطلب من البوت تشغيل فيلم";
      // دورة انتظار — أول ما البوت ينشئ جلسة تبدأ تلقائيًا
      const wait = setInterval(async () => {
        try {
          const s2 = await fetchSession();
          if (s2) { clearInterval(wait); initPlayer(s2); }
        } catch {}
      }, 2500);
      return;
    }
    initPlayer(s);
  } catch (e) {
    $("splash-msg").textContent = "تعذر الاتصال";
  }
})();


// (owner request 2026-09-15) لما الهوية توصل من الـ OAuth — أعد تقييم وضع المشاهد فورًا
document.addEventListener("discord:identified", (ev) => {
  myUserId = (ev.detail && ev.detail.id) || "";
  if (session) {
    const sc = String(session.requesterId || "");
    applyViewerMode(!!sc && !!myUserId && myUserId !== sc);
  }
});

// حلقة المزامنة الدورية
setInterval(syncLoop, 1500);

// لوحة المفاتيح (كمبيوتر)
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" || e.code === "MediaPlayPause") { e.preventDefault(); togglePlay(); showCenterIcon(false); }
  else if (e.code === "ArrowRight") seekBy(-10000, $("gz-left")); // RTL: يمين = رجوع
  else if (e.code === "ArrowLeft") seekBy(10000, $("gz-right"));
  else if (e.code === "KeyF") $("btn-fs").click();
  else if (e.code === "KeyM") $("btn-vol").click();
  showControls();
});
