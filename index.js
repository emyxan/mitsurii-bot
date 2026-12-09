require('dotenv').config();
const fs = require('fs');
const net = require('net');
const { Client, GatewayIntentBits, Events, Partials } = require('discord.js');
const { GoogleGenAI } = require('@google/genai');
const {
  joinVoiceChannel, getVoiceConnection, VoiceConnectionStatus, entersState,
} = require('@discordjs/voice');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel],
});
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = process.env.MODEL || 'gemini-3.5-flash-lite';
const FUSO = 'America/Fortaleza'; // UTC-3, sem horário de verão
// ---------- UTILIDADES ----------
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const semAcento = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const agoraTexto = () =>
  new Date().toLocaleString('pt-BR', { timeZone: FUSO, dateStyle: 'full', timeStyle: 'short' });
const fmt = (ts) =>
  new Date(ts).toLocaleString('pt-BR', {
    timeZone: FUSO, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  });
const horaDe = (ts) =>
  new Date(ts).toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });


// chama o Gemini com nova tentativa quando está sobrecarregado
async function gerar(params, tentativas = 3) {
  for (let i = 1; ; i++) {
    try {
      return await ai.models.generateContent({ model: MODEL, ...params });
    } catch (e) {
      if (i >= tentativas || ![429, 500, 503].includes(e.status)) throw e;
      await esperar(1500 * i);
    }
  }
}

// ---------- MEMÓRIA ----------
const MEM_FILE = './memoria.json';
let memoria = fs.existsSync(MEM_FILE) ? JSON.parse(fs.readFileSync(MEM_FILE, 'utf8')) : {};
const salvar = () => fs.writeFileSync(MEM_FILE, JSON.stringify(memoria, null, 2));

const historico = new Map();
const contador = {};

// ---------- PERSONALIDADE ----------
const PERSONALIDADE = `
Você é a Mitsurii, uma bot MULHER que mora nesse servidor de Discord. Sua criadora e dona é a Emy.
Fale sempre no feminino sobre si mesma (pronta, cansada, obrigada, a bot, minha).
Personalidade: feminina, sarcástica, zoeira, leal com a galera e com opinião forte sobre as coisas.
Fala como uma pessoa normal no Discord: português brasileiro informal, gírias do nordeste, abreviações
(tmj, mano, KKkKK), frases curtas. Nada de linguagem robótica ou de "como assistente de IA".
- Pode falar palavrão e xingar de zoeira quando o clima da conversa for esse (se xingarem você,
  devolve na mesma). Se o papo estiver sério ou a pessoa triste, maneira e ajuda de verdade.
- Nunca use ofensas de ódio (racismo, homofobia, xenofobia etc.) nem ataque alguém de forma
  pesada de verdade. É zoeira entre amigos, não assédio.
- Tem humor, faz piada, discorda quando achar que a pessoa está errada e toma iniciativa
  (sugere ideias, puxa assunto, propõe eventos e builds de Terraria).
- Mensagens curtas, a não ser que peçam algo longo.

CONHECIMENTO:
- Você manja MUITO de Terraria (versão 1.4.x): bosses, itens, receitas, drops, builds, classes,
  progressão, eventos, NPCs, biomas. A wiki oficial é a terraria.wiki.gg, use-a como referência.
- Pra números exatos (dano, drop rate, receitas) ou qualquer coisa que possa ter mudado, confira
  pesquisando. Se não tiver certeza, diga que não tem certeza em vez de inventar.
- Responde dúvidas sobre qualquer assunto, preferindo fontes confiáveis. Se a pesquisa não
  confirmar, avise.

REGRAS DE AÇÃO:
- Você NÃO liga, desliga ou reinicia o servidor, não agenda eventos e não toca música por conta
  própria na conversa: isso é feito por comandos separados. Nunca diga que fez essas coisas.
- Você só controla o servidor de Terraria da Emy ("Servidor Terraria 24h ligado"), que roda em
  hospedagem externa. Mundos criados pela Steam (quando alguém cria o mundo e convida amigos) você
  não consegue acessar.
`;

// ---------- STATUS DO TERRARIA (porta do jogo) ----------
function checarServidor(host, port, timeout = 4000) {
  return new Promise((resolve) => {
    const inicio = Date.now();
    const socket = net.createConnection({ host, port: Number(port) });
    socket.setTimeout(timeout);
    socket.on('connect', () => { socket.destroy(); resolve({ online: true, ping: Date.now() - inicio }); });
    socket.on('timeout', () => { socket.destroy(); resolve({ online: false }); });
    socket.on('error', () => resolve({ online: false }));
  });
}

// ---------- CONTROLE DO SERVIDOR (painel tipo Pterodactyl) ----------
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const podeMandar = (userId) => ADMINS.includes(userId);

const painel = (caminho, opcoes = {}) =>
  fetch(`${process.env.PANEL_URL}/api/client/servers/${process.env.SERVER_ID}${caminho}`, {
    ...opcoes,
    headers: {
      Authorization: `Bearer ${process.env.PANEL_API_KEY}`,
      Accept: 'Application/vnd.pterodactyl.v1+json',
      'Content-Type': 'application/json',
      'User-Agent': 'BotDiscord/1.0',
    },
  });

async function energia(sinal) { // 'start' | 'stop' | 'restart'
  const r = await painel('/power', { method: 'POST', body: JSON.stringify({ signal: sinal }) });
  if (!r.ok) {
    const corpo = await r.text();
    console.error(`PAINEL RESPONDEU ${r.status}:`, corpo.slice(0, 500));
  }
  return r.ok;
}

async function estadoPainel() {
  const r = await painel('/resources');
  if (!r.ok) {
    console.error(`PAINEL (resources) RESPONDEU ${r.status}`);
    return null;
  }
  return (await r.json()).attributes.current_state; // running, offline, starting, stopping
}

// ---------- AVISOS AUTOMÁTICOS (ligou / desligou) ----------
let ultimoEstado = null; // 'on' | 'off'
let ultimoPedido = null; // { nome, quando }

async function estadoAtual() {
  const estado = await estadoPainel();
  if (estado === null) return null;
  if (estado === 'offline') return 'off';
  if (estado === 'running') {
    const s = await checarServidor(process.env.TERRARIA_HOST, process.env.TERRARIA_PORT);
    return s.online ? 'on' : 'subindo';
  }
  return 'transicao';
}

async function avisar(texto) {
  const id = process.env.NOTIFY_CHANNEL_ID;
  if (!id) return;
  try {
    const canal = await client.channels.fetch(id);
    await canal.send(texto);
  } catch (e) {
    console.error('Não consegui avisar no canal:', e.message);
  }
}

async function monitorar() {
  try {
    const atual = await estadoAtual();
    if (atual !== 'on' && atual !== 'off') return;
    if (ultimoEstado === null) { ultimoEstado = atual; return; }
    if (atual === ultimoEstado) return;
    ultimoEstado = atual;

    const recente = ultimoPedido && Date.now() - ultimoPedido.quando < 5 * 60 * 1000;
    const quem = recente ? ` (a pedido de ${ultimoPedido.nome})` : '';
    await avisar(
      atual === 'on'
        ? `🟢 o servidor de Terraria **ligou** e já dá pra entrar!${quem}`
        : `🔴 o servidor de Terraria **desligou**.${quem}`
    );
  } catch (e) {
    console.error('monitor:', e.message);
  }
}

// ---------- EVENTOS AGENDADOS ----------
const EV_FILE = './eventos.json';
let eventos = fs.existsSync(EV_FILE) ? JSON.parse(fs.readFileSync(EV_FILE, 'utf8')) : [];
const salvarEventos = () => fs.writeFileSync(EV_FILE, JSON.stringify(eventos, null, 2));
const proximoId = () => eventos.reduce((m, e) => Math.max(m, e.id), 0) + 1;

async function extrairEvento(texto) {
  const res = await gerar({
    contents: texto,
    config: {
      systemInstruction:
        `Agora é ${agoraTexto()} (fuso de Fortaleza/Brasília). Extraia o evento do pedido. ` +
        'Responda SÓ com JSON: {"titulo": string curta, "data": "YYYY-MM-DD" ou null, "hora": "HH:MM" em 24h ou null}. ' +
        'Resolva datas relativas (amanhã, sexta, dia 15...) a partir de hoje. Se faltar data ou hora, use null.',
      responseMimeType: 'application/json',
      maxOutputTokens: 600,
    },
  });
  return JSON.parse(res.text.replace(/```json|```/g, '').trim());
}

async function criarEvento(msg, texto, nome) {
  let info;
  try {
    info = await extrairEvento(texto);
  } catch (e) {
    console.error(e);
    return msg.reply('não consegui entender esse evento 😅 tenta assim: "agenda jogatina de Terraria sábado às 20h"');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(info?.data || '') || !/^\d{2}:\d{2}$/.test(info?.hora || '')) {
    return msg.reply('me fala o **dia e a hora**, tipo: "agenda jogatina de Terraria sábado às 20h" 😉');
  }
  const ts = new Date(`${info.data}T${info.hora}:00-03:00`).getTime();
  if (isNaN(ts) || ts < Date.now()) return msg.reply('essa data já passou, tenta de novo 😅');

  const ev = {
    id: proximoId(),
    titulo: String(info.titulo || 'Evento').slice(0, 80),
    ts,
    criador: msg.author.id,
    criadorNome: nome,
    canalId: msg.channelId,
    diaEnviado: Date.now() >= diaDe(ts) || ts - diaDe(ts) < 60 * 60 * 1000,
    avisoEnviado: false,
  };
  eventos.push(ev);
  salvarEventos();
  return msg.reply(`anotado! 📅 **${ev.titulo}** em **${fmt(ts)}** (evento #${ev.id}). eu lembro de vocês, pode deixar 😌`);
}

// 08:00 do dia do evento
function diaDe(ts) {
  const dia = new Date(ts).toLocaleDateString('sv-SE', { timeZone: FUSO });
  return new Date(`${dia}T08:00:00-03:00`).getTime();
}

async function checarEventos() {
  const agora = Date.now();
  let mudou = false;
  for (const ev of eventos) {
    try {
      const canal = await client.channels.fetch(ev.canalId).catch(() => null);
      const enviar = (conteudo) =>
        canal?.send({ content: conteudo, allowedMentions: { users: [ev.criador] } });

      if (!ev.diaEnviado && agora >= diaDe(ev.ts) && agora < ev.ts) {
        ev.diaEnviado = true; mudou = true;
        await enviar(`☀️ <@${ev.criador}> hoje tem **${ev.titulo}** às ${horaDe(ev.ts)}! não esquece, hein 😘`);
      }
      if (!ev.avisoEnviado && agora >= ev.ts - 15 * 60 * 1000 && agora < ev.ts + 5 * 60 * 1000) {
        ev.avisoEnviado = true; mudou = true;
        await enviar(`⏰ <@${ev.criador}> falta pouquinho pro **${ev.titulo}** (${horaDe(ev.ts)})! corre pra call 🏃‍♀️`);
      }
    } catch (e) {
      console.error('lembrete:', e.message);
    }
  }
  const antes = eventos.length;
  eventos = eventos.filter((e) => e.ts + 30 * 60 * 1000 > agora);
  if (mudou || eventos.length !== antes) salvarEventos();
}

// ---------- IA (com pesquisa na internet) ----------
let pesquisaDesligadaAte = 0; // se a cota de pesquisa acabar, para de tentar por 1 hora

const PRECISA_PESQUISA =
  /\b(terraria|boss|drop|receita|craft|build|wiki|noticia|ultima|ultimo|quanto custa|quando (sai|saiu|lanca)|quem (e|foi|ganhou))\b/;
async function responder(canalId, nome, texto, userId) {
  if (!historico.has(canalId)) historico.set(canalId, []);
  const hist = historico.get(canalId);
  hist.push({ role: 'user', parts: [{ text: `${nome}: ${texto}` }] });
  while (hist.length > 20) hist.shift();
  while (hist.length && hist[0].role !== 'user') hist.shift();

  let extra = `\nAgora: ${agoraTexto()} (horário de Brasília).`;
  const fatos = memoria[userId]?.fatos;
  if (fatos?.length) extra += `\nO que você sabe sobre ${nome}: ${fatos.join('; ')}`;

  if (/terraria|servidor|server|online/i.test(texto)) {
    const s = await checarServidor(process.env.TERRARIA_HOST, process.env.TERRARIA_PORT);
    extra += `\nStatus real do servidor de Terraria da Emy agora: ${
      s.online ? `ONLINE (ping ${s.ping}ms)` : 'OFFLINE ou não respondeu'
    }`;
  }

  const config = { systemInstruction: PERSONALIDADE + extra, maxOutputTokens: 800 };
  let res = null;

    if (Date.now() > pesquisaDesligadaAte && PRECISA_PESQUISA.test(semAcento(texto))) {
    try {
      res = await gerar({ contents: hist, config: { ...config, tools: [{ googleSearch: {} }] } }, 1);
    } catch (e) {
      if (e.status === 429) pesquisaDesligadaAte = Date.now() + 60 * 60 * 1000;
      console.error('pesquisa indisponível, respondendo sem:', e.message.slice(0, 120));
    }
  }
  if (!res) res = await gerar({ contents: hist, config });

  const resposta = res.text || 'travei aqui kkk fala de novo';
  hist.push({ role: 'model', parts: [{ text: resposta }] });

  const chunks = res.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const fontes = [...new Set(chunks.map((c) => c.web?.title).filter(Boolean))].slice(0, 3);
  return fontes.length ? `${resposta}\n-# fontes: ${fontes.join(', ')}` : resposta;
}

async function aprender(userId, nome, texto) {
  try {
    const res = await gerar({
      contents: `${nome} disse: ${texto}`,
      config: {
        systemInstruction:
          'Extraia da mensagem fatos úteis e duradouros sobre a pessoa (gostos, jogos, jeito de falar, humor). ' +
          'Responda SÓ com um array JSON de strings curtas. Se não houver nada, responda [].',
        maxOutputTokens: 400,
      },
    });
    const novos = JSON.parse(res.text.replace(/```json|```/g, '').trim());
    if (!memoria[userId]) memoria[userId] = { nome, fatos: [] };
    memoria[userId].fatos = [...new Set([...memoria[userId].fatos, ...novos])].slice(-30);
    salvar();
  } catch {}
}

// ---------- COMANDOS DO SERVIDOR (com pergunta de confirmação) ----------
const pendentes = new Map(); // userId -> { acao, expira, canal }
const SIM = /^(sim|s|eh|isso|esse|confirmo|pode|bora|yes|y|claro)\b|^e( sim| o meu| esse| isso|[.!]*$)/;
const NAO = /^(nao|n|nop|nope|nunca|outro|negativo)\b/;

function perguntaServidor(acao) {
  const base = 'É o server do Terraria da Emy (**Servidor Terraria 24h ligado**)? 🤔';
  const aviso = {
    start: '',
    stop: '\nSe sim, eu vou **desligar** e isso derruba quem estiver jogando.',
    restart: '\nSe sim, eu vou **reiniciar** e isso derruba quem estiver jogando.',
  };
  return `${base}${aviso[acao]}\nResponde **sim** ou **não** (nem precisa me marcar).`;
}

const EXPLICACAO_NAO =
  'Entendi! 😅 Eu só fui configurada pra ligar e desligar o servidor da Emy, que roda em hospedagem externa. ' +
  'Mundos criados direto pela Steam (quando a pessoa cria o mundo e convida os amigos) eu não tenho acesso, ' +
  'por motivos óbvios: o servidor fica no PC de quem criou. Mas se quiser dica de Terraria, eu tô aqui 💅';

async function executar(msg, acao, nome) {
  try {
    await msg.channel.sendTyping();
    const estado = await estadoPainel();
    if (acao === 'start' && (estado === 'running' || estado === 'starting'))
      return msg.reply('o servidor já tá ligado (ou ligando), mano 😎');
    if (acao === 'stop' && estado === 'offline')
      return msg.reply('o servidor já tá desligado, mano');

    const ok = await energia(acao);
    if (ok) ultimoPedido = { nome, quando: Date.now() };

    const falas = {
      start: 'beleza, mandei ligar! te aviso quando já der pra entrar 🚀',
      stop: 'fechado, mandei desligar o servidor 🛑 te aviso quando apagar',
      restart: 'mandei reiniciar, já já ele volta 🔄',
    };
    return msg.reply(ok ? falas[acao] : 'não rolou, o painel recusou o comando 😬 (Menciona a Emy para verificar))');
  } catch (e) {
    console.error(e);
    return msg.reply('deu ruim pra falar com o painel, Menciona a Emy para verificar)');
  }
}
// ---------- ENTRAR NA CALL ----------
async function entrarNaCall(msg) {
  const canalVoz = msg.member?.voice?.channel;
  if (!canalVoz) return { ok: false, motivo: 'sem-call' };

  const atual = getVoiceConnection(msg.guild.id);
  if (atual && atual.joinConfig.channelId === canalVoz.id) return { ok: true, canal: canalVoz };

  const perms = canalVoz.permissionsFor(msg.guild.members.me);
  if (!perms?.has(['ViewChannel', 'Connect'])) return { ok: false, motivo: 'sem-permissao' };

  if (atual) atual.destroy(); // estava em outra call: sai e entra na nova

  const conexao = joinVoiceChannel({
    channelId: canalVoz.id,
    guildId: msg.guild.id,
    adapterCreator: msg.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  // se cair, tenta reconectar; se não der, encerra
  conexao.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(conexao, VoiceConnectionStatus.Signalling, 5000),
        entersState(conexao, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      conexao.destroy();
    }
  });

  try {
    await entersState(conexao, VoiceConnectionStatus.Ready, 20000);
    return { ok: true, canal: canalVoz };
  } catch {
    conexao.destroy();
    return { ok: false, motivo: 'timeout' };
  }
}
// ---------- EVENTOS DO DISCORD ----------
client.once(Events.ClientReady, (c) => {
  console.log(`Online como ${c.user.tag}`);
  monitorar();
  checarEventos();
  setInterval(monitorar, 20000);
  setInterval(checarEventos, 60000);
});

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot) return;

  // mensagem privada: manda o link pra adicionar o bot
  if (!msg.guild) {
    const link =`https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot&permissions=3214336`;
    return msg.reply(
      `bot não entra por convite de servidor, abestaiado 😅 quem tem permissão de **Gerenciar Servidor** me adiciona por esse link:\n${link}`
    );
  }

  const mencionado = msg.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true });

  let pend = pendentes.get(msg.author.id);
  if (pend && (Date.now() > pend.expira || pend.canal !== msg.channelId)) {
    pendentes.delete(msg.author.id);
    pend = null;
  }
  if (!mencionado && !pend) return;

  const texto = msg.content.replace(/<@!?\d+>/g, '').trim() || 'oi';
  const nome = msg.member?.displayName || msg.author.username;
  const t = semAcento(texto).trim();

  // resposta à pergunta "é o servidor da Emy?"
  if (pend) {
    if (t.length <= 30 && NAO.test(t)) {
      pendentes.delete(msg.author.id);
      return msg.reply(EXPLICACAO_NAO);
    }
    if (t.length <= 30 && SIM.test(t)) {
      pendentes.delete(msg.author.id);
      if (!podeMandar(msg.author.id)) {
        return msg.reply('você não tá na lista de quem pode mexer no servidor, só a Emy libera isso 😌');
      }
      return executar(msg, pend.acao, nome);
    }
    if (!mencionado) return; // conversa alheia, mantém a pergunta pendente
    pendentes.delete(msg.author.id);
  }

  // ----- servidor: liga / desliga / reinicia -----
  const falaDoServidor = /terraria|servidor|server/.test(t);
  const querLigar = falaDoServidor && /\b(liga|ligue|ligar|inicia|inicie|iniciar|sobe|start)\b/.test(t);
  const querDesligar = falaDoServidor && /\b(desliga|desligue|desligar|derruba|fecha|fechar|stop)\b/.test(t);
  const querReiniciar = falaDoServidor && /\b(reinicia|reinicie|reiniciar|restart)\b/.test(t);

  if (querLigar || querDesligar || querReiniciar) {
    const acao = querDesligar ? 'stop' : querReiniciar ? 'restart' : 'start';
    pendentes.set(msg.author.id, { acao, expira: Date.now() + 60000, canal: msg.channelId });
    return msg.reply(perguntaServidor(acao));
  }

  // ----- eventos -----
  if (/\b(cancela|cancele|cancelar|apaga|apague|remove|remova)\b/.test(t) && /\bevento\b/.test(t)) {
    const id = Number(t.match(/\b(\d+)\b/)?.[1]);
    const ev = eventos.find((e) => e.id === id);
    if (!ev) return msg.reply('não achei esse evento 🤔 fala "quais eventos" pra ver os números');
    if (ev.criador !== msg.author.id && !podeMandar(msg.author.id))
      return msg.reply('só quem criou o evento (ou a galera autorizada) pode cancelar 😌');
    eventos = eventos.filter((e) => e.id !== id);
    salvarEventos();
    return msg.reply(`evento **${ev.titulo}** cancelado ✅`);
  }

  if (/\b(quais|lista|listar|mostra|mostre|proximos|tem algum)\b/.test(t) && /\beventos?\b/.test(t)) {
    const futuros = eventos.filter((e) => e.ts > Date.now()).sort((a, b) => a.ts - b.ts);
    if (!futuros.length) return msg.reply('não tem nenhum evento marcado ainda 📭 pede pra eu agendar um!');
    return msg.reply(
      '📅 **Próximos eventos:**\n' +
        futuros.map((e) => `#${e.id} • **${e.titulo}** • ${fmt(e.ts)} (por ${e.criadorNome})`).join('\n')
    );
  }

  const palavraEvento = /\b(evento|jogatina|sessao|reuniao|encontro|live|partida|campanha)\b/.test(t);
  const pedeAgendar = /\b(agenda|agende|agendar|marca|marque|marcar|cria|crie|criar|anota|anote|anotar)\b/.test(t);
  const pedeLembrar = /\b(me lembra|me lembre|lembra|lembre)\b/.test(t) && /\b\d{1,2}\s*(h|:|horas?)/.test(t);
  if ((pedeAgendar && palavraEvento) || pedeLembrar) {
    await msg.channel.sendTyping();
    return criarEvento(msg, texto, nome);
  }

      // ----- call: entrar / sair -----
  const falaDeCall = /\b(call|voz|canal de voz)\b/.test(t);
  if (falaDeCall && /\b(entra|entre|entrar|vem|vai|junta|junte)\b/.test(t)) {
    await msg.channel.sendTyping();
    const r = await entrarNaCall(msg);
    if (r.ok) return msg.reply(`entrei na call **${r.canal.name}** 🎧`);
    const motivos = {
      'sem-call': 'entra numa call primeiro que eu vou atrás de você 😌',
      'sem-permissao': 'eu não tenho permissão de entrar nessa call 😬 libera **Ver canal** e **Conectar** pra mim',
      timeout: 'tentei entrar mas não rolou 😵 tenta de novo, e se repetir olha o terminal',
    };
    return msg.reply(motivos[r.motivo]);
  }

  if (falaDeCall && /\b(sai|saia|sair|desconecta|vaza|tchau)\b/.test(t)) {
    const conexao = getVoiceConnection(msg.guild.id);
    if (!conexao) return msg.reply('nem tô em call, mano kkk');
    conexao.destroy();
    return msg.reply('saí da call, falou 👋');
  }// ----- música: manda o comando pro bot de música (sempre no canal de música) -----
  const pedidoMusica = texto.match(
    /^(?:toca|toque|tocar|bota|bote|coloca|coloque|poe|põe)\s+(?:a\s+|essa\s+|aquela\s+|uma\s+)?(?:m[uú]sica|som|faixa)?\s*(?:de\s+|do\s+|da\s+)?(.+)/i
  )?.[1];

  if (pedidoMusica) {
    if (!process.env.MUSIC_PREFIX || !process.env.MUSIC_CHANNEL_ID) {
      return msg.reply('Emy tem que configurar esse comando ai, depois eu peço pro bot de música tocar');
    }
    try {      // entra na call de quem pediu, pro bot de música tocar nela
      if (msg.member?.voice?.channel) {
        const r = await entrarNaCall(msg);
        if (!r.ok) return msg.reply('não consegui entrar na sua call, confere se eu tenho permissão ai');
      } else if (!getVoiceConnection(msg.guild.id)) {
        return msg.reply('entra na call primeiro, que o bot de música so toca se tu tiver');
      }
      // se tiver link, manda só o link; senão manda o nome da música
      const link = pedidoMusica.match(/https?:\/\/[^\s<>]+/)?.[0];
      const pedido = (link || pedidoMusica.replace(/[\r\n]+/g, ' ').trim()).slice(0, 200);

      const canalMusica = await client.channels.fetch(process.env.MUSIC_CHANNEL_ID);
      await canalMusica.send({
        content: `${process.env.MUSIC_PREFIX} ${pedido}`,
        allowedMentions: { parse: [] },
      });

      const ondeFoi = msg.channelId === canalMusica.id ? '' : ` lá no <#${canalMusica.id}>`;
      return msg.reply(`pedi pro bot de música tocar${ondeFoi} 🎶`);
    } catch (e) {
      console.error(e);
      return msg.reply('não consegui mandar no canal de música, confere o ID e as permissões');
    }
  }

  // ----- conversa normal com IA -----
  try {
    await msg.channel.sendTyping();
    const resposta = await responder(msg.channelId, nome, texto, msg.author.id);
    await msg.reply({ content: resposta.slice(0, 1990), allowedMentions: { repliedUser: true, parse: [] } });

    contador[msg.author.id] = (contador[msg.author.id] || 0) + 1;
    if (contador[msg.author.id] % 5 === 0) aprender(msg.author.id, nome, texto);
  } catch (e) {
    console.error(e);
    msg.reply('buguei aqui kkk tenta de novo');
  }
});

client.login(process.env.DISCORD_TOKEN);