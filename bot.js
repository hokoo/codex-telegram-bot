import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { readFileSync, watchFile, unwatchFile } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function telegram(token) {
  return async (method, body, { noRetry = false } = {}) => {
    for (;;) {
      let response;
      try {
        response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45000),
        });
      } catch {
        if (noRetry) throw new Error(`Telegram ${method}: no response received`);
        console.error('Could not reach Telegram. Retrying in 5 seconds.');
        await sleep(5000);
        continue;
      }
      if (response.status >= 500) {
        if (noRetry) throw new Error(`Telegram ${method}: HTTP ${response.status}, outcome unknown`);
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
}

export async function sendText(api, owner, text, topicId) {
  // Telegram measures text after parsing. Plain text and 4000 UTF-16 units
  // leave room under its limit and keep surrogate pairs intact.
  let chunk = '';
  for (const char of text) {
    if (chunk.length + char.length > 4000) {
      await api('sendMessage', { chat_id: owner, text: chunk, ...(topicId ? { message_thread_id: topicId } : {}) });
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) await api('sendMessage', { chat_id: owner, text: chunk, ...(topicId ? { message_thread_id: topicId } : {}) });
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

  async publish(thread, turn, item, chat, topic) {
    if (typeof turn !== 'string' || !turn || typeof item.id !== 'string') return;
    return this.serial(async () => {
      for (const [index, question] of item.questions.entries()) {
        if (typeof question?.title !== 'string') continue;
        const questionItemId = JSON.stringify(['request_user_input_async', item.id, index]);
        if (this.items.some(saved => saved.thread === thread && saved.questionItemId === questionItemId)) continue;
        const labels = Array.isArray(question.options) ? question.options.slice(0, 32)
          .filter(option => typeof option === 'string') : [];
        const width = Math.floor((3900 - Math.min(question.title.length, 512) - labels.length * 5) / (labels.length || 1));
        const options = labels.map((option, i) => `${i + 1}. ${option.length > width ? option.slice(0, width - 1) + '…' : option}`);
        const text = [`Codex question: ${question.title.slice(0, 512)}`, ...options, 'Reply to this message to answer the question.'].join('\n');
        const sent = await this.api('sendMessage', {
          chat_id: chat, text, ...(topic ? { message_thread_id: topic } : {}),
        });
        if (!Number.isSafeInteger(sent?.message_id)) throw new Error('Telegram did not return a message ID for the question');
        this.items.push({ chat, topic: topic || null, thread, turn, messageId: sent.message_id,
          questionItemId, question: question.title, createdAt: Date.now(), state: 'pending' });
        await this.save();
      }
    });
  }

  async endTurn(thread, turn) {
    if (!turn) return;
    return this.endQuestions(item => item.thread === thread && item.turn === turn);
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

  async answer(message, thread, steer, reply) {
    const id = message?.reply_to_message?.message_id;
    if (!Number.isSafeInteger(id)) return false;
    await this.lock;
    const item = this.items.find(saved => saved.chat === message.chat.id &&
      saved.topic === (message.message_thread_id || null) && saved.messageId === id);
    if (!item) return false;
    if (item.thread !== thread || item.state !== 'pending' || !steer) {
      await reply('This question is no longer active.');
      return true;
    }
    if (!message.text?.trim()) {
      await reply('Reply with a text answer.');
      return true;
    }
    const claimed = await this.serial(async () => {
      if (item.state !== 'pending') return false;
      item.state = 'submitting';
      await this.save();
      return true;
    });
    if (!claimed) {
      await reply('This question is no longer active.');
      return true;
    }
    const envelope = `<send_user_message_question_reply>\n${JSON.stringify([{
      questionItemId: item.questionItemId, question: item.question, answer: message.text.trim(),
    }])}\n</send_user_message_question_reply>`;
    try {
      await steer(thread, item.turn, envelope);
      await acknowledgeMessage(this.api, message);
    } catch (err) {
      await reply(`Codex did not confirm your answer: ${err.message}. Check the current turn before retrying.`);
    } finally {
      await this.serial(async () => { item.state = 'stale'; await this.save(); });
    }
    return true;
  }
}

export async function watch(socketPath, defaultThread, ready, deliver, selectionFile, signal, events = {}) {
  let active;
  let requested;
  let desired = defaultThread;
  let nextId = 3;
  const pending = new Map();
  const ws = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 10000 });
  const abort = () => ws.terminate();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const messages = on(ws, 'message', { close: ['close'] });
  const timer = setTimeout(() => ws.terminate(), 15000);
  const send = (msg) => ws.send(JSON.stringify(msg));
  const steer = (threadId, turnId, text) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Codex did not confirm the answer. Check the current turn before retrying.'));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    try {
      send({ id, method: 'turn/steer', params: {
        threadId, expectedTurnId: turnId, input: [{ type: 'text', text }],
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
        const previous = active;
        active = requested;
        requested = undefined;
        clearTimeout(timer);
        ready(active, msg.result.thread, steer);
        if (msg.result.thread.status) await events.status?.(active, msg.result.thread.status);
        if (previous) send({ id: nextId++, method: 'thread/unsubscribe', params: { threadId: previous } });
        resumeDesired();
      } else if (active && msg.params?.threadId === active) {
        const { item, turn } = msg.params;
        if (msg.method === 'thread/status/changed') await events.status?.(active, msg.params.status);
        if (msg.method === 'turn/completed') await events.turnEnded?.(active, turn?.id);
        if (msg.method === 'item/completed' && item?.type === 'agentMessage' && item.delivery === 'async' &&
            Array.isArray(item.questions) && item.questions.length &&
            (!item.moderation?.moderated || item.moderation.display?.mode === 'show') &&
            !['hide', 'block'].includes(item.moderation?.display?.mode)) {
          await events.questions?.(active, msg.params.turnId, item);
        } else if (msg.method === 'item/completed' && item?.type === 'agentMessage' && item.text &&
            (!item.moderation?.moderated || item.moderation.display?.mode === 'show') &&
            !['hide', 'block'].includes(item.moderation?.display?.mode)) {
          await deliver(item.text);
        } else if (msg.method === 'turn/completed' && turn?.status === 'failed') {
          await deliver('The Codex turn failed. Check the local terminal for details.');
        }
      }
    }
    throw new Error('Connection to Codex closed');
  } finally {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Connection to Codex closed'));
    }
    clearTimeout(timer);
    if (selectionFile) unwatchFile(selectionFile, selectionChanged);
    signal?.removeEventListener('abort', abort);
    await messages.return();
    ws.terminate();
  }
}

export function queuePrompt(socketPath, thread, text) {
  return exec('codex', [
    'queue', '--resume', '--remote', `unix://${socketPath}`, '--thread', thread, `--message=${text}`,
  ], { timeout: 30000 });
}

export async function queueTelegramPrompt(api, socketPath, thread, message, text) {
  await queuePrompt(socketPath, thread, text);
  await acknowledgeMessage(api, message);
}

async function acknowledgeMessage(api, message) {
  try {
    await api('setMessageReaction', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reaction: [{ type: 'emoji', emoji: '✍' }],
    }, { noRetry: true });
  } catch (err) {
    console.error(`Could not add the ✍ reaction: ${err.message}`);
  }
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

export async function withCodex(socketPath, run) {
  const ws = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 10000 });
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
    for (const request of pending.values()) request.reject(new Error('Connection to Codex closed'));
    pending.clear();
  });
  ws.on('error', err => {
    for (const request of pending.values()) request.reject(err);
    pending.clear();
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error('Connection to Codex closed')); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (err) { pending.delete(id); reject(err); }
  });
  const timeout = setTimeout(() => ws.terminate(), 30000);
  try {
    await once(ws, 'open');
    await rpc('initialize', { clientInfo: { name: 'codex_telegram_bridge', version: '1' } });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return await run(rpc);
  } finally {
    clearTimeout(timeout);
    for (const request of pending.values()) request.reject(new Error('Connection to Codex closed'));
    ws.terminate();
  }
}

export async function listSessions(socketPath, includedThreadIds) {
  return withCodex(socketPath, async rpc => {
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
  });
}

export async function handleMessage(message, owner, thread, enqueue, reply, botUsername, questions, steer) {
  const text = addressedText(message?.text, botUsername);
  if (text === null) return;
  if (message?.chat?.type === 'supergroup' &&
      message.from?.id === owner && !message.from?.is_bot && text === '/whereami') {
    await reply(`TELEGRAM_GROUP_ID=${message.chat.id}${message.chat.is_forum ? message.message_thread_id ? `, topic ${message.message_thread_id}` : '' : '. Enable topics in the group.'}`, message);
    return;
  }
  if (message?.chat?.type !== 'private' || message.from?.is_bot ||
      message.chat.id !== owner || message.from?.id !== owner || !text?.trim()) return;
  if (questions && await questions.answer(message, thread, steer, value => reply(value, message))) return;
  if (text === '/id' || text.startsWith('/id ')) {
    await reply(String(owner));
    return;
  }
  if (text === '/start' || text === '/status') {
    await reply(`Connected to Codex session Codex ${thread}. Send a task as a regular message.`);
    return;
  }
  try {
    await enqueue(text);
  } catch {
    await reply('Could not confirm submission. Check the queue in the terminal before retrying.');
    return;
  }
}

const updates = (api, offset, callbacks = false) => api('getUpdates', {
  offset, timeout: 30, allowed_updates: callbacks ? ['message', 'callback_query'] : ['message'],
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

export async function inbox(api, tokenId, handle, dir = new URL('.', import.meta.url), callbacks = false) {
  const file = new URL(`.offset-${tokenId}`, dir);
  const tmp = new URL(file.href + '.tmp');
  let offset;
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    // After a week of inactivity Telegram may randomize the next update ID.
    if (Date.now() - saved.time < 6 * 86400000) offset = saved.offset;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (;;) {
    const batch = await updates(api, offset, callbacks);
    // An empty poll has acknowledged the previous offset on Telegram's side.
    if (!batch.length) offset = undefined;
    for (const update of batch) {
      offset = update.update_id + 1;
      // Record before submitting: restarting must never execute a task twice.
      await writeFile(tmp, JSON.stringify({ offset, time: Date.now() }), { mode: 0o600 });
      await rename(tmp, file);
      await handle(update.callback_query || update.message);
    }
  }
}

async function main() {
  if (process.argv[2] === '--control') {
    const { controlRequest } = await import('./forum.js');
    const [action, thread, arg, confirm] = process.argv.slice(3);
    console.log(await controlRequest(action, thread, arg, confirm === '--confirm' || arg === '--confirm'));
    return;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!/^\d+:[\w-]+$/.test(token)) throw new Error('Set TELEGRAM_BOT_TOKEN in .env');
  const api = telegram(token);
  delete process.env.TELEGRAM_BOT_TOKEN;
  if (process.argv[2] === '--id') return discoverId(api);

  const owner = Number(process.env.TELEGRAM_USER_ID);
  if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Set TELEGRAM_USER_ID');
  const { username: botUsername } = await api('getMe', {});
  if (!botUsername) throw new Error('Telegram did not return the bot username');
  const group = process.env.TELEGRAM_GROUP_ID;
  if (group) {
    const groupId = parseGroupId(group);
    const { ForumBridge } = await import('./forum.js');
    const { stdout } = await exec('codex', ['app-server', 'daemon', 'version'], { timeout: 10000 });
    const { socketPath } = JSON.parse(stdout);
    if (!socketPath) throw new Error('Run codex app-server daemon start');
    const bridge = new ForumBridge({ api, owner, group: groupId, tokenId: token.split(':')[0], socketPath,
      botUsername, defaultProjectDir: process.env.TELEGRAM_DEFAULT_PROJECT_DIR });
    await bridge.start();
    await inbox(api, token.split(':')[0], m => bridge.handle(m), undefined, true);
    return;
  }
  const thread = process.env.BRIDGE_THREAD_ID || '';
  if (!uuid.test(thread)) throw new Error('Set BRIDGE_THREAD_ID to the Codex session UUID');

  const { stdout } = await exec('codex', ['app-server', 'daemon', 'version'], { timeout: 10000 });
  const { socketPath } = JSON.parse(stdout);
  if (!socketPath) throw new Error('Run codex app-server daemon start');
  const deliver = (text) => sendText(api, owner, text);
  const questions = new QuestionReplies(api, fileURLToPath(new URL(`./.questions-${token.split(':')[0]}.json`, import.meta.url)), token.split(':')[0]);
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
    questions: (id, turn, item) => questions.publish(id, turn, item, owner),
    turnEnded: (id, turn) => questions.endTurn(id, turn),
  });
  await Promise.race([ready, session]);
  await Promise.race([session, inbox(api, token.split(':')[0],
    m => {
      const target = activeThread;
      return handleMessage(m, owner, target, text => queueTelegramPrompt(api, socketPath, target, m, text),
        (text, message) => message ? sendText(api, message.chat.id, text, message.message_thread_id) : deliver(text),
        botUsername, questions, steer);
    })]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
