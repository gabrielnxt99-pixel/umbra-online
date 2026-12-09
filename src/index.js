import { DurableObject } from "cloudflare:workers";

const NOME_VALIDO = /^[A-Za-z0-9_]{3,16}$/;
const CAPA_VALIDA = /^[A-Za-z0-9_:.\-]{0,64}$/;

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
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.nome) continue;
      online.add(a.nome);
      if (a.capa) capes[a.nome] = a.capa;
    }
    return { online: [...online].sort(), capes };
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

    return new Response("UMBRA online - ok");
  },
};
