// Cipher translation proxy — Vercel Edge Function.
// Deployed as part of the cipher-legal project → https://cipher-legal.vercel.app/api/translate
//
// WHY: the keyboard's translate-as-you-type and the "Translate with Cipher"
// action need real neural MT. Doing that from the client meant either the
// unofficial Google endpoint (no SLA, ToS risk) or shipping a key in the app
// binary (extractable). This proxy holds the key SERVER-SIDE and is the single
// URL the app talks to.
//
// ENGINE: Google Cloud Translation v2 (Basic, NMT). 189 languages, no
// censorship/profanity filter (raw NMT — faithful by construction), and — per
// Google's Cloud Translation Data Usage FAQ — the submitted text is NOT used to
// train or improve Google's models (held only transiently to return the result).
// That is the "one opt-in cloud exception" Cipher's brand allows.
//
// PRIVACY BRAND RULE: ZERO content logging, ever. Never log q, source, target,
// or the translation. Only non-content signals (status codes) may be logged.
// NOTE: v2 Basic processes globally (no region pinning). Google's no-train
// pledge still applies; if "data never leaves the region" ever becomes a
// marketing CLAIM, harden to v3 Advanced + a regional endpoint (OAuth).
//
// Free usage is tracked on the client. Accept both legacy per-install
// and current per-request UUIDs. Never forward them to the provider.

export const config = { runtime: "edge" };

const GOOGLE_KEY = process.env.GOOGLE_TRANSLATE_API_KEY ?? "";
const GOOGLE_ENDPOINT = "https://translation.googleapis.com/language/translate/v2";

const MAX_UNITS = 1000; // UTF-16 units, matched by the iOS client

// Validate languages by SHAPE, not an allow-list — the proxy must NEVER be the
// thing that clamps Cipher's language count. Google rejects genuine unknowns.
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

// Cipher sends bare BCP-47 short codes; Google wants a region for Chinese.
function googleCode(c: string): string {
  if (c === "zh") return "zh-CN"; // Simplified by default
  return c;
}

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*", // native app, no browser origin
  "Access-Control-Allow-Headers": "content-type, x-cipher-device, x-cipher-pro",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });
}

// Google may HTML-escape entities in translated text — undo the common ones.
function decodeEntities(s: string): string {
  const map: Record<string, string> = {
    "&#39;": "'", "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#160;": " ",
  };
  return s.replace(/&#39;|&quot;|&amp;|&lt;|&gt;|&#160;/g, (m) => map[m] ?? m);
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  // Not configured yet (no Google key): fail loud and cheap.
  if (!GOOGLE_KEY) return json({ error: "not-configured" }, 503);

  // Compatibility only. Never use this value as identity or authorization.
  const device = (req.headers.get("x-cipher-device") ?? "").trim();
  if (!/^[0-9a-fA-F-]{36}$/.test(device)) return json({ error: "device" }, 400);

  let payload: { q?: string; source?: string; target?: string };
  try {
    payload = await req.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const { q, source, target } = payload ?? {};
  if (typeof q !== "string" || !q.trim()) return json({ error: "empty" }, 400);
  if (q.length > MAX_UNITS) return json({ error: "too-long" }, 413);
  if (typeof source !== "string" || typeof target !== "string" ||
      (source !== "auto" && !LANG_RE.test(source)) || !LANG_RE.test(target)) {
    return json({ error: "lang" }, 400);
  }
  if (googleCode(source) === googleCode(target)) {
    return json({ translation: q, detectedSourceLanguage: source, unchanged: true });
  }

  let googleRes: Response;
  try {
    googleRes = await fetch(GOOGLE_ENDPOINT, {
      method: "POST",
      headers: {
        "X-Goog-Api-Key": GOOGLE_KEY, // key stays out of the URL/logs
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        q,
        ...(source === "auto" ? {} : { source: googleCode(source) }),
        target: googleCode(target),
        format: "text", // never HTML — faithful plain text
        model: "nmt",
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return json({ error: "upstream" }, 502);
  }
  if (googleRes.status === 400) return json({ error: "unsupported" }, 422);
  if (googleRes.status === 429) return json({ error: "busy" }, 503);
  if (!googleRes.ok) return json({ error: "upstream", code: googleRes.status }, 502);

  // Google: { "data": { "translations": [ { "translatedText": "..." } ] } }
  const data = (await googleRes.json().catch(() => null)) as
    | { data?: { translations?: Array<{ translatedText?: string; detectedSourceLanguage?: string }> } }
    | null;
  const raw = data?.data?.translations?.[0]?.translatedText ?? "";
  const translation = decodeEntities(raw).trim();
  if (!translation) return json({ error: "empty" }, 502);

  const detected = source === "auto" ? data?.data?.translations?.[0]?.detectedSourceLanguage : source;
  const detectedSourceLanguage = detected && LANG_RE.test(detected) ? detected : undefined;
  const unchanged = detectedSourceLanguage !== undefined &&
    googleCode(detectedSourceLanguage).toLowerCase() === googleCode(target).toLowerCase();
  return json({ translation, detectedSourceLanguage, unchanged });
}
