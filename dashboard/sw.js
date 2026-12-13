/* Celestial Bot — Service Worker */
const CACHE_NAME = "celestial-dashboard-v2";

self.addEventListener("install", (e) => {
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(key => key.startsWith("celestial-") && key !== CACHE_NAME).map(key => caches.delete(key))
    )).then(() => clients.claim())
  );
});

self.addEventListener("push", (e) => {
  if (!e.data) return;
  let data;
  try { data = e.data.json(); } catch { data = { title: "Celestial Bot", body: e.data.text() }; }

  const title = data.title || "Celestial Bot";
  const options = {
    body: data.body || "",
    icon: "/dashboard/logo.png",
    badge: "/dashboard/logo.png",
    tag: data.tag || "celestial-notification",
    renotify: true,
    requireInteraction: data.requireInteraction || false,
    dir: "rtl",
    lang: "ar",
    data: { url: data.url || "/dashboard/" },
    actions: data.actions || [],
  };

  e.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/dashboard/";
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes("/dashboard") && "focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
