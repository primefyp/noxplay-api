const express = require("express");
const cors = require("cors");const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

const RESOLVER_API_URL = (process.env.RESOLVER_API_URL || "").trim();
const RESOLVER_TIMEOUT_MS = Number(process.env.RESOLVER_TIMEOUT_MS || 45000);

// Comma-separated origins in Render env, e.g.:
// ALLOWED_ORIGINS=https://noxplay.pages.dev,https://everyplateph.pages.dev
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.disable("x-powered-by");

app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true); // curl / health checks / same-origin
      if (ALLOWED_ORIGINS.length === 0) return cb(null, true); // open until locked in Render env
      if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Range"],
  })
);

// Lightweight in-memory rate limiter (per IP, per minute)
const buckets = new Map();
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 90);

app.use((req, res, next) => {
  if (req.path === "/ping") return next();
  const ip =
    req.headers["cf-connecting-ip"] ||
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress ||
    "unknown";
  const now = Date.now();
  const windowMs = 60_000;
  let entry = buckets.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(ip, entry);
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT) {
    return res.status(429).json({ error: "Too many requests. Slow down a bit." });
  }
  next();
});

// SSRF & protocol guard for /api/sub and /api/proxy
function isSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return false;
  }

  // Block IPv4 loopback, RFC1918 private, link-local / cloud metadata, CGNAT
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = ipv4Match.slice(1).map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
  }

  // Block IPv6 loopback, ULA, link-local, IPv4-mapped
  if (
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80:") ||
    host.startsWith("::ffff:")
  ) {
    return false;
  }

  return true;
}

function getBaseUrl(req) {
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https")
    .split(",")[0]
    .trim();
  const host = req.get("host");
  return `${proto}://${host}`;
}

function rewriteM3u8(manifestText, manifestUrl, baseUrl, referer) {
  const refParam = referer ? `&referer=${encodeURIComponent(referer)}` : "";
  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Rewrite URI="..." inside HLS tags (e.g. EXT-X-KEY, EXT-X-MAP)
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, manifestUrl).toString();
            if (!isSafeExternalUrl(abs)) return `URI="${uri}"`;
            return `URI="${baseUrl}/api/proxy?url=${encodeURIComponent(abs)}${refParam}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }

      // Rewrite segment & child playlist URLs
      try {
        const abs = new URL(trimmed, manifestUrl).toString();
        if (!isSafeExternalUrl(abs)) return line;
        return `${baseUrl}/api/proxy?url=${encodeURIComponent(abs)}${refParam}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

function srtToVtt(srt) {
  return (
    "WEBVTT\n\n" +
    srt.replace(/\r+/g, "").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
  );
}

async function fetchSubtitles(id, type, s, e, baseUrl) {
  try {
    const query =
      type === "tv"
        ? `https://sub.wyzie.ru/search?id=${encodeURIComponent(id)}&season=${encodeURIComponent(s)}&episode=${encodeURIComponent(e)}&language=en`
        : `https://sub.wyzie.ru/search?id=${encodeURIComponent(id)}&language=en`;

    const headers = { "User-Agent": "Mozilla/5.0" };
    if (process.env.WYZIE_API_KEY) {
      headers["x-api-key"] = process.env.WYZIE_API_KEY;
    }

    const res = await fetch(query, {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return [];

    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return [];

    return data
      .filter((sub) => sub && typeof sub.url === "string" && isSafeExternalUrl(sub.url))
      .slice(0, 3)
      .map((sub, idx) => ({
        label: idx === 0 ? "English (Auto)" : `English #${idx + 1}`,
        lang: "en",
        url: `${baseUrl}/api/sub?url=${encodeURIComponent(sub.url)}`,
      }));
  } catch (err) {
    console.error("Subtitle fetch failed:", err.message);
    return [];
  }
}

function extractStreamsFromResolverPayload(payload, baseUrl) {
  const resolvers = payload?.resolvers;
  const priority = ["hexa", "vixsrc", "rivestream", "vidrock", "lookmovie", "vidlink"];
  const normalized = [];
  const seen = new Set();

  const pushEntry = (item, resolverKey, fallbackReferer = "") => {
    if (!item) return;
    const rawUrl = typeof item === "string" ? item.trim() : (item.url || "").trim();
    if (!rawUrl || seen.has(rawUrl) || !isSafeExternalUrl(rawUrl)) return;
    seen.add(rawUrl);

    const headers = typeof item === "object" && item.headers && typeof item.headers === "object"
      ? item.headers
      : {};
    const referer =
      headers.Referer ||
      headers.referer ||
      fallbackReferer ||
      payload?.referer ||
      "";
    const safeReferer = referer && isSafeExternalUrl(referer) ? referer : "";
    const refParam = safeReferer ? `&referer=${encodeURIComponent(safeReferer)}` : "";
    const proxyUrl = `${baseUrl}/api/proxy?url=${encodeURIComponent(rawUrl)}${refParam}`;

    normalized.push({
      resolver: resolverKey,
      server: (typeof item === "object" && item.server) || resolverKey,
      quality: (typeof item === "object" && item.quality) || "Auto",
      type: (typeof item === "object" && item.type) || (rawUrl.includes(".m3u8") ? "hls" : "mp4"),
      url: rawUrl,
      proxyUrl,
      referer: safeReferer,
      headers,
    });
  };

  if (resolvers && typeof resolvers === "object") {
    const orderedKeys = [
      ...priority.filter((k) => k in resolvers),
      ...Object.keys(resolvers).filter((k) => !priority.includes(k)),
    ];

    for (const key of orderedKeys) {
      const block = resolvers[key];
      const list = Array.isArray(block?.playable_urls) ? block.playable_urls : [];
      for (const item of list) {
        pushEntry(item, key, block?.referer || "");
      }
    }
  }

  if (normalized.length === 0) {
    const fallbackUrl = payload?.streamUrl || payload?.url || null;
    if (fallbackUrl) pushEntry(fallbackUrl, "direct", payload?.referer || "");
  }

  return normalized;
}

// 1. Silent wake-up endpoint
app.get("/ping", (req, res) => {
  res.json({ status: "awake", timestamp: Date.now() });
});

// 2. Subtitle proxy (SRT -> VTT + SSRF guard)
app.get("/api/sub", async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
    return res.status(400).send("Invalid or blocked subtitle url");
  }

  try {
    const response = await fetch(targetUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return res.status(502).send("Upstream subtitle error");

    let text = await response.text();
    if (!text.trim().startsWith("WEBVTT")) {
      text = srtToVtt(text);
    }

    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(text);
  } catch {
    res.status(502).send("Subtitle proxy failed");
  }
});

// 3. Stream resolver endpoint (supports both ?id= and ?tmdbId=)
app.get("/api/stream", async (req, res) => {
  const id = req.query.id || req.query.tmdbId;
  const type = req.query.type === "tv" ? "tv" : "movie";
  const s = Math.max(1, Number(req.query.s ?? req.query.season ?? 1) || 1);
  const e = Math.max(1, Number(req.query.e ?? req.query.episode ?? 1) || 1);

  if (!id || !/^\d+$/.test(String(id))) {
    return res.status(400).json({ error: "Missing or invalid TMDB id parameter" });
  }

  const baseUrl = getBaseUrl(req);
  const subtitles = await fetchSubtitles(id, type, s, e, baseUrl);

  let streams = [];
  let streamUrl = null;
  let resolverDiag = {
    configured: Boolean(RESOLVER_API_URL),
    validUrl: RESOLVER_API_URL ? isSafeExternalUrl(RESOLVER_API_URL) : false,
    status: null,
    error: null,
  };

  if (resolverDiag.configured && resolverDiag.validUrl) {
    const resolverBase = RESOLVER_API_URL.replace(/\/$/, "");
    const resolverQuery =
      type === "tv"
        ? `${resolverBase}/resolve?id=${id}&type=tv&s=${s}&e=${e}`
        : `${resolverBase}/resolve?id=${id}&type=movie`;

    try {
      const resolverRes = await fetch(resolverQuery, {
        signal: AbortSignal.timeout(RESOLVER_TIMEOUT_MS),
      });
      resolverDiag.status = resolverRes.status;

      if (resolverRes.ok) {
        const resolverData = await resolverRes.json();
        streams = extractStreamsFromResolverPayload(resolverData, baseUrl);
        streamUrl = streams[0]?.proxyUrl || null;
      } else {
        resolverDiag.error = `HTTP ${resolverRes.status}`;
        console.error(`Resolver HTTP ${resolverRes.status} for ${resolverQuery}`);
      }
    } catch (err) {
      resolverDiag.error = err.message;
      console.error("Resolver error:", err.message);
    }
  } else {
    console.error("Resolver missing or invalid RESOLVER_API_URL:", RESOLVER_API_URL || "<empty>");
  }

  if (!streamUrl) {
    const body = {
      id,
      type,
      season: s,
      episode: e,
      streamUrl: null,
      streams: [],
      subtitles,
      message: "No direct HLS resolver configured yet — falling back to iframe with subtitles ready.",
    };
    if (req.query.debug === "1") body.resolverDiag = resolverDiag;
    return res.json(body);
  }

  const body = {
    id,
    type,
    season: s,
    episode: e,
    streamUrl,
    streams,
    subtitles,
  };
  if (req.query.debug === "1") body.resolverDiag = resolverDiag;
  return res.json(body);
});

// 4. Hardened proxy for .m3u8 playlists (rewritten) and media segments (with Range support)
app.get("/api/proxy", async (req, res) => {
  const targetUrl = req.query.url;
  const referer = typeof req.query.referer === "string" ? req.query.referer : "";

  if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
    return res.status(400).json({ error: "Invalid or blocked url parameter" });
  }
  if (referer && !isSafeExternalUrl(referer)) {
    return res.status(400).json({ error: "Invalid referer parameter" });
  }

  try {
    const upstreamHeaders = {
      "User-Agent": "Mozilla/5.0",
    };
    if (referer) upstreamHeaders.Referer = referer;
    if (req.headers.range) upstreamHeaders.Range = req.headers.range;

    const response = await fetch(targetUrl, {
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(12000),
    });

    const contentType =
      response.headers.get("content-type") || "application/octet-stream";

    // Forward byte-range headers for direct MP4/video seeking
    ["accept-ranges", "content-range", "content-length"].forEach((hdr) => {
      const val = response.headers.get(hdr);
      if (val) res.setHeader(hdr, val);
    });

    const isManifest =
      contentType.includes("mpegurl") ||
      contentType.includes("x-mpegurl") ||
      new URL(targetUrl).pathname.endsWith(".m3u8");

    if (isManifest) {
      const manifestText = await response.text();
      const rewritten = rewriteM3u8(manifestText, targetUrl, getBaseUrl(req), referer);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      return res.status(response.status).send(rewritten);
    }

    // Reject HTML error pages masquerading as media
    if (contentType.includes("text/html")) {
      return res.status(502).json({ error: "Upstream returned HTML instead of media" });
    }

    res.setHeader("Content-Type", contentType);
    const buffer = await response.arrayBuffer();
    return res.status(response.status).send(Buffer.from(buffer));
  } catch (err) {
    res.status(502).json({ error: "Proxy request failed", details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NoxPlay API running on port ${PORT}`);
  if (!RESOLVER_API_URL) {
    console.warn("RESOLVER_API_URL is not set.");
  }
});
const app = express();
const PORT = process.env.PORT || 3000;

// Comma-separated origins in Render env, e.g.:
// ALLOWED_ORIGINS=https://noxplay.pages.dev,https://everyplateph.pages.dev
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.disable("x-powered-by");

app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true); // curl / health checks / same-origin
      if (ALLOWED_ORIGINS.length === 0) return cb(null, true); // open until locked in Render env
      if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Range"],
  })
);

// Lightweight in-memory rate limiter (per IP, per minute)
const buckets = new Map();
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 90);

app.use((req, res, next) => {
  if (req.path === "/ping") return next();
  const ip =
    req.headers["cf-connecting-ip"] ||
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress ||
    "unknown";
  const now = Date.now();
  const windowMs = 60_000;
  let entry = buckets.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(ip, entry);
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT) {
    return res.status(429).json({ error: "Too many requests. Slow down a bit." });
  }
  next();
});

// SSRF & protocol guard for /api/sub and /api/proxy
function isSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return false;
  }

  // Block IPv4 loopback, RFC1918 private, link-local / cloud metadata, CGNAT
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = ipv4Match.slice(1).map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
  }

  // Block IPv6 loopback, ULA, link-local, IPv4-mapped
  if (
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80:") ||
    host.startsWith("::ffff:")
  ) {
    return false;
  }

  return true;
}

function getBaseUrl(req) {
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https")
    .split(",")[0]
    .trim();
  const host = req.get("host");
  return `${proto}://${host}`;
}

function rewriteM3u8(manifestText, manifestUrl, baseUrl, referer) {
  const refParam = referer ? `&referer=${encodeURIComponent(referer)}` : "";
  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Rewrite URI="..." inside HLS tags (e.g. EXT-X-KEY, EXT-X-MAP)
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, manifestUrl).toString();
            if (!isSafeExternalUrl(abs)) return `URI="${uri}"`;
            return `URI="${baseUrl}/api/proxy?url=${encodeURIComponent(abs)}${refParam}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }

      // Rewrite segment & child playlist URLs
      try {
        const abs = new URL(trimmed, manifestUrl).toString();
        if (!isSafeExternalUrl(abs)) return line;
        return `${baseUrl}/api/proxy?url=${encodeURIComponent(abs)}${refParam}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

// 1. Silent wake-up endpoint
app.get("/ping", (req, res) => {
  res.json({ status: "awake", timestamp: Date.now() });
});

function srtToVtt(srt) {
  return (
    "WEBVTT\n\n" +
    srt.replace(/\r+/g, "").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
  );
}

async function fetchSubtitles(id, type, s, e, baseUrl) {
  try {
    const query =
      type === "tv"
        ? `https://sub.wyzie.ru/search?id=${encodeURIComponent(id)}&season=${encodeURIComponent(s)}&episode=${encodeURIComponent(e)}&language=en`
        : `https://sub.wyzie.ru/search?id=${encodeURIComponent(id)}&language=en`;

    const headers = { "User-Agent": "Mozilla/5.0" };
    if (process.env.WYZIE_API_KEY) {
      headers["x-api-key"] = process.env.WYZIE_API_KEY;
    }

    const res = await fetch(query, {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return [];

    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return [];

    return data
      .filter((sub) => sub && typeof sub.url === "string" && isSafeExternalUrl(sub.url))
      .slice(0, 3)
      .map((sub, idx) => ({
        label: idx === 0 ? "English (Auto)" : `English #${idx + 1}`,
        lang: "en",
        url: `${baseUrl}/api/sub?url=${encodeURIComponent(sub.url)}`,
      }));
  } catch (err) {
    console.error("Subtitle fetch failed:", err.message);
    return [];
  }
}

// 2. Subtitle proxy (SRT -> VTT + SSRF guard)
app.get("/api/sub", async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
    return res.status(400).send("Invalid or blocked subtitle url");
  }

  try {
    const response = await fetch(targetUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return res.status(502).send("Upstream subtitle error");

    let text = await response.text();
    if (!text.trim().startsWith("WEBVTT")) {
      text = srtToVtt(text);
    }

    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(text);
  } catch (err) {
    res.status(502).send("Subtitle proxy failed");
  }
});

function extractResolverStreams(resolverData) {
  const resolvers = resolverData?.resolvers;
  if (!resolvers || typeof resolvers !== "object") return [];

  const priority = ["hexa", "vixsrc", "rivestream", "vidrock", "lookmovie", "vidlink"];
  const keys = [
    ...priority.filter((k) => k in resolvers),
    ...Object.keys(resolvers).filter((k) => !priority.includes(k)),
  ];

  const collected = [];
  for (const key of keys) {
    const block = resolvers[key];
    const list = Array.isArray(block?.playable_urls) ? block.playable_urls : [];
    for (const item of list) {
      if (!item || typeof item.url !== "string" || !isSafeExternalUrl(item.url)) {
        continue;
      }
      const referer =
        item.headers?.Referer ||
        item.headers?.referer ||
        block?.referer ||
        resolverData?.referer ||
        "";
      collected.push({
        ...item,
        resolver: key,
        referer,
      });
    }
  }
  return collected;
}

// 3. Stream resolver endpoint (supports both ?id= and ?tmdbId=)
app.get("/api/stream", async (req, res) => {
  const id = req.query.id || req.query.tmdbId;
  const type = req.query.type === "tv" ? "tv" : "movie";
  const s = Math.max(1, Number(req.query.s ?? req.query.season ?? 1) || 1);
  const e = Math.max(1, Number(req.query.e ?? req.query.episode ?? 1) || 1);

  if (!id || !/^\d+$/.test(String(id))) {
    return res.status(400).json({ error: "Missing or invalid TMDB id parameter" });
  }

  const baseUrl = getBaseUrl(req);
  const subtitles = await fetchSubtitles(id, type, s, e, baseUrl);

  let streamUrl = null;
  let streams = [];
  let referer = "";

  if (process.env.RESOLVER_API_URL && isSafeExternalUrl(process.env.RESOLVER_API_URL)) {
    try {
      const resolverBase = process.env.RESOLVER_API_URL.replace(/\/$/, "");
      const resolverQuery =
        type === "tv"
          ? `${resolverBase}/resolve?id=${id}&type=tv&s=${s}&e=${e}`
          : `${resolverBase}/resolve?id=${id}&type=movie`;

      const resolverRes = await fetch(resolverQuery, {
        signal: AbortSignal.timeout(45000),
      });
      if (resolverRes.ok) {
        const resolverData = await resolverRes.json();
        streams = extractResolverStreams(resolverData);
        referer = streams[0]?.referer || resolverData?.referer || "";
        const rawStream =
          streams[0]?.url || resolverData.streamUrl || resolverData.url || null;

        if (rawStream && isSafeExternalUrl(rawStream)) {
          const refParam = referer ? `&referer=${encodeURIComponent(referer)}` : "";
          streamUrl = `${baseUrl}/api/proxy?url=${encodeURIComponent(rawStream)}${refParam}`;
        }
      }
    } catch (err) {
      console.error("Resolver error:", err.message);
    }
  }

  if (!streamUrl) {
    return res.json({
      id,
      type,
      season: s,
      episode: e,
      streamUrl: null,
      streams: [],
      subtitles,
      message: "No direct HLS resolver configured yet — falling back to iframe with subtitles ready.",
    });
  }

  res.json({
    id,
    type,
    season: s,
    episode: e,
    streamUrl,
    streams,
    subtitles,
  });
});

// 4. Hardened proxy for .m3u8 playlists (rewritten) and media segments (with Range support)
app.get("/api/proxy", async (req, res) => {
  const targetUrl = req.query.url;
  const referer = typeof req.query.referer === "string" ? req.query.referer : "";

  if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
    return res.status(400).json({ error: "Invalid or blocked url parameter" });
  }
  if (referer && !isSafeExternalUrl(referer)) {
    return res.status(400).json({ error: "Invalid referer parameter" });
  }

  try {
    const upstreamHeaders = {
      "User-Agent": "Mozilla/5.0",
    };
    if (referer) upstreamHeaders.Referer = referer;
    if (req.headers.range) upstreamHeaders.Range = req.headers.range;

    const response = await fetch(targetUrl, {
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(12000),
    });

    const contentType =
      response.headers.get("content-type") || "application/octet-stream";

    // Forward byte-range headers for direct MP4/video seeking
    ["accept-ranges", "content-range", "content-length"].forEach((hdr) => {
      const val = response.headers.get(hdr);
      if (val) res.setHeader(hdr, val);
    });

    const isManifest =
      contentType.includes("mpegurl") ||
      contentType.includes("x-mpegurl") ||
      new URL(targetUrl).pathname.endsWith(".m3u8");

    if (isManifest) {
      const manifestText = await response.text();
      const rewritten = rewriteM3u8(manifestText, targetUrl, getBaseUrl(req), referer);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      return res.status(response.status).send(rewritten);
    }

    // Reject HTML error pages masquerading as media
    if (contentType.includes("text/html")) {
      return res.status(502).json({ error: "Upstream returned HTML instead of media" });
    }

    res.setHeader("Content-Type", contentType);
    const buffer = await response.arrayBuffer();
    return res.status(response.status).send(Buffer.from(buffer));
  } catch (err) {
    res.status(502).json({ error: "Proxy request failed", details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NoxPlay API running on port ${PORT}`);
});
