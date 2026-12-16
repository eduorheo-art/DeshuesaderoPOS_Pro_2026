// service-worker.js - Caché, PWA offline y Background Sync de cola
const CACHE_NAME = "yonke-pos-cache-v9";
const SHARED_RESPONSE_LIMIT = 1048576;
const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.jpg",
  "./icon-512.jpg",
  "./apple-touch-icon.png",
  "./js/cloud_config.js",
  "./js/local_store.js",
  "./js/sync_engine.js",
  "./js/db.js",
  "./js/excel_sync.js",
  "./js/excel_import.worker.js"
];

async function receiveGeminiShare(request) {
  const randomBytes = new Uint8Array(16);
  crypto.getRandomValues(randomBytes);
  const token = Array.from(randomBytes, byte => byte.toString(16).padStart(2, "0")).join("");
  const payload = { title: "", text: "", url: "", fileName: "", error: "" };

  try {
    const formData = await request.formData();
    payload.title = String(formData.get("title") || "");
    payload.text = String(formData.get("text") || "");
    payload.url = String(formData.get("url") || "");
    const file = formData.get("files");
    if (file && typeof file !== "string") {
      const isTextFile = ["application/json", "text/plain"].includes(file.type) || /\.(json|txt)$/i.test(file.name);
      if (!isTextFile) {
        payload.error = "Solo se aceptan respuestas JSON o TXT.";
      } else if (file.size > SHARED_RESPONSE_LIMIT) {
        payload.error = "El archivo compartido excede el límite de 1 MB.";
      } else {
        payload.fileName = file.name || "";
        payload.text = await file.text();
      }
    } else if (new Blob([payload.text]).size > SHARED_RESPONSE_LIMIT) {
      payload.text = "";
      payload.error = "El texto compartido excede el límite de 1 MB.";
    }
  } catch (error) {
    payload.error = `No se pudo leer el contenido compartido: ${error.message || error}`;
  }

  const cache = await caches.open(CACHE_NAME);
  const cachedRequests = await cache.keys();
  for (const cachedRequest of cachedRequests) {
    if (!new URL(cachedRequest.url).pathname.includes("/__yonke_gemini_share__/")) continue;
    const cachedResponse = await cache.match(cachedRequest);
    const createdAt = Number(cachedResponse?.headers.get("X-Shared-At") || 0);
    if (!createdAt || Date.now() - createdAt > 3600000) await cache.delete(cachedRequest);
  }
  const sharedResponseUrl = new URL(`__yonke_gemini_share__/${token}`, self.registration.scope);
  await cache.put(sharedResponseUrl.href, new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Shared-At": String(Date.now())
    }
  }));
  const redirectUrl = new URL("./", self.registration.scope);
  redirectUrl.searchParams.set("gemini_share", token);
  return Response.redirect(redirectUrl.href, 303);
}

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of ASSETS_TO_CACHE) {
        try {
          await cache.add(asset);
        } catch (err) {
          console.warn("Recurso opcional no cacheado:", asset);
        }
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const appRootPath = new URL("./", self.registration.scope).pathname;
  if (e.request.method === "POST" && url.pathname === appRootPath && url.searchParams.has("gemini-share")) {
    e.respondWith(receiveGeminiShare(e.request));
    return;
  }

  if (e.request.method === "GET" && url.pathname === appRootPath && url.searchParams.has("gemini_share")) {
    e.respondWith(fetch(e.request).catch(() => caches.match(new URL("./index.html", self.registration.scope))));
    return;
  }

  if (e.request.method === "GET" && /\/__yonke_gemini_share__\/[a-f0-9]{32}$/i.test(url.pathname)) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const response = await cache.match(e.request);
      if (!response) {
        return new Response(JSON.stringify({ error: "La respuesta compartida ya no está disponible." }), {
          status: 404,
          headers: { "Content-Type": "application/json; charset=utf-8" }
        });
      }
      await cache.delete(e.request);
      return response;
    })());
    return;
  }

  const isLocalJs = url.pathname.includes("/js/") || url.pathname.endsWith("index.html");
  if (isLocalJs) {
    e.respondWith(
      fetch(e.request).then((response) => {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(e.request, copy));
        return response;
      }).catch(() => caches.match(e.request))
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then((cachedResponse) => {
      return cachedResponse || fetch(e.request).catch(() => cachedResponse);
    })
  );
});

self.addEventListener("sync", (e) => {
  if (e.tag === "yonke-sync-queue") {
    e.waitUntil(
      self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((clients) => {
        clients.forEach((client) => {
          client.postMessage({ type: "YONKE_BACKGROUND_SYNC" });
        });
      })
    );
  }
});
