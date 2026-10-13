import type { PedidoRow, Repositorio } from "../banco/repositorio.ts";
import { ErroBlingDesconectado, type PedidoBling, type ResumoPedido } from "../bling/cliente.ts";
import type { DadosFolha } from "../../../compartilhado/tipos.ts";
import { conteudoDaFolha, conteudoDoPedido, diferencas } from "./conteudo.ts";
import type { MontarFolha } from "../bling/montar-folha.ts";
import { formatarDataHora } from "../../../compartilhado/tempo.ts";

export type DepsMonitor = {
  repo: Repositorio;
  bling: {
    listarPedidosAlterados(desde: Date, ate: Date, idVendedor?: number): Promise<ResumoPedido[]>;
    paginaPorSituacao(situacaoId: number, pagina: number): Promise<ResumoPedido[]>;
    obterPedido(id: number): Promise<PedidoBling>;
  };
  montarFolha: MontarFolha;
  filialId: number;
  situacaoAtendido: number;
  situacaoCancelado: number;
  margemMinutos: number;
  agora: () => Date;
  // Tempo máximo de uma chamada (a Vercel corta em 60 s). Sem valor = sem limite.
  orcamentoMs?: number;
  relogio?: () => number;
};

export type ResultadoCiclo =
  | { tipo: "baseline"; registrados: number; concluida: boolean }
  | { tipo: "ciclo"; novos: number; alertas: number };

const LIMIAR_RETOMADA_MS = 5 * 60_000;

type PedidoNaFila = ResumoPedido & { impressoraId: number };
const POR_PAGINA = 100;
const MAX_PAGINAS_BASELINE = 2000;

export async function executarCiclo(d: DepsMonitor): Promise<ResultadoCiclo> {
  const agora = d.agora();
  const chave = `monitor:cursor:${d.filialId}`;
  const cursor = await d.repo.obterEstado(chave);
  if (cursor === null) return primeiraAtivacao(d, chave);

  const ultimo = new Date(cursor);
  const desde = new Date(ultimo.getTime() - d.margemMinutos * 60_000);

  // Só os consultores ligados a uma expedição: o Bling filtra por vendedor e cada pedido
  // vai para a fila da expedição do consultor dele. Os demais nem são consultados.
  const lista: PedidoNaFila[] = [];
  for (const regra of await d.repo.regrasConsultores()) {
    for (const r of await d.bling.listarPedidosAlterados(desde, agora, regra.vendedor_id)) {
      if (!lista.some((x) => x.id === r.id)) lista.push({ ...r, impressoraId: regra.impressora_id });
    }
  }

  // Pedidos que falharam antes continuam sendo tentados mesmo fora da janela do Bling.
  const chavePendentes = `monitor:pendentes:${d.filialId}`;
  const pendentes = JSON.parse((await d.repo.obterEstado(chavePendentes)) ?? "[]") as PedidoNaFila[];
  for (const p of pendentes) if (p.impressoraId && !lista.some((r) => r.id === p.id)) lista.push(p);
  const aindaPendentes: PedidoNaFila[] = [];

  lista.sort((a, b) => Number(a.numero) - Number(b.numero) || a.numero.localeCompare(b.numero));

  let novos = 0;
  let alertas = 0;
  for (const r of lista) {
    const existente = await d.repo.buscarPedido(d.filialId, r.numero);

    if (!existente) {
      if (r.situacaoId !== d.situacaoAtendido) continue;
      let dados: Awaited<ReturnType<MontarFolha>>;
      try {
        dados = await d.montarFolha(r.id, agora);
      } catch (e) {
        if (e instanceof ErroBlingDesconectado) throw e;
        // Um pedido com problema não pode travar os outros.
        aindaPendentes.push({ id: r.id, numero: r.numero, numeroLoja: r.numeroLoja, situacaoId: r.situacaoId, impressoraId: r.impressoraId });
        if (!pendentes.some((p) => p.id === r.id)) {
          await d.repo.criarAlerta({
            tipo: "falha_impressao", pedidoId: null, agora,
            mensagem: `Pedido ${r.numero}: não foi possível buscar os dados no Bling (${e instanceof Error ? e.message : String(e)}). O sistema tenta de novo a cada consulta.`,
          });
          alertas++;
        }
        continue;
      }
      // Pedido + 1ª via numa transação; se outro ciclo chegou antes, não grava nada.
      const criado = await d.repo.inserirPedidoComPrimeiraVia(
        { filialId: d.filialId, numero: r.numero, idBling: r.id, situacao: r.situacaoId, origem: "monitor", agora },
        r.impressoraId, dados,
      );
      if (criado) novos++;
      continue;
    }

    if (existente.situacao === r.situacaoId) {
      // Continua Atendido, mas o consultor pode ter mudado itens ou preços depois da impressão.
      if (r.situacaoId !== d.situacaoAtendido) continue;
      const mudancas = await alteracoesNaoAvisadas(d, existente, r.id);
      if (!mudancas) continue;
      await d.repo.criarAlerta({
        tipo: "alterado", pedidoId: existente.id, agora,
        mensagem: `Pedido ${existente.numero} foi alterado no Bling depois de impresso (impresso em ${formatarDataHora(mudancas.impressoEm)}): ` +
          `${mudancas.lista.join("; ")}. A folha da separação está desatualizada. Reimprimir?`,
      });
      alertas++;
      continue;
    }
    await d.repo.atualizarSituacao(existente.id, r.situacaoId);

    if (r.situacaoId === d.situacaoAtendido) {
      const mudancas = await alteracoesNaoAvisadas(d, existente, r.id);
      await d.repo.criarAlerta({ tipo: "repetido", pedidoId: existente.id, mensagem: await mensagemRepetido(d.repo, existente, mudancas?.lista ?? []), agora });
      alertas++;
    } else if (r.situacaoId === d.situacaoCancelado && (await d.repo.ultimaImpressao(existente.id))) {
      await d.repo.criarAlerta({
        tipo: "cancelado", pedidoId: existente.id, agora,
        mensagem: `Pedido ${existente.numero} foi CANCELADO, mas já foi impresso: retire da separação.`,
      });
      alertas++;
    }
  }

  if (novos > 0 && agora.getTime() - ultimo.getTime() > LIMIAR_RETOMADA_MS) {
    await d.repo.criarAlerta({
      tipo: "retomada", pedidoId: null, agora,
      mensagem: `O sistema ficou sem consultar o Bling de ${formatarDataHora(cursor)} a ${formatarDataHora(agora.toISOString())}. ` +
        `${novos} pedido(s) impresso(s) na retomada.`,
    });
    alertas++;
  }

  await d.repo.definirEstado(chavePendentes, JSON.stringify(aindaPendentes));
  await d.repo.definirEstado(chave, agora.toISOString());
  return { tipo: "ciclo", novos, alertas };
}

// Primeira ativação: tudo o que já está Atendido (de qualquer data) é registrado, nunca impresso.
// Assim um pedido antigo que ganhar nota fiscal ou rastreio depois não sai como 1ª via.
// É feita em partes (página por página) e continua de onde parou na chamada seguinte.
async function primeiraAtivacao(d: DepsMonitor, chaveCursor: string): Promise<ResultadoCiclo> {
  const relogio = d.relogio ?? Date.now;
  const inicioChamada = relogio();
  const chaveInicio = `monitor:baseline_inicio:${d.filialId}`;
  const chavePagina = `monitor:baseline_pagina:${d.filialId}`;
  let inicio = await d.repo.obterEstado(chaveInicio);
  if (!inicio) {
    inicio = d.agora().toISOString();
    await d.repo.definirEstado(chaveInicio, inicio);
  }
  let pagina = Number((await d.repo.obterEstado(chavePagina)) ?? "1");
  let registrados = 0;

  for (;;) {
    if (pagina > MAX_PAGINAS_BASELINE) throw new Error(`Primeira ativação passou de ${MAX_PAGINAS_BASELINE} páginas de pedidos Atendido.`);
    const lote = await d.bling.paginaPorSituacao(d.situacaoAtendido, pagina);
    registrados += await d.repo.inserirPedidosBaseline(
      d.filialId,
      lote.filter((r) => r.situacaoId === d.situacaoAtendido).map((r) => ({ numero: r.numero, idBling: r.id, situacao: r.situacaoId })),
      d.agora(),
    );
    pagina++;
    await d.repo.definirEstado(chavePagina, String(pagina));

    if (lote.length < POR_PAGINA) {
      // O cursor começa no início da ativação: o que virou Atendido durante ela ainda é visto.
      await d.repo.definirEstado(chaveCursor, inicio);
      await d.repo.definirEstado(chaveInicio, null);
      await d.repo.definirEstado(chavePagina, null);
      return { tipo: "baseline", registrados, concluida: true };
    }
    if (d.orcamentoMs !== undefined && relogio() - inicioChamada > d.orcamentoMs) {
      return { tipo: "baseline", registrados, concluida: false };
    }
  }
}

// Compara a última folha do pedido com o pedido atual no Bling. Devolve o que mudou, ou null se
// nada mudou, se o pedido nunca foi impresso pelo sistema ou se essa mesma versão já foi avisada.
// Erro ao ler o pedido não trava o ciclo (a comparação é refeita na próxima consulta).
async function alteracoesNaoAvisadas(d: DepsMonitor, p: PedidoRow, idBling: number): Promise<{ lista: string[]; impressoEm: string } | null> {
  const ult = await d.repo.ultimaImpressao(p.id);
  if (!ult) return null;
  let atual: ReturnType<typeof conteudoDoPedido>;
  try {
    atual = conteudoDoPedido(await d.bling.obterPedido(idBling));
  } catch (e) {
    if (e instanceof ErroBlingDesconectado) throw e;
    console.error(`[monitor] pedido ${p.numero}: não deu para comparar com o Bling (${e instanceof Error ? e.message : String(e)})`);
    return null;
  }
  const impresso = conteudoDaFolha(JSON.parse(ult.dados_json) as DadosFolha);
  if (!impresso) return null;
  const lista = diferencas(impresso, atual);
  if (!lista.length) return null;
  const chave = `monitor:alterado:${p.id}`;
  const versao = JSON.stringify(atual);
  if ((await d.repo.obterEstado(chave)) === versao) return null;
  await d.repo.definirEstado(chave, versao);
  return { lista, impressoEm: ult.criado_em };
}

async function mensagemRepetido(repo: Repositorio, p: PedidoRow, mudancas: string[]): Promise<string> {
  const ult = await repo.ultimaImpressao(p.id);
  return ult
    ? `Pedido ${p.numero} voltou para Atendido${mudancas.length ? ` com alterações: ${mudancas.join("; ")}` : ""}. Já foi impresso em ${formatarDataHora(ult.criado_em)}. Reimprimir?`
    : `Pedido ${p.numero} voltou para Atendido. Ele é anterior ao sistema e não foi impresso por ele.`;
}

export async function cicloMonitorado(d: DepsMonitor, log: Pick<Console, "info" | "error"> = console): Promise<ResultadoCiclo | null> {
  try {
    const r = await executarCiclo(d);
    await d.repo.definirEstado("bling:erro_desde", null);
    await d.repo.definirEstado("bling:erro_msg", null);
    await d.repo.definirEstado("bling:ultima_consulta", d.agora().toISOString());
    if (r.tipo === "baseline") {
      log.info(`[monitor] primeira ativação: +${r.registrados} pedido(s) já atendido(s) registrado(s) sem imprimir${r.concluida ? " (concluída)" : " (continua na próxima chamada)"}`);
    } else if (r.novos || r.alertas) {
      log.info(`[monitor] ${r.novos} pedido(s) novo(s), ${r.alertas} alerta(s)`);
    }
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!(await d.repo.obterEstado("bling:erro_desde"))) await d.repo.definirEstado("bling:erro_desde", d.agora().toISOString());
    await d.repo.definirEstado("bling:erro_msg", msg);
    if (e instanceof ErroBlingDesconectado && !(await d.repo.alertaPendenteDoTipo("bling_desconectado"))) {
      await d.repo.criarAlerta({
        tipo: "bling_desconectado", pedidoId: null, agora: d.agora(),
        mensagem: "O Bling desconectou o sistema. Um supervisor precisa clicar em \"Reconectar ao Bling\" na Configuração.",
      });
    }
    log.error(`[monitor] erro: ${msg}`);
    return null;
  }
}
