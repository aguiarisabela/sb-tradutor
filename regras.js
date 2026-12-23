/**
 * Regras SB conferidas por código — a "trava" da skill.
 *
 * Toda regra aqui é checada em TODO trecho, sem depender da IA lembrar.
 * O que quebrar uma regra volta para a IA corrigir (só aquele parágrafo).
 *
 * Para acrescentar uma regra: copie uma linha de REGRAS e troque
 * o nome, o padrão (regex) e a instrução.
 */

/* Marcas que precisam estar nas instruções enviadas à IA.
 * Se faltar alguma, o livro pausa: a skill ou o Doc de exemplos não chegou. */
const MARCAS_OBRIGATORIAS = [
  { marca: "PARTE 4", nome: "Doc \"Exemplos e erros SB\" (Parte 4 — preferências)" }
];
const TAMANHO_MINIMO_SKILL = 8000; // caracteres; abaixo disso a skill veio incompleta


/* Correções automáticas, seguras, feitas sem chamar a IA. */
const AUTOCORRECOES = [
  // Marcador de parágrafo que a IA deixou no meio do texto ("[12] Esboço um meio sorriso.") e rótulo "PT:".
  // Não mexe em [IMG1], que tem letras.
  [/(^|\s)\[\d+\]\s*/g, "$1"],
  [/^\s*(?:PT|EN):\s*/, ""],
  [/\bOkay\b/g, "Ok"],
  [/\bokay\b/g, "ok"],
  [/\bOKAY\b/g, "OK"],
  [/(?<!\p{L})([Ff])udid(?=[oa]s?(?!\p{L}))/gu, "$1odid"],
  // "clench" é cerrar, não cercar: "cerco o maxilar" → "cerro o maxilar" (erro que se repete na tradução).
  [/(?<!\p{L})([Cc])erc(o|ou|a|am|ava|avam|ei|amos|aram)(\s+(?:(?:os|meus|seus)\s+(?:dentes|punhos|lábios)|(?:o|meu|seu)\s+(?:maxilar|queixo|punho)|(?:a|minha|sua)\s+(?:mandíbula|boca|mão)|(?:as|minhas|suas)\s+(?:mãos|mandíbulas)))/gu, "$1err$2$3"]
];


/* Mais-que-perfeito simples mais comuns em romance (só formas que não se confundem com presente ou substantivo). */
const MAIS_QUE_PERFEITO = [
  // irregulares
  "dissera", "fizera", "tivera", "estivera", "pusera", "soubera", "quisera", "trouxera", "viera", "dera",
  "houvera", "coubera", "desfizera", "refizera", "propusera", "mantivera", "contivera", "detivera", "obtivera",
  // -ar
  "deixara", "passara", "ficara", "chegara", "falara", "olhara", "pensara", "levara", "achara", "voltara",
  "começara", "acabara", "perguntara", "contara", "mandara", "encontrara", "entrara", "notara", "beijara", "tocara",
  "resmungara", "sussurrara", "murmurara", "gritara", "jurara", "tentara", "esperara", "imaginara", "sonhara", "mudara",
  "estendera", "deitara", "sentara", "acordara", "ligara", "comprara", "pegara", "jogara", "chamara", "matara",
  "amara", "salvara", "ganhara", "guardara", "lembrara", "trabalhara", "aceitara", "terminara", "planejara", "parara",
  "abraçara", "apertara", "arrumara", "segurara", "provocara", "mostrara", "ajudara", "conversara", "explicara",
  // -er / -ir
  "perdera", "esquecera", "conhecera", "recebera", "escrevera", "morrera", "aprendera", "crescera", "vencera", "prometera",
  "bebera", "comera", "vivera", "correra", "escolhera", "entendera", "sofrera", "devera", "metera", "batera",
  "partira", "saíra", "sentira", "ouvira", "pedira", "dormira", "abrira", "decidira", "conseguira", "dividira",
  "seguira", "subira", "fugira", "cumprira", "assistira", "descobrira", "permitira", "sorrira", "vestira", "despira"
];

/* Palavra inteira, aceitando acentos (o \b do JavaScript não entende "tá" ou "né"). */
const palavra = (lista, flags = "iu") => new RegExp("(?<!\\p{L})(" + lista + ")(?!\\p{L})", flags);


/* O parágrafo em inglês tem fala (e não só aspas de ênfase)? */
const temFala = en => /^\s*\*{0,3}["“]/.test(en) || /[.,?!…\u2014\-]\*{0,3}["”]/.test(en);

/** Quantas falas de verdade o parágrafo do inglês tem.
 *  Conta o trecho entre aspas que abre o parágrafo ou que fecha com pontuação ("Hi," / "Go."),
 *  como em temFala. Aspas de ênfase, apelido ou placa (her “mom’s intuition”) não contam. */
const falasEN = en => {
  const t = String(en);
  return (t.match(/[“"][^“”"]*\p{L}[^“”"]*[”"]/gu) || []).filter(q => {
    const dentro = q.slice(1, -1).replace(/\*+$/, "").trim();
    if (/^\s*\*{0,3}$/.test(t.slice(0, t.indexOf(q)))) return true;      // abre o parágrafo: fala
    // No meio da frase, só é fala se começa com maiúscula e fecha com pontuação ("Go home.").
    // Expressão citada começa com minúscula, mesmo com ponto dentro: careful not to “run my mouth.”
    return /^[\s*…—-]*\p{Lu}/u.test(dentro) && /[.,?!…—\-]$/.test(dentro);
  }).length;
};

/** Fala perdida sem dúvida: faltam 2 ou mais falas, ou o português ficou bem mais curto.
 *  Faltar 1 fala com o tamanho normal costuma ser aspas de expressão: grava e pede conferência. */
const falaPerdidaCerta = (pt, en) =>
  falasEN(en) - falasPT(pt) >= 2 || contarPalavras(pt) < 0.75 * contarPalavras(en);

/** Quantas falas (trechos depois de travessão) a tradução tem. */
function falasPT(pt) {
  let n = 0;
  String(pt).split("\n").forEach(linha => {
    const l = linha.trim().replace(/^\*+/, "");
    if (!/^—/.test(l)) return;
    l.replace(/^—\s*/, "").split(/\s—\s/).forEach((parte, i) => { if (i % 2 === 0 && /\p{L}/u.test(parte)) n++; });
  });
  return n;
}

const contarGagueira = t => (String(t).match(/(?<!\p{L})(\p{L})-\1/giu) || []).length;

const contarPalavras = t => (String(t).replace(/\[IMG\d+\]/g, "").match(/[\p{L}\d'’]+/gu) || []).length;

/** Quantas vezes o parágrafo alterna entre fala (F) e narração (N). */
function trechosEN(en) {
  const seq = [];
  let dentro = false, atual = "";
  const fecha = () => {
    if (/\p{L}/u.test(atual)) { const t = dentro ? "F" : "N"; if (seq[seq.length - 1] !== t) seq.push(t); }
    atual = "";
  };
  for (const c of String(en)) {
    if (c === "“" || (c === '"' && !dentro)) { fecha(); dentro = true; }
    else if (c === "”" || (c === '"' && dentro)) { fecha(); dentro = false; }
    else atual += c;
  }
  fecha();
  return seq.length;
}

function trechosPT(pt) {
  const seq = [];
  const pos = t => { if (seq[seq.length - 1] !== t) seq.push(t); };
  String(pt).split("\n").forEach(linha => {
    const l = linha.trim().replace(/^\*+/, "");
    if (!/\p{L}/u.test(l)) return;
    if (!/^—/.test(l)) return pos("N");
    l.replace(/^—\s*/, "").split(/\s—\s/).forEach((parte, i) => {
      if (/\p{L}/u.test(parte)) pos(i % 2 === 0 ? "F" : "N");
    });
  });
  return seq.length;
}


/* Calcos do inglês já encontrados na revisão: [padrão, forma natural].
 * Para acrescentar: copie uma linha e troque o padrão e a sugestão. */
const CALCOS = [
  ["(?:a )?próxima coisa que (?:eu )?(?:sei|soube)", "the next thing I know → \"Quando me dou conta…\", \"De repente…\""],
  ["bat\\p{L}* cinco|(?:para|receber|ganhar) um cinco", "high five → \"bater na mão\", \"toca aqui\""],
  ["descans\\p{L}* sobre os louros", "rest on one's laurels → \"dormir sobre os louros\""],
  ["mais vezes do que não", "more often than not → \"na maioria das vezes\""],
  ["(?:não|nem) (?:é|foi|era) como se", "it's not like → \"não é que\", \"nem foi um jogo importante\""],
  ["faz (?:\\p{L}+ )?(?:horas|dias|semanas|meses|anos|tempo) desde que", "it's been weeks since → \"faz semanas que não…\""],
  ["(?:eu )?(?:já )?mencionei (?:que )?\\p{L}+\\?", "did I mention…? → \"Já falei que ele é…?\""],
  ["fisicalidade", "physicality → \"o contato físico\", \"o corpo a corpo\""],
  ["terapia de conversa", "talk therapy → \"terapia\""],
  ["afeto parental", "parental affection → \"carinho de pai e mãe\""],
  ["do norte do estado", "upstate New York → \"do interior de Nova York\""],
  ["fazer (?:um )?nome para (?:nós|mim|si)(?: mesm\\p{L}+)?", "make a name for ourselves → \"fazer nome\""],
  ["mão que (?:me|lhe|nos|te) foi dada", "the hand I've been dealt → \"as cartas que a vida me deu\""],
  ["(?:riso|risada|risadinha|ri|riu) pelo nariz", "snort out a laugh → \"solta uma risada abafada\", \"bufa uma risada\""],
  ["volta da vitória", "victory lap of high fives → \"rodada de comemoração\""],
  ["(?:falo|fala|digo|diz|disse) sem expressão", "deadpan → \"digo, impassível\", \"sem mudar a cara\""],
  ["passos? (?:visíveis )?para longe", "take steps away → \"se afastam\", \"recuam\""],
  ["traseiro lento", "hurry his slow ass up → \"mexer essa bunda\", \"andar logo\""],
  ["(?:olhar|olhos) (?:de \\p{L}+ )?sobre mim", "eyes on me → \"Penny olhando para mim\""],
  ["ofensa cortante", "cutting insult → \"alfinetada\", \"insulto afiado\""],
  ["c[êe]ntimos?", "nickel/dime/cents → \"centavos\" (\"cêntimo\" é de Portugal); apelido próprio fica como no original"],
  ["reengast\\p{L}*", "reset (joia, pedra) → \"montar a pedra num engaste novo\", \"trocar o engaste\" (\"reengastar\" não existe)"],
  ["retrein\\p{L}*|sobrepens\\p{L}*|sobreanalis\\p{L}*", "prefixo do inglês colado no verbo (re-, over-) → \"treinar de novo\", \"pensar demais\", \"analisar demais\""],
  ["(?:umas|as|algumas|duas) milhares", "a few thousand times → \"milhares de vezes\" (milhar é masculino: \"uns milhares\")"],
  ["revirt\\p{L}*", "revirar se conjuga como virar → \"reviro\", \"revira\", \"revirou\" (\"revirto\" não existe)"],
  ["(?:respiração|fôlego) que (?:eu |ele |ela )?(?:nem )?(?:sabia|sabiam|percebi|percebeu)", "breath I didn't know I was holding → \"solto o ar que nem percebi que estava prendendo\""],
  ["pul\\p{L}* uma batida", "skip a beat → \"disparar\" ou \"falhar\" (\"meu coração disparou\")"],
  // Achados na análise de Untamed (MJ Hendrix)
  ["cabeça de cabelo", "a head of hair → \"o cabelo\", \"os cabelos pretos\" (\"procuro alguém de cabelo preto\")"],
  ["sorriso (?:\\p{L}+ )?se espalh\\p{L}*", "a smile spreads across her face → \"ela abre um sorriso\""],
  ["se instal\\p{L}* (?:no|em) (?:meu|seu|nosso)? ?(?:estômago|peito)", "a feeling settles in my stomach → \"sinto um aperto no estômago\", \"o estômago embrulha\""],
  ["não acho que (?:eu )?consig\\p{L}*", "I don't think I'll make it → \"acho que não consigo\", \"duvido que eu consiga\""],
  ["(?:leva|levou|levar) \\p{L}+ (?:\\p{L}+ )?para outro (?:patamar|nível)", "take X to the next level → reestruture com sentido (\"o prefeito leva a sério demais esse posto de dono da cidade\")"],
  ["de volta no", "be back at → \"de volta ao\", \"de volta à\""],
  ["(?:os|meus|seus) músculos (?:tensos )?se relax\\p{L}*", "my muscles relax → \"relaxo\", \"meu corpo relaxa\""],
  ["se dois de vocês", "if two of you → \"se vocês dois\""]
];
const RE_CALCOS = CALCOS.map(([p, s]) => [palavra(p), s]);


/* Expressões do ORIGINAL que costumam virar calco: [padrão no inglês, orientação].
 * O código procura no inglês ANTES de traduzir e manda a orientação só quando a
 * expressão aparece no trecho (não aumenta o pedido dos trechos que não têm). */
const EXPRESSOES_EN = [
  [/\b(?:unwittingly|unknowingly)\b/i, "unwittingly / unknowingly → \"sem querer\", \"sem saber\". Cuidado com a negação: \"She didn't unwittingly sell…\" = ela vendeu DE PROPÓSITO → \"Não foi sem querer que ela vendeu…\" (nunca \"Não vendeu de propósito\", que inverte o sentido)"],
  [/\band a half bath/i, "three and a half baths → \"três banheiros e um lavabo\" (nunca \"três banheiros e meio\")"],
  [/\bnext thing (?:I|she|he|we) kn(?:ow|ew)\b/i, "the next thing I know → \"Quando me dou conta…\" / \"De repente…\" (nunca \"A próxima coisa que sei\")"],
  [/\b(?:says|said|asks|asked|whispers|whispered) to (?:her|him)\b/i, "\"says to her\" com mais gente na cena: diga para quem a fala vai (\"diz um homem a ela\"), senão parece dirigida ao narrador"],
  [/^\s*(?:#+\s*)?(?:then|now)\s*(?:\.{3}|…|:)?\s*$/i, "\"Then…\" / \"Now…\" sozinhos na linha marcam o TEMPO da cena (passado/flashback x presente): Then → \"Antes…\" (ou \"Naquela época…\"); Now → \"Agora…\". Nunca \"Então…\". Use a mesma forma em todo o livro"],
  [/\b[Ee]arth to \p{Lu}/u, "Earth to X → \"Terra chamando X\" ou \"Alô, X?\" (nunca \"Terra para X\")"],
  [/\bhigh[- ]?fives?\b/i, "high five → \"bater na mão\", \"toca aqui\" (nunca \"bater cinco\" nem \"um cinco\")"],
  [/\blaurels\b/i, "rest on one's laurels → \"dormir sobre os louros\""],
  [/\bmore often than not\b/i, "more often than not → \"na maioria das vezes\""],
  [/\bit['’]?s not like\b/i, "it's not like → negação direta (\"Não ganhamos…\", \"Não é que…\"), nunca \"Não é como se\""],
  [/\b(?:it['’]?s|it has|it had) been (?:\w+ )?(?:seconds|minutes|hours|days|weeks|months|years|ages|forever|a while|so long|too long|long) since\b/i, "it's been X since → \"Faz X que (não)…\", nunca \"desde que\""],
  [/\bdid i mention\b/i, "did I mention X? → \"Já falei que…?\""],
  [/\bphysicality\b/i, "physicality → \"o contato físico\", \"o corpo a corpo\" (\"fisicalidade\" não existe)"],
  [/\btalk therapy\b/i, "talk therapy → \"terapia\""],
  [/\bparental (?:affection|love)\b/i, "parental affection → \"carinho de pai e mãe\""],
  [/\bupstate\b/i, "upstate New York → \"interior de Nova York\""],
  [/\bmake (?:a|their|our|his|her|my) name for\b/i, "make a name for oneself → \"fazer nome\""],
  [/\bhand (?:i|he|she|we|they|you)(?:['’]ve| have| has| was| were)? (?:been )?dealt\b/i, "the hand I've been dealt → \"as cartas que a vida me deu\""],
  [/\bsnort(?:s|ed|ing)?\b[^.?!]{0,15}\blaugh/i, "snort a laugh → \"solta uma risada abafada\", \"bufa uma risada\""],
  [/\bdeadpan/i, "deadpan → \"impassível\", \"sem mudar a cara\""],
  [/\bsteps? away\b/i, "take steps away → \"se afastar\", \"recuar\""],
  [/\bass up\b/i, "hurry your ass up → \"mexer essa bunda\", \"andar logo\""],
  [/\beyes on (?:me|him|her)\b/i, "eyes on me → \"olhando para mim\", nunca \"olhar sobre mim\""],
  [/\bcutting (?:insult|remark|comment)/i, "cutting insult → \"alfinetada\", \"insulto afiado\""],
  [/\bvictory lap\b/i, "victory lap → \"rodada de comemoração\""],
  [/\baccident[- ]prone\b/i, "accident-prone → \"desastrado\""],
  [/\berrant thought\b/i, "errant thought → reestruture (\"Só de pensar nisso…\")"],
  [/\b(?:nickel|dime|cents?)\b/i, "moedas → \"centavos\" (nunca \"cêntimo\"); apelido com moeda fica como no original"],
  [/\bfantas(?:y|ies)\b/i, "fantasy → \"fantasia\" (não é fantasma)"],
  [/\bstrain\b/i, "strain no corpo de atleta → \"distensão\" (lesão), não \"esforço\""],
  [/\bshot on\b/i, "made a shot on [goleiro] → \"marcou um gol em\""],
  [/\bhighlight reel\b/i, "highlight reel → \"os melhores momentos\""],
  [/\bthousands?\b/i, "thousand(s) → \"milhares\" é masculino (\"uns milhares\", nunca \"umas milhares\")"],
  [/\bsick to (?:my|his|her|your) stomach\b/i, "sick to my stomach → \"o estômago embrulha\""],
  [/\bheart sank\b|\bbutterflies\b/i, "heart sank / butterflies → \"aperto no peito\" / \"frio na barriga\""],
  [/\b\w+ fucking \w+/i, "fucking no meio da frase → palavrão como interjeição entre vírgulas, no início ou no fim (\"Eu não ligo, porra.\")"],
  [/(?:^|[“"\s])hell[,!]/i, "Hell, … → \"Inferno\" ou \"Porra\" (nunca \"Caramba\": não suavizar)"],
  [/\bre-?set(?:s|ting)?\b/i, "reset: em joia/pedra → \"montar a pedra num engaste novo\", \"trocar o engaste\"; em aparelho → \"reiniciar\" (nunca \"reengastar\")"],
  [/\bre-?(?:train|do|think|read|write|watch|start|open|build|make|set|mount|polish)(?:s|ed|ing)?\b|\bover(?:think|analy[sz]e|react|share)\w*/i, "verbo com re-/over- → verbo português + \"de novo\" ou \"demais\"; nunca invente palavra com prefixo (\"reengastar\", \"retreinar\", \"sobrepensar\")"],
  [/\broll(?:s|ed|ing)? (?:my|his|her|their|your|our) eyes\b/i, "roll my eyes → \"reviro os olhos\" (revirar: reviro, revira, revirou; \"revirto\" não existe)"],
  [/\b(?:hold|held|grab|get|got|open|pull)\w*\b[^.?!]{0,20}\b(?:her|his|my|your|their) (?:car |front |passenger )?(?:door|chair|seat)\b/i, "gesto de cortesia (hold/get her door, pull out her chair) → \"seguro a porta do carro para ela\", \"puxo a cadeira para ela\", nunca \"a porta dela\""],
  [/\bbreath (?:i|he|she|we|they|you) (?:didn['’]?t|did not) (?:know|realize)/i, "breath I didn't know I was holding → \"solto o ar que nem percebi que estava prendendo\" (nunca \"uma respiração\")"],
  [/\bskip(?:s|ped|ping)? a beat\b/i, "skip a beat → \"disparar\" ou \"falhar\""],
  [/\b(?:smile|grin) (?:tugs?|pulls?|tugged|pulled)\b/i, "a smile tugs at my lips → \"abro um meio sorriso\", \"um sorriso me escapa\""],
  [/\bfuck\.? my\.? life\b/i, "Fuck. My. Life. → \"Que. Merda. De. Vida.\" (mantém o palavrão e as pausas)"],
  [/\bhead of (?:\w+ )?hair\b/i, "a head of (dark) hair → \"o cabelo (escuro)\", nunca \"cabeça de cabelo\""],
  [/\b(?:smile|grin) spreads?\b/i, "a smile spreads across her face → \"ela abre um sorriso\", nunca \"o sorriso se espalha\""],
  [/\bto (?:a whole )?(?:new|the next|another) level\b/i, "take X to the next level → reestruture com o sentido real, nunca \"para outro patamar\""],
  [/\bi don['’]?t think i(?:['’]ll| will| can)\b/i, "I don't think I'll… → \"acho que não vou…\", \"duvido que…\" (nunca \"Não acho que\")"]
];


/* Camada Fantasia: vai junto das instruções quando a coluna "Estilo" da fila diz "fantasia".
 * Base: seção 11 da skill tradutor-en-pt-br. */
const CAMADA_FANTASIA = `

=== CAMADA FANTASIA E PARANORMAL (este livro é de fantasia: aplique em todo o trecho) ===
1. Termos sem tradução literal (raças, clãs, ordens, criaturas, feitiços, títulos, poderes, objetos mágicos): adapte de forma criativa e fluida, preservando sentido e tom, para que façam sentido à leitora brasileira e mantenham a imersão. Nome próprio de clã, raça, grupo, reino ou título criado pela autora mantém a identidade (não traduza nome próprio inventado).
2. "sift", "glamoured", "apparate" e verbos mágicos parecidos: use o termo que dá o melhor sentido na frase, mantendo o tom fantástico. Exemplos: sift → "deslizar", "filtrar-se"; glamoured → "encantado", "disfarçado por magia"; apparate → "teletransportar-se", "materializar-se".
3. Consistência é crítica: confira o glossário da obra antes de traduzir qualquer termo do universo. Se o termo já está lá, use exatamente a mesma solução. Se é novo, decida uma vez e registre em [G] (SEÇÃO | termo em inglês | tradução escolhida | nº do parágrafo | observação). Nunca alterne entre duas traduções do mesmo termo.
4. Registro: fantasia pede vocabulário um pouco mais elevado e imagético na narração (sem ficar empolado), e falas de nobres, criaturas antigas ou seres mágicos podem soar mais formais se o original soa assim. Personagem jovem ou moderno continua falando natural.
5. Títulos e tratamentos de corte: Lord/Lady → "lorde"/"lady"; Your Majesty → "Vossa Majestade"; Your Highness → "Vossa Alteza"; High Lord, High King e títulos inventados → adapte e mantenha fixo no glossário.
6. Criaturas com nome consagrado em português usam a forma consagrada: fae → "feérico(a)" ou "fae" (escolha uma e fixe), shifter → "metamorfo", werewolf → "lobisomem", witch → "bruxa", warlock → "bruxo", mate → "parceiro(a)" ou "companheiro(a)" (fixe), bond → "vínculo", wards → "proteções", glamour → "ilusão" ou "encanto".
7. Se um termo for realmente ambíguo e a escolha mudar a obra, registre em [G] com a observação, sem interromper o texto.
`;

/** Instruções completas para o estilo do livro (romance é o padrão; "fantasia" soma a camada). */
function instrucoesDoEstilo(instrucoes, estilo) {
  return /fantas|paranormal/i.test(String(estilo || "")) ? instrucoes + CAMADA_FANTASIA : instrucoes;
}


/* Refino editorial: segunda leitura de toda tradução, com o inglês ao lado.
 * Lista curta e certeira: são os erros que mais aparecem nas revisões da SB. */
const REFINO = `=== REVISÃO DE FIDELIDADE ===
Você é a revisora final de uma editora brasileira exigente e NÃO fez esta tradução: desconfie dela. Abaixo, cada parágrafo vem em par: [n] EN (original) e [n] PT (tradução já pronta). Você NÃO traduz: só revisa.
ANTES DE MEXER EM QUALQUER FRASE, entenda a cena inteira pelo inglês: quem está presente, quem fala com quem, onde estão, o que acabou de acontecer, o tom (provocação, medo, carinho, humor). Depois compare frase por frase, [1] do inglês com [1] da tradução.

SEU FOCO PRINCIPAL É FIDELIDADE E SENTIDO. Estilo (gerúndio, possessivos, "estar + gerúndio", ritmo) você só corrige nos parágrafos listados em "PENDÊNCIAS DE ESTILO", e só o problema apontado ali; nos demais, NÃO reescreva por estilo. Erros de fidelidade a corrigir:
1. SENTIDO TROCADO: a frase em português diz outra coisa. Releia o inglês na cena inteira antes de decidir. Atenção a: "walked down the hallway… to silence" (chegou e encontrou silêncio, não "andou em silêncio"); "balance out the passion" (compensar a paixão do outro, não "equilibrar as coisas com paixão"); "wag her finger" (balançar o dedo, não "apontar"); "Couldn't have fallen for one of the guys who…" (lamento: "Por que não me apaixonei por um dos caras que…"); para quem a pessoa olha, quem faz cada ação.
2. DETALHE CORTADO: oração, objeto, advérbio de tom ou imagem que sumiu ("her side of the bed" → "do lado dela da cama"; "the shirt lifted off her ass" → a camiseta subiu e deixou a bunda à mostra; "his mouth flooding" → "com água na boca"; "usually", "totally", "just", "for him").
3. INTENSIDADE: verbo ou adjetivo mais fraco ou mais forte que o original ("begged" → "implorou", não "pediu"; "raked" → "arranharam", não "percorreram"; "punishing pace" → ritmo implacável, não "intenso"; "painfully hard" mantém o "duro").
4. TROCADILHO E ECO: quando uma fala retoma a palavra da anterior, o português tem de retomar a mesma palavra ("Is it not working?" / "it's working" → "Não está funcionando?" / "Está funcionando"; "Just lost in thought. Speaking of that—" / "Of thinking?" → "perdida em pensamentos… Por falar nisso…" / "Em pensamentos?"). Jogo de palavras (ex.: "the nasty" → "nas-tay") ganha equivalente que funcione em português, não uma palavra inventada sem graça.
5. REFERENTE AMBÍGUO: "seu/sua/dele/dela" que, com duas pessoas do mesmo gênero na cena, deixa dúvida de quem é ("os olhos de Lacy" quando Mae é o sujeito da frase).
6. IDIOMATISMO OU COR AO PÉ DA LETRA: "hung the moon" (como se você fosse a coisa mais incrível do mundo), "dusty rose" (rosa antigo), "your adult" dito por criança (adapte com naturalidade), "Sailor" etc.
7. ITÁLICO NO LUGAR ERRADO: a ênfase fica na MESMA palavra do original ("getting *me* all hot" → "*me* deixa toda excitada", não "toda" em itálico).
8. REGISTRO: fala que soa dura ou formal demais para a cena ("O que faz aqui?" → "O que você está fazendo aqui?"), ou coloquial demais ("mande ele" → "mande-o"/"diga para ele").
8. QUEM FAZ, QUEM É: a quem se refere cada "his/her/their/he/she" quando há duas pessoas na cena; pensamento em 3ª pessoa continua em 3ª; afirmação não vira pergunta.
9. PALAVRA NA CENA: sentido da palavra na cena, não o do dicionário (jacket de equipe tática → "jaqueta", não "paletó"; appointments com terapeuta → "consultas").
10. TEMPO VERBAL E CONCORDÂNCIA: o mesmo tempo do original; gênero de quem fala e de com quem se fala ("pronta" para Lacy).
11. FALA PERDIDA OU MUDADA: nenhuma fala, gesto, reação ou gagueira some; palavrão e cena explícita com o mesmo peso, sem suavizar.

Quando você separa fala e narração em blocos, quem fala tem de continuar claro: se a narração ("I nod", "she sighs") vinha junto da fala, mantenha-a no mesmo bloco (— Ela precisa ir embora — digo, e assinto.) para a fala não parecer de outra pessoa. Pensamento em itálico segue a regra da fala: "*O que ele está fazendo aqui?*", nunca "*O que ele faz aqui?*".
Formatação do padrão SB NÃO é erro e não se tira: mensagem de texto/chat com o nome de quem envia em **negrito** numa linha e a mensagem em *itálico* na seguinte, mesmo que o inglês não tenha formatação; títulos com #. Se o original não diz quem enviou a mensagem, a tradução põe o nome de quem enviou, deduzido pelo contexto (quem responde depois, quem narra): esse nome NÃO é acréscimo e não se tira. Só corrija se o nome estiver errado pelo contexto.
Mantenha o que está certo, mesmo que você escrevesse diferente. Não troque palavra por sinônimo, não acrescente nada que não esteja no inglês.
A PRIMEIRA linha da resposta é sempre o resumo da cena, numa linha só:
CENA: quem está presente, quem fala com quem, onde estão, o que acontece e o tom
Depois, para CADA parágrafo com erro real:
[número] parágrafo inteiro corrigido (todas as linhas do parágrafo, com o mesmo número; mesma formatação: travessão, itálico com *, títulos com #)
MOTIVO: tipo do erro — o que estava errado (no máximo 10 palavras)
Se nenhum parágrafo tiver erro real, depois da linha CENA responda apenas: NENHUM.`;



/** Orientações das expressões que aparecem neste trecho do original, com o número do parágrafo. */
function dicasDoTrecho(en) {
  const achadas = new Map();
  (en || []).forEach((_, i) => {
    const t = textoEN(en, i + 1);
    EXPRESSOES_EN.forEach(([re, dica]) => {
      if (re.test(t)) achadas.set(dica, (achadas.get(dica) || []).concat(i + 1));
    });
  });
  if (!achadas.size) return "";
  return "\n\n=== EXPRESSÕES DESTE TRECHO QUE COSTUMAM VIRAR CALCO ===\n" +
    [...achadas].map(([dica, nums]) => "- [" + nums.join("], [") + "] " + dica).join("\n");
}


/* TERMOS FIXOS DA SÉRIE: [quando aparece no inglês, forma proibida na tradução, forma certa].
 * Troque conforme a série que estiver na fila. Para não usar, deixe a lista vazia: [] */
const TERMOS_FIXOS = [
  // Série Silver Springs (Tilly H. Colson): "Doc" é o Stone, homem. "the good doc" é a Sloane: "a boa doutora".
  [/\bDoc\b/, /(?<!boa\s)(?<!\p{L})doutora(?!\p{L})/iu, "\"Doc\" é o Stone (homem): \"Doutor\", nunca \"Doutora\". Só a Sloane é \"a boa doutora\"."],
  // Vale para todo livro: "ficar com alguém" no Brasil é romance casual e muda o sentido de "hang out".
  [/\bhang(?:s|ing)?\s+out\b|\bhung\s+out\b/i,
   /(?<!\p{L})fic\p{L}*\s+com\s+(?:você|vocês|ele|ela|eles|elas|mim|nós|a gente|o\s|a\s|os\s|as\s|\p{Lu})/u,
   "\"hang out (with)\" é passar tempo junto: \"sair com\", \"andar com\", \"passar tempo com\". Nunca \"ficar com\" alguém (no Brasil é romance casual): \"I'm too old to be hanging out with you\" → \"Sou velho demais para ficar andando com você\"."]
];


/* Regras checadas em cada parágrafo traduzido. */
const REGRAS = [
  { nome: "calco do inglês", soCorrecao: true, // não vai no lembrete de todo pedido (custo)
    teste: pt => RE_CALCOS.some(([re]) => re.test(pt)),
    instrucao: pt => "Sem calco de expressão inglesa: escreva como um autor brasileiro escreveria. " +
      RE_CALCOS.filter(([re]) => re.test(pt)).map(([, s]) => s).join("; ") + "." },

  { nome: "registro coloquial", padrao: palavra("tô|tá|tava|tavam|tamo|né|vc|pra|pras|pro|pros|cê"),
    instrucao: "Nunca \"tô\", \"tá\", \"tava\", \"né\", \"pra\", \"pro\", \"vc\", nem em fala: use a forma completa (\"estou\", \"está\", \"para\"). \"tá bom\" → \"está bem\" ou \"certo\"." },

  // Preferência da revisão: nada de "dissera", "fizera", "deixara". Lista fechada (formas comuns em romance),
  // porque "-ara/-era/-ira" também é presente ("encara", "espera", "respira") e substantivo ("cara", "cadeira").
  { nome: "mais-que-perfeito simples",
    padrao: palavra(MAIS_QUE_PERFEITO.join("|")),
    instrucao: "Sem mais-que-perfeito simples (\"dissera\", \"fizera\", \"deixara\", \"tivera\", \"estendera\"): use o pretérito perfeito (\"disse\", \"fez\") ou \"tinha + particípio\" (\"tinha dito\", \"tinha deixado\", \"tinha estendido\")." },

  { nome: "\"a gente\"", padrao: palavra("a gente"),
    instrucao: "Sem \"a gente\", nem em fala: use \"nós\" ou reestruture (\"Queria que a gente pudesse\" → \"Queria que pudéssemos\"; \"a gente vai\" → \"vamos\")." },

  // Efeito colateral da regra de "estar + gerúndio": em fala, "O que você está fazendo?" é o natural.
  { nome: "pergunta que soa traduzida", dialogo: true, soCorrecao: true,
    teste: (pt, en) => /\bwhat(?:['’]s| is| are| were| was)\s+(?:you\s+|going on|happening)/i.test(en) &&
      /—\s*\*{0,3}O que (?:você |vocês )?(?:faz|fazem|acontece)(?: aqui)?\s*\?/u.test(pt),
    instrucao: "Em fala, \"What are you doing?\" → \"O que você está fazendo?\" (ou \"O que está fazendo?\"); \"What's going on?\" → \"O que está acontecendo?\" ou \"O que houve?\". Nunca \"O que você faz?\" / \"O que acontece?\", que ninguém diz numa conversa." },

  { nome: "palavra fora do padrão editorial", padrao: palavra("trep\\p{L}*|paparic\\p{L}*|boyzinho\\p{L}*|vendeta\\p{L}*|chiliques?|danad[oa]s?|xoxota\\p{L}*|cu"),
    instrucao: "\"trepar\" → \"transar\"; \"paparico\" → \"mimo\"; \"boyzinho\" → \"rapaz\"; \"vendeta\" → \"vingança\"; \"chilique\" → \"escândalo\"; nunca \"danada\" (use \"porra\", \"caralho\"); nunca \"cu\" nem \"xoxota\" (ass → \"bunda\"; pussy → \"boceta\")." },

  { nome: "português de Portugal",
    padrao: new RegExp("(?<!\\p{L})(?:" + [
      "(?:est\\p{L}*|ficou|ficava|ficaram|ficavam|andava|andavam|anda|andam|ainda|sempre) a (?!qualquer|par(?!\\p{L})|mil(?!\\p{L}))\\p{L}+[aei]r", // "estava a fazer", "ainda a brincar"
      "\\p{L}+-te", "\\p{L}+-vos",                                                     // "amo-te", "digo-vos"
      "estás|tens|queres|podes|sabes|vês|fazes|dizes",                                       // conjugação de "tu"
      "telemóve\\p{L}*|autocarros?|comboios?|pequeno-almoço|casa de banho|raparigas?|miúd[oa]s?|fixe|frigorífico|ecrãs?|equipas?|utilizador\\p{L}*|bué|connosco|contactos?|factos?|registos?|receção|perceber de|sumos?"
    ].join("|") + ")(?!\\p{L})", "iu"),
    instrucao: "Sempre português do Brasil, nunca de Portugal: \"estava fazendo\" (não \"estava a fazer\"); \"ainda mexendo\" (não \"ainda a brincar\"); \"amo você\" (não \"amo-te\"); \"você está\" (não \"tu estás\"); celular, ônibus, trem, café da manhã, banheiro, garota, menino, legal, geladeira, tela, equipe, usuário, conosco, contato, fato." },

  { nome: "pronome \"te\" com locução", padrao: palavra("(estou|está|estava|estamos|vou|vai|vamos|posso|pode|podia|quero|queria|preciso|precisa)\\s+te\\s+\\p{L}+"),
    instrucao: "\"Estou te vendo\", \"posso te ajudar\" → \"Estou vendo você\", \"Posso ajudar você\"." },

  { nome: "termo em inglês", padrao: palavra("Doc|UK|US|USA", "u"),
    instrucao: "\"Doc\" → \"Doutor\" se o personagem é homem, \"Doutora\" se é mulher (confira no glossário e no contexto; o mesmo personagem nunca alterna); \"UK\" → \"Reino Unido\"; \"US\"/\"USA\" → \"Estados Unidos\"." },

  { nome: "travessão na narração", teste: pt => pt.split("\n").some(l => !/^\*{0,3}—/.test(l.trim()) && /\s—\s/.test(l)), // linha a linha: narração e fala podem vir em blocos separados
    instrucao: "Travessão só em diálogo. Na narração, troque por vírgula, ponto e vírgula, dois-pontos, reticências ou parênteses." },

  // Imagem no meio do texto do original (emoji, ícone): o Apps Script manda como [IMG1], [IMG2]…
  { nome: "imagem perdida", teste: (pt, en) => {
      const marcas = t => (String(t).match(/\[IMG\d+\]/g) || []).sort().join(" ");
      return marcas(en) !== marcas(pt);
    },
    instrucao: "Marcadores [IMG1], [IMG2]… são imagens do livro (emoji, ícone): copie cada um exatamente igual, no mesmo lugar da frase, sem traduzir, mover ou remover." },

  // Original alterna fala e narração mais vezes que a tradução: narração ficou colada na fala
  // ("— Obrigada, Gunner. Ela saiu correndo…") ou fala colada na narração ("Ele rosnou. — Case comigo.").
  { nome: "narração colada na fala", dialogo: true, soCorrecao: true,
    teste: (pt, en) => temFala(en) && /—/.test(pt) && trechosPT(pt) < trechosEN(en),
    instrucao: "Toda troca entre fala e narração leva travessão, também depois de reticências: \"— Obrigada, Gunner. — Ela saiu correndo do banheiro.\" / \"— Fiquei furiosa — a voz dela falhou. — Quando voltou…\" / \"— Na verdade, estou muito… — acrescentei. — Estou muito apaixonada por você.\" (nunca \"estou muito... acrescentei.\"). Narração antes de uma fala fica numa linha e a fala começa outra linha com travessão." },

  // Palavrão do original que sumiu: "you look like shit" → "você está horrível",
  // "Fuck that" → "Que se dane", "beat the shit out of" → "espancava".
  { nome: "palavrão suavizado", soCorrecao: true,
    teste: (pt, en) => /\b(?:hell(?= yeah| no| of| with| out|,|!)|fuck\w*|shit\w*|bullshit|motherfuck\w*|bitch\w*|asshole\w*|dick\w*|cock\w*|pussy|goddamn\w*|damn\w*)\b/i.test(en) &&
      !palavra("porra|merda\\p{L}*|caralho|foda\\p{L}*|fod\\p{L}+|puta\\p{L}*|cacete|droga|desgraç\\p{L}*|maldit\\p{L}*|inferno|bosta|cretin\\p{L}*|babaca|idiota|vadia|cuzão|filh\\p{L}* da puta|pau|boceta|pinto|saco|escrot\\p{L}*|sacana\\p{L}*|diab\\p{L}*|cacet\\p{L}*").test(pt),
    instrucao: "O original tem palavrão e a tradução ficou sem nenhum: devolva o mesmo peso (\"you look like shit\" → \"você está um lixo\"/\"está uma merda\"; \"Fuck that\" → \"Foda-se isso\"; \"beat the shit out of\" → \"descer a porrada\"; \"get our shit together\" → \"tomar jeito, porra\"). Nunca suavize." },

  { nome: "termo fixo da série", soCorrecao: true,
    teste: (pt, en) => TERMOS_FIXOS.some(([e, errado]) => e.test(en) && errado.test(pt)),
    instrucao: (pt, en) => TERMOS_FIXOS.filter(([e, errado]) => e.test(en) && errado.test(pt)).map(t => t[2]).join(" ") },

  // Gagueira do original ("I was s-so worried", "I-I") que sumiu na tradução.
  { nome: "gagueira apagada", soCorrecao: true,
    teste: (pt, en) => contarGagueira(en) > contarGagueira(pt),
    instrucao: "O original tem gagueira (\"s-so\", \"I-I\"): mantenha na tradução, repetindo a primeira letra da palavra em português (\"t-tão\", \"E-eu\", \"l-ligações\")." },

  // TRAVAS DE CONTEÚDO (critica: true). Se continuarem quebradas depois das correções,
  // o parágrafo é traduzido de novo do zero; se ainda assim falhar, o trecho não é gravado.

  // Fala do original que sumiu na tradução ("James, I don't… I don't love you." cortada).
  // Só acusa quando a tradução também ficou menor que o inglês (juntar duas falas num
  // travessão só, sem perder nada, não conta).
  { nome: "fala perdida", dialogo: true, soCorrecao: true, critica: true,
    teste: (pt, en) => falasEN(en) > falasPT(pt) && contarPalavras(pt) < contarPalavras(en),
    instrucao: (pt, en) => falasEN(en) - falasPT(pt) === 1 && trechosPT(pt) < trechosEN(en)
      // Uma fala a menos e uma troca fala/narração a menos: quase sempre não sumiu nada,
      // faltou o travessão entre a fala e o verbo de fala ("estou muito... acrescentei. — Estou…").
      ? "Provavelmente nenhuma frase sumiu: faltou o travessão entre uma fala e a narração (verbo de fala), e a narração ficou colada na fala. " +
        "Confira cada troca entre fala e narração do inglês e ponha \" — \" em todas, também depois de reticências: \"— Na verdade, estou muito… — acrescentei. — Estou muito apaixonada por você.\" Não acrescente nem tire texto."
      : "Uma fala do original sumiu da tradução. Traduza o parágrafo inteiro de novo, frase por frase, com TODAS as falas do inglês, cada uma com travessão, no mesmo lugar em que aparecem." },

  // Parágrafo bem mais curto que o original: frase, gesto ou reação cortados
  // ("Her eyes snapped up from the plate." sumiu antes da fala).
  { nome: "trecho cortado", soCorrecao: true, critica: true,
    teste: (pt, en) => {
      // Frase curta encurta naturalmente ("I'm going to get your feet cleaned up now. Is that okay?" →
      // "Vou limpar seus pés agora. Tudo bem?"): só acusa quando falta um pedaço de verdade (7+ palavras).
      const e = contarPalavras(en), p = contarPalavras(pt);
      return e >= 15 && p < 0.65 * e && e - p >= 7;
    },
    instrucao: "A tradução ficou bem menor que o original: falta frase, gesto, reação ou detalhe. Confira frase por frase com o inglês e traduza o que faltou, no lugar certo, sem resumir." },

  // Fala de verdade no original: parágrafo que abre com aspas, ou aspas fechando depois de , ? ! …
  // (aspas de ênfase, título ou placa não contam).
  { nome: "fala sem travessão", dialogo: true, teste: (pt, en) => temFala(en) && !/—/.test(pt),
    instrucao: "O original tem fala entre aspas: em português, fala vai com travessão no início da linha, nunca aspas nem discurso indireto (\"— Oi — ela diz.\"). Se o mesmo parágrafo tiver narração e fala, separe em blocos com o mesmo número: [7] Ela desligou. / [7] — Droga. " +
      "Mas a fala de UM personagem nunca se divide em dois travessões seguidos (parece que outra pessoa respondeu): continue no mesmo bloco depois da narração (\"— Wilder? — ela pergunta, sonolenta. — Você está bem?\"). O verbo de fala depois de reticências também fica entre travessões: \"— Na verdade, estou muito… — acrescentei. — Estou muito apaixonada por você.\"" }
];


/** Texto completo de cada parágrafo traduzido (junta as linhas do mesmo número). */
function agruparPorNumero(blocos) {
  const mapa = new Map();
  blocos.forEach(b => mapa.set(b.num, (mapa.has(b.num) ? mapa.get(b.num) + "\n" : "") + b.texto));
  return mapa;
}

function textoEN(en, num) {
  const p = en[num - 1];
  return typeof p === "string" ? p : (p && (p.texto || p.text)) || "";
}


/**
 * Fala do mesmo personagem quebrada em dois travessões seguidos, no mesmo §:
 * "— Wilder? — A voz dela vem do lado." + "— Você está bem?" vira um bloco só.
 * Se o bloco anterior termina na narração (nº ímpar de " — " internos), continua com " — ";
 * se termina dentro da fala, só tira o travessão do seguinte.
 */
function juntarFalaDividida(blocos) {
  const fala = t => /^\*{0,3}— /.test(t);
  return blocos.reduce((saida, b) => {
    const ant = saida[saida.length - 1];
    if (ant && ant.num === b.num && !ant.nivel && !b.nivel && fala(ant.texto) && fala(b.texto)) {
      const terminaNaNarracao = (ant.texto.match(/\s—\s/g) || []).length % 2 === 1;
      ant.texto += " " + (terminaNaNarracao ? b.texto : b.texto.replace(/^(\*{0,3})— /, "$1"));
      return saida;
    }
    saida.push({ ...b });
    return saida;
  }, []);
}


/**
 * Linha repetida no mesmo §: "Antes que Gunner pudesse responder, o celular vibrou no bolso."
 * seguida de "O celular vibrou no bolso." A linha que só repete o que o bloco anterior
 * do mesmo § já disse é removida.
 */
function semLinhaRepetida(blocos) {
  const norm = t => String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\d ]+/gu, " ").replace(/\s+/g, " ").trim();
  return blocos.filter((b, i) => {
    const ant = blocos[i - 1];
    if (!ant || ant.num !== b.num || ant.nivel || b.nivel) return true;
    const n = norm(b.texto);
    return !(n.split(" ").length >= 3 && norm(ant.texto).includes(n));
  });
}


/* ---------- Mensagens de texto (skill: nome em negrito, mensagem em itálico) ---------- */

/** O parágrafo do original é a linha de quem envia a mensagem? ("Mae:", "**Gunner**") */
function ehRemetente(en, num) {
  const bruto = textoEN(en, num).trim();
  if (!bruto || nivelOriginal(en, num)) return false;
  const negrito = /^\*\*[^*]+\*\*$/.test(bruto);
  const t = bruto.replace(/\*+/g, "").trim();
  if (!/^\p{Lu}[\p{L}’'.-]*(?: \p{Lu}[\p{L}’'.-]*){0,2}:?$/u.test(t)) return false;
  if (NAO_E_REMETENTE.test(t.replace(/:$/, ""))) return false;
  return t.endsWith(":") || negrito;
}

/** Nome e mensagem na mesma linha do original: "Mae: Hey, girl!" → { nome, msg } ou null. */
const NAO_E_REMETENTE = /^(?:then|now|before|after|later|chapter|part|prologue|epilogue|note|notes|ps|p\.s\.|rule|step|warning|update|subject|from|to|date|time|location|re|day|week|month|year)$/i;
function mensagemNaLinha(en, num) {
  const bruto = textoEN(en, num).trim();
  if (!bruto || nivelOriginal(en, num)) return null;
  const m = bruto.match(/^\*{0,3}(\p{Lu}[\p{L}’'.-]*(?: \p{Lu}[\p{L}’'.-]*){0,2})\*{0,3}:\*{0,3}\s+(\S[\s\S]*)$/u);
  if (!m || NAO_E_REMETENTE.test(m[1])) return null;
  return { nome: m[1], msg: m[2] };
}

/** O parágrafo do original é uma mensagem de texto (vem logo depois da linha de quem envia)? */
function ehMensagem(en, num) {
  return num > 1 && ehRemetente(en, num - 1) && !ehRemetente(en, num) && !!textoEN(en, num).trim();
}

/**
 * Formata a troca de mensagens mesmo que o original venha sem formatação:
 * "Mae:" → "**Mae**"; a mensagem da linha seguinte → "*Oi, amiga!*" (sem aspas, sem travessão).
 */
function formatarMensagens(blocos, en) {
  const italico = t => {
    t = String(t).trim().replace(/^—\s*/, "").replace(/^[“"]\s*/, "").replace(/\s*[”"]$/, "");
    return /^\*[^*][\s\S]*[^*]\*$/.test(t) || t.includes("*") ? t : "*" + t + "*";
  };

  // "Mae: Hey, girl!" na mesma linha do original → "**Mae**" numa linha e "*Oi, amiga!*" na seguinte.
  const porNumero = new Map();
  blocos.forEach(b => porNumero.set(b.num, (porNumero.get(b.num) || []).concat(b)));
  blocos = [...porNumero.entries()].sort((a, b) => a[0] - b[0]).flatMap(([num, lista]) => {
    if (!mensagemNaLinha(en, num) || lista.some(b => b.nivel)) return lista;
    if (lista.length === 1) {
      const m = lista[0].texto.trim().match(/^\**([^:*]{1,40}?)\**:\**\s*(\S[\s\S]*)$/);
      if (!m) return lista;
      return [{ ...lista[0], texto: "**" + m[1].trim() + "**" }, { ...lista[0], texto: italico(m[2]) }];
    }
    const nome = lista[0].texto.replace(/\*+/g, "").replace(/:\s*$/, "").trim();
    return [{ ...lista[0], texto: "**" + nome + "**" }].concat(lista.slice(1).map(b => ({ ...b, texto: italico(b.texto) })));
  });

  return blocos.map(b => {
    if (b.nivel) return b;
    if (ehRemetente(en, b.num)) {
      const nome = b.texto.replace(/\*+/g, "").replace(/:\s*$/, "").trim();
      return nome && nome.split(/\s+/).length <= 3 ? { ...b, texto: "**" + nome + "**" } : b;
    }
    if (ehMensagem(en, b.num)) {
      let t = b.texto.trim().replace(/^—\s*/, "").replace(/^[“"]\s*/, "").replace(/\s*[”"]$/, "");
      if (/^\*[^*]/.test(t) && /[^*]\*$/.test(t)) return { ...b, texto: t }; // já em itálico
      if (t.includes("*")) return { ...b, texto: t };                        // itálico parcial: não mexe
      return { ...b, texto: "*" + t + "*" };
    }
    return b;
  });
}


/** Aplica as autocorreções. Devolve os blocos corrigidos. Com o original, formata também as mensagens. */
function autocorrigir(blocos, en) {
  if (en) blocos = formatarMensagens(blocos, en);
  return juntarFalaDividida(semLinhaRepetida(blocos)).map(b => {
    let t = b.texto;
    AUTOCORRECOES.forEach(([de, para]) => { t = t.replace(de, para); });
    t = t.replace(/^(\*{1,3})—\s*/, "— $1"); // *— Texto* → — *Texto* (fala de rádio, telefone)
    return { ...b, texto: t };
  });
}


/* ---------- Títulos (Título 1 a 4 do Google Docs) ---------- */

const MAX_PALAVRAS_TITULO = 12; // parágrafo maior que isso no original nunca vira título

/** Nível de título do parágrafo no original (1 a 4), ou 0 se for texto comum. */
function nivelOriginal(en, num) {
  const p = en[num - 1];

  // Original marcado no próprio texto: "# Chapter 1", "## Jace".
  if (typeof p === "string") {
    const m = p.trim().match(/^(#{1,4})\s/);
    return m ? m[1].length : 0;
  }
  if (!p || typeof p !== "object") return 0;

  const v = p.nivel ?? p.heading ?? p.estilo ?? p.titulo ?? "";
  if (typeof v === "number") return v >= 1 && v <= 4 ? v : 0;

  const s = String(v).toUpperCase().replace(/[\s_]/g, "");
  if (s === "TITLE") return 1;
  if (s === "SUBTITLE") return 2;
  const m = s.match(/(?:HEADING|TITULO|TÍTULO)([1-6])/);
  return m ? Math.min(Number(m[1]), 4) : 0;
}

/**
 * Define o nível final de cada bloco:
 * - se o original tem título, usa o nível do original (a IA não muda);
 * - se não tem, aceita o "#" da IA só em parágrafo curto (título de verdade).
 */
function ajustarTitulos(blocos, en) {
  return blocos.map(b => {
    // Rede de segurança: nenhum "#" de markdown chega ao Doc como texto.
    if (/^[*_\s]*#{1,6}/.test(b.texto)) {
      const nivelIA = b.texto.replace(/^[*_\s]*/, "").match(/^#+/)[0].length;
      b = { ...b, nivel: b.nivel || Math.min(nivelIA, 4),
        texto: b.texto.replace(/^[*_\s]*#{1,6}\s*/, "").replace(/^[*_]+|[*_]+$/g, "").trim() };
    }

    const original = nivelOriginal(en, b.num);
    if (original) return { ...b, nivel: original };

    const curto = textoEN(en, b.num).trim().split(/\s+/).length <= MAX_PALAVRAS_TITULO;
    return { ...b, nivel: curto ? (b.nivel || 0) : 0 };
  });
}


/** Lista de violações: [{ num, regras: [nome...], instrucoes: [...] }] */
function checarRegras(blocos, en) {
  const violacoes = [];

  agruparPorNumero(blocos).forEach((pt, num) => {
    const enTexto = textoEN(en, num);
    const mensagem = ehMensagem(en, num) || ehRemetente(en, num) || !!mensagemNaLinha(en, num);
    const quebradas = REGRAS.filter(r => !(mensagem && r.dialogo) && (r.teste ? r.teste(pt, enTexto) : r.padrao.test(pt)));
    if (quebradas.length) {
      violacoes.push({ num, regras: quebradas.map(r => r.nome),
        criticas: quebradas.filter(r => r.critica).map(r => r.nome),
        instrucoes: quebradas.map(r => typeof r.instrucao === "function" ? r.instrucao(pt, enTexto) : r.instrucao) });
    }
  });

  return violacoes;
}


/** Lembrete curto que vai no FIM de todo pedido (a IA dá mais peso ao que lê por último). */
function lembreteFinal() {
  return "\n\n=== ANTES DE RESPONDER, CONFIRA (regras SB, sem exceção) ===\n" +
    "- Siga a skill inteira e o Doc de exemplos SB do começo ao fim do trecho, não só no início.\n" +
    "- Traduza TODOS os parágrafos, na ordem, sem resumir, cortar ou juntar.\n" +
    "- Responda só com os parágrafos [número] texto. Nada de observações, notas ou comentários fora deles: dúvida para a revisora vai numa linha [G] CONFERIR.\n" +
    "- Antes de traduzir, leia o trecho inteiro e entenda a cena: quem está presente, quem fala com quem, onde estão, o que acontece e o tom. Traduza cada frase pelo sentido NA CENA, nunca isolada.\n" +
    REGRAS.filter(r => !r.soCorrecao).map(r => "- " + r.instrucao).join("\n") + "\n" +
    "- Mensagem de texto ou chat (mesmo sem formatação no inglês): nome de quem envia em negrito numa linha (\"**Mae**\"), a mensagem em itálico na linha seguinte (\"*Chego em cinco minutos!*\"), sem aspas e sem travessão. Vale também quando o inglês traz nome e mensagem na mesma linha (\"Mae: Hey, girl!\"). Se o original não diz quem enviou (comum quando é quem narra), deduza pelo contexto (a resposta seguinte, quem está no grupo, quem narra) e ponha o nome em negrito mesmo assim.\n" +
    "- Fala hesitante usa reticências, nunca travessão colado na palavra (\"Eu… e… não sei.\"). Isso não tira o travessão da narração: fala que termina em reticências e vem seguida do verbo de fala leva \" — \" normalmente (\"— Na verdade, estou muito… — acrescentei. — Estou muito apaixonada por você.\").\n" +
    "- Mesmo tempo verbal do original; palavrões e cenas explícitas com o mesmo peso, sem suavizar.\n" +
    "- TÍTULOS: comece a linha de todo título com # e um espaço, mesmo que o original não esteja formatado como título:\n" +
    "  # = parte, capítulo, prólogo, epílogo (\"[1] # Capítulo 1\");\n" +
    "  ## = título logo abaixo dele: nome do capítulo ou de quem narra (\"[2] ## Jace\");\n" +
    "  ### = subtítulo: lugar, data, tempo (\"[3] ### Dois anos antes\");\n" +
    "  #### = divisão menor dentro do capítulo.\n" +
    "  Texto comum, fala e epígrafe nunca levam #.";
}


/** Confere se a skill e o Doc de exemplos chegaram. Devolve o problema, ou "" se estiver tudo certo. */
function conferirInstrucoes(instrucoes, pedido) {
  const tudo = String(instrucoes || "") + "\n" + String(pedido || "");

  if (String(instrucoes || "").length < TAMANHO_MINIMO_SKILL) {
    return "A skill chegou incompleta à IA (" + String(instrucoes || "").length + " caracteres). Confira o Doc de regras no Config.";
  }

  const faltando = MARCAS_OBRIGATORIAS.filter(m => !tudo.toUpperCase().includes(m.marca.toUpperCase()));
  if (faltando.length) {
    return "Não chegou à IA: " + faltando.map(m => m.nome).join(", ") + ". Confira o ID_EXEMPLOS no Config.gs.";
  }

  return "";
}


/**
 * Tira o "’s" possessivo dos nomes próprios, só para a conferência: "Hawk’s" → "Hawk".
 * Não mexe em contrações comuns no início de frase ("It’s", "That’s", "She’s", "Let’s"…).
 */
const CONTRACOES = new Set(["it", "that", "he", "she", "let", "what", "there", "here", "who", "where", "how", "when",
  "why", "everything", "nothing", "something", "someone", "everyone", "anyone", "this", "today", "tonight", "one", "mine"]);
function semPossessivo(texto) {
  return String(texto || "").replace(/(?<!\p{L})(\p{Lu}[\p{L}-]*)[’'](s)(?!\p{L})/gu,
    (todo, nome) => CONTRACOES.has(nome.toLowerCase()) ? todo : nome);
}

module.exports = { falaPerdidaCerta, semPossessivo, REFINO, instrucoesDoEstilo, dicasDoTrecho, autocorrigir, checarRegras, lembreteFinal, conferirInstrucoes, textoEN, ajustarTitulos };
