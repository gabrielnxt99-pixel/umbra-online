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

// servidor de Minecraft em que a pessoa esta (so o endereco, ex.: mc.exemplo.com).
// "singleplayer" = mundo proprio, "" = no menu.
const SERVIDOR_VALIDO = /^[a-z0-9][a-z0-9.\-]{0,79}(:[0-9]{1,5})?$/;
function limparServidor(s) {
  s = String(s || "").trim().toLowerCase();
  if (s === "singleplayer") return s;
  return SERVIDOR_VALIDO.test(s) ? s : "";
}

function limparCapa(c) {
  c = String(c || "");
  return CAPA_VALIDA.test(c) ? c : "";
}

// ---------- admin e banimento ----------
// A chave de admin fica so no secret ADMIN_KEY do Worker (wrangler secret put ADMIN_KEY).
// O client manda a chave no cabecalho X-Umbra-Key; nick nunca da permissao.
const IID_VALIDO = /^[0-9a-fA-F-]{36}$/;
const TENTATIVAS_MAX = 5;          // chaves erradas por IP...
const TENTATIVAS_JANELA = 60000;   // ...a cada 1 minuto
const ULTIMAS_MAX = 2000;          // "ultimas conexoes conhecidas" (nick -> ultimo ID e IP)
const FECHA_BANIDO = 4003, FECHA_KICK = 4001;

function limparIid(i) {
  i = String(i || "");
  return IID_VALIDO.test(i) ? i.toLowerCase() : "";
}

// Compara em tempo constante: tira o SHA-256 das duas (mesmo tamanho) e usa timingSafeEqual
async function chaveConfere(dada, certa) {
  if (!dada || !certa) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(dada)),
    crypto.subtle.digest("SHA-256", enc.encode(certa)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// motivo curto e sem quebra de linha (o motivo tambem vai no fechamento, que aceita no maximo 123 bytes)
function limparMotivo(m) {
  m = String(m || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
  return m || "sem motivo";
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
    const iid = limparIid(url.searchParams.get("iid"));
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const agora = Date.now();

    // chave de admin (opcional): se estiver errada, a conexao segue como usuario comum
    const chave = request.headers.get("X-Umbra-Key") || "";
    let admin = false, chaveInvalida = false;
    if (chave) {
      if (await this.tentativasEsgotadas(ip, agora)) {
        chaveInvalida = true; // chutou demais: nem confere
      } else if (await chaveConfere(chave, this.env.ADMIN_KEY)) {
        admin = true;
      } else {
        chaveInvalida = true;
        await this.contarTentativa(ip, agora);
      }
    }

    const [cliente, servidor] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(servidor);

    // banido pelo nick, pelo ID de instalacao ou pelo IP: recusa com o motivo
    const ban = admin ? null : await this.banDe(nome, iid, ip);
    if (ban) {
      servidor.serializeAttachment({ fora: true });
      try { servidor.send(JSON.stringify({ type: "banned", reason: ban.motivo })); } catch {}
      try { servidor.close(FECHA_BANIDO, "banido: " + ban.motivo); } catch {}
      return new Response(null, { status: 101, webSocket: cliente });
    }

    servidor.serializeAttachment({ nome, capa, iid, ip, admin });
    await this.lembrar(nome, iid, ip, agora);
    if (admin) servidor.send(JSON.stringify({ type: "admin_ok" }));
    else if (chaveInvalida) servidor.send(JSON.stringify({ type: "admin_invalido" }));

    this.enviarParaTodos({ type: "join", name: nome, ...this.estado() });
    await this.talvezLimpar(agora);
    return new Response(null, { status: 101, webSocket: cliente });
  }

  // ---------- tentativas de chave errada por IP ----------
  async tentativasEsgotadas(ip, agora) {
    const t = await this.ctx.storage.get("tent:" + ip);
    return !!t && agora - t.t0 < TENTATIVAS_JANELA && t.n >= TENTATIVAS_MAX;
  }

  async contarTentativa(ip, agora) {
    const k = "tent:" + ip;
    let t = await this.ctx.storage.get(k);
    if (!t || agora - t.t0 >= TENTATIVAS_JANELA) t = { n: 0, t0: agora };
    t.n++;
    await this.ctx.storage.put(k, t);
  }

  // ---------- lista de banidos (fica no armazenamento do Durable Object: nao some quando o Worker reinicia) ----------
  // [{ nick: "minusculo", iid: "...", ip: "...", motivo: "...", t: 123 }]
  async bans() {
    return (await this.ctx.storage.get("bans")) || [];
  }

  async banDe(nome, iid, ip) {
    const n = nome.toLowerCase();
    for (const b of await this.bans()) {
      if (b.nick === n || (iid && b.iid === iid) || (ip && b.ip === ip)) return b;
    }
    return null;
  }

  // ultima conexao conhecida de cada nick (para banir ID e IP mesmo com o nick offline)
  async lembrar(nome, iid, ip, agora) {
    const k = "ult:" + nome.toLowerCase();
    const antes = await this.ctx.storage.get(k);
    if (antes && antes.iid === iid && antes.ip === ip && agora - antes.t < 86400000) return;
    await this.ctx.storage.put(k, { iid, ip, t: agora });
  }

  // conexoes abertas (que ainda nao estao saindo) desse nick
  conexoesDe(nick) {
    const n = nick.toLowerCase();
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.fora && a.nome && a.nome.toLowerCase() === n) out.push([ws, a]);
    }
    return out;
  }

  // tira a conexao da sala: avisa o motivo e fecha (o "leave" sai no webSocketClose)
  derrubar(ws, a, tipo, motivo, codigo) {
    a.fora = true;
    ws.serializeAttachment(a);
    try { ws.send(JSON.stringify({ type: tipo, reason: motivo })); } catch {}
    try { ws.close(codigo, (tipo === "banned" ? "banido: " : "kick: ") + motivo); } catch {}
  }

  // ---------- comandos de admin: toda a checagem de permissao acontece aqui ----------
  async comandoAdmin(ws, a, dados) {
    const responder = (ok, text) => {
      try { ws.send(JSON.stringify({ type: "admin_resp", cmd: String(dados.cmd || ""), ok, text })); } catch {}
    };
    if (!a.admin) return responder(false, "Sem permissão.");

    const cmd = String(dados.cmd || "");
    const alvo = String(dados.nick || "").trim();
    const motivo = limparMotivo(dados.reason);

    if (cmd === "ban") {
      if (!NOME_VALIDO.test(alvo)) return responder(false, "Nick inválido: " + alvo);
      const n = alvo.toLowerCase();
      const online = this.conexoesDe(alvo);
      if (online.some(([, x]) => x.admin)) return responder(false, "Não dá para banir um admin.");
      let iid = "", ip = "";
      if (online.length) {
        iid = online[0][1].iid || "";
        ip = online[0][1].ip || "";
      } else {
        const ult = await this.ctx.storage.get("ult:" + n);
        if (ult) { iid = ult.iid || ""; ip = ult.ip || ""; }
      }
      const lista = (await this.bans()).filter((b) => b.nick !== n);
      lista.push({ nick: n, iid, ip, motivo, t: Date.now() });
      await this.ctx.storage.put("bans", lista);

      // derruba quem bate com o ban (o nick e, se tiver, o mesmo ID ou IP), menos admins
      let derrubados = 0;
      for (const w of this.ctx.getWebSockets()) {
        const x = w.deserializeAttachment();
        if (!x || x.fora || !x.nome || x.admin) continue;
        if (x.nome.toLowerCase() === n || (iid && x.iid === iid) || (ip && x.ip === ip)) {
          this.derrubar(w, x, "banned", motivo, FECHA_BANIDO);
          derrubados++;
        }
      }
      const pegou = ["nick"].concat(iid ? ["ID"] : [], ip ? ["IP"] : []).join(" + ");
      return responder(true, alvo + " foi banido (" + pegou + "). Motivo: " + motivo
        + (derrubados ? ". Conexões derrubadas: " + derrubados : ". Estava offline") + ".");
    }

    if (cmd === "unban") {
      if (!alvo) return responder(false, "Use: /ub unban <nick>");
      const n = alvo.toLowerCase();
      const lista = await this.bans();
      const resto = lista.filter((b) => b.nick !== n);
      if (resto.length === lista.length) return responder(false, alvo + " não está banido.");
      await this.ctx.storage.put("bans", resto);
      return responder(true, alvo + " foi desbanido.");
    }

    if (cmd === "kick") {
      if (!alvo) return responder(false, "Use: /ub kick <nick> [motivo]");
      const online = this.conexoesDe(alvo);
      if (!online.length) return responder(false, "Nick não encontrado online: " + alvo);
      if (online.some(([, x]) => x.admin)) return responder(false, "Não dá para kickar um admin.");
      for (const [w, x] of online) this.derrubar(w, x, "kicked", motivo, FECHA_KICK);
      return responder(true, alvo + " foi kickado. Motivo: " + motivo + ".");
    }

    if (cmd === "bans") {
      const lista = await this.bans();
      if (!lista.length) return responder(true, "Nenhum jogador banido.");
      return responder(true, "Banidos (" + lista.length + "): " + lista.map((b) => b.nick + " (" + b.motivo + ")").join(", "));
    }

    if (cmd === "anunciar") {
      const texto = String(dados.text || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
      if (!texto) return responder(false, "Use: /ub anunciar <texto>");
      this.enviarParaTodos({ type: "anuncio", name: a.nome, text: texto, ts: Date.now() });
      return responder(true, "Anúncio enviado para " + this.estado().online.length + " jogador(es).");
    }

    return responder(false, "Comando desconhecido: " + cmd);
  }

  // { online: ["Nome1", ...], capes: { "Nome1": "eclipse", ... }, skins: { "Nome1": { h: "hash", s: true } } }
  estado(excluir) {
    const online = new Set();
    const capes = {};
    const cosm = {};
    const skins = {};
    const servers = {};
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.nome || a.fora) continue;
      online.add(a.nome);
      if (a.capa) capes[a.nome] = a.capa;
      if (a.cosm && Object.keys(a.cosm).length) cosm[a.nome] = a.cosm;
      if (a.skin && a.skin.h) skins[a.nome] = { h: a.skin.h, s: !!a.skin.s };
      if (typeof a.sv === "string") servers[a.nome] = a.sv;
    }
    return { online: [...online].sort(), capes, cosm, skins, servers };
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
    if (a.fora || !a.nome) return; // banido ou kickado: nao aceita mais nada dessa conexao

    if (dados.type === "admin") {
      await this.comandoAdmin(ws, a, dados);
    } else if (dados.type === "chat") {
      const texto = String(dados.text || "").trim().slice(0, 200);
      if (!texto) return;
      this.enviarParaTodos({ type: "chat", name: a.nome, text: texto, ts: Date.now() });
    } else if (dados.type === "cape") {
      a.capa = limparCapa(dados.cape);
      ws.serializeAttachment(a);
      this.enviarParaTodos({ type: "capes", ...this.estado() });
    } else if (dados.type === "server") {
      const sv = limparServidor(dados.server);
      if (a.sv === sv) return;
      a.sv = sv;
      ws.serializeAttachment(a);
      this.enviarParaTodos({ type: "servers", ...this.estado() });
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

    // tentativas de chave errada vencidas
    const tent = await this.ctx.storage.list({ prefix: "tent:" });
    const vencidas = [...tent].filter(([, v]) => !v || agora - v.t0 >= TENTATIVAS_JANELA).map(([k]) => k);
    for (let i = 0; i < vencidas.length; i += 128) await this.ctx.storage.delete(vencidas.slice(i, i + 128));

    // ultimas conexoes: guarda no maximo ULTIMAS_MAX (apaga as mais antigas)
    const ult = [...(await this.ctx.storage.list({ prefix: "ult:" }))];
    if (ult.length > ULTIMAS_MAX) {
      ult.sort((x, y) => ((x[1] && x[1].t) || 0) - ((y[1] && y[1].t) || 0));
      const sobra = ult.slice(0, ult.length - ULTIMAS_MAX).map(([k]) => k);
      for (let i = 0; i < sobra.length; i += 128) await this.ctx.storage.delete(sobra.slice(i, i + 128));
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
    if (!nome) return; // conexao recusada (banido): ninguem precisa saber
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
