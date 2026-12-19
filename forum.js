import { ui } from './messages.js';
import { imageForwarder } from './images.js';
import { createConnection, createServer } from 'node:net';
import { lstat, realpath, stat, chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addressedText, listSessions, QuestionReplies, queueTelegramPrompt, reactToCodexMessage, sendText, watch, withCodex } from './bot.js';

const directory = fileURLToPath(new URL('.', import.meta.url));
const controlPath = join(directory, '.forum-control.sock');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const topicId = id => Number.isSafeInteger(id) && id > 1;
const general = (message, entries = {}) => message.message_thread_id == null || message.message_thread_id === 1 ||
  (!!message.reply_to_message && message.is_topic_message !== true &&
    (message.is_topic_message === false || !Object.values(entries).some(entry => entry.topicId === message.message_thread_id)));
const sessionStatus = thread => {
  const status = thread.status;
  if (status?.type === 'active') return status.activeFlags?.includes('waitingOnApproval') ? ui.waitingApproval :
    status.activeFlags?.includes('waitingOnUserInput') ? ui.waitingInput : ui.running;
  return { idle: ui.idle, notLoaded: ui.notLoaded, systemError: ui.systemError }[status?.type] || ui.unknown;
};
const sessionIcon = thread => {
  const status = thread.status;
  if (status?.type === 'active') return status.activeFlags?.includes('waitingOnApproval') ? '🟡' :
    status.activeFlags?.includes('waitingOnUserInput') ? '🟠' : '🟢';
  return {idle: '⚪', notLoaded: '🔵', systemError: '🔴'}[status?.type] || '🟣';
};
const sessionLabel = thread => {
  const name = typeof thread.name === 'string' && thread.name.trim() ? thread.name.trim() : `Codex ${thread.id.slice(0, 8)}`;
  const project = typeof thread.cwd === 'string' ? basename(thread.cwd) : '';
  return `${[...name.replace(/\s+/g, ' ')].slice(0, 45).join('')}${project ? ` · ${[...project].slice(0, 25).join('')}` : ''}`;
};
// Telegram's Topics sticker set, ⚡️.
const lightningIconId = '5312016608254762256';
const activityIcon = status => status?.type === 'active' ? lightningIconId :
  ['idle', 'notLoaded'].includes(status?.type) ? '' : null;

export function topicLink(group, id) {
  return `https://t.me/c/${-group - 1_000_000_000_000}/${id}`;
}

function isTelegramLinkCommand(title) {
  const text = title?.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').toLowerCase();
  return /^(?:пожалуйста,? )?(?:подключи(?:те)?|подключить|подключение|привяжи(?:те)?|привязать|привязка) (?:(?:этот|эту|текущий|текущую) )?(?:чат|чата|сессию|сессии)(?: codex)? (?:к|в) (?:telegram|телеграм(?:у)?)$/.test(text) ||
    /^(?:(?:please )?(?:connect|link|attach) (?:(?:this|the|current) )*(?:codex )?(?:chat|session|conversation) to telegram|подключись к (?:telegram|телеграм(?:у)?)|use-this-session)$/.test(text);
}

export function topicTitle(thread, id) {
  const name = typeof thread?.name === 'string' ? thread.name.replace(/\s+/g, ' ').trim() : '';
  const title = name && !isTelegramLinkCommand(name) ? name : `Codex ${id.slice(0, 8)}`;
  return [...title].slice(0, 128).join('');
}

export class ForumBridge {
  constructor({ api, owner, group, tokenId, socketPath, profiles, botUsername, defaultProjectDir, dir = directory }) {
    this.api = api;
    this.owner = owner;
    this.group = group;
    this.tokenId = tokenId;
    this.socketPath = socketPath;
    this.profiles = profiles;
    this.botUsername = botUsername;
    this.defaultProjectDir = defaultProjectDir;
    this.file = join(dir, `.forum-${tokenId}-${-group}.json`);
    this.questions = new QuestionReplies(api, join(dir, `.questions-${tokenId}.json`), tokenId);
    this.controlPath = join(dir, '.forum-control.sock');
    this.entries = {};
    this.watchers = new Map();
    this.retryTimers = new Map();
    this.indicatorTimers = new Map();
    this.indicatorDesired = new Map();
    this.indicatorBusy = new Set();
    this.indicatorBackoff = new Map();
    this.lock = Promise.resolve();
    this.panels = new Map();
    this.creation = null;
  }

  async save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ bot: this.tokenId, group: this.group, entries: this.entries,
      ...(this.creation ? { creation: this.creation } : {}) }), { mode: 0o600 });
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
          (entry.profile !== undefined && typeof entry.profile !== 'string') ||
          (entry.topicId !== undefined && !topicId(entry.topicId)) ||
          (entry.state !== 'creating' && !topicId(entry.topicId)) || ids.has(entry.topicId))
        throw new Error('The topic registry is corrupted');
      if (entry.topicId !== undefined) ids.add(entry.topicId);
    }
    if (data.creation && (!['starting', 'binding'].includes(data.creation.state) ||
        typeof data.creation.project !== 'string' || !isAbsolute(data.creation.project) ||
        (data.creation.profile !== undefined && typeof data.creation.profile !== 'string') ||
        (data.creation.state === 'binding' && !uuid.test(data.creation.thread)) ||
        (data.creation.named !== undefined && typeof data.creation.named !== 'boolean')))
      throw new Error('The new-session reservation is corrupted');
    this.entries = data.entries;
    this.creation = data.creation || null;
  }

  serial(fn) {
    const operation = this.lock.then(fn);
    this.lock = operation.catch(() => {});
    return operation;
  }

  async socketFor(thread, requested) {
    if (!this.profiles) return {socket: this.socketPath, alias: 'default'};
    const entry = this.entries[thread];
    if (!entry && !requested && this.profiles.aliases().length > 1)
      throw new Error('Choose a Codex profile before attaching a session');
    if (entry?.profile && requested && entry.profile !== requested) throw new Error('Codex profile differs from topic binding');
    if (entry && requested && (entry.profile || this.profiles.config.default) !== requested)
      throw new Error('Codex profile differs from topic binding');
    const candidates = entry ? [entry.profile || this.profiles.config.default] :
      requested ? [this.profiles.profile(requested)] : [this.profiles.config.default];
    const matches = [];
    for (const alias of candidates) {
      try {
        const socket = await this.profiles.socket(alias);
        const verify = rpc => this.verifyRpc(thread, alias, rpc);
        const result = await withCodex(socket, verify);
        matches.push({alias, socket, result, verify});
      } catch (err) {
        if (entry || requested) throw new Error('Codex session profile unavailable or validation failed');
      }
    }
    if (matches.length !== 1) throw new Error(matches.length ? 'Ambiguous Codex session profile' : 'Codex session profile unavailable or unknown');
    return matches[0];
  }

  async verifyRpc(thread, alias, rpc) {
    const [read, account] = await Promise.all([
      rpc('thread/read', {threadId: thread, includeTurns: false}),
      this.profiles?.config.accounts?.[alias]?.login ? rpc('account/read', {refreshToken: false}) : null,
    ]);
    if (read?.thread?.id !== thread) throw new Error('Codex returned a different session');
    await this.profiles?.verify(alias, read?.thread?.cwd || read?.cwd, () => account);
    return read;
  }

  async profileSessions(alias, ids) {
    if (!this.profiles) return listSessions(this.socketPath);
    const socket = await this.profiles.socket(alias);
    return withCodex(socket, async rpc => {
      const account = this.profiles.config.accounts?.[alias]?.login ?
        await rpc('account/read', {refreshToken: false}) : null;
      await this.profiles.verifyAccount(alias, () => account);
      const sessions = await listSessions(socket, ids, rpc);
      const accepted = [];
      for (const thread of sessions) {
        try {
          await this.profiles.verify(alias, thread.cwd, () => account);
          accepted.push({...thread, profile: alias});
        } catch { /* A moved project is not offered from the old profile. */ }
      }
      return accepted;
    });
  }

  watchThread(thread, binding) {
    if (this.watchers.has(thread)) return this.watchers.get(thread).ready;
    const abort = new AbortController();
    let resolve, reject, connected = false;
    const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
    const watcher = { abort, ready, task: null, steer: null, status: null };
    const destination = () => {
      const entry = this.entries[thread];
      if (!abort.signal.aborted && entry?.state === 'open')
        return { chat_id: this.group, message_thread_id: entry.topicId };
    };
    const images = imageForwarder(this.api, destination);
    watcher.task = Promise.resolve(binding || this.socketFor(thread)).then(({socket, alias}) => watch(socket, thread, (_id, metadata, steer) => {
      connected = true;
      watcher.steer = async (...args) => {
        await this.socketFor(thread, alias);
        if (this.watchers.get(thread) !== watcher) throw new Error('Codex topic watcher changed');
        return steer(...args);
      };
      resolve(metadata);
    }, text => {
      const entry = this.entries[thread];
      if (entry?.state === 'open') return sendText(this.api, this.group, text, entry.topicId, {markdown: true});
    }, undefined, abort.signal, {
      verify: async result => {
        if (result.thread?.id !== thread) throw new Error('Codex returned a different session');
        if (this.profiles) await this.socketFor(thread, alias);
      },
      get images() { return destination() ? images : undefined; },
      userMessage: clientId => reactToCodexMessage(this.api, this.tokenId, this.group, clientId),
      questions: (id, turn, item) => {
        const entry = this.entries[id];
        if (entry?.state === 'open') return this.questions.publish(id, turn, item, this.group, entry.topicId);
      },
      turnEnded: (id, turn) => this.questions.endTurn(id, turn),
      status: async (id, status) => {
        watcher.status = status;
        this.scheduleIndicator(id, status);
      },
    })).catch(err => {
      if (abort.signal.aborted) return;
      if (this.watchers.get(thread) === watcher) {
        this.watchers.delete(thread);
        clearTimeout(this.indicatorTimers.get(thread));
        this.indicatorTimers.delete(thread);
        this.indicatorDesired.delete(thread);
        this.scheduleWatch(thread);
      }
      if (!connected) reject(err);
      else console.error(`Subscription to Codex session ${thread} stopped: ${err.message}`);
    }).finally(() => { if (this.watchers.get(thread) === watcher) this.watchers.delete(thread); });
    this.watchers.set(thread, watcher);
    return ready;
  }

  stopWatch(thread) {
    clearTimeout(this.retryTimers.get(thread));
    this.retryTimers.delete(thread);
    clearTimeout(this.indicatorTimers.get(thread));
    this.indicatorTimers.delete(thread);
    this.indicatorDesired.delete(thread);
    this.indicatorBackoff.delete(thread);
    const watcher = this.watchers.get(thread);
    if (watcher) { this.watchers.delete(thread); watcher.abort.abort(); }
  }

  scheduleWatch(thread) {
    if (this.entries[thread]?.state !== 'open' || this.retryTimers.has(thread)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(thread);
      this.ensureWatch(thread);
    }, 5000);
    timer.unref();
    this.retryTimers.set(thread, timer);
  }

  scheduleIndicator(thread, status, delay = 250) {
    this.indicatorDesired.set(thread, status);
    if (this.indicatorTimers.has(thread) || this.indicatorBusy.has(thread)) return;
    const timer = setTimeout(() => {
      this.indicatorTimers.delete(thread);
      this.flushIndicator(thread);
    }, delay);
    timer.unref();
    this.indicatorTimers.set(thread, timer);
  }

  async flushIndicator(thread) {
    if (!this.watchers.has(thread)) return;
    const status = this.indicatorDesired.get(thread);
    const iconId = activityIcon(status);
    const entry = this.entries[thread];
    if (iconId === null || entry?.state !== 'open' || (entry.iconId === iconId && !Object.hasOwn(entry, 'indicator'))) return;
    this.indicatorBusy.add(thread);
    try {
      // Old registries stored the unprefixed title and the marker separately.
      const legacyTitle = Object.hasOwn(entry, 'indicator') ? entry.title : undefined;
      await this.serial(async () => {
        if (this.entries[thread] === entry) {
          entry.iconId = null; // Telegram may apply the edit before its response is lost.
          await this.save();
        }
      });
      if (this.entries[thread] === entry && entry.state === 'open' && this.watchers.has(thread) &&
          activityIcon(this.indicatorDesired.get(thread)) === iconId) {
        try {
          await this.api('editForumTopic', { chat_id: this.group, message_thread_id: entry.topicId,
            icon_custom_emoji_id: iconId, ...(legacyTitle ? { name: legacyTitle } : {}) }, { noRetry: true });
        } catch (err) {
          if (!err.definitive || !/(?:\bTOPIC_NOT_MODIFIED\b|topic (?:name|icon) is not modified)/i.test(err.message)) throw err;
        }
        await this.serial(async () => {
          if (this.entries[thread] !== entry || (legacyTitle && entry.title !== legacyTitle)) return;
          if (entry.iconId === null) entry.iconId = iconId;
          delete entry.indicator;
          await this.save();
        });
      }
      this.indicatorBackoff.delete(thread);
    } catch (err) {
      console.error(`Could not update topic activity for ${thread}: ${err.message}`);
      this.indicatorBusy.delete(thread);
      if ((!err.definitive || err.retryAfter) && this.entries[thread]?.state === 'open') {
        const delay = err.retryAfter ? Math.max(1000, err.retryAfter * 1000) :
          Math.min(60000, (this.indicatorBackoff.get(thread) || 2500) * 2);
        this.indicatorBackoff.set(thread, delay);
        this.scheduleIndicator(thread, this.indicatorDesired.get(thread), delay);
      }
      return;
    }
    this.indicatorBusy.delete(thread);
    if (this.watchers.has(thread) && (activityIcon(this.indicatorDesired.get(thread)) !== iconId ||
        entry.iconId !== iconId || Object.hasOwn(entry, 'indicator')))
      this.scheduleIndicator(thread, this.indicatorDesired.get(thread));
  }

  description(thread) {
    const entry = this.entries[thread];
    if (!entry) throw new Error(ui.noLinkedTopic);
    if (entry.state === 'creating') throw new Error(ui.unconfirmedTopic(thread, this.file));
    const watcher = this.watchers.get(thread);
    const activity = watcher?.status ? activityIcon(watcher.status) !== null ? sessionStatus({ status: watcher.status }) : ui.unreliable : ui.stale;
    const state = entry.state === 'open' && !watcher ? 'offline' : entry.state;
    const description = entry.state === 'open' ? `${ui.topicState[state]}; ${activity}` : ui.topicState[state];
    return `${topicLink(this.group, entry.topicId)} (${description})`;
  }

  async ensureWatch(thread) {
    if (this.entries[thread]?.state !== 'open' || this.watchers.has(thread)) return;
    try { await this.watchThread(thread); }
    catch (err) { console.error(`Could not subscribe to Codex session ${thread}: ${err.message}`); }
  }

  async attach(thread, profile) {
    return this.serial(async () => {
      if (!uuid.test(thread)) throw new Error(ui.invalidUuid);
      const entry = this.entries[thread];
      const binding = await this.socketFor(thread, profile);
      if (entry) {
        await this.ensureWatch(thread);
        if (entry.state === 'open' && (isTelegramLinkCommand(entry.title) || entry.title === topicTitle(null, thread))) {
          const result = binding.result || await withCodex(binding.socket, rpc => rpc('thread/read', {threadId: thread, includeTurns: false}));
          const name = topicTitle(result.thread, thread);
          if (name === entry.title) return this.description(thread);
          try {
            await this.api('editForumTopic', {chat_id: this.group, message_thread_id: entry.topicId, name}, {noRetry: true});
          } catch (err) {
            if (!err.definitive || !/(?:\bTOPIC_NOT_MODIFIED\b|topic name is not modified)/i.test(err.message)) throw err;
          }
          entry.title = name;
          await this.save();
        }
        return this.description(thread);
      }
      let metadata;
      try { metadata = await this.watchThread(thread, binding); }
      catch (err) { this.stopWatch(thread); throw err; }
      const title = topicTitle(metadata, thread);
      const iconId = activityIcon(this.watchers.get(thread)?.status);
      this.entries[thread] = { state: 'creating', title, ...(this.profiles ? {profile: binding.alias} : {}) };
      await this.save();
      let topic;
      try { topic = await this.api('createForumTopic', { chat_id: this.group, name: title,
        ...(iconId ? { icon_custom_emoji_id: iconId } : {}) }, { noRetry: true }); }
      catch (err) {
        this.stopWatch(thread);
        if (err.definitive) { delete this.entries[thread]; await this.save(); }
        throw new Error(`${err.message}. ${err.definitive ? ui.permissions : ui.unknownTopic}`);
      }
      if (!topicId(topic?.message_thread_id)) {
        this.stopWatch(thread);
        throw new Error(ui.noTopicId);
      }
      this.entries[thread] = { state: 'open', title, topicId: topic.message_thread_id,
        ...(this.profiles ? {profile: binding.alias} : {}),
        iconId: iconId ?? '' };
      await this.save();
      const watcher = this.watchers.get(thread);
      if (watcher) this.scheduleIndicator(thread, watcher.status);
      else this.scheduleWatch(thread);
      return this.description(thread);
    });
  }

  async action(action, thread, arg, confirm, profile) {
    return this.serial(async () => {
      if (!uuid.test(thread)) throw new Error(ui.invalidUuid);
      if (this.profiles && profile && this.entries[thread] &&
          (this.entries[thread].profile || this.profiles.config.default) !== profile)
        throw new Error('Codex profile differs from topic binding');
      if (action === 'recover') {
        await this.socketFor(thread, profile);
        const id = Number(arg);
        if (!confirm || !topicId(id)) throw new Error(ui.confirmRecovery);
        if (this.entries[thread]?.state !== 'creating') throw new Error(ui.cannotRecover);
        if (Object.values(this.entries).some(e => e.topicId === id)) throw new Error(ui.alreadyLinked);
        this.entries[thread] = { ...this.entries[thread], state: 'open', topicId: id };
        if (this.creation?.thread === thread &&
            (this.creation.profile || this.profiles?.config.default || 'default') ===
            (this.entries[thread].profile || this.profiles?.config.default || 'default')) {
          this.creation = null;
          this.projectOperation = null;
        }
        await this.save();
        await this.ensureWatch(thread);
        return this.description(thread);
      }
      const entry = this.entries[thread];
      if (!entry) return this.description(thread);
      if (entry.state === 'creating') return this.description(thread);
      if (action === 'status') { await this.ensureWatch(thread); return this.description(thread); }
      if (action === 'reopen' && this.profiles) await this.socketFor(thread, profile);
      if (action === 'delete' && !confirm) throw new Error(ui.confirmDeletion);
      const target = action === 'close' ? 'closed' : action === 'reopen' ? 'open' : action === 'delete' ? 'deleted' : null;
      if (!target) throw new Error(ui.actions);
      if (entry.state === target) return this.description(thread);
      if (action === 'close' && entry.state !== 'open' || action === 'reopen' && !['closed', 'closing', 'reopening'].includes(entry.state) || action === 'delete' && entry.state === 'deleting')
        throw new Error(ui.checkState(ui.topicState[entry.state]));
      const previous = entry.state;
      entry.state = { close: 'closing', reopen: 'reopening', delete: 'deleting' }[action];
      await this.save();
      this.stopWatch(thread);
      try {
        await this.api({ close: 'closeForumTopic', reopen: 'reopenForumTopic', delete: 'deleteForumTopic' }[action],
          { chat_id: this.group, message_thread_id: entry.topicId }, { noRetry: true });
      } catch (err) {
        if (err.definitive) { entry.state = previous; await this.save(); if (previous === 'open') await this.ensureWatch(thread); }
        throw new Error(`${err.message}. ${err.definitive ? ui.checkPermissions : ui.unknownOutcome}`);
      }
      if (action !== 'reopen') await this.questions.endThread(thread);
      if (action === 'delete') delete this.entries[thread];
      else entry.state = target;
      await this.save();
      if (action === 'reopen') await this.ensureWatch(thread);
      return action === 'delete' ? ui.deleted : this.description(thread);
    });
  }

  async sendPanel(text, rows, offered) {
    const sent = await this.api('sendMessage', { chat_id: this.group, text,
      reply_markup: { inline_keyboard: rows } });
    if (!Number.isSafeInteger(sent?.message_id)) throw new Error('Telegram did not return the panel message ID');
    this.panels.set(sent.message_id, offered);
    if (this.panels.size > 100) this.panels.delete(this.panels.keys().next().value);
    return sent.message_id;
  }

  sendChoices(text, choices, context) {
    return this.sendPanel(text, choices.map(([label], index) => [{ text: label, callback_data: `panel:${index}` }]),
      choices.map(([, action]) => ({ ...context, ...action })));
  }

  async newSession(profile) {
    if (this.creation) return this.creationNotice();
    const operation = (this.projectOperation ||= { project: null, thread: null, profile });
    const picker = await (this.projectLoading ||= this.buildProjectPicker(operation, profile)
      .finally(() => { this.projectLoading = null; }));
    if (this.creation) return this.creationNotice();
    if (this.projectOperation !== operation) return this.newSession(profile);
    if (!picker) return sendText(this.api, this.group,
      ui.noProjects);
    if (this.profiles?.aliases().length > 1) return this.sendPanel(picker.text, picker.rows, picker.offered);
    await this.pickModel({ operation, picker, profile });
  }

  async pickModel({ operation, picker, cursor, profile }) {
    const alias = profile || this.profiles?.config.default;
    const socket = this.profiles ? await this.profiles.socket(alias) : this.socketPath;
    const { data, nextCursor } = await withCodex(socket, async rpc => {
      if (this.profiles?.config.accounts?.[alias]?.login)
        await this.profiles.verifyAccount(alias, () => rpc('account/read', {refreshToken: false}));
      return rpc('model/list', { limit: 20, includeHidden: false, ...(cursor ? { cursor } : {}) });
    }, true);
    const choices = data.filter(model => !model.hidden).map(model =>
      [model.displayName || model.model, { type: 'model', model }]);
    if (nextCursor) choices.push([ui.next, { type: 'models', cursor: nextCursor }]);
    if (!choices.length) return sendText(this.api, this.group, ui.noModels);
    await this.sendChoices(ui.pickModel, choices, { operation, picker, profile });
  }

  pickEffort({ operation, picker, model, profile }) {
    const efforts = model.supportedReasoningEfforts.map(option => option.reasoningEffort);
    if (!efforts.length) efforts.push(model.defaultReasoningEffort);
    return this.sendChoices(ui.pickEffort(model.displayName || model.model),
      efforts.map(effort => [
        effort === model.defaultReasoningEffort ? ui.defaultEffort(effort) : effort,
        { type: 'effort', effort },
      ]), { operation, picker, model, profile });
  }

  pickSpeed({ operation, picker, model, effort, profile }) {
    const fast = model.serviceTiers?.find(tier => tier.id === 'priority' ||
      tier.id === 'fast' || tier.name?.toLowerCase() === 'fast')?.id ??
      (model.additionalSpeedTiers?.includes('fast') ? 'priority' : null);
    const choices = [[ui.standardSpeed, { type: 'speed', serviceTier: 'default' }]];
    if (fast) choices.push(['Fast', { type: 'speed', serviceTier: fast }]);
    return this.sendChoices(ui.pickSpeed(model.displayName || model.model, effort), choices,
      { operation, picker, profile, settings: { model: model.model, config: { model_reasoning_effort: effort } } });
  }

  async buildProjectPicker(operation, profile) {
    const multi = this.profiles?.aliases().length > 1;
    const aliases = multi ? this.profiles.aliases() : [profile || this.profiles?.config.default];
    const results = multi ? await Promise.allSettled(aliases.map(alias => this.profileSessions(alias))) :
      [{status: 'fulfilled', value: this.profiles ? await this.profileSessions(aliases[0]) :
        await listSessions(this.socketPath)}];
    const roots = multi ? [
      ...Object.keys(this.profiles.config.roots || {}),
      ...Object.values(this.profiles.config.profiles || {}).flatMap(item => item.roots || []),
    ] : [];
    const candidates = [{path: this.defaultProjectDir}, ...roots.map(path => ({path})),
      ...results.flatMap((result, i) => result.status === 'fulfilled' ?
        result.value.map(thread => ({path: thread.cwd, source: aliases[i]})) : [])]
      .filter(item => typeof item.path === 'string' && isAbsolute(item.path));
    const projects = multi ? [] : candidates;
    if (multi) {
      const groups = new Map(aliases.map(alias => [alias, []]));
      for (const item of candidates) {
        try {
          const alias = await this.profiles.forCreationPath(item.path, item.source);
          groups.get(alias)?.push(item);
        } catch { /* An unavailable or reassigned folder cannot be offered. */ }
      }
      while ([...groups.values()].some(group => group.length))
        for (const group of groups.values()) if (group.length) projects.push(group.shift());
    }
    const available = [];
    for (const {path, source} of projects) {
      try {
        if (!(await stat(path)).isDirectory()) continue;
        const alias = multi ? await this.profiles.forCreationPath(path, source) : profile;
        const canonical = await realpath(path);
        if ((!multi || aliases.includes(alias)) && !available.some(item => item.path === canonical && item.profile === alias))
          available.push({path: canonical, profile: alias});
      }
      catch (err) { if (err.code !== 'ENOENT') console.error(`Could not inspect project directory: ${err.message}`); }
      if (available.length === 8) break;
    }
    if (!available.length) return null;
    return {
      text: ui.pickProject + '\n' + available.map(({path, profile: alias}, i) => `${i + 1}. ${multi ? `[${alias}] ` : ''}${path.length > 220 ? `…${path.slice(-219)}` : path}`).join('\n'),
      rows: available.map(({path, profile: alias}, i) => [{ text: `${i + 1}. ${multi ? `[${alias}] ` : ''}${basename(path) || path}`.slice(0, 64), callback_data: `panel:${i}` }]),
      offered: available.map(({path, profile: alias}) => ({ type: 'project', project: path, operation, profile: alias })),
    };
  }

  async creationNotice() {
    const pending = this.creation;
    if (!pending) return sendText(this.api, this.group, ui.noPending);
    if (pending.state === 'starting') return sendText(this.api, this.group,
      ui.unconfirmedStart);
    await this.sendPanel(ui.retryBinding(pending.thread, pending.project),
      [[{ text: ui.retryLink, callback_data: 'panel:0' }]], [{ type: 'retry', id: pending.thread,
        profile: pending.profile || this.profiles?.config.default }]);
  }

  async createSession(project, action) {
    if (this.profiles?.aliases().length > 1 && !action.profile)
      throw new Error('Choose a Codex profile before creating a session');
    const profile = action.profile || this.profiles?.config.default;
    if (this.profiles && this.projectOperation && action.operation !== this.projectOperation &&
        !action.operation?.thread) throw new Error(ui.expiredButton);
    const socket = this.profiles ? await this.profiles.socket(profile) : this.socketPath;
    if (this.profiles) {
      if (await this.profiles.forCreationPath(project, profile) !== profile)
        throw new Error('Codex profile does not own this project');
      const account = this.profiles.config.accounts?.[profile]?.login ?
        await withCodex(socket, rpc => rpc('account/read', {refreshToken: false})) : null;
      await this.profiles.verifyAccount(profile, () => account);
    }
    if (this.profiles?.aliases().length > 1 && action.operation.project && action.operation.project !== project)
      throw new Error(ui.expiredButton);
    if (action.operation.thread && this.entries[action.operation.thread]?.state === 'open')
      return this.sendCreatedLink(action.operation.thread, undefined, profile);
    const reservation = await this.serial(async () => {
      if (action.operation.project) return false;
      if (this.creation) return false;
      const recent = this.profiles ? await this.profileSessions(profile) : await listSessions(socket);
      const configured = [this.defaultProjectDir, ...Object.entries(this.profiles?.config.roots || {})
        .filter(([, alias]) => alias === profile).map(([root]) => root),
        ...(this.profiles?.config.profiles?.[profile]?.roots || [])];
      const known = (await Promise.all([...recent.map(thread => thread.cwd), ...configured]
        .filter(Boolean).map(path => realpath(path).catch(() => null)))).includes(project);
      if (!known) throw new Error(ui.projectRemoved);
      if (!isAbsolute(project) || !(await stat(project)).isDirectory()) throw new Error(ui.projectMissing);
      action.operation.project = project;
      this.creation = { state: 'starting', project, ...(profile ? {profile} : {}) };
      await this.save();
      let dispatched = false;
      try {
        await withCodex(socket, async rpc => {
          if (this.profiles?.config.accounts?.[profile]?.login)
            await this.profiles.verifyAccount(profile, () => rpc('account/read', {refreshToken: false}));
          if (this.profiles && await this.profiles.forCreationPath(project, profile) !== profile)
            throw new Error('Codex profile does not own this project');
          if (!(await stat(project)).isDirectory()) throw new Error(ui.projectMissing);
          dispatched = true;
          const started = await rpc('thread/start', { cwd: project, ephemeral: false, ...action.settings });
          if (!uuid.test(started?.thread?.id)) throw new Error(ui.missingUuid);
          this.creation = { state: 'binding', project, thread: started.thread.id, named: false,
            ...(profile ? {profile} : {}) };
          await this.save();
          action.operation.thread = started.thread.id;
          if (started.thread.cwd !== undefined &&
              (typeof started.thread.cwd !== 'string' || await realpath(started.thread.cwd) !== project ||
                this.profiles && await this.profiles.forCreationPath(started.thread.cwd, profile) !== profile))
            throw new Error('Codex returned a different project folder');
          if (this.entries[started.thread.id] &&
              (this.entries[started.thread.id].profile || this.profiles?.config.default || 'default') !== profile)
            throw new Error(ui.profileConflict);
          await rpc('thread/name/set', { threadId: started.thread.id, name: `Codex · ${basename(project)}` });
          this.creation.named = true;
          await this.save();
        });
      } catch (err) {
        if (!dispatched || this.creation?.state === 'starting' && err.definitive) {
          this.creation = null;
          action.operation.project = null;
          await this.save();
        }
        throw err;
      }
      return true;
    });
    if (!reservation) return action.operation.thread && this.entries[action.operation.thread]?.state === 'open' ?
      this.sendCreatedLink(action.operation.thread, undefined, profile) : this.creationNotice();
    return this.finishCreation();
  }

  async finishCreation() {
    if (this.finishing) return this.finishing;
    this.finishing = this.completeCreation().finally(() => { this.finishing = null; });
    return this.finishing;
  }

  async completeCreation() {
    const pending = this.creation;
    if (!pending || pending.state !== 'binding') return this.creationNotice();
    const alias = pending.profile || this.profiles?.config.default;
    try {
      if (this.entries[pending.thread] &&
          (this.entries[pending.thread].profile || this.profiles?.config.default || 'default') !==
          (alias || 'default')) throw new Error(ui.profileConflict);
      if (this.profiles || !pending.named) {
        await withCodex(this.profiles ? await this.profiles.socket(alias) : this.socketPath, async rpc => {
          if (this.profiles) {
            const read = await this.verifyRpc(pending.thread, alias, rpc);
            if (await realpath(read.thread.cwd) !== await realpath(pending.project))
              throw new Error('Codex session project differs from reservation');
          }
          if (!pending.named) await rpc('thread/name/set', {
            threadId: pending.thread, name: `Codex · ${basename(pending.project)}`,
          });
        });
      }
      if (!pending.named) {
        await this.serial(async () => {
          if (this.creation?.thread === pending.thread) { this.creation.named = true; await this.save(); }
        });
      }
      const result = await this.attach(pending.thread, alias);
      await this.serial(async () => {
        if (this.creation?.thread === pending.thread) { this.creation = null; await this.save(); }
      });
      this.projectOperation = null;
      await this.sendCreatedLink(pending.thread, result, alias);
    } catch (err) {
      console.error(`Could not finish new Codex session ${pending.thread}: ${err.message}`);
      if (err.message === ui.profileConflict) await sendText(this.api, this.group, ui.profileConflict);
      else await this.creationNotice();
    }
  }

  async sendCreatedLink(thread, result, profile) {
    const entry = this.entries[thread];
    if (profile && entry && (entry.profile || this.profiles?.config.default || 'default') !== profile)
      throw new Error(ui.profileConflict);
    if (entry?.state !== 'open') return this.creationNotice();
    if (this.profiles) await this.socketFor(thread, profile);
    result ||= this.description(thread);
    await this.api('sendMessage', { chat_id: this.group, text: ui.sessionLink(result),
      reply_markup: { inline_keyboard: [[{ text: ui.openTopic, url: topicLink(this.group, entry.topicId) }]] } });
  }

  async offerReopen(id, entry, profile) {
    await this.sendPanel(ui.reopenQuestion(entry.title || `Codex ${id.slice(0, 8)}`),
      [[{ text: ui.reopenTopic, callback_data: 'panel:0' }]], [{ type: 'reopen', id, profile }]);
  }

  async panel(filter, page = 0) {
    const offered = [];
    const button = (text, action) => {
      offered.push(action);
      return { text, callback_data: `panel:${offered.length - 1}` };
    };
    const rows = [[button(ui.active, { type: 'list', filter: 'active', page: 0 }),
      button(ui.inactive, { type: 'list', filter: 'inactive', page: 0 }),
      button(ui.all, { type: 'list', filter: 'all', page: 0 })]];
    if (!filter) {
      rows.push([button(ui.newSession, { type: 'new' })]);
      return this.sendPanel(ui.menu, rows, offered);
    }
    const multi = this.profiles?.aliases().length > 1;
    const aliases = multi ? this.profiles.aliases() : [this.profiles?.config.default];
    const results = multi ? await Promise.allSettled(aliases.map(alias => this.profileSessions(alias))) :
      [{status: 'fulfilled', value: this.profiles ? await this.profileSessions(aliases[0]) :
        await listSessions(this.socketPath)}];
    const failed = results.flatMap((result, i) => result.status === 'rejected' ? [aliases[i] || 'default'] : []);
    const sessions = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
      .filter(thread => uuid.test(thread.id) &&
      (filter === 'all' || (filter === 'active' ? thread.status?.type === 'active' :
        ['idle', 'notLoaded'].includes(thread.status?.type))));
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) ||
      String(a.profile || '').localeCompare(String(b.profile || '')) || a.id.localeCompare(b.id));
    const pageCount = Math.max(1, Math.ceil(sessions.length / 5));
    page = Math.max(0, Math.min(page, pageCount - 1));
    for (const thread of sessions.slice(page * 5, page * 5 + 5))
      rows.push([button(`${sessionIcon(thread)} ${multi ? `[${thread.profile}] ` : ''}${sessionLabel(thread)}`,
        { type: 'select', id: thread.id, profile: thread.profile })]);
    const navigation = [];
    if (page) navigation.push(button(ui.previous, { type: 'list', filter, page: page - 1 }));
    if (page + 1 < pageCount) navigation.push(button(ui.next, { type: 'list', filter, page: page + 1 }));
    if (navigation.length) rows.push(navigation);
    rows.push([button(ui.newSession, { type: 'new' })]);
    const header = ui.sessionList(ui[filter], page + 1, pageCount);
    await this.sendPanel(`${header}\n${failed.length ? ui.profileUnavailable(failed) + '\n' : ''}${sessions.length ? ui.pickSession : ui.emptyList}`, rows, offered);
  }

  async handleCallback(callback) {
    const authorized = callback?.from?.id === this.owner && !callback.from.is_bot &&
      callback.message?.chat?.id === this.group && callback.message.chat.type === 'supergroup' &&
      callback.message.chat.is_forum === true && general(callback.message, this.entries);
    const offered = authorized && this.panels.get(callback.message.message_id);
    const index = /^panel:(\d+)$/.exec(callback.data || '');
    const action = index && callback.data === `panel:${Number(index[1])}` && offered?.[Number(index[1])];
    try { await this.api('answerCallbackQuery', {
      callback_query_id: callback.id, ...(action ? {} : { text: ui.expiredButton }),
    }, { noRetry: true }); }
    catch (err) { console.error(`Could not acknowledge panel button: ${err.message}`); }
    if (!action) return;
    try {
      if (action.type === 'list') return await this.panel(action.filter, action.page);
      if (action.type === 'new') return await this.newSession();
      if (action.operation && action.operation !== this.projectOperation && !action.operation.thread)
        throw new Error(ui.expiredButton);
      if (action.type === 'project') {
        if (this.profiles?.aliases().length > 1 && !action.settings) {
          if (action.operation !== this.projectOperation)
            throw new Error(ui.expiredButton);
          return await this.pickModel({operation: action.operation,
            picker: {text: ui.pickProject, rows: [[{text: basename(action.project), callback_data: 'panel:0'}]],
              offered: [action]}, profile: action.profile});
        }
        return await this.createSession(action.project, action);
      }
      if (action.operation?.thread && this.entries[action.operation.thread]?.state === 'open') {
        if (this.profiles?.aliases().length > 1 && action.picker?.offered?.[0]?.project !== action.operation.project)
          throw new Error(ui.expiredButton);
        return await this.sendCreatedLink(action.operation.thread, undefined, action.profile);
      }
      if (action.operation && this.creation) return await this.creationNotice();
      if (action.type === 'models') return await this.pickModel(action);
      if (action.type === 'model') return await this.pickEffort(action);
      if (action.type === 'effort') return await this.pickSpeed(action);
      if (action.type === 'speed') {
        const settings = { ...action.settings, serviceTier: action.serviceTier };
        if (this.profiles?.aliases().length > 1)
          return await this.createSession(action.picker.offered[0].project,
            {...action.picker.offered[0], settings});
        const { text, rows, offered: projects } = action.picker;
        return await this.sendPanel(text, rows, projects.map(project => ({ ...project, settings })));
      }
      if (action.type === 'retry') {
        if (this.creation?.thread === action.id) {
          if ((this.creation.profile || this.profiles?.config.default || 'default') !==
              (action.profile || this.profiles?.config.default || 'default')) throw new Error(ui.expiredButton);
          return await this.finishCreation();
        }
        if (this.entries[action.id]?.state === 'open') return await this.sendCreatedLink(action.id, undefined, action.profile);
        return sendText(this.api, this.group, ui.expiredButton);
      }
      if (this.profiles && action.profile) this.profiles.profile(action.profile);
      const current = this.profiles ? await this.profileSessions(action.profile || this.profiles.config.default, [action.id]) :
        await listSessions(this.socketPath, [action.id]);
      if (!current.some(thread => thread.id === action.id))
        return await sendText(this.api, this.group, ui.sessionRemoved);
      if (this.profiles) await this.socketFor(action.id, action.profile);
      if (action.type === 'select') {
        const entry = this.entries[action.id];
        if (entry?.state === 'closed') {
          await this.offerReopen(action.id, entry, action.profile);
          return;
        }
        if (entry && entry.state !== 'open') return await sendText(this.api, this.group, ui.checkState(ui.topicState[entry.state]));
      }
      const result = action.type === 'reopen' ? await this.action('reopen', action.id, undefined, false, action.profile) :
        await this.attach(action.id, action.profile);
      const entry = this.entries[action.id];
      if (entry?.state === 'closed') {
        await this.offerReopen(action.id, entry, action.profile);
        return;
      }
      await this.api('sendMessage', { chat_id: this.group, text: ui.sessionLink(result),
        ...(entry?.state === 'open' ? { reply_markup: { inline_keyboard: [[{
          text: ui.openTopic, url: topicLink(this.group, entry.topicId),
        }]] } } : {}),
      });
    } catch (err) {
      console.error(`Could not use session panel: ${err.message}`);
      try { await sendText(this.api, this.group,
        [ui.profileConflict, ui.expiredButton].includes(err.message) ? err.message : ui.actionFailed); }
      catch (sendErr) { console.error(`Could not deliver panel error: ${sendErr.message}`); }
    }
  }

  imageThread(message) {
    if (message?.chat?.id !== this.group || message.chat.type !== 'supergroup' || !message.chat.is_forum ||
        message.from?.id !== this.owner || message.from.is_bot || general(message, this.entries)) return;
    const id = message.message_thread_id;
    if (topicId(id)) return Object.keys(this.entries).find(key =>
      this.entries[key].topicId === id && this.entries[key].state === 'open');
  }

  async handle(message) {
    if (message?.data !== undefined && message?.message) return this.handleCallback(message);
    if (message?.chat?.id !== this.group || message.chat.type !== 'supergroup') return;
    const iconId = message.forum_topic_edited?.icon_custom_emoji_id;
    if (typeof iconId === 'string' && message.chat.is_forum && topicId(message.message_thread_id) &&
        Object.values(this.entries).some(entry => entry.topicId === message.message_thread_id))
      console.info(`Topic ${message.message_thread_id} icon_custom_emoji_id=${iconId || '(default)'}`);
    if (message.from?.is_bot && message.from.id === Number(this.tokenId) && message.chat.is_forum &&
        (message.forum_topic_edited?.name || typeof iconId === 'string') && topicId(message.message_thread_id) &&
        Object.values(this.entries).some(entry => entry.topicId === message.message_thread_id)) {
      try {
        await this.api('deleteMessage', { chat_id: this.group, message_id: message.message_id }, { noRetry: true });
      } catch (err) {
        console.error(`Could not delete topic edit notice ${message.message_id}: ${err.message}`);
      }
      return;
    }
    if (message.from?.id !== this.owner || message.from.is_bot) return;
    const text = addressedText(message.text, this.botUsername);
    if (text === null) return;
    const id = message.message_thread_id;
    const reply = async value => {
      try { await sendText(this.api, this.group, value, general(message, this.entries) ? undefined : id); }
      catch (err) { console.error(`Could not deliver a reply to topic ${id || 'General'}: ${err.message}`); }
    };
    if (text === '/whereami') return reply(`TELEGRAM_GROUP_ID=${this.group}${message.chat.is_forum ? !general(message, this.entries) ? ui.topicId(id) : '' : ui.enableTopics}`);
    if (!message.chat.is_forum) return;
    const recover = /^\/recover\s+([0-9a-f-]{36})$/i.exec(text || '');
    if (recover && topicId(id) && !general(message, this.entries)) {
      try {
        const result = await this.action('recover', recover[1], id, true);
        return reply(ui.sessionLinked(result));
      } catch (err) { return reply(err.message); }
    }
    if (general(message, this.entries)) {
      if (!text?.trim() || text.startsWith('/') && !['/start', '/sessions'].includes(text)) return;
      try { await this.panel(); }
      catch (err) {
        console.error(`Could not open session panel: ${err.message}`);
        try { await sendText(this.api, this.group, ui.catalogueFailed); }
        catch (sendErr) { console.error(`Could not deliver panel error: ${sendErr.message}`); }
      }
      return;
    }
    const thread = Object.keys(this.entries).find(key => this.entries[key].topicId === id);
    if (thread && (message.forum_topic_closed || message.forum_topic_reopened || message.forum_topic_edited?.name || typeof iconId === 'string')) {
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
        } else if (message.forum_topic_edited) {
          const name = message.forum_topic_edited.name?.trim();
          if (name) {
            const prefix = entry.indicator && `${entry.indicator} `;
            entry.title = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
          }
          if (typeof iconId === 'string') entry.iconId = iconId;
          await this.save();
          if (this.watchers.get(thread)?.status) this.scheduleIndicator(thread, this.watchers.get(thread).status);
        }
      });
    }
    if (!text?.trim()) return;
    if (!thread || !topicId(id)) return;
    if (await this.questions.answer(message, thread, this.watchers.get(thread)?.steer, reply)) return;
    const command = text.split(/\s+/)[0];
    if (command === '/status') {
      const alias = this.entries[thread].profile || this.profiles?.config.default || 'default';
      try {
        if (this.profiles) await this.socketFor(thread, alias);
        return reply(`Codex ${thread}${this.profiles?.aliases().length > 1 ? ` [${alias}]` : ''}; ${await this.action('status', thread)}`);
      } catch { return reply(ui.topicProfileUnavailable(alias)); }
    }
    if (['/close', '/reopen', '/delete'].includes(command)) {
      try {
        const result = await this.action(command.slice(1), thread, undefined, text === '/delete confirm');
        if (command !== '/close' && command !== '/delete') return reply(result);
        return;
      }
      catch (err) { return reply(err.message); }
    }
    if (command.startsWith('/')) return;
    if (this.entries[thread].state !== 'open') return reply(ui.checkReopen);
    try { await queueTelegramPrompt(this.api, id => this.socketFor(id), this.tokenId, thread, message, text); }
    catch { return reply(ui.queueFailed); }
  }

  async start() {
    await this.load();
    await this.questions.load();
    const ready = Object.entries(this.entries).filter(([, entry]) => entry.state === 'open')
      .map(([thread]) => this.ensureWatch(thread));
    if (!this.profiles) await Promise.allSettled(ready);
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
        const { action, thread, arg, confirm, profile } = request;
        const run = action === 'attach' ? this.attach(thread, profile) : this.action(action, thread, arg, confirm, profile);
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
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const timer of this.indicatorTimers.values()) clearTimeout(timer);
    this.indicatorTimers.clear();
    for (const thread of this.watchers.keys()) this.stopWatch(thread);
    if (this.server) {
      this.server.close();
      await once(this.server, 'close');
      try { await unlink(this.controlPath); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
}

export async function controlRequest(action, thread, arg, confirm, path = controlPath, profile) {
  const socket = createConnection(path);
  await once(socket, 'connect');
  socket.write(JSON.stringify({ action, thread, arg, confirm, profile }) + '\n');
  let text = '';
  for await (const chunk of socket) text += chunk;
  const answer = JSON.parse(text);
  if (answer.error) throw new Error(answer.error);
  return answer.result;
}
