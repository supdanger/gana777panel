import { checking, approved } from '../_shared/wheel-review-images.ts';
import { authenticate, cors, HttpError, json, serverClient } from '../_shared/http.ts';

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  try {
    const { db } = await authenticate(request);
    const { data: allowed, error: permissionError } = await db.rpc('has_admin_permission', { permission_name: 'telegram' });
    if (permissionError || !allowed) throw new HttpError(403, 'No tenés permiso para probar estos avisos.');
    const input = await request.json().catch(() => null) as { route?: unknown; centinela?: boolean } | null;
    const route = typeof input?.route === 'string' ? input.route : '';
    if (!/^(withdrawals|deposits_all|shifts|sac_[1-5])$/.test(route)) throw new HttpError(400, 'Grupo inválido.');
    const { data: destination, error } = await serverClient().from('telegram_routes')
      .select('chat_id').eq('route', route).maybeSingle();
    if (error || !destination?.chat_id) throw new HttpError(400, 'Guardá primero el identificador del grupo.');
    const token = Deno.env.get('TELEGRAM_BOT_TOKEN')?.trim();
    if (!token) throw new HttpError(503, 'Falta configurar el token del bot en Supabase.');
    if (input?.centinela === true) {
      if (route !== 'deposits_all') throw new HttpError(400, 'Elegí el grupo de Cargas.');
      async function photo(image: string, caption: string, reply?: number) {
        const body = new FormData();
        body.set('chat_id', destination!.chat_id);
        body.set('caption', '🧪 PRUEBA · Sin premio real ni acreditación.\n' + caption);
        body.set('photo', new Blob([Uint8Array.from(atob(image), c => c.charCodeAt(0))], { type: 'image/jpeg' }), 'centinela.jpg');
        if (reply) body.set('reply_parameters', JSON.stringify({ message_id: reply }));
        const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body, signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new HttpError(502, 'Telegram rechazó la placa de prueba.');
        return (await response.json()).result.message_id as number;
      }
      const first = await photo(checking, 'Centinela 777 está verificando el giro simulado.');
      await new Promise(resolve => setTimeout(resolve, 45000));
      await photo(approved, 'Giro simulado verificado. Ejemplo: carga del lunes 22:00 · giro del martes 09:15 · 11 h 15 min.', first);
      return json({ delivered: true });
    }
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: destination.chat_id, text: `✅ Prueba de avisos internos GANA777 · ${route}` }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new HttpError(502, `Telegram rechazó el grupo (${response.status}). Revisá el ID y que el bot pertenezca al grupo.`);
    return json({ delivered: true });
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error('test-telegram-route failed', { type: error instanceof Error ? error.name : 'unknown' });
    return json({ error: 'No pudimos enviar la prueba a Telegram.' }, 500);
  }
});
