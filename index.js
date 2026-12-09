import { DurableObject } from "cloudflare:workers";

const NOME_VALIDO = /^[A-Za-z0-9_]{3,16}$/;

// Uma única "sala" global: guarda as conexões de todos os jogadores do UMBRA.
// Usa a API de hibernação: quando ninguém fala nada, o objeto dorme e não gasta CPU.
export class Lobby extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/online") {
      return Response.json({ online: this.listaOnline() });
    }

    const nome = url.searchParams.get("name") || "";
    if (!NOME_VALIDO.test(nome)) {
      return new Response("nome invalido", { status: 400 });
    }

    const [cliente, servidor] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(servidor);
    servidor.serializeAttachment({ nome });

    this.enviarParaTodos({ type: "join", name: nome, online: this.listaOnline() });
    return new Response(null, { status: 101, webSocket: cliente });
  }

  listaOnline(excluir) {
    const nomes = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== excluir)
      .map((ws) => ws.deserializeAttachment()?.nome)
      .filter(Boolean);
    return [...new Set(nomes)].sort();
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
    const { nome } = ws.deserializeAttachment() || {};

    if (dados.type === "chat") {
      const texto = String(dados.text || "").trim().slice(0, 200);
      if (!texto) return;
      this.enviarParaTodos({ type: "chat", name: nome, text: texto, ts: Date.now() });
    } else if (dados.type === "list") {
      ws.send(JSON.stringify({ type: "online", online: this.listaOnline() }));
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
    this.enviarParaTodos({ type: "leave", name: nome, online: this.listaOnline(ws) }, ws);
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
