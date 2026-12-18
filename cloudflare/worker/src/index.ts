/**
 * LocalHostedAI updater Worker.
 *
 * Proxies private GitHub Releases for the Tauri v2 auto-updater so that no
 * GitHub credentials ever ship inside the application:
 *
 *   GET /health                 – liveness probe (no auth required)
 *   GET /latest.json            – latest release manifest; every platform URL
 *                                 is rewritten to this Worker's /download/...
 *                                 endpoint, signatures pass through untouched
 *   GET /download/<asset-name>  – streams a private release asset straight
 *                                 from the GitHub API (no full buffering)
 *
 * All endpoints except /health require:  Authorization: Bearer <APP_AUTH_SECRET>
 * GITHUB_TOKEN and APP_AUTH_SECRET are Cloudflare secrets (see wrangler.toml).
 */

const GITHUB_OWNER = "DavidMirandaPR";
const GITHUB_REPO = "LocalHostedAI";
const GH_API = "https://api.github.com";

export interface Env {
  /** Fine-grained PAT: Contents read-only on DavidMirandaPR/LocalHostedAI. */
  GITHUB_TOKEN: string;
  /** Shared secret the app presents to authenticate against this Worker. */
  APP_AUTH_SECRET: string;
}

/** Length-exposed but character-constant-time token comparison. */
function timingSafeEqual(a: string, b: string | undefined): boolean {
  if (!b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const unauthorized = () =>
  jsonResponse({ error: "missing or invalid bearer token" }, 401);

function githubHeaders(env: Env, accept: string): HeadersInit {
  // GITHUB_TOKEN is optional now that the repo is public — GitHub serves
  // anonymous reads of public releases (lower rate limit). When the secret is
  // set it lifts us to the authenticated quota.
  const headers: Record<string, string> = {
    accept,
    "user-agent": "localhostedai-updater-worker",
  };
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  return headers;
}

/** Fetch the manifest for a release ("latest" or an explicit tag like v1.2.3). */
async function fetchRelease(
  env: Env,
  tag?: string,
): Promise<Response> {
  const path = tag
    ? `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tags/${encodeURIComponent(tag)}`
    : `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
  return fetch(`${GH_API}${path}`, {
    headers: githubHeaders(env, "application/vnd.github+json"),
  });
}

/**
 * Proxy the latest-release manifest and rewrite each platform's `url` to this
 * Worker so asset downloads also pass through it. Signatures are copied
 * verbatim; Tauri signature verification is unaffected.
 *
 * Note: GitHub's /releases/latest returns release metadata (tag, assets[]);
 * the actual updater manifest is the `latest.json` ASSET of that release,
 * which we fetch and rewrite here.
 */
async function handleLatestJson(request: Request, env: Env): Promise<Response> {
  const gh = await fetchRelease(env);

  // Pass GitHub's status straight through (404 => "no release yet", which the
  // Tauri updater treats as up-to-date).
  if (!gh.ok) return new Response(null, { status: gh.status });

  const release = (await gh.json()) as {
    assets?: Array<{ id: number; name: string }>;
  };
  const manifestAsset = (release.assets ?? []).find((a) => a.name === "latest.json");
  if (!manifestAsset) {
    return jsonResponse({ error: "latest release has no latest.json asset" }, 502);
  }

  const mfRes = await fetch(
    `${GH_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/assets/${manifestAsset.id}`,
    { headers: githubHeaders(env, "application/octet-stream") },
  );
  if (!mfRes.ok) {
    return jsonResponse({ error: `failed to read latest.json (${mfRes.status})` }, 502);
  }

  const manifest = (await mfRes.json()) as {
    version?: string;
    pub_date?: string;
    platforms?: Record<string, { url?: string; signature?: string }>;
  };

  const origin = new URL(request.url).origin;
  const platforms: Record<string, { url: string; signature?: string }> = {};
  for (const [key, entry] of Object.entries(manifest.platforms ?? {})) {
    if (!entry?.url) continue;
    const assetName = decodeURIComponent(
      new URL(entry.url).pathname.split("/").pop() ?? "",
    );
    platforms[key] = {
      url: `${origin}/download/${encodeURIComponent(assetName)}`,
      signature: entry.signature,
    };
  }

  if (Object.keys(platforms).length === 0) {
    return jsonResponse({ error: "manifest has no platform entries" }, 502);
  }

  return jsonResponse(
    { version: manifest.version, pub_date: manifest.pub_date, platforms },
  );
}

/** Stream a private release asset by exact file name (optionally pinned tag). */
async function handleDownload(
  request: Request,
  env: Env,
  assetName: string,
): Promise<Response> {
  const tag = new URL(request.url).searchParams.get("tag") ?? undefined;

  const gh = await fetchRelease(env, tag);
  if (!gh.ok) return jsonResponse({ error: "release not found" }, gh.status);

  const release = (await gh.json()) as { assets?: Array<{ id: number; name: string }> };
  const asset = (release.assets ?? []).find((a) => a.name === assetName);
  if (!asset) return jsonResponse({ error: `asset not found: ${assetName}` }, 404);

  // The releases/assets endpoint streams the binary; forwarding `body` lets
  // Workers stream it without buffering the whole installer in memory.
  const ghAsset = await fetch(
    `${GH_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/assets/${asset.id}`,
    {
      headers: githubHeaders(env, "application/octet-stream"),
      redirect: "follow",
    },
  );
  if (!ghAsset.ok || !ghAsset.body) {
    return jsonResponse({ error: "asset download failed" }, 502);
  }

  const length = ghAsset.headers.get("content-length");
  return new Response(ghAsset.body, {
    headers: {
      "content-type": "application/octet-stream",
      ...(length ? { "content-length": length } : {}),
      // Signatures + installers change only per release; let the OS/browser
      // cache them but never a shared intermediate.
      "cache-control": "private, max-age=3600",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "localhostedai-updater" });
    }

    const auth = request.headers.get("authorization") ?? "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!bearer || !timingSafeEqual(bearer, env.APP_AUTH_SECRET)) {
      return unauthorized();
    }

    if (request.method !== "GET") {
      return jsonResponse({ error: "method not allowed" }, 405);
    }

    const match = url.pathname.match(/^\/download\/([^/]+)$/);
    if (match) {
      return handleDownload(request, env, decodeURIComponent(match[1]));
    }

    if (url.pathname === "/latest.json") {
      return handleLatestJson(request, env);
    }

    return jsonResponse({ error: "not found" }, 404);
  },
};