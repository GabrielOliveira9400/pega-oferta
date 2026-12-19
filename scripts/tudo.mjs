import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const filhos = [];
let encerrando = false;

/**
 * Sobe um servico. Com `reiniciar`, se ele morrer sozinho volta em seguida
 * (5s, 10s, 20s... ate 1 min; a espera zera depois de 10 min de pe).
 */
function subir(nome, comando, args, cwd, reiniciar = false, quedas = 0) {
  const inicio = Date.now();
  const proc = spawn(comando, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  proc.on("exit", (code, sinal) => {
    const i = filhos.indexOf(proc);
    if (i >= 0) filhos.splice(i, 1);
    console.log(`[${nome}] encerrado (codigo ${code ?? sinal ?? 0})`);
    if (!reiniciar || encerrando) return;
    const seguidas = Date.now() - inicio > 10 * 60_000 ? 0 : quedas + 1;
    const espera = Math.min(60_000, 5_000 * 2 ** Math.max(0, seguidas - 1));
    console.log(`[${nome}] ${new Date().toLocaleTimeString("pt-BR")} caiu; subindo de novo em ${espera / 1000}s...`);
    setTimeout(() => {
      if (!encerrando) subir(nome, comando, args, cwd, true, seguidas);
    }, espera);
  });
  filhos.push(proc);
}

const raiz = process.cwd();
const waDir = path.join(raiz, "servicos", "whatsapp");
const appUrl = (process.env.APP_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const producao = process.argv.includes("--producao") || process.env.PEGA_PRODUCAO === "1";

/** Segredo compartilhado entre painel, coletor e WhatsApp (dados/segredo-interno). */
function segredoInterno() {
  const doEnv = (process.env.PEGA_SEGREDO_INTERNO || "").trim();
  if (doEnv) return doEnv;
  const dir = process.env.PEGA_DADOS_DIR || path.join(raiz, "dados");
  fs.mkdirSync(dir, { recursive: true });
  const arquivo = path.join(dir, "segredo-interno");
  for (let i = 0; i < 5; i++) {
    try {
      const lido = fs.readFileSync(arquivo, "utf8").trim();
      if (lido) return lido;
    } catch {
      /* ainda nao existe */
    }
    const novo = crypto.randomBytes(32).toString("hex");
    const tmp = `${arquivo}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, novo, { mode: 0o600 });
      fs.linkSync(tmp, arquivo);
      return novo;
    } catch {
      /* outro processo criou antes */
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ja removido */
      }
    }
  }
  throw new Error(`Nao foi possivel criar ${arquivo}`);
}
const SEGREDO = segredoInterno();

if (producao && !fs.existsSync(path.join(raiz, ".next", "BUILD_ID"))) {
  console.log("[tudo] Modo producao sem build. Rode antes: npm run build (ou use npm run producao).");
  process.exit(1);
}

console.log(
  `[tudo] Subindo pega-oferta ${producao ? "(PRODUCAO)" : "(desenvolvimento)"}: Web + WhatsApp QR + Coletor 20s + Piloto Automatico...`
);
// O painel tambem volta sozinho se cair: o Piloto Automatico e os envios rodam dentro dele.
subir("web", "npm", ["run", producao ? "start" : "dev"], raiz, true);

// No Mac, o computador dormindo derruba o WhatsApp e para tudo. Enquanto o pega estiver rodando,
// o caffeinate impede o Mac de dormir sozinho (a tela ainda apaga). PEGA_DEIXAR_DORMIR=1 desliga.
if (process.platform === "darwin" && process.env.PEGA_DEIXAR_DORMIR !== "1") {
  try {
    const cafe = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
    cafe.on("error", () => {});
    cafe.unref();
    console.log("[tudo] Mac acordado enquanto o pega roda (caffeinate).");
  } catch {
    /* sem caffeinate segue normal */
  }
}

if (fs.existsSync(path.join(waDir, "node_modules"))) {
  subir("whatsapp", "npm", ["start"], waDir, true);
} else {
  console.log("[tudo] servicos/whatsapp nao instalado. Rode: cd servicos/whatsapp && npm install");
}

// Coletor continuo de todas as fontes ativas a cada 20 segundos (sem duplicar)
let coletandoFontes = false;
async function rodarColetorContinuo() {
  if (coletandoFontes) return;
  coletandoFontes = true;
  try {
    const res = await fetch(`${appUrl}/api/fontes/coletar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-pega-segredo": SEGREDO },
      body: JSON.stringify({ automatico: true }),
      // Sem limite, um pedido pendurado travaria o coletor para sempre (coletandoFontes ficaria true)
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      console.log(`[coletor-20s] painel respondeu HTTP ${res.status}`);
      return;
    }
    const out = await res.json().catch(() => ({}));
    if (out?.novas > 0) {
      console.log(`[coletor-20s] +${out.novas} novas ofertas (${out.duplicadas || 0} duplicadas barradas)`);
    }
  } catch (err) {
    // Servidor ainda subindo (conexao recusada) e normal; o resto vai pro log
    if (err?.name === "TimeoutError") console.log("[coletor-20s] a coleta passou de 2 min e foi cancelada");
  } finally {
    coletandoFontes = false;
  }
}

const inicioColetor = setTimeout(() => {
  rodarColetorContinuo();
}, 6_000);

const timerColetor = setInterval(() => {
  rodarColetorContinuo();
}, 20_000);

// O Piloto Automatico agora roda dentro do proprio servidor (src/instrumentation.ts).

function encerrar() {
  encerrando = true;
  clearTimeout(inicioColetor);
  clearInterval(timerColetor);
  for (const p of filhos) {
    try {
      p.kill();
    } catch {
      /* ja encerrado */
    }
  }
  process.exit(0);
}

process.on("SIGINT", encerrar);
process.on("SIGTERM", encerrar);