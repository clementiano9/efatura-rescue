# Listagem da Chrome Web Store (pt-PT)

Idioma principal da listagem: português (Portugal). Categoria sugerida: Produtividade → Ferramentas. Preço: gratuito nesta época.

## Nome

`e-Fatura Rescue`

Subtítulo português: `e-Fatura Rescue: classifica as faturas pendentes por si` (55 caracteres).

> TODO-VERIFY: a Web Store não tem campo de subtítulo. Há duas opções: (a) usar o subtítulo como nome localizado pt-PT, através de `_locales/pt_PT/messages.json` no manifesto (limite de 75 caracteres); ou (b) manter o nome curto e começar a descrição detalhada com o subtítulo. Decisão do responsável e da equipa da extensão.

## Descrição curta (máx. 132 caracteres)

```
Escolhe a categoria de IRS de cada fatura pendente no e-Fatura e carrega no botão. A submissão fica consigo. Não afiliado com a AT.
```

## Descrição detalhada

```
e-Fatura Rescue: classifica as faturas pendentes por si.

Todos os anos, o e-Fatura mostra dezenas de faturas com informação pendente. O portal não tem edição em lote, por isso é preciso escolher uma categoria para cada fatura, uma a uma.

A e-Fatura Rescue faz esse trabalho na página "resolver pendências":

• Lê cada fatura pendente e as suas linhas de IVA.
• Consulta a atividade do comerciante (CAE).
• Escolhe uma das 16 categorias do portal com o Jev, o classificador da TypeSafe AI.
• Quando a confiança é superior a 80%, carrega no botão da categoria.
• Quando não tem certeza, marca a linha a amarelo, com a melhor hipótese e a segunda. A escolha fica para si.

O que a extensão nunca faz
• Nunca carrega em "Submeter". Reveja as linhas e submeta quando quiser.
• Nunca carrega em "Todas" nos avisos do mesmo setor. Responde "Só esta".
• Só carrega num botão se o texto do botão corresponder à categoria esperada.
• Não altera uma linha que já preencheu à mão. A sua escolha ganha sempre.

Limites que deve conhecer
• O portal mostra no máximo as 50 faturas pendentes mais recentes. Se tiver mais, faça outra passagem depois de submeter.
• Comerciantes novos precisam de uma consulta à nif.pt. Essas linhas podem ficar a amarelo e são revistas quando a consulta chega.
• O valor em euros que a extensão mostra é uma estimativa com as regras de 2025. Não é uma garantia de reembolso. Confirme no simulador de IRS do Portal das Finanças.

Privacidade
As suas faturas ficam no seu navegador. Por cada fatura, a extensão envia ao nosso servidor só o NIF do comerciante, a proporção de cada taxa de IVA, uma indicação de isenção e quantas faturas do mesmo comerciante já ficaram em cada categoria. Não envia valores, datas, números de fatura, o seu nome nem o seu NIF. Não há contas. Política de privacidade completa: {{PRIVACY_URL}}

Gratuito nesta época. Não precisa de chaves nem de conta.

Interface em português, com inglês como segunda língua.

A e-Fatura Rescue é um projeto independente. Não afiliado com a Autoridade Tributária e Aduaneira nem com o Portal das Finanças.

Decisões pelo Jev (TypeSafe AI).

Suporte: {{SUPPORT_EMAIL}}
```

> TODO-VERIFY: a resposta "Só esta" e a verificação da página dependem da versão final da extensão. Se a verificação da página for entregue, acrescente a "O que a extensão nunca faz": "Se o portal mudar, a extensão deixa de preencher e avisa."
> TODO-VERIFY: se o repositório do GitHub for público, acrescente "Código aberto: https://github.com/clementiano9/efatura-rescue".

## Capturas de ecrã (5, 1280x800)

Use a página de teste com as faturas de exemplo. Não mostre um NIF, nome ou morada de um contribuinte real.

1. **Painel depois de uma execução.** Linhas verdes já preenchidas e uma linha amarela por rever.
   Legenda: `Preenche as faturas óbvias. As dúvidas ficam a amarelo para si.`
2. **Linha amarela aberta.** Melhor hipótese e segunda hipótese, com as percentagens e o botão "Usar …".
   Legenda: `Quando não tem certeza, mostra as duas melhores hipóteses e deixa a escolha consigo.`
3. **Motivo de uma linha verde.** A frase da categoria escolhida, por baixo da linha.
   Legenda: `Cada escolha vem com o motivo: a frase da categoria que o Jev escolheu.`
4. **Resumo com a estimativa em euros** e o botão "Submeter" do portal, por carregar.
   Legenda: `Mostra uma estimativa das deduções. O botão Submeter fica para si.`
5. **Definições da extensão.** Opção dos totais diários e o texto "Não afiliado com a Autoridade Tributária".
   Legenda: `Sem contas, sem chaves. Só o NIF do comerciante e as proporções de IVA saem do navegador.`

> TODO-VERIFY: os ecrãs 4 e 5 dependem do painel e das definições finais da extensão.

## Instruções de teste para o revisor

Escreva em inglês no campo de instruções de teste (os revisores trabalham em inglês). Ver o texto em `listing.en.md`.

## Contacto de suporte

`{{SUPPORT_EMAIL}}`
