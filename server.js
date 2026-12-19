const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

// 1. Silent wake-up endpoint (hit this on index.html load)
app.get("/ping", (req, res) => {
  res.json({ status: "awake", timestamp: Date.now() });
});

// Helper: Convert SRT text to WebVTT format if needed
function srtToVtt(srt) {
  return (
    "WEBVTT\n\n" +
    srt
      .replace(/\r+/g, "")
      .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
  );
}

// Helper: Fetch English subtitles by TMDB ID (Wyzie Subs — free, no key needed)
async function fetchSubtitles(id, type, s, e, baseUrl) {
  try {
    const query =
      type === "tv"
        ? `https://sub.wyzie.ru/search?id=${id}&season=${s}&episode=${e}&language=en`
        : `https://sub.wyzie.ru/search?id=${id}&language=en`;

    const res = await fetch(query, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!res.ok) return [];

    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return [];

    // Return the top 3 English subtitle tracks
    return data.slice(0, 3).map((sub, idx) => ({
      label: idx === 0 ? "English (Auto)" : `English #${idx + 1}`,
      lang: "en",
      url: `${baseUrl}/api/sub?url=${encodeURIComponent(sub.url)}`,
    }));
  } catch (err) {
    console.error("Subtitle fetch failed:", err.message);
    return [];
  }
}

// 2. Subtitle proxy (converts SRT -> VTT automatically & bypasses CORS)
app.get("/api/sub", async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).send("Missing subtitle url");

  try {
    const response = await fetch(targetUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    let text = await response.text();

    if (!text.trim().startsWith("WEBVTT")) {
      text = srtToVtt(text);
    }

    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.send(text);
  } catch (err) {
    res.status(502).send("Subtitle proxy failed");
  }
});

// 3. Stream resolver endpoint
app.get("/api/stream", async (req, res) => {
  const { id, type = "movie", s = 1, e = 1 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "Missing TMDB id parameter" });
  }

  const baseUrl = `${req.protocol}://${req.get("host")}`;

  // Fetch real English subtitles in the background
  const subtitles = await fetchSubtitles(id, type, s, e, baseUrl);

  let streamUrl = null;
  let streams = [];
  if (process.env.RESOLVER_API_URL) {
    try {
      const resolverBase = process.env.RESOLVER_API_URL.replace(/\/$/, "");
      const resolverQuery =
        type === "tv"
          ? `${resolverBase}/resolve?id=${id}&type=tv&s=${s}&e=${e}`
          : `${resolverBase}/resolve?id=${id}&type=movie`;

      const resolverRes = await fetch(resolverQuery);
      if (resolverRes.ok) {
        const resolverData = await resolverRes.json();
        streams = resolverData?.resolvers?.vidlink?.playable_urls || [];
        streamUrl =
          streams[0]?.url ||
          resolverData.streamUrl ||
          resolverData.url ||
          null;
      }
    } catch (err) {
      console.error("Resolver error:", err.message);
    }
  }

  if (!streamUrl) {
    return res.json({
      id,
      type,
      season: Number(s),
      episode: Number(e),
      streamUrl: null,
      streams: [],
      subtitles,
      message: "No direct HLS resolver configured yet — falling back to iframe with subtitles ready.",
    });
  }

  res.json({
    id,
    type,
    season: Number(s),
    episode: Number(e),
    streamUrl,
    streams,
    subtitles,
  });
});

// 4. General CORS & Referer proxy for .m3u8 playlists and segments
app.get("/api/proxy", async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) {
    return res.status(400).send("Missing url parameter");
  }

  try {
    const response = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: req.query.referer || "",
      },
    });

    const contentType =
      response.headers.get("content-type") || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Access-Control-Allow-Origin", "*");

    const buffer = await response.arrayBuffer();
    res.status(response.status).send(Buffer.from(buffer));
  } catch (err) {
    res.status(502).json({ error: "Proxy request failed", details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NoxPlay API running on port ${PORT}`);
});
