import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { imageType } from './images.js';
import { ui } from './messages.js';

const downloadLimit = 20 * 1024 * 1024;
export const albumQuietMs = 2000;

function imageFile(message) {
  if (message?.photo?.length) return message.photo.reduce((best, photo) =>
    photo.width * photo.height > best.width * best.height ? photo : best);
  const doc = message?.document;
  if (doc && (/^image\//i.test(doc.mime_type) || /\.(png|jpe?g|gif|webp)$/i.test(doc.file_name))) return doc;
}

export async function downloadTelegramFile(token, path) {
  const parts = path?.split('/');
  if (!parts?.length || parts.some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid Telegram file path');
  const url = 'https://api.telegram.org/file/bot' + token + '/' + parts.map(encodeURIComponent).join('/');
  const response = await fetch(url, {signal: AbortSignal.timeout(45000), redirect: 'error'});
  if (!response.ok || Number(response.headers.get('content-length')) > downloadLimit) {
    await response.body?.cancel();
    throw new Error('Telegram file unavailable or too large');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > downloadLimit) throw new Error('Telegram file too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Telegram provides a group ID on each update but no album-complete update.
export function collectUpdate(pending, recentAlbums, message, route, now) {
  const thread = route && (message?.media_group_id || imageFile(message)) && route(message);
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

export function incomingImages({api, root, route, questions, steer, reply, submit, acknowledge}) {
  if (process.env.TELEGRAM_FORWARD_IMAGES !== 'true') return;
  return {
    route,
    async deliver({thread, group, parts, late}) {
      parts.sort((a, b) => a.message_id - b.message_id);
      const first = parts[0];
      const allowed = () => {
        const current = route(first);
        return current && (first.chat.type === 'private' || current === thread);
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
        copied = await submit(thread, input, 'telegram:' + (group || JSON.stringify([first.chat.id, first.message_id])));
      } catch (error) {
        // An unconfirmed submission may still need its files when the queue runs.
        if (error.definitive) await rm(dir, {recursive: true, force: true});
        if (allowed()) await say(ui.queueFailed);
        return;
      }
      if (copied) await rm(dir, {recursive: true, force: true});
      for (const part of parts) await acknowledge(part);
    },
  };
}
