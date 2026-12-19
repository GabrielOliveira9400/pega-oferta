/**
 * Servico local de WhatsApp do pega-oferta (Baileys por QR Code) - v3.0 Multi-Instancia
 *
 * - Suporta multiplas contas/numeros de WhatsApp simultaneos ("principal" em dados/whatsapp/.sessao/, extras em .sessao-<id>/)
 * - Cache de grupos em memoria por instancia (TTL 5 min + pre-aquecimento ao conectar) -> abertura instantanea!
 * - Persiste grupos espelhados em .espelho.json e registro de instancias em .instancias.json
 * - GET  /status           -> estado da principal + lista completa de instancias
 * - GET  /grupos           -> lista grupos em cache (?instancia=principal|todas|<id>&forcar=1)
 * - GET  /convite?jid=...  -> gera/le link de convite do grupo (se admin)
 * - POST /conectar         -> conecta instancia existente ou cria nova ({ nova: true, nome })
 * - POST /desconectar      -> encerra sessao de uma instancia ({ instancia })
 * - POST /espelho          -> salva lista de grupos espelhados
 * - POST /enviar           -> envia texto (ou foto + legenda) pela instancia escolhida
 */
import http from "node:http";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
  S_WHATSAPP_NET,
  useMultiFileAuthState,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const HOST = process.env.WHATSAPP_HOST || "127.0.0.1";
const PORT = Number(process.env.WHATSAPP_PORT) || 4320;
const APP_URL = (process.env.APP_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const PASTA_WA = pastaWhatsapp();
const ESPELHO_FILE = path.join(PASTA_WA, ".espelho.json");
const INSTANCIAS_FILE = path.join(PASTA_WA, ".instancias.json");

/**
 * Sessoes do WhatsApp, grupos espelhados e instancias ficam em dados/whatsapp (respeita PEGA_DADOS_DIR),
 * junto do banco: entram no backup da pasta dados e no volume do Docker. Quem tinha tudo em
 * servicos/whatsapp tem os arquivos movidos na primeira vez (sem precisar ler o QR de novo).
 * A pasta e so do dono da maquina (0700): as credenciais do WhatsApp ficam ali.
 */
function pastaWhatsapp(): string {
  const destino = path.join(dirDados(), "whatsapp");
  const jaExistia = fsSync.existsSync(destino);
  fsSync.mkdirSync(destino, { recursive: true, mode: 0o700 });
  try {
    if (process.platform !== "win32") fsSync.chmodSync(destino, 0o700);
  } catch {
    /* sem permissao para mudar: segue */
  }
  if (jaExistia) return destino;
  const antiga = process.cwd();
  let nomes: string[] = [];
  try {
    nomes = fsSync
      .readdirSync(antiga)
      .filter((n) => n === ".sessao" || n.startsWith(".sessao-") || n === ".espelho.json" || n === ".instancias.json");
  } catch {
    /* pasta antiga ilegivel: comeca do zero */
  }
  for (const nome of nomes) {
    try {
      fsSync.renameSync(path.join(antiga, nome), path.join(destino, nome));
    } catch {
      // Outro disco (rename nao atravessa): copia e so depois apaga o original
      try {
        fsSync.cpSync(path.join(antiga, nome), path.join(destino, nome), { recursive: true });
        fsSync.rmSync(path.join(antiga, nome), { recursive: true, force: true });
      } catch (err) {
        console.error(`[pega-oferta/whatsapp] nao consegui mover ${nome} para ${destino}:`, err);
      }
    }
  }
  if (nomes.length) console.log(`[pega-oferta/whatsapp] sessoes movidas para ${destino}`);
  return destino;
}
const CACHE_GRUPOS_TTL_MS = 5 * 60_000;

/**
 * Segredo compartilhado com o painel (dados/segredo-interno na raiz do projeto).
 * Autentica os pedidos que chegam aqui e as chamadas que este servico faz ao painel.
 */
function dirDados(): string {
  const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const dir = process.env.PEGA_DADOS_DIR || path.join(raiz, "dados");
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}

function lerSegredoInterno(): string {
  const doEnv = (process.env.PEGA_SEGREDO_INTERNO || "").trim();
  if (doEnv) return doEnv;
  const dir = dirDados();
  const arquivo = path.join(dir, "segredo-interno");
  for (let i = 0; i < 5; i++) {
    try {
      const lido = fsSync.readFileSync(arquivo, "utf8").trim();
      if (lido) return lido;
    } catch {
      /* ainda nao existe */
    }
    const novo = crypto.randomBytes(32).toString("hex");
    const tmp = `${arquivo}.${process.pid}.${Date.now()}.tmp`;
    try {
      fsSync.writeFileSync(tmp, novo, { mode: 0o600 });
      fsSync.linkSync(tmp, arquivo);
      return novo;
    } catch {
      /* outro processo criou antes */
    } finally {
      try {
        fsSync.unlinkSync(tmp);
      } catch {
        /* ja removido */
      }
    }
  }
  throw new Error(`Nao foi possivel criar ${arquivo}`);
}
const SEGREDO_INTERNO = lerSegredoInterno();
// Token exigido de quem chama este servico: WHATSAPP_TOKEN, ou o segredo interno (padrao).
const TOKEN = (process.env.WHATSAPP_TOKEN || "").trim() || SEGREDO_INTERNO;
const CABECALHOS_PAINEL = { "Content-Type": "application/json", "x-pega-segredo": SEGREDO_INTERNO };

function tokenConfere(recebido: string | string[] | undefined): boolean {
  if (typeof recebido !== "string" || !recebido) return false;
  const a = crypto.createHash("sha256").update(recebido).digest();
  const b = crypto.createHash("sha256").update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

type Estado = "desconectado" | "aguardando_qr" | "reconectando" | "conectado";

interface GrupoInfo {
  jid: string;
  nome: string;
  participantes: number;
  espelhando: boolean;
  souAdmin: boolean;
  instancia: string;
  instancia_nome: string;
  numero: string | null;
}

interface InstanciaWa {
  id: string;
  nome: string;
  sessaoDir: string;
  sock: WASocket | null;
  estado: Estado;
  qrDataUrl: string | null;
  numero: string | null;
  iniciando: boolean;
  gruposCache: GrupoInfo[];
  gruposCacheEm: number;
  buscandoGrupos: Promise<GrupoInfo[]> | null;
  /** Quedas seguidas sem reabrir: define a espera da proxima tentativa. */
  tentativas: number;
  /** Quedas seguidas por sessao ruim (so apaga a sessao se insistir). */
  sessaoRuim: number;
  reconexao: ReturnType<typeof setTimeout> | null;
  vigia: ReturnType<typeof setInterval> | null;
  /** Motivo da ultima queda, para a tela e o log. */
  ultimaQueda: string;
  /** "Saiu pelo celular" seguidos: so apaga a sessao se repetir (o 401 as vezes e passageiro). */
  saidas: number;
  /** Desde quando esta tentando reconectar (0 = conectado ou parado). */
  reconectandoDesde: number;
}

interface MsgCache {
  id: string;
  jid: string;
  texto: string;
  timestampMs: number;
}

const logger = pino({ level: "silent" });
const instancias = new Map<string, InstanciaWa>();
const enviadosIds = new Set<string>();
const processadosIds = new Set<string>();
const nomesGrupos = new Map<string, string>();
const historicoGrupos = new Map<string, MsgCache[]>();
const LIMITE_IDS = 20_000;

/** Guarda o id e esquece os mais antigos (Set mantem a ordem de insercao). */
function lembrarId(conjunto: Set<string>, id: string) {
  conjunto.add(id);
  if (conjunto.size > LIMITE_IDS) {
    for (const antigo of conjunto) {
      conjunto.delete(antigo);
      if (conjunto.size <= LIMITE_IDS * 0.8) break;
    }
  }
}

function dirDaInstancia(id: string): string {
  return id === "principal"
    ? path.join(PASTA_WA, ".sessao")
    : path.join(PASTA_WA, `.sessao-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`);
}

function criarRegistroInstancia(id: string, nome?: string): InstanciaWa {
  const existente = instancias.get(id);
  if (existente) {
    if (nome?.trim()) existente.nome = nome.trim();
    return existente;
  }
  const inst: InstanciaWa = {
    id,
    nome: nome?.trim() || (id === "principal" ? "WhatsApp Principal" : `WhatsApp ${instancias.size + 1}`),
    sessaoDir: dirDaInstancia(id),
    sock: null,
    estado: "desconectado",
    qrDataUrl: null,
    numero: null,
    iniciando: false,
    gruposCache: [],
    gruposCacheEm: 0,
    buscandoGrupos: null,
    tentativas: 0,
    sessaoRuim: 0,
    reconexao: null,
    vigia: null,
    ultimaQueda: "",
    saidas: 0,
    reconectandoDesde: 0,
  };
  instancias.set(id, inst);
  return inst;
}

function carregarInstanciasSalvas() {
  criarRegistroInstancia("principal", "WhatsApp Principal");
  try {
    if (fsSync.existsSync(INSTANCIAS_FILE)) {
      const parsed = JSON.parse(fsSync.readFileSync(INSTANCIAS_FILE, "utf8")) as Array<{
        id: string;
        nome: string;
      }>;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item?.id) criarRegistroInstancia(item.id, item.nome);
        }
      }
    }
  } catch {
    /* ignora arquivo corrompido */
  }
}

async function salvarInstancias() {
  const lista = Array.from(instancias.values()).map((i) => ({ id: i.id, nome: i.nome }));
  await fs.writeFile(INSTANCIAS_FILE, JSON.stringify(lista, null, 2), "utf8");
}

function guardarNoHistorico(item: MsgCache) {
  const lista = historicoGrupos.get(item.jid) || [];
  if (lista.some((x) => x.id === item.id)) return;
  lista.push(item);
  if (lista.length > 200) lista.splice(0, lista.length - 200);
  historicoGrupos.set(item.jid, lista);
}

function extrairTextoMsg(msg: { message?: Record<string, unknown> | null }): string {
  const m = msg.message as
    | {
        conversation?: string;
        extendedTextMessage?: { text?: string };
        imageMessage?: { caption?: string };
        videoMessage?: { caption?: string };
      }
    | null
    | undefined;
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    ""
  ).trim();
}

function extrairTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && raw > 0) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === "bigint") {
    const n = Number(raw);
    return n > 1e12 ? n : n * 1000;
  }
  if (raw && typeof raw === "object" && "low" in (raw as Record<string, unknown>)) {
    const n = Number((raw as { low: number }).low);
    return n > 0 ? n * 1000 : Date.now();
  }
  return Date.now();
}

function detectarLojaRapida(texto: string): string {
  const t = texto.toLowerCase();
  if (t.includes("amazon") || t.includes("amzn")) return "amazon";
  if (t.includes("mercado livre") || t.includes("mercadolivre") || t.includes("meli") || /\bml\b/.test(t))
    return "mercadolivre";
  if (t.includes("shopee") || t.includes("shope.ee")) return "shopee";
  if (t.includes("aliexpress")) return "aliexpress";
  if (t.includes("magalu") || t.includes("kabum")) return "awin";
  return "";
}

async function processarMensagemGrupoEspelhado(item: MsgCache) {
  if (processadosIds.has(item.id)) return;
  lembrarId(processadosIds, item.id);

  const nomeGrupo = nomesGrupos.get(item.jid) || item.jid;
  const origemLabel = `WhatsApp · ${nomeGrupo}`;
  const texto = item.texto;
  const criadoEm = new Date(item.timestampMs).toISOString();

  const pareceExpirado = /(?:esgotou|acabou|expirou|encerrad[oa]|j[aá]\s+era|sem\s+estoque|n[aã]o\s+funciona\s+mais)/i.test(texto);
  const pareceAcabando = /(?:acabando|[uú]ltimas?\s+unidades?|pouco\s+estoque|quase\s+acabando|corra\s+que\s+acaba)/i.test(texto);
  if (pareceExpirado || pareceAcabando) {
    fetch(`${APP_URL}/api/cupons/status-auto`, {
      method: "POST",
      headers: CABECALHOS_PAINEL,
      body: JSON.stringify({
        texto,
        status: pareceExpirado ? "expirado" : "acabando",
        loja: detectarLojaRapida(texto),
      }),
    }).catch(() => {});
  }

  const temLink = /https?:\/\//i.test(texto);
  const temPistaCupom =
    /(?:cupom|cupons|c[oó]digo|desconto|off\b|meli|shopee|amazon|aliexpress)/i.test(texto) ||
    /\b[A-Z]{3,}[0-9]{1,}[A-Z0-9]*\b/.test(texto);

  if (temLink) {
    await fetch(`${APP_URL}/api/v1/ofertas`, {
      method: "POST",
      headers: CABECALHOS_PAINEL,
      body: JSON.stringify({
        texto,
        disparar: false,
        origem_label: origemLabel,
        criado_em: criadoEm,
      }),
    }).catch(() => {});
  }

  if (temPistaCupom) {
    await fetch(`${APP_URL}/api/cupons/capturar`, {
      method: "POST",
      headers: CABECALHOS_PAINEL,
      body: JSON.stringify({
        texto,
        origem_label: origemLabel,
      }),
    }).catch(() => {});
  }
}

async function importarHistoricoGrupo(jid: string): Promise<number> {
  const lista = historicoGrupos.get(jid) || [];
  let importadas = 0;
  for (const item of lista) {
    if (processadosIds.has(item.id)) continue;
    await processarMensagemGrupoEspelhado(item);
    importadas++;
  }
  return importadas;
}

function carregarEspelho(): Set<string> {
  const set = new Set<string>(
    (process.env.ESPELHO_GRUPOS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  try {
    if (fsSync.existsSync(ESPELHO_FILE)) {
      const parsed = JSON.parse(fsSync.readFileSync(ESPELHO_FILE, "utf8")) as string[];
      if (Array.isArray(parsed)) {
        for (const j of parsed) if (typeof j === "string" && j.trim()) set.add(j.trim());
      }
    }
  } catch {
    /* ignora arquivo corrompido */
  }
  return set;
}

const gruposEspelhados = carregarEspelho();

async function salvarEspelho() {
  await fs.writeFile(ESPELHO_FILE, JSON.stringify([...gruposEspelhados], null, 2), "utf8");
}

function normalizarNumero(id?: string | null): string {
  if (!id) return "";
  return id.split(":")[0]!.split("@")[0]!.replace(/\D/g, "");
}

function mesmoNumero(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith("55") && b.startsWith("55") && a.slice(0, 4) === b.slice(0, 4)) {
    return a.slice(-8) === b.slice(-8);
  }
  return false;
}

async function atualizarCacheGrupos(inst: InstanciaWa, forcar = false): Promise<GrupoInfo[]> {
  if (!inst.sock || inst.estado !== "conectado") {
    return inst.gruposCache;
  }
  const agora = Date.now();
  if (!forcar && inst.gruposCache.length > 0 && agora - inst.gruposCacheEm < CACHE_GRUPOS_TTL_MS) {
    return inst.gruposCache.map((g) => ({ ...g, espelhando: gruposEspelhados.has(g.jid) }));
  }
  if (inst.buscandoGrupos) {
    return inst.buscandoGrupos;
  }

  const sockAtual = inst.sock;
  inst.buscandoGrupos = (async () => {
    try {
      const mapa = await sockAtual.groupFetchAllParticipating();
      const meuNum = normalizarNumero(sockAtual.user?.id);
      const meuLid = normalizarNumero((sockAtual.user as { lid?: string } | undefined)?.lid);

      const grupos: GrupoInfo[] = Object.values(mapa)
        .map((g) => {
          if (g.id && g.subject) nomesGrupos.set(g.id, g.subject);
          const ownerNum = normalizarNumero(g.owner);
          const ownerPn = normalizarNumero((g as { ownerPn?: string }).ownerPn);
          const souAdmin =
            mesmoNumero(meuNum, ownerNum) ||
            mesmoNumero(meuNum, ownerPn) ||
            (meuLid && ownerNum === meuLid) ||
            (g.participants || []).some((p) => {
              const pObj = p as {
                id?: string;
                jid?: string;
                lid?: string;
                phoneNumber?: string;
                admin?: string | null;
              };
              const candidatos = [
                normalizarNumero(pObj.id),
                normalizarNumero(pObj.jid),
                normalizarNumero(pObj.lid),
                normalizarNumero(pObj.phoneNumber),
              ].filter(Boolean);
              const bate = candidatos.some(
                (c) => mesmoNumero(meuNum, c) || (meuLid && c === meuLid)
              );
              return bate && (p.admin === "admin" || p.admin === "superadmin");
            });

          return {
            jid: g.id,
            nome: g.subject || g.id,
            participantes: g.participants?.length ?? 0,
            espelhando: gruposEspelhados.has(g.id),
            souAdmin: Boolean(souAdmin),
            instancia: inst.id,
            instancia_nome: inst.nome,
            numero: inst.numero,
          };
        })
        .sort((a, b) => Number(b.souAdmin) - Number(a.souAdmin) || b.participantes - a.participantes);

      inst.gruposCache = grupos;
      inst.gruposCacheEm = Date.now();
      return grupos;
    } catch {
      return inst.gruposCache;
    } finally {
      inst.buscandoGrupos = null;
    }
  })();

  return inst.buscandoGrupos;
}

function agora() {
  return new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

/**
 * Historico de quedas em dados/whatsapp-quedas.log (so data, numero da conexao e motivo; nada de
 * mensagem ou sessao). Quando o WhatsApp cair de novo, o motivo exato fica registrado aqui.
 */
const LOG_QUEDAS = path.join(dirDados(), "whatsapp-quedas.log");
function registrar(inst: InstanciaWa | null, texto: string) {
  const linha = `[whatsapp${inst ? `:${inst.id}` : ""}] ${agora()} ${texto}`;
  console.log(linha);
  try {
    if (fsSync.existsSync(LOG_QUEDAS) && fsSync.statSync(LOG_QUEDAS).size > 512 * 1024) {
      const resto = fsSync.readFileSync(LOG_QUEDAS, "utf8").slice(-256 * 1024);
      fsSync.writeFileSync(LOG_QUEDAS, resto.slice(resto.indexOf("\n") + 1), { mode: 0o600 });
    }
    fsSync.appendFileSync(LOG_QUEDAS, linha + "\n", { mode: 0o600 });
  } catch {
    /* sem log em disco o servico segue igual */
  }
}

/**
 * Versao do WhatsApp Web: busca uma vez (com prazo) e reaproveita. Antes ia no GitHub a cada
 * reconexao, sem prazo; com a rede ruim a reconexao ficava parada esperando.
 */
let versaoWa: [number, number, number] | undefined;
let versaoWaEm = 0;
async function versaoWhatsApp() {
  if (versaoWa && Date.now() - versaoWaEm < 6 * 60 * 60_000) return versaoWa;
  const r = await comPrazo(fetchLatestBaileysVersion(), 8_000, "versao").catch(() => null);
  if (r?.version) {
    versaoWa = r.version as [number, number, number];
    versaoWaEm = Date.now();
  }
  return versaoWa;
}

const MOTIVOS: Record<number, string> = {
  [DisconnectReason.connectionClosed]: "conexao fechada pelo WhatsApp",
  [DisconnectReason.connectionLost]: "conexao perdida (rede ou computador dormiu)",
  [DisconnectReason.connectionReplaced]: "a mesma sessao abriu em outro lugar",
  [DisconnectReason.loggedOut]: "desconectado pelo celular",
  [DisconnectReason.badSession]: "sessao com erro",
  [DisconnectReason.restartRequired]: "o WhatsApp pediu para reiniciar",
  [DisconnectReason.multideviceMismatch]: "multi-dispositivo recusado",
  [DisconnectReason.forbidden]: "acesso recusado",
  [DisconnectReason.unavailableService]: "servico do WhatsApp indisponivel",
};

/** Espera da proxima tentativa: 2s, 4s, 8s... ate 1 minuto (5 min se a sessao abriu em outro lugar). */
function agendarReconexao(inst: InstanciaWa, motivo: string, esperaMinMs = 0) {
  if (inst.reconexao) clearTimeout(inst.reconexao);
  inst.tentativas++;
  inst.reconectandoDesde ||= Date.now();
  const espera = Math.max(esperaMinMs, Math.min(60_000, 2_000 * 2 ** Math.min(inst.tentativas - 1, 5)));
  registrar(inst, `caiu: ${motivo}. Reconectando em ${Math.round(espera / 1000)}s (tentativa ${inst.tentativas}).`);
  inst.reconexao = setTimeout(() => {
    inst.reconexao = null;
    conectarInstancia(inst.id).catch((e) => {
      registrar(inst, `falha ao reconectar: ${e instanceof Error ? e.message : e}`);
      agendarReconexao(inst, "falha ao abrir a conexao");
    });
  }, espera);
}

/**
 * Vigia da conexao. Pega o socket "zumbi" (parece conectado, mas nada sai), que aparece depois
 * de o computador dormir ou a rede trocar: forca a queda e o reconectar normal assume.
 */
function vigiar(inst: InstanciaWa, s: WASocket) {
  if (inst.vigia) clearInterval(inst.vigia);
  let ultimoTique = Date.now();
  let ultimoPing = Date.now();
  let falhas = 0;
  let pingando = false;
  inst.vigia = setInterval(async () => {
    if (inst.sock !== s) {
      if (inst.vigia) clearInterval(inst.vigia);
      inst.vigia = null;
      return;
    }
    const t = Date.now();
    const pulo = t - ultimoTique;
    ultimoTique = t;
    // O relogio pulou: o computador dormiu. A conexao antiga quase nunca sobrevive.
    if (pulo > 90_000) {
      registrar(inst, `o computador ficou parado ${Math.round(pulo / 60_000)} min; renovando a conexao.`);
      s.end(new Error("computador dormiu")).catch(() => {});
      return;
    }
    if (inst.estado !== "conectado" || pingando || t - ultimoPing < 3 * 60_000) return;
    pingando = true;
    ultimoPing = t;
    try {
      await s.query({ tag: "iq", attrs: { to: S_WHATSAPP_NET, type: "get", xmlns: "w:p" }, content: [{ tag: "ping", attrs: {} }] }, 20_000);
      falhas = 0;
    } catch {
      falhas++;
      if (falhas >= 2 && inst.sock === s) {
        registrar(inst, "o WhatsApp parou de responder; renovando a conexao.");
        s.end(new Error("sem resposta do WhatsApp")).catch(() => {});
      }
    } finally {
      pingando = false;
    }
  }, 30_000);
}

/** Espera a instancia (re)conectar por ate `ms`. Evita falhar o envio no meio de uma reconexao curta. */
async function esperarConexao(inst: InstanciaWa, ms: number): Promise<boolean> {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (inst.sock && inst.estado === "conectado") return true;
    if (inst.estado === "aguardando_qr") return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return Boolean(inst.sock && inst.estado === "conectado");
}

function comPrazo<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      timer = setTimeout(() => rej(new Error(msg)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function conectarInstancia(id = "principal", nome?: string) {
  const inst = criarRegistroInstancia(id, nome);
  await salvarInstancias();
  if (inst.iniciando || (inst.sock && inst.estado !== "desconectado")) return inst;
  inst.iniciando = true;
  try {
    await fs.mkdir(inst.sessaoDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(inst.sessaoDir);
    const version = await versaoWhatsApp();

    const s = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      browser: Browsers.macOS(`pega-oferta-${inst.id}`),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    inst.sock = s;
    inst.estado = "reconectando";
    inst.reconectandoDesde ||= Date.now();

    s.ev.on("creds.update", saveCreds);

    s.ev.on("connection.update", async (u) => {
      if (inst.sock !== s) return;
      if (u.qr) {
        inst.estado = "aguardando_qr";
        inst.qrDataUrl = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 }).catch(() => null);
      }
      if (u.connection === "open") {
        inst.estado = "conectado";
        if (inst.tentativas > 0) registrar(inst, `voltou depois de ${inst.tentativas} tentativa(s).`);
        inst.tentativas = 0;
        inst.sessaoRuim = 0;
        inst.saidas = 0;
        inst.reconectandoDesde = 0;
        inst.ultimaQueda = "";
        vigiar(inst, s);
        inst.qrDataUrl = null;
        inst.numero = normalizarNumero(s.user?.id) || null;
        console.log(`[whatsapp:${inst.id}] conectado: ${inst.numero ?? "ok"}`);
        // Pre-aquece o cache de grupos assim que conecta (zero espera na UI!)
        atualizarCacheGrupos(inst, true).catch(() => {});
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;
        const erroMsg = (u.lastDisconnect?.error as Error | undefined)?.message || "";
        const motivo = (code && MOTIVOS[code]) || erroMsg || `codigo ${code ?? "?"}`;
        inst.sock = null;
        inst.ultimaQueda = `${agora()}: ${motivo}`;
        if (inst.vigia) clearInterval(inst.vigia);
        inst.vigia = null;
        // "Sessao com erro" (500) e o codigo que a biblioteca da para QUALQUER erro desconhecido do
        // servidor do WhatsApp: nunca apaga a sessao por isso, so reconecta. Apagar exigia ler o QR
        // de novo e era o "desconectou sozinho depois de horas".
        if (code === DisconnectReason.badSession) inst.sessaoRuim++;
        // Saiu pelo celular: confirma com mais uma tentativa antes de apagar (o 401 as vezes e passageiro)
        if (code === DisconnectReason.loggedOut) inst.saidas++;
        if (code === DisconnectReason.loggedOut && inst.saidas >= 2) {
          registrar(inst, `${motivo}: sessao apagada, leia o QR de novo em Conexoes.`);
          await fs.rm(inst.sessaoDir, { recursive: true, force: true });
          inst.estado = "desconectado";
          inst.qrDataUrl = null;
          inst.numero = null;
          inst.gruposCache = [];
          inst.tentativas = 0;
          inst.sessaoRuim = 0;
          inst.saidas = 0;
          inst.reconectandoDesde = 0;
          return;
        }
        inst.estado = "reconectando";
        inst.qrDataUrl = null;
        if (fsSync.existsSync(path.join(inst.sessaoDir, "creds.json"))) {
          // Reiniciar pedido pelo WhatsApp e normal (logo depois do QR): volta na hora
          if (code === DisconnectReason.restartRequired) {
            inst.tentativas = 0;
            setTimeout(() => conectarInstancia(inst.id).catch(() => agendarReconexao(inst, "falha ao reiniciar")), 500);
          } else if (code === DisconnectReason.loggedOut) {
            agendarReconexao(inst, `${motivo} (conferindo antes de apagar a sessao)`, 10_000);
          } else {
            agendarReconexao(inst, motivo, code === DisconnectReason.connectionReplaced ? 5 * 60_000 : 0);
          }
        } else {
          inst.estado = "desconectado";
          inst.reconectandoDesde = 0;
        }
      }
    });

    s.ev.on("messaging-history.set", async ({ messages }) => {
      for (const msg of messages || []) {
        const msgId = msg.key?.id;
        const jid = msg.key?.remoteJid || "";
        if (!msgId || !isJidGroup(jid) || enviadosIds.has(msgId)) continue;
        const texto = extrairTextoMsg(msg as { message?: Record<string, unknown> | null });
        if (!texto) continue;
        const item: MsgCache = {
          id: msgId,
          jid,
          texto,
          timestampMs: extrairTimestampMs(msg.messageTimestamp),
        };
        guardarNoHistorico(item);
        if (gruposEspelhados.has(jid)) {
          processarMensagemGrupoEspelhado(item).catch(() => {});
        }
      }
    });

    s.ev.on("messages.upsert", async ({ messages, type }) => {
      for (const msg of messages) {
        const msgId = msg.key.id;
        if (!msgId || enviadosIds.has(msgId)) continue;
        const jid = msg.key.remoteJid || "";
        const texto = extrairTextoMsg(msg as { message?: Record<string, unknown> | null });
        if (!texto) continue;

        if (!isJidGroup(jid)) {
          if (type !== "notify" || msg.key.fromMe) continue;
          if (/(?:quero|procurando|me\s*avisa|avisa\s*quando|alerta\s*de|buscando)/i.test(texto)) {
            const telefone = normalizarNumero(jid);
            if (telefone) {
              fetch(`${APP_URL}/api/crm/auto`, {
                method: "POST",
                headers: CABECALHOS_PAINEL,
                body: JSON.stringify({
                  telefone,
                  nome: msg.pushName || "",
                  texto,
                }),
              }).catch(() => {});
            }
          }
          continue;
        }

        const item: MsgCache = {
          id: msgId,
          jid,
          texto,
          timestampMs: extrairTimestampMs(msg.messageTimestamp),
        };
        guardarNoHistorico(item);
        if (gruposEspelhados.has(jid)) {
          processarMensagemGrupoEspelhado(item).catch(() => {});
        }
      }
    });
  } finally {
    inst.iniciando = false;
  }
  return inst;
}

function resumirInstancia(i: InstanciaWa) {
  return {
    id: i.id,
    nome: i.nome,
    estado: i.estado,
    qr: i.qrDataUrl,
    numero: i.numero,
    grupos_count: i.gruposCache.length,
    ultima_queda: i.ultimaQueda,
  };
}

/** Envio com prazo: se o socket travou, derruba a conexao (o vigia reconecta) em vez de pendurar. */
async function enviarComPrazo(inst: InstanciaWa, jid: string, conteudo: Parameters<WASocket["sendMessage"]>[1]) {
  const s = inst.sock;
  if (!s) throw new Error("O WhatsApp esta reconectando. Tente de novo em instantes.");
  try {
    return await comPrazo(s.sendMessage(jid, conteudo), 60_000, "O WhatsApp nao respondeu ao envio em 60s.");
  } catch (e) {
    if (e instanceof Error && e.message.includes("60s") && inst.sock === s) {
      registrar(inst, "envio travou; renovando a conexao.");
      s.end(new Error("envio travado")).catch(() => {});
    }
    throw e;
  }
}

function resolverInstanciaParaEnvio(idDesejado?: string): InstanciaWa | undefined {
  if (idDesejado && instancias.has(idDesejado)) {
    const chosen = instancias.get(idDesejado)!;
    // Numero escolhido caiu: NAO manda por outro numero (ele pode nem estar no grupo)
    return chosen.sock && chosen.estado === "conectado" ? chosen : undefined;
  }
  const principal = instancias.get("principal");
  if (principal?.sock && principal.estado === "conectado") return principal;
  return Array.from(instancias.values()).find((i) => i.sock && i.estado === "conectado");
}

async function lerJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function responder(res: http.ServerResponse, status: number, dados: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(dados));
}

// ---------- Foto da oferta: so baixa de endereco publico (nada de 127.0.0.1 / rede interna) ----------
const ipsBloqueados = new BlockList();
for (const [r, b] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) {
  ipsBloqueados.addSubnet(r, b, "ipv4");
}
for (const [r, b] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
  ipsBloqueados.addSubnet(r, b, "ipv6");
}
function ipPrivado(ip: string): boolean {
  const v = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const m4 = v.match(/^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (m4) return ipsBloqueados.check(m4[1], "ipv4");
  const mh = v.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mh) {
    const a = parseInt(mh[1], 16), b = parseInt(mh[2], 16);
    return ipsBloqueados.check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, "ipv4");
  }
  const t = isIP(v);
  if (t === 4) return ipsBloqueados.check(v, "ipv4");
  if (t === 6) return ipsBloqueados.check(v, "ipv6");
  return true;
}
async function urlPublica(url: string): Promise<boolean> {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")) return false;
  if (isIP(host)) return !ipPrivado(host);
  try {
    const ips = await lookup(host, { all: true, verbatim: true });
    return ips.length > 0 && ips.every((r) => !ipPrivado(r.address));
  } catch {
    return false;
  }
}
/** Baixa a foto checando cada redirecionamento. null = nao baixa (manda so o texto). */
async function baixarImagemSegura(url: string): Promise<Buffer | null> {
  let atual = url;
  for (let pulo = 0; pulo <= 5; pulo++) {
    if (!(await urlPublica(atual))) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetch(atual, { redirect: "manual", signal: ctrl.signal });
      const local = r.headers.get("location");
      if (r.status >= 300 && r.status < 400 && local) {
        await r.body?.cancel().catch(() => {});
        atual = new URL(local, atual).toString();
        continue;
      }
      if (!r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      return buf.length > 0 && buf.length <= 8 * 1024 * 1024 ? buf : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  if (!tokenConfere(req.headers["x-whatsapp-token"])) {
    return responder(res, 401, { erro: "Token invalido." });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const tipo = String(req.headers["content-type"] || "").toLowerCase();
    if (tipo && !tipo.startsWith("application/json")) {
      return responder(res, 415, { erro: "Envie o corpo como application/json." });
    }
  }

  const urlObj = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const rota = urlObj.pathname;

  try {
    if (req.method === "GET" && rota === "/status") {
      const principal = instancias.get("principal") || criarRegistroInstancia("principal");
      const primeiraConectada = resolverInstanciaParaEnvio();
      return responder(res, 200, {
        estado: primeiraConectada?.estado || principal.estado,
        qr: principal.qrDataUrl,
        numero: primeiraConectada?.numero || principal.numero,
        grupos_espelhados: [...gruposEspelhados],
        instancias: Array.from(instancias.values()).map(resumirInstancia),
      });
    }

    if (req.method === "POST" && rota === "/conectar") {
      const body = await lerJson(req);
      let id = String(body.instancia || "").trim();
      const nome = String(body.nome || "").trim();
      if (body.nova === true || !id) {
        id = body.nova === true ? `wa_${Date.now().toString(36)}` : "principal";
      }
      const inst = await conectarInstancia(id, nome || undefined);
      return responder(res, 200, {
        ok: true,
        instancia: resumirInstancia(inst),
        estado: inst.estado,
        qr: inst.qrDataUrl,
      });
    }

    if (req.method === "POST" && rota === "/desconectar") {
      const body = await lerJson(req);
      const id = String(body.instancia || "principal").trim() || "principal";
      const inst = instancias.get(id);
      if (inst) {
        if (inst.sock) {
          await inst.sock.logout().catch(() => {});
          inst.sock = null;
        }
        await fs.rm(inst.sessaoDir, { recursive: true, force: true });
        inst.estado = "desconectado";
        inst.qrDataUrl = null;
        inst.numero = null;
        inst.gruposCache = [];
        inst.gruposCacheEm = 0;
        if (id !== "principal") {
          instancias.delete(id);
          await salvarInstancias();
        }
      }
      return responder(res, 200, { ok: true, instancia: id });
    }

    if (req.method === "GET" && rota === "/grupos") {
      const instParam = (urlObj.searchParams.get("instancia") || "").trim();
      const forcar = urlObj.searchParams.get("forcar") === "1";

      if (instParam && instParam !== "todas") {
        const inst = instancias.get(instParam);
        if (!inst || !inst.sock || inst.estado !== "conectado") {
          return responder(res, 200, { grupos: [] });
        }
        const grupos = await atualizarCacheGrupos(inst, forcar);
        return responder(res, 200, { grupos });
      }

      // Sem parametro ou "todas": junta grupos de todas as instancias conectadas (principal primeiro)
      const conectadas = Array.from(instancias.values()).filter(
        (i) => i.sock && i.estado === "conectado"
      );
      if (conectadas.length === 0) {
        return responder(res, 200, { grupos: [] });
      }
      const listas = await Promise.all(conectadas.map((i) => atualizarCacheGrupos(i, forcar)));
      const vistos = new Set<string>();
      const grupos: GrupoInfo[] = [];
      for (const lista of listas) {
        for (const g of lista) {
          const chave = instParam === "todas" ? `${g.instancia}::${g.jid}` : g.jid;
          if (vistos.has(chave)) continue;
          vistos.add(chave);
          grupos.push(g);
        }
      }
      return responder(res, 200, { grupos });
    }

    if (req.method === "GET" && rota === "/convite") {
      const jid = urlObj.searchParams.get("jid") || "";
      const instParam = urlObj.searchParams.get("instancia") || undefined;
      const inst = resolverInstanciaParaEnvio(instParam);
      if (!inst?.sock || !jid) {
        return responder(res, 400, { erro: "WhatsApp desconectado ou JID invalido." });
      }
      try {
        const codigo = await inst.sock.groupInviteCode(jid);
        return responder(res, 200, {
          ok: true,
          link: codigo ? `https://chat.whatsapp.com/${codigo}` : "",
        });
      } catch (e) {
        return responder(res, 403, {
          erro: e instanceof Error ? e.message : "Sem permissao de admin para gerar link de convite.",
        });
      }
    }

    if (req.method === "POST" && rota === "/espelho") {
      const body = await lerJson(req);
      const lista = Array.isArray(body.grupos) ? (body.grupos as string[]) : [];
      const anteriores = new Set(gruposEspelhados);
      gruposEspelhados.clear();
      for (const jid of lista) if (typeof jid === "string" && jid.trim()) gruposEspelhados.add(jid.trim());
      await salvarEspelho();
      let importadasHistorico = 0;
      for (const jid of gruposEspelhados) {
        if (!anteriores.has(jid)) {
          importadasHistorico += await importarHistoricoGrupo(jid);
        }
      }
      return responder(res, 200, {
        ok: true,
        grupos_espelhados: [...gruposEspelhados],
        importadas_historico: importadasHistorico,
      });
    }

    if (req.method === "POST" && rota === "/enviar") {
      const body = await lerJson(req);
      const instParam = String(body.instancia || "").trim() || undefined;
      let inst = resolverInstanciaParaEnvio(instParam);
      // Caiu ha pouco e esta voltando: espera um pouco antes de desistir do envio
      if (!inst) {
        const alvo =
          instParam && instancias.has(instParam)
            ? instancias.get(instParam)
            : Array.from(instancias.values()).find((i) => i.estado === "reconectando");
        if (alvo?.estado === "reconectando" && (await esperarConexao(alvo, 25_000))) inst = resolverInstanciaParaEnvio(instParam);
      }
      if (!inst?.sock) {
        return responder(res, 503, {
          erro:
            instParam && instancias.has(instParam)
              ? `O WhatsApp "${instancias.get(instParam)!.nome}" desse grupo esta desconectado. Reconecte em Conexoes.`
              : "WhatsApp desconectado. Escaneie o QR Code em Conexoes.",
        });
      }
      const destinoRaw = String(body.destino || "").trim();
      const texto = String(body.texto || "").trim();
      const imagemUrl = String(body.imagem_url || "").trim();
      const imagemBase64 = String(body.imagem_base64 || "").trim();
      if (!destinoRaw || !texto) {
        return responder(res, 400, { erro: "Informe destino e texto." });
      }
      const jid = destinoRaw.includes("@")
        ? destinoRaw
        : `${destinoRaw.replace(/\D/g, "")}@s.whatsapp.net`;

      let sent;
      if (imagemBase64) {
        try {
          const limpo = imagemBase64.replace(/^data:image\/\w+;base64,/, "");
          const buf = Buffer.from(limpo, "base64");
          sent = await enviarComPrazo(inst, jid, { image: buf, caption: texto });
        } catch {
          sent = await enviarComPrazo(inst, jid, { text: texto });
        }
      } else if (imagemUrl && /^https?:\/\//i.test(imagemUrl)) {
        try {
          const foto = await baixarImagemSegura(imagemUrl);
          sent = foto
            ? await enviarComPrazo(inst, jid, { image: foto, caption: texto })
            : await enviarComPrazo(inst, jid, { text: texto });
        } catch {
          sent = await enviarComPrazo(inst, jid, { text: texto });
        }
      } else {
        sent = await enviarComPrazo(inst, jid, { text: texto });
      }
      if (sent?.key?.id) lembrarId(enviadosIds, sent.key.id);
      return responder(res, 200, { ok: true, id: sent?.key?.id || null, instancia: inst.id });
    }

    responder(res, 404, { erro: "Rota nao encontrada." });
  } catch (err) {
    responder(res, 500, { erro: err instanceof Error ? err.message : "Erro interno" });
  }
});

// A biblioteca do WhatsApp as vezes solta um erro fora de qualquer try (ex.: consulta que estava
// no ar quando a conexao caiu). Sem isso o Node derruba o servico inteiro e o WhatsApp "cai".
process.on("unhandledRejection", (e) => {
  registrar(null, `erro solto ignorado: ${e instanceof Error ? e.message : String(e)}`);
});
process.on("uncaughtException", (e) => {
  registrar(null, `erro inesperado ignorado: ${e instanceof Error ? e.stack || e.message : String(e)}`);
});

/**
 * Supervisor (a cada 1 min): nenhuma conexao com sessao salva fica parada. Pega o que a
 * reconexao normal nao pega: socket que fechou sem avisar e tentativa que travou no meio.
 */
setInterval(() => {
  for (const inst of instancias.values()) {
    if (inst.iniciando || inst.reconexao || inst.estado === "aguardando_qr") continue;
    if (!fsSync.existsSync(path.join(inst.sessaoDir, "creds.json"))) continue;
    const s = inst.sock;
    const ws = (s as unknown as { ws?: { isClosed?: boolean } } | null)?.ws;
    if (inst.estado === "conectado" && s && ws?.isClosed) {
      registrar(inst, "a conexao fechou sem avisar; renovando.");
      s.end(new Error("socket fechado sem aviso")).catch(() => {});
      continue;
    }
    if (inst.estado === "reconectando" && inst.reconectandoDesde && Date.now() - inst.reconectandoDesde > 2 * 60_000) {
      registrar(inst, "reconexao travada ha mais de 2 min; tentando de novo.");
      inst.reconectandoDesde = Date.now();
      if (s) {
        inst.sock = null;
        s.end(new Error("reconexao travada")).catch(() => {});
      }
      agendarReconexao(inst, "reconexao travada");
      continue;
    }
    // Ficou "desconectado" com a sessao salva (ex.: falha antes de abrir o socket): volta sozinho
    if (inst.estado === "desconectado" && !s) {
      agendarReconexao(inst, "sessao salva sem conexao");
    }
  }
}, 60_000);

carregarInstanciasSalvas();

server.listen(PORT, HOST, () => {
  console.log(`[pega-oferta/whatsapp] ouvindo em http://${HOST}:${PORT} (multi-instancia)`);
  for (const inst of instancias.values()) {
    if (fsSync.existsSync(path.join(inst.sessaoDir, "creds.json"))) {
      console.log(`[whatsapp:${inst.id}] sessao encontrada, reconectando automaticamente...`);
      conectarInstancia(inst.id).catch(() => {});
    }
  }
});
