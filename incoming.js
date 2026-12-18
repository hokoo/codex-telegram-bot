import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { imageType } from './images.js';
import { ui } from './messages.js';

const downloadLimit = 20 * 1024 * 1024;
class TelegramFileTooLarge extends Error {}

const dictationTypes = new Map([
  ['.ogg', 'audio/ogg'], ['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'], ['.mp4', 'audio/mp4'], ['.webm', 'audio/webm'],
]);
export const albumQuietMs = 2000;

function imageFile(message) {
  if (message?.photo?.length) return message.photo.reduce((best, photo) =>
    photo.width * photo.height > best.width * best.height ? photo : best);
  const doc = message?.document;
  if (doc && (/^image\//i.test(doc.mime_type) || /\.(png|jpe?g|gif|webp)$/i.test(doc.file_name))) return doc;
}

function audioFile(message) {
  const doc = message?.document;
  return message?.voice || message?.audio || (/^audio\//i.test(doc?.mime_type) ? doc : undefined);
}

export async function transcribeCodexAudio(bytes, extension, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (extension === '.oga' || extension === '.opus') extension = '.ogg';
  const type = dictationTypes.get(extension);
  if (!type) throw new Error('Unsupported dictation format');
  const authPath = join(home, 'auth.json');
  const {tokens} = JSON.parse(await readFile(authPath, 'utf8'));
  if (typeof tokens?.access_token !== 'string' || !tokens.access_token) throw new Error('Codex login unavailable');
  const headers = {authorization: 'Bearer ' + tokens.access_token, 'user-agent': 'codex-cli'};
  if (typeof tokens.account_id === 'string' && tokens.account_id) headers['ChatGPT-Account-Id'] = tokens.account_id;
  const form = new FormData();
  form.set('file', new Blob([bytes], {type}), 'audio' + extension);
  const response = await fetch('https://chatgpt.com/backend-api/transcribe', {
    method: 'POST', headers, body: form, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Dictation HTTP ' + response.status);
  }
  const {text} = await response.json();
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 64 * 1024)
    throw new Error('Invalid dictation transcript');
  return text.trim();
}

export async function downloadTelegramFile(token, path) {
  const parts = path?.split('/');
  if (!parts?.length || parts.some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid Telegram file path');
  const url = 'https://api.telegram.org/file/bot' + token + '/' + parts.map(encodeURIComponent).join('/');
  const response = await fetch(url, {signal: AbortSignal.timeout(45000), redirect: 'error'});
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Telegram file unavailable');
  }
  if (Number(response.headers.get('content-length')) > downloadLimit) {
    await response.body?.cancel();
    throw new TelegramFileTooLarge();
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > downloadLimit) throw new TelegramFileTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Telegram provides a group ID on each update but no album-complete update.
export function collectUpdate(pending, recentAlbums, message, route, now) {
  const thread = route && !audioFile(message) && (message?.media_group_id || imageFile(message)) && route(message);
  if (!thread) {
    pending.push({message});
    return;
  }
  const group = message.media_group_id && JSON.stringify([message.chat.id, message.message_thread_id || 0,
    message.from.id, message.media_group_id]);
  // Keep just the fields required to authorize, download, answer and acknowledge the message.
  const file = imageFile(message);
  const part = {
    chat: {id: message.chat.id, type: message.chat.type, is_forum: message.chat.is_forum},
    from: {id: message.from.id}, message_thread_id: message.message_thread_id, is_topic_message: message.is_topic_message,
    message_id: message.message_id, caption: message.caption, fileId: file?.file_id, size: file?.file_size,
    reply_to_message: message.reply_to_message && {message_id: message.reply_to_message.message_id},
  };
  const existing = group && pending.find(item => item.group === group && !item.late);
  if (existing) {
    if (!existing.parts.some(previous => previous.message_id === part.message_id)) {
      existing.parts.push(part);
      existing.readyAt = now + albumQuietMs;
    }
    return;
  }
  const late = group && recentAlbums.has(group);
  pending.push({thread, group, parts: [part], late, readyAt: group && !late ? now + albumQuietMs : 0});
}

export function incomingAudio({api, root, route, questions, steer, reply, submit, handle, transcribe, transcriptionReaction}) {
  return async message => {
    const file = audioFile(message);
    if (!file) return handle(message);
    const thread = route(message);
    if (!thread) return;
    const say = text => reply(message, text);
    if (!transcribe && message.reply_to_message && await questions.answer(message, thread, steer(thread), say)) return;

    let dir, path, bytes;
    let stage = 'getFile';
    try {
      if (file.file_size > downloadLimit) throw new TelegramFileTooLarge();
      if (!file.file_id) throw new Error('Invalid audio attachment');
      const info = await api('getFile', {file_id: file.file_id}, {noRetry: true});
      if (info.file_size > downloadLimit) throw new TelegramFileTooLarge();
      stage = 'download';
      bytes = await api.download(info.file_path);
      if (!bytes.length) throw new Error('Empty audio attachment');
      if (route(message) !== thread) return;
      const ext = extname(info.file_path).toLowerCase();
      const suffix = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : message.voice ? '.ogg' : '';
      stage = 'save';
      await mkdir(root, {recursive: true, mode: 0o700});
      dir = await mkdtemp(join(root, 'upload-'));
      path = join(dir, 'audio' + suffix);
      await writeFile(path, bytes, {mode: 0o600});
    } catch (error) {
      const tooLarge = error instanceof TelegramFileTooLarge;
      if (!tooLarge) {
        const code = error?.code ?? error?.cause?.code;
        const detail = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : '';
        console.error(`Telegram audio failed at ${stage} for message ${message.message_id}${detail}.`);
      }
      if (dir) await rm(dir, {recursive: true, force: true});
      if (route(message) === thread) await say(tooLarge ? ui.audioTooLarge : ui.audioInputFailed);
      return;
    }
    if (route(message) !== thread) {
      await rm(dir, {recursive: true, force: true});
      return;
    }
    let transcript;
    if (transcribe) {
      const reacting = transcriptionReaction(message, true);
      try { transcript = await transcribe(bytes, extname(path), thread); }
      catch { /* The original is available for delivery even if dictation fails. */ }
      finally {
        await reacting;
        await transcriptionReaction(message, false);
      }
      if (route(message) !== thread) {
        await rm(dir, {recursive: true, force: true});
        return;
      }
      if (transcript && message.reply_to_message &&
          await questions.answer({...message, text: transcript}, thread, steer(thread), say)) return;
    }
    const prompt = [`Telegram audio saved at ${JSON.stringify(path)}.`];
    if (message.caption?.trim()) prompt.push(message.caption);
    if (transcript) prompt.push('Telegram audio transcription\n' + transcript);
    try {
      await submit(thread, message, prompt.join('\n\n'));
    } catch {
      // The queued prompt may still refer to this path if confirmation was lost.
      if (route(message) === thread) await say(ui.queueFailed);
      return;
    }
    if (transcribe && !transcript && route(message) === thread) await say(ui.audioTranscriptionFailed);
  };
}

export function incomingImages({api, root, route, questions, steer, reply, submit}) {
  if (process.env.TELEGRAM_FORWARD_IMAGES !== 'true') return;
  return {
    route,
    async deliver({thread, parts, late}) {
      parts.sort((a, b) => a.message_id - b.message_id);
      const first = parts[0];
      const allowed = () => {
        const current = route(first);
        return current && (current === thread || first.chat.type === 'private' &&
          !String(thread).includes(':') && !String(current).includes(':') || first.chat.type === 'private' &&
          String(current).split(':')[0] === String(thread).split(':')[0]);
      };
      if (!allowed()) return;
      const say = text => reply(first, text);
      if (late) return say(ui.lateAlbum);
      for (const part of parts) {
        if (part.reply_to_message && await questions.answer(part, thread, steer(thread), say)) return;
      }
      let dir;
      const input = [];
      try {
        if (parts.some(part => !part.fileId || part.size > downloadLimit)) throw new Error('Unsupported attachment');
        await mkdir(root, {recursive: true, mode: 0o700});
        dir = await mkdtemp(join(root, 'upload-'));
        for (const [index, part] of parts.entries()) {
          const info = await api('getFile', {file_id: part.fileId});
          if (info.file_size > downloadLimit) throw new Error('Image too large');
          const bytes = await api.download(info.file_path);
          const path = join(dir, (index + 1) + '.' + imageType(bytes));
          await writeFile(path, bytes, {mode: 0o600});
          if (part.caption?.trim()) input.push({type: 'text', text: part.caption});
          input.push({type: 'localImage', path});
        }
      } catch {
        if (dir) await rm(dir, {recursive: true, force: true});
        if (allowed()) await say(ui.imageInputFailed);
        return;
      }
      if (!allowed()) {
        await rm(dir, {recursive: true, force: true});
        return;
      }
      let copied;
      try {
        copied = await submit(thread, input, parts);
      } catch (error) {
        // An unconfirmed submission may still need its files when the queue runs.
        if (error.definitive) await rm(dir, {recursive: true, force: true});
        if (allowed()) await say(ui.queueFailed);
        return;
      }
      if (copied) await rm(dir, {recursive: true, force: true});
    },
  };
}
