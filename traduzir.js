/**
 * Tradutor SB — roda no GitHub Actions, sem depender do seu PC.
 *
 * Faz as chamadas à IA (OpenRouter) e usa a "ponte" do Apps Script
 * para ler e gravar no Google Docs. As regras, a fila, o glossário
 * e o Config continuam todos no Apps Script.
 *
 * Variáveis (Secrets do GitHub): PONTE_URL, PONTE_TOKEN, OPENROUTER_API_KEY.
 * Uma execução por adm, ao mesmo tempo (variável ADM, vinda do workflow). Cada uma
 * pega só os livros da sua adm na fila (coluna "Adm") e usa o Secret com o nome dela
 * (ex.: ANA_LUIZA). A Isabela usa OPENROUTER_API_KEY. Sem ADM, funciona como antes.
 */

const regras = require("./regras.js");
const fs = require("fs");
const crypto = require("crypto");

const limpar = v => String(v || "").trim().replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "");
const PONTE_URL = limpar(process.env.PONTE_URL);
const PONTE_TOKEN = limpar(process.env.PONTE_TOKEN);
const OPENROUTER_API_KEY = limpar(process.env.OPENROUTER_API_KEY);
const ADM = String(process.env.ADM || "").trim();
const IA_URL = process.env.IA_URL || "https://openrouter.ai/api/v1/chat/completions";
const LIMITE_MS = Number(process.env.LIMITE_MINUTOS || 340) * 60 * 1000;
// Teste de outro modelo só nesta execução ("Run workflow" → modelo e trechos). Vazio = o modelo do Config.
const MODELO_TESTE = String(process.env.MODELO || "").trim();
const MAX_TRECHOS = Number(process.env.MAX_TRECHOS) || 0;
const INICIO = Date.now();

let gastoUS = 0;
let tokensEntrada = 0;
let tokensCache = 0;
let chamadasDoTrecho = []; // provedor e cache de cada chamada, para o registro
let tokensSaida = 0;

/* Provedor escolhido pelo custo REAL medido em cada trecho (o preço de tabela do
 * OpenRouter não bate com a cobrança: a Baidu às vezes sai 5x mais barata que a tabela,
 * às vezes cobra a tabela cheia). A DeepInfra é estável e serve de régua. */
let provedor = "baidu";
let baiduCaraAte = 0;        // até quando evitar a Baidu
let regua = 0.0006;          // US$ por mil tokens de resposta na DeepInfra (atualiza com o medido)
let porProvedor = {};        // custo e tokens de resposta do trecho atual, por provedor

/* ---------- Custo de cada livro (soma todas as execuções) ----------
 * Fica em custos/<adm>.json, salvo no GitHub no fim de cada execução (passo "Registrar execução").
 * Um arquivo por adm: execuções de adms diferentes não brigam pelo mesmo arquivo. */
const ARQ_CUSTOS = "custos/" + (ADM.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^\w]+/g, "-").toLowerCase() || "isabela") + ".json";
let custos = {};
try { custos = JSON.parse(fs.readFileSync(ARQ_CUSTOS, "utf8")); } catch (e) { custos = {}; }
const livrosDaExecucao = new Set();

/** Soma o custo do trecho no livro e salva. Devolve o total do livro até agora. */
function somarCusto(item, valor) {
  const nome = String(item.rotulo || "").split(" · ")[0];
  const chave = item.originalId || nome;
  const c = custos[chave] = custos[chave] || { nome, usd: 0, trechos: 0 };
  c.usd += valor;
  c.trechos++;
  c.modelo = item.config && item.config.modelo;
  livrosDaExecucao.add(chave);
  try {
    fs.mkdirSync("custos", { recursive: true });
    fs.writeFileSync(ARQ_CUSTOS, JSON.stringify(custos, null, 2));
  } catch (e) { /* registro de custo não pode parar a tradução */ }
  return c;
}

/** Livro concluído: mostra o total gasto nele, somando todas as execuções. */
function totalDoLivro(item) {
  const texto = String(item.concluido || "");
  const chave = Object.keys(custos).find(k =>
    k === item.originalId || (custos[k].nome && texto.indexOf(custos[k].nome) >= 0));
  const c = chave && custos[chave];
  if (!c || c.concluido) return;

  c.concluido = new Date().toISOString().slice(0, 10);
  livrosDaExecucao.add(chave);
  try { fs.writeFileSync(ARQ_CUSTOS, JSON.stringify(custos, null, 2)); } catch (e) {}
  log("CUSTO TOTAL DO LIVRO " + c.nome + ": US$ " + c.usd.toFixed(4) + " em " + c.trechos +
    " trecho(s)" + (c.modelo ? " · modelo " + c.modelo : "") + ".");
}

const esperar = ms => new Promise(r => setTimeout(r, ms));
const hora = () => new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" });
// Último trecho gravado nesta execução e se houve pausa depois dele (para não perder a conclusão do livro).
let ultimoGravado = null;
let pausaDepois = false;
const log = texto => {
  if (/^LIVRO PAUSADO/.test(texto)) pausaDepois = true;
  console.log("[" + hora() + "]" + (ADM ? " [" + ADM + "]" : "") + " " + texto);
};

function erro(tipo, mensagem) {
  return Object.assign(new Error(mensagem), { tipo });
}


/* ---------- Ponte com o Apps Script ---------- */

// "gravar" escreve no Doc: se a resposta se perder, o texto pode já estar lá.
// Por isso ele NUNCA é reenviado às cegas (reenviar duplicaria o trecho no Doc).
const ACOES_QUE_ESCREVEM = new Set(["gravar"]);

async function ponte(acao, dados = {}) {
  for (let tentativa = 1; tentativa <= 10; tentativa++) {
    const inicioChamada = Date.now();
    try {
      const r = await fetch(PONTE_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ token: PONTE_TOKEN, acao, adm: ADM, ...dados }),
        redirect: "follow",
        // O Apps Script responde em segundos; às vezes a resposta se perde no caminho e a conexão
        // fica pendurada. Leitura e conferência desistem em 2 min e tentam de novo; a gravação espera mais.
        signal: AbortSignal.timeout(ACOES_QUE_ESCREVEM.has(acao) ? 290000 : 120000)
      });

      const texto = await r.text();
      let json;
      try {
        json = JSON.parse(texto);
      } catch {
        // Página de erro do Google: mostra só o texto legível (a mensagem do erro).
        const legivel = texto.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
        throw new Error("Resposta inesperada da ponte (HTTP " + r.status + "): " + legivel.slice(0, 400));
      }

      if (json.erro && json.tipo !== "OCUPADO") throw erro(json.tipo || "PONTE", json.erro);
      if (!json.erro) return json;

      log("Apps Script ocupado. Aguardando 1 min.");
    } catch (e) {
      if (e.tipo && e.tipo !== "OCUPADO" || tentativa === 10) throw e;
      if (ACOES_QUE_ESCREVEM.has(acao)) {
        throw erro("INCERTO", "a ponte falhou durante a gravação (" + e.message + "). O trecho pode já estar no Doc.");
      }
      const causa = e.cause ? " — " + (e.cause.code || e.cause.name || "") + " " + (e.cause.message || "") : "";
      log("Falha na ponte em \"" + acao + "\" depois de " + Math.round((Date.now() - inicioChamada) / 1000) + " s (" + e.message + causa.trimEnd() + "). Nova tentativa.");
      await esperar(15000); // falha de rede: tenta logo
      continue;
    }
    await esperar(60000);
  }
  throw erro("PONTE", "A ponte não respondeu.");
}


/* ---------- IA (OpenRouter) ---------- */

/** O modelo do CONFIG é DeepSeek? (só ele usa a escolha Baidu/DeepInfra) */
/** Modelo da Anthropic (Claude)? O cache do Claude precisa de marcação; no GPT é automático. */
const ehClaude = modelo => /anthropic\/|claude/i.test(String(modelo || ""));

function ehDeepSeek(modelo) {
  return /deepseek/i.test(String(modelo || ""));
}

/** Depois de cada trecho: se a Baidu saiu mais cara que a DeepInfra, usa a DeepInfra por 1 hora
 *  e depois testa a Baidu de novo. */
function escolherProvedor(modelo) {
  if (!ehDeepSeek(modelo)) return;
  const porMil = p => p && p.saida > 5000 ? 1000 * p.custo / p.saida : 0;
  const deepinfra = porMil(porProvedor.deepinfra);
  const baidu = porMil(porProvedor.baidu);

  if (deepinfra) regua = deepinfra;
  if (baidu > regua) {
    baiduCaraAte = Date.now() + 60 * 60 * 1000;
    log("Baidu cara agora (US$ " + baidu.toFixed(5) + " contra " + regua.toFixed(5) + " por mil tokens). DeepInfra pela próxima hora.");
  }

  const novo = Date.now() < baiduCaraAte ? "deepinfra" : "baidu";
  if (novo !== provedor) log("Provedor dos próximos trechos: " + (novo === "baidu" ? "Baidu (testando de novo)" : "DeepInfra") + ".");
  provedor = novo;
}

/** Nome do Secret da adm: "Ana Luiza" → "ANA_LUIZA"; a Isabela usa OPENROUTER_API_KEY. */
const nomeDaChave = adm => /^isabela$/i.test(String(adm).trim()) ? "OPENROUTER_API_KEY" : String(adm).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/** Chave da adm, ou a geral se não houver adm. */
function chaveDaAdm(adm) {
  if (!String(adm || "").trim() || nomeDaChave(adm) === "OPENROUTER_API_KEY") return OPENROUTER_API_KEY;
  return limpar(process.env[nomeDaChave(adm)]);
}
const CHAVE = chaveDaAdm(ADM);

async function chamarIA(config, instrucoes, mensagem, sessao) {
  for (let tentativa = 1; tentativa <= 5; tentativa++) {
    let r;

    try {
      r = await fetch(IA_URL, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + CHAVE,
          "Content-Type": "application/json",
          "x-session-id": sessao
        },
        body: JSON.stringify({
          model: config.modelo,
          messages: [
            // Claude: marca a skill + exemplos para o cache (sem isso, seriam cobrados inteiros em toda chamada).
            { role: "system", content: ehClaude(config.modelo)
              ? [{ type: "text", text: instrucoes, cache_control: { type: "ephemeral" } }]
              : instrucoes },
            { role: "user", content: mensagem }
          ],
          max_tokens: Number(config.maxTokens) || 32000,
          reasoning: { effort: config.esforco || "low" },
          session_id: sessao,
          // Só no DeepSeek: cache é por provedor; nas 2 primeiras tentativas fica só no escolhido
          // (espera e tenta de novo); o outro provedor entra só se o escolhido continuar fora do ar.
          // Outros modelos (ex.: GPT) usam o provedor padrão do OpenRouter, com cache automático.
          ...(ehDeepSeek(config.modelo) && {
            provider: {
              order: tentativa <= 2 ? [provedor] : provedor === "baidu" ? ["baidu", "deepinfra"] : ["deepinfra", "baidu"],
              allow_fallbacks: false
            }
          }),
          usage: { include: true }
        }),
        signal: AbortSignal.timeout(15 * 60 * 1000)
      });
    } catch (e) {
      log("IA sem resposta (" + e.message + "). Tentativa " + tentativa + ".");
      await esperar(20000 * tentativa);
      continue;
    }

    // A conexão pode cair no meio da resposta ("terminated"): tenta de novo aqui mesmo.
    let corpo;
    try {
      corpo = await r.text();
    } catch (e) {
      log("Conexão com a IA caiu no meio da resposta (" + e.message + "). Tentativa " + tentativa + ".");
      await esperar(20000 * tentativa);
      continue;
    }

    if (r.status === 200) {
      const json = JSON.parse(corpo);
      if (json.error) throw new Error("OpenRouter: " + JSON.stringify(json.error).slice(0, 300));

      const c = (json.choices || [])[0] || {};
      const texto = (c.message && c.message.content) || "";

      if (json.usage && json.usage.cost) gastoUS += json.usage.cost;
      if (json.usage) {
        tokensEntrada += json.usage.prompt_tokens || 0;
        tokensCache += (json.usage.prompt_tokens_details && json.usage.prompt_tokens_details.cached_tokens) || 0;
        tokensSaida += json.usage.completion_tokens || 0;

        const lidos = json.usage.prompt_tokens || 0;
        const doCache = (json.usage.prompt_tokens_details && json.usage.prompt_tokens_details.cached_tokens) || 0;
        const nome = String(json.provider || "?").toLowerCase();
        porProvedor[nome] = porProvedor[nome] || { custo: 0, saida: 0 };
        porProvedor[nome].custo += json.usage.cost || 0;
        porProvedor[nome].saida += json.usage.completion_tokens || 0;
        // Custo de cada chamada no registro, para saber qual etapa pesa mais.
        chamadasDoTrecho.push((json.provider || "?") + " " + (lidos ? Math.round(100 * doCache / lidos) : 0) + "% " +
          "US$ " + (json.usage.cost || 0).toFixed(4) + " (resposta " + (json.usage.completion_tokens || 0) + ")");
      }

      // Cortada por tamanho: devolve o que veio; quem chamou pede a continuação.
      if (c.finish_reason === "length") return { texto, cortado: true };
      if (c.finish_reason === "content_filter") throw erro("BLOQUEIO", "A IA recusou o trecho (filtro de conteúdo).");

      // Falha passageira do provedor: resposta vazia ou interrompida. Tenta de novo.
      if (!texto.trim() || c.finish_reason === "error") {
        log("IA devolveu resposta vazia (motivo: " + c.finish_reason + "). Tentativa " + tentativa + ".");
        await esperar(30000 * tentativa);
        continue;
      }

      return { texto, cortado: false };
    }

    if (r.status === 402) throw erro("COTA", "Créditos do OpenRouter esgotados" + (ADM ? " da " + ADM : "") + ".");
    if (r.status === 401) throw erro("COTA", "Chave do OpenRouter recusada. Confira o Secret " + (ADM ? nomeDaChave(ADM) : "OPENROUTER_API_KEY") + ".");

    // 404 "sem provedor disponível" = a Baidu está fora agora: trata como ocupada.
    if (r.status === 429 || r.status >= 500 || (r.status === 404 && /endpoint|provider/i.test(corpo))) {
      log("IA ocupada (HTTP " + r.status + "). Tentativa " + tentativa + ".");
      await esperar(30000 * tentativa);
      continue;
    }

    throw new Error("IA HTTP " + r.status + ": " + corpo.slice(0, 500));
  }

  throw erro("INDISPONIVEL", "A IA não respondeu depois de 5 tentativas.");
}


/* ---------- Leitura da resposta (igual ao Trechos.gs) ---------- */

/**
 * Pontuação de diálogo no padrão SB:
 * - travessão de fala é sempre "—" (troca "–", "―", "−" e "-" usados no lugar dele);
 * - travessão colado em palavra vira reticências ("eu—e—não sei" → "eu… e… não sei").
 */
function corrigirPontuacao(texto) {
  let t = texto.replace(/^(\*{0,3})[–―−-]\s*/, "$1— ");

  // Dentro da fala (bloco que começa com travessão), o intercalado também vira "—".
  if (/^\*{0,3}— /.test(t)) t = t.replace(/\s[–―−-]\s/g, " — ");

  return t
    .replace(/(\p{L})[—–](?=\p{L})/gu, "$1… ")
    .replace(/(\p{L})[—–](?=$|[”"*?!.,])/gu, "$1…");
}


/**
 * "# Capítulo 1" → { nivel: 1, texto: "Capítulo 1" }. Sem "#", nivel 0 (texto comum).
 * Aceita as variações que a IA às vezes devolve: "**## Penny**", "##Penny", "\\#\\# Penny".
 */
function separarTitulo(texto) {
  const t = texto.replace(/\\#/g, "#");
  const m = t.match(/^[*_]*\s*(#{1,6})\s*(.+)$/);
  return m
    ? { nivel: Math.min(m[1].length, 4), texto: corrigirPontuacao(m[2].replace(/^[*_]+|[*_]+$/g, "").trim()) }
    : { nivel: 0, texto: corrigirPontuacao(texto) };
}

/** "# Capítulo 2 ## Penny" na mesma linha → dois títulos. */
function partesDaLinha(texto) {
  return /^[*_]*\s*\\?#/.test(texto) ? texto.split(/\s+(?=\\?#{1,6}\s*\S)/) : [texto];
}


/** Texto comparável: sem maiúsculas, pontuação, travessões e marcas de itálico. */
function normalizarTexto(t) {
  return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Dois textos normalizados são o mesmo parágrafo? Iguais, ou (a partir de 12 palavras)
 * tamanhos parecidos e pelo menos 85% das palavras em comum: pega a cópia que a IA
 * reescreveu com pequenas diferenças. Fala curta nunca conta.
 */
function quaseIguais(a, b) {
  const pa = a ? a.split(" ") : [];
  const pb = b ? b.split(" ") : [];
  if (Math.min(pa.length, pb.length) < 6) return false;
  if (a === b) return true;
  if (Math.min(pa.length, pb.length) < 12) return false;

  const razao = pa.length / pb.length;
  if (razao < 0.75 || razao > 1.33) return false;

  const conta = lista => lista.reduce((m, w) => m.set(w, (m.get(w) || 0) + 1), new Map());
  const ca = conta(pa), cb = conta(pb);
  let comuns = 0;
  ca.forEach((q, w) => { comuns += Math.min(q, cb.get(w) || 0); });
  return comuns / Math.max(pa.length, pb.length) >= 0.85;
}


/**
 * O original em inglês também repete o texto?
 * - parágrafos diferentes com o mesmo texto, ou um contido no outro
 *   ("Did Adrik order…?" e depois "I repeat the question: Did Adrik order…?");
 * - ou o mesmo parágrafo com uma frase que aparece duas vezes dentro dele.
 */
function originalRepete(en, numA, numB) {
  const a = normalizarTexto(regras.textoEN(en, numA));
  const b = normalizarTexto(regras.textoEN(en, numB));
  const contido = (x, y) => x.split(" ").length >= 6 && (" " + y + " ").includes(" " + x + " ");

  if (numA !== numB) return quaseIguais(a, b) || contido(a, b) || contido(b, a);

  const frases = regras.textoEN(en, numA).split(/(?<=[.!?…]["”’]?)\s+/).map(normalizarTexto)
    .filter(f => f.split(" ").length >= 6);
  return new Set(frases).size < frases.length;
}


/**
 * Remove parágrafo repetido pela IA na mesma resposta.
 * Repetição que existe no ORIGINAL é mantida: se os dois parágrafos do inglês também
 * se repetem ("Did Adrik order the hit…?" duas vezes), a tradução repete também.
 * Se a cópia ocupou o número de outro parágrafo, esse número fica faltando e é
 * pedido de novo pela conferência, como qualquer parágrafo faltando.
 */
function semDuplicados(blocos, en) {
  const vistos = [];
  const saida = blocos.filter(b => {
    const n = normalizarTexto(b.texto);
    const palavras = n ? n.split(" ").length : 0;
    if (palavras < 6) return true; // fala curta ("— Sim.") pode se repetir de verdade

    const anterior = vistos.find(v => quaseIguais(v.n, n));
    vistos.push({ n, num: b.num });
    if (!anterior) return true;

    // Repetição do próprio livro: o inglês também repete. Fica.
    return originalRepete(en, anterior.num, b.num);
  });

  if (saida.length < blocos.length) log("Parágrafo repetido pela IA removido (" + (blocos.length - saida.length) + ").");
  return saida;
}


/**
 * Comentário da IA não é texto do livro e NUNCA vai para o Doc: "Observações:", "parágrafo inteiro corrigido",
 * "Parágrafo 12: o original…", "Nota:", "MOTIVO:". Vai para o glossário, na seção de pontos para conferir.
 */
const NOTA_DA_IA = /^[\s*_>•—–-]*(observa[çc](ão|ões)|notas?\s*(da\s+\S+\s*)?[:(]|obs\.?\s*:|coment[áa]rios?\s*:|par[áa]grafo\s+(\d+|inteiro)|§\s*\d+\s*[:(]|motivo\s*:)/i;
const notasDaIA = []; // do trecho atual; viram itens [G] CONFERIR no fim de traduzirTrecho

function guardarNota(num, texto) {
  const t = String(texto).replace(/[*_]/g, "").replace(/^[\s>•—–-]+/, "").trim();
  if (t.length < 12 || /^observa[çc](ão|ões)\s*:?$/i.test(t)) return;
  if (!notasDaIA.some(n => n.texto === t)) notasDaIA.push({ num, texto: t.slice(0, 300) });
  log("Comentário da IA fora do texto, não gravado no Doc (vai para o glossário): \"" + t.slice(0, 80) + "\"");
}

function lerResposta(texto, en) {
  const blocos = [];
  let emNotas = false; // depois de "Observações:", tudo sem número é comentário

  String(texto || "").replace(/^```.*$/gm, "").split(/\r?\n/).forEach(linha => {
    const l = linha.trim();
    if (!l || /^\[[GF]\]/i.test(l)) return; // glossário e formato são lidos à parte

    const m = l.match(/^\[(\d+)\]\s*(.*)$/);
    const ultimo = blocos.length ? blocos[blocos.length - 1].num : null;

    // Bloco numerado só é comentário se não for fala (fala começa com travessão).
    if (m && !/^[*_]*—/.test(m[2]) && NOTA_DA_IA.test(m[2])) { guardarNota(Number(m[1]), m[2]); return; }
    if (m) emNotas = false;
    else if (emNotas || NOTA_DA_IA.test(l)) {
      emNotas = emNotas || /^[\s*_—–-]*(observa[çc](ão|ões)|notas?)\b[^.!?]*:?\s*\**\s*$/i.test(l);
      guardarNota(ultimo, l);
      return;
    }

    if (m) {
      if (m[2].trim()) partesDaLinha(m[2].trim()).forEach(p => blocos.push({ num: Number(m[1]), ...separarTitulo(p) }));
    } else if (blocos.length) {
      partesDaLinha(l).forEach(p => blocos.push({ num: blocos[blocos.length - 1].num, ...separarTitulo(p) }));
    }
  });

  // Autocorreções já na leitura: a conferência 3B não gasta chamada com o que o código corrige sozinho
  // (travessão dentro do itálico, linha repetida, fala do mesmo personagem dividida).
  return en ? regras.autocorrigir(semDuplicados(blocos, en), en) : blocos;
}


function lerGlossario(texto) {
  const itens = [];

  String(texto || "").split(/\r?\n/).forEach(linha => {
    // [G] SEÇÃO | inglês | decisão | nº do parágrafo | observação
    const m = linha.trim().match(/^\[G\]\s*(.+)$/i);
    if (!m) return;
    const c = m[1].split("|").map(x => x.trim());
    if (c.length < 3 || !c[1]) return;
    const num = (c[3] || "").match(/\d+/);
    itens.push({ secao: c[0], termo: c[1], decisao: c[2], num: num ? Number(num[0]) : 0, obs: c.slice(num ? 4 : 3).join(" | ") });
  });

  return itens;
}


/**
 * Linhas "[F] 12-15 | CARTA" e "[F] 22 | MSG | narrador": o que cada parágrafo do original é.
 * Junta em formato[num] = { tipo, narrador }; vale a primeira marcação de cada parágrafo
 * (a da tradução inteira, que viu a cena toda). A formatação é aplicada pela ponte.
 */
function lerFormato(texto, formato) {
  String(texto || "").split(/\r?\n/).forEach(linha => {
    const m = linha.trim().match(/^\[F\]\s*(\d+)(?:\s*-\s*(\d+))?\s*\|\s*([A-Za-zÇç]+)\s*(?:\|\s*(.+))?$/i);
    if (!m) return;
    const tipo = m[3].toUpperCase().replace("Ç", "C");
    if (!["CARTA", "CABECALHO", "MSG"].includes(tipo)) return;

    const de = Number(m[1]);
    const ate = Math.min(Number(m[2] || m[1]), de + 200);
    const narrador = tipo === "MSG" && m[4] ? /narrador/i.test(m[4]) : null;
    for (let k = de; k <= ate; k++) if (!formato[k]) formato[k] = { tipo, narrador };
  });
  return formato;
}


/* ---------- Ciclo de um trecho (mesmas regras da skill) ---------- */

function melhorOuIgual(nova, atual) {
  if (nova.grave !== atual.grave) return !nova.grave;
  if (nova.falta !== atual.falta) return nova.falta < atual.falta;
  return nova.alertas <= atual.alertas;
}


async function traduzirTrecho(item) {
  const sessao = "sb-" + item.originalId;
  const glossario = [];
  const formato = {};
  notasDaIA.length = 0;

  // Expressões do original que costumam virar calco: a orientação vai junto, só quando aparecem.
  const dicas = regras.dicasDoTrecho(item.en);
  if (dicas) item.pedido += dicas;
  const n = item.en.length;
  const versao = blocos => blocos.map(b => "[" + b.num + "] " + b.texto).join("\n");

  // Pede à IA e, se a resposta vier cortada por tamanho, continua de onde parou:
  // guarda só os parágrafos completos e pede o resto, sem cortar parágrafo no meio.
  const pedir = async (mensagem, de = 1, ate = n) => {
    const blocos = [];
    let inicio = de;
    let fim = ate;

    for (let parte = 1; parte <= 8; parte++) {
      const msg = inicio === de && fim === ate ? mensagem : mensagem +
        "\n\n=== CONTINUAÇÃO ===\nOs parágrafos de [" + de + "] a [" + (inicio - 1) + "] já foram recebidos. " +
        "Devolva SOMENTE de [" + inicio + "] a [" + fim + "], no mesmo formato, sem repetir os anteriores.";

      const r = await chamarIA(item.config, item.instrucoes, msg + regras.lembreteFinal(), sessao);
      glossario.push(...lerGlossario(r.texto));
      lerFormato(r.texto, formato);

      let novos = lerResposta(r.texto, item.en).filter(b => b.num >= inicio && b.num <= fim);

      // O último parágrafo de uma resposta cortada pode estar pela metade: descarta.
      if (r.cortado && novos.length) {
        const ultimo = novos[novos.length - 1].num;
        novos = novos.filter(b => b.num !== ultimo);
      }

      blocos.push(...novos);
      const recebidoAte = novos.length ? novos[novos.length - 1].num : inicio - 1;

      if (!r.cortado) {
        if (fim === ate) return blocos;
        inicio = Math.max(recebidoAte, fim) + 1; // terminou a metade pedida; segue para o resto
        fim = ate;
        continue;
      }

      if (recebidoAte >= inicio) {
        log("Resposta longa: recebido até [" + recebidoAte + "] de [" + ate + "]. Continuando de onde parou.");
        inicio = recebidoAte + 1;
      } else {
        // Nada completo veio: pede metade do que falta.
        if (fim <= inicio) throw erro("LONGO", "Um único parágrafo passou do limite de resposta da IA.");
        fim = inicio + Math.floor((fim - inicio) / 2);
        log("Resposta longa sem parágrafo completo. Pedindo de [" + inicio + "] a [" + fim + "].");
      }
    }

    throw erro("LONGO", "A resposta continuou cortada depois de 8 partes.");
  };

  // Na conferência, o inglês vai sem o possessivo dos nomes ("Hawk’s" → "Hawk"): o português escreve
  // "de Hawk" e a conferência acusava "Hawk’s ausente" à toa. Só para conferir; a tradução usa o original.
  const enConferencia = item.en.map(p => typeof p === "string" ? regras.semPossessivo(p)
    : p && (p.texto || p.text) ? { ...p, ...(p.texto ? { texto: regras.semPossessivo(p.texto) } : { text: regras.semPossessivo(p.text) }) } : p);
  const conferir = blocos => ponte("conferir", { en: enConferencia, blocos, nomes: item.nomes });

  // Troca só os parágrafos que voltaram; o resto fica como estava (a ordem dentro do mesmo § se mantém).
  const trocar = (atuais, corrigidos) => {
    const recebidos = new Set(corrigidos.map(b => b.num));
    return atuais.filter(b => !recebidos.has(b.num)).concat(corrigidos).sort((a, b) => a.num - b.num);
  };

  // Números de parágrafo citados num relatório da checagem ("§12" ou "[12]").
  const apontados = texto => {
    const nums = new Set();
    String(texto || "").replace(/(?:§|\[)\s*(\d+)/g, (_, k) => {
      k = Number(k);
      if (k >= 1 && k <= n) nums.add(k);
    });
    return [...nums].sort((a, b) => a - b);
  };

  // Correção: a IA recebe o mesmo contexto de antes (skill, pedido e versão atual inteira),
  // mas reescreve só os parágrafos apontados. Se o relatório não citar parágrafos,
  // ou citar mais da metade, pede o trecho completo, como antes.
  const revisar = async (atuais, titulo, relatorio, orientacao) => {
    const base = item.pedido +
      "\n\n=== SUA VERSÃO ATUAL ===\n" + versao(atuais) +
      "\n\n=== " + titulo + " APONTOU ===\n" + relatorio +
      "\n\n" + orientacao;
    const nums = apontados(relatorio);

    if (!nums.length || nums.length > n / 2) {
      return pedir(base + " Devolva o trecho COMPLETO, de [1] a [" + n + "].");
    }

    log(titulo + ": reescrevendo só §" + nums.join(", §") + ".");
    const quer = new Set(nums);
    const r = await chamarIA(item.config, item.instrucoes, base + regras.lembreteFinal() +
      "\n\n=== NESTA RESPOSTA ===\nDevolva SOMENTE os parágrafos " + nums.map(k => "[" + k + "]").join(", ") +
      ", completos, no formato [número] texto. Não repita os demais.", sessao);

    glossario.push(...lerGlossario(r.texto));
    lerFormato(r.texto, formato);
    return trocar(atuais, lerResposta(r.texto, item.en).filter(b => quer.has(b.num)));
  };

  let blocos = await pedir(item.pedido);
  let c = await conferir(blocos);
  let rodadas = 0;

  // 3B: aqui só o grave (parágrafo faltando), até o limite do Config. Alerta simples (🟨) vai
  // junto para a revisão de fidelidade, que já relê o trecho com o inglês: uma chamada a menos.
  while (c.grave && rodadas < item.config.rodadas) {
    rodadas++;

    const novos = await revisar(blocos, "CHECAGEM MECÂNICA (3B)", c.textoConferencia,
      "Confira cada ponto com o original. Traduza o que faltou e insira no lugar certo; " +
      "corrija perda, acréscimo ou erro; mantenha o que, conferido, estiver correto.");

    const nova = await conferir(novos);
    if (!melhorOuIgual(nova, c)) break;

    blocos = novos;
    c = nova;
  }

  // Parágrafo faltando: pede só os que faltaram (barato), até 3 vezes, e encaixa no lugar.
  const faltando = lista => {
    const tem = new Set(lista.map(b => b.num));
    const f = [];
    for (let k = 1; k <= n; k++) if (!tem.has(k)) f.push(k);
    return f;
  };

  for (let tentativa = 1; tentativa <= 3 && faltando(blocos).length; tentativa++) {
    const faltam = faltando(blocos);
    log("Faltaram " + faltam.length + " parágrafo(s): §" + faltam.join(", §") + ". Pedindo só esses (tentativa " + tentativa + ").");

    const pedido = "=== PARÁGRAFOS QUE FICARAM DE FORA ===\n" +
      "Traduza SOMENTE os parágrafos abaixo, completos, seguindo todas as regras. " +
      "Devolva cada um no formato [número] texto, com o mesmo número do original.\n\n" +
      faltam.map(k => "[" + k + "] " + regras.textoEN(item.en, k)).join("\n\n");

    const r = await chamarIA(item.config, item.instrucoes, pedido + regras.lembreteFinal(), sessao);
    const quer = new Set(faltam);
    const novos = lerResposta(r.texto, item.en).filter(b => quer.has(b.num));
    if (!novos.length) continue;

    blocos = blocos.concat(novos).sort((a, b) => a.num - b.num); // a ordem dentro do mesmo § se mantém
    c = await conferir(blocos);
  }

  if (faltando(blocos).length) {
    throw erro("FALTA", "Ainda faltam os parágrafos §" + faltando(blocos).join(", §") + " depois de 3 tentativas.");
  }

  // Aceita a versão nova se não piorar a 3B. Se piorar, aproveita parágrafo por parágrafo:
  // fica a versão nova só onde a conferência continuou 🟩/⬜ (ou igual à de antes).
  const aceitarSeMelhor = async (novos, nome) => {
    const nova = await conferir(novos);
    if (!nova.grave && nova.alertas <= c.alertas) {
      log(nome + " aceito: estilo de " + c.alertasEstilo + " para " + nova.alertasEstilo + " pendência(s).");
      blocos = novos;
      c = nova;
      return;
    }

    const antes = Array.from(c.barra || "");
    const depois = Array.from(nova.barra || "");
    const bons = new Set();
    for (let k = 1; k <= n; k++) {
      const d = depois[k - 1];
      if (d === "🟩" || d === "⬜" || d === antes[k - 1]) bons.add(k);
    }

    const mistura = blocos.filter(b => !bons.has(b.num))
      .concat(novos.filter(b => bons.has(b.num)))
      .sort((x, y) => x.num - y.num);
    const conf = await conferir(mistura);

    if (bons.size && !conf.grave && conf.alertas <= c.alertas) {
      log(nome + " aceito em parte: estilo de " + c.alertasEstilo + " para " + conf.alertasEstilo + " pendência(s).");
      blocos = mistura;
      c = conf;
    } else {
      log(nome + " descartado (piorava a conferência).");
    }
  };

  // Refino editorial + 3C numa chamada só: segunda leitura com o inglês ao lado, já
  // levando as pendências de estilo da 3C. Volta só o que mudou.
  // Motivos da revisão por parágrafo: a trava de conteúdo usa para não desfazer uma correção.
  const motivosRevisao = new Map();
  if (!c.grave) {
    // Refino + revisão de fidelidade na MESMA chamada, em todo livro.
    // Pares EN/PT lado a lado, com a instrução de revisão primeiro. (Começar pelo pedido da tradução,
    // para aproveitar cache, fazia a IA retraduzir o trecho inteiro, e o cache nem pegava.)
    const pares = [];
    for (let k = 1; k <= n; k++) {
      pares.push("[" + k + "] EN: " + regras.textoEN(item.en, k) + "\n[" + k + "] PT: " +
        blocos.filter(b => b.num === k).map(b => (b.nivel ? "#".repeat(b.nivel) + " " : "") + b.texto).join("\n"));
    }
    // "medium" só aqui, e só para fidelidade: o estilo saiu do refino (vai para a 3C, em "low").
    const config = { ...item.config, esforco: "medium" };
    const alertas3B = c.alertas
      ? "\n\n=== PONTOS DA CHECAGEM MECÂNICA (3B) ===\nConfira cada um com o inglês. Se for corte, acréscimo ou erro real, corrija (com MOTIVO). " +
        "Se, conferido, estiver certo, não mexa.\n" + c.textoConferencia
      : "";
    // Pendências de estilo (3C) na mesma chamada: a 3C separada lia o trecho inteiro de novo.
    const estilo3C = c.alertasEstilo
      ? "\n\n=== PENDÊNCIAS DE ESTILO (3C) ===\nSó nestes parágrafos e só o problema apontado, sem perder nem acrescentar conteúdo (MOTIVO: estilo — …). " +
        "Em fala de personagem, gerúndio e \"estar + gerúndio\" ficam (\"O que você está fazendo?\" é o natural): só mexa na narração.\n" + c.textoEstilo
      : "";
    const pedidoRefino = regras.REFINO + alertas3B + estilo3C + "\n\n" + pares.join("\n\n") +
      "\n\n=== LEMBRE ===\nVocê está REVISANDO, não traduzindo: a tradução já está pronta. Primeira linha CENA:; depois só os parágrafos com erro real ou com pendência de estilo listada, cada um seguido de MOTIVO:. Sem nada a corrigir: NENHUM.";
    // Se a IA devolver o trecho inteiro sem MOTIVO (retraduziu em vez de revisar), pede a revisão de novo
    // uma única vez, com o aviso no topo. Antes, a resposta era descartada e a revisão de fidelidade se perdia.
    const avisoRetraducao = "=== ATENÇÃO ===\nNa tentativa anterior você devolveu o trecho inteiro, sem MOTIVO. " +
      "NÃO retraduza. Devolva SOMENTE os parágrafos que precisam de correção, cada um seguido da linha MOTIVO:. " +
      "Parágrafo sem MOTIVO é descartado.\n\n";
    const motivos = motivosRevisao;
    let r, corrigidos = [];
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      motivos.clear();
      r = await chamarIA(config, item.instrucoes, (tentativa > 1 ? avisoRetraducao : "") + pedidoRefino, sessao);
      let atual = null;
      const texto = r.texto.split(/\r?\n/).map(linha => {
        // Aceita MOTIVO com negrito/itálico ("**MOTIVO:**"), marcador de lista e travessão no lugar dos dois-pontos.
        const l = linha.trim().replace(/[*_]/g, "").replace(/^[-•]\s*/, "");
        if (/^CENA\s*:/i.test(l)) return null;
        const num = l.match(/^\[(\d+)\]/);
        if (num) atual = Number(num[1]);
        const m = l.match(/^MOTIVO\s*[:—–-]\s*(.+)$/i);
        if (m) { if (atual) motivos.set(atual, m[1].trim()); return null; }
        // MOTIVO na mesma linha do parágrafo: "[12] texto… MOTIVO: sentido — …"
        const junto = num && linha.match(/^(.*?)\s*[(\[]?\**MOTIVO\**\s*[:—–-]\s*(.+?)[)\]]?\s*$/);
        if (junto && junto[1].trim()) { motivos.set(atual, junto[2].replace(/[*_]/g, "").trim()); return junto[1]; }
        return linha;
      }).filter(l => l !== null)
        .join("\n").replace(/^\[\d+\]\s*EN:.*$/gm, "").replace(/^(\[\d+\])\s*PT:\s*/gm, "$1 ");
      const todos = regras.autocorrigir(lerResposta(texto, item.en));
      corrigidos = todos.filter(b => motivos.has(b.num));
      const semMotivo = [...new Set(todos.filter(b => !motivos.has(b.num)).map(b => b.num))];
      const retraduziu = !corrigidos.length && n >= 10 && semMotivo.length >= n * 0.6;
      if (retraduziu && tentativa === 1 && !r.cortado) {
        log("Refino retraduziu o trecho em vez de revisar (" + semMotivo.length + " parágrafos sem MOTIVO). Pedindo a revisão de novo.");
        continue;
      }
      if (semMotivo.length) log("Refino: " + semMotivo.length + " parágrafo(s) reescrito(s) sem MOTIVO, descartado(s).");
      break;
    }

    if (corrigidos.length && !r.cortado) {
      const nums = [...new Set(corrigidos.map(b => b.num))];
      log("Revisão de fidelidade: corrigiu §" + nums.join(", §") + "." +
        nums.map(k => "\n   §" + k + ": " + motivos.get(k)).join(""));
      await aceitarSeMelhor(trocar(blocos, corrigidos), "Refino");
    } else {
      log(r.cortado ? "Refino descartado (resposta cortada)." : "Refino: nada a mudar.");
    }

    // Reserva: se a revisão não aproveitou nada e ainda há alerta da 3B, corrige como antes.
    if (!corrigidos.length && c.alertas && !c.grave) {
      const novos = await revisar(blocos, "CHECAGEM MECÂNICA (3B)", c.textoConferencia,
        "Confira cada ponto com o original. Traduza o que faltou e insira no lugar certo; " +
        "corrija perda, acréscimo ou erro; mantenha o que, conferido, estiver correto.");
      const nova = await conferir(novos);
      if (melhorOuIgual(nova, c)) { blocos = novos; c = nova; }
    }
  }

  // 3C separada só de reserva: o estilo já vai na revisão; ela roda se ainda sobrar muita pendência.
  if (!c.grave && c.alertasEstilo > 15) {
    const novos = await revisar(blocos, "CHECAGEM DE ESTILO (3C)", c.textoEstilo,
      "Reescreva só o que for vício de estilo (seções 6A e 6B), sem perder nem acrescentar conteúdo.");
    await aceitarSeMelhor(novos, "3C");
  }

  // Trava das regras SB: confere por código e manda corrigir só os parágrafos que quebraram alguma regra.
  blocos = regras.autocorrigir(blocos, item.en);
  let violacoes = regras.checarRegras(blocos, item.en);

  for (let rodada = 1; violacoes.length && rodada <= 2; rodada++) {
    const nums = new Set(violacoes.map(v => v.num));
    const pedido = "=== CORREÇÃO DE REGRAS SB ===\n" +
      "Reescreva SOMENTE os parágrafos abaixo, corrigindo a regra indicada em cada um, sem perder nem acrescentar conteúdo. " +
      "Devolva cada um no formato [número] texto.\n\n" +
      violacoes.map(v =>
        "ORIGINAL [" + v.num + "] " + regras.textoEN(item.en, v.num) + "\n" +
        "SUA VERSÃO:\n" + versao(blocos.filter(b => b.num === v.num)) + "\n" +
        "CORRIJA: " + v.instrucoes.join(" ")
      ).join("\n\n");

    const r = await chamarIA(item.config, item.instrucoes, pedido, sessao);
    const corrigidos = regras.autocorrigir(lerResposta(r.texto, item.en).filter(b => nums.has(b.num)));
    const novos = trocar(blocos, corrigidos);

    const nova = await conferir(novos);
    const novasViolacoes = regras.checarRegras(novos, item.en);
    if (nova.grave || nova.falta > c.falta || novasViolacoes.length > violacoes.length) break;

    blocos = novos;
    c = nova;
    violacoes = novasViolacoes;
  }

  // TRAVA DE CONTEÚDO: fala ou frase perdida nunca é gravada.
  // Se as correções não resolveram, traduz esses parágrafos de novo, do zero (até 2 vezes).
  // Se ainda faltar, o trecho não é gravado: refaz o trecho inteiro e, depois, pausa o livro.
  const criticas = lista => lista.filter(v => v.criticas && v.criticas.length);
  for (let tentativa = 1; tentativa <= 2 && criticas(violacoes).length; tentativa++) {
    const ruins = criticas(violacoes);
    log("TRAVA DE CONTEÚDO: " + ruins.map(v => "§" + v.num + " (" + v.criticas.join(", ") + ")").join("; ") +
      ". Traduzindo esses parágrafos de novo, do zero (tentativa " + tentativa + ").");

    const pedido = "=== PARÁGRAFOS COM CONTEÚDO PERDIDO ===\n" +
      "A tradução destes parágrafos perdeu fala, frase, gesto ou reação do original. " +
      "Traduza cada um DE NOVO, do zero, frase por frase, com todo o conteúdo do inglês e seguindo todas as regras. " +
      "Devolva cada um no formato [número] texto, com o mesmo número do original.\n\n" +
      ruins.map(v => "[" + v.num + "] " + regras.textoEN(item.en, v.num) + "\nPROBLEMA: " +
        v.instrucoes.join(" ") +
        "\nVERSÃO ATUAL (referência; recupere o que falta sem desfazer o que está certo): " +
        blocos.filter(b => b.num === v.num).map(b => b.texto).join(" / ") +
        (motivosRevisao.has(v.num) ? "\nA REVISÃO JÁ CORRIGIU ESTE PONTO, MANTENHA: " + motivosRevisao.get(v.num) : "")
      ).join("\n\n");

    const r = await chamarIA(item.config, item.instrucoes, pedido + regras.lembreteFinal(), sessao);
    const quer = new Set(ruins.map(v => v.num));
    const corrigidos = regras.autocorrigir(lerResposta(r.texto, item.en).filter(b => quer.has(b.num)));
    if (!corrigidos.length) continue;

    const novos = trocar(blocos, corrigidos);
    const novasViolacoes = regras.checarRegras(novos, item.en);
    if (criticas(novasViolacoes).length < ruins.length) {
      blocos = novos;
      violacoes = novasViolacoes;
      c = await conferir(blocos);
    }
  }

  // Mostra o original e a tradução do parágrafo que travou, para conferir no log.
  const mostrar = v => "\n   EN §" + v.num + ": " + regras.textoEN(item.en, v.num) +
    "\n   PT §" + v.num + ": " + blocos.filter(b => b.num === v.num).map(b => b.texto).join(" / ");

  // Fala perdida é certeira: o trecho não é gravado (refaz o trecho inteiro e, depois, pausa o livro).
  const textoPT = num => blocos.filter(b => b.num === num).map(b => b.texto).join("\n");
  const todasFalas = criticas(violacoes).filter(v => v.criticas.includes("fala perdida"));
  // Só pausa quando a perda é certa. Na dúvida (1 fala a menos, tamanho normal), grava e avisa:
  // pausar o livro por alarme falso para a fila inteira.
  const falas = todasFalas.filter(v => regras.falaPerdidaCerta(textoPT(v.num), regras.textoEN(item.en, v.num)));
  // Parágrafos que a revisora precisa conferir: vão marcados com marca-texto no Doc da tradução.
  const paraConferir = new Set();
  todasFalas.filter(v => !falas.includes(v)).forEach(v => paraConferir.add(v.num) &&
    log("⚠️ CONFERIR À MÃO: §" + v.num + " pode ter perdido uma fala (ou eram só aspas de expressão). Gravado." + mostrar(v)));
  violacoes = violacoes.filter(v => !todasFalas.includes(v) || falas.includes(v));
  if (falas.length) {
    // Já foi traduzido do zero 2 vezes: refazer o trecho inteiro só gasta crédito. Pausa direto.
    throw Object.assign(erro("FALTA", "Fala perdida em " + falas.map(v => "§" + v.num).join(", ") +
      " depois de todas as correções. Nada foi gravado." + falas.map(mostrar).join("")), { semRefazer: true });
  }

  // "Trecho cortado" é medido pelo tamanho e pode ser alarme falso (texto que encurta naturalmente).
  // Depois de duas traduções do zero, grava e avisa no log com o original ao lado, para conferir à mão.
  criticas(violacoes).forEach(v => paraConferir.add(v.num) && log("⚠️ CONFERIR À MÃO: §" + v.num + " ficou bem mais curto que o original mesmo traduzido do zero." + mostrar(v)));

  // Títulos: o nível do original vale sempre; sem nível no original, vale o que a IA reconheceu.
  blocos = regras.ajustarTitulos(blocos, item.en);

  const pendentes = violacoes.map(v => "§" + v.num + " (" + v.regras.join(", ") + ")");
  const regrasPendentes = violacoes.map(v => ({ num: v.num, regras: v.regras }));
  // Comentários que a IA escreveu fora do texto: entram no glossário (pontos para a revisora conferir).
  notasDaIA.forEach(n => glossario.push({ secao: "CONFERIR", termo: n.texto, decisao: "comentário da IA na revisão; não entrou no texto", num: n.num || 0, obs: "" }));

  return { blocos, rodadas, glossario, formato, pendentes, regrasPendentes, conferir: [...paraConferir] };
}


/* ---------- Gravação no Doc ---------- */

const temLetra = t => /[\p{L}\p{N}]/u.test(String(t || ""));

/**
 * O Google Docs recusa texto vazio ("Cannot insert an empty text element") e, com isso,
 * o trecho inteiro não é gravado. Antes de gravar:
 * - tira marcas de negrito/itálico sem nada dentro ("****", "** **");
 * - tira o itálico de bloco só com pontuação ("*?*" → "?"), que o Docs recusa;
 * - descarta bloco vazio, ou só com símbolos quando o original tem texto
 *   (separador de cena do original, como "* * *", passa intacto).
 */
function prepararParaGravar(blocos, en) {
  return blocos.filter(b => {
    let t = String(b.texto || "");
    if (temLetra(t)) t = t.replace(/\*{4,6}/g, "").replace(/(^|\s)\*{2,3}\s+\*{2,3}(?=\s|$)/g, "$1").replace(/\s{2,}/g, " ").trim();
    // Só pontuação em itálico ("*?*", "*…*"): o Docs não aceita; vai sem as marcas ("?").
    // Separador de cena ("***", "* * *") não muda.
    else t = t.replace(/^(\*{1,3})([^*\s][^*]*)\1$/, "$2");
    b.texto = t;

    const separador = !temLetra(regras.textoEN(en, b.num)) && t.trim();
    if (temLetra(t) || separador) return true;
    log("Bloco vazio no §" + b.num + " (\"" + String(t).slice(0, 20) + "\") descartado antes de gravar.");
    return false;
  });
}

/** Erro do Google Docs causado pelo conteúdo: gravar de novo daria o mesmo erro. */
const erroDeConteudo = msg => /empty text element|range should not be empty|invalid argument|index \d+ must be/i.test(msg);

/** Para o log: blocos com marca de itálico/negrito sem par ou sem letras (suspeitos). */
function suspeitos(blocos) {
  return blocos.filter(b => (String(b.texto).match(/\*/g) || []).length % 2 || !temLetra(b.texto))
    .map(b => "§" + b.num + ": " + String(b.texto).slice(0, 60)).join(" | ");
}


/* ---------- Motor ---------- */

const ESPERA_ERRO_MS = 10 * 60 * 1000;
const restante = () => LIMITE_MS - (Date.now() - INICIO);

/** Espera 10 minutos (ou o que faltar da execução) antes de tentar de novo. */
async function esperarETentar(motivo) {
  const ms = Math.min(ESPERA_ERRO_MS, Math.max(restante(), 0));
  log(motivo + " Tentando de novo em " + Math.round(ms / 60000) + " min.");
  await esperar(ms);
}

/** Avisa o GitHub para começar a próxima execução logo depois desta. */
function pedirContinuacao() {
  if (process.env.GITHUB_OUTPUT) require("fs").appendFileSync(process.env.GITHUB_OUTPUT, "continuar=true\n");
}


async function main() {
  if (!PONTE_URL || !PONTE_TOKEN) throw new Error("Faltam os Secrets PONTE_URL ou PONTE_TOKEN.");
  if (!CHAVE) {
    log("Sem chave: falta o Secret " + (ADM ? nomeDaChave(ADM) : "OPENROUTER_API_KEY") + ". Nada foi traduzido.");
    return;
  }

  let trechos = 0;
  let motivoFim = "";
  const refeitos = {};
  const vistos = {};
  // Tradução já paga que não conseguiu ser gravada: na nova tentativa, só grava de novo (não chama a IA).
  const prontos = {};

  if (MODELO_TESTE) log("TESTE: modelo " + MODELO_TESTE + " nesta execução" + (MAX_TRECHOS ? ", até " + MAX_TRECHOS + " trecho(s)." : "."));

  while (restante() > 0) {
    if (MAX_TRECHOS && trechos >= MAX_TRECHOS) {
      log("Teste concluído: " + trechos + " trecho(s). A próxima execução normal continua com o modelo do Config.");
      break;
    }
    let item;

    try {
      item = await ponte("proximo");
      if (MODELO_TESTE && item.config) item.config.modelo = MODELO_TESTE;
    } catch (e) {
      await esperarETentar("ERRO ao buscar o próximo trecho: " + e.message + ".");
      continue;
    }

    if (item.vazio) {
      // O "LIVRO CONCLUÍDO" pode se perder quando a ponte cai bem na chamada que conclui o livro: na volta,
      // a fila já está vazia. Se o último trecho gravado fechava um capítulo e não houve pausa depois, o livro terminou.
      const fimDoCapitulo = ultimoGravado && String(ultimoGravado.rotulo || "").match(/§\d+–§(\d+) de (\d+)/);
      if (fimDoCapitulo && fimDoCapitulo[1] === fimDoCapitulo[2] && !pausaDepois) {
        const nome = String(ultimoGravado.rotulo).split(" · ")[0];
        log("LIVRO CONCLUÍDO: " + nome + " (a confirmação se perdeu na ponte; a fila já está vazia).");
        totalDoLivro({ originalId: ultimoGravado.originalId, concluido: nome });
      }
      ultimoGravado = null;
      motivoFim = "Fila vazia: nenhum livro NA FILA ou EM ANDAMENTO. Confiro de novo na próxima hora.";
      break;
    }

    if (item.concluido) {
      log("LIVRO CONCLUÍDO: " + item.concluido);
      totalDoLivro(item);
      ultimoGravado = null;
      continue;
    }

    if (item.pausado) {
      log("LIVRO PAUSADO: " + item.pausado);
      continue;
    }

    // Trava: a skill e o Doc de exemplos precisam chegar à IA. Se não chegarem, pausa o livro.
    const problema = regras.conferirInstrucoes(item.instrucoes, item.pedido);
    if (problema) {
      log("LIVRO PAUSADO: " + problema);
      await ponte("pausar", { originalId: item.originalId, mensagem: problema }).catch(() => {});
      continue;
    }

    // Regras do estilo do livro (coluna "Estilo" da fila).
    item.instrucoes = regras.instrucoesDoEstilo(item.instrucoes, item.estilo);

    // Trava contra gasto à toa: trecho vazio, ou o mesmo trecho voltando sem avançar, não vai para a IA.
    const chavePos = item.originalId + ":" + JSON.stringify(item.pos);
    vistos[chavePos] = (vistos[chavePos] || 0) + 1;

    if (!Array.isArray(item.en) || !item.en.length || vistos[chavePos] > 3) {
      const msg = !Array.isArray(item.en) || !item.en.length
        ? "trecho sem parágrafos em " + item.rotulo + ". Nada foi enviado à IA."
        : "o mesmo trecho voltou " + vistos[chavePos] + " vezes sem avançar (" + item.rotulo + ").";
      log("LIVRO PAUSADO: " + msg);
      await ponte("pausar", { originalId: item.originalId, mensagem: msg }).catch(() => {});
      continue;
    }

    const custoAntes = gastoUS;
    const entradaAntes = tokensEntrada;
    const cacheAntes = tokensCache;
    chamadasDoTrecho = [];
    porProvedor = {};
    const saidaAntes = tokensSaida;
    log("Traduzindo: " + item.rotulo);

    // Chave do trecho com o texto do original: se o trecho mudar de tamanho, não reaproveita.
    const chaveTrecho = chavePos + ":" + crypto.createHash("md5").update(JSON.stringify(item.en)).digest("hex");
    let gravando = false;
    let custoAnterior = 0;

    try {
      let r;
      if (prontos[chaveTrecho]) {
        ({ r, custo: custoAnterior } = prontos[chaveTrecho]);
        log("Este trecho já foi traduzido nesta execução. Só gravando de novo (nada enviado à IA).");
      } else {
        r = await traduzirTrecho(item);
        r.blocos = prepararParaGravar(r.blocos, item.en);
        prontos[chaveTrecho] = { r, custo: gastoUS - custoAntes };
      }

      const { pendentes, ...dados } = r;
      gravando = true;
      const g = await ponte("gravar", { originalId: item.originalId, pos: item.pos, paragrafos: item.en.length, ...dados });
      delete prontos[chaveTrecho];

      (g.linhas || []).forEach(l => log(l));
      if (g.pausado) log("LIVRO PAUSADO: " + g.pausado);
      if (g.ignorado) log(g.ignorado);
      log("Regras SB: " + (pendentes.length ? pendentes.length + " pendente(s): " + pendentes.join("; ") : "todas cumpridas") + ".");
      if (r.glossario.length) log("Glossário: " + r.glossario.length + " sugestão(ões) enviada(s).");

      const entrada = tokensEntrada - entradaAntes;
      if (entrada) {
        log("Leitura da skill e do pedido: " + entrada + " tokens, " +
          Math.round(100 * (tokensCache - cacheAntes) / entrada) + "% com desconto de cache " +
          "(por chamada: " + chamadasDoTrecho.join(" · ") + ").");
      }

      log("Resposta da IA: " + (tokensSaida - saidaAntes) + " tokens.");

      const custoTrecho = gastoUS - custoAntes + custoAnterior;
      const livro = somarCusto(item, custoTrecho);
      log("Custo do trecho: US$ " + custoTrecho.toFixed(4) +
        " · total desta execução: US$ " + gastoUS.toFixed(4) +
        " · total do livro até agora: US$ " + livro.usd.toFixed(4));

      trechos++;
      ultimoGravado = item;
      pausaDepois = false;
      escolherProvedor(item.config.modelo);

    } catch (e) {
      // Créditos ou chave: não adianta insistir (as outras adms seguem nas execuções delas).
      if (e.tipo === "COTA") {
        motivoFim = "PARADO: " + e.message + " Recarregue; a próxima execução continua de onde parou.";
        break;
      }

      // Parágrafo faltando mesmo depois das tentativas: refaz o trecho inteiro mais uma vez antes de pausar.
      if (e.tipo === "FALTA") {
        const chave = item.originalId + ":" + JSON.stringify(item.pos);
        refeitos[chave] = (refeitos[chave] || 0) + 1;

        if (refeitos[chave] <= 1 && !e.semRefazer) {
          log(e.message + " Refazendo o trecho inteiro. Nada foi gravado.");
          continue;
        }

        log("LIVRO PAUSADO: " + e.message);
        await ponte("pausar", { originalId: item.originalId, mensagem: e.message }).catch(() => {});
        continue;
      }

      // Gravação sem confirmação: confere na fila se o trecho foi gravado (a fila avança quando a gravação termina).
      // Gravou: segue normalmente. Não avançou: pausa o livro em vez de traduzir e gravar de novo.
      if (e.tipo === "INCERTO") {
        // O Apps Script continua gravando mesmo depois que a conexão cai (até 6 min no total),
        // então confere a fila várias vezes antes de concluir que não gravou.
        const livroAtual = String(item.rotulo || "").split(" · ")[0];
        let avancou = false;
        for (let volta = 1; volta <= 8 && !avancou; volta++) {
          await esperar(45000);
          const depois = await ponte("proximo").catch(() => null);
          avancou = !!depois && (depois.concluido === livroAtual ||
            (depois.originalId === item.originalId && !!depois.pos && JSON.stringify(depois.pos) !== JSON.stringify(item.pos)));
          if (!avancou) log("Conferindo se a gravação terminou (" + volta + "/8)…");
        }
        if (avancou) {
          log("A resposta da gravação se perdeu no caminho, mas a fila avançou: o trecho foi gravado. Seguindo.");
          const livro = somarCusto(item, gastoUS - custoAntes + custoAnterior);
          log("Custo do trecho: US$ " + (gastoUS - custoAntes + custoAnterior).toFixed(4) + " · total do livro até agora: US$ " + livro.usd.toFixed(4));
          trechos++;
          ultimoGravado = item;
          pausaDepois = false;
          continue;
        }
        const msg = "Gravação incerta em " + item.rotulo + ": " + e.message + " Confira o fim do Doc antes de retomar.";
        log("LIVRO PAUSADO: " + msg);
        await ponte("pausar", { originalId: item.originalId, mensagem: msg }).catch(() => {});
        continue;
      }

      // O Docs recusou o texto: gravar de novo daria o mesmo erro. Pausa já, sem gastar mais.
      if (gravando && erroDeConteudo(e.message)) {
        const r = prontos[chaveTrecho] && prontos[chaveTrecho].r;
        const lista = r ? suspeitos(r.blocos) : "";
        const msg = "O Google Docs recusou a gravação de " + item.rotulo + " (" + e.message + "). Nada foi gravado." +
          (lista ? " Blocos suspeitos: " + lista : "");
        log("LIVRO PAUSADO: " + msg);
        await ponte("pausar", { originalId: item.originalId, mensagem: msg }).catch(() => {});
        continue;
      }

      // Problema no conteúdo do trecho: repetir daria o mesmo resultado.
      if (e.tipo === "LONGO" || e.tipo === "BLOQUEIO") {
        log("LIVRO PAUSADO: " + e.message);
        await ponte("pausar", { originalId: item.originalId, mensagem: e.message }).catch(() => {});
        continue;
      }

      // Qualquer outra falha (IA fora do ar, Google, rede): espera e repete o mesmo trecho.
      // Se a tradução já estava pronta, a nova tentativa só grava (não paga a IA de novo).
      await esperarETentar("ERRO: " + e.message + ". Nada foi gravado." +
        (prontos[chaveTrecho] ? " A tradução fica guardada: na próxima tentativa, só gravo." : ""));
    }
  }

  if (!motivoFim) {
    motivoFim = "Tempo da execução esgotado. A próxima começa em seguida.";
    pedirContinuacao();
  }

  log(motivoFim);
  log("Fim desta execução: " + trechos + " trecho(s), US$ " + gastoUS.toFixed(4) + ".");
  livrosDaExecucao.forEach(k => {
    const c = custos[k];
    log((c.concluido ? "Total do livro (concluído) " : "Total do livro até agora ") + c.nome + ": US$ " +
      c.usd.toFixed(4) + " em " + c.trechos + " trecho(s).");
  });
}


main().catch(e => {
  log("ERRO FATAL: " + e.message);
  process.exit(1);
});
