import { Image, OffscreenCanvas, platform, signal, Storage } from 'nsh';

const IMAGE_KEY = 'yuri.desktop.chatBackground.image';
const OPACITY_KEY = 'yuri.desktop.chatBackground.opacity';
export const MAX_CHAT_BACKGROUND_BYTES = 20 * 1024 * 1024;
const MAX_STORED_LENGTH = 1.5 * 1024 * 1024;
const DEFAULT_OPACITY = 20;

export const customChatBackground = signal('');
export const customChatOpacity = signal(DEFAULT_OPACITY);

function validSize(width: number, height: number): boolean {
  if (width > 8192 || height > 8192 || width * height > 8192 * 4320) throw new Error('image_dimensions');
  return width > 0 && height > 0;
}

function pngLength(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452 ||
    !validSize(view.getUint32(16), view.getUint32(20))) throw new Error('invalid_image');
  let offset = 33;
  let written = offset;
  let hasData = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const end = offset + length + 12;
    if (end > bytes.length) break;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'IHDR') break;
    if (type === 'IDAT' && length) hasData = true;
    if (type !== 'tEXt' && type !== 'iTXt' && type !== 'zTXt' && type !== 'tIME' && type !== 'pADd') {
      if (written !== offset) bytes.copyWithin(written, offset, end);
      written += end - offset;
    }
    if (type === 'IEND') {
      if (!hasData || length || view.getUint32(written - 4) !== 0xae426082) break;
      return written;
    }
    offset = end;
  }
  throw new Error('invalid_image');
}

function validHeader(bytes: Uint8Array): boolean {
  const byte = (i: number) => bytes[i];
  const big = (i: number) => byte(i) * 256 + byte(i + 1);
  const little = (i: number) => byte(i) + byte(i + 1) * 256;
  const tag = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) if (byte(start + i) !== value.charCodeAt(i)) return false;
    return true;
  };
  if (tag(0, '\xff\xd8\xff')) {
    if (!bytes.subarray(-12).some((value, index, tail) => value === 255 && tail[index + 1] === 217)) return false;
    let i = 2;
    while (byte(i) === 255) {
      while (byte(i) === 255) i++;
      const marker = byte(i++);
      const size = big(i);
      if (size < 2 || i + size > bytes.length || marker === 0xda) return false;
      if (marker >= 0xc0 && marker <= 0xc3) return size >= 8 && validSize(big(i + 5), big(i + 3));
      i += size;
    }
    return false;
  }
  if (!tag(0, 'RIFF') || !tag(8, 'WEBP') || little(4) + little(6) * 65536 !== bytes.length - 8) return false;
  switch (String.fromCharCode(byte(12), byte(13), byte(14), byte(15))) {
    case 'VP8 ':
      return tag(23, '\x9d\x01\x2a') && validSize(little(26) & 16383, little(28) & 16383);
    case 'VP8L':
      return bytes.length > 25 && byte(20) === 47 && validSize((little(21) & 16383) + 1, ((little(22) >> 6) | ((byte(24) & 15) << 10)) + 1);
    case 'VP8X':
      return bytes.length > 30 && !(byte(20) & 2) && validSize(little(24) + byte(26) * 65536 + 1, little(27) + byte(29) * 65536 + 1);
    default:
      return false;
  }
}

function inspectImage(bytes: Buffer) {
  if (bytes.length >= 8 && new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0) === 0x89504e47 &&
    bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    return { format: 'png', length: pngLength(bytes) };
  }
  if (!validHeader(bytes)) throw new Error('invalid_image');
  return { format: bytes[0] === 255 ? 'jpeg' : 'webp', length: bytes.length };
}

function encodeImage(bytes: Buffer): string {
  const { format, length } = inspectImage(bytes);
  const dataUrl = `data:image/${format};base64,${bytes.toString('base64', 0, length)}`;
  if (platform.os !== 'windows') return dataUrl;
  try {
    const materializedDataUrl = decodeURIComponent(dataUrl);
    return materializedDataUrl;
  } catch {
    throw new Error('image_processing_failed');
  }
}

async function imageSize(src: string) {
  const size = await Image.getSize(src).catch(() => null);
  if (!size || !validSize(size.width, size.height)) throw new Error('invalid_image');
  return size;
}

async function prepareImage(file: Blob): Promise<string> {
  if (file.size > MAX_CHAT_BACKGROUND_BYTES) throw new Error('image_too_large');
  if (!file.size) throw new Error('invalid_image');
  const src = encodeImage(Buffer.from(await file.arrayBuffer()));
  const size = await imageSize(src);
  if (src.length <= MAX_STORED_LENGTH) return src;
  try {
    let scale = Math.min(1, 1600 / Math.max(size.width, size.height));
    for (let attempt = 0; attempt < 3; attempt++) {
      const width = Math.max(1, Math.floor(size.width * scale));
      const height = Math.max(1, Math.floor(size.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d').drawImage(src, 0, 0, width, height);
      const blob = await canvas.convertToBlob({ scale: 1 });
      if (22 + Math.ceil(blob.size / 3) * 4 <= MAX_STORED_LENGTH) {
        const result = encodeImage(Buffer.from(await blob.arrayBuffer()));
        const decoded = await imageSize(result);
        if (decoded.width !== width || decoded.height !== height) break;
        return result;
      }
      scale = attempt === 0
        ? scale * Math.min(0.75, Math.sqrt(1024 * 1024 / blob.size))
        : Math.min(scale * 0.75, 512 / Math.max(size.width, size.height));
    }
  } catch {
    throw new Error('image_processing_failed');
  }
  throw new Error('image_processing_failed');
}

async function validateStoredImage(src: string): Promise<void> {
  try {
    const prefix = /^data:image\/(png|jpeg|webp);base64,/.exec(src);
    if (!prefix) throw new Error();
    const encoded = src.slice(prefix[0].length);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || inspectImage(bytes).format !== prefix[1]) throw new Error();
    await imageSize(src);
  } catch {
    throw new Error('invalid_image');
  }
}

let pending = Promise.resolve();
let loading: Promise<void> | undefined;
let listening = false;

function enqueue(operation: () => Promise<void>): Promise<void> {
  const result = pending.then(operation);
  pending = result.catch(() => {});
  return result;
}

function opacity(percent: number): number {
  return Number.isFinite(percent) ? Math.min(60, Math.max(5, Math.round(percent))) : DEFAULT_OPACITY;
}

async function refresh(key?: string | null): Promise<void> {
  if (!key || key === OPACITY_KEY) {
    const value = await Storage.getItem(OPACITY_KEY);
    customChatOpacity.set(value ? opacity(Number(value)) : DEFAULT_OPACITY);
  }
  if (!key || key === IMAGE_KEY) {
    const src = await Storage.getItem(IMAGE_KEY);
    if (src && src.length > MAX_STORED_LENGTH) throw new Error('invalid_image');
    if (src) await validateStoredImage(src);
    customChatBackground.set(src ?? '');
  }
}

export function loadCustomChatBackground(): Promise<void> {
  if (platform.os !== 'windows' && platform.os !== 'macos') return Promise.resolve();
  if (!listening) {
    Storage.on('change', ({ key }) => {
      if (!key || key === IMAGE_KEY || key === OPACITY_KEY) void enqueue(() => refresh(key));
    });
    listening = true;
  }
  return loading ??= enqueue(() => refresh()).catch(error => {
    loading = undefined;
    throw error;
  });
}

export function clearCustomChatBackground(): Promise<void> {
  return enqueue(async () => {
    await Storage.removeItem(IMAGE_KEY);
    customChatBackground.set('');
  });
}

export function setCustomChatBackgroundFile(file: Blob): Promise<void> {
  return enqueue(async () => {
    const src = await prepareImage(file);
    await Storage.setItem(IMAGE_KEY, src);
    customChatBackground.set(src);
  });
}

export function setCustomChatOpacity(percent: number): Promise<void> {
  return enqueue(async () => {
    const next = opacity(percent);
    await Storage.setItem(OPACITY_KEY, String(next));
    customChatOpacity.set(next);
  });
}