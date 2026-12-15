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

// ---------- conquistas e niveis ----------
// raridade -> XP ganho ao desbloquear
const XP_RAR = { comum: 20, incomum: 40, rara: 100, epica: 200, lendaria: 400 };
// id -> [raridade, contador, meta]. Sem contador = medalha de evento (o client avisa) ou dada pelo servidor.
const MEDALHAS = {
  primeiros_passos: ["comum"], viciado: ["incomum", "tempo", 36000], veterano: ["rara", "tempo", 180000],
  morador: ["epica", "tempo", 720000], eterno: ["lendaria", "tempo", 3600000], fiel: ["incomum", "dias", 7],
  inabalavel: ["epica", "dias", 30], coruja: ["rara"], maratona: ["rara"],
  primeiro_sangue: ["comum", "kills", 1], cacador: ["incomum", "kills", 100], matador: ["rara", "kills", 500],
  ceifador: ["epica", "kills", 2500], deus_guerra: ["lendaria", "kills", 10000], imparavel: ["rara"], massacre: ["epica"],
  combo_rei: ["rara"], combo_lendario: ["epica"], por_um_fio: ["rara"], vinganca: ["incomum"], intocavel: ["epica"],
  duplo: ["rara"], triplo: ["epica"],
  banquete_dourado: ["incomum", "macas", 100], perola_certeira: ["rara", "perolas", 500], alquimista: ["rara", "pocoes", 200],
  quebra_tudo: ["epica", "blocos", 10000],
  amigavel: ["comum"], popular: ["incomum"], influente: ["rara"], esquadrao: ["rara"], exercito: ["epica"],
  voz_umbra: ["incomum", "msgs", 500], recrutador: ["rara"],
  estiloso: ["comum"], colecionador: ["incomum", "texturas", 10], curador: ["rara", "texturas", 50],
  conjunto_completo: ["rara"], fotografo: ["incomum", "prints", 50], paparazzi: ["rara", "prints", 500],
  mascote: ["incomum"], fashion: ["rara"], engenheiro: ["incomum"],
  nivel_10: ["incomum", "nivel", 10], nivel_25: ["rara", "nivel", 25], nivel_50: ["epica", "nivel", 50], nivel_100: ["lendaria", "nivel", 100],
  fundador: ["lendaria"], staff: ["lendaria"], testador: ["epica"], aniversario: ["rara"], secreta: ["epica"],
};
// medalhas que o client pode avisar que conseguiu (as outras o servidor calcula ou da)
const EVENTOS = new Set(["coruja", "maratona", "imparavel", "massacre", "combo_rei", "combo_lendario", "por_um_fio", "vinganca",
  "intocavel", "duplo", "triplo", "amigavel", "popular", "influente", "esquadrao", "exercito", "recrutador", "estiloso",
  "conjunto_completo", "mascote", "fashion", "secreta"]);

// limites por segundo desde o ultimo envio (contra numeros inventados)
const LIMITE_POR_SEG = { tempo: 1.05, kills: 1, macas: 1, perolas: 2, pocoes: 2, blocos: 20, prints: 1 };
const FUNDADOR_ATE = Date.UTC(2027, 1, 1, 3, 0, 0); // ate 31/01/2027 23:59 (horario de Brasilia)
const ANIVERSARIO = "12-09"; // 09/12: dia em que o UMBRA nasceu
const ORDEM_RAR = { comum: 0, incomum: 1, rara: 2, epica: 3, lendaria: 4 };

function diaBR(t) {
  return new Date(t - 3 * 3600000).toISOString().slice(0, 10);
}
function xpDe(st) {
  let xp = Math.floor((st.c.tempo || 0) / 60) * 2;
  for (const id of Object.keys(st.m)) if (MEDALHAS[id]) xp += XP_RAR[MEDALHAS[id][0]];
  return xp;
}
function nivelDe(xp) {
  return Math.min(100, Math.floor(Math.sqrt(xp / 10)));
}
function topMedalhas(st) {
  // vitrine escolhida pelo jogador (ate 3 que ele tem); sem vitrine, as 3 mais raras
  const vit = (st.vit || []).filter((id) => st.m[id] && MEDALHAS[id]).slice(0, 3);
  if (vit.length) return vit;
  return Object.keys(st.m).filter((id) => MEDALHAS[id])
    .sort((a, b) => (ORDEM_RAR[MEDALHAS[b][0]] - ORDEM_RAR[MEDALHAS[a][0]]) || (st.m[b] - st.m[a])).slice(0, 3);
}

// ---------- configs compartilhadas (.config) ----------
const CFG_MAX = 64 * 1024;
const CFG_DIAS = 30;
const CFG_LETRAS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CFG_CODIGO = /^[A-Z2-9]{6}$/;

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

    const novo = !(await this.ctx.storage.get("ult:" + nome.toLowerCase())) && !(await this.ctx.storage.get("st:" + nome.toLowerCase()));
    const att = { nome, capa, iid, ip, admin, tSt: agora };
    servidor.serializeAttachment(att);
    await this.lembrar(nome, iid, ip, agora);
    // conquistas: dias seguidos, Fundador, Staff, Aniversario
    try {
      const st = await this.stats(nome);
      const hoje = diaBR(agora), ontem = diaBR(agora - 86400000);
      if (st.dia !== hoje) {
        st.c.dias = st.dia === ontem ? (st.c.dias || 0) + 1 : 1;
        st.dia = hoje;
      }
      const extra = ["primeiros_passos"];
      if (agora < FUNDADOR_ATE) extra.push("fundador");
      if (admin) extra.push("staff");
      if (hoje.slice(5) === ANIVERSARIO) extra.push("aniversario");
      const novas = this.recalcular(st, extra, agora);
      await this.salvarStats(nome, st, servidor, att);
      this.enviarStats(servidor, st, novas, nome);
    } catch (e) {}
    if (admin) servidor.send(JSON.stringify({ type: "admin_ok" }));
    else if (chaveInvalida) servidor.send(JSON.stringify({ type: "admin_invalido" }));

    this.enviarParaTodos({ type: "join", name: nome, novo, ...this.estado() });
    await this.talvezLimpar(agora);
    return new Response(null, { status: 101, webSocket: cliente });
  }

  // ---------- conquistas ----------
  async stats(nome) {
    const st = (await this.ctx.storage.get("st:" + nome.toLowerCase())) || {};
    st.c = st.c || {}; st.m = st.m || {}; st.tex = st.tex || [];
    return st;
  }

  async salvarStats(nome, st, ws, a) {
    await this.ctx.storage.put("st:" + nome.toLowerCase(), st);
    if (ws && a) {
      const xp = xpDe(st);
      a.lv = nivelDe(xp);
      a.top = topMedalhas(st);
      ws.serializeAttachment(a);
    }
  }

  /** calcula medalhas de contador e nivel; extra = ids que o servidor da agora. Devolve as novas. */
  recalcular(st, extra, agora) {
    const novas = [];
    const dar = (id) => { if (MEDALHAS[id] && !st.m[id]) { st.m[id] = agora; novas.push(id); } };
    for (const id of extra || []) dar(id);
    st.c.texturas = st.tex.length;
    for (let volta = 0; volta < 2; volta++) { // 2 voltas: medalha da XP que pode subir de nivel
      const nivel = nivelDe(xpDe(st));
      for (const [id, [, cont, meta]] of Object.entries(MEDALHAS)) {
        if (!cont) continue;
        const v = cont === "nivel" ? nivel : (st.c[cont] || 0);
        if (v >= meta) dar(id);
      }
    }
    return novas;
  }

  enviarStats(ws, st, novas, nome) {
    const xp = xpDe(st), lv = nivelDe(xp);
    const ini = 10 * lv * lv, fim = 10 * (lv + 1) * (lv + 1);
    try { ws.send(JSON.stringify({ type: "stats", c: st.c, m: st.m, xp, lv, xpNivel: ini, xpProximo: fim, vit: st.vit || [], novas: novas || [] })); } catch {}
    for (const id of novas || []) {
      const rar = MEDALHAS[id][0];
      if (rar === "epica" || rar === "lendaria") this.enviarParaTodos({ type: "conquista", name: nome, id, rar });
    }
  }

  async receberStats(ws, a, dados) {
    const agora = Date.now();
    const st = await this.stats(a.nome);
    const seg = Math.max(0, (agora - (a.tSt || agora)) / 1000) + 5;
    a.tSt = agora;
    const d = dados.d && typeof dados.d === "object" ? dados.d : {};
    for (const [k, lim] of Object.entries(LIMITE_POR_SEG)) {
      let v = Math.floor(Number(d[k]) || 0);
      if (v <= 0) continue;
      v = Math.min(v, Math.ceil(seg * lim));
      st.c[k] = (st.c[k] || 0) + v;
    }
    if (Array.isArray(dados.tex)) {
      const set = new Set(st.tex);
      for (const t of dados.tex.slice(0, 50)) {
        const id = String(t || "").slice(0, 40);
        if (/^[a-z0-9_]+:[a-z0-9_]+$/.test(id)) set.add(id);
        if (set.size >= 300) break;
      }
      st.tex = [...set];
    }
    const extra = [];
    if (Array.isArray(dados.ev)) for (const id of dados.ev.slice(0, 20)) if (EVENTOS.has(id)) extra.push(id);
    const novas = this.recalcular(st, extra, agora);
    await this.salvarStats(a.nome, st, ws, a);
    this.enviarStats(ws, st, novas, a.nome);
    if (novas.length) this.enviarParaTodos({ type: "perfis", ...this.estado() });
  }

  // ---------- .config ----------
  async guardarConfig(ws, a, dados) {
    const data = String(dados.data || "");
    if (!data || data.length > CFG_MAX) {
      try { ws.send(JSON.stringify({ type: "cfg_erro", text: "Config vazia ou grande demais." })); } catch {}
      return;
    }
    a.cfgs = (a.cfgs || 0) + 1;
    if (a.cfgs > 10) {
      try { ws.send(JSON.stringify({ type: "cfg_erro", text: "Muitas configs nesta conexao, espere um pouco." })); } catch {}
      return;
    }
    ws.serializeAttachment(a);
    let code = "";
    for (let tent = 0; tent < 8; tent++) {
      const b = new Uint8Array(6); crypto.getRandomValues(b);
      code = [...b].map((x) => CFG_LETRAS[x % CFG_LETRAS.length]).join("");
      if (!(await this.ctx.storage.get("cfg:" + code))) break;
    }
    const agora = Date.now();
    await this.ctx.storage.put("cfg:" + code, { data, nome: a.nome, t: agora });
    try { ws.send(JSON.stringify({ type: "cfg_code", code })); } catch {}
    const st = await this.stats(a.nome);
    const novas = this.recalcular(st, ["engenheiro"], agora);
    if (novas.length) { await this.salvarStats(a.nome, st, ws, a); this.enviarStats(ws, st, novas, a.nome); }
  }

  async lerConfig(ws, dados) {
    const code = String(dados.code || "").trim().toUpperCase();
    const c = CFG_CODIGO.test(code) ? await this.ctx.storage.get("cfg:" + code) : null;
    try {
      if (!c) ws.send(JSON.stringify({ type: "cfg_erro", text: "Codigo " + code + " nao encontrado (vale 30 dias)." }));
      else ws.send(JSON.stringify({ type: "cfg_data", code, nome: c.nome, data: c.data }));
    } catch {}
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

    if (cmd === "medalha" || cmd === "tirarmedalha") {
      const id = String(dados.id || dados.text || "").trim().toLowerCase();
      if (!NOME_VALIDO.test(alvo) || !MEDALHAS[id]) return responder(false, "Use: /ub " + cmd + " <nick> <medalha>. Ex.: testador, staff, secreta");
      const st = await this.stats(alvo);
      if (cmd === "medalha") {
        if (st.m[id]) return responder(false, alvo + " ja tem a medalha " + id + ".");
        const novas = this.recalcular(st, [id], Date.now());
        const online = this.conexoesDe(alvo);
        await this.salvarStats(alvo, st, online.length ? online[0][0] : null, online.length ? online[0][1] : null);
        for (const [w] of online) this.enviarStats(w, st, novas, alvo);
        return responder(true, "Medalha " + id + " dada para " + alvo + ".");
      }
      if (!st.m[id]) return responder(false, alvo + " nao tem a medalha " + id + ".");
      delete st.m[id];
      const online = this.conexoesDe(alvo);
      await this.salvarStats(alvo, st, online.length ? online[0][0] : null, online.length ? online[0][1] : null);
      for (const [w] of online) this.enviarStats(w, st, [], alvo);
      return responder(true, "Medalha " + id + " tirada de " + alvo + ".");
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
    const perfis = {};
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.nome || a.fora) continue;
      online.add(a.nome);
      if (a.capa) capes[a.nome] = a.capa;
      if (a.cosm && Object.keys(a.cosm).length) cosm[a.nome] = a.cosm;
      if (a.skin && a.skin.h) skins[a.nome] = { h: a.skin.h, s: !!a.skin.s };
      if (typeof a.sv === "string") servers[a.nome] = a.sv;
      if (typeof a.lv === "number") perfis[a.nome] = { lv: a.lv, top: a.top || [] };
    }
    return { online: [...online].sort(), capes, cosm, skins, servers, perfis };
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
      const st = await this.stats(a.nome);
      st.c.msgs = (st.c.msgs || 0) + 1;
      const novas = this.recalcular(st, [], Date.now());
      await this.salvarStats(a.nome, st, ws, a);
      if (novas.length) this.enviarStats(ws, st, novas, a.nome);
    } else if (dados.type === "stats") {
      await this.receberStats(ws, a, dados);
    } else if (dados.type === "vitrine") {
      const st = await this.stats(a.nome);
      const ids = Array.isArray(dados.ids) ? dados.ids.map((x) => String(x || "")) : [];
      st.vit = [...new Set(ids)].filter((id) => MEDALHAS[id] && st.m[id]).slice(0, 3);
      await this.salvarStats(a.nome, st, ws, a);
      this.enviarStats(ws, st, [], a.nome);
      this.enviarParaTodos({ type: "perfis", ...this.estado() });
    } else if (dados.type === "stats_get") {
      this.enviarStats(ws, await this.stats(a.nome), [], a.nome);
    } else if (dados.type === "cfg_put") {
      await this.guardarConfig(ws, a, dados);
    } else if (dados.type === "cfg_get") {
      await this.lerConfig(ws, dados);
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
    const cfgs = await this.ctx.storage.list({ prefix: "cfg:" });
    const cfgVelhas = [...cfgs].filter(([, v]) => !v || agora - (v.t || 0) > CFG_DIAS * 86400000).map(([k]) => k);
    for (let i = 0; i < cfgVelhas.length; i += 128) await this.ctx.storage.delete(cfgVelhas.slice(i, i + 128));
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
