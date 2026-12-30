/* 排班日历离线缓存。两种部署共用这一份 sw.js，它必须和应用页同目录：
   1) Muse 托管：应用页 assets/app.html + 本文件 assets/sw.js
      （根 index.html 只是跳转壳，托管平台只打包 index.html + assets/）；
   2) GitHub Pages 根目录：应用页改名 index.html 放根目录 + 本文件放根目录，
      页面 register("./sw.js") 注册，桌面图标指向根目录。
   所以预缓存不能写死 app.html：按 app.html → index.html → ./ →
   assets/app.html 逐个试，认准应用页标记才存，并存到全部页面键下，
   哪种部署、从哪个地址打开都能命中。旧版只认 app.html，根目录部署时
   抓到 404、安装直接失败，状态就一直报「离线缓存未生效」。
   策略：cache-first 秒开 + 后台更新。第一次完整加载后页面存进手机
   本地缓存，之后桌面图标打开不用等网络、断网也能进；联网时后台
   拉最新版存好，有更新通知页面。 */
var CACHE = "pai-ban-local-v4";
var PAGE_KEYS = ["./app.html", "./index.html", "./", "./assets/app.html"];
var PAGE_CANDIDATES = ["./app.html", "./index.html", "./", "./assets/app.html"];
var ICON_CANDIDATES = [
  "icon-180.png", "icon-180.png",
  "icon-512.png", "icon-512.png",
  "manifest.json", "assets/manifest.json"
];

function isAppText(text) {
  return !!text && (text.indexOf("__paiBanBooted") >= 0 ||
    text.indexOf('id="grid"') >= 0);
}
function isHTMLRes(res) {
  return res && res.ok &&
    /text\/html/i.test(res.headers.get("content-type") || "");
}
/* 抓一个候选地址，确认是应用页本身（不是 404 页、不是跳转壳）
   才返回 {text, headers}，否则返回 null */
function fetchAppPage(url) {
  return fetch(url, { cache: "no-cache", credentials: "same-origin" })
    .then(function (res) {
      if (!isHTMLRes(res)) return null;
      return res.text().then(function (text) {
        if (!isAppText(text)) return null;
        return { text: text, headers: res.headers };
      });
    }).catch(function () { return null; });
}
function storeAppPage(cache, page) {
  return Promise.all(PAGE_KEYS.map(function (key) {
    return cache.put(key, new Response(page.text, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" }
    })).catch(function () {});
  }));
}
/* 第一次打开一次性预缓存全部资源（应用页 + 图标，本页没有外部
   字体/脚本）：装好那一刻起，桌面图标打开就不用再等网络 */
function precache() {
  return caches.open(CACHE).then(function (cache) {
    var icons = Promise.all(ICON_CANDIDATES.map(function (src) {
      return cache.add(src).catch(function () {});
    }));
    var tryNext = function (i) {
      if (i >= PAGE_CANDIDATES.length)
        throw new Error("预缓存失败：应用页没加载到（app.html/index.html 都抓不到，检查网络）");
      return fetchAppPage(PAGE_CANDIDATES[i]).then(function (page) {
        if (!page) return tryNext(i + 1);
        return storeAppPage(cache, page);
      });
    };
    return Promise.all([tryNext(0), icons]);
  });
}
function matchAppPage(cache) {
  var next = function (i) {
    if (i >= PAGE_KEYS.length) return Promise.resolve(null);
    return cache.match(PAGE_KEYS[i], { ignoreSearch: true })
      .then(function (hit) { return hit || next(i + 1); })
      .catch(function () { return next(i + 1); });
  };
  return next(0);
}
function notifyUpdated() {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then(function (clients) {
      clients.forEach(function (c) {
        c.postMessage({ type: "PAI_BAN_UPDATED" });
      });
    }).catch(function () {});
}

self.addEventListener("install", function (e) {
  e.waitUntil(precache().then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("message", function (e) {
  if (!e.data) return;
  if (e.data.type === "SKIP_WAITING") self.skipWaiting();
  /* 页面发现「服务已启动但缓存里没页面」时发这个自愈重缓存 */
  if (e.data.type === "PRECACHE") {
    var port = e.ports && e.ports[0];
    e.waitUntil(precache().then(function () {
      if (port) port.postMessage({ type: "PAI_BAN_PRECACHED", ok: true });
    }).catch(function (err) {
      if (port) port.postMessage({
        type: "PAI_BAN_PRECACHED", ok: false,
        error: String((err && err.message) || err || "重新缓存失败")
      });
    }));
  }
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    e.respondWith(
      caches.open(CACHE).then(function (cache) {
        return matchAppPage(cache).then(function (cached) {
          var network = fetch(req.url, {
            cache: "no-cache", credentials: "same-origin"
          }).then(function (res) {
            if (!isHTMLRes(res)) return res;
            return res.clone().text().then(function (text) {
              /* 只认应用页本身：跳转壳/404 页不许覆盖已缓存的应用页 */
              if (!isAppText(text)) return res;
              var page = { text: text, headers: res.headers };
              if (cached) {
                return cached.clone().text().then(function (old) {
                  if (old !== text)
                    return storeAppPage(cache, page).then(notifyUpdated)
                      .then(function () { return res; });
                  return res;
                }).catch(function () { return res; });
              }
              return storeAppPage(cache, page).then(function () { return res; });
            }).catch(function () { return res; });
          }).catch(function () { return null; });

          if (cached) {
            /* 秒开：先给缓存，后台更新不挡路 */
            e.waitUntil(network);
            return cached;
          }
          return network.then(function (res) {
            if (res) return res;
            return new Response(
              "<!doctype html><meta charset=utf-8>" +
              "<meta name=viewport content='width=device-width,initial-scale=1'>" +
              "<body style='font-family:-apple-system,sans-serif;background:#faf2e8;" +
              "color:#3d2f26;text-align:center;padding:38vh 32px'>" +
              "<div style='font-size:21px;font-weight:800'>日历还没缓存好</div>" +
              "<p style='line-height:1.7;opacity:.75'>第一次打开需要联网加载一遍，" +
              "加载完以后就不用再等了。连上网后点下面重新加载。</p>" +
              "<button onclick='location.reload()' style='height:52px;padding:0 34px;" +
              "border:0;border-radius:16px;font-size:16px;font-weight:800;" +
              "background:#3d2f26;color:#fdf6ec'>重新加载</button>",
              { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
            );
          });
        });
      })
    );
    return;
  }

  /* 图标等静态资源：同样 cache-first，后台顺手更新 */
  e.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) {
        var network = fetch(req).then(function (res) {
          if (res && res.ok) {
            var copy = res.clone();
            cache.put(req, copy).catch(function () {});
          }
          return res;
        }).catch(function () { return null; });
        if (hit) {
          e.waitUntil(network);
          return hit;
        }
        return network.then(function (res) {
          if (res) return res;
          throw new Error("offline and not cached");
        });
      });
    })
  );
});
