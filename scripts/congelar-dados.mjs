// Congela um dia completo da API em public/dados/, para a versão congelada do site.
// Baixa todos os pacotes que as telas usam, confere o envelope do contrato 1.x e só troca
// os arquivos atuais se tudo vier certo. No fim, acerta VITE_DATA_CONGELADA em .env.production.
//
// Uso (a chave nunca é impressa):
//   API_BASE_URL=... API_KEY=... node scripts/congelar-dados.mjs
//   node scripts/congelar-dados.mjs --env "../front-end-tcc/front-end-tcc/.env.development.local"
import fs from 'node:fs';
import path from 'node:path';

const SIMULTANEOS = 20;
const INDICES = ['IBOV', 'CDI', 'IPCA', 'SELIC', 'USDBRL', 'BRENT', 'IDIV', 'IFIX', 'SMLL', 'IVVB11'];
// séries que a tela tolera faltar (o site cai para outra conta ou esconde o gráfico)
const OPCIONAIS = new Set(['SELIC', 'USDBRL', 'BRENT', 'IVVB11']);

function lerEnv() {
  const env = { API_BASE_URL: process.env.API_BASE_URL, API_KEY: process.env.API_KEY };
  const i = process.argv.indexOf('--env');
  if (i > -1 && process.argv[i + 1]) {
    for (const linha of fs.readFileSync(process.argv[i + 1], 'utf8').split(/\r?\n/)) {
      const m = linha.match(/^\s*(API_BASE_URL|API_KEY)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  if (!env.API_BASE_URL || !env.API_KEY) {
    console.error('Faltam API_BASE_URL e API_KEY (no ambiente ou num arquivo passado com --env).');
    process.exit(1);
  }
  return env;
}

const env = lerEnv();
const base = env.API_BASE_URL.replace(/\/+$/, '');

async function pedir(caminho, { opcional = false } = {}) {
  for (let tentativa = 1; ; tentativa += 1) {
    const resp = await fetch(`${base}/v1/${caminho}`, { headers: { 'X-API-Key': env.API_KEY } });
    if (resp.status === 404 && opcional) return null;
    if (resp.ok) return resp.json();
    if (tentativa >= 3 || resp.status < 500) throw new Error(`${caminho}: HTTP ${resp.status}`);
    await new Promise((r) => setTimeout(r, 1500 * tentativa));
  }
}

async function emLotes(itens, fn) {
  const saida = [];
  for (let i = 0; i < itens.length; i += SIMULTANEOS) {
    saida.push(...(await Promise.all(itens.slice(i, i + SIMULTANEOS).map(fn))));
  }
  return saida;
}

function conferir(nome, json) {
  const problemas = [];
  if (!json || typeof json !== 'object') problemas.push('vazio');
  else {
    if (!String(json.versao_contrato ?? '').startsWith('1.')) problemas.push(`versão ${json.versao_contrato}`);
    if (!Array.isArray(json.registros)) problemas.push('sem "registros"');
  }
  if (problemas.length) throw new Error(`${nome}: ${problemas.join(', ')}`);
  return json;
}

/** Junta os envelopes de várias consultas por ticker num pacote só, como os arquivos de public/dados. */
function juntar(pacote, envelopes) {
  const validos = envelopes.filter(Boolean);
  if (validos.length === 0) throw new Error(`${pacote}: nenhuma consulta voltou`);
  const { registros: _r, ...cabeca } = validos[0];
  return { ...cabeca, pacote, registros: validos.flatMap((e) => e.registros ?? []) };
}

console.log(`Baixando de ${new URL(base).host} …`);
const pacotes = {};

for (const nome of ['acoes', 'resumo_acao', 'mercado_dia', 'noticias_dia']) {
  pacotes[nome] = conferir(nome, await pedir(nome));
}
const execucao = conferir('execucao', await pedir('execucao/ultima'));
pacotes.execucao = { ...execucao, pacote: 'execucao' };
// só congela um dia que terminou bem: execução parcial ou com falha mantém os dados anteriores
const statusExecucao = execucao.registros.at(-1)?.status;
if (statusExecucao !== 'ok' && !process.argv.includes('--aceitar-parcial')) {
  console.error(`Execução do dia com status "${statusExecucao}": os dados atuais ficam como estão.`);
  process.exit(2);
}

const top = await pedir('experimento/top', { opcional: true });
const historico = await pedir('experimento/historico', { opcional: true });
if (top) pacotes.experimento_top = top;
if (historico) pacotes.experimento_historico = historico;

const tickers = pacotes.acoes.registros.map((r) => r.ticker).filter(Boolean);
const series = [...tickers, ...tickers.map((t) => `SETOR_SEM:${t}`), ...INDICES];

const envSeries = await emLotes(series, (t) =>
  pedir(`series_diarias/${encodeURIComponent(t)}?janela=1a`, { opcional: true }).then((e) => {
    if (!e && !OPCIONAIS.has(t) && !t.startsWith('SETOR_SEM:')) console.warn(`  sem série: ${t}`);
    return e;
  }),
);
pacotes.series_diarias = juntar('series_diarias', envSeries);
pacotes.proventos = juntar('proventos', await emLotes(tickers, (t) => pedir(`proventos/${encodeURIComponent(t)}`, { opcional: true })));
pacotes.fundamentos_trimestrais = juntar(
  'fundamentos_trimestrais',
  await emLotes(tickers, (t) => pedir(`fundamentos_trimestrais/${encodeURIComponent(t)}`, { opcional: true })),
);

// grava numa pasta temporária e só depois troca a de verdade
const destino = path.resolve('public', 'dados');
const temp = `${destino}.novo`;
fs.rmSync(temp, { recursive: true, force: true });
fs.mkdirSync(temp, { recursive: true });
for (const [nome, json] of Object.entries(pacotes)) {
  fs.writeFileSync(path.join(temp, `${nome}.json`), JSON.stringify(json));
  const kb = (fs.statSync(path.join(temp, `${nome}.json`)).size / 1024).toFixed(0);
  console.log(`${`${nome}.json`.padEnd(30)} ${String(json.registros?.length ?? '-').padStart(5)} registros  ${kb} KB`);
}
fs.rmSync(destino, { recursive: true, force: true });
fs.renameSync(temp, destino);

// "hoje" da versão congelada = dia da publicação (data da execução); sem ela, o dia seguinte ao pregão
const pregao = pacotes.mercado_dia.registros[0]?.data_referencia;
const ehData = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x ?? '');
if (ehData(pregao)) {
  const publicado = pacotes.execucao.registros.at(-1)?.data_referencia;
  const d = new Date(`${pregao}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  const hoje = ehData(publicado) && publicado > pregao ? publicado : d.toISOString().slice(0, 10);
  const arq = path.resolve('.env.production');
  const texto = fs.readFileSync(arq, 'utf8').replace(/^VITE_DATA_CONGELADA=.*$/m, `VITE_DATA_CONGELADA=${hoje}`);
  fs.writeFileSync(arq, texto);
  console.log(`\nPregão congelado: ${pregao}. VITE_DATA_CONGELADA=${hoje} em .env.production.`);
}
console.log(`Experimento: top ${top ? 'ok' : 'ausente'}, histórico ${historico ? 'ok' : 'ausente'}.`);
console.log('Pronto. Rode os testes e o build, confira em `npm run dev` e envie ao GitHub.');
