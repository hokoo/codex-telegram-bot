import { ui } from './messages.js';
import { GeneratedImages, imageForwarder } from './images.js';
import { collectUpdate, downloadTelegramFile, incomingAudio, incomingImages, transcribeCodexAudio } from './incoming.js';
import { formatMarkdown } from './markdown.js';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { readFileSync, watchFile, unwatchFile } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { ProfileRouter } from './profiles.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A queue receipt can echo ten 20 MiB images as base64 in one WebSocket frame.
const albumPayloadLimit = 280 * 1024 * 1024;
const queueReactionUpdates = new Map();

function telegramMessageId(bot, messages) {
  return `telegram-message:${bot}:${messages[0].chat.id}:${messages.map(message => message.message_id).join(',')}`;
}

async function react(api, message, emoji) {
  try {
    await api('setMessageReaction', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    }, { noRetry: true });
  } catch (err) {
    console.error(`Could not update the Telegram reaction: ${err.message}`);
  }
}

export function reactToCodexMessage(api, bot, chat, clientId) {
  const prefix = `telegram-message:${bot}:${chat}:`;
  if (typeof clientId !== 'string' || !clientId.startsWith(prefix)) return;
  const ids = clientId.slice(prefix.length).split(',').map(Number);
  if (ids.length > 10 || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return;
  const update = () => Promise.all(ids.map(message_id => react(api, {chat: {id: chat}, message_id}, '👨‍💻')));
  const pending = queueReactionUpdates.get(clientId);
  if (pending) pending.update = Promise.resolve(pending.update).then(update);
  else void update();
}

export function telegram(token) {
  const api = async (method, body, { noRetry = false } = {}) => {
    for (;;) {
      let response;
      try {
        response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          ...(body instanceof FormData ? { body } : {
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          }),
          signal: AbortSignal.timeout(45000),
        });
      } catch {
        if (noRetry) throw new Error(ui.noResponse(method));
        console.error('Could not reach Telegram. Retrying in 5 seconds.');
        await sleep(5000);
        continue;
      }
      if (response.status >= 500) {
        if (noRetry) throw new Error(ui.unknownHttp(method, response.status));
        await sleep(5000);
        continue;
      }
      const data = await response.json();
      if (data.ok) return data.result;
      if (data.error_code === 429 && method !== 'setMessageReaction') {
        if (noRetry && method === 'editForumTopic') {
          const error = new Error(`Telegram ${method}: rate limited`);
          error.retryAfter = data.parameters?.retry_after || 5;
          throw error;
        }
        await sleep(1000 * (data.parameters?.retry_after || 5));
        continue;
      }
      const error = new Error(`Telegram ${method}: ${data.error_code} ${data.description}`);
      error.definitive = true;
      throw error;
    }
  };
  api.download = path => downloadTelegramFile(token, path);
  return api;
}

export async function sendText(api, owner, source, topicId, {markdown = false} = {}) {
  const {text, entities} = markdown ? formatMarkdown(source) : {text: source, entities: []};
  const send = async (chunk, start) => {
    const end = start + chunk.length;
    const formatting = entities.filter(entity => entity.offset < end && entity.offset + entity.length > start)
      .map(entity => {
        const offset = Math.max(entity.offset, start);
        return {...entity, offset: offset - start, length: Math.min(entity.offset + entity.length, end) - offset};
      });
    const body = {chat_id: owner, text: chunk, ...(topicId ? {message_thread_id: topicId} : {})};
    await api('sendMessage', formatting.length ? {...body, entities: formatting} : body);
  };
  // The entities and the chunk boundary use UTF-16 offsets.
  let chunk = '';
  let start = 0;
  for (const char of text) {
    if (chunk.length + char.length > 4000) {
      await send(chunk, start);
      start += chunk.length;
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) await send(chunk, start);
}

export class QuestionReplies {
  constructor(api, file, bot) {
    this.api = api;
    this.file = file;
    this.bot = bot;
    this.items = [];
    this.lock = Promise.resolve();
  }

  serial(fn) {
    const operation = this.lock.then(fn);
    this.lock = operation.catch(() => {});
    return operation;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.bot !== this.bot || !Array.isArray(data.items)) throw new Error('The question registry is corrupted');
      this.items = data.items.filter(item => item && Number.isSafeInteger(item.messageId) &&
        typeof item.questionItemId === 'string' && typeof item.thread === 'string' &&
        typeof item.turn === 'string' && Number.isFinite(item.createdAt) &&
        (item.state === 'pending' || Date.now() - item.createdAt < 86400000));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async save() {
    this.items = this.items.filter(item => item.state === 'pending' || Date.now() - item.createdAt < 86400000).slice(-1000);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ bot: this.bot, items: this.items }), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async publish(thread, turn, item, chat, topic, profile) {
    if (typeof turn !== 'string' || !turn || typeof item.id !== 'string') return;
    return this.serial(async () => {
      for (const [index, question] of item.questions.entries()) {
        if (typeof question?.title !== 'string') continue;
        const questionItemId = JSON.stringify(['request_user_input_async', item.id, index]);
        if (this.items.some(saved => saved.thread === thread && saved.questionItemId === questionItemId &&
            (saved.profile || this.defaultProfile || 'default') === (profile || this.defaultProfile || 'default'))) continue;
        const labels = Array.isArray(question.options) ? question.options.slice(0, 32)
          .filter(option => typeof option === 'string') : [];
        const width = Math.floor((3900 - Math.min(question.title.length, 512) - labels.length * 5) / (labels.length || 1));
        const options = labels.map((option, i) => `${i + 1}. ${option.length > width ? option.slice(0, width - 1) + '…' : option}`);
        const text = [ui.question(question.title.slice(0, 512)), ...options, ui.replyHint].join('\n');
        const sent = await this.api('sendMessage', {
          chat_id: chat, text, ...(topic ? { message_thread_id: topic } : {}),
        });
        if (!Number.isSafeInteger(sent?.message_id)) throw new Error('Telegram did not return a message ID for the question');
        this.items.push({ chat, topic: topic || null, thread, turn, messageId: sent.message_id,
          ...(profile ? {profile} : {}),
          questionItemId, question: question.title, createdAt: Date.now(), state: 'pending' });
        await this.save();
      }
    });
  }

  async endTurn(thread, turn, profile) {
    if (!turn) return;
    return this.endQuestions(item => item.thread === thread && item.turn === turn &&
      (!profile || (item.profile || this.defaultProfile || 'default') === profile));
  }

  async endThread(thread) {
    return this.endQuestions(item => item.thread === thread);
  }

  async endQuestions(matches) {
    return this.serial(async () => {
      let changed = false;
      for (const item of this.items) if (matches(item) && item.state === 'pending') {
        item.state = 'stale';
        changed = true;
      }
      if (changed) await this.save();
    });
  }

  async answer(message, thread, steer, reply, profile) {
    const id = message?.reply_to_message?.message_id;
    if (!Number.isSafeInteger(id)) return false;
    await this.lock;
    const item = this.items.find(saved => saved.chat === message.chat.id &&
      saved.topic === (message.message_thread_id || null) && saved.messageId === id);
    if (!item) return false;
    if (item.thread !== thread || item.state !== 'pending' || !steer ||
        (profile && (item.profile || this.defaultProfile || 'default') !== profile)) {
      await reply(ui.questionClosed);
      return true;
    }
    if (!message.text?.trim()) {
      await reply(ui.textAnswer);
      return true;
    }
    const claimed = await this.serial(async () => {
      if (item.state !== 'pending') return false;
      item.state = 'submitting';
      await this.save();
      return true;
    });
    if (!claimed) {
      await reply(ui.questionClosed);
      return true;
    }
    const envelope = `<send_user_message_question_reply>\n${JSON.stringify([{
      questionItemId: item.questionItemId, question: item.question, answer: message.text.trim(),
    }])}\n</send_user_message_question_reply>`;
    try {
      await steer(thread, item.turn, envelope, telegramMessageId(this.bot, [message]));
    } catch (err) {
      await reply(ui.answerUnconfirmed(err.message));
    } finally {
      await this.serial(async () => { item.state = 'stale'; await this.save(); });
    }
    return true;
  }
}

export async function watch(socketPath, defaultThread, ready, deliver, selectionFile, signal, events = {}) {
  let active;
  let cwd;
  let requested;
  let desired = defaultThread;
  const generated = new GeneratedImages();
  let imageTurn;
  let nextId = 3;
  const pending = new Map();
  const ws = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 10000, maxPayload: albumPayloadLimit });
  const abort = () => ws.terminate();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const messages = on(ws, 'message', { close: ['close'] });
  const timer = setTimeout(() => ws.terminate(), 15000);
  const send = (msg) => ws.send(JSON.stringify(msg));
  const steer = (threadId, turnId, text, clientUserMessageId) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(ui.steerTimeout));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    try {
      send({ id, method: 'turn/steer', params: {
        threadId, expectedTurnId: turnId, clientUserMessageId, input: [{ type: 'text', text }],
      } });
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
  function resumeDesired() {
    if (requested || desired === active) return;
    requested = desired;
    send({ id: 2, method: 'thread/resume', params: { threadId: requested, excludeTurns: true } });
  }
  async function forwardReply(text, turnId) {
    try {
      await events.images?.(text, generated.items, active, turnId, cwd, deliver);
    } finally {
      await generated.clear();
    }
  }
  function readSelection() {
    let selected = defaultThread;
    try {
      selected = readFileSync(selectionFile, 'utf8').trim();
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!uuid.test(selected)) throw new Error('Invalid UUID for the selected session');
    desired = selected;
    resumeDesired();
  }
  function selectionChanged() {
    try {
      readSelection();
    } catch (err) {
      console.error(err.message);
    }
  }
  try {
    await once(ws, 'open');
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'codex_telegram_bridge', version: '1' },
      capabilities: {optOutNotificationMethods: ['thread/queue/changed']},
    } });
    for await (const [raw] of messages) {
      const msg = JSON.parse(raw);
      if (pending.has(msg.id) && msg.method === undefined) {
        const request = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(request.timer);
        if (msg.error) request.reject(new Error(msg.error.message));
        else request.resolve(msg.result);
        continue;
      }
      if (msg.method === undefined && msg.error) {
        if (msg.id === 2 && active) {
          console.error(`Could not connect to ${requested}: ${msg.error.message}`);
          const failed = requested;
          requested = undefined;
          if (desired !== failed) resumeDesired();
          continue;
        }
        if (msg.id < 3) throw new Error(`Codex RPC: ${msg.error.message}`);
        console.error(`Codex RPC: ${msg.error.message}`);
      }
      if (msg.method === undefined && msg.id === 1) {
        send({ method: 'initialized' });
        if (selectionFile) {
          watchFile(selectionFile, { interval: 300 }, selectionChanged);
          readSelection();
        } else {
          resumeDesired();
        }
      } else if (msg.method === undefined && msg.id === 2) {
        if (msg.result?.thread?.id !== requested) throw new Error('Codex returned a different session');
        await events.verify?.(msg.result, requested);
        const previous = active;
        await generated.clear();
        imageTurn = undefined;
        active = requested;
        cwd = msg.result.cwd || msg.result.thread.cwd;
        requested = undefined;
        clearTimeout(timer);
        ready(active, msg.result.thread, steer);
        if (msg.result.thread.status) await events.status?.(active, msg.result.thread.status);
        if (previous) send({ id: nextId++, method: 'thread/unsubscribe', params: { threadId: previous } });
        resumeDesired();
      } else if (active && msg.params?.threadId === active) {
        const { item, turn } = msg.params;
        if (msg.method === 'item/started' && item?.type === 'userMessage') events.userMessage?.(item.clientId);
        if (msg.method === 'thread/status/changed') await events.status?.(active, msg.params.status);
        if (msg.method === 'turn/completed') {
          if (generated.items.length && imageTurn === turn?.id) await forwardReply('', imageTurn);
          await events.turnEnded?.(active, turn?.id);
        }
        if (msg.method === 'item/completed' && item &&
            (!item.moderation?.moderated || item.moderation.display?.mode === 'show') &&
            !['hide', 'block'].includes(item.moderation?.display?.mode)) {
          if (item.type === 'agentMessage') {
            if (item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length) {
              await events.questions?.(active, msg.params.turnId, item);
            } else if (item.text) {
              if (events.images && item.phase !== 'commentary' && item.delivery !== 'async') {
                if (generated.items.length && msg.params.turnId !== imageTurn) await forwardReply('', imageTurn);
                await forwardReply(item.text, msg.params.turnId);
              } else if (events.images) {
                await events.images(item.text, [], active, msg.params.turnId, cwd, deliver);
              } else await deliver(item.text);
            }
          } else if (events.images && item.type === 'imageGeneration' && item.status === 'completed' && !item.failure) {
            if (generated.items.length && msg.params.turnId !== imageTurn) await forwardReply('', imageTurn);
            imageTurn = msg.params.turnId;
            await generated.add(item);
          }
        } else if (msg.method === 'turn/completed' && turn?.status === 'failed') {
          await deliver(ui.turnFailed);
        }
      }
    }
    if (generated.items.length && !signal?.aborted && desired === active) await forwardReply('', imageTurn);
    throw new Error(ui.connectionClosed);
  } finally {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(ui.connectionClosed));
    }
    clearTimeout(timer);
    if (selectionFile) unwatchFile(selectionFile, selectionChanged);
    signal?.removeEventListener('abort', abort);
    await messages.return();
    ws.terminate();
    await generated.clear();
  }
}

async function queueTelegramInput(api, socketPath, bot, threadId, messages, input) {
  const binding = typeof socketPath === 'function' ? await socketPath(threadId) : socketPath;
  const socket = typeof binding === 'string' ? binding : binding.socket;
  const targetThread = typeof binding === 'string' ? threadId : binding.threadId || threadId;
  const clientUserMessageId = telegramMessageId(bot, messages);
  const pending = {};
  queueReactionUpdates.set(clientUserMessageId, pending);
  try {
    return await withCodex(socket, async rpc => {
      const verified = await binding.verify?.(rpc);
      const latestTurn = async () => {
        const recent = await rpc('thread/turns/list', {threadId: targetThread, limit: 1,
          sortDirection: 'desc', itemsView: 'notLoaded'});
        if (!Array.isArray(recent?.data)) throw new Error('Codex did not confirm the current turn');
        const turn = recent.data[0];
        if (turn?.status === 'inProgress' && (typeof turn.id !== 'string' || !turn.id))
          throw new Error('Codex returned an invalid active turn');
        return turn;
      };
      let turn = ['idle', 'notLoaded'].includes(verified?.thread?.status?.type) ? undefined : await latestTurn();
      for (let attempt = 0; turn?.status === 'inProgress'; attempt++) {
        try {
          const result = await rpc('turn/steer', {threadId: targetThread, expectedTurnId: turn.id,
            input, clientUserMessageId});
          if (result?.turnId !== turn.id) throw new Error('Codex did not confirm the Telegram steer');
          pending.update ??= Promise.all(messages.map(message => react(api, message, '✍')));
          return result;
        } catch (err) {
          if (!err.definitive) throw err;
          const previous = turn.id;
          turn = await latestTurn();
          if (turn?.status === 'inProgress' && (turn.id === previous || attempt > 0)) throw err;
        }
      }
      const result = await rpc('thread/queue/add', {threadId: targetThread, input, clientUserMessageId});
      const receipt = result?.queuedSubmission;
      if (!receipt?.id || receipt.clientUserMessageId !== clientUserMessageId)
        throw new Error('Codex did not confirm the Telegram submission');
      // A user item can arrive on the watcher before the receipt on this socket.
      pending.update ??= Promise.all(messages.map(message => react(api, message, '✍')));
      try { await rpc('thread/resume', {threadId: targetThread, excludeTurns: true}); }
      catch { console.error('Telegram message queued, but Codex did not confirm resume.'); }
      return receipt;
    }, true);
  } finally {
    await pending.update;
    queueReactionUpdates.delete(clientUserMessageId);
  }
}

export function queueTelegramPrompt(api, socketPath, bot, thread, message, text) {
  return queueTelegramInput(api, socketPath, bot, thread, [message], [{type: 'text', text}]);
}

export function audioInbox({api, socketPath, tokenId, route, questions, steer, handle,
  transcribe = process.env.TELEGRAM_TRANSCRIBE_AUDIO === 'true' ? transcribeCodexAudio : undefined,
  transcribeForThread,
  directory = new URL('.', import.meta.url)}) {
  return incomingAudio({
    api, root: fileURLToPath(new URL(`.telegram-audio-${tokenId}/`, directory)), route, questions, steer, handle,
    reply: (message, text) => sendText(api, message.chat.id, text, message.message_thread_id),
    submit: (thread, message, text) => queueTelegramPrompt(api, socketPath, tokenId, thread, message, text),
    transcribe: transcribeForThread || (transcribe && ((bytes, extension) => transcribe(bytes, extension))),
    transcriptionReaction: (message, active) => react(api, message, active ? '💅' : undefined),
  });
}

export function imageInbox(api, socketPath, tokenId, route, questions, steer, directory = new URL('.', import.meta.url)) {
  return incomingImages({
    api, root: fileURLToPath(new URL(`.telegram-images-${tokenId}/`, directory)), route, questions, steer,
    reply: (message, text) => sendText(api, message.chat.id, text, message.message_thread_id),
    submit: async (threadId, input, messages) => {
      const receipt = await queueTelegramInput(api, socketPath, tokenId, threadId, messages, input);
      const copies = receipt.input?.filter(item => item.type === 'image' &&
        (item.fileId || item.url?.startsWith('data:image/'))) || [];
      return copies.length === input.filter(item => item.type === 'localImage').length;
    },
  });
}

export function addressedText(text, username) {
  const command = /^\/[a-z\d_]+(?:@([a-z\d_]+))?(?=\s|$)/i.exec(text || '');
  if (!command) return text;
  if (command[1] && command[1].toLowerCase() !== username?.toLowerCase()) return null;
  return command[1] ? text.slice(0, command[0].indexOf('@')) + text.slice(command[0].length) : text;
}

export function parseGroupId(raw) {
  const id = Number(raw);
  if (!/^-\d+$/.test(raw) || !Number.isSafeInteger(id) || id < -1997852516352 || id > -1000000000001)
    throw new Error('Invalid TELEGRAM_GROUP_ID');
  return id;
}

export async function withCodex(socketPath, run, experimental = false) {
  const ws = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 10000, maxPayload: albumPayloadLimit });
  let nextId = 1;
  const pending = new Map();
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (!message || typeof message !== 'object' || message.method !== undefined) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message || 'Codex RPC failed');
      error.definitive = true;
      request.reject(error);
    }
    else request.resolve(message.result);
  });
  ws.on('close', () => {
    for (const request of pending.values()) request.reject(new Error(ui.connectionClosed));
    pending.clear();
  });
  ws.on('error', err => {
    for (const request of pending.values()) request.reject(err);
    pending.clear();
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error(ui.connectionClosed)); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (err) { pending.delete(id); reject(err); }
  });
  const timeout = setTimeout(() => ws.terminate(), 30000);
  try {
    await once(ws, 'open');
    await rpc('initialize', { clientInfo: { name: 'codex_telegram_bridge', version: '1' },
      capabilities: {experimentalApi: experimental, optOutNotificationMethods: ['thread/queue/changed']} });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return await run(rpc);
  } finally {
    clearTimeout(timeout);
    for (const request of pending.values()) request.reject(new Error(ui.connectionClosed));
    ws.terminate();
  }
}

export async function listSessions(socketPath, includedThreadIds, existingRpc) {
  const load = async rpc => {
    const sessions = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await rpc('thread/list', {
        currentAccountOnly: true, archived: false, sortKey: 'updated_at', sortDirection: 'desc', limit: 100,
        ...(includedThreadIds ? { includedThreadIds } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(page?.data) || (page.nextCursor != null && typeof page.nextCursor !== 'string'))
        throw new Error('Invalid Codex session list');
      sessions.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('Repeated Codex session cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return [...new Map(sessions.map(thread => [thread.id, thread])).values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  };
  return existingRpc ? load(existingRpc) : withCodex(socketPath, load);
}

export function privateOwner(message, owner) {
  return message?.chat?.type === 'private' && message.chat.id === owner &&
    message.from?.id === owner && !message.from.is_bot;
}

export async function handleMessage(message, owner, thread, enqueue, reply, botUsername, questions, steer) {
  const text = addressedText(message?.text, botUsername);
  if (text === null) return;
  if (message?.chat?.type === 'supergroup' &&
      message.from?.id === owner && !message.from?.is_bot && text === '/whereami') {
    await reply(`TELEGRAM_GROUP_ID=${message.chat.id}${message.chat.is_forum ? message.message_thread_id ? ui.topicId(message.message_thread_id) : '' : ui.enableTopics}`, message);
    return;
  }
  if (!privateOwner(message, owner) || !text?.trim()) return;
  if (questions && await questions.answer(message, thread, steer, value => reply(value, message))) return;
  if (text === '/id' || text.startsWith('/id ')) {
    await reply(String(owner));
    return;
  }
  if (text === '/start' || text === '/status') {
    await reply(ui.connected(thread));
    return;
  }
  try {
    await enqueue(text);
  } catch {
    await reply(ui.queueFailed);
    return;
  }
}

const updates = (api, offset, callbacks = false, timeout = 30) => api('getUpdates', {
  offset, timeout, allowed_updates: callbacks ? ['message', 'callback_query'] : ['message'],
});

async function discoverId(api) {
  const challenge = '/id ' + randomBytes(8).toString('hex');
  console.log(`Send ${challenge} to the bot in a private chat.`);
  let offset;
  for (;;) {
    for (const update of await updates(api, offset)) {
      offset = update.update_id + 1;
      const m = update.message;
      if (m?.chat.type === 'private' && m.text === challenge) {
        console.log(`TELEGRAM_USER_ID=${m.from.id} (verify sender: ${m.from.username || m.from.first_name})`);
        return;
      }
    }
  }
}

export async function privateProfiles({api, owner, tokenId, botUsername, profiles, initialThread,
  directory = new URL('.', import.meta.url), onReady}) {
  const selectedFile = new URL('./.bridge-thread.selection.json', directory);
  const questions = new QuestionReplies(api, fileURLToPath(new URL(`./.questions-${tokenId}.json`, directory)), tokenId);
  questions.defaultProfile = profiles.config.default;
  await questions.load();
  let selected, active, steer, abort, retry;
  const decode = key => {
    const cut = key?.indexOf(':');
    if (cut < 1 || !uuid.test(key.slice(cut + 1))) throw new Error('Invalid private profile selection');
    return {alias: profiles.profile(key.slice(0, cut)), thread: key.slice(cut + 1)};
  };
  const verify = async (rpc, key) => {
    const {alias, thread} = decode(key);
    const [result, account] = await Promise.all([
      rpc('thread/read', {threadId: thread, includeTurns: false}),
      profiles.config.accounts?.[alias]?.login ? rpc('account/read', {refreshToken: false}) : null,
    ]);
    if (result?.thread?.id !== thread) throw new Error('Codex returned a different session');
    await profiles.verify(alias, result.thread.cwd || result.cwd, () => account);
    return result;
  };
  const binding = async key => {
    const {alias} = decode(key);
    const socket = await profiles.socket(alias);
    return {socket, threadId: decode(key).thread, verify: rpc => verify(rpc, key)};
  };
  async function connect(key, signal) {
    try {
      const {socket} = await binding(key);
      await withCodex(socket, rpc => verify(rpc, key));
      if (signal.aborted || selected !== key) return;
      const {thread} = decode(key);
      await watch(socket, thread, (id, _metadata, submit) => {
        if (signal.aborted || selected !== key) return;
        active = key;
        steer = submit;
        onReady?.(key);
      }, text => {
        if (!signal.aborted && selected === key) return sendText(api, owner, text, undefined, {markdown: true});
      }, undefined, signal, {
        verify: async result => {
          const {alias, thread: expected} = decode(key);
          if (result.thread?.id !== expected) throw new Error('Codex returned a different session');
          const current = await binding(key);
          await withCodex(current.socket, current.verify);
          await profiles.verify(alias, result.thread.cwd || result.cwd, async () =>
            profiles.config.accounts?.[alias]?.login ? withCodex(current.socket, rpc => rpc('account/read', {refreshToken: false})) : null);
        },
        images: imageForwarder(api, () => !signal.aborted && selected === key ? {chat_id: owner} : undefined),
        userMessage: clientId => reactToCodexMessage(api, tokenId, owner, clientId),
        questions: (id, turn, item) => questions.publish(id, turn, item, owner, undefined, decode(key).alias),
        turnEnded: (id, turn) => questions.endTurn(id, turn, decode(key).alias),
      });
    } catch {
      if (!signal.aborted) console.error('Private Codex profile unavailable or session validation failed');
    } finally {
      if (!signal.aborted && selected === key) {
        active = undefined;
        steer = undefined;
        retry = setTimeout(() => connect(key, signal), 2500);
      }
    }
  }
  function selectionChanged() {
    let next;
    try {
      const saved = JSON.parse(readFileSync(selectedFile, 'utf8'));
      next = `${profiles.profile(saved.profile)}:${saved.thread}`;
      decode(next);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        abort?.abort();
        clearTimeout(retry);
        selected = active = steer = undefined;
        console.error(`Invalid private selection: ${err.message}`);
        return;
      }
      let legacy = initialThread;
      try { legacy = readFileSync(new URL('./.bridge-thread', directory), 'utf8').trim(); }
      catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
      next = `${profiles.config.default}:${legacy}`;
    }
    try { decode(next); }
    catch (err) {
      abort?.abort();
      clearTimeout(retry);
      selected = active = steer = undefined;
      console.error(`Invalid private selection: ${err.message}`);
      return;
    }
    if (next === selected && !abort?.signal.aborted) return;
    abort?.abort();
    clearTimeout(retry);
    selected = next;
    active = undefined;
    steer = undefined;
    abort = new AbortController();
    connect(next, abort.signal);
  }
  watchFile(selectedFile, {interval: 300}, selectionChanged);
  await selectionChanged();
  const route = message => privateOwner(message, owner) && active;
  const imageRoute = message => privateOwner(message, owner) && selected;
  const wrappedQuestions = {answer: (message, key, submit, reply) => {
    const {alias, thread} = decode(key);
    return questions.answer(message, thread, submit, reply, alias);
  }};
  const steerThread = key => key === active && steer && (async (...args) => {
    const current = await binding(key);
    await withCodex(current.socket, current.verify);
    if (key !== active) throw new Error('Private Codex selection changed');
    return steer(...args);
  });
  const images = imageInbox(api, async key => binding(key), tokenId, imageRoute, wrappedQuestions, steerThread, directory);
  const receive = audioInbox({api, socketPath: key => binding(key), tokenId, route, questions: wrappedQuestions, directory,
    steer: steerThread,
    transcribeForThread: process.env.TELEGRAM_TRANSCRIBE_AUDIO === 'true' ? async (bytes, extension, key) => {
      const {alias} = decode(key);
      const current = await binding(key);
      await withCodex(current.socket, current.verify);
      return transcribeCodexAudio(bytes, extension, profiles.home(alias));
    } : undefined,
    handle: message => {
      const key = active;
      const thread = key && decode(key).thread;
      if (addressedText(message?.text, botUsername) === '/status' && privateOwner(message, owner))
        return sendText(api, owner, `Codex ${selected || 'unselected'}; ${key ? 'connected' : 'unavailable'}`);
      return handleMessage(message, owner, thread, text => queueTelegramPrompt(api,
        async () => {
          const current = await binding(key);
          if (key !== active) throw new Error('Private Codex selection changed');
          return current;
        }, tokenId, thread, message, text),
        (text, target) => sendText(api, target?.chat.id ?? owner, text, target?.message_thread_id),
        botUsername, {answer: (reply, id, submit, say) =>
          questions.answer(reply, id, submit, say, key ? decode(key).alias : profiles.config.default)}, steerThread(key));
    },
  });
  try {
    await inbox(api, tokenId, receive, directory, false, images && {
      route: imageRoute,
      ready: item => active && decode(active).alias === (String(item.thread).includes(':') ?
        String(item.thread).split(':')[0] : profiles.config.default),
      deliver: item => images.deliver({...item, thread: String(item.thread).includes(':') ?
        item.thread : `${profiles.config.default}:${item.thread}`}),
    });
  } finally {
    abort?.abort();
    clearTimeout(retry);
    unwatchFile(selectedFile, selectionChanged);
  }
}

export async function inbox(api, tokenId, handle, dir = new URL('.', import.meta.url), callbacks = false, images) {
  const file = new URL(`.offset-${tokenId}`, dir);
  const tmp = new URL(file.href + '.tmp');
  let offset;
  let pending = [];
  let recentAlbums = new Map();
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    // After a week of inactivity Telegram may randomize the next update ID.
    if (Date.now() - saved.time < 6 * 86400000) {
      offset = saved.offset;
      pending = saved.pending || [];
      recentAlbums = new Map(saved.albums);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  async function save() {
    await writeFile(tmp, JSON.stringify({offset, time: Date.now(),
      ...(pending.length ? {pending} : {}), ...(recentAlbums.size ? {albums: [...recentAlbums]} : {})}), {mode: 0o600});
    await rename(tmp, file);
  }
  async function dispatchReady(now, endOfPoll) {
    for (let index = 0; index < pending.length;) {
      const item = pending[index];
      if (item.parts && images?.ready && !images.ready(item)) { index++; continue; }
      if (item.group && !item.late && item.parts.length < 10 && (!endOfPoll || item.readyAt > now)) return;
      pending.splice(index, 1);
      if (item.group && !item.late) recentAlbums.set(item.group, now);
      // Claim before submission. A restart must never execute a task twice.
      await save();
      if (item.parts) await images?.deliver(item);
      else await handle(item.message);
    }
  }
  for (;;) {
    const batch = await updates(api, offset, callbacks, pending.length ? 1 : 30);
    const now = Date.now();
    for (const [key, at] of recentAlbums) if (now - at >= 86400000) recentAlbums.delete(key);
    for (const update of batch) {
      offset = update.update_id + 1;
      collectUpdate(pending, recentAlbums, update.callback_query || update.message, images?.route, now);
      // A command can change the routing of the very next update in this poll.
      await dispatchReady(now, false);
    }
    await dispatchReady(now, true);
    // Persist unfinished albums before acknowledging their offsets to Telegram.
    if (batch.length && pending.length) await save();
    if (!batch.length && !pending.length) offset = undefined;
  }
}

async function main() {
  if (process.argv[2] === '--control') {
    const { controlRequest } = await import('./forum.js');
    const [action, thread, arg, confirm] = process.argv.slice(3);
    const profiles = await ProfileRouter.load();
    const profile = process.env.CODEX_HOME ? await profiles.fromHome(process.env.CODEX_HOME) : profiles.config.default;
    console.log(await controlRequest(action, thread, arg, confirm === '--confirm' || arg === '--confirm', undefined, profile));
    return;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!/^\d+:[\w-]+$/.test(token)) throw new Error('Set TELEGRAM_BOT_TOKEN in .env');
  const tokenId = token.split(':')[0];
  const api = telegram(token);
  delete process.env.TELEGRAM_BOT_TOKEN;
  if (process.argv[2] === '--id') return discoverId(api);

  const owner = Number(process.env.TELEGRAM_USER_ID);
  if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Set TELEGRAM_USER_ID');
  const { username: botUsername } = await api('getMe', {});
  if (!botUsername) throw new Error('Telegram did not return the bot username');
  const group = process.env.TELEGRAM_GROUP_ID;
  const profiles = await ProfileRouter.load();
  if (group) {
    const groupId = parseGroupId(group);
    const { ForumBridge } = await import('./forum.js');
    const bridge = new ForumBridge({ api, owner, group: groupId, tokenId, profiles,
      botUsername, defaultProjectDir: process.env.TELEGRAM_DEFAULT_PROJECT_DIR });
    await bridge.start();
    const route = message => bridge.imageThread(message);
    const steer = id => bridge.watchers.get(id)?.steer;
    const socketFor = thread => bridge.socketFor(thread);
    const images = imageInbox(api, socketFor, tokenId, route, bridge.questions, steer);
    const receive = audioInbox({api, socketPath: socketFor, tokenId, route, questions: bridge.questions, steer,
      transcribeForThread: process.env.TELEGRAM_TRANSCRIBE_AUDIO === 'true' ? async (bytes, extension, thread) => {
        const binding = await bridge.socketFor(thread);
        await withCodex(binding.socket, binding.verify);
        return transcribeCodexAudio(bytes, extension, profiles.home(binding.alias));
      } : undefined,
      handle: message => bridge.handle(message)});
    await inbox(api, tokenId, receive, undefined, true, images);
    return;
  }
  const thread = process.env.BRIDGE_THREAD_ID || '';
  if (profiles.aliases().length > 1 || profiles.config.accounts || process.env.TELEGRAM_CODEX_PROFILES)
    return privateProfiles({api, owner, tokenId, botUsername, profiles, initialThread: thread});
  if (!uuid.test(thread)) throw new Error('Set BRIDGE_THREAD_ID to the Codex session UUID');

  const socketPath = await profiles.socket(profiles.config.default);
  const deliver = (text) => sendText(api, owner, text, undefined, {markdown: true});
  const questions = new QuestionReplies(api, fileURLToPath(new URL(`./.questions-${tokenId}.json`, import.meta.url)), tokenId);
  await questions.load();
  let activeThread;
  let steer;
  let connected;
  const ready = new Promise(resolve => { connected = resolve; });
  const session = watch(socketPath, thread, (id, _metadata, submit) => {
    activeThread = id;
    steer = submit;
    console.log(`Connected to Codex session ${id}. Waiting for messages.`);
    connected();
  }, deliver, new URL('./.bridge-thread', import.meta.url), undefined, {
    images: imageForwarder(api, () => ({ chat_id: owner })),
    userMessage: clientId => reactToCodexMessage(api, tokenId, owner, clientId),
    questions: (id, turn, item) => questions.publish(id, turn, item, owner),
    turnEnded: (id, turn) => questions.endTurn(id, turn),
  });
  await Promise.race([ready, session]);
  const route = message => privateOwner(message, owner) && activeThread;
  const steerThread = id => id === activeThread && steer;
  const images = imageInbox(api, socketPath, tokenId, route, questions, steerThread);
  const receive = audioInbox({api, socketPath, tokenId, route, questions, steer: steerThread,
    handle: m => {
      const target = activeThread;
      return handleMessage(m, owner, target, text => queueTelegramPrompt(api, socketPath, tokenId, target, m, text),
        (text, message) => sendText(api, message?.chat.id ?? owner, text, message?.message_thread_id),
        botUsername, questions, steer);
    }});
  await Promise.race([session, inbox(api, tokenId, receive, undefined, false, images)]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
