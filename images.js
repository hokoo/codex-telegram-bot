import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ui } from './messages.js';
import { formatMarkdown } from './markdown.js';

const photoLimit = 10 * 1024 * 1024;
const fileLimit = 50 * 1024 * 1024;

// Preserve literal examples while extracting explicit Markdown image embeds.
function parseReply(text) {
  const embeds = [];
  let fence;
  const lines = text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      return line;
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return line;
    // Skip escapes and inline code. Destinations support angle brackets, escaped
    // punctuation, parenthesized filenames and an optional Markdown title.
    const tokens = /\\[\\!`]|(`+)(?!`).*?\1(?!`)|!\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^>]+)>|((?:\\.|[^\s()\\]|\((?:\\.|[^()\\])*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
    let surrounding = '', end = 0;
    const rendered = line.replace(tokens, (raw, code, alt, angle, bare, start) => {
      if (alt === undefined) return raw;
      const src = (angle ?? bare).replace(/\\([\\() ])/g, '$1');
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src) && !/^https?:\/\//i.test(src)) return raw;
      alt = alt.replace(/\\([\[\]\\])/g, '$1');
      embeds.push({src, raw, alt});
      surrounding += line.slice(end, start);
      end = start + raw.length;
      return alt;
    });
    // Remove image-only lines. Long labels need ordinary text delivery.
    if (end && !(surrounding + line.slice(end)).trim() && rendered.length <= 1024) return null;
    return rendered;
  });
  const prose = lines.filter(line => line !== null).join('\n');
  return {embeds, text: embeds.length && !prose.trim() ? '' : prose};
}

async function imageFile(path) {
  if (!isAbsolute(path) || !(await stat(path)).isFile()) throw new Error('Expected an image file');
  const blob = await openAsBlob(path);
  if (!blob.size || blob.size > fileLimit) throw new Error('Unsupported image size');
  return Buffer.from(await blob.arrayBuffer());
}

async function projectImage(path, cwd) {
  if (!cwd || !isAbsolute(cwd)) throw new Error('No session working directory');
  const root = await realpath(cwd);
  const file = await realpath(resolve(root, path));
  const subpath = relative(root, file);
  if (subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath))
    throw new Error('Image outside session working directory');
  return imageFile(file);
}

async function generatedImage(item) {
  if (item.result) {
    // Older daemons include the base64 payload directly in the notification.
    const data = item.result.replace(/^data:image\/[\w.+-]+;base64,/i, '');
    if (data.length <= 4 * Math.ceil(fileLimit / 3)) return Buffer.from(data, 'base64');
  }
  if (item.savedPath) return imageFile(item.savedPath);
  throw new Error('No generated image payload available');
}

// Wait for the reply's caption without keeping an entire gallery's base64 in memory.
export class GeneratedImages {
  items = [];
  inlineSize = 0;
  directory = null;

  async add({result, savedPath}) {
    if (result && this.inlineSize + result.length > photoLimit) {
      try {
        const bytes = await generatedImage({result, savedPath});
        this.directory ??= await mkdtemp(join(tmpdir(), 'codex-telegram-images-'));
        const path = join(this.directory, String(this.items.length));
        await writeFile(path, bytes, {mode: 0o600});
        savedPath = path;
      } catch (error) {
        console.error(`Could not stage a Codex image: ${error.message}`);
      }
      result = undefined;
    }
    this.inlineSize += result?.length || 0;
    this.items.push({result, savedPath});
  }

  async clear() {
    this.items = [];
    this.inlineSize = 0;
    if (this.directory) await rm(this.directory, {recursive: true, force: true});
    this.directory = null;
  }
}

export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  throw new Error('Unsupported image format');
}

async function attachment(source, cwd) {
  if (source.src && /^https?:\/\//i.test(source.src))
    return {key: source.src, type: 'photo', media: source.src, alt: source.alt};
  const bytes = source.src ? await projectImage(source.src, cwd) : await generatedImage(source);
  if (bytes.length > fileLimit) throw new Error('Unsupported image size');
  const format = imageType(bytes);
  const photo = bytes.length <= photoLimit && (format === 'png' || format === 'jpeg');
  return {
    key: createHash('sha256').update(bytes).digest('hex'),
    type: photo ? 'photo' : 'document',
    media: new File([bytes], 'image.' + format, {type: 'image/' + format}),
    alt: source.alt,
  };
}

function upload(api, target, batch, caption) {
  const body = new FormData();
  for (const [key, value] of Object.entries(target)) body.set(key, String(value));
  const media = batch.map(({type, media, alt}, index) => {
    const key = batch.length === 1 ? type : 'image' + index;
    const label = caption ? (index === 0 ? caption.text : '') : alt;
    const entry = {type, media};
    if (label && label.length <= 1024) {
      entry.caption = label;
      if (index === 0 && caption?.entities.length) entry.caption_entities = caption.entities;
    }
    if (media instanceof File) {
      body.set(key, media);
      entry.media = 'attach://' + key;
    } else if (batch.length === 1) body.set(key, media);
    return entry;
  });
  let method = 'sendMediaGroup';
  if (batch.length > 1) body.set('media', JSON.stringify(media));
  else {
    method = media[0].type === 'photo' ? 'sendPhoto' : 'sendDocument';
    if (media[0].caption) body.set('caption', media[0].caption);
    if (media[0].caption_entities) body.set('caption_entities', JSON.stringify(media[0].caption_entities));
  }
  return api(method, body, {noRetry: true});
}

// An entire rejected album can contain one bad photo. Isolate it only when
// Telegram explicitly rejected the media, never after an ambiguous response.
async function sendBatch(api, destination, batch, caption, deliver) {
  const target = destination();
  if (!target) return;
  try {
    await upload(api, target, batch, caption);
  } catch (error) {
    if (error.definitive && /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|failed to send message #|wrong (?:file|type)|failed to get HTTP URL/i.test(error.message)) {
      if (batch.length > 1) {
        for (const [index, item] of batch.entries())
          await sendBatch(api, destination, [item], index === 0 ? caption : undefined, deliver);
        return;
      }
      const [item] = batch;
      if (item.type === 'photo' && item.media instanceof File)
        return sendBatch(api, destination, [{...item, type: 'document'}], caption, deliver);
    }
    console.error(`Could not forward Codex media: ${error.message}`);
    if (destination()) await deliver([caption?.source, ui.imageUnavailable].filter(Boolean).join('\n'));
  }
}

export function imageForwarder(api, destination, enabled = process.env.TELEGRAM_FORWARD_IMAGES === 'true') {
  if (!enabled) return;
  const sent = new Set();
  let lastThread, lastTurn;
  return async (text, generated, thread, turn, cwd, deliver) => {
    if (!destination()) return;
    if (thread !== lastThread || turn !== lastTurn) {
      sent.clear();
      lastThread = thread;
      lastTurn = turn;
    }
    const reply = parseReply(text);
    if (!generated.length && !reply.embeds.length) {
      if (text) await deliver(text);
      return;
    }
    let caption = reply.text ? {source: reply.text, ...formatMarkdown(reply.text)} : undefined;
    if (caption?.text.length > 1024) {
      await deliver(caption.source);
      caption = undefined;
    }
    let batch = [];
    const flush = async () => {
      await sendBatch(api, destination, batch, caption, deliver);
      batch = [];
      caption = undefined;
    };
    const errors = [];
    for (const source of [...reply.embeds, ...generated]) {
      if (!destination()) return;
      let item;
      try {
        item = await attachment(source, cwd);
      } catch (error) {
        console.error(`Could not load a Codex image: ${error.message}`);
        errors.push(source.raw || ui.imageUnavailable);
        continue;
      }
      if (sent.has(item.key)) continue;
      if (batch.length && batch[0].type !== item.type) await flush();
      // An unconfirmed upload may already be visible in Telegram.
      sent.add(item.key);
      batch.push(item);
      if (batch.length === 10) await flush();
    }
    if (!destination()) return;
    if (batch.length) await flush();
    else if (caption) await deliver(caption.source);
    if (errors.length && destination()) {
      const unavailable = errors.filter(text => text !== ui.imageUnavailable);
      await deliver([ui.imageUnavailable, ...unavailable].join('\n'));
    }
  };
}
