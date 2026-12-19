import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies, headers } from "next/headers";
import { gerarId, getDb, salvarConfigOperacao } from "./db";

export interface Usuario {
  id: string;
  nome: string;
  operacao: string;
  email: string;
  criado_em: string;
}

export const COOKIE_NOME = "po_sessao";
let authInit = false;

function getSecret(): string {
  const db = getDb();
  const row = db
    .prepare("SELECT valor FROM configuracoes WHERE chave = 'auth_secret'")
    .get() as { valor: string } | undefined;
  if (row?.valor) return row.valor;
  // Dois processos subindo juntos: quem grava primeiro vence e o outro adota o mesmo segredo
  // (sobrescrever invalidaria as sessoes ja assinadas com o primeiro).
  db.prepare("INSERT INTO configuracoes (chave, valor) VALUES ('auth_secret', ?) ON CONFLICT(chave) DO NOTHING").run(
    crypto.randomBytes(32).toString("hex")
  );
  return (db.prepare("SELECT valor FROM configuracoes WHERE chave = 'auth_secret'").get() as { valor: string }).valor;
}

export function getDbAuth() {
  const db = getDb();
  if (!authInit) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usuarios (
        id TEXT PRIMARY KEY,
        nome TEXT NOT NULL,
        operacao TEXT NOT NULL DEFAULT 'Pega Oferta',
        email TEXT NOT NULL UNIQUE,
        senha_hash TEXT NOT NULL,
        criado_em TEXT NOT NULL
      );
    `);
    authInit = true;
  }
  return db;
}

function hashSenha(senha: string, salt?: string): string {
  const s = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(senha, s, 64).toString("hex");
  return `${s}:${hash}`;
}

function conferirSenha(senha: string, armazenado: string): boolean {
  const [salt, hash] = armazenado.split(":");
  if (!salt || !hash) return false;
  const tentativa = crypto.scryptSync(senha, salt, 64).toString("hex");
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(tentativa, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const SESSAO_MAX_MS = 30 * 24 * 3600 * 1000;

/** Marca da senha atual: trocou a senha, as sessoes antigas (ex.: de quem pegou o cookie) caem. */
function marcaDaSenha(userId: string): string {
  const row = getDbAuth().prepare("SELECT senha_hash FROM usuarios WHERE id = ? LIMIT 1").get(userId) as
    | { senha_hash: string }
    | undefined;
  if (!row) return "";
  return crypto.createHmac("sha256", getSecret()).update(row.senha_hash).digest("base64url").slice(0, 16);
}

function assinarSessao(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, iat: Date.now(), sv: marcaDaSenha(userId) })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function lerTokenSessao(valor: string): string | null {
  const [payload, sig] = valor.split(".");
  if (!payload || !sig) return null;
  const esperado = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(esperado);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      uid?: string;
      iat?: number;
      sv?: string;
    };
    if (!parsed.uid) return null;
    // Sessao vale 30 dias no servidor tambem (antes so o cookie expirava)
    if (!(typeof parsed.iat === "number") || Date.now() - parsed.iat > SESSAO_MAX_MS) return null;
    // Cookie de antes da troca de senha nao vale mais
    if (parsed.sv !== marcaDaSenha(parsed.uid)) return null;
    return parsed.uid;
  } catch {
    return null;
  }
}

// Travas de login (ficam so na memoria do servidor):
// - por e-mail + IP: 8 senhas erradas seguidas travam essa combinacao por 15 minutos. Assim quem
//   so conhece o seu e-mail nao consegue te trancar para fora do seu proprio IP;
// - por IP: 30 tentativas erradas (com qualquer e-mail, inclusive inexistente) travam o IP por 15 minutos.
// Quando os mapas enchem, sai so a entrada mais antiga: nunca zera todos os contadores de uma vez.
const MAX_ERROS = 8;
const MAX_ERROS_IP = 30;
const TRAVA_MS = 15 * 60_000;
const MAX_ENTRADAS = 5000;
const errosLogin = new Map<string, { n: number; ate: number }>();
const errosPorIp = new Map<string, { n: number; ate: number }>();

/**
 * IP de quem fez o pedido. O painel so escuta em 127.0.0.1, entao de fora ele so e alcancado pelo
 * proxy (Caddy/Nginx), que acrescenta o IP real no fim do X-Forwarded-For. Sem proxy: "local".
 */
export function ipDoCliente(cab: { get(nome: string): string | null }): string {
  const xff = (cab.get("x-forwarded-for") || "").split(",").pop()?.trim();
  return xff || (cab.get("x-real-ip") || "").trim() || "local";
}

function chaveLogin(email: string, ip: string): string {
  return `${email.trim().toLowerCase()}|${ip}`;
}

function segundosTravado(mapa: Map<string, { n: number; ate: number }>, chave: string): number {
  const e = mapa.get(chave);
  if (!e || e.ate <= Date.now()) return 0;
  return Math.ceil((e.ate - Date.now()) / 1000);
}

function contarErro(mapa: Map<string, { n: number; ate: number }>, chave: string, limite: number) {
  const e = mapa.get(chave) || { n: 0, ate: 0 };
  e.n = e.ate && e.ate <= Date.now() ? 1 : e.n + 1;
  e.ate = e.n >= limite ? Date.now() + TRAVA_MS : 0;
  if (e.ate) e.n = 0;
  // Reinsere para a entrada ir para o fim (a mais antiga fica na frente e e a que sai)
  mapa.delete(chave);
  mapa.set(chave, e);
  while (mapa.size > MAX_ENTRADAS) {
    const maisAntiga = mapa.keys().next().value;
    if (maisAntiga === undefined) break;
    mapa.delete(maisAntiga);
  }
}

/** Segundos que faltam para poder tentar de novo (0 = pode tentar). */
export function loginTravado(email: string, ip = "local"): number {
  return Math.max(segundosTravado(errosPorIp, ip), segundosTravado(errosLogin, chaveLogin(email, ip)));
}

function registrarTentativa(email: string, ip: string, ok: boolean, emailExiste: boolean) {
  if (ok) {
    errosLogin.delete(chaveLogin(email, ip));
    errosPorIp.delete(ip);
    return;
  }
  contarErro(errosPorIp, ip, MAX_ERROS_IP);
  // E-mail que nao existe so conta para o IP: nao enche o mapa com e-mails inventados
  if (emailExiste) contarErro(errosLogin, chaveLogin(email, ip), MAX_ERROS);
}

export function estaInstalado(): boolean {
  const db = getDbAuth();
  const row = db.prepare("SELECT COUNT(*) as total FROM usuarios").get() as { total: number };
  return row.total > 0;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * O pedido chegou direto nesta maquina (sem proxy no caminho)? E o caso de quem abre
 * http://localhost:3000 no proprio computador ou por tunel SSH. Sem proxy, o proprio Next preenche
 * o X-Forwarded-For com o endereco da conexao (127.0.0.1). Pelo Caddy/Cloudflare ele traz o IP
 * de quem esta do outro lado.
 */
export function pedidoLocal(cab: { get(nome: string): string | null }): boolean {
  if (cab.get("x-real-ip") || cab.get("forwarded") || cab.get("cf-connecting-ip")) return false;
  const saltos = (cab.get("x-forwarded-for") || "").split(",").map((v) => v.trim()).filter(Boolean);
  if (!saltos.every((ip) => LOOPBACK.has(ip))) return false;
  const host = (cab.get("host") || "").trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function arquivoCodigoInstalacao(): string {
  return path.join(process.env.PEGA_DADOS_DIR?.trim() || path.join(process.cwd(), "dados"), "codigo-instalacao");
}

/**
 * Codigo de uso unico para criar a conta quando o painel e aberto de fora (dominio, IP).
 * Fica em dados/codigo-instalacao (so o dono da maquina le) e aparece no log do servidor.
 * Sem ele, quem achasse o painel antes de voce poderia criar a conta.
 */
export function codigoInstalacao(): string {
  const arquivo = arquivoCodigoInstalacao();
  try {
    const lido = fs.readFileSync(arquivo, "utf8").trim();
    if (lido) return lido;
  } catch {
    /* ainda nao existe */
  }
  const novo = crypto.randomBytes(6).toString("hex").toUpperCase();
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  fs.writeFileSync(arquivo, novo, { mode: 0o600 });
  console.log(
    `[pega-oferta] Codigo para criar a conta pelo navegador: ${novo} (tambem em ${arquivo}). ` +
      "Abrindo por http://localhost:3000 ou tunel SSH ele nao e pedido."
  );
  return novo;
}

export function conferirCodigoInstalacao(codigo: string | undefined): boolean {
  const esperado = codigoInstalacao();
  const a = crypto.createHash("sha256").update((codigo || "").trim().toUpperCase()).digest();
  const b = crypto.createHash("sha256").update(esperado).digest();
  return crypto.timingSafeEqual(a, b);
}

function apagarCodigoInstalacao() {
  try {
    fs.unlinkSync(arquivoCodigoInstalacao());
  } catch {
    /* ja nao existe */
  }
}

export function criarContaInicial(dados: {
  nome: string;
  operacao: string;
  email: string;
  senha: string;
}): Usuario {
  const db = getDbAuth();
  const id = gerarId("usr");
  const email = dados.email.trim().toLowerCase();
  const operacao = dados.operacao.trim() || "Pega Oferta";
  const nome = dados.nome.trim() || "Dono";
  const criadoEm = new Date().toISOString();

  db.prepare(
    "INSERT INTO usuarios (id, nome, operacao, email, senha_hash, criado_em) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, nome, operacao, email, hashSenha(dados.senha), criadoEm);

  salvarConfigOperacao({ nome_vitrine: operacao });
  apagarCodigoInstalacao();
  return { id, nome, operacao, email, criado_em: criadoEm };
}

export function autenticarUsuario(email: string, senha: string, ip = "local"): Usuario | null {
  const db = getDbAuth();
  const row = db
    .prepare("SELECT * FROM usuarios WHERE email = ? LIMIT 1")
    .get(email.trim().toLowerCase()) as
    | (Usuario & { senha_hash: string })
    | undefined;
  if (!row) {
    registrarTentativa(email, ip, false, false);
    return null;
  }
  if (!conferirSenha(senha, row.senha_hash)) {
    registrarTentativa(email, ip, false, true);
    return null;
  }
  registrarTentativa(email, ip, true, true);
  return {
    id: row.id,
    nome: row.nome,
    operacao: row.operacao,
    email: row.email,
    criado_em: row.criado_em,
  };
}

export function atualizarPerfilUsuario(
  userId: string,
  dados: { nome?: string; operacao?: string; email?: string }
): Usuario | null {
  const db = getDbAuth();
  const atual = db
    .prepare("SELECT id, nome, operacao, email, criado_em FROM usuarios WHERE id = ? LIMIT 1")
    .get(userId) as Usuario | undefined;
  if (!atual) return null;

  const nome = dados.nome?.trim() || atual.nome;
  const operacao = dados.operacao?.trim() || atual.operacao;
  const email = dados.email?.trim().toLowerCase() || atual.email;

  db.prepare("UPDATE usuarios SET nome = ?, operacao = ?, email = ? WHERE id = ?").run(
    nome,
    operacao,
    email,
    userId
  );
  salvarConfigOperacao({ nome_vitrine: operacao });
  return { ...atual, nome, operacao, email };
}

export function atualizarSenhaUsuario(userId: string, senhaAtual: string, novaSenha: string): boolean {
  const db = getDbAuth();
  const row = db
    .prepare("SELECT senha_hash FROM usuarios WHERE id = ? LIMIT 1")
    .get(userId) as { senha_hash: string } | undefined;
  if (!row || !conferirSenha(senhaAtual, row.senha_hash)) return false;
  db.prepare("UPDATE usuarios SET senha_hash = ? WHERE id = ?").run(hashSenha(novaSenha), userId);
  return true;
}

export function resetarContaLocal() {
  const db = getDbAuth();
  db.prepare("DELETE FROM usuarios").run();
}

/**
 * O painel esta sendo aberto por HTTPS? (proxy na frente avisa por x-forwarded-proto;
 * sem proxy, vale o endereco publico configurado). Em http://localhost o cookie Secure
 * seria descartado pelo navegador, entao so liga quando e HTTPS de verdade.
 */
export function conexaoHttps(cab: { get(nome: string): string | null }): boolean {
  const proto = (cab.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  if (proto) return proto === "https";
  if ((cab.get("x-forwarded-ssl") || "").toLowerCase() === "on") return true;
  return /^https:\/\//i.test(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "");
}

export async function definirSessaoCookie(userId: string) {
  const jar = await cookies();
  jar.set(COOKIE_NOME, assinarSessao(userId), {
    httpOnly: true,
    secure: conexaoHttps(await headers()),
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export async function limparSessaoCookie() {
  const jar = await cookies();
  jar.delete(COOKIE_NOME);
}

/** Confere a senha do usuario (usado para acoes destrutivas, como resetar a conta). */
export function conferirSenhaUsuario(userId: string, senha: string): boolean {
  const db = getDbAuth();
  const row = db
    .prepare("SELECT senha_hash FROM usuarios WHERE id = ? LIMIT 1")
    .get(userId) as { senha_hash: string } | undefined;
  return Boolean(row && senha && conferirSenha(senha, row.senha_hash));
}

/** Usuario dono do valor do cookie de sessao (sincrono: serve para o middleware e a /api/v1). */
export function usuarioPorCookie(valor: string | null | undefined): Usuario | null {
  if (!valor) return null;
  const uid = lerTokenSessao(valor);
  if (!uid) return null;
  const db = getDbAuth();
  const row = db
    .prepare("SELECT id, nome, operacao, email, criado_em FROM usuarios WHERE id = ? LIMIT 1")
    .get(uid) as Usuario | undefined;
  return row || null;
}

export async function usuarioAtual(): Promise<Usuario | null> {
  const jar = await cookies();
  return usuarioPorCookie(jar.get(COOKIE_NOME)?.value);
}