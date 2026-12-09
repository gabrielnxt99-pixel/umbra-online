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

  // { online: ["Nome1", ...], capes: { "Nome1": "eclipse", ... } }
  estado(excluir) {
    const online = new Set();
    const capes = {};
    const cosm = {};
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.nome) continue;
      online.add(a.nome);
      if (a.capa) capes[a.nome] = a.capa;
      if (a.cosm && Object.keys(a.cosm).length) cosm[a.nome] = a.cosm;
    }
    return { online: [...online].sort(), capes, cosm };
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
    } else if (dados.type === "list") {
      ws.send(JSON.stringify({ type: "online", ...this.estado() }));
    }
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
  async fetch(request, env) {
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
