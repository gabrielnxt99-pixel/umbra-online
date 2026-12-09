import { DurableObject } from "cloudflare:workers";

const REPO = "gabrielnxt99-pixel/UMBRA";
const NOME_VALIDO = /^[A-Za-z0-9_]{3,16}$/;
const CAPA_VALIDA = /^[A-Za-z0-9_:.\-]{0,64}$/;

const COSM_CHAVES = ["aura", "wings", "pet", "gloves", "hat", "acc"];
const COSM_VALOR = /^[a-z0-9_]{0,24}$/;

// cosmeticos escolhidos: { aura: "umbra", wings: "dragon_umbra", pet: "dragons", gloves: "city" }
function limparCosm(c) {
  const out = {};
  if (!c || typeof c !== "object") return out;
  for (const k of COSM_CHAVES) {
    const v = String(c[k] || "");
    if (v && COSM_VALOR.test(v)) out[k] = v;
  }
  return out;
}

// Skins: o client manda um PNG 64x64 (base64). Guardamos os bytes no Durable Object
// com o hash SHA-256 como nome; os outros jogadores baixam de /skin/<hash>.
const SKIN_MAX = 16 * 1024;
const SKIN_HASH = /^[0-9a-f]{32}$/;
const SKIN_DIAS = 30;          // skin que ninguem usa ha 30 dias e apagada
const SKIN_POR_CONEXAO = 30;   // limite de skins novas por conexao (evita spam)

function base64ParaBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// PNG de verdade, 64x64
function skinValida(b) {
  const assinatura = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 33 || b.length > SKIN_MAX) return false;
  for (let i = 0; i < 8; i++) if (b[i] !== assinatura[i]) return false;
  if (String.fromCharCode(b[12], b[13], b[14], b[15]) !== "IHDR") return false;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return dv.getUint32(16) === 64 && dv.getUint32(20) === 64;
}

async function hashDe(b) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d.slice(0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function limparCapa(c) {
  c = String(c || "");
  return CAPA_VALIDA.test(c) ? c : "";
}

// Uma unica "sala" global com a conexao de todos os jogadores do UMBRA.
// Guarda o nome e a capa escolhida de cada um.
export class Lobby extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/online") {
      return Response.json(this.estado());
    }

    if (url.pathname.startsWith("/skin/")) {
      const h = url.pathname.slice(6);
      if (!SKIN_HASH.test(h)) return new Response("skin invalida", { status: 400 });
      const salvo = await this.ctx.storage.get("skin:" + h);
      if (!salvo) return new Response("skin nao encontrada", { status: 404 });
      return new Response(salvo.png, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    const nome = url.searchParams.get("name") || "";
    if (!NOME_VALIDO.test(nome)) {
      return new Response("nome invalido", { status: 400 });
    }
    const capa = limparCapa(url.searchParams.get("cape"));

    const [cliente, servidor] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(servidor);
    servidor.serializeAttachment({ nome, capa });

    this.enviarParaTodos({ type: "join", name: nome, ...this.estado() });
    return new Response(null, { status: 101, webSocket: cliente });
  }

  // { online: ["Nome1", ...], capes: { "Nome1": "eclipse", ... }, skins: { "Nome1": { h: "hash", s: true } } }
  estado(excluir) {
    const online = new Set();
    const capes = {};
    const cosm = {};
    const skins = {};
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.nome) continue;
      online.add(a.nome);
      if (a.capa) capes[a.nome] = a.capa;
      if (a.cosm && Object.keys(a.cosm).length) cosm[a.nome] = a.cosm;
      if (a.skin && a.skin.h) skins[a.nome] = { h: a.skin.h, s: !!a.skin.s };
    }
    return { online: [...online].sort(), capes, cosm, skins };
  }

  enviarParaTodos(obj, excluir) {
    const msg = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      try { ws.send(msg); } catch {}
    }
  }

  async webSocketMessage(ws, mensagem) {
    let dados;
    try { dados = JSON.parse(mensagem); } catch { return; }
    const a = ws.deserializeAttachment() || {};

    if (dados.type === "chat") {
      const texto = String(dados.text || "").trim().slice(0, 200);
      if (!texto) return;
      this.enviarParaTodos({ type: "chat", name: a.nome, text: texto, ts: Date.now() });
    } else if (dados.type === "cape") {
      a.capa = limparCapa(dados.cape);
      ws.serializeAttachment(a);
      this.enviarParaTodos({ type: "capes", ...this.estado() });
    } else if (dados.type === "cosm") {
      a.cosm = limparCosm(dados.cosm);
      ws.serializeAttachment(a);
      this.enviarParaTodos({ type: "cosm", ...this.estado() });
    } else if (dados.type === "skin") {
      const png = String(dados.png || "");
      if (!png) {
        a.skin = null; // voltou para a skin normal do Minecraft
      } else {
        if (png.length > SKIN_MAX * 2) return;
        let bytes;
        try { bytes = base64ParaBytes(png); } catch { return; }
        if (!skinValida(bytes)) return;
        const h = await hashDe(bytes);
        const chave = "skin:" + h;
        const salvo = await this.ctx.storage.get(chave);
        const agora = Date.now();
        if (!salvo) {
          a.novas = (a.novas || 0) + 1;
          if (a.novas > SKIN_POR_CONEXAO) return;
          await this.ctx.storage.put(chave, { png: bytes, t: agora });
          await this.talvezLimpar(agora);
        } else if (agora - (salvo.t || 0) > 86400000) {
          await this.ctx.storage.put(chave, { png: salvo.png, t: agora }); // ainda em uso
        }
        a.skin = { h, s: !!dados.slim };
      }
      ws.serializeAttachment(a);
      this.enviarParaTodos({ type: "skins", ...this.estado() });
    } else if (dados.type === "list") {
      ws.send(JSON.stringify({ type: "online", ...this.estado() }));
    }
  }

  // De vez em quando (no maximo 1x por dia) apaga skins velhas que ninguem online esta usando.
  async talvezLimpar(agora) {
    const ultima = (await this.ctx.storage.get("limpeza")) || 0;
    if (agora - ultima < 86400000) return;
    await this.ctx.storage.put("limpeza", agora);
    const emUso = new Set(Object.values(this.estado().skins).map((x) => "skin:" + x.h));
    const velhas = [];
    const todas = await this.ctx.storage.list({ prefix: "skin:" });
    for (const [k, v] of todas) {
      if (!emUso.has(k) && agora - ((v && v.t) || 0) > SKIN_DIAS * 86400000) velhas.push(k);
    }
    for (let i = 0; i < velhas.length; i += 128) await this.ctx.storage.delete(velhas.slice(i, i + 128));
  }

  async webSocketClose(ws, code) {
    this.saiu(ws, code);
  }

  async webSocketError(ws) {
    this.saiu(ws, 1011);
  }

  saiu(ws, code) {
    const { nome } = ws.deserializeAttachment() || {};
    try { ws.close(code === 1005 ? 1000 : code, "tchau"); } catch {}
    this.enviarParaTodos({ type: "leave", name: nome, ...this.estado(ws) }, ws);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const sala = env.LOBBY.get(env.LOBBY.idFromName("global"));

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("use websocket", { status: 426 });
      }
      return sala.fetch(request);
    }

    if (url.pathname === "/online") {
      return sala.fetch(request);
    }

    // PNG da skin de um jogador (o nome do arquivo e o hash, entao nunca muda: fica no cache da Cloudflare)
    if (url.pathname.startsWith("/skin/")) {
      if (request.method !== "GET") return new Response("use GET", { status: 405 });
      const cache = caches.default;
      const guardado = await cache.match(request);
      if (guardado) return guardado;
      const r = await sala.fetch(request);
      if (r.ok) ctx.waitUntil(cache.put(request, r.clone()));
      return r;
    }

    // Atualizacao do client passando pela Cloudflare (o Java antigo do Minecraft
    // as vezes nao consegue conectar direto no GitHub por causa dos certificados).
    if (url.pathname === "/update") {
      const r = await fetch("https://api.github.com/repos/" + REPO + "/releases/latest", {
        headers: { "User-Agent": "umbra-online", "Accept": "application/vnd.github+json" },
        cf: { cacheTtl: 10, cacheEverything: true },
      });
      if (!r.ok) return Response.json({ error: "github " + r.status }, { status: 502 });
      const j = await r.json();
      const build = parseInt(String(j.tag_name || "").replace(/\D/g, ""), 10) || 0;
      return Response.json({ build, url: j.html_url });
    }

    if (url.pathname === "/download") {
      const build = parseInt(url.searchParams.get("build") || "", 10);
      const alvo = build > 0
        ? "https://github.com/" + REPO + "/releases/download/build-" + build + "/UMBRA-Client.jar"
        : "https://github.com/" + REPO + "/releases/latest/download/UMBRA-Client.jar";
      const r = await fetch(alvo, { headers: { "User-Agent": "umbra-online" }, redirect: "follow" });
      if (!r.ok) return new Response("download falhou: " + r.status, { status: 502 });
      return new Response(r.body, {
        headers: {
          "Content-Type": "application/java-archive",
          "Content-Disposition": "attachment; filename=UMBRA-Client.jar",
        },
      });
    }

    return new Response("UMBRA online - ok");
  },
};
