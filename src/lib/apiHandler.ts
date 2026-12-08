import { NextRequest, NextResponse } from 'next/server';
import { guardApiKey, logApiUsage, ApiKeyUser } from '@/lib/apikey';
import { getFreeApiHandler, isFreeApiAvailable } from '@/lib/freeApis';

const BASE_URL = 'https://api-faa.my.id/faa';


function resolveEndpoint(req: NextRequest, fallback: string): string {
  const path = (req.nextUrl.pathname || '').replace(/\/+$/, '');
  return path.startsWith('/api/') ? path : fallback;
}

// Backend AI utama = Pollinations.
// - POST https://text.pollinations.ai/openai (model "openai", private) terbukti
//   menjawab nyata dalam <2 detik dan tidak dibatasi ketat untuk IP server
//   (diuji 10 permintaan berturut-turut semuanya 200).
// - Jalur GET /<prompt> lama dipakai lebih dulu; provider membalas notice
//   "The API key ... has reached its budget." dengan HTTP 200 sehingga notice
//   itu lolos deteksi dan sampai ke pengguna sebagai "jawaban". Karena itu
//   urutan kini POST dulu, dan notice provider dikenali tegas sebagai galat.
const POLLINATIONS_ATTEMPTS = 3;
const POLLINATIONS_BACKOFF_MS = [0, 12_000, 12_000];
const POLLINATIONS_DEADLINE_MS = 30_000;
const POLLINATIONS_ATTEMPT_TIMEOUT_MS = 20_000;
const POLLINATIONS_POST_URL = 'https://text.pollinations.ai/openai';
const POLLINATIONS_GET_URL = 'https://text.pollinations.ai';

const AI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// notice galat provider (budget/kuota/HTML). Sengaja spesifik supaya jawaban
// model yang kebetulan menyebut kata "rate limit" tidak ikut dibuang.
const PROVIDER_NOTICE_RE =
  /reached its budget|raise the key budget|free limit reached|free_limit|rate limit exceeded|quota exceeded|too many requests|exceeded your (?:usage|budget|quota)|the api key used for this request|please wait \d+\s*(?:s|sec|seconds?)\b|retry after \d+/i;

function isProviderNotice(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^<!doctype|^<html/i.test(t)) return true;
  const head = t.slice(0, 200);
  if (PROVIDER_NOTICE_RE.test(head)) return true;
  if (t.length < 600 && PROVIDER_NOTICE_RE.test(t)) return true;
  return false;
}

function isPollinationsErrorBody(status: number, text: string): boolean {
  if (status !== 200) return true;
  const t = String(text || '').trim();
  if (!t) return true;
  if (isProviderNotice(t)) return true;
  // galat berbentuk JSON; jawaban model yang sah berupa JSON TIDAK punya
  // error/success:false — dulu kata "budget" di dalam jawaban saja sudah
  // cukup membuat jawaban bagus dibuang dan pengguna melihat 502
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t);
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        if (o.error || o.success === false || (typeof o.status === 'number' && o.status >= 400)) return true;
      }
    } catch { /* teks biasa, bukan JSON */ }
  }
  return false;
}

// ambil jawaban dari respons OpenAI-compatible POST /openai; string kosong
// berarti respons bukan jawaban valid (galat/rusak)
function extractOpenAIAnswer(raw: string): string {
  const t = String(raw || '').trim();
  if (!t || !t.startsWith('{')) return '';
  try {
    const o = JSON.parse(t);
    if (o?.error) return '';
    const content = o?.choices?.[0]?.message?.content ?? o?.choices?.[0]?.text ?? o?.content;
    if (typeof content === 'string' && content.trim() && !isProviderNotice(content)) return content.trim();
  } catch { /* bukan JSON valid */ }
  return '';
}

async function callPollinationsAI(prompt: string, system?: string, temperature?: number): Promise<{ ok: boolean; data?: any; error?: string }> {
  const headers = {
    'User-Agent': AI_USER_AGENT,
    Referer: 'https://mazval.zone.id/',
  };

  const startedAt = Date.now();
  let lastError = 'Pollinations returned empty response';
  let nextWait: number | null = null;

  for (let attempt = 0; attempt < POLLINATIONS_ATTEMPTS; attempt += 1) {
    const remaining = POLLINATIONS_DEADLINE_MS - (Date.now() - startedAt);
    if (remaining < 6_000) break;
    const wait = nextWait ?? POLLINATIONS_BACKOFF_MS[attempt] ?? 12_000;
    if (attempt > 0 && wait > 0) {
      if (wait > remaining - 6_000) break;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    nextWait = null;

    // percobaan 0 dan 2 = POST (jalur andalan), percobaan 1 = GET (cadangan)
    const viaPost = attempt !== 1;
    try {
      const res = await fetch(
        viaPost
          ? POLLINATIONS_POST_URL
          : `${POLLINATIONS_GET_URL}/${encodeURIComponent(prompt)}?model=openai`,
        {
          method: viaPost ? 'POST' : 'GET',
          headers: viaPost
            ? { ...headers, Accept: 'application/json', 'Content-Type': 'application/json' }
            : { ...headers, Accept: 'text/plain' },
          body: viaPost
            ? JSON.stringify({
                model: 'openai',
                messages: [
                  ...(system ? [{ role: 'system', content: system }] : []),
                  { role: 'user', content: prompt },
                ],
                ...(temperature !== undefined ? { temperature } : {}),
                stream: false,
                private: true,
              })
            : undefined,
          signal: AbortSignal.timeout(
            Math.min(POLLINATIONS_ATTEMPT_TIMEOUT_MS, POLLINATIONS_DEADLINE_MS - (Date.now() - startedAt))
          ),
        }
      );

      const text = await res.text();
      const answer = viaPost
        ? extractOpenAIAnswer(text)
        : isPollinationsErrorBody(res.status, text)
          ? ''
          : text.trim();

      if (res.status === 200 && answer) {
        return {
          ok: true,
          data: { status: true, creator: 'mazval', result: answer },
        };
      }

      lastError = `HTTP ${res.status}: ${(text || '').slice(0, 200)}`;

      // kuota provider menyebut sisa waktu tunggu ("Retry after 44s") — tunggu
      // tepat sampai kuota terbuka supaya percobaan berikutnya tidak sia-sia
      const retryMatch = (text || '').match(/(?:retry after|please wait)\s*(\d+)\s*(?:s|sec|second)/i);
      if (res.status === 402 || retryMatch) {
        const retryAfterMs = (retryMatch ? Number(retryMatch[1]) : 20) * 1000;
        nextWait = Math.min(Math.max(retryAfterMs - 2_000, 3_000), 28_000);
      } else if (res.status >= 500) {
        nextWait = 4_000;
      }
    } catch (err: any) {
      lastError = err?.message || 'Pollinations timeout';
    }
  }

  return { ok: false, error: lastError };
}

// ---------------------------------------------------------------------------
// Rantai penyedia teks.
// 1) apillmfree — keyless, OpenAI-compatible, rata-rata <1 detik dan tidak
//    dibatasi per IP seperti Pollinations (diuji 12 permintaan berturut-turut).
// 2) Pollinations POST /openai — cadangan bila layanan pertama gagal.
// 3) Pollinations GET — cadangan terakhir.
// Alasan rantai ini ada: Pollinations membatasi 1 balasan / 45 detik / IP
// (plus maksimum 100 balasan per hari), jadi memakai satu penyedia saja
// membuat mayoritas permintaan pengguna berakhir 402.
const APILLMFREE_URL = 'https://api.apillmfree.com/v1/chat/completions';
const APILLMFREE_TIMEOUT_MS = 15_000;

type AiAnswer = { ok: boolean; answer?: string; error?: string };

async function callApillmfree(prompt: string, system?: string, temperature?: number): Promise<AiAnswer> {
  try {
    const res = await fetch(APILLMFREE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': AI_USER_AGENT,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: 'free-ai',
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: prompt },
        ],
        ...(temperature !== undefined ? { temperature } : {}),
        stream: false,
      }),
      signal: AbortSignal.timeout(APILLMFREE_TIMEOUT_MS),
    });
    const text = await res.text();
    if (res.status !== 200) {
      return { ok: false, error: `apillmfree HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    let content = '';
    try {
      const o = JSON.parse(text);
      if (o?.error) return { ok: false, error: `apillmfree: ${JSON.stringify(o.error).slice(0, 160)}` };
      content = o?.choices?.[0]?.message?.content ?? o?.choices?.[0]?.text ?? o?.content ?? '';
    } catch {
      return { ok: false, error: 'apillmfree membalas bukan JSON' };
    }
    const answer = String(content || '').trim();
    // tolak notice galat / jawaban kosong supaya tidak pernah diteruskan ke user
    if (!answer || isProviderNotice(answer)) {
      return { ok: false, error: `apillmfree jawaban kosong: ${answer.slice(0, 120)}` };
    }
    return { ok: true, answer };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'apillmfree timeout' };
  }
}

// jawaban identik disimpan sesaat supaya burst permintaan (uji 38 endpoint,
// pertanyaan populer) tidak membakar kuota harian penyedia
const AI_CACHE = new Map<string, { at: number; answer: string }>();
const AI_CACHE_TTL_MS = 10 * 60 * 1000;
const AI_CACHE_MAX = 300;

function aiCacheKey(prompt: string, system?: string, temperature?: number): string {
  const base = prompt.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 4000);
  return `${system ? system.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 500) : ''}|${temperature ?? ''}|${base}`;
}

function rememberAiAnswer(key: string, answer: string): void {
  AI_CACHE.delete(key);
  AI_CACHE.set(key, { at: Date.now(), answer });
  if (AI_CACHE.size > AI_CACHE_MAX) {
    const oldest = AI_CACHE.keys().next().value;
    if (oldest !== undefined) AI_CACHE.delete(oldest);
  }
}

async function callAI(prompt: string, opts: { system?: string; temperature?: number } = {}): Promise<AiAnswer> {
  const { system, temperature } = opts;
  const key = aiCacheKey(prompt, system, temperature);
  const cached = AI_CACHE.get(key);
  if (cached && Date.now() - cached.at < AI_CACHE_TTL_MS) {
    // perbarui posisi supaya entri paling lama tersingkir lebih dulu
    AI_CACHE.delete(key);
    AI_CACHE.set(key, cached);
    return { ok: true, answer: cached.answer };
  }

  const errors: string[] = [];

  const primary = await callApillmfree(prompt, system, temperature);
  if (primary.ok && primary.answer) {
    rememberAiAnswer(key, primary.answer);
    return primary;
  }
  errors.push(String(primary.error || 'apillmfree gagal'));

  const fallback = await callPollinationsAI(prompt, system, temperature);
  if (fallback.ok && fallback.data?.result) {
    rememberAiAnswer(key, fallback.data.result);
    return { ok: true, answer: fallback.data.result };
  }
  errors.push(String(fallback.error || 'pollinations gagal'));

  return { ok: false, error: errors.join(' | ') };
}

// dipakai rute /api/mimo/chat dan seluruh endpoint /api/ai/*
export async function aiChat(prompt: string, opts: { system?: string; temperature?: number } = {}): Promise<AiAnswer> {
  return callAI(prompt, opts);
}

// Endpoint gambar harus mengembalikan URL gambar hasil generate — jawaban teks
// dari model jelas bukan "gambar" yang diminta dokumentasi.
const IMAGE_AI_ENDPOINTS = new Set([
  '/api/ai/image',
  '/api/ai/anime-art',
  '/api/ai/anime-result',
  '/api/ai/chibi-sticker',
  '/api/ai/ai-text2img-pro',
]);

// Endpoint yang menerima URL gambar sebagai input. Tier anonim provider tidak
// punya model vision, jadi URL-nya dilampirkan ke instruksi agar AI tetap
// menjawab nyata (bukan 404/502).
const VISION_AI_ENDPOINTS = new Set([
  '/api/ai/anime-to-real',
  '/api/ai/bard-img',
  '/api/ai/nano-banana',
]);

// param yang dipakai dokumentasi untuk isi prompt (dulu "text" dan "message"
// tidak terbaca sehingga prompt kosong dan balasannya sampah/HTML)
const PROMPT_KEYS = ['prompt', 'q', 'query', 'text', 'message', 'content', 'kata', 'kalimat', 'question'];

// dokumentasi /docs menjanjikan system & temperature — dulu diabaikan begitu saja
const SYSTEM_KEYS = ['system', 'promptSystem', 'system_prompt'];

function extractSystem(params: URLSearchParams): string {
  for (const key of SYSTEM_KEYS) {
    const value = (params.get(key) || '').trim();
    if (value) return value;
  }
  return '';
}

function extractTemperature(params: URLSearchParams): number | undefined {
  const raw = (params.get('temperature') || '').trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : undefined;
}

function extractPrompt(params: URLSearchParams): string {
  const parts: string[] = [];
  for (const key of PROMPT_KEYS) {
    const value = (params.get(key) || '').trim();
    if (value && !parts.includes(value)) parts.push(value);
  }
  return parts.join('\n');
}

// Pollinations membatasi 1 gambar / 45 detik / IP, dan HEAD dari server justru
// membakar kuota IP server (bukan IP pengguna yang akan membuka URL-nya).
// Karena itu cek kesehatan layanan berjalan di latar belakang (maksimal sekali
// per 60 detik) dan permintaan tidak pernah menunggunya: URL gambar selalu
// dikembalikan seketika, kecuali layanan benar-benar terbukti mati (DNS/404)
// — saat itu rute memberi 502 yang jujur, bukan teks yang bukan gambar.
let imageServiceState: { at: number; ok: boolean } | null = null;
let imageServiceProbe: Promise<void> | null = null;

function refreshImageService(): void {
  if (imageServiceProbe) return;
  if (imageServiceState && Date.now() - imageServiceState.at < 60_000) return;
  imageServiceProbe = (async () => {
    let ok = true;
    try {
      const res = await fetch(
        'https://image.pollinations.ai/prompt/mazval%20health%20check?width=64&height=64&nologo=true',
        { method: 'HEAD', headers: { 'User-Agent': AI_USER_AGENT }, signal: AbortSignal.timeout(8000) }
      );
      // 402/429/503 = layanan hidup tapi sedang membatasi; hanya 404 dan
      // galat jaringan yang berarti layanan tidak dapat dihubungi sama sekali
      ok = res.status !== 404;
    } catch {
      ok = false;
    }
    imageServiceState = { at: Date.now(), ok };
    imageServiceProbe = null;
  })();
}

async function imageServiceAlive(): Promise<boolean> {
  if (!imageServiceState) {
    // belum pernah dicek → optimis (URL gambar tetap dikirim), cek menyusul
    refreshImageService();
    return true;
  }
  refreshImageService();
  return imageServiceState.ok;
}

// bangun URL gambar Pollinations (dipanggil hanya bila layanan terbukti hidup)
async function buildImageUrl(prompt: string): Promise<string | null> {
  if (!(await imageServiceAlive())) return null;
  const seed = Math.floor(Math.random() * 1_000_000);
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`;
}

async function tryUpstream(servicePath: string, params: URLSearchParams): Promise<{ ok: boolean; data?: any; status?: number }> {
  const upstreamPath = servicePath.replace(/^\/api\//, '/');
  const urlObj = new URL(`${BASE_URL}${upstreamPath}`);
  params.forEach((value, key) => {
    if (key !== 'apikey') urlObj.searchParams.set(key, value);
  });

  try {
    const res = await fetch(urlObj.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://api-faa.my.id/',
      },
      // upstream lama (api-faa.my.id) kini membalas 404/Cloudflare — batasi 3s
      // supaya tidak menahan jawaban AI yang seharusnya instan
      signal: AbortSignal.timeout(3000),
    });

    const text = await res.text();
    const isCF = text.includes('Just a moment') || text.includes('cf_chl_opt') || text.includes('challenge-platform') || text.includes('Enable JavaScript and cookies to continue');

    if (isCF || res.status === 403 || res.status === 404) {
      return { ok: false, status: res.status };
    }

    try {
      const body = JSON.parse(text);
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        // status:false / success:false = upstream menolak permintaan; jangan
        // pernah diteruskan ke pengguna seolah-olah jawaban berhasil
        const failed = body.status === false || body.success === false || !!body.error;
        const hasPayload = body.status === true || !!body.result || !!body.data;
        if (!failed && hasPayload) return { ok: true, data: body, status: res.status };
      }
    } catch {}
    return { ok: false, status: res.status };
  } catch {
    return { ok: false, status: 502 };
  }
}

export type AuthOk = { auth: { user: ApiKeyUser; keyId: string } };
export type AuthResult = AuthOk | { response: NextResponse };

export async function authenticateRequest(req: NextRequest, servicePath: string): Promise<AuthResult> {
  // Seluruh rantai (key -> paket -> batas free-tier AI -> rate limit) kini
  // ditangani guardApiKey() supaya identik dengan rute yang memanggil
  // validateApiKey() langsung.
  return guardApiKey(req, resolveEndpoint(req, servicePath));
}

// ringkasan penyebab kegagalan AI untuk pesan error pengguna (dan log bot):
// angka/status lebih berguna daripada "tidak tersedia" yang kabur
function summarizeAiError(err?: string): string {
  const e = String(err || '');
  if (!e) return '';
  if (/HTTP 402/.test(e)) return ' — kuota provider habis';
  if (/HTTP 429/.test(e)) return ' — terlalu banyak permintaan';
  if (/timeout|timed out/i.test(e)) return ' — provider terlalu lama menjawab';
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN/i.test(e)) return ' — jaringan ke provider';
  const http = e.match(/^HTTP (\d{3})/);
  if (http) return ` — provider membalas HTTP ${http[1]}`;
  return '';
}

export function createApiHandler(servicePath: string) {
  return async function handler(req: NextRequest) {
    try {
      const authResult = await authenticateRequest(req, servicePath);
      if ('response' in authResult) {
        return authResult.response;
      }
      const auth = authResult.auth;
      const endpoint = resolveEndpoint(req, servicePath);

      const params = new URLSearchParams(req.nextUrl.searchParams);
      const rawPrompt = extractPrompt(params);
      const inputUrl = (params.get('url') || '').trim();
      const systemPrompt = extractSystem(params);
      const temperature = extractTemperature(params);

      if (endpoint.startsWith('/api/ai/')) {
        const hasAnyParam = [...req.nextUrl.searchParams.keys()].some(k => k !== 'apikey');
        if (!hasAnyParam) {
          return NextResponse.json({
            success: false,
            error: 'Parameter wajib diisi. Tambahkan ?prompt=... (atau q / query / text).',
            endpoint,
          }, { status: 400 });
        }

        // endpoint gambar → URL gambar nyata, bukan jawaban teks
        if (IMAGE_AI_ENDPOINTS.has(endpoint)) {
          if (!rawPrompt) {
            return NextResponse.json({
              success: false,
              error: 'Parameter prompt wajib diisi untuk endpoint gambar. Tambahkan ?prompt=...',
              endpoint,
            }, { status: 400 });
          }
          const generatedImageUrl = await buildImageUrl(rawPrompt);
          if (!generatedImageUrl) {
            // layanan gambar terbukti mati — jangan kirim URL rusak apalagi teks
            return NextResponse.json({
              success: false,
              error: 'Layanan gambar sedang tidak tersedia. Silakan coba lagi nanti.',
              endpoint,
            }, { status: 502 });
          }
          await logApiUsage(auth.keyId, auth.user.userId, endpoint, 'GET', 200, req.headers.get('x-forwarded-for') || undefined);
          return NextResponse.json(
            { status: true, creator: 'mazval', type: 'image', result: generatedImageUrl, image: generatedImageUrl, endpoint },
            { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        let finalPrompt = rawPrompt;
        if (VISION_AI_ENDPOINTS.has(endpoint)) {
          const instruction = rawPrompt || 'Jelaskan gambar ini dan berikan saran perbaikannya.';
          finalPrompt = inputUrl ? `${instruction}\n\nGambar: ${inputUrl}` : instruction;
        } else if (!finalPrompt && inputUrl) {
          finalPrompt = `Gambar: ${inputUrl}`;
        }

        if (!finalPrompt) {
          return NextResponse.json({
            success: false,
            error: 'Parameter prompt kosong. Tambahkan ?prompt=... (atau q / query / text).',
            endpoint,
          }, { status: 400 });
        }

        // upstream lama (api-faa.my.id) sudah mati (Cloudflare 403) dan hanya
        // menambah latensi, jadi AI langsung ke penyedia sendiri di bawah.
        const pollResult = await callAI(finalPrompt, { system: systemPrompt || undefined, temperature });
        if (pollResult.ok && pollResult.answer) {
          await logApiUsage(auth.keyId, auth.user.userId, endpoint, 'GET', 200, req.headers.get('x-forwarded-for') || undefined);
          return NextResponse.json({ status: true, creator: 'mazval', result: pollResult.answer, endpoint }, {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
          });
        }

        console.warn('[ai-gagal]', endpoint, String(pollResult.error || '').slice(0, 300));
        return NextResponse.json({
          success: false,
          error: `Layanan AI sedang tidak tersedia${summarizeAiError(pollResult.error)}. Silakan coba lagi nanti.`,
          endpoint,
        }, { status: 502 });
      }

      if (isFreeApiAvailable(endpoint)) {
        const freeApiHandler = getFreeApiHandler(endpoint);
        if (freeApiHandler) {
          try {
            const result = await freeApiHandler(params);
            if (result) {
              await logApiUsage(auth.keyId, auth.user.userId, endpoint, 'GET', 200, req.headers.get('x-forwarded-for') || undefined);
              return NextResponse.json({ ...result, endpoint }, {
                status: 200,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
              });
            }
          } catch (err: any) {
            if (err?.status && err?.publicMessage) {
              return NextResponse.json({
                success: false,
                error: err.message,
                endpoint,
              }, { status: err.status });
            }
            return NextResponse.json({
              success: false,
              error: 'Free API sedang tidak tersedia. Silakan coba lagi.',
              endpoint,
            }, { status: 503 });
          }
        }
      }

      const upstream = await tryUpstream(servicePath, params);
      if (upstream.ok && upstream.data) {
        const raw = JSON.stringify(upstream.data).replace(/keyra/gi, 'MazVal');
        const sanitized = JSON.parse(raw);
        if ('author' in sanitized) sanitized.author = 'mazval';
        if (sanitized.result && typeof sanitized.result === 'object' && 'author' in sanitized.result) sanitized.result.author = 'mazval';
        sanitized.endpoint = endpoint;
        await logApiUsage(auth.keyId, auth.user.userId, endpoint, 'GET', upstream.status || 200, req.headers.get('x-forwarded-for') || undefined);
        return NextResponse.json(sanitized, {
          status: upstream.status || 200,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        });
      }

      return NextResponse.json({
        success: false,
        error: 'Layanan upstream untuk endpoint ini sedang tidak tersedia. Silakan coba lagi nanti.',
        endpoint,
      }, { status: 502 });

    } catch (error: any) {
      return NextResponse.json({ success: false, error: error?.message || 'Terjadi kesalahan server' }, { status: 500 });
    }
  };
}
