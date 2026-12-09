// Sounds Human: API + Stripe webhook (Vercel Function). The page itself is served from /public.
import { Redis } from "@upstash/redis";

export const maxDuration = 60;

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
  automaticDeserialization: false,
});
const DATA = {
  get: k => redis.get(k),
  put: (k, v, o) => (o && o.expirationTtl ? redis.set(k, v, { ex: o.expirationTtl }) : redis.set(k, v)),
  delete: k => redis.del(k),
};
const makeEnv = () => ({ PRO_AMOUNT: "2999", MAX_AMOUNT: "6999", ...process.env, DATA });
const enc = new TextEncoder();
const LIMITS = { Free: 500, Pro: 2000, Max: null }; // words per day, null = unlimited
const MAX_WORDS_PER_REQUEST = 2500;
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const words = s => (s.trim().match(/\S+/g) || []).length;
const today = () => new Date().toISOString().slice(0, 10);
const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 120;
const rand = () => crypto.randomUUID().replace(/-/g, "");

function safeEq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function hashPw(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}
async function getUser(env, email) { const raw = await env.DATA.get("user:" + email); return raw ? JSON.parse(raw) : null; }
async function authed(req, env) {
  const t = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
  if (!t) return null;
  const v = await env.DATA.get("sess:" + t);
  if (!v) return null;
  const i = v.lastIndexOf("|"), u = await getUser(env, v.slice(0, i));
  return u && (u.ver || 0) === +v.slice(i + 1) ? u : null;
}
async function view(env, u) {
  const used = +(await env.DATA.get("used:" + u.id + ":" + today())) || 0;
  return { id: u.id, name: u.name, email: u.email, plan: u.plan, used, limit: LIMITS[u.plan] ?? LIMITS.Free };
}
async function newSession(env, u) {
  const token = rand() + rand();
  await env.DATA.put("sess:" + token, u.email + "|" + (u.ver || 0), { expirationTtl: 60 * 60 * 24 * 30 });
  return token;
}
const sha = async s => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function sendMail(env, to, subject, html) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ from: env.RESEND_FROM, to, subject, html }),
  });
  return r.ok;
}
const body = async req => { try { return await req.json(); } catch { return {}; } };

async function verifyStripe(raw, header, secret) {
  const parts = Object.fromEntries((header || "").split(",").map(p => p.split("=")));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - +parts.t) > 300) return false;
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", k, enc.encode(parts.t + "." + raw)));
  return safeEq(sig, parts.v1);
}
async function setPlan(env, email, plan) {
  const u = await getUser(env, email);
  if (!u) return;
  u.plan = plan;
  await env.DATA.put("user:" + email, JSON.stringify(u));
}

async function stripeWebhook(req, env) {
  const raw = await req.text();
  if (!(await verifyStripe(raw, req.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 400);
  const ev = JSON.parse(raw), o = ev.data.object;
  if (ev.type === "checkout.session.completed" && o.payment_status === "paid" && o.client_reference_id) {
    const email = await env.DATA.get("uid:" + o.client_reference_id);
    const plan = o.amount_total === +env.MAX_AMOUNT ? "Max" : o.amount_total === +env.PRO_AMOUNT ? "Pro" : null;
    if (email && plan) {
      await setPlan(env, email, plan);
      if (o.subscription) await env.DATA.put("sub:" + o.subscription, email);
    }
  } else if (ev.type === "customer.subscription.deleted") {
    const email = await env.DATA.get("sub:" + o.id);
    if (email) await setPlan(env, email, "Free");
  }
  return json({ received: true });
}

async function humanize(req, env, u) {
  const { text = "", tone = "conversational" } = await body(req);
  const TONES = {
    casual: "relaxed and informal, like texting a friend who's smart",
    conversational: "natural and warm, like a thoughtful person explaining something out loud",
    professional: "polished and clear, but still personable, not corporate or stiff",
  };
  const t = String(text).trim(), n = words(t);
  if (!n) return json({ error: "Paste some text first." }, 400);
  if (n > MAX_WORDS_PER_REQUEST) return json({ error: "That's too long for one go. Keep it under " + MAX_WORDS_PER_REQUEST + " words." }, 400);
  const limit = LIMITS[u.plan] ?? LIMITS.Free, key = "used:" + u.id + ":" + today();
  const used = +(await env.DATA.get(key)) || 0;
  if (limit !== null && used + n > limit) {
    const left = Math.max(0, limit - used);
    return json({ error: "That's " + n + " words, and you have " + left + " left today on the " + u.plan + " plan (" + limit + " a day). Your limit resets tomorrow, or see plans for more." }, 429);
  }
  const prompt = `Rewrite the text below so it reads like a real person wrote it. Tone: ${TONES[tone] || TONES.conversational}.

Rules:
- Keep the exact meaning, facts, names, numbers and any quotes. Don't add new claims.
- Vary sentence length. Mix short and long. Fragments are fine now and then.
- Use contractions and plain words. Cut filler and stock phrases (for example "delve", "moreover", "in today's fast-paced world", "it's important to note", "tapestry", "navigate the landscape").
- Avoid tidy three-part lists, formulaic openers and closers, and em-dash overuse.
- Keep roughly the same length and paragraph structure.
- Output only the rewritten text. No preface, no notes.

TEXT:
${t}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 4096, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) return json({ error: "The rewriter is unavailable right now. Try again in a moment." }, 502);
  const d = await r.json();
  const out = (d.content || []).map(c => c.text || "").join("").trim();
  if (!out) return json({ error: "The rewriter sent back nothing. Try again." }, 502);
  await env.DATA.put(key, String(used + n), { expirationTtl: 60 * 60 * 48 });
  return json({ text: out, used: used + n, limit });
}

export default {
  async fetch(req) {
    const env = makeEnv();
    const url = new URL(req.url), p = url.pathname.replace(/\/$/, "");
    if (p === "/api/stripe-webhook" && req.method === "POST") return stripeWebhook(req, env);

    if (p === "/api/signup" && req.method === "POST") {
      const b = await body(req), email = String(b.email || "").trim().toLowerCase(), name = String(b.name || "").trim().slice(0, 40), pw = String(b.password || "");
      if (!name) return json({ error: "Please enter your name." }, 400);
      if (!validEmail(email)) return json({ error: "Please enter a valid email." }, 400);
      if (pw.length < 8 || pw.length > 200) return json({ error: "Use a password with at least 8 characters." }, 400);
      if (await getUser(env, email)) return json({ error: "An account with that email already exists. Try signing in." }, 409);
      const salt = rand(), u = { id: rand(), name, email, salt, hash: await hashPw(pw, salt), plan: "Free" };
      await env.DATA.put("user:" + email, JSON.stringify(u));
      await env.DATA.put("uid:" + u.id, email);
      return json({ token: await newSession(env, u), user: await view(env, u) });
    }
    if (p === "/api/login" && req.method === "POST") {
      const b = await body(req), email = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
      const fk = "fail:" + email, fails = +(await env.DATA.get(fk)) || 0;
      if (fails >= 10) return json({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
      const u = await getUser(env, email);
      if (!u || !safeEq(await hashPw(pw, u.salt), u.hash)) {
        await env.DATA.put(fk, String(fails + 1), { expirationTtl: 900 });
        return json({ error: "That email and password don't match." }, 401);
      }
      return json({ token: await newSession(env, u), user: await view(env, u) });
    }
    if (p === "/api/forgot" && req.method === "POST") {
      // Always answer the same way so nobody can use this to find out who has an account.
      const email = String((await body(req)).email || "").trim().toLowerCase();
      const reply = json({ ok: true });
      if (!validEmail(email)) return reply;
      const u = await getUser(env, email);
      if (!u || (await env.DATA.get("resetrate:" + email))) return reply;
      await env.DATA.put("resetrate:" + email, "1", { expirationTtl: 60 });
      const token = rand() + rand();
      await env.DATA.put("reset:" + (await sha(token)), email, { expirationTtl: 3600 });
      const link = (env.SITE_URL || url.origin) + "/#reset=" + token;
      await sendMail(env, email, "Reset your Sounds Human password",
        `<p>Hi ${u.name.replace(/[<>&"]/g, "")},</p><p>Tap the link to choose a new password. It works for one hour.</p><p><a href="${link}">Reset my password</a></p><p>If you didn't ask for this, you can ignore this email. Your password won't change.</p>`);
      return reply;
    }
    if (p === "/api/reset" && req.method === "POST") {
      const b = await body(req), pw = String(b.password || "");
      if (pw.length < 8 || pw.length > 200) return json({ error: "Use a password with at least 8 characters." }, 400);
      const k = "reset:" + (await sha(String(b.token || "")));
      const email = await env.DATA.get(k);
      const u = email && (await getUser(env, email));
      if (!u) return json({ error: "That reset link has expired. Ask for a new one." }, 400);
      u.salt = rand(); u.hash = await hashPw(pw, u.salt); u.ver = (u.ver || 0) + 1;
      await env.DATA.put("user:" + email, JSON.stringify(u));
      await env.DATA.delete(k);
      await env.DATA.delete("fail:" + email);
      return json({ token: await newSession(env, u), user: await view(env, u) });
    }
    if (p === "/api/reviews" && req.method === "GET") {
      const raw = await env.DATA.get("reviews");
      return json({ reviews: raw ? JSON.parse(raw) : [] });
    }
    if (p === "/api/subscribe" && req.method === "POST") {
      const email = String((await body(req)).email || "").trim().toLowerCase();
      if (!validEmail(email)) return json({ error: "Please enter a valid email." }, 400);
      await env.DATA.put("subscriber:" + email, String(Date.now()));
      return json({ ok: true });
    }

    const u = await authed(req, env);
    if (!u) return json({ error: "Please sign in again." }, 401);
    if (p === "/api/me" && req.method === "GET") return json(await view(env, u));
    if (p === "/api/logout" && req.method === "POST") {
      await env.DATA.delete("sess:" + (req.headers.get("Authorization") || "").replace("Bearer ", "").trim());
      return json({ ok: true });
    }
    if (p === "/api/humanize" && req.method === "POST") return humanize(req, env, u);
    if (p === "/api/reviews" && req.method === "POST") {
      if (await env.DATA.get("reviewed:" + u.id)) return json({ error: "You already left a review. Thanks!" }, 409);
      const b = await body(req);
      const r = { id: rand(), name: u.name, rating: Math.min(5, Math.max(1, Math.round(+b.rating || 5))), text: String(b.text || "").trim().slice(0, 300), ts: Date.now() };
      const list = JSON.parse((await env.DATA.get("reviews")) || "[]");
      list.unshift(r);
      await env.DATA.put("reviews", JSON.stringify(list.slice(0, 50)));
      await env.DATA.put("reviewed:" + u.id, "1");
      return json({ ok: true });
    }
    return json({ error: "Not found." }, 404);
  },
};
