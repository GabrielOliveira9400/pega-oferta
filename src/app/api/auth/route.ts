import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  atualizarPerfilUsuario,
  atualizarSenhaUsuario,
  autenticarUsuario,
  codigoInstalacao,
  conferirCodigoInstalacao,
  conferirSenhaUsuario,
  criarContaInicial,
  definirSessaoCookie,
  estaInstalado,
  ipDoCliente,
  limparSessaoCookie,
  loginTravado,
  pedidoLocal,
  resetarContaLocal,
  usuarioAtual,
} from "@/lib/auth";
import { getConfigOperacao } from "@/lib/db";
import { registrarAceiteTermos } from "@/lib/termos";

export const dynamic = "force-dynamic";

export async function GET() {
  const instalado = estaInstalado();
  const usuario = await usuarioAtual();
  const config = getConfigOperacao();
  // Sem conta e aberto de fora: a tela de instalacao pede o codigo (e ele aparece no log do servidor)
  const precisaCodigo = !instalado && !pedidoLocal(await headers());
  if (precisaCodigo) codigoInstalacao();
  return NextResponse.json({
    instalado,
    precisa_codigo: precisaCodigo,
    usuario,
    operacao: usuario?.operacao || config.nome_vitrine || "Pega Oferta",
  });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    acao?: "instalar" | "entrar" | "sair" | "trocar_senha" | "atualizar_perfil" | "resetar_conta";
    nome?: string;
    operacao?: string;
    email?: string;
    senha?: string;
    senha_atual?: string;
    nova_senha?: string;
    aceite_termos?: boolean;
    codigo_instalacao?: string;
  };

  if (body.acao === "sair") {
    await limparSessaoCookie();
    return NextResponse.json({ ok: true });
  }

  if (body.acao === "instalar") {
    if (estaInstalado()) {
      return NextResponse.json(
        { erro: "Já existe uma conta cadastrada. Faça login em /entrar." },
        { status: 409 }
      );
    }
    if (!pedidoLocal(await headers()) && !conferirCodigoInstalacao(body.codigo_instalacao)) {
      return NextResponse.json(
        {
          erro:
            "Código de instalação incorreto. Ele aparece no log do servidor (pm2 logs) e no arquivo dados/codigo-instalacao.",
        },
        { status: 403 }
      );
    }
    if (body.aceite_termos !== true) {
      return NextResponse.json(
        { erro: "Para criar a conta, leia e aceite os Termos de uso." },
        { status: 400 }
      );
    }
    if (!body.email?.trim() || !body.senha || body.senha.length < 6) {
      return NextResponse.json(
        { erro: "Informe e-mail e senha com pelo menos 6 caracteres." },
        { status: 400 }
      );
    }
    try {
      const usuario = criarContaInicial({
        nome: body.nome || "Dono",
        operacao: body.operacao || "Pega Oferta",
        email: body.email,
        senha: body.senha,
      });
      registrarAceiteTermos();
      await definirSessaoCookie(usuario.id);
      return NextResponse.json({ ok: true, usuario }, { status: 201 });
    } catch {
      return NextResponse.json(
        { erro: "Não foi possível criar a conta (e-mail já em uso)." },
        { status: 400 }
      );
    }
  }

  if (body.acao === "entrar") {
    if (!body.email?.trim() || !body.senha) {
      return NextResponse.json({ erro: "Informe e-mail e senha." }, { status: 400 });
    }
    const ip = ipDoCliente(await headers());
    const espera = loginTravado(body.email, ip);
    if (espera > 0) {
      return NextResponse.json(
        { erro: `Muitas tentativas erradas. Tente de novo em ${Math.ceil(espera / 60)} minuto(s).` },
        { status: 429 }
      );
    }
    const usuario = autenticarUsuario(body.email, body.senha, ip);
    if (!usuario) {
      return NextResponse.json({ erro: "E-mail ou senha incorretos." }, { status: 401 });
    }
    await definirSessaoCookie(usuario.id);
    return NextResponse.json({ ok: true, usuario });
  }

  if (body.acao === "atualizar_perfil") {
    const u = await usuarioAtual();
    if (!u) {
      return NextResponse.json({ erro: "Faça login para editar a conta." }, { status: 401 });
    }
    try {
      const atualizado = atualizarPerfilUsuario(u.id, {
        nome: body.nome,
        operacao: body.operacao,
        email: body.email,
      });
      return NextResponse.json({ ok: true, usuario: atualizado });
    } catch {
      return NextResponse.json({ erro: "E-mail já está em uso." }, { status: 400 });
    }
  }

  if (body.acao === "trocar_senha") {
    const u = await usuarioAtual();
    if (!u) {
      return NextResponse.json({ erro: "Faça login para trocar a senha." }, { status: 401 });
    }
    if (!body.senha_atual || !body.nova_senha || body.nova_senha.length < 6) {
      return NextResponse.json(
        { erro: "A nova senha precisa ter pelo menos 6 caracteres." },
        { status: 400 }
      );
    }
    const ok = atualizarSenhaUsuario(u.id, body.senha_atual, body.nova_senha);
    if (!ok) {
      return NextResponse.json({ erro: "Senha atual incorreta." }, { status: 400 });
    }
    // Trocar a senha derruba as outras sessoes; esta continua logada com um cookie novo
    await definirSessaoCookie(u.id);
    return NextResponse.json({ ok: true });
  }

  if (body.acao === "resetar_conta") {
    // Exige estar logado E a senha atual. Esqueceu a senha? No computador do painel: npm run resetar-conta
    const u = await usuarioAtual();
    if (!u) {
      return NextResponse.json({ erro: "Faça login para resetar a conta." }, { status: 401 });
    }
    if (!conferirSenhaUsuario(u.id, body.senha_atual || "")) {
      return NextResponse.json({ erro: "Senha atual incorreta." }, { status: 400 });
    }
    resetarContaLocal();
    await limparSessaoCookie();
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ erro: "Ação inválida." }, { status: 400 });
}