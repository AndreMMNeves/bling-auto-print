import { test } from "node:test";
import assert from "node:assert/strict";
import { conteudoDaFolha, conteudoDoPedido, diferencas } from "../src/monitor/conteudo.ts";
import { dadosFolhaExemplo, pedidoBlingDe } from "./ajudantes.ts";

test("folha impressa e pedido do Bling iguais não têm diferença", () => {
  const dados = dadosFolhaExemplo(3, "10");
  assert.deepEqual(diferencas(conteudoDaFolha(dados)!, conteudoDoPedido(pedidoBlingDe(dados))), []);
});

test("mudança de quantidade, preço e total aparece em texto claro", () => {
  const dados = dadosFolhaExemplo(2, "10");
  const p = pedidoBlingDe(dados);
  p.itens[0].quantidade = 3;
  p.itens[1].valor = 90;
  p.total = 300;
  assert.deepEqual(diferencas(conteudoDaFolha(dados)!, conteudoDoPedido(p)), [
    "quantidade de SKU-001 de 1 para 3",
    "preço de SKU-002 de R$ 100,00 para R$ 90,00",
    "total de R$ 320,00 para R$ 300,00",
  ]);
});

test("item incluído, item retirado, observação e transporte", () => {
  const dados = dadosFolhaExemplo(2, "10");
  const p = pedidoBlingDe(dados);
  p.itens.splice(1, 1);
  p.itens.push({ codigo: "SKU-009", descricao: "Produto novo", descricaoDetalhada: null, unidade: "Un", quantidade: 1, valor: 50, descontoPct: 0, produtoId: null });
  p.observacoes = "Entregar pela manhã";
  p.transporte = "PAC";
  assert.deepEqual(diferencas(conteudoDaFolha(dados)!, conteudoDoPedido(p)), [
    "item retirado: SKU-002",
    "item incluído: SKU-009",
    "observações",
    "transporte de SEDEX para PAC",
  ]);
});

test("item sem código é identificado pela descrição", () => {
  const dados = dadosFolhaExemplo(1, "10");
  dados.itens[0].sku = null;
  const p = pedidoBlingDe(dados);
  p.itens[0].quantidade = 2;
  assert.deepEqual(diferencas(conteudoDaFolha(dados)!, conteudoDoPedido(p)), ["quantidade de Produto 1 de 1 para 2"]);
});

test("folha do modelo antigo (sem totais) não é comparada", () => {
  const dados = dadosFolhaExemplo(1, "10");
  delete dados.totais;
  assert.equal(conteudoDaFolha(dados), null);
});
