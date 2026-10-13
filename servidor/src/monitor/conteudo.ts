import type { DadosFolha } from "../../../compartilhado/tipos.ts";
import type { PedidoBling } from "../bling/cliente.ts";

// O que importa para quem separa: itens, quantidades, preços, totais, transporte e observações.
// Nota fiscal, rastreio e cadastro do produto (localização, EAN) ficam de fora.
export type ConteudoPedido = {
  itens: Array<{ nome: string; quantidade: number; preco: number; descontoPct: number }>;
  totalProdutos: number;
  frete: number;
  outrasDespesas: number;
  total: number;
  transporte: string | null;
  observacoes: string | null;
};

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const texto = (v: string | null | undefined) => (v ?? "").trim() || null;

// Folhas do modelo antigo (sem totais) não dão para comparar: null.
export function conteudoDaFolha(d: DadosFolha): ConteudoPedido | null {
  if (!d.totais) return null;
  return {
    itens: d.itens.map((i) => ({ nome: i.sku || i.descricao, quantidade: r4(i.quantidade), preco: r2(i.precoLista ?? 0), descontoPct: r2(i.descontoPct ?? 0) })),
    totalProdutos: r2(d.totais.totalProdutos), frete: r2(d.totais.frete), outrasDespesas: r2(d.totais.outrasDespesas), total: r2(d.totais.total),
    transporte: texto(d.transporte), observacoes: texto(d.pedido.observacoes),
  };
}

export function conteudoDoPedido(p: PedidoBling): ConteudoPedido {
  return {
    itens: p.itens.map((i) => ({ nome: i.codigo || i.descricao, quantidade: r4(i.quantidade), preco: r2(i.valor), descontoPct: r2(i.descontoPct) })),
    totalProdutos: r2(p.totalProdutos), frete: r2(p.frete), outrasDespesas: r2(p.outrasDespesas), total: r2(p.total),
    transporte: texto(p.transporte), observacoes: texto(p.observacoes),
  };
}

const reais = (v: number) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qtd = (v: number) => v.toLocaleString("pt-BR", { maximumFractionDigits: 4 });

// O que mudou, em frases curtas. Vazio = igual.
export function diferencas(antes: ConteudoPedido, depois: ConteudoPedido): string[] {
  const d: string[] = [];
  const porNome = (c: ConteudoPedido) => new Map(c.itens.map((i) => [i.nome, i]));
  const a = porNome(antes), b = porNome(depois);
  for (const [nome, i] of a) {
    const n = b.get(nome);
    if (!n) { d.push(`item retirado: ${nome}`); continue; }
    if (n.quantidade !== i.quantidade) d.push(`quantidade de ${nome} de ${qtd(i.quantidade)} para ${qtd(n.quantidade)}`);
    if (n.preco !== i.preco) d.push(`preço de ${nome} de ${reais(i.preco)} para ${reais(n.preco)}`);
    if (n.descontoPct !== i.descontoPct) d.push(`desconto de ${nome} de ${qtd(i.descontoPct)}% para ${qtd(n.descontoPct)}%`);
  }
  for (const nome of b.keys()) if (!a.has(nome)) d.push(`item incluído: ${nome}`);
  if (depois.frete !== antes.frete) d.push(`frete de ${reais(antes.frete)} para ${reais(depois.frete)}`);
  if (depois.outrasDespesas !== antes.outrasDespesas) d.push(`outras despesas de ${reais(antes.outrasDespesas)} para ${reais(depois.outrasDespesas)}`);
  if (depois.total !== antes.total) d.push(`total de ${reais(antes.total)} para ${reais(depois.total)}`);
  if (depois.observacoes !== antes.observacoes) d.push("observações");
  if (depois.transporte !== antes.transporte) d.push(`transporte de ${antes.transporte ?? "—"} para ${depois.transporte ?? "—"}`);
  return d;
}
