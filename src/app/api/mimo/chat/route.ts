import { NextRequest, NextResponse } from 'next/server';
import { mimoClient } from '@/lib/mimo';
import { aiChat } from '@/lib/apiHandler';
import { guardApiKey, logApiUsage } from '@/lib/apikey';

export async function POST(req: NextRequest) {
  try {
    const guard = await guardApiKey(req, req.nextUrl.pathname);
    if ('response' in guard) return guard.response;
    const auth = guard.auth;
    const body = await req.json().catch(() => ({}));
    const { prompt, messages, model } = body;

    if (!prompt && (!messages || messages.length === 0)) {
      return NextResponse.json({
        success: false,
        error: 'Field "prompt" atau "messages" wajib diisi',
        endpoint: '/mimo/chat'
      }, { status: 400 });
    }

    let response = '';
    let modelUsed = model || 'openai';

    // MIMO_PROXY_URL (tunnel quick) sering mati → kalau tidak ada atau gagal,
    // pakai backend AI yang sama dengan /api/ai/* supaya tidak pernah 500
    if (process.env.MIMO_PROXY_URL) {
      try {
        const proxied = await mimoClient.sendMessage({ prompt, messages, model });
        if (proxied?.response) {
          response = proxied.response;
          modelUsed = proxied.model || modelUsed;
        }
      } catch (err: any) {
        console.warn('[mimo-proxy-gagal]', String(err?.message || err).slice(0, 200));
      }
    }

    if (!response) {
      const text =
        (typeof prompt === 'string' && prompt.trim()) ||
        (Array.isArray(messages) && messages.length
          ? [...messages].reverse().find((m: any) => m?.role === 'user' && typeof m?.content === 'string' && m.content.trim())?.content
          : '') ||
        '';
      const fallback = await aiChat(text || 'Halo! Balas dengan sapaan singkat.');
      if (!fallback.ok || !fallback.answer) {
        return NextResponse.json({
          success: false,
          error: `Layanan AI sedang tidak tersedia${fallback.error ? `: ${String(fallback.error).slice(0, 160)}` : ''}. Silakan coba lagi nanti.`,
          endpoint: '/mimo/chat'
        }, { status: 502 });
      }
      response = fallback.answer;
      modelUsed = 'openai';
    }

    await logApiUsage(auth.keyId, auth.user.userId, '/mimo/chat', 'POST', 200, req.headers.get('x-forwarded-for') || undefined);

    return NextResponse.json({
      status: 'success',
      version: '3.0.0',
      timestamp: new Date().toISOString(),
      data: {
        response,
        model: modelUsed,
        usage: {
          prompt_tokens: prompt ? prompt.length : 0,
          completion_tokens: response.length,
          total_tokens: (prompt ? prompt.length : 0) + response.length
        }
      }
    });
  } catch (error: any) {
    console.warn('[mimo-chat-error]', String(error?.message || error).slice(0, 300));
    return NextResponse.json({
      success: false,
      error: error?.message || 'Gagal memproses permintaan',
      endpoint: '/mimo/chat'
    }, { status: 500 });
  }
}
