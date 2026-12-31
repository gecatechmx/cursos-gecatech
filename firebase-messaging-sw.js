// Service worker del Portal Gecatech (v42.8, PWA + notificaciones push;
// v42.74: al tocar un recordatorio abre su sección exacta).
// Vive en la RAÍZ del repo (gecatechmx.com/firebase-messaging-sw.js)
// para que su alcance (scope "/") cubra ambos portales: /maestros/ y
// /alumnos/. Hace dos cosas:
//  1. Push con Firebase Cloud Messaging: cuando llega una notificación
//     (comprobante, aviso, pago confirmado/rechazado), la muestra aunque
//     el portal esté cerrado. Al tocarla abre el portal que corresponde.
//  2. Caché del shell del portal: abre más rápido lo que ya se visitó.
//     Solo se cachean los portales, los manifests y los íconos; la página
//     pública de cursos y todo lo demás pasa directo a la red, sin caché.
// La configuración de Firebase es la misma del portal (identificadores
// públicos, igual que en los HTML de maestros y alumnos); la llave VAPID
// NO va aquí: solo la usa el portal al registrar el token.
// iPhone: la push web solo funciona si la app está instalada en inicio
// y el iOS es 16.4 o más; en Android funciona desde Chrome con el permiso.
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyDTvUXG5wCIFKy7dVD5RhOhMRRrj8B6a5g",
  authDomain: "portal-maestros-gecatech.firebaseapp.com",
  projectId: "portal-maestros-gecatech",
  storageBucket: "portal-maestros-gecatech.firebasestorage.app",
  messagingSenderId: "874181432740",
  appId: "1:874181432740:web:bdd642fc242acdae159d31"
});

const messaging = firebase.messaging();

// La notificación llega con el portal cerrado: se muestra con título,
// texto e ícono de Gecatech. data.url dice qué portal abrir al tocarla.
messaging.onBackgroundMessage((payload) => {
  const n = (payload && payload.notification) || {};
  const data = (payload && payload.data) || {};
  const title = n.title || data.title || "Portal Gecatech";
  const options = {
    body: n.body || data.body || "",
    tag: data.tag || ("gecatech-" + Date.now()),
    renotify: true,
    vibrate: [200, 100, 200],
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: data.url || "/maestros/" },
  };
  return self.registration.showNotification(title, options);
});

// Al tocar la notificación se abre (o se enfoca) el portal que toca.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/maestros/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
      // v42.74: la url puede traer ?seccion=...&ficha=... (recordatorio
      // a su sección exacta). Si ya hay una ventana de ese portal, se
      // navega a la url completa y se enfoca, en vez de abrir otra.
      let targetPath = url;
      try { targetPath = new URL(url, self.location.origin).pathname; } catch (e) {}
      for (const client of list) {
        let clientPath = "";
        try { clientPath = new URL(client.url).pathname; } catch (e) {}
        if (clientPath === targetPath && "focus" in client) {
          if ("navigate" in client && client.url.indexOf(url) === -1) {
            try { await client.navigate(url); } catch (e) { /* se enfoca igual */ }
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
      return undefined;
    })
  );
});

// ---------- Caché del shell del portal ----------
// Solo portales, manifests e íconos. La página de cursos (/) y todo lo
// demás pasa a la red sin tocarse. Estrategia network-first con
// respaldo de caché: si hay internet, siempre se sirve lo nuevo; sin
// internet, se abre lo último que se visitó.
const PWA_CACHE = "gecatech-portal-v16"; // v42.89: material de tareas visible en el portal // v42.85: refresca el shell (adjuntos visibles con enlace)
const PWA_SHELL = [
  "/maestros/",
  "/alumnos/",
  "/manifest-maestros.json",
  "/manifest-alumnos.json",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

function pwaIsPortalRequest(url) {
  if (url.origin !== self.location.origin) return false;
  const p = url.pathname;
  return p === "/maestros/" || p === "/alumnos/" || p === "/manifest-maestros.json" || p === "/manifest-alumnos.json" || p.indexOf("/icons/") === 0;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(PWA_CACHE).then((cache) => cache.addAll(PWA_SHELL)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== PWA_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }
  if (!pwaIsPortalRequest(url)) return; // lo demás pasa a la red sin caché
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(PWA_CACHE).then((cache) => cache.put(req, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
