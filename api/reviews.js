// StreamersUK reviews API — publishes reviews on the website itself.
// Storage: one public JSON blob ("reviews.json") in Vercel Blob.
// Requires BLOB_READ_WRITE_TOKEN, which Vercel adds automatically when a
// Blob store is created and connected to this project in the dashboard
// (Storage -> Create Database -> Blob -> Connect Project), then redeploy.
// Optional REVIEWS_ADMIN_KEY enables DELETE (remove a review by id).

const BLOB_API = "https://blob.vercel-storage.com";
const PATHNAME = "reviews.json";
const PLANS = ["Basic — £19", "Standard — £49", "Premium — £69", "Ultimate — £89"];
const MAX_REVIEWS = 500;

// Best-effort per-instance rate limit: 3 posts per IP per 10 minutes.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (list.length >= 3) return true;
  list.push(now);
  hits.set(ip, list);
  return false;
}

function clean(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

async function readReviews(token) {
  const listRes = await fetch(
    BLOB_API + "?prefix=" + encodeURIComponent(PATHNAME) + "&limit=10",
    { headers: { authorization: "Bearer " + token } }
  );
  if (!listRes.ok) throw new Error("blob list " + listRes.status);
  const data = await listRes.json();
  const blob = (data.blobs || []).find((b) => b.pathname === PATHNAME);
  if (!blob) return [];
  const res = await fetch(blob.url + "?v=" + Date.now());
  if (!res.ok) return [];
  const parsed = await res.json().catch(() => []);
  return Array.isArray(parsed) ? parsed : [];
}

async function writeReviews(token, reviews) {
  const res = await fetch(BLOB_API + "/" + PATHNAME, {
    method: "PUT",
    headers: {
      authorization: "Bearer " + token,
      "x-api-version": "7",
      "x-content-type": "application/json",
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-cache-control-max-age": "0",
    },
    body: JSON.stringify(reviews),
  });
  if (!res.ok) throw new Error("blob put " + res.status);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = process.env.BLOB_READ_WRITE_TOKEN;

  if (req.method === "GET") {
    if (!token) return res.status(200).json({ reviews: [], configured: false });
    try {
      const reviews = await readReviews(token);
      return res.status(200).json({ reviews, configured: true });
    } catch (e) {
      return res.status(200).json({ reviews: [], configured: true });
    }
  }

  if (req.method === "POST") {
    if (!token) {
      return res.status(503).json({
        error: "Review posting is being switched on. Please try again shortly.",
      });
    }
    const ip =
      String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      "unknown";
    if (rateLimited(ip)) {
      return res
        .status(429)
        .json({ error: "Too many reviews from this connection. Please wait a few minutes." });
    }
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    body = body || {};
    if (clean(body.website, 100)) {
      // Honeypot filled: pretend success, store nothing.
      return res.status(200).json({ ok: true });
    }
    const name = clean(body.name, 60);
    const plan = clean(body.plan, 40);
    const text = clean(body.review, 1000);
    const rating = parseInt(body.rating, 10);
    if (!name || !text || !(rating >= 1 && rating <= 5) || PLANS.indexOf(plan) === -1) {
      return res.status(400).json({ error: "Please fill in your name, star rating, plan and review." });
    }
    try {
      const reviews = await readReviews(token);
      const review = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        name,
        rating,
        plan,
        text,
        date: new Date().toISOString(),
      };
      reviews.unshift(review);
      await writeReviews(token, reviews.slice(0, MAX_REVIEWS));
      return res.status(201).json({ ok: true, review });
    } catch (e) {
      return res.status(502).json({ error: "Your review could not be saved. Please try again." });
    }
  }

  if (req.method === "DELETE") {
    const key = process.env.REVIEWS_ADMIN_KEY;
    if (!key || req.headers["x-admin-key"] !== key || !token) {
      return res.status(403).json({ error: "Not allowed." });
    }
    const id = clean((req.query || {}).id, 40);
    try {
      const reviews = await readReviews(token);
      const kept = reviews.filter((r) => r.id !== id);
      await writeReviews(token, kept);
      return res.status(200).json({ ok: true, removed: reviews.length - kept.length });
    } catch (e) {
      return res.status(502).json({ error: "Delete failed." });
    }
  }

  res.setHeader("Allow", "GET, POST, DELETE");
  return res.status(405).json({ error: "Method not allowed." });
};
