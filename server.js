const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

// 1. Silent wake-up endpoint (hit this on index.html load)
app.get("/ping", (req, res) => {
  res.json({ status: "awake", timestamp: Date.now() });
});

// 2. Stream resolver endpoint
app.get("/api/stream", async (req, res) => {
  const { id, type = "movie", s = 1, e = 1 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "Missing TMDB id parameter" });
  }

  // Test payload so you can immediately verify HLS.js, PiP, and live Sub Sync.
  // Replace this block with your real resolver/scraper logic when ready.
  const baseUrl = `${req.protocol}://${req.get("host")}`;
  res.json({
    id,
    type,
    season: Number(s),
    episode: Number(e),
    streamUrl: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
    subtitles: [
      {
        label: "English",
        lang: "en",
        url: `${baseUrl}/api/proxy?url=${encodeURIComponent(
          "https://raw.githubusercontent.com/videojs/video.js/main/docs/examples/shared/example-captions.vtt"
        )}`,
      },
    ],
  });
});

// 3. CORS & Referer proxy for .m3u8 playlists, segments, and .vtt subtitles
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

    const contentType = response.headers.get("content-type") || "application/octet-stream";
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