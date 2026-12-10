const crypto = require("crypto");

const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // 3시간 메모리 캐시
const memoryCache = new Map();

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const keyword = String(req.query.keyword || "").trim();
  const rawLimit = parseInt(String(req.query.limit || "6").trim(), 10);
  const limit = String(Number.isFinite(rawLimit) ? Math.min(10, Math.max(1, rawLimit)) : 6);

  if (!keyword) {
    return res.status(400).json({ error: "검색어를 입력해 주세요." });
  }

  const accessKey = (process.env.COUPANG_ACCESS_KEY || "").trim();
  const secretKey = (process.env.COUPANG_SECRET_KEY || "").trim();
  if (!accessKey || !secretKey) {
    return res.status(500).json({ error: "환경변수(COUPANG_ACCESS_KEY, COUPANG_SECRET_KEY)를 확인해 주세요." });
  }

  const cacheKey = `${keyword}::${limit}::default`;
  const cached = memoryCache.get(cacheKey);
  const nowMs = Date.now();

  if (cached && nowMs - cached.timestamp < CACHE_TTL_MS) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=10800, stale-while-revalidate=3600");
    res.setHeader("X-Cache", "HIT");
    return res.status(200).send(cached.data);
  }

  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const yy = String(now.getUTCFullYear()).slice(-2);
    const MM = pad(now.getUTCMonth() + 1);
    const dd = pad(now.getUTCDate());
    const HH = pad(now.getUTCHours());
    const mm = pad(now.getUTCMinutes());
    const ss = pad(now.getUTCSeconds());
    const datetime = `${yy}${MM}${dd}T${HH}${mm}${ss}Z`;

    const method = "GET";
    const path = "/v2/providers/affiliate_open_api/apis/openapi/v1/products/search";
    const query = [
      `keyword=${encodeURIComponent(keyword)}`,
      `limit=${encodeURIComponent(limit)}`,
    ].join("&");

    const message = datetime + method + path + query;
    const signature = crypto
      .createHmac("sha256", secretKey)
      .update(message)
      .digest("hex");

    const authorization = `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${datetime}, signature=${signature}`;
    const coupangUrl = `https://api-gateway.coupang.com${path}?${query}`;

    const apiRes = await fetch(coupangUrl, {
      method: "GET",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json;charset=UTF-8",
      },
    });

    const data = await apiRes.text();

    let isValidJson = false;
    if (apiRes.ok && data && !data.trim().startsWith("<")) {
      try {
        const parsed = JSON.parse(data);
        const items = parsed?.data?.productData || parsed?.productData || (Array.isArray(parsed) ? parsed : []);
        if (Array.isArray(items) && items.length > 0) {
          isValidJson = true;
        }
      } catch (_) {
        isValidJson = false;
      }
    }

    if (isValidJson) {
      if (memoryCache.size >= 120) {
        const oldestKey = memoryCache.keys().next().value;
        memoryCache.delete(oldestKey);
      }
      memoryCache.set(cacheKey, { data, timestamp: Date.now() });

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, s-maxage=10800, stale-while-revalidate=3600");
      res.setHeader("X-Cache", "MISS");
      return res.status(200).send(data);
    }

    if (cached) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, s-maxage=600");
      res.setHeader("X-Cache", "STALE");
      return res.status(200).send(cached.data);
    }

    const isBlocked = data.trim().startsWith("<");
    res.setHeader("Cache-Control", "no-store");
    return res.status(isBlocked ? 502 : apiRes.status).json(
      isBlocked
        ? { error: "UPSTREAM_BLOCKED", status: apiRes.status }
        : { error: "COUPANG_API_ERROR", detail: data.slice(0, 300) }
    );
  } catch (err) {
    if (cached) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("X-Cache", "STALE-ERROR");
      return res.status(200).send(cached.data);
    }
    return res.status(500).json({ error: "SERVER_ERROR", detail: err.message });
  }
};
