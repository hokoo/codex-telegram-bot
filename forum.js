import { createConnection, createServer } from 'node:net';
import { lstat, chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addressedText, listSessions, QuestionReplies, queueTelegramPrompt, sendText, watch } from './bot.js';

const directory = fileURLToPath(new URL('.', import.meta.url));
const controlPath = join(directory, '.forum-control.sock');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const topicId = id => Number.isSafeInteger(id) && id > 1;
const general = (message, entries = {}) => message.message_thread_id == null || message.message_thread_id === 1 ||
  (!!message.reply_to_message && message.is_topic_message !== true &&
    (message.is_topic_message === false || !Object.values(entries).some(entry => entry.topicId === message.message_thread_id)));
const sessionStatus = thread => {
  const status = thread.status;
  if (status?.type === 'active') return status.activeFlags?.includes('waitingOnApproval') ? '⏳ ждёт подтверждения' :
    status.activeFlags?.includes('waitingOnUserInput') ? '⏳ ждёт ответа' : '🟢 работает';
  return { idle: '⚪ бездействует', notLoaded: '⚪ не загружена', systemError: '🔴 ошибка' }[status?.type] || '🔴 статус неизвестен';
};
const sessionLabel = thread => {
  const name = typeof thread.name === 'string' && thread.name.trim() ? thread.name.trim() : `Codex ${thread.id.slice(0, 8)}`;
  const project = typeof thread.cwd === 'string' ? basename(thread.cwd) : '';
  return `${[...name.replace(/\s+/g, ' ')].slice(0, 45).join('')}${project ? ` · ${[...project].slice(0, 25).join('')}` : ''}`;
};

export function topicLink(group, id) {
  return `https://t.me/c/${-group - 1_000_000_000_000}/${id}`;
}

export function topicTitle(thread, id) {
  const value = typeof thread?.name === 'string' && thread.name.trim() ? thread.name : null;
  return [...(value || `Codex ${id.slice(0, 8)}`).replace(/\s+/g, ' ').trim()].slice(0, 128).join('');
}

export class ForumBridge {
  constructor({ api, owner, group, tokenId, socketPath, botUsername, dir = directory }) {
    this.api = api;
    this.owner = owner;
    this.group = group;
    this.tokenId = tokenId;
    this.socketPath = socketPath;
    this.botUsername = botUsername;
    this.file = join(dir, `.forum-${tokenId}-${-group}.json`);
    this.questions = new QuestionReplies(api, join(dir, `.questions-${tokenId}.json`), tokenId);
    this.controlPath = join(dir, '.forum-control.sock');
    this.entries = {};
    this.watchers = new Map();
    this.lock = Promise.resolve();
    this.panels = new Map();
  }

  async save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ bot: this.tokenId, group: this.group, entries: this.entries }), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async load() {
    let data;
    try { data = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
    if (data.bot !== this.tokenId || data.group !== this.group || !data.entries || typeof data.entries !== 'object')
      throw new Error('The topic registry is corrupted or belongs to a different bot or group');
    const ids = new Set();
    for (const [thread, entry] of Object.entries(data.entries)) {
      if (!uuid.test(thread) || !['creating', 'open', 'closed', 'closing', 'reopening', 'deleting'].includes(entry.state) ||
          (entry.topicId !== undefined && !topicId(entry.topicId)) ||
          (entry.state !== 'creating' && !topicId(entry.topicId)) || ids.has(entry.topicId))
        throw new Error('The topic registry is corrupted');
      if (entry.topicId !== undefined) ids.add(entry.topicId);
    }
    this.entries = data.entries;
  }

  serial(fn) {
    const operation = this.lock.then(fn);
    this.lock = operation.catch(() => {});
    return operation;
  }

  watchThread(thread) {
    if (this.watchers.has(thread)) return this.watchers.get(thread).ready;
    const abort = new AbortController();
    let resolve, reject, connected = false;
    const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
    const watcher = { abort, ready, task: null, steer: null };
    watcher.task = watch(this.socketPath, thread, (_id, metadata, steer) => {
      connected = true;
      watcher.steer = steer;
      resolve(metadata);
    }, text => {
      const entry = this.entries[thread];
      if (entry?.state === 'open') return sendText(this.api, this.group, text, entry.topicId);
    }, undefined, abort.signal, {
      questions: (id, turn, item) => {
        const entry = this.entries[id];
        if (entry?.state === 'open') return this.questions.publish(id, turn, item, this.group, entry.topicId);
      },
      turnEnded: (id, turn) => this.questions.endTurn(id, turn),
    }).catch(err => {
      if (abort.signal.aborted) return;
      if (this.watchers.get(thread) === watcher) this.watchers.delete(thread);
      if (!connected) reject(err);
      else console.error(`Subscription to Codex session ${thread} stopped: ${err.message}`);
    }).finally(() => { if (this.watchers.get(thread) === watcher) this.watchers.delete(thread); });
    this.watchers.set(thread, watcher);
    return ready;
  }

  stopWatch(thread) {
    const watcher = this.watchers.get(thread);
    if (watcher) { this.watchers.delete(thread); watcher.abort.abort(); }
  }

  description(thread) {
    const entry = this.entries[thread];
    if (!entry) throw new Error('This session has no linked topic. Run use-this-session from the session first.');
    if (entry.state === 'creating') throw new Error(`Topic creation for ${thread} is unconfirmed. Check Telegram. If the topic exists, run use-this-session recover <TOPIC_ID> --confirm from this session. Otherwise, stop the bot and remove the creating entry from ${this.file} before restarting.`);
    return `${topicLink(this.group, entry.topicId)} (${entry.state === 'open' ? this.watchers.has(thread) ? 'open' : 'offline' : entry.state === 'closed' ? 'closed' : entry.state})`;
  }

  async ensureWatch(thread) {
    if (this.entries[thread]?.state !== 'open' || this.watchers.has(thread)) return;
    try { await this.watchThread(thread); }
    catch (err) { console.error(`Could not subscribe to Codex session ${thread}: ${err.message}`); }
  }

  async attach(thread) {
    return this.serial(async () => {
      if (!uuid.test(thread)) throw new Error('Invalid session UUID');
      if (this.entries[thread]) { await this.ensureWatch(thread); return this.description(thread); }
      let metadata;
      try { metadata = await this.watchThread(thread); }
      catch (err) { this.stopWatch(thread); throw err; }
      const title = topicTitle(metadata, thread);
      this.entries[thread] = { state: 'creating', title };
      await this.save();
      let topic;
      try { topic = await this.api('createForumTopic', { chat_id: this.group, name: title }, { noRetry: true }); }
      catch (err) {
        this.stopWatch(thread);
        if (err.definitive) { delete this.entries[thread]; await this.save(); }
        throw new Error(`${err.message}. ${err.definitive ? 'Check the bot permissions and try again.' : 'Topic creation status is unknown. Check Telegram before attaching again. Use recover if the topic exists.'}`);
      }
      if (!topicId(topic?.message_thread_id)) {
        this.stopWatch(thread);
        throw new Error('Telegram did not return a topic ID. Check the group and use recover if the topic exists.');
      }
      this.entries[thread] = { state: 'open', title, topicId: topic.message_thread_id };
      await this.save();
      return this.description(thread);
    });
  }

  async action(action, thread, arg, confirm) {
    return this.serial(async () => {
      if (!uuid.test(thread)) throw new Error('Invalid session UUID');
      if (action === 'recover') {
        const id = Number(arg);
        if (!confirm || !topicId(id)) throw new Error('To recover a topic, specify its ID and --confirm');
        if (this.entries[thread]?.state !== 'creating') throw new Error('Recovery requires a topic in the creating state');
        if (Object.values(this.entries).some(e => e.topicId === id)) throw new Error('This topic is already linked to another session');
        this.entries[thread] = { ...this.entries[thread], state: 'open', topicId: id };
        await this.save();
        await this.ensureWatch(thread);
        return this.description(thread);
      }
      const entry = this.entries[thread];
      if (!entry) return this.description(thread);
      if (entry.state === 'creating') return this.description(thread);
      if (action === 'status') { await this.ensureWatch(thread); return this.description(thread); }
      if (action === 'delete' && !confirm) throw new Error('Deleting the topic permanently removes its messages from Telegram. To confirm, use --confirm in the terminal or /delete confirm in Telegram. Your Codex session remains available.');
      const target = action === 'close' ? 'closed' : action === 'reopen' ? 'open' : action === 'delete' ? 'deleted' : null;
      if (!target) throw new Error('Available actions: attach, status, close, reopen, delete --confirm, recover <ID> --confirm');
      if (entry.state === target) return this.description(thread);
      if (action === 'close' && entry.state !== 'open' || action === 'reopen' && !['closed', 'closing', 'reopening'].includes(entry.state) || action === 'delete' && entry.state === 'deleting')
        throw new Error(`The topic is currently in the ${entry.state} state. Check it in Telegram.`);
      const previous = entry.state;
      entry.state = { close: 'closing', reopen: 'reopening', delete: 'deleting' }[action];
      await this.save();
      this.stopWatch(thread);
      try {
        await this.api({ close: 'closeForumTopic', reopen: 'reopenForumTopic', delete: 'deleteForumTopic' }[action],
          { chat_id: this.group, message_thread_id: entry.topicId }, { noRetry: true });
      } catch (err) {
        if (err.definitive) { entry.state = previous; await this.save(); if (previous === 'open') await this.ensureWatch(thread); }
        throw new Error(`${err.message}. ${err.definitive ? 'Check the bot permissions and topic status.' : 'The outcome is unknown. Check the topic in Telegram before trying again.'}`);
      }
      if (action !== 'reopen') await this.questions.endThread(thread);
      if (action === 'delete') delete this.entries[thread];
      else entry.state = target;
      await this.save();
      if (action === 'reopen') await this.ensureWatch(thread);
      return action === 'delete' ? 'Topic deleted. Your local Codex session is still available.' : this.description(thread);
    });
  }

  async sendPanel(text, rows, offered) {
    const sent = await this.api('sendMessage', { chat_id: this.group, text,
      reply_markup: { inline_keyboard: rows } });
    if (!Number.isSafeInteger(sent?.message_id)) throw new Error('Telegram did not return the panel message ID');
    this.panels.set(sent.message_id, offered);
    if (this.panels.size > 100) this.panels.delete(this.panels.keys().next().value);
  }

  async newSession() {
    await sendText(this.api, this.group, 'Создание сессий пока недоступно.');
  }

  async offerReopen(id, entry) {
    await this.sendPanel(`Тема закрыта: ${entry.title || `Codex ${id.slice(0, 8)}`}. Открыть снова?`,
      [[{ text: 'Открыть тему снова', callback_data: 'panel:0' }]], [{ type: 'reopen', id }]);
  }

  async panel(filter, page = 0) {
    const offered = [];
    const button = (text, action) => {
      offered.push(action);
      return { text, callback_data: `panel:${offered.length - 1}` };
    };
    const rows = [[button('Активные', { type: 'list', filter: 'active', page: 0 }),
      button('Неактивные', { type: 'list', filter: 'inactive', page: 0 }),
      button('Все', { type: 'list', filter: 'all', page: 0 })]];
    if (!filter) {
      rows.push([button('Новая сессия', { type: 'new' })]);
      return this.sendPanel('Сессии Codex. Выбери раздел:', rows, offered);
    }
    const sessions = (await listSessions(this.socketPath)).filter(thread => uuid.test(thread.id) &&
      (filter === 'all' || (filter === 'active' ? thread.status?.type === 'active' :
        ['idle', 'notLoaded'].includes(thread.status?.type))));
    const pageCount = Math.max(1, Math.ceil(sessions.length / 5));
    page = Math.max(0, Math.min(page, pageCount - 1));
    for (const thread of sessions.slice(page * 5, page * 5 + 5))
      rows.push([button(`${sessionStatus(thread)} ${sessionLabel(thread)}`, { type: 'select', id: thread.id })]);
    const navigation = [];
    if (page) navigation.push(button('◀ Назад', { type: 'list', filter, page: page - 1 }));
    if (page + 1 < pageCount) navigation.push(button('Дальше ▶', { type: 'list', filter, page: page + 1 }));
    if (navigation.length) rows.push(navigation);
    rows.push([button('Новая сессия', { type: 'new' })]);
    await this.sendPanel(`Сессии Codex · ${ { active: 'активные', inactive: 'неактивные', all: 'все' }[filter] } · ${page + 1}/${pageCount}\n${sessions.length ? 'Выбери сессию:' : 'Сессий в этой категории нет.'}`, rows, offered);
  }

  async handleCallback(callback) {
    const authorized = callback?.from?.id === this.owner && !callback.from.is_bot &&
      callback.message?.chat?.id === this.group && callback.message.chat.type === 'supergroup' &&
      callback.message.chat.is_forum === true && general(callback.message, this.entries);
    const offered = authorized && this.panels.get(callback.message.message_id);
    const index = /^panel:(\d+)$/.exec(callback.data || '');
    const action = index && callback.data === `panel:${Number(index[1])}` && offered?.[Number(index[1])];
    try { await this.api('answerCallbackQuery', {
      callback_query_id: callback.id, ...(action ? {} : { text: 'Кнопка устарела. Открой /sessions снова.' }),
    }, { noRetry: true }); }
    catch (err) { console.error(`Could not acknowledge panel button: ${err.message}`); }
    if (!action) return;
    try {
      if (action.type === 'list') return await this.panel(action.filter, action.page);
      if (action.type === 'new') return await this.newSession();
      if (!(await listSessions(this.socketPath, [action.id])).some(thread => thread.id === action.id))
        return await sendText(this.api, this.group, 'Сессия больше недоступна в текущем аккаунте. Открой /sessions снова.');
      if (action.type === 'select') {
        const entry = this.entries[action.id];
        if (entry?.state === 'closed') {
          await this.offerReopen(action.id, entry);
          return;
        }
        if (entry && entry.state !== 'open') return await sendText(this.api, this.group, `Тема в состоянии ${entry.state}. Проверь её перед повтором.`);
      }
      const result = action.type === 'reopen' ? await this.action('reopen', action.id) : await this.attach(action.id);
      const entry = this.entries[action.id];
      if (entry?.state === 'closed') {
        await this.offerReopen(action.id, entry);
        return;
      }
      await this.api('sendMessage', { chat_id: this.group, text: `Сессия: ${result}`,
        ...(entry?.state === 'open' ? { reply_markup: { inline_keyboard: [[{
          text: 'Открыть тему', url: topicLink(this.group, entry.topicId),
        }]] } } : {}),
      });
    } catch (err) {
      console.error(`Could not use session panel: ${err.message}`);
      try { await sendText(this.api, this.group, 'Не удалось выполнить действие. Проверь Codex и состояние темы перед повтором.'); }
      catch (sendErr) { console.error(`Could not deliver panel error: ${sendErr.message}`); }
    }
  }

  async handle(message) {
    if (message?.data !== undefined && message?.message) return this.handleCallback(message);
    if (message?.from?.id !== this.owner || message.from.is_bot || message?.chat?.id !== this.group ||
        message.chat.type !== 'supergroup') return;
    const text = addressedText(message.text, this.botUsername);
    if (text === null) return;
    const id = message.message_thread_id;
    const reply = async value => {
      try { await sendText(this.api, this.group, value, general(message, this.entries) ? undefined : id); }
      catch (err) { console.error(`Could not deliver a reply to topic ${id || 'General'}: ${err.message}`); }
    };
    if (text === '/whereami') return reply(`TELEGRAM_GROUP_ID=${this.group}${message.chat.is_forum ? !general(message, this.entries) ? `, topic ${id}` : '' : '. Enable topics in the group.'}`);
    if (!message.chat.is_forum) return;
    if (general(message, this.entries)) {
      if (!text?.trim() || text.startsWith('/') && !['/start', '/sessions'].includes(text)) return;
      try { await this.panel(); }
      catch (err) {
        console.error(`Could not open session panel: ${err.message}`);
        try { await sendText(this.api, this.group, 'Не удалось загрузить сессии Codex. Проверь локальный daemon.'); }
        catch (sendErr) { console.error(`Could not deliver panel error: ${sendErr.message}`); }
      }
      return;
    }
    const thread = Object.keys(this.entries).find(key => this.entries[key].topicId === id);
    if (thread && (message.forum_topic_closed || message.forum_topic_reopened)) {
      return this.serial(async () => {
        const entry = this.entries[thread];
        if (!entry) return;
        if (message.forum_topic_closed && entry.state === 'open') {
          entry.state = 'closed';
          await this.save();
          this.stopWatch(thread);
          await this.questions.endThread(thread);
        } else if (message.forum_topic_reopened && entry.state === 'closed') {
          entry.state = 'open';
          await this.save();
          await this.ensureWatch(thread);
        }
      });
    }
    if (!text?.trim()) return;
    if (!thread || !topicId(id)) return;
    if (await this.questions.answer(message, thread, this.watchers.get(thread)?.steer, reply)) return;
    const command = text.split(/\s+/)[0];
    if (command === '/status') return reply(`Codex ${thread}; ${await this.action('status', thread)}`);
    if (['/close', '/reopen', '/delete'].includes(command)) {
      try {
        const result = await this.action(command.slice(1), thread, undefined, text === '/delete confirm');
        if (command !== '/close' && command !== '/delete') return reply(result);
        return;
      }
      catch (err) { return reply(err.message); }
    }
    if (command.startsWith('/')) return;
    if (this.entries[thread].state !== 'open') return reply('Check the topic status before running /reopen.');
    try { await queueTelegramPrompt(this.api, this.socketPath, thread, message, text); }
    catch { return reply('Could not confirm submission. Check the queue in the terminal before retrying.'); }
  }

  async start() {
    await this.load();
    await this.questions.load();
    for (const [thread, entry] of Object.entries(this.entries))
      if (entry.state === 'open') await this.ensureWatch(thread);
    try {
      const info = await lstat(this.controlPath);
      if (!info.isSocket()) throw new Error('The control socket path is occupied by another file');
      await new Promise((resolve, reject) => {
        const socket = createConnection(this.controlPath);
        socket.once('connect', () => { socket.destroy(); reject(new Error('The control socket is already in use')); });
        socket.once('error', err => err.code === 'ECONNREFUSED' ? resolve() : reject(err));
      });
      await unlink(this.controlPath);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    this.server = createServer(socket => {
      let input = '';
      let handled = false;
      socket.on('data', chunk => {
        if (handled) return;
        input += chunk;
        if (input.length > 4096) { socket.destroy(); return; }
        if (!input.includes('\n')) return;
        handled = true;
        socket.pause();
        let request;
        try { request = JSON.parse(input.slice(0, input.indexOf('\n'))); }
        catch { socket.end(JSON.stringify({ error: 'Invalid request' }) + '\n'); return; }
        if (!request || typeof request !== 'object') {
          socket.end(JSON.stringify({ error: 'Invalid request' }) + '\n');
          return;
        }
        const { action, thread, arg, confirm } = request;
        const run = action === 'attach' ? this.attach(thread) : this.action(action, thread, arg, confirm);
        run.then(result => socket.end(JSON.stringify({ result }) + '\n'), err => socket.end(JSON.stringify({ error: err.message }) + '\n'));
      });
    });
    const oldUmask = process.umask(0o077);
    try {
      this.server.listen(this.controlPath);
      await once(this.server, 'listening');
    } finally { process.umask(oldUmask); }
    await chmod(this.controlPath, 0o600);
  }

  async close() {
    for (const thread of this.watchers.keys()) this.stopWatch(thread);
    if (this.server) {
      this.server.close();
      await once(this.server, 'close');
      try { await unlink(this.controlPath); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
}

export async function controlRequest(action, thread, arg, confirm, path = controlPath) {
  const socket = createConnection(path);
  await once(socket, 'connect');
  socket.write(JSON.stringify({ action, thread, arg, confirm }) + '\n');
  let text = '';
  for await (const chunk of socket) text += chunk;
  const answer = JSON.parse(text);
  if (answer.error) throw new Error(answer.error);
  return answer.result;
}
