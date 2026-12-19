import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { audioInbox, handleMessage, imageInbox, inbox, listSessions, parseGroupId, privateOwner, privateProfiles, QuestionReplies, queueTelegramPrompt, reactToCodexMessage, sendText, telegram, watch } from './bot.js';
import { collectUpdate, incomingImages } from './incoming.js';
import { GeneratedImages, imageForwarder } from './images.js';
import { ForumBridge, controlRequest, topicLink, topicTitle } from './forum.js';
import { ui } from './messages.js';
import { ProfileRouter } from './profiles.js';

const lightning = '5312016608254762256';
const execAsync = promisify(execFile);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWO8AAAAASUVORK5CYII=';
const orangePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC';

test('the configured installation language selects the panel and private chat copy', async () => {
  const probe = `
    import { ForumBridge } from './forum.js';
    import { handleMessage } from './bot.js';
    const user = { id: 7, language_code: 'de' };
    const api = async (_, body) => {
      console.log(JSON.stringify(body.reply_markup.inline_keyboard.flat().map(button => button.text)));
      return { message_id: 1 };
    };
    const bridge = new ForumBridge({ api, owner: 7, group: -1001234567890, tokenId: '99' });
    await bridge.handle({ chat: { type: 'supergroup', id: bridge.group, is_forum: true }, from: user, text: '/sessions' });
    await handleMessage({ chat: { type: 'private', id: 7 }, from: user, text: '/status' }, 7, 'my-session', null,
      text => console.log(text));
  `;
  const env = {...process.env};
  delete env.TELEGRAM_BOT_LANGUAGE;
  const run = env => execAsync(process.execPath, ['--input-type=module', '-e', probe], {env, cwd: new URL('.', import.meta.url)});
  const english = (await run(env)).stdout.trim().split('\n');
  const russian = (await run({...env, TELEGRAM_BOT_LANGUAGE: 'ru'})).stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(english[0]), ['Active', 'Inactive', 'All', 'New session']);
  assert.deepEqual(JSON.parse(russian[0]), ['Активные', 'Неактивные', 'Все', 'Новая сессия']);
  assert.match(english[1], /Connected to Codex session my-session/);
  assert.match(russian[1], /Подключена сессия Codex my-session/);
  await assert.rejects(run({...env, TELEGRAM_BOT_LANGUAGE: 'xx'}), /Invalid TELEGRAM_BOT_LANGUAGE/);
});

test('only the owner in their private chat can submit a prompt', async () => {
  const queued = [], replies = [];
  const owner = 123;
  const prompt = '--help; echo "$HOME"';
  const message = { from: { id: owner }, chat: { type: 'private', id: owner }, text: prompt };
  const handle = m => handleMessage(m, owner, 'thread', t => queued.push(t), t => replies.push(t), 'OurBot');
  await handle({ ...message, from: { id: 999 } });
  await handle({ ...message, chat: { type: 'group', id: owner } });
  await handle({ ...message, chat: { type: 'private', id: 999 } });
  assert.deepEqual(replies, []);
  await handle({ ...message, chat: { type: 'supergroup', id: -100123, is_forum: true }, text: '/whereami', message_thread_id: 44 });
  assert.equal(replies.pop(), `TELEGRAM_GROUP_ID=-100123${ui.topicId(44)}`);
  await handle({ ...message, chat: { type: 'supergroup', id: -100123 }, text: '/whereami@OurBot' });
  assert.equal(replies.pop(), `TELEGRAM_GROUP_ID=-100123${ui.enableTopics}`);
  await handle({ ...message, chat: { type: 'supergroup', id: -100123 }, text: '/whereami@OtherBot' });
  await handle({ ...message, chat: { type: 'supergroup', id: -100123 }, from: undefined, text: '/whereami@OurBot' });
  await handle({ ...message, text: '/status@OtherBot' });
  assert.deepEqual(replies, []);
  await handle({ ...message, text: '/status@OurBot' });
  assert.equal(replies.pop(), ui.connected('thread'));
  await handle({ ...message, text: '/status' });
  await handle(message);
  assert.deepEqual(queued, [prompt]);
  assert.equal(replies.length, 1);
});

test('subscription forwards visible replies and completed images of the selected thread', {timeout: 5000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-codex-test-'));
  const socket = join(dir, 'daemon.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const threadId = 'selected';
  const requests = [];
  wss.on('connection', ws => {
    const send = msg => ws.send(JSON.stringify(msg));
    ws.on('message', raw => {
      const {method, id, params} = JSON.parse(raw);
      requests.push(method);
      if (method === 'initialize') send({id, result: {}});
      if (method !== 'thread/resume') return;
      send({id, result: {thread: {id: params.threadId}}});
      for (const [thread, type, text, phase] of [
        ['other', 'agentMessage', 'private'],
        [threadId, 'commandExecution', 'shell output'],
        [threadId, 'agentMessage', 'Checking', 'commentary'],
        [threadId, 'agentMessage', 'Done', 'final_answer'],
      ]) send({method: 'item/completed', params: {threadId: thread, item: {type, text, phase}}});
      const image = {type: 'imageGeneration', id: 'pic', status: 'completed', result: png};
      for (const [method, thread, item] of [
        ['item/completed', 'other', image], ['item/started', threadId, image],
        ['item/completed', threadId, {...image, status: 'failed'}],
        ['item/completed', threadId, {...image, moderation: {display: {mode: 'hide'}}}],
        ['item/completed', threadId, image],
      ]) send({method, params: {threadId: thread, turnId: 'turn', item}});
      send({method: 'turn/completed', params: {threadId, turn: {id: 'turn', status: 'completed'}}});
      for (const turnId of ['gallery', 'captioned-gallery']) {
        for (const result of [orangePng, png]) send({method: 'item/completed', params: {threadId, turnId,
          item: {...image, id: result.slice(-16), result}}});
        if (turnId === 'captioned-gallery') send({method: 'item/completed', params: {threadId, turnId,
          item: {type: 'agentMessage', phase: 'final_answer', text: 'Два варианта'}}});
        send({method: 'turn/completed', params: {threadId, turn: {id: turnId, status: 'completed'}}});
      }
      for (const result of many) send({method: 'item/completed', params: {threadId, turnId: 'many',
        item: {...image, result}}});
      send({method: 'item/completed', params: {threadId, turnId: 'many',
        item: {type: 'agentMessage', phase: 'final_answer', text: 'Все варианты'}}});
      ws.close();
    });
  });
  const received = [];
  const many = Array.from({length: 12}, (_, i) =>
    Buffer.concat([Buffer.from(png, 'base64'), Buffer.from([i])]).toString('base64'));
  // Parse the request as Telegram would, including the multipart boundary selected by fetch.
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const form = await new Request(url, init).formData();
    assert.equal(form.get('chat_id'), '7');
    assert.equal(form.has('message_thread_id'), false);
    if (new URL(url).pathname.endsWith('/sendMediaGroup')) {
      const media = JSON.parse(form.get('media'));
      const files = await Promise.all(media.map(async item =>
        Buffer.from(await form.get(item.media.slice('attach://'.length)).arrayBuffer()).toString('base64')));
      received.push({files, caption: media[0].caption});
    } else {
      assert.equal(new URL(url).pathname, '/bottest/sendPhoto');
      const photo = form.get('photo');
      assert.equal(photo.type, 'image/png');
      received.push(Buffer.from(await photo.arrayBuffer()).toString('base64'));
    }
    return Response.json({ok: true, result: {message_id: 1}});
  });
  const images = imageForwarder(telegram('test'), () => ({chat_id: 7}), true);
  await assert.rejects(watch(socket, threadId, () => received.push('ready'), t => received.push(t),
    undefined, undefined, {images}), {message: ui.connectionClosed});
  assert.deepEqual(requests, ['initialize', 'initialized', 'thread/resume']);
  assert.deepEqual(received, ['ready', 'Checking', 'Done', png, {files: [orangePng, png], caption: undefined},
    {files: [orangePng, png], caption: 'Два варианта'},
    {files: many.slice(0, 10), caption: 'Все варианты'}, {files: many.slice(10), caption: undefined}]);
});

test('large inline images survive until the caption arrives and are cleaned up', async t => {
  const generated = new GeneratedImages();
  t.after(() => generated.clear());
  const data = Buffer.alloc(8 * 1024 * 1024);
  Buffer.from(png, 'base64').copy(data);
  await generated.add({result: data.toString('base64')});
  const [{result, savedPath}] = generated.items;
  assert.equal(result, undefined);
  assert.deepEqual(await readFile(savedPath), data);
  await generated.clear();
  await assert.rejects(readFile(savedPath), {code: 'ENOENT'});
});

test('image forwarding respects the project folder, turn, size and chat settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-images-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  const savedPath = join(cwd, 'screen shot.png');
  await writeFile(savedPath, Buffer.from(png, 'base64'));
  const outside = join(dir, 'outside.png');
  await copyFile(savedPath, outside);
  await symlink(outside, join(cwd, 'linked.png'));
  await writeFile(join(cwd, 'bad.png'), 'not an image');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  await writeFile(join(cwd, 'one.gif'), gif);
  const sent = [];
  let target = {chat_id: -123, message_thread_id: 42};
  const api = async (method, body) => sent.push([method, body]);
  assert.equal(imageForwarder(api, () => target, false), undefined);
  const forward = imageForwarder(api, () => target, true);
  const deliver = text => sendText(api, target.chat_id, text, target.message_thread_id);
  const reply = (text, turn = 'turn', generated = []) => forward(text, generated, 'thread', turn, cwd, deliver);
  const image = {type: 'imageGeneration', savedPath};
  await reply('', 'turn', [image]);
  await reply('![screenshot](<screen shot.png>)');
  const example = '[link](one.gif)\n```md\n![sample](one.gif)\n```';
  await reply(example);
  await reply('![one](one.gif)');
  const missing = '![one](../outside.png)\n![two](linked.png)\n![three](bad.png)';
  await reply(missing);
  await reply('![new turn](<screen shot.png>)', 'next');
  target = null;
  await reply('', 'closed', [image]);
  assert.deepEqual(sent.map(([method]) => method), [
    'sendPhoto', 'sendMessage', 'sendDocument', 'sendMessage', 'sendPhoto',
  ]);
  assert.equal(sent[0][1].get('message_thread_id'), '42');
  assert.equal(sent[0][1].get('chat_id'), '-123');
  assert.equal(sent[1][1].text, example);
  assert.deepEqual(Buffer.from(await sent[2][1].get('document').arrayBuffer()), gif);
  assert.deepEqual(sent[3][1], {chat_id: -123, message_thread_id: 42, text: ui.imageUnavailable + '\n' + missing});

  target = {chat_id: 7};
  await truncate(savedPath, 10 * 1024 * 1024 + 1);
  await reply('', 'large', [image]);
  assert.equal(sent.at(-1)[0], 'sendDocument');
  assert.equal(sent.at(-1)[1].get('document').size, 10 * 1024 * 1024 + 1);
  await truncate(savedPath, 50 * 1024 * 1024 + 1);
  await reply('', 'too-large', [image]);
  assert.deepEqual(sent.at(-1), ['sendMessage', {chat_id: 7, text: ui.imageUnavailable}]);
});

test('photo dimensions fall back to a file and an uncertain upload is not repeated', async () => {
  const calls = [];
  let definitive = true;
  const api = async (method, body) => {
    calls.push(method);
    if (method === 'sendPhoto')
      throw Object.assign(new Error(definitive ? 'PHOTO_INVALID_DIMENSIONS' : 'no response'), {definitive});
    if (method === 'sendDocument') {
      assert.equal(body.has('photo'), false);
      assert.equal(body.get('message_thread_id'), '5');
      assert.equal(Buffer.from(await body.get('document').arrayBuffer()).toString('base64'), png);
    }
  };
  const forward = imageForwarder(api, () => ({chat_id: -123, message_thread_id: 5}), true);
  const image = {type: 'imageGeneration', result: png};
  const deliver = text => sendText(api, -123, text, 5);
  await forward('', [image], 'thread', 'first', undefined, deliver);
  definitive = false;
  await forward('', [image], 'thread', 'second', undefined, deliver);
  await forward('', [image], 'thread', 'second', undefined, deliver);
  assert.deepEqual(calls, ['sendPhoto', 'sendDocument', 'sendPhoto', 'sendMessage']);
});

test('text, one photo and albums keep their content in the linked topic', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-album-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await writeFile(join(dir, 'first (1).png'), Buffer.from(png, 'base64'));
  const calls = [];
  const api = async (method, body) => calls.push({method, body});
  const forward = imageForwarder(api, () => ({chat_id: -1001234, message_thread_id: 51}), true);
  const deliver = text => sendText(api, -1001234, text, 51, {markdown: true});
  const reply = (text, turn) => forward(text, [], 'session', turn, dir, deliver);
  const first = '![Первый](<first (1).png>)';
  const second = '![Второй](https://example.org/second.jpg)';
  await reply(first, 'one');
  await reply(`Это ${first} **вариант**.`, 'caption');
  await reply(`${first} ${second}`, 'album');
  await reply(`До: ${first}.\nПосле: ${second}.\n[Конец](https://example.org/end).`, 'mixed');
  assert.deepEqual(calls.map(call => call.method), ['sendPhoto', 'sendPhoto', 'sendMediaGroup', 'sendMediaGroup']);
  assert.equal(calls[0].body.get('caption'), 'Первый');
  assert.equal(calls[1].body.get('caption'), 'Это Первый вариант.');
  assert.deepEqual(JSON.parse(calls[1].body.get('caption_entities')), [{type: 'bold', offset: 11, length: 7}]);
  const bare = JSON.parse(calls[2].body.get('media'));
  assert.deepEqual(bare, [{type: 'photo', media: 'attach://image0', caption: 'Первый'},
    {type: 'photo', media: 'https://example.org/second.jpg', caption: 'Второй'}]);
  const mixed = JSON.parse(calls[3].body.get('media'));
  assert.equal(mixed[0].caption, 'До: Первый.\nПосле: Второй.\nКонец.');
  assert.deepEqual(mixed[0].caption_entities, [{type: 'text_link', offset: 27, length: 5, url: 'https://example.org/end'}]);
  assert.equal(mixed[1].caption, undefined);
  for (const {body} of calls) {
    assert.equal(body.get('chat_id'), '-1001234');
    assert.equal(body.get('message_thread_id'), '51');
  }
  assert.equal(Buffer.from(await calls[3].body.get('image0').arrayBuffer()).toString('base64'), png);
  calls.length = 0;
  const long = '🍊'.repeat(2400);
  const links = Array.from({length: 12}, (_, i) => `![](https://example.org/${i}.jpg)`);
  await reply(long + '\n' + links.join(' '), 'long');
  assert.deepEqual(calls.map(call => call.method), ['sendMessage', 'sendMessage', 'sendMediaGroup', 'sendMediaGroup']);
  assert.equal(calls.slice(0, 2).map(call => call.body.text).join(''), long);
  const albums = calls.slice(2).map(call => JSON.parse(call.body.get('media')));
  assert.deepEqual(albums.map(album => album.length), [10, 2]);
  assert.deepEqual(albums.flat().map(item => item.media), links.map(link => link.slice(4, -1)));
});

test('an ambiguous album upload preserves its caption and never retries its pictures', async () => {
  const methods = [], messages = [];
  const api = async method => {
    methods.push(method);
    throw new Error('No response');
  };
  const forward = imageForwarder(api, () => ({chat_id: 123}), true);
  const pics = '![](https://example.org/1.jpg) ![](https://example.org/2.jpg)';
  const deliver = text => messages.push(text);
  await forward('Caption\n' + pics, [], 't', 'turn', undefined, deliver);
  await forward(pics, [], 't', 'turn', undefined, deliver);
  assert.deepEqual(methods, ['sendMediaGroup']);
  assert.deepEqual(messages, ['Caption\n' + ui.imageUnavailable]);
});

test('live async question replies steer the exact turn and item without entering the queue', {timeout: 5000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-question-test-'));
  const socket = join(dir, 'daemon.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    for (const client of wss.clients) client.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const thread = '00000000-0000-4000-a000-000000000001';
  const turn = 'turn-one';
  const sent = [], steers = [], queued = [], replies = [], reactions = [];
  const api = async (method, body) => {
    if (method === 'setMessageReaction') {
      reactions.push(body);
      return true;
    }
    assert.equal(method, 'sendMessage');
    const result = {message_id: 100 + sent.length};
    sent.push({...body, ...result});
    return result;
  };
  const questions = new QuestionReplies(api, join(dir, 'questions.json'), 'bot-1');
  await questions.load();
  let daemon;
  wss.on('connection', ws => {
    daemon = ws;
    ws.on('message', raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'initialize') ws.send(JSON.stringify({id, result: {}}));
      if (method === 'thread/resume') ws.send(JSON.stringify({id, result: {thread: {id: params.threadId}}}));
      if (method === 'turn/steer') {
        steers.push(params);
        ws.send(JSON.stringify({id, result: {turnId: turn}}));
        ws.send(JSON.stringify({method: 'item/started', params: {threadId: thread, turnId: turn,
          item: {type: 'userMessage', clientId: params.clientUserMessageId}}}));
      }
    });
  });
  let steer;
  const ready = new Promise(resolve => {
    const session = watch(socket, thread, (_id, _metadata, submit) => { steer = submit; resolve(); },
      () => {}, undefined, abort.signal, {
        questions: (id, turnId, item) => questions.publish(id, turnId, item, 7, 22),
        turnEnded: (id, turnId) => questions.endTurn(id, turnId),
        userMessage: clientId => reactToCodexMessage(api, 'bot-1', 7, clientId),
      });
    session.catch(() => {});
  });
  await ready;
  daemon.send(JSON.stringify({method: 'item/completed', params: {threadId: thread, turnId: turn,
    item: {type: 'agentMessage', id: 'same-name', text: 'Choose', delivery: 'async',
      questions: [{title: 'Same?', options: ['Yes', 'No']}, {title: 'Same?', options: ['A', 'B']}]}}}));
  for (let n = 0; sent.length !== 2 && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /1\. Yes/);
  assert.match(sent[1].text, /2\. B/);
  questions.items[1].createdAt = Date.now() - 31000;
  await questions.save(); // An expanded desktop card may still be live after 30 seconds.
  const base = {chat: {type: 'private', id: 7}, from: {id: 7}, message_thread_id: 22};
  const handle = message => handleMessage(message, 7, thread, text => queued.push(text),
    text => replies.push(text), 'OurBot', questions, steer);
  const second = {...base, message_id: 501, text: 'B', reply_to_message: {message_id: 101}};
  await handle({...second, from: {id: 8}});
  await handle({...second, chat: {type: 'private', id: 8}});
  await handle({...second, message_thread_id: 23});
  assert.equal(steers.length, 0);
  await handle(second);
  assert.equal(steers.length, 1);
  assert.deepEqual(reactions, [{chat_id: 7, message_id: 501, reaction: [{type: 'emoji', emoji: '👨‍💻'}]}]);
  assert.deepEqual(replies, []);
  assert.equal(steers[0].expectedTurnId, turn);
  assert.equal(steers[0].threadId, thread);
  assert.deepEqual(JSON.parse(steers[0].input[0].text.split('\n')[1]), [{
    questionItemId: JSON.stringify(['request_user_input_async', 'same-name', 1]), question: 'Same?', answer: 'B',
  }]);
  assert.equal(queued.length, 1); // The wrong-topic message is an ordinary prompt.
  assert.equal(queued[0], 'B');
  await handle(second);
  assert.equal(replies.at(-1), ui.questionClosed);
  assert.equal(steers.length, 1);
  await handle({...base, message_id: 502, text: 'A', reply_to_message: {message_id: 100}});
  assert.deepEqual(reactions.map(reaction => reaction.message_id), [501, 502]);
  assert.deepEqual(JSON.parse(steers[1].input[0].text.split('\n')[1]), [{
    questionItemId: JSON.stringify(['request_user_input_async', 'same-name', 0]), question: 'Same?', answer: 'A',
  }]);
  await handle({...base, text: 'regular text'});
  assert.deepEqual(queued, ['B', 'regular text']);
  daemon.send(JSON.stringify({method: 'turn/completed', params: {threadId: thread, turn: {id: turn, status: 'completed'}}}));
  for (let n = 0; questions.items[0].state !== 'stale' && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 5));
  const restored = new QuestionReplies(api, join(dir, 'questions.json'), 'bot-1');
  await restored.load();
  assert.equal(restored.items.length, 2);
  await restored.answer(second, thread, steer, text => replies.push(text));
  assert.equal(replies.at(-1), ui.questionClosed);
  assert.equal(steers.length, 2);
});

test('forum question replies stay in their bound topic and survive a bot restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-question-forum-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const group = -1001234567890, owner = 7;
  const sent = [], steers = [];
  const reactions = [];
  const api = async (method, body) => {
    if (method === 'setMessageReaction') {
      reactions.push(body);
      return true;
    }
    const result = {message_id: 200 + sent.length};
    sent.push({...body, ...result});
    return result;
  };
  const options = {api, owner, group, tokenId: '99', socketPath: 'unused', dir, botUsername: 'OurBot'};
  let bridge = new ForumBridge(options);
  await bridge.questions.load();
  const first = '00000000-0000-4000-a000-000000000001';
  const second = '00000000-0000-4000-a000-000000000002';
  bridge.entries = {[first]: {state: 'open', topicId: 101}, [second]: {state: 'open', topicId: 102}};
  await bridge.questions.publish(first, 'turn-1', {id: 'item-1', questions: [{title: 'First?'}]}, group, 101);
  await bridge.questions.publish(second, 'turn-2', {id: 'item-2', questions: [{title: 'Second?'}]}, group, 102);
  assert.deepEqual(sent.map(m => m.message_thread_id), [101, 102]);
  bridge = new ForumBridge(options);
  await bridge.questions.load();
  bridge.entries = {[first]: {state: 'open', topicId: 101}, [second]: {state: 'open', topicId: 102}};
  bridge.watchers.set(first, {steer: async (...args) => { steers.push(args); return {turnId: args[1]}; }});
  bridge.watchers.set(second, {steer: async (...args) => { steers.push(args); return {turnId: args[1]}; }});
  const message = {chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: owner}, is_topic_message: true,
    message_thread_id: 102, message_id: 503, text: 'Second answer', reply_to_message: {message_id: 201}};
  await bridge.handle({...message, from: {id: 8}});
  await bridge.handle({...message, chat: {id: group + 1, type: 'supergroup', is_forum: true}});
  await bridge.handle({...message, message_thread_id: 999});
  assert.equal(steers.length, 0);
  await bridge.handle(message);
  assert.equal(steers.length, 1);
  assert.deepEqual(reactions, []);
  assert.equal(sent.length, 2);
  assert.deepEqual(steers[0].slice(0, 2), [second, 'turn-2']);
  assert.deepEqual(JSON.parse(steers[0][2].split('\n')[1]), [{
    questionItemId: JSON.stringify(['request_user_input_async', 'item-2', 0]),
    question: 'Second?', answer: 'Second answer',
  }]);
  await bridge.handle(message);
  assert.equal(steers.length, 1);
  assert.equal(sent.at(-1).text, ui.questionClosed);
  await bridge.questions.endTurn(first, 'turn-1');
  await bridge.handle({...message, message_thread_id: 101, reply_to_message: {message_id: 200}});
  assert.equal(steers.length, 1);
  assert.equal(sent.at(-1).text, ui.questionClosed);
});

test('uncertain steer result never falls back to the ordinary queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-question-uncertain-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const questions = new QuestionReplies(async () => ({message_id: 501}), join(dir, 'questions.json'), 'bot');
  await questions.publish('thread', 'turn', {id: 'item', questions: [{title: 'Continue?'}]}, 7);
  const queued = [], replies = [];
  const message = {chat: {id: 7, type: 'private'}, from: {id: 7}, text: 'Yes', reply_to_message: {message_id: 501}};
  let rejectSteer, calls = 0;
  const pending = new Promise((_, reject) => { rejectSteer = reject; });
  const handle = () => handleMessage(message, 7, 'thread', text => queued.push(text),
    text => replies.push(text), 'OurBot', questions, () => { calls++; return pending; });
  const first = handle(), second = handle();
  for (let n = 0; calls === 0 && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(calls, 1);
  rejectSteer(new Error('timeout'));
  await Promise.all([first, second]);
  await handle();
  assert.deepEqual(queued, []);
  assert.ok(replies.includes(ui.answerUnconfirmed('timeout')));
  assert.equal(replies.filter(text => text === ui.questionClosed).length, 2);
});

test('Telegram chunks preserve emoji at a message boundary', async () => {
  const chunks = [];
  const text = '\u0430'.repeat(3999) + '🙂\u0445';
  await sendText((method, body) => chunks.push(body.text), 123, text);
  assert.deepEqual(chunks.map(s => s.length), [3999, 3]);
  assert.equal(chunks.join(''), text);
});

test('Codex replies send clickable Markdown links and formatting with UTF-16 offsets', async () => {
  const calls = [];
  const api = async (method, body) => { assert.equal(method, 'sendMessage'); calls.push(body); };
  const source = '👨‍💻 **73 реакции**. [Правила `setMessageReaction`](https://core.telegram.org/bots/api#setmessagereaction)\n\n'
    + '`код <&>` и [файл](/tmp/file.js:5).';
  await sendText(api, 123, source, 51, {markdown: true});
  const [{text, entities, message_thread_id}] = calls;
  assert.equal(message_thread_id, 51);
  assert.equal(text, '👨‍💻 73 реакции. Правила setMessageReaction\n\nкод <&> и файл (/tmp/file.js:5).');
  assert.deepEqual(entities.map(({type, offset, length, url}) => [type, text.slice(offset, offset + length), url]), [
    ['bold', '73 реакции', undefined],
    ['text_link', 'Правила setMessageReaction', 'https://core.telegram.org/bots/api#setmessagereaction'],
    ['code', 'код <&>', undefined],
  ]);

  calls.length = 0;
  const bold = 'а'.repeat(3999) + '🙂х';
  await sendText(api, 123, `**${bold}**`, undefined, {markdown: true});
  assert.equal(calls.map(call => call.text).join(''), bold);
  assert.deepEqual(calls.map(call => call.entities), [
    [{type: 'bold', offset: 0, length: 3999}], [{type: 'bold', offset: 0, length: 3}],
  ]);
});

test('forum title falls back for a Telegram link command and keeps substantive names', () => {
  const id = '00000000-0000-4000-a000-000000000001';
  assert.equal(topicTitle({preview: 'private first message'}, id), 'Codex 00000000');
  for (const name of ['Подключи чат к Telegram', 'Подключи этот чат к Телеграму!', 'Attach the current Codex session to Telegram'])
    assert.equal(topicTitle({name}, id), 'Codex 00000000');
  assert.equal(topicTitle({name: 'Реакции и форматирование в Telegram-боте'}, id), 'Реакции и форматирование в Telegram-боте');
});

test('forum IDs use Telegram numeric conversion across supergroup range', () => {
  for (const [group, linkId] of [
    [-1000123456789, 123456789],
    [-1001234567890, 1234567890],
    [-1012345678901, 12345678901],
    [-1997852516352, 997852516352],
  ]) {
    assert.equal(parseGroupId(String(group)), group);
    assert.equal(topicLink(group, 42), `https://t.me/c/${linkId}/42`);
  }
  assert.equal(parseGroupId('-1000000000001'), -1000000000001);
  assert.throws(() => parseGroupId('-1000000000000'), /TELEGRAM_GROUP_ID/);
  assert.throws(() => parseGroupId('-1997852516353'), /TELEGRAM_GROUP_ID/);
});

test('ordinary Telegram follow-ups steer a live turn and recover only confirmed completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-steer-'));
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const thread = '00000000-0000-4000-a000-000000000001';
  const requests = [];
  let mode = 'active', turn = 'turn-1';
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    if (id === undefined) return;
    requests.push({method, params});
    if (method === 'turn/steer' && mode === 'ended') {
      turn = null;
      ws.send(JSON.stringify({id, error: {message: 'turn ended'}}));
      return;
    }
    if (method === 'turn/steer' && mode === 'new-turn') {
      turn = 'turn-2'; mode = 'active';
      ws.send(JSON.stringify({id, error: {message: 'turn changed'}}));
      return;
    }
    if (method === 'turn/steer' && mode === 'rejected') {
      ws.send(JSON.stringify({id, error: {message: 'turn is not steerable'}}));
      return;
    }
    if (method === 'turn/steer' && mode === 'uncertain') {
      ws.close();
      return;
    }
    if (method === 'turn/steer' && mode === 'malformed') {
      ws.send(JSON.stringify({id, result: {turnId: 'wrong-turn'}}));
      return;
    }
    const result = method === 'thread/turns/list' ? {data: turn ? [{id: turn, status: 'inProgress'}] : []} :
      method === 'turn/steer' ? {turnId: turn} : method === 'thread/queue/add' ?
        {queuedSubmission: {id: 'queued', clientUserMessageId: params.clientUserMessageId}} :
        method === 'thread/resume' ? {thread: {id: thread}} : {};
    ws.send(JSON.stringify({id, result}));
  }));
  const reactions = [];
  const api = async (method, body) => { if (method === 'setMessageReaction') reactions.push(body); };
  const send = message_id => queueTelegramPrompt(api, socket, '99', thread,
    {chat: {id: 7}, message_id}, `follow-up ${message_id}`);
  await send(1);
  assert.equal(requests.filter(x => x.method === 'turn/steer').length, 1);
  assert.equal(requests.some(x => x.method === 'thread/queue/add'), false);
  assert.deepEqual(requests.find(x => x.method === 'turn/steer').params,
    {threadId: thread, expectedTurnId: 'turn-1', input: [{type: 'text', text: 'follow-up 1'}],
      clientUserMessageId: 'telegram-message:99:7:1'});
  mode = 'ended';
  await send(2);
  assert.equal(requests.filter(x => x.method === 'thread/queue/add').length, 1);
  turn = 'turn-1'; mode = 'new-turn';
  await send(3);
  assert.equal(requests.filter(x => x.method === 'turn/steer').at(-1).params.expectedTurnId, 'turn-2');
  mode = 'rejected';
  await assert.rejects(send(4), /not steerable/);
  mode = 'malformed';
  await assert.rejects(send(5), /did not confirm the Telegram steer/);
  mode = 'uncertain';
  await assert.rejects(send(6));
  assert.equal(requests.filter(x => x.method === 'thread/queue/add').length, 1);
  assert.deepEqual(reactions.map(x => x.message_id), [1, 2, 3]);
});

test('Telegram queues text, audio paths and transcripts with distinct reactions', {timeout: 10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-queue-test-'));
  const path = join(dir, 'daemon.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(path);
  await once(server, 'listening');
  const thread = '00000000-0000-4000-a000-000000000001';
  const text = '--help; echo "$HOME"\ncheck';
  const inputs = [];
  const textReactions = [];
  let releaseQueuedReaction, delayedClientId;
  const reactToText = async (method, body) => {
    assert.equal(method, 'setMessageReaction');
    const emoji = body.reaction[0].emoji;
    if (body.message_id === 3 && emoji === '✍')
      await new Promise(resolve => { releaseQueuedReaction = resolve; });
    textReactions.push([body.message_id, emoji]);
  };
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    if (id === undefined) return;
    let result;
    if (method === 'initialize') result = {codexHome: dir, platformFamily: 'unix', platformOs: 'linux', userAgent: 'test'};
    if (method === 'thread/resume') {
      if (delayedClientId) {
        reactToCodexMessage(reactToText, '99', 7, delayedClientId);
        releaseQueuedReaction();
        delayedClientId = undefined;
      }
      result = {thread: {id: params.threadId}};
    }
    if (method === 'thread/turns/list') result = {data: []};
    if (method === 'thread/queue/add') {
      inputs.push([params.threadId, params.input[0].text]);
      if (params.input[0].text === 'Fast start')
        reactToCodexMessage(reactToText, '99', 7, params.clientUserMessageId);
      if (params.input[0].text === 'Delayed reaction') delayedClientId = params.clientUserMessageId;
      result = {queuedSubmission: {...params, id: 'test-submission'}};
    }
    ws.send(JSON.stringify(result ? {id, result} : {id, error: {code: -32601, message: method}}));
  }));
  const textMessage = {chat: {id: 7}, message_id: 1};
  await queueTelegramPrompt(reactToText, path, '99', thread, textMessage, text);
  assert.deepEqual(inputs, [[thread, text]]);
  await queueTelegramPrompt(reactToText, path, '99', thread, {...textMessage, message_id: 2}, 'Fast start');
  await queueTelegramPrompt(reactToText, path, '99', thread, {...textMessage, message_id: 3}, 'Delayed reaction');
  assert.deepEqual(textReactions, [[1, '✍'], [2, '👨‍💻'], [3, '✍'], [3, '👨‍💻']]);
  inputs.length = 1;

  const group = -1001234567890;
  const chat = {id: group, type: 'supergroup', is_forum: true};
  const voice = {chat, from: {id: 7}, message_thread_id: 2, is_topic_message: true,
    message_id: 11, voice: {file_id: 'voice'}, caption: '/close'};
  const audio = {...voice, message_id: 12, voice: undefined, audio: {file_id: 'audio'}, media_group_id: 'group'};
  const fetched = [], transcribed = [], reactions = [], replies = [], answers = [];
  const updates = [voice, audio, {...voice, message_id: 13, from: {id: 8}},
    {...voice, message_id: 14, message_thread_id: 3},
    {...voice, message_id: 15, voice: {file_id: 'large', file_size: 21 * 1024 * 1024}},
    {...voice, message_id: 16, reply_to_message: {message_id: 20}},
    {...voice, message_id: 17, voice: {file_id: 'unavailable', file_size: 274 * 1024}}]
    .map((message, index) => ({update_id: index + 1, message}));
  const api = async (method, body) => {
    if (method === 'getUpdates') {
      if (updates.length) return updates.splice(0);
      throw new Error('stop polling');
    }
    if (method === 'getFile') {
      fetched.push(body.file_id);
      if (body.file_id === 'unavailable') return {file_path: 'voice/unavailable.oga'};
      return {file_path: body.file_id === 'voice' ? 'voice/file.oga' : 'music/file.mp3'};
    }
    if (method === 'setMessageReaction') { reactions.push([body.message_id, body.reaction[0]?.emoji]); return true; }
    if (method === 'sendMessage') { replies.push([body.message_thread_id, body.text]); return true; }
    assert.fail(method);
  };
  api.download = async path => {
    if (path === 'voice/unavailable.oga') throw new Error('Download failed');
    return Buffer.from(path);
  };
  const directory = pathToFileURL(dir + '/');
  const bridge = new ForumBridge({api, owner: 7, group, tokenId: '99', dir});
  bridge.entries = {[thread]: {state: 'open', topicId: 2}, closed: {state: 'closed', topicId: 3}};
  const route = message => bridge.imageThread(message);
  const receive = audioInbox({api, socketPath: path, tokenId: '99', route, directory,
    questions: {answer: (message, target) => answers.push([message.reply_to_message.message_id, target, message.text])},
    steer: () => undefined, handle: () => assert.fail('Audio went to the ordinary Telegram handler'),
    transcribe: async (bytes, extension) => {
      assert.equal(reactions.at(-1)[1], '💅');
      transcribed.push(extension);
      if (extension === '.mp3') throw new Error('dictation unavailable');
      assert.equal(bytes.toString(), 'voice/file.oga');
      return 'Расшифровка';
    }});
  const images = {route, deliver: () => assert.fail('Audio went to the image album handler')};
  await assert.rejects(inbox(api, '99', receive, directory, true, images), /stop polling/);
  assert.deepEqual(fetched, ['voice', 'audio', 'voice', 'unavailable']);
  assert.deepEqual(transcribed, ['.oga', '.mp3', '.oga']);
  assert.deepEqual(answers, [[20, thread, 'Расшифровка']]);
  assert.deepEqual(reactions, [[11, '💅'], [11, undefined], [11, '✍'],
    [12, '💅'], [12, undefined], [12, '✍'], [16, '💅'], [16, undefined]]);
  assert.deepEqual(replies, [[2, ui.audioTranscriptionFailed], [2, ui.audioTooLarge], [2, ui.audioInputFailed]]);
  assert.equal(inputs.length, 3);
  for (const [index, suffix, original] of [[1, '.oga', 'voice/file.oga'], [2, '.mp3', 'music/file.mp3']]) {
    assert.equal(inputs[index][0], thread);
    const match = /^Telegram audio saved at (".*")\.\n\n\/close(\n\nTelegram audio transcription\nРасшифровка)?$/.exec(inputs[index][1]);
    assert.ok(match);
    assert.equal(Boolean(match[2]), index === 1);
    const saved = JSON.parse(match[1]);
    assert.ok(saved.endsWith('/audio' + suffix));
    assert.equal(await readFile(saved, 'utf8'), original);
    assert.equal((await stat(saved)).mode & 0o777, 0o600);
  }
});

test('the WSL helper switches a live subscription and the old thread stops forwarding', {timeout: 6000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-switch-'));
  const socket = join(dir, 'app.sock');
  const target = join(dir, '.bridge-thread');
  const helper = join(dir, 'use-this-session');
  await copyFile(new URL('./use-this-session', import.meta.url), helper);
  const server = createServer();
  const wss = new WebSocketServer({server});
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const first = '00000000-0000-4000-a000-000000000001';
  const second = '00000000-0000-4000-a000-000000000002';
  const released = [], received = [];
  wss.on('connection', ws => ws.on('message', raw => {
    const {method, id, params} = JSON.parse(raw);
    const send = msg => ws.send(JSON.stringify(msg));
    if (method === 'initialize') send({id, result: {}});
    if (method === 'thread/resume') send({id, result: {thread: {id: params.threadId}}});
    if (method === 'thread/unsubscribe') {
      released.push(params.threadId);
      send({id, result: {}});
      for (const threadId of [first, second])
        send({method: 'item/completed', params: {threadId, item: {type: 'agentMessage', text: threadId}}});
      ws.close();
    }
  }));
  const selected = [];
  function ready(id) {
    selected.push(id);
    if (id === first) execFileSync(helper, {env: {...process.env, CODEX_THREAD_ID: second}});
  }
  assert.throws(() => execFileSync(helper, {env: {...process.env, CODEX_THREAD_ID: ''}, stdio: 'pipe'}));
  await assert.rejects(watch(socket, first, ready, text => received.push(text), target), {message: ui.connectionClosed});
  assert.deepEqual(selected, [first, second]);
  assert.deepEqual(released, [first]);
  assert.deepEqual(received, [second]);
  assert.equal((await readFile(target, 'utf8')).trim(), second);
});

test('forum control keeps two sessions isolated through concurrent attach, restart and topic lifecycle', {timeout: 10000}, async t => {
  const previousSetting = process.env.TELEGRAM_FORWARD_IMAGES;
  process.env.TELEGRAM_FORWARD_IMAGES = 'true';
  t.after(() => {
    if (previousSetting === undefined) delete process.env.TELEGRAM_FORWARD_IMAGES;
    else process.env.TELEGRAM_FORWARD_IMAGES = previousSetting;
  });
  const dir = await mkdtemp(join(tmpdir(), 'tg-forum-'));
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  const first = '00000000-0000-4000-a000-000000000001';
  const second = '00000000-0000-4000-a000-000000000002';
  const group = -1001234567890;
  const requests = [], sent = [], calls = [];
  let bridge, failResume = false, failTopic101 = false;
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    if (method === 'initialized') return;
    let result;
    if (method === 'initialize') result = {codexHome: dir, platformFamily: 'unix', platformOs: 'linux', userAgent: 'test'};
    if (method === 'thread/resume') {
      if (failResume && params.threadId === first) {
        ws.send(JSON.stringify({id, error: {message: 'session unavailable'}}));
        return;
      }
      result = {thread: {id: params.threadId, name: `Session ${params.threadId.slice(-1)}`,
        status: {type: params.threadId === first ? 'active' : 'idle'}}};
    }
    if (method === 'thread/read') result = {thread: {name: `Session ${params.threadId.slice(-1)}`, status: {type: 'idle'}}};
    if (method === 'thread/turns/list') result = {data: []};
    if (method === 'thread/queue/add') {
      requests.push([params.threadId, params.input[0].text]);
      result = {queuedSubmission: {...params, id: 'queued'}};
    }
    ws.send(JSON.stringify(result ? {id, result} : {id, error: {message: method}}));
  }));
  const reactions = [], photoTopics = [], titleEdits = [];
  const api = async (method, body) => {
    calls.push(method);
    if (method === 'editForumTopic' && body.name) titleEdits.push(body);
    if (method === 'sendPhoto') photoTopics.push(body.get('message_thread_id'));
    if (method === 'setMessageReaction') {
      reactions.push(body);
      if (body.message_id === 502) throw new Error('reaction unavailable');
    }
    if (method === 'createForumTopic') {
      assert.equal(body.icon_custom_emoji_id, body.name === 'Session 1' ? lightning : undefined);
      await new Promise(resolve => setTimeout(resolve, 30));
      return {message_thread_id: body.name === 'Session 1' ? 101 : 102};
    }
    if (method === 'sendMessage' && failTopic101 && body.message_thread_id === 101) throw new Error('topic missing');
    if (method === 'sendMessage') sent.push(body);
    return true;
  };
  const options = {api, owner: 7, group, tokenId: '99', socketPath: socket, dir, botUsername: 'OurBot'};
  bridge = new ForumBridge(options);
  await bridge.start();
  const [a, b, again] = await Promise.all([
    controlRequest('attach', first, undefined, false, bridge.controlPath),
    controlRequest('attach', second, undefined, false, bridge.controlPath),
    controlRequest('attach', first, undefined, false, bridge.controlPath),
  ]);
  assert.match(a, /t\.me\/c\/1234567890\/101/);
  assert.match(b, /t\.me\/c\/1234567890\/102/);
  assert.equal(a, again);
  assert.equal(calls.filter(x => x === 'createForumTopic').length, 2);
  assert.equal(bridge.entries[first].title, 'Session 1');
  bridge.entries[first].title = 'Подключи чат к Telegram';
  assert.equal(await controlRequest('attach', first, undefined, false, bridge.controlPath), a);
  assert.equal(bridge.entries[first].title, 'Session 1');
  assert.deepEqual(titleEdits, [{chat_id: group, message_thread_id: 101, name: 'Session 1'}]);
  for (const name of ['use-this-session', 'bot.js', 'forum.js', 'images.js', 'incoming.js', 'markdown.js', 'messages.js', 'profiles.js', 'package.json'])
    await copyFile(new URL(`./${name}`, import.meta.url), join(dir, name));
  await symlink(new URL('./node_modules', import.meta.url).pathname, join(dir, 'node_modules'), 'dir');
  const helperEnv = {...process.env, TELEGRAM_GROUP_ID: String(group), CODEX_THREAD_ID: first};
  const helper = await execAsync(join(dir, 'use-this-session'), [], {env: helperEnv});
  assert.match(helper.stdout, /t\.me\/c\/1234567890\/101/);
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 101, message_id: 501, text: 'first'});
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 102, message_id: 502, text: 'second'});
  await bridge.handle({chat: {id: group + 1, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 101, text: 'other group'});
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 8}, message_thread_id: 101, text: 'other sender'});
  await bridge.handle({chat: {id: 7, type: 'private'}, from: {id: 7}, text: 'private route'});
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 999, text: 'other topic'});
  assert.deepEqual(requests, [[first, 'first'], [second, 'second']]);
  assert.deepEqual(reactions, [501, 502].map(message_id => ({
    chat_id: group, message_id, reaction: [{ type: 'emoji', emoji: '✍' }],
  })));
  assert.deepEqual(sent, []);
  await bridge.handle({chat: {id: group, type: 'supergroup'}, from: {id: 7}, text: '/whereami@OurBot'});
  assert.equal(sent.pop().text, `TELEGRAM_GROUP_ID=${group}${ui.enableTopics}`);
  await bridge.handle({chat: {id: group, type: 'supergroup'}, from: {id: 7}, text: '/whereami@OtherBot'});
  assert.equal(sent.length, 0);
  await bridge.close();
  failResume = true;
  bridge = new ForumBridge(options);
  await bridge.start();
  assert.ok((bridge.description(first)).includes(ui.topicState.offline));
  assert.ok((bridge.description(second)).includes(ui.topicState.open));
  failResume = false;
  assert.equal(await controlRequest('attach', first, undefined, false, bridge.controlPath), a);
  assert.equal(calls.filter(x => x === 'createForumTopic').length, 2);
  failTopic101 = true;
  for (const ws of wss.clients) for (const threadId of [first, second])
    ws.send(JSON.stringify({method: 'item/completed', params: {threadId, item: {type: 'agentMessage', text: `new ${threadId}`}}}));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok((bridge.description(first)).includes(ui.topicState.offline));
  assert.ok(sent.some(x => x.text === `new ${second}` && x.message_thread_id === 102));
  failTopic101 = false;
  assert.ok((await bridge.action('status', first)).includes(ui.topicState.open));
  const localClose = await execAsync(join(dir, 'use-this-session'), ['close'], {env: helperEnv});
  assert.ok((localClose.stdout).includes(ui.topicState.closed));
  assert.ok((await bridge.attach(first)).includes(ui.topicState.closed));
  assert.equal(calls.filter(x => x === 'createForumTopic').length, 2);
  const before = sent.length;
  for (const ws of wss.clients) for (const threadId of [first, second]) {
    ws.send(JSON.stringify({method: 'item/completed', params: {threadId, turnId: 'turn',
      item: {type: 'imageGeneration', status: 'completed', result: png}}}));
    ws.send(JSON.stringify({method: 'item/completed', params: {threadId, item: {type: 'agentMessage', text: threadId}}}));
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sent.filter(x => x.text === first).length, 0);
  assert.deepEqual(photoTopics, ['102']);
  assert.ok(sent.slice(before).some(x => x.text === second && x.message_thread_id === 102));
  assert.ok((await bridge.action('reopen', first)).includes(ui.topicState.open));
  const serviceMessage = {chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 101};
  await bridge.handle({...serviceMessage, forum_topic_closed: {}});
  assert.ok((bridge.description(first)).includes(ui.topicState.closed));
  await bridge.handle({...serviceMessage, forum_topic_reopened: {}});
  assert.ok((bridge.description(first)).includes(ui.topicState.open));
  const messagesBeforeClose = sent.length;
  await bridge.handle({...serviceMessage, text: '/close@OtherBot'});
  assert.ok((bridge.description(first)).includes(ui.topicState.open));
  await bridge.handle({...serviceMessage, text: '/close@OurBot'});
  assert.ok((bridge.description(first)).includes(ui.topicState.closed));
  assert.equal(sent.length, messagesBeforeClose);
  assert.ok((await bridge.action('reopen', first)).includes(ui.topicState.open));
  await assert.rejects(bridge.action('delete', first), /--confirm/);
  const messagesBeforeDelete = sent.length;
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 101, text: '/delete@OtherBot confirm'});
  assert.equal(calls.filter(x => x === 'deleteForumTopic').length, 0);
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}, message_thread_id: 101, text: '/delete@OurBot confirm'});
  assert.equal(sent.length, messagesBeforeDelete);
  assert.equal(bridge.entries[first], undefined);
  assert.equal(bridge.entries[second].topicId, 102);
  assert.equal(calls.filter(x => x === 'deleteForumTopic').length, 1);
});

test('ambiguous topic creation stays pending until explicit recovery', {timeout: 6000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-forum-pending-'));
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  const thread = '00000000-0000-4000-a000-000000000003';
  let bridge, creates = 0;
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    if (method === 'initialize') ws.send(JSON.stringify({id, result: {}}));
    if (method === 'thread/resume') ws.send(JSON.stringify({id, result: {thread: {id: params.threadId}}}));
  }));
  const options = {api: async method => {
    if (method === 'createForumTopic') { creates++; throw new Error('network timeout'); }
    return true;
  }, owner: 7, group: -1001234567890, tokenId: '99', socketPath: socket, dir};
  bridge = new ForumBridge(options);
  await bridge.start();
  await assert.rejects(controlRequest('attach', thread, undefined, false, bridge.controlPath), /recover/);
  await bridge.close();
  bridge = new ForumBridge(options);
  await bridge.start();
  await assert.rejects(controlRequest('attach', thread, undefined, false, bridge.controlPath), /recover/);
  assert.equal(creates, 1);
  bridge.creation = {state: 'binding', project: dir, thread, named: true};
  bridge.projectOperation = {project: dir, thread};
  await bridge.save();
  await assert.rejects(bridge.action('recover', thread, 777), /--confirm/);
  await bridge.handle({chat: {id: options.group, type: 'supergroup', is_forum: true},
    from: {id: 8}, message_thread_id: 777, text: `/recover ${thread}`});
  assert.equal(bridge.entries[thread].state, 'creating');
  await bridge.handle({chat: {id: options.group, type: 'supergroup', is_forum: true},
    from: {id: 7}, message_thread_id: 777, text: `/recover ${thread}`});
  assert.equal(bridge.entries[thread].topicId, 777);
  assert.equal(bridge.creation, null);
  assert.equal(bridge.projectOperation, null);
});

test('forum inbox accepts callbacks and records their offset before handling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-panel-inbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const group = -1001234567890;
  const callback = { id: 'button', data: 'panel:0', from: { id: 7 },
    message: { message_id: 200, chat: { id: group, type: 'supergroup', is_forum: true } } };
  const calls = [], handled = [], sent = [];
  const api = async (method, body) => {
    if (method === 'answerCallbackQuery') { assert.equal(body.callback_query_id, 'button'); return true; }
    if (method === 'sendMessage') { sent.push(body); return { message_id: 201 }; }
    assert.equal(method, 'getUpdates');
    calls.push(body);
    if (calls.length === 1) return [{ update_id: 40, callback_query: callback }];
    throw new Error('stop polling');
  };
  const bridge = new ForumBridge({ api, owner: 7, group, tokenId: '99', socketPath: '', dir });
  bridge.panels.set(200, [{ type: 'new' }]);
  await assert.rejects(inbox(api, '99', async update => {
    handled.push(update);
    assert.equal(JSON.parse(await readFile(join(dir, '.offset-99'), 'utf8')).offset, 41);
    await bridge.handle(update);
  }, new URL(`file://${dir}/`), true), /stop polling/);
  assert.deepEqual(handled, [callback]);
  assert.deepEqual(calls[0].allowed_updates, ['message', 'callback_query']);
  assert.equal(calls[1].offset, 41);
  assert.equal(sent[0].text, ui.actionFailed);
});

test('forum panel lists account sessions, validates buttons and reuses or reopens topics', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-panel-'));
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const group = -1001234567890, owner = 7;
  const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-a000-${String(i + 1).padStart(12, '0')}`);
  const statuses = ['active', 'active', 'idle', 'notLoaded', 'systemError', 'active', 'unknown'];
  const sessions = ids.map((id, i) => ({ id, name: `Session ${i + 1}`, cwd: `/projects/project-${i + 1}`,
    updatedAt: 100 - i, status: statuses[i] === 'active' ? { type: 'active', activeFlags: i === 0 ? ['waitingOnUserInput'] : i === 5 ? ['waitingOnApproval'] : [] } : { type: statuses[i] } }));
  const rpc = [], calls = [], sent = [];
  let available = true;
  let bridge;
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const { id, method, params } = JSON.parse(raw);
    rpc.push({ method, params });
    if (method === 'initialized') return;
    const result = method === 'initialize' ? {} : method === 'thread/list' ? {
      data: params.includedThreadIds ? available ? sessions.filter(thread => params.includedThreadIds.includes(thread.id)) : [] :
        params.cursor ? sessions.slice(4) : sessions.slice(0, 5),
      nextCursor: params.includedThreadIds || params.cursor ? null : 'next',
    } : method === 'thread/resume' ? { thread: { id: params.threadId, name: 'Session 1' } } : {};
    ws.send(JSON.stringify({ id, result }));
  }));
  const api = async (method, body) => {
    calls.push({ method, body });
    if (method === 'sendMessage') {
      const message = { ...body, message_id: 200 + sent.length };
      sent.push(message);
      return message;
    }
    if (method === 'createForumTopic') return { message_thread_id: 101 };
    return true;
  };
  bridge = new ForumBridge({ api, owner, group, tokenId: '99', socketPath: socket, dir, botUsername: 'OurBot' });
  const listed = await listSessions(socket);
  assert.deepEqual(listed.map(thread => thread.id), ids);
  assert.ok(rpc.filter(request => request.method === 'thread/list').every(request =>
    request.params.currentAccountOnly === true && request.params.archived === false &&
    request.params.sortKey === 'updated_at' && request.params.sourceKinds === undefined));
  assert.equal(rpc.some(request => request.method === 'thread/resume'), false);
  const general = { chat: { id: group, type: 'supergroup', is_forum: true }, from: { id: owner } };
  const beforePanel = rpc.length;
  await bridge.handle({ ...general, text: '/start@OurBot' });
  assert.equal(sent[0].message_thread_id, undefined);
  assert.equal(sent[0].reply_markup.inline_keyboard.flat().length, 4);
  assert.equal(rpc.length, beforePanel);
  const button = (message, label) => message.reply_markup.inline_keyboard.flat().find(item => item.text.includes(label)).callback_data;
  const click = (message, data, from = owner, chat = general.chat, messageId = message.message_id) =>
    bridge.handle({ id: `callback-${calls.length}`, data, from: { id: from },
      message: { chat, message_id: messageId } });
  await click(sent[0], button(sent[0], ui.all), 8);
  assert.equal(calls.at(-1).body.text, ui.expiredButton);
  assert.equal(sent.length, 1);
  await click(sent[0], button(sent[0], ui.all), owner, { ...general.chat, id: group + 1 });
  await click(sent[0], button(sent[0], ui.all), owner, general.chat, 999);
  assert.equal(sent.length, 1);
  await click(sent[0], 'panel:999');
  assert.equal(calls.at(-1).body.text, ui.expiredButton);
  await click(sent[0], 'panel:00');
  assert.equal(calls.at(-1).body.text, ui.expiredButton);
  assert.equal(rpc.some(request => request.method === 'thread/resume'), false);
  await click(sent[0], button(sent[0], ui.all));
  const listMessage = sent.at(-1);
  assert.deepEqual(listMessage.reply_markup.inline_keyboard.slice(1, 6).map(row => row[0].text.split(' ')[0]),
    ['🟠', '🟢', '⚪', '🔵', '🔴']);
  assert.equal(listMessage.reply_markup.inline_keyboard[1][0].text, '🟠 Session 1 · project-1');
  await click(listMessage, button(listMessage, ui.next));
  assert.match(sent.at(-1).text, /2\/2/);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[1][0].text, '🟡 Session 6 · project-6');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[2][0].text, '🟣 Session 7 · project-7');
  await click(sent[0], button(sent[0], ui.active));
  assert.ok(sent.at(-1).text.includes(ui.active));
  assert.equal(sent.at(-1).reply_markup.inline_keyboard.flat().some(item => item.text.includes('Session 5')), false);
  await click(sent[0], button(sent[0], ui.inactive));
  assert.ok(sent.at(-1).text.includes(ui.inactive));
  assert.equal(sent.at(-1).reply_markup.inline_keyboard.flat().some(item => item.text.includes('Session 1')), false);
  await bridge.handle({ ...general, text: 'покажи сессии', message_thread_id: 777,
    reply_to_message: { message_id: 1 } });
  assert.equal(sent.at(-1).message_thread_id, undefined);
  await bridge.handle({ ...general, text: '/sessions@OurBot', message_thread_id: 1 });
  assert.equal(sent.at(-1).reply_markup.inline_keyboard.flat().length, 4);
  available = false;
  await click(listMessage, button(listMessage, 'Session 1'));
  assert.equal(sent.at(-1).text, ui.sessionRemoved);
  assert.equal(calls.filter(call => call.method === 'createForumTopic').length, 0);
  available = true;
  await click(listMessage, button(listMessage, 'Session 1'));
  assert.equal(calls.filter(call => call.method === 'createForumTopic').length, 1);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url, topicLink(group, 101));
  await click(listMessage, button(listMessage, 'Session 1'));
  assert.equal(calls.filter(call => call.method === 'createForumTopic').length, 1);
  await bridge.action('close', ids[0]);
  await click(listMessage, button(listMessage, 'Session 1'));
  const confirmation = sent.at(-1);
  assert.equal(confirmation.text, ui.reopenQuestion(bridge.entries[ids[0]].title));
  assert.equal(calls.filter(call => call.method === 'reopenForumTopic').length, 0);
  await click(confirmation, button(confirmation, ui.reopenTopic));
  assert.equal(calls.filter(call => call.method === 'reopenForumTopic').length, 1);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url, topicLink(group, 101));
  await click(sent[0], button(sent[0], ui.newSession));
  assert.equal(sent.at(-1).text, ui.noProjects);
});

test('new forum session survives repeated buttons, queues its first prompt, and tracks activity', {timeout: 10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-new-session-'));
  const project = join(dir, 'default');
  const recent = join(dir, 'recent');
  await mkdir(project);
  await mkdir(recent);
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  const thread = '00000000-0000-4000-a000-000000000099';
  const group = -1001234567890;
  const rpc = [], calls = [], sent = [], prompts = [];
  let bridge, name, failTopic = true, failEdit = true, recentVisible = true;
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    rpc.push({method, params});
    if (method === 'initialized') return;
    let result = {};
    if (method === 'thread/list') result = {data: recentVisible ? [{id: '00000000-0000-4000-a000-000000000001', cwd: recent,
      updatedAt: 1, status: {type: 'idle'}}] : [], nextCursor: null};
    if (method === 'model/list') result = {data: [
      { model: 'test-sol', displayName: 'Test Sol', defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
        serviceTiers: [{id: 'priority', name: 'Fast'}] },
      { model: 'test-luna', displayName: 'Test Luna', defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{reasoningEffort: 'low'}], serviceTiers: [] },
    ], nextCursor: null};
    if (method === 'thread/start') result = {thread: {id: thread, cwd: params.cwd, status: {type: 'idle'}}};
    if (method === 'thread/name/set') name = params.name;
    if (method === 'thread/resume') result = {thread: {id: params.threadId, name, status: {type: 'idle'}}};
    if (method === 'thread/read') result = {thread: {status: {type: 'idle'}}};
    if (method === 'thread/turns/list') result = {data: []};
    if (method === 'thread/queue/add') {
      prompts.push(params.input[0].text);
      result = {queuedSubmission: {id: 'queued', clientUserMessageId: params.clientUserMessageId}};
    }
    ws.send(JSON.stringify({id, result}));
  }));
  const api = async (method, body) => {
    calls.push({method, body});
    if (method === 'sendMessage') {
      const sentMessage = {...body, message_id: 200 + sent.length};
      sent.push(sentMessage);
      return sentMessage;
    }
    if (method === 'createForumTopic') {
      if (failTopic) {
        failTopic = false;
        const error = new Error('topic creation refused');
        error.definitive = true;
        throw error;
      }
      return {message_thread_id: 303};
    }
    if (method === 'editForumTopic' && failEdit) {
      failEdit = false;
      const error = new Error('rate limited');
      error.retryAfter = 1;
      throw error;
    }
    return true;
  };
  const options = {api, owner: 7, group, tokenId: '99', socketPath: socket, dir,
    botUsername: 'OurBot', defaultProjectDir: project};
  bridge = new ForumBridge(options);
  await bridge.start();
  const general = {chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}};
  const click = (message, data) => bridge.handle({id: `callback-${calls.length}`, data, from: {id: 7},
    message: {chat: general.chat, message_id: message.message_id}});
  await bridge.handle({...general, text: '/sessions'});
  const menu = sent.at(-1);
  await Promise.all([click(menu, 'panel:3'), click(menu, 'panel:3')]);
  const buttons = message => message.reply_markup.inline_keyboard.flat().map(button => button.text);
  const models = sent.at(-2);
  const repeatedModels = sent.at(-1);
  assert.equal(models.text, ui.pickModel);
  assert.deepEqual(buttons(models), ['Test Sol', 'Test Luna']);
  await click(models, 'panel:0');
  assert.deepEqual(buttons(sent.at(-1)), [ui.defaultEffort('medium'), 'high']);
  await click(sent.at(-1), 'panel:1');
  assert.deepEqual(buttons(sent.at(-1)), [ui.standardSpeed, 'Fast']);
  await click(sent.at(-1), 'panel:1');
  const picker = sent.at(-1);
  assert.match(picker.text, /default.*recent/s);
  await click(repeatedModels, 'panel:1');
  assert.deepEqual(buttons(sent.at(-1)), [ui.defaultEffort('low')]);
  await click(sent.at(-1), 'panel:0');
  assert.deepEqual(buttons(sent.at(-1)), [ui.standardSpeed]);
  await click(sent.at(-1), 'panel:0');
  const repeatedPicker = sent.at(-1);
  assert.notEqual(repeatedPicker.message_id, picker.message_id);
  assert.equal(repeatedPicker.text, picker.text);
  assert.equal(rpc.filter(x => x.method === 'thread/start').length, 0);
  await Promise.all([click(picker, 'panel:0'), click(repeatedPicker, 'panel:1')]);
  assert.equal(rpc.filter(x => x.method === 'thread/start').length, 1);
  assert.deepEqual(rpc.find(x => x.method === 'thread/start').params, {
    cwd: project, ephemeral: false, model: 'test-sol', config: {model_reasoning_effort: 'high'}, serviceTier: 'priority',
  });
  assert.equal(rpc.filter(x => x.method === 'thread/name/set').length, 1);
  assert.equal(calls.filter(x => x.method === 'createForumTopic').length, 1);
  assert.deepEqual(calls.find(x => x.method === 'createForumTopic').body, {chat_id: group, name: 'Codex · default'});
  assert.equal(bridge.creation.thread, thread);
  const retryPanel = sent.at(-1);
  assert.equal(retryPanel.text, ui.retryBinding(thread, project));
  await click(retryPanel, 'panel:0');
  assert.equal(calls.filter(x => x.method === 'createForumTopic').length, 2);
  assert.equal(rpc.filter(x => x.method === 'thread/name/set').length, 1);
  assert.equal(bridge.creation, null);
  assert.equal(bridge.entries[thread].topicId, 303);
  await click(picker, 'panel:0');
  await click(repeatedPicker, 'panel:1');
  assert.equal(rpc.filter(x => x.method === 'thread/start').length, 1);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url, topicLink(group, 303));
  recentVisible = false;
  await click(menu, 'panel:3');
  for (const choice of ['panel:1', 'panel:0', 'panel:0']) await click(sent.at(-1), choice);
  assert.match(sent.at(-1).text, /default/);
  assert.doesNotMatch(sent.at(-1).text, /recent/);
  await bridge.handle({...general, message_thread_id: 303, message_id: 501, text: 'first real prompt'});
  assert.deepEqual(prompts, ['first real prompt']);
  for (const ws of wss.clients) ws.send(JSON.stringify({method: 'thread/status/changed',
    params: {threadId: thread, status: {type: 'active', activeFlags: []}}}));
  for (const ws of wss.clients) ws.send(JSON.stringify({method: 'thread/status/changed',
    params: {threadId: thread, status: {type: 'active', activeFlags: ['waitingOnApproval']}}}));
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(calls.filter(x => x.method === 'editForumTopic').map(x => x.body.icon_custom_emoji_id), [lightning]);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.deepEqual(calls.filter(x => x.method === 'editForumTopic').map(x => x.body.icon_custom_emoji_id),
    [lightning, lightning]);
  for (const ws of wss.clients) ws.send(JSON.stringify({method: 'thread/status/changed',
    params: {threadId: thread, status: {type: 'idle'}}}));
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(calls.filter(x => x.method === 'editForumTopic').map(x => x.body.icon_custom_emoji_id),
    [lightning, lightning, '']);
  for (const ws of wss.clients) ws.send(JSON.stringify({method: 'thread/status/changed',
    params: {threadId: thread, status: {type: 'systemError'}}}));
  await new Promise(resolve => setTimeout(resolve, 20));
  await bridge.handle({...general, message_thread_id: 303, text: '/status'});
  assert.ok(sent.at(-1).text.includes(ui.unreliable));
  await bridge.handle({...general, message_thread_id: 303, forum_topic_edited: {name: 'My project'}});
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(bridge.entries[thread].title, 'My project');
  await bridge.close();
  bridge = new ForumBridge(options);
  await bridge.start();
  assert.equal(bridge.entries[thread].title, 'My project');
  assert.equal(rpc.filter(x => x.method === 'thread/start').length, 1);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(calls.filter(x => x.method === 'editForumTopic').every(x => !Object.hasOwn(x.body, 'name')));
  for (const ws of wss.clients) ws.terminate();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(bridge.description(thread).includes(`${ui.topicState.offline}; ${ui.stale}`));
  await new Promise(resolve => setTimeout(resolve, 5200));
  assert.ok(bridge.description(thread).includes(`${ui.topicState.open}; ${ui.idle}`));
});

test('definite start refusal clears reservation, ambiguous start survives restart', {timeout: 5000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-start-state-'));
  const project = join(dir, 'project');
  await mkdir(project);
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  let starts = 0, bridge;
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method} = JSON.parse(raw);
    if (method === 'initialized') return;
    if (method === 'initialize') return ws.send(JSON.stringify({id, result: {}}));
    if (method === 'thread/list') return ws.send(JSON.stringify({id, result: {data: [], nextCursor: null}}));
    if (method === 'thread/start') {
      starts++;
      if (starts === 1) ws.send(JSON.stringify({id, error: {message: 'start refused'}}));
      else ws.close();
    }
  }));
  const sent = [];
  const api = async (method, body) => { sent.push({method, body}); return {message_id: 1}; };
  const options = {api, owner: 7, group: -1001234567890, tokenId: '99', socketPath: socket, dir,
    defaultProjectDir: project};
  bridge = new ForumBridge(options);
  await bridge.start();
  const action = {operation: {project: null, thread: null}};
  await assert.rejects(bridge.createSession(project, action), /start refused/);
  assert.equal(bridge.creation, null);
  assert.equal(action.operation.project, null);
  await assert.rejects(bridge.createSession(project, action), {message: ui.connectionClosed});
  assert.equal(bridge.creation.state, 'starting');
  await bridge.close();
  bridge = new ForumBridge(options);
  await bridge.start();
  assert.equal(bridge.creation.state, 'starting');
  await bridge.newSession();
  assert.equal(sent.at(-1).body.text, ui.unconfirmedStart);
  assert.equal(starts, 2);
});

test('activity changed during slow topic creation is applied after binding', {timeout: 5000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-slow-topic-'));
  const socket = join(dir, 'codex.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  const thread = '00000000-0000-4000-a000-000000000088';
  let bridge, releaseTopic, topicStarted;
  const started = new Promise(resolve => { topicStarted = resolve; });
  const calls = [];
  t.after(async () => {
    await bridge?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  wss.on('connection', ws => ws.on('message', raw => {
    const {id, method, params} = JSON.parse(raw);
    if (method === 'initialized') return;
    ws.send(JSON.stringify({id, result: method === 'thread/resume' ?
      {thread: {id: params.threadId, name: 'Slow topic', status: {type: 'idle'}}} : {}}));
  }));
  const api = async (method, body) => {
    calls.push({method, body});
    if (method === 'createForumTopic') {
      topicStarted();
      return new Promise(resolve => { releaseTopic = () => resolve({message_thread_id: 404}); });
    }
    return true;
  };
  bridge = new ForumBridge({api, owner: 7, group: -1001234567890, tokenId: '99', socketPath: socket, dir});
  const attachment = bridge.attach(thread);
  await started;
  for (const ws of wss.clients) ws.send(JSON.stringify({method: 'thread/status/changed',
    params: {threadId: thread, status: {type: 'active', activeFlags: []}}}));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(calls.filter(x => x.method === 'editForumTopic').length, 0);
  releaseTopic();
  await attachment;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(calls.find(x => x.method === 'editForumTopic').body, {
    chat_id: -1001234567890, message_thread_id: 404, icon_custom_emoji_id: lightning,
  });
  assert.equal(bridge.entries[thread].iconId, lightning);
});

test('uncertain topic edit converges after restart and already-applied edit confirms its marker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-edit-uncertain-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const first = '00000000-0000-4000-a000-000000000041';
  const second = '00000000-0000-4000-a000-000000000042';
  const third = '00000000-0000-4000-a000-000000000044';
  const actual = new Map();
  const attempted = new Set(), edits = [];
  const api = async (method, body) => {
    assert.equal(method, 'editForumTopic');
    edits.push([body.message_thread_id, body.name, body.icon_custom_emoji_id]);
    if (!attempted.has(body.message_thread_id)) {
      attempted.add(body.message_thread_id);
      actual.set(body.message_thread_id, body.icon_custom_emoji_id);
      throw new Error('response lost after Telegram applied the edit');
    }
    if (actual.get(body.message_thread_id) === body.icon_custom_emoji_id) {
      const error = new Error(body.message_thread_id === 402 ?
        'Telegram editForumTopic: 400 Bad Request: TOPIC_NOT_MODIFIED' :
        'Telegram editForumTopic: 400 Bad Request: Topic name is not modified');
      error.definitive = true;
      throw error;
    }
    actual.set(body.message_thread_id, body.icon_custom_emoji_id);
    return true;
  };
  const options = {api, owner: 7, group: -1001234567890, tokenId: '99', socketPath: '', dir};
  let bridge = new ForumBridge(options);
  bridge.entries = {
    [first]: {state: 'open', topicId: 401, title: 'First', indicator: '⚪'},
    [second]: {state: 'open', topicId: 402, title: 'Second', indicator: '⚪'},
    [third]: {state: 'open', topicId: 404, title: 'Third', indicator: '⚪'},
  };
  await bridge.save();
  for (const id of [first, second, third]) {
    bridge.watchers.set(id, {abort: {abort() {}}});
    bridge.indicatorDesired.set(id, {type: 'active', activeFlags: []});
    await bridge.flushIndicator(id);
  }
  const saved = JSON.parse(await readFile(bridge.file, 'utf8'));
  assert.equal(saved.entries[first].iconId, null);
  assert.equal(saved.entries[first].indicator, '⚪');
  assert.equal(saved.entries[second].iconId, null);
  assert.equal(saved.entries[second].indicator, '⚪');
  assert.equal(saved.entries[third].iconId, null);
  assert.equal(saved.entries[third].indicator, '⚪');
  bridge.stopWatch(first);
  bridge.stopWatch(second);
  bridge.stopWatch(third);
  bridge = new ForumBridge(options);
  await bridge.load();
  for (const [id, status] of [[first, {type: 'idle'}], [second, {type: 'active', activeFlags: []}],
    [third, {type: 'active', activeFlags: []}]]) {
    bridge.watchers.set(id, {abort: {abort() {}}});
    bridge.indicatorDesired.set(id, status);
    await bridge.flushIndicator(id);
  }
  assert.deepEqual(edits, [[401, 'First', lightning], [402, 'Second', lightning], [404, 'Third', lightning],
    [401, 'First', ''], [402, 'Second', lightning], [404, 'Third', lightning]]);
  assert.deepEqual([...actual.values()], ['', lightning, lightning]);
  for (const entry of Object.values(bridge.entries)) assert.ok(!Object.hasOwn(entry, 'indicator'));
  assert.deepEqual([bridge.entries[first].iconId, bridge.entries[second].iconId, bridge.entries[third].iconId],
    ['', lightning, lightning]);
  assert.deepEqual([bridge.entries[first].title, bridge.entries[second].title, bridge.entries[third].title],
    ['First', 'Second', 'Third']);
  bridge.stopWatch(first);
  bridge.stopWatch(second);
  bridge.stopWatch(third);
});

test('only the bot’s own topic edit notice in a linked forum topic is deleted', async () => {
  const group = -1001234567890;
  const calls = [];
  const bridge = new ForumBridge({api: async (method, body) => calls.push([method, body]), owner: 7, group, tokenId: '99'});
  bridge.entries['00000000-0000-4000-a000-000000000043'] = {state: 'open', topicId: 403, title: 'Project'};
  const notice = {chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 99, is_bot: true},
    message_thread_id: 403, message_id: 445, forum_topic_edited: {name: '🟢 Project'}};
  await bridge.handle(notice);
  await bridge.handle({...notice, from: {id: 111, is_bot: true}});
  await bridge.handle({...notice, from: {id: 222, is_bot: false}});
  await bridge.handle({...notice, chat: {...notice.chat, id: group - 1}});
  await bridge.handle({...notice, message_thread_id: 404});
  await bridge.handle({...notice, message_id: 446, forum_topic_edited: {icon_custom_emoji_id: lightning}});
  await bridge.handle({...notice, message_id: 447, forum_topic_edited: {icon_custom_emoji_id: ''}});
  await bridge.handle({...notice, forum_topic_edited: undefined, text: 'renamed the topic to'});
  assert.deepEqual(calls, [445, 446, 447].map(message_id => ['deleteMessage', {chat_id: group, message_id}]));
});

test('manual topic rename during activity edit retains the new title', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-edit-rename-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const thread = '00000000-0000-4000-a000-000000000043';
  const group = -1001234567890;
  const edits = [];
  let finishEdit;
  const api = async (method, body) => {
    assert.equal(method, 'editForumTopic');
    edits.push(body.name);
    if (edits.length === 1) return new Promise(resolve => { finishEdit = resolve; });
    return true;
  };
  const bridge = new ForumBridge({api, owner: 7, group, tokenId: '99', socketPath: '', dir});
  bridge.entries[thread] = {state: 'open', topicId: 403, title: 'Old title', indicator: '⚪'};
  bridge.watchers.set(thread, {abort: {abort() {}}, status: {type: 'active', activeFlags: []}});
  bridge.indicatorDesired.set(thread, {type: 'active', activeFlags: []});
  const editing = bridge.flushIndicator(thread);
  for (let i = 0; !finishEdit && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(finishEdit);
  await bridge.handle({chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7},
    message_thread_id: 403, forum_topic_edited: {name: 'Manual title'}});
  finishEdit(true);
  await editing;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(edits, ['Old title', 'Manual title']);
  assert.equal(bridge.entries[thread].title, 'Manual title');
  assert.equal(bridge.entries[thread].iconId, lightning);
  bridge.stopWatch(thread);
});

function enableImageInput(t) {
  const previous = process.env.TELEGRAM_FORWARD_IMAGES;
  process.env.TELEGRAM_FORWARD_IMAGES = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.TELEGRAM_FORWARD_IMAGES;
    else process.env.TELEGRAM_FORWARD_IMAGES = previous;
  });
}

test('a private Telegram album spans polls and a restart and enters its original Codex queue once', async t => {
  enableImageInput(t);
  const dir = await mkdtemp(join(tmpdir(), 'tg-inbound-'));
  const directory = pathToFileURL(dir + '/');
  const socket = join(dir, 'daemon.sock');
  const server = createServer();
  const wss = new WebSocketServer({server});
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close();
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const events = [], files = [];
  wss.on('connection', ws => ws.on('message', async raw => {
    const {id, method, params} = JSON.parse(raw);
    if (id === undefined) return;
    let result = {};
    if (method === 'initialize') assert.equal(params.capabilities.experimentalApi, true);
    if (method === 'thread/turns/list') result = {data: []};
    if (method === 'thread/queue/add') {
      const input = [];
      for (const item of params.input) {
        if (item.type === 'text') input.push(item);
        else {
          assert.equal(item.type, 'localImage');
          assert.equal((await stat(item.path)).mode & 0o777, 0o600);
          input.push({type: 'image', url: 'data:image/png;base64,' + (await readFile(item.path)).toString('base64')});
        }
      }
      events.push(['queue', params.threadId, input.map(i => i.text ?? i.url.split(',')[1])]);
      result = {queuedSubmission: {id: 'accepted', clientUserMessageId: params.clientUserMessageId, input}};
    }
    ws.send(JSON.stringify({id, result}));
  }));
  let currentTime = Date.now(), selected = 'first', polls = [];
  t.mock.method(Date, 'now', () => currentTime);
  const chat = {id: 7, type: 'private'};
  const photo = (id, file, more = {}) => ({message_id: id, from: {id: 7}, chat, photo: [
    {file_id: file, width: 200, height: 100}, {file_id: 'thumbnail', width: 20, height: 10}], ...more});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.match(url, /^https:\/\/api\.telegram\.org\/file\/bot99:test\/photos\/(a|b)\.png$/);
    return new Response(Buffer.from(url.endsWith('/a.png') ? png : orangePng, 'base64'));
  });
  const api = async (method, body) => {
    if (method === 'getUpdates') {
      const next = polls.shift();
      if (!next) throw Error('stop polling');
      if (!next.length) currentTime += 2500;
      return next;
    }
    if (method === 'getFile') {
      files.push(body.file_id);
      return {file_path: 'photos/' + body.file_id + '.png'};
    }
    if (method === 'setMessageReaction') { events.push(['ack', body.message_id]); return true; }
    if (method === 'sendMessage') { events.push(['notice', body.text]); return true; }
    assert.fail(method);
  };
  api.download = telegram('99:test').download;
  const run = () => {
    const images = imageInbox(api, socket, '99', m => privateOwner(m, 7) && selected, {}, () => {}, directory);
    return assert.rejects(inbox(api, '99', m => { if (m.text) events.push(['text', m.text]); }, directory, false, images), /stop polling/);
  };
  polls = [[{update_id: 40, message: photo(12, 'b', {media_group_id: 'album', caption: 'Второй'})}]];
  await run();
  const checkpoint = JSON.parse(await readFile(join(dir, '.offset-99'), 'utf8'));
  assert.equal(checkpoint.offset, 41);
  assert.equal(checkpoint.pending[0].thread, 'first');
  assert.deepEqual(events, []);
  selected = 'second';
  const first = photo(11, 'a', {media_group_id: 'album', caption: 'Сравни:'});
  polls = [[{update_id: 41, message: first}, {update_id: 42, message: first},
    {update_id: 43, message: {message_id: 13, chat, from: {id: 7}, text: 'Следующая задача'}}], [],
    [{update_id: 44, message: photo(14, 'a', {media_group_id: 'album'})},
      {update_id: 45, message: photo(15, 'b')},
      {update_id: 46, message: {message_id: 16, chat, from: {id: 7}, caption: '/status',
        document: {file_id: 'a', mime_type: 'image/png'}}},
      {update_id: 47, message: photo(17, 'forbidden', {from: {id: 8}})}]];
  await run();
  assert.deepEqual(files, ['a', 'b', 'b', 'a']);
  assert.deepEqual(events, [
    ['queue', 'first', ['Сравни:', png, 'Второй', orangePng]], ['ack', 11], ['ack', 12],
    ['text', 'Следующая задача'], ['notice', ui.lateAlbum], ['queue', 'second', [orangePng]], ['ack', 15],
    ['queue', 'second', ['/status', png]], ['ack', 16],
  ]);
  assert.deepEqual(await readdir(join(dir, '.telegram-images-99')), []);
});

test('forum albums isolate the owner and open topic, and a failed download never submits a partial task', async t => {
  enableImageInput(t);
  const dir = await mkdtemp(join(tmpdir(), 'tg-inbound-forum-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const group = -1001234567890;
  const bridge = new ForumBridge({api: null, owner: 7, group, tokenId: '99', dir});
  bridge.entries = {first: {state: 'open', topicId: 2}, second: {state: 'open', topicId: 3},
    closed: {state: 'closed', topicId: 4}};
  const album = (id, topic, extra = {}) => ({chat: {id: group, type: 'supergroup', is_forum: true},
    from: {id: 7}, message_id: id, message_thread_id: topic, media_group_id: 'same', is_topic_message: true,
    photo: [{file_id: String(id), width: 2, height: 2}], ...extra});
  const calls = [], submitted = [], replies = [];
  const api = async (_, body) => { calls.push(body.file_id); return {file_path: body.file_id}; };
  api.download = async path => Buffer.from(path === '5' ? '' : png, 'base64');
  const images = incomingImages({api, root: dir, route: m => bridge.imageThread(m), questions: bridge.questions,
    steer: () => {}, reply: (m, text) => replies.push([m.message_thread_id, text]),
    submit: (thread, input) => { submitted.push([thread, input.map(i => i.type)]); return true; }});
  const pending = [];
  for (const m of [album(1, 2), album(2, 3), album(3, 2), album(4, 2, {from: {id: 8}}), album(5, 3),
    album(6, 1), album(7, 4), album(8, 22), album(9, 2, {from: {id: 7, is_bot: true}})])
    collectUpdate(pending, new Map(), m, images.route, Date.now());
  const groups = pending.filter(d => d.parts);
  assert.equal(groups.length, 2);
  for (const group of groups) await images.deliver(group);
  assert.deepEqual(calls, ['1', '3', '2', '5']);
  assert.deepEqual(submitted, [['first', ['localImage', 'localImage']]]);
  assert.deepEqual(replies, [[3, ui.imageInputFailed]]);
  bridge.entries.first.state = 'closed';
  await images.deliver(groups[0]);
  assert.equal(calls.length, 4);
  assert.deepEqual(await readdir(dir), []);
});

test('unconfirmed image submission retains its files and only confirmed input receives a reaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-unknown-media-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  enableImageInput(t);
  const notices = [], files = [], reactions = [];
  let definitive = false;
  const api = async () => ({file_path: 'photos/file.png'});
  api.download = async () => Buffer.from(png, 'base64');
  const options = {api, root: dir, route: () => 'thread', questions: {}, steer: () => {}, reply: (_, msg) => notices.push(msg),
    acknowledge: message => reactions.push(message.message_id), submit: async (_, input) => {
      files.push(input[0].path);
      throw Object.assign(new Error('refused or unknown'), {definitive});
    }};
  const data = {thread: 'thread', parts: [{chat: {id: 7, type: 'private'}, message_id: 5, fileId: 'pixel'}]};
  const images = incomingImages(options);
  await images.deliver(data);
  definitive = true;
  await images.deliver(data);
  assert.deepEqual(notices, [ui.queueFailed, ui.queueFailed]);
  assert.deepEqual(reactions, []);
  assert.deepEqual(await readFile(files[0]), Buffer.from(png, 'base64'));
  await assert.rejects(stat(files[1]), {code: 'ENOENT'});
  process.env.TELEGRAM_FORWARD_IMAGES = 'false';
  assert.equal(incomingImages(options), undefined);
});

test('profile routing uses canonical project roots, exact secondary exceptions, and paid identity', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-profiles-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const project = join(dir, 'project'), nested = join(project, 'nested');
  await mkdir(nested, {recursive: true});
  await mkdir(join(dir, 'home-a'));
  await mkdir(join(dir, 'home-b'));
  await symlink(project, join(dir, 'project-link'));
  const login = createHash('sha256').update('paid@example.com').digest('hex');
  const config = {default: 'a', profiles: {a: {home: join(dir, 'home-a')}, b: {home: join(dir, 'home-b')}},
    roots: {[project]: 'a', [nested]: 'b'}, accounts: {a: {login}, b: {login: createHash('sha256').update('other@example.com').digest('hex')}}};
  const router = new ProfileRouter(config);
  assert.throws(() => new ProfileRouter({...config, accounts: {a: {login}, b: {login}}}), /Invalid Codex profile/);
  assert.throws(() => new ProfileRouter({...config, profiles: {a: config.profiles.a, b: {home: config.profiles.a.home}}}), /Invalid Codex profile/);
  assert.equal(await router.forPath(join(dir, 'project-link')), 'a');
  assert.equal(await router.forPath(nested), 'b');
  assert.equal(await router.forPath(dir), 'a');
  assert.equal(await router.forPath(dir, 'a'), 'a');
  await assert.rejects(router.forPath(project, 'b'), /does not own/);
  await assert.rejects(router.forPath(dir, 'b'), /does not own/);
  await assert.rejects(router.verify('a', project, () => ({account: {type: 'api', email: 'paid@example.com', planType: 'pro'}})), /paid account/);
  await router.verify('a', project, () => ({account: {type: 'chatgpt', email: 'PAID@example.com', planType: 'pro'}}));
  assert.equal(await router.fromHome(join(dir, 'home-b')), 'b');
  const manual = new ProfileRouter({default: 'a', profiles: config.profiles});
  assert.equal(await manual.forPath(project, 'b'), 'b');
  const disconnected = new ProfileRouter({default: 'a', profiles: config.profiles},
    {discover: async home => { if (home.endsWith('home-a')) throw new Error('private daemon detail'); return '/tmp/fake-b.sock'; }});
  await assert.rejects(disconnected.socket('a'), /profile a unavailable$/);
  assert.equal(await disconnected.socket('b'), '/tmp/fake-b.sock');
  const bad = join(dir, 'binding.json');
  await writeFile(bad, '{}');
  await assert.rejects(ProfileRouter.load(undefined, bad), /Invalid Codex profile binding/);
});

test('two Codex sockets bind topics to their profile and block a wrong-profile queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-profile-sockets-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const ids = ['11111111-1111-4111-a111-111111111111', '22222222-2222-4222-a222-222222222222'];
  const sockets = [join(dir, 'a.sock'), join(dir, 'b.sock')];
  const projects = [join(dir, 'a'), join(dir, 'b')];
  await Promise.all(projects.map(path => mkdir(path)));
  const queued = [], resumed = [];
  for (const [index, socket] of sockets.entries()) {
    const server = createServer();
    const wss = new WebSocketServer({server});
    wss.on('connection', ws => ws.on('message', raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'initialized') return;
      let result;
      if (method === 'initialize') result = {};
      if (method === 'thread/read' && (params.threadId === ids[index] || index === 1 && params.threadId === ids[0]))
        result = {thread: {id: params.threadId, cwd: projects[index], name: `Profile ${index}`}};
      if (method === 'thread/resume' && (params.threadId === ids[index] || index === 1 && params.threadId === ids[0])) {
        resumed.push([index, params.threadId]);
        result = {thread: {id: params.threadId, cwd: projects[index]}};
      }
      if (method === 'thread/turns/list') result = {data: []};
      if (method === 'thread/queue/add') {
        queued.push([index, params.threadId]);
        result = {queuedSubmission: {id: 'q', clientUserMessageId: params.clientUserMessageId}};
      }
      ws.send(JSON.stringify(result ? {id, result} : {id, error: {message: 'missing thread'}}));
    }));
    server.listen(socket);
    await once(server, 'listening');
    t.after(async () => { for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => server.close(resolve)); });
  }
  const profiles = new ProfileRouter({default: 'a', profiles: {a: {socketPath: sockets[0]}, b: {socketPath: sockets[1]}},
    roots: {[projects[0]]: 'a', [projects[1]]: 'b'}});
  let nextTopic = 100;
  const bridge = new ForumBridge({api: async method => method === 'createForumTopic' ? {message_thread_id: ++nextTopic} : {},
    owner: 7, group: -1001234567890, tokenId: '99', profiles, dir});
  t.after(() => bridge.close());
  await bridge.start();
  await assert.rejects(bridge.attach(ids[0]), /Choose a Codex profile/);
  await bridge.attach(ids[0], 'a');
  await bridge.attach(ids[1], 'b');
  assert.equal(bridge.entries[ids[0]].profile, 'a');
  assert.equal(bridge.entries[ids[1]].profile, 'b');
  await assert.rejects(bridge.attach(ids[0], 'b'), /profile differs/);
  await assert.rejects(bridge.action('status', ids[0], undefined, false, 'b'), /profile differs/);
  const saved = bridge.entries[ids[0]].profile;
  delete bridge.entries[ids[0]].profile;
  await assert.rejects(bridge.action('close', ids[0], undefined, false, 'b'), /profile differs/);
  bridge.entries[ids[0]].profile = saved;
  assert.ok(!resumed.some(([index, id]) => index === 1 && id === ids[0]));
  await queueTelegramPrompt(async () => ({}), id => bridge.socketFor(id), '99', ids[1],
    {chat: {id: bridge.group}, message_id: 1}, 'hello');
  assert.deepEqual(queued, [[1, ids[1]]]);
});

test('multi-profile forum panels choose a project first and keep callbacks on their daemon', {timeout: 10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-multi-panel-'));
  const paths = [join(dir, 'a'), join(dir, 'b')], sockets = [join(dir, 'a.sock'), join(dir, 'b.sock')];
  await Promise.all(paths.map(path => mkdir(path)));
  const ids = ['11111111-1111-4111-a111-111111111111', '22222222-2222-4222-a222-222222222222'];
  const created = '33333333-3333-4333-a333-333333333333';
  const servers = [], requests = [[], []], sent = [], telegramCalls = [];
  let startedId = created, nextTopic = 100, bridge, defaultAvailable = true, bVisible = true,
    failTopic = true, failModelA = true;
  t.after(async () => {
    await bridge?.close();
    for (const {server, wss} of servers) {
      for (const ws of wss.clients) ws.terminate();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(dir, {recursive: true, force: true});
  });
  for (const [i, socket] of sockets.entries()) {
    const server = createServer(), wss = new WebSocketServer({server});
    servers.push({server, wss});
    wss.on('connection', ws => ws.on('message', raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'initialized') return;
      requests[i].push({method, params});
      let result = {};
      if (['thread/list', 'thread/read'].includes(method) && i === 0 && !defaultAvailable) {
        ws.send(JSON.stringify({id, error: {message: 'default daemon unavailable'}}));
        return;
      }
      if (method === 'model/list' && i === 0 && failModelA) {
        ws.send(JSON.stringify({id, error: {message: 'model list unavailable'}}));
        return;
      }
      if (method === 'thread/list') result = {data: i === 0 ?
        [{id: ids[0], cwd: paths[0], updatedAt: 5, status: {type: 'idle'}}] :
        bVisible ? [{id: ids[1], cwd: paths[1], updatedAt: 10, status: {type: 'idle'}}] : [], nextCursor: null};
      if (method === 'thread/read') result = {thread: {id: params.threadId, cwd: paths[i], name: `Account ${i}`}};
      if (method === 'thread/resume') result = {thread: {id: params.threadId, cwd: paths[i], status: {type: 'idle'}}};
      if (method === 'model/list') result = {data: [{model: `model-${i}`, defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{reasoningEffort: 'medium'}]}], nextCursor: null};
      if (method === 'thread/start') result = {thread: {id: startedId, cwd: params.cwd}};
      if (method === 'thread/turns/list') result = {data: []};
      if (method === 'thread/queue/add') result = {queuedSubmission: {id: 'q', clientUserMessageId: params.clientUserMessageId}};
      ws.send(JSON.stringify({id, result}));
    }));
    server.listen(socket);
    await once(server, 'listening');
  }
  const group = -1001234567890;
  const api = async (method, body) => {
    telegramCalls.push({method, body});
    if (method === 'getFile') return {file_path: 'voice/file.oga'};
    if (method === 'sendMessage') {
      const message = {...body, message_id: 200 + sent.length};
      sent.push(message);
      return message;
    }
    if (method === 'createForumTopic') {
      if (failTopic) { failTopic = false; const error = Error('temporary topic failure'); error.definitive = true; throw error; }
      return {message_thread_id: ++nextTopic};
    }
    return true;
  };
  api.download = async () => Buffer.from('voice');
  const profiles = new ProfileRouter({default: 'a', profiles: {a: {socketPath: sockets[0]}, b: {socketPath: sockets[1]}},
    roots: {[paths[0]]: 'a', [paths[1]]: 'b'}});
  bridge = new ForumBridge({api, owner: 7, group, tokenId: '99', profiles, dir});
  await bridge.start();
  const general = {chat: {id: group, type: 'supergroup', is_forum: true}, from: {id: 7}};
  const click = (message, label) => {
    const button = message.reply_markup.inline_keyboard.flat().find(item => item.text.includes(label));
    assert.ok(button, label);
    return bridge.handle({id: `callback-${sent.length}`, data: button.callback_data, from: {id: 7},
      message: {chat: general.chat, message_id: message.message_id}});
  };
  await bridge.handle({...general, text: '/sessions'});
  const menu = sent.at(-1);
  await click(menu, ui.all);
  const list = sent.at(-1);
  assert.match(list.reply_markup.inline_keyboard[1][0].text, /\[b\]/);
  assert.match(list.reply_markup.inline_keyboard[2][0].text, /\[a\]/);
  assert.ok(requests.every(batch => batch.some(x => x.method === 'thread/list' && x.params.currentAccountOnly)));
  bVisible = false;
  await click(menu, ui.newSession);
  const picker = sent.at(-1);
  assert.match(picker.text, /\[b\].*\/b/);
  await click(picker, '[a]');
  assert.equal(sent.at(-1).text, ui.actionFailed);
  await click(picker, '[b]');
  assert.match(sent.at(-1).text, /Choose a model/);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].text, 'model-1');
  await click(sent.at(-1), 'model-1');
  await click(sent.at(-1), 'medium');
  const speed = sent.at(-1);
  await Promise.all([click(speed, ui.standardSpeed), click(speed, ui.standardSpeed)]);
  assert.equal(requests[0].some(x => x.method === 'thread/start'), false);
  assert.equal(requests[1].find(x => x.method === 'thread/start').params.model, 'model-1');
  assert.equal(requests[1].filter(x => x.method === 'thread/start').length, 1);
  assert.equal(bridge.creation.profile, 'b');
  await bridge.close();
  bridge = new ForumBridge({api, owner: 7, group, tokenId: '99', profiles, dir});
  await bridge.start();
  await bridge.handle({...general, text: '/sessions'});
  await click(sent.at(-1), ui.newSession);
  await click(sent.at(-1), ui.retryLink);
  assert.equal(bridge.entries[created].profile, 'b');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url, topicLink(group, 101));
  await queueTelegramPrompt(api, id => bridge.socketFor(id), '99', created,
    {chat: {id: group}, message_id: 999}, 'chosen profile');
  assert.ok(requests[1].some(x => x.method === 'thread/queue/add' && x.params.threadId === created));
  assert.equal(requests[0].some(x => x.method === 'thread/queue/add'), false);
  const voiceProfiles = [];
  const receiveVoice = audioInbox({api, socketPath: id => bridge.socketFor(id), tokenId: '99',
    route: message => bridge.imageThread(message), directory: pathToFileURL(dir + '/'),
    questions: {answer: () => false}, steer: () => undefined, handle: () => assert.fail('voice route'),
    transcribeForThread: async (_bytes, _extension, id) => {
      voiceProfiles.push((await bridge.socketFor(id)).alias);
      return 'voice transcript';
    }});
  await receiveVoice({...general, message_thread_id: 101, is_topic_message: true, message_id: 9991,
    voice: {file_id: 'voice'}});
  assert.deepEqual(voiceProfiles, ['b']);
  assert.ok(requests[1].filter(x => x.method === 'thread/queue/add').length >= 2);
  await click(picker, '[b]');
  assert.equal(requests[1].filter(x => x.method === 'thread/start').length, 1);
  await bridge.attach(ids[0], 'a');
  startedId = ids[0];
  await bridge.handle({...general, text: '/sessions'});
  const freshMenu = sent.at(-1);
  await click(freshMenu, ui.newSession);
  await click(sent.at(-1), '[b]');
  await click(sent.at(-1), 'model-1');
  await click(sent.at(-1), 'medium');
  await click(sent.at(-1), ui.standardSpeed);
  assert.equal(bridge.entries[ids[0]].profile, 'a');
  assert.equal(bridge.creation.thread, ids[0]);
  assert.equal(requests[1].filter(x => x.method === 'thread/name/set' && x.params.threadId === ids[0]).length, 0);
  assert.equal(sent.at(-1).text, ui.profileConflict);
  await click(freshMenu, ui.newSession);
  const retry = sent.at(-1);
  assert.match(retry.text, /Retry linking/);
  await click(retry, ui.retryLink);
  assert.equal(bridge.entries[ids[0]].profile, 'a');
  assert.equal(requests[1].filter(x => x.method === 'thread/name/set' && x.params.threadId === ids[0]).length, 0);
  assert.equal(requests[1].filter(x => x.method === 'thread/start').length, 2);
  bVisible = true;
  await click(freshMenu, ui.all);
  const bList = sent.at(-1);
  await click(bList, '[b]');
  assert.equal(bridge.entries[ids[1]].profile, 'b');
  await bridge.action('close', ids[1], undefined, false, 'b');
  await click(bList, '[b]');
  await click(sent.at(-1), ui.reopenTopic);
  assert.equal(telegramCalls.filter(x => x.method === 'reopenForumTopic').length, 1);
  assert.equal(bridge.entries[ids[1]].profile, 'b');
  bVisible = false;
  await click(bList, '[b]');
  assert.equal(sent.at(-1).text, ui.sessionRemoved);
  bVisible = true;
  profiles.config.accounts = {b: {login: createHash('sha256').update('expected@example.test').digest('hex')}};
  await click(freshMenu, ui.all);
  assert.match(sent.at(-1).text, /Unavailable profiles b/);
  delete profiles.config.accounts;
  defaultAvailable = false;
  await click(freshMenu, ui.all);
  assert.match(sent.at(-1).text, /Unavailable profiles a/);
  assert.match(sent.at(-1).reply_markup.inline_keyboard[1][0].text, /\[b\]/);
  await bridge.handle({...general, message_thread_id: 102, text: '/status'});
  assert.match(sent.at(-1).text, /belongs to Codex profile a/);
  defaultAvailable = true;
  profiles.config.roots[paths[0]] = 'b';
  await assert.rejects(queueTelegramPrompt(api, id => bridge.socketFor(id), '99', ids[0],
    {chat: {id: group}, message_id: 9992}, 'blocked old topic'), /profile unavailable|validation failed/);
  profiles.config.roots[paths[0]] = 'a';
  const legacy = '44444444-4444-4444-a444-444444444444';
  bridge.creation = {state: 'binding', project: paths[0], thread: legacy, named: true};
  await bridge.save();
  await bridge.newSession();
  const oldRetry = sent.at(-1);
  bridge.creation = {state: 'binding', project: paths[1], thread: legacy, named: true, profile: 'b'};
  await bridge.save();
  await click(oldRetry, ui.retryLink);
  assert.equal(sent.at(-1).text, ui.expiredButton);
  assert.equal(bridge.entries[legacy], undefined);
  bridge.creation = {state: 'binding', project: paths[0], thread: legacy, named: true};
  await bridge.save();
  await click(oldRetry, ui.retryLink);
  assert.equal(bridge.entries[legacy].profile, 'a');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url,
    topicLink(group, bridge.entries[legacy].topicId));
  const other = join(paths[1], 'other');
  await mkdir(other);
  bridge.creation = {state: 'binding', project: other, thread: ids[1], named: false, profile: 'b'};
  await bridge.save();
  const starts = requests[1].filter(x => x.method === 'thread/start').length;
  const names = requests[1].filter(x => x.method === 'thread/name/set').length;
  const topics = telegramCalls.filter(x => x.method === 'createForumTopic').length;
  await bridge.newSession();
  await click(sent.at(-1), ui.retryLink);
  assert.equal(bridge.creation.project, other);
  assert.equal(requests[1].filter(x => x.method === 'thread/start').length, starts);
  assert.equal(requests[1].filter(x => x.method === 'thread/name/set').length, names);
  assert.equal(telegramCalls.filter(x => x.method === 'createForumTopic').length, topics);
});

test('single configured profile keeps forum catalogue and shared offline discovery bounded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-profile-regression-'));
  const socket = join(dir, 'codex.sock'), server = createServer(), wss = new WebSocketServer({server});
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  const id = '44444444-4444-4444-a444-444444444444';
  wss.on('connection', ws => ws.on('message', raw => {
    const {id: requestId, method} = JSON.parse(raw);
    if (method === 'initialized') return;
    ws.send(JSON.stringify({id: requestId, result: method === 'thread/list' ?
      {data: [{id, cwd: dir, updatedAt: 1, status: {type: 'idle'}}], nextCursor: null} :
      method === 'model/list' ? {data: [{model: 'single', defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{reasoningEffort: 'medium'}]}], nextCursor: null} : {}}));
  }));
  const sent = [], group = -1001234567890;
  const profiles = new ProfileRouter({default: 'only', profiles: {only: {socketPath: socket}}});
  const bridge = new ForumBridge({api: async (method, body) => {
    if (method === 'sendMessage') { sent.push(body); return {message_id: sent.length}; }
    return true;
  }, owner: 7, group, tokenId: '99', profiles, dir});
  t.after(() => bridge.close());
  await bridge.panel('all');
  assert.match(sent[0].reply_markup.inline_keyboard[1][0].text, /Codex 44444444/);
  assert.doesNotMatch(sent[0].reply_markup.inline_keyboard[1][0].text, /\[only\]/);
  await bridge.newSession();
  assert.equal(sent.at(-1).text, ui.pickModel);
  let discoveries = 0;
  const offline = new ProfileRouter({default: 'only', profiles: {only: {home: dir}}},
    {discover: async () => { discoveries++; await new Promise(resolve => setTimeout(resolve, 20)); throw Error('offline'); }});
  await Promise.allSettled(Array.from({length: 20}, () => offline.socket('only')));
  assert.equal(discoveries, 1);
});

test('helper records the calling CODEX_HOME profile in private mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-profile-helper-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  for (const name of ['use-this-session', 'profiles.js', 'package.json'])
    await copyFile(new URL(`./${name}`, import.meta.url), join(dir, name));
  const homeA = join(dir, 'a'), homeB = join(dir, 'b');
  await mkdir(homeA);
  await mkdir(homeB);
  const thread = '33333333-3333-4333-a333-333333333333';
  const env = {...process.env, CODEX_HOME: homeB, CODEX_THREAD_ID: thread,
    TELEGRAM_CODEX_PROFILES: JSON.stringify({default: 'a', profiles: {a: {home: homeA}, b: {home: homeB}}})};
  delete env.TELEGRAM_GROUP_ID;
  const result = await execAsync(join(dir, 'use-this-session'), [], {env});
  assert.match(result.stdout, new RegExp(thread));
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.bridge-thread.selection.json'), 'utf8')),
    {profile: 'b', thread});
});

test('private question replies keep the saved profile, including legacy default questions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-profile-questions-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'questions.json');
  const thread = '33333333-3333-4333-a333-333333333333';
  const api = async () => ({message_id: 15});
  const questions = new QuestionReplies(api, file, '99');
  questions.defaultProfile = 'a';
  await questions.publish(thread, 'turn', {id: 'item', questions: [{title: 'Continue?'}]}, 7, undefined, 'b');
  const message = {chat: {id: 7}, reply_to_message: {message_id: 15}, message_id: 16, text: 'yes'};
  let steered = 0;
  const steer = async () => { steered++; };
  const reply = async () => {};
  assert.equal(await questions.answer(message, thread, steer, reply, 'a'), true);
  assert.equal(steered, 0);
  assert.equal(await questions.answer(message, thread, steer, reply, 'b'), true);
  assert.equal(steered, 1);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.items[0].state = 'pending';
  delete saved.items[0].profile;
  await writeFile(file, JSON.stringify(saved));
  const legacy = new QuestionReplies(api, file, '99');
  legacy.defaultProfile = 'a';
  await legacy.load();
  assert.equal(await legacy.answer(message, thread, steer, reply, 'b'), true);
  assert.equal(steered, 1);
  assert.equal(await legacy.answer(message, thread, steer, reply, 'a'), true);
  assert.equal(steered, 2);
});

test('private profiles route and restart on exact sockets while a legacy album waits', {timeout: 10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-private-profiles-'));
  const directory = pathToFileURL(dir + '/');
  const prior = process.env.TELEGRAM_FORWARD_IMAGES;
  process.env.TELEGRAM_FORWARD_IMAGES = 'true';
  t.after(async () => {
    if (prior === undefined) delete process.env.TELEGRAM_FORWARD_IMAGES;
    else process.env.TELEGRAM_FORWARD_IMAGES = prior;
    await rm(dir, {recursive: true, force: true});
  });
  const id = '44444444-4444-4444-a444-444444444444';
  const projects = [join(dir, 'a'), join(dir, 'b')];
  const sockets = [join(dir, 'a.sock'), join(dir, 'b.sock')];
  await Promise.all(projects.map(path => mkdir(path)));
  const resumed = [], queued = [], steered = [], ready = [];
  const servers = [];
  let poll, running;
  for (const [index, socket] of sockets.entries()) {
    const server = createServer(), wss = new WebSocketServer({server});
    servers.push({server, wss});
    wss.on('connection', ws => ws.on('message', raw => {
      const {id: request, method, params} = JSON.parse(raw);
      if (method === 'initialized') return;
      let result = {};
      if (method === 'thread/read') result = {thread: {id, cwd: projects[index]}};
      if (method === 'thread/resume') {
        resumed.push(index);
        result = {thread: {id, cwd: projects[index]}};
      }
      if (method === 'thread/turns/list') result = {data: []};
      if (method === 'thread/queue/add') {
        queued.push([index, params.threadId, params.input[0].type]);
        result = {queuedSubmission: {id: 'queued', clientUserMessageId: params.clientUserMessageId, input: params.input}};
      }
      if (method === 'turn/steer') steered.push(index);
      ws.send(JSON.stringify({id: request, result}));
    }));
    server.listen(socket);
    await once(server, 'listening');
  }
  t.after(async () => {
    if (poll) { poll.reject(new Error('fixture cleanup')); poll = null; }
    await running?.catch(() => {});
    for (const {server, wss} of servers) {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise(resolve => server.close(resolve));
    }
  });
  const profiles = new ProfileRouter({default: 'a', profiles: {
    a: {socketPath: sockets[0]}, b: {socketPath: sockets[1]}, c: {socketPath: join(dir, 'unavailable.sock')}},
    roots: {[projects[0]]: 'a', [projects[1]]: 'b'}});
  const selected = join(dir, '.bridge-thread.selection.json');
  const choose = alias => writeFile(selected, JSON.stringify({profile: alias, thread: id}));
  await choose('b');
  await writeFile(join(dir, '.questions-99.json'), JSON.stringify({bot: '99', items: [{
    chat: 7, topic: null, thread: id, turn: 'old-turn', messageId: 20,
    questionItemId: 'old', question: 'Old?', createdAt: Date.now(), state: 'pending',
  }]}));
  const part = {chat: {id: 7, type: 'private'}, from: {id: 7}, message_id: 30,
    fileId: 'picture', size: 50};
  await writeFile(join(dir, '.offset-99'), JSON.stringify({time: Date.now(), offset: 1,
    pending: [{thread: id, parts: [part], late: false, readyAt: 0}], albums: []}));
  const api = async (method, body) => {
    if (method === 'getUpdates') return new Promise((resolve, reject) => { poll = {resolve, reject}; });
    if (method === 'getFile') return {file_path: 'picture.png', file_size: 50};
    if (method === 'sendMessage') return {message_id: 50};
    return {};
  };
  api.download = async () => Buffer.from(png, 'base64');
  const until = async test => {
    for (let i = 0; i < 150; i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('private profile fixture timed out');
  };
  const send = async message => {
    await until(() => poll);
    const current = poll; poll = null;
    current.resolve([{update_id: Date.now(), message: {chat: {id: 7, type: 'private'},
      from: {id: 7}, message_id: Date.now() % 100000, ...message}}]);
  };
  const start = () => privateProfiles({api, owner: 7, tokenId: '99', botUsername: 'OurBot',
    profiles, initialThread: '', directory, onReady: key => ready.push(key)});
  running = start();
  const stop = async () => {
    await until(() => poll);
    const current = poll; poll = null;
    current.reject(new Error('fixture stop'));
    await assert.rejects(running, /fixture stop/);
  };
  await until(() => ready.includes(`b:${id}`));
  await send({text: 'b message'});
  await until(() => queued.some(([index, , type]) => index === 1 && type === 'text'));
  assert.ok(!queued.some(([index]) => index === 0));
  assert.ok(!resumed.includes(0));
  await send({text: 'answer', reply_to_message: {message_id: 20}});
  await until(() => poll);
  assert.deepEqual(steered, []);
  await choose('a');
  await until(() => ready.includes(`a:${id}`));
  await until(() => poll);
  const tick = poll; poll = null; tick.resolve([]);
  await until(() => queued.some(([index, , type]) => index === 0 && type === 'localImage'));
  assert.ok(!queued.some(([index, , type]) => index === 1 && type === 'localImage'));
  await stop();
  const beforeRestart = ready.filter(key => key === `b:${id}`).length;
  await choose('c');
  running = start();
  await until(() => poll);
  await send({text: 'answer while offline', reply_to_message: {message_id: 20}});
  await until(() => poll);
  assert.deepEqual(steered, []);
  await choose('b');
  await until(() => ready.filter(key => key === `b:${id}`).length > beforeRestart);
  await send({text: 'after restart'});
  await until(() => queued.filter(([index, , type]) => index === 1 && type === 'text').length >= 2);
  await stop();
});
