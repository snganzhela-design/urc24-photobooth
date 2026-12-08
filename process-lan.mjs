import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import sharp from 'sharp';

const root = dirname(fileURLToPath(import.meta.url));
const configPath = join(root, 'processing-pair.env');
const assigned = Object.values(networkInterfaces()).flat().filter((ip) => ip.family === 'IPv4' && !ip.internal);
const privateAddress = /^(192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const tailscaleAddress = process.env.PHOTO_PROCESSOR_TAILSCALE_IP?.trim();
if (tailscaleAddress && (!isIPv4(tailscaleAddress) || !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(tailscaleAddress))) {
  throw new Error('Для удалённого подключения укажите IPv4, полученный командой tailscale ip -4');
}
const host = tailscaleAddress ? '127.0.0.1' : process.env.PHOTO_PROCESSOR_HOST
  || assigned.find((ip) => ip.address.startsWith('192.168.'))?.address
  || assigned.find((ip) => privateAddress.test(ip.address))?.address;
if (host !== '127.0.0.1' && (!privateAddress.test(host || '') || !assigned.some((ip) => ip.address === host))) {
  throw new Error('Укажите IPv4 этого ноутбука в PHOTO_PROCESSOR_HOST');
}
const port = Number(process.env.PHOTO_PROCESSOR_PORT || 3778);
const enginePort = Number(process.env.PHOTO_QWEN_PORT || 17850);
const engine = `http://127.0.0.1:${enginePort}`;
const timeLimit = Number(process.env.PHOTO_PROCESSOR_TIMEOUT_MS || 110000);
const portraitSize = 512;
const previous = await readFile(configPath, 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return '';
  throw error;
});
const code = previous.match(/^LAN_PAIR_CODE=([a-f0-9]{48})$/m)?.[1] || randomBytes(24).toString('hex');
const authorization = Buffer.from(`Bearer ${code}`);
const kioskUrl = `http://${tailscaleAddress || host}:${port}`;
const kioskConfig = `AI_PROVIDER=lan\nLAN_PROCESSOR_URL=${kioskUrl}\nLAN_PAIR_CODE=${code}\nLAN_REQUIRE_TAILSCALE=${tailscaleAddress ? 1 : 0}\nSTYLE=color\n`;

const reference = await readFile(join(root, 'assets', 'reference-suit.jpg'));
const suitForModel = await sharp(reference).resize({ width: 420 }).jpeg().toBuffer();
const logoWidth = 89;
const logoHeight = 61;
const logo = await sharp(reference).extract({ left: 330, top: 101, width: logoWidth, height: logoHeight })
  .toColourspace('srgb').removeAlpha().raw().toBuffer();
const badge = Buffer.alloc(logoWidth * logoHeight * 4);
for (let i = 0; i < logoWidth * logoHeight; i++) {
  const [red, green, blue] = logo.subarray(i * 3, i * 3 + 3);
  badge.set([177, 29, 34, Math.min(255, Math.max(0, (red - Math.max(green, blue) - 23) * 3))], i * 4);
}
const badgePng = await sharp(badge, { raw: { width: logoWidth, height: logoHeight, channels: 4 } }).png().toBuffer();
const prompt = [
  'Edit image 1, use image 2 as the official racing suit reference.',
  'Keep the same face, skin tone, eyes, hair, glasses, expression and head position as image 1.',
  'Square full-colour head-and-upper-torso portrait. Show the chest and both shoulders.',
  'Replace the clothes with the white racing suit, with navy-blue collar and panels, shown in image 2.',
  'Keep the dark navy unigeniq.com lettering on the main chest panel. Leave the white upper chest on the viewer’s left blank for the original red URC24 badge.',
  'At 35 percent from the left and 64 percent from the top there must be white suit fabric.',
  'Keep natural skin colour. Use a dark charcoal pit-lane backdrop and soft studio light. Do not add a watermark or other people.',
].join(' ');
const lightning = {
  lora: [{ path: 'models/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors', multiplier: 1 }],
};
const editPrompt = process.env.PHOTO_QWEN_LIGHTNING === '1'
  ? `${prompt} <sd_cpp_extra_args>${JSON.stringify(lightning)}</sd_cpp_extra_args>` : prompt;

let busy = false;
const app = express();
app.use((req, res, next) => {
  const header = Buffer.from(req.get('authorization') || '');
  if (header.length !== authorization.length || !timingSafeEqual(header, authorization)) return res.sendStatus(401);
  next();
});
app.get('/health', async (req, res) => {
  const models = await fetch(`${engine}/v1/models`, { signal: AbortSignal.timeout(2000) })
    .then((response) => response.ok ? response.json() : null).catch(() => null);
  res.json({ ok: true, busy, ready: Boolean(models?.data?.length) });
});
app.post('/edit', express.raw({ type: 'image/jpeg', limit: '2mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.sendStatus(415);
  if (busy) return res.sendStatus(429);
  busy = true;
  const started = Date.now();
  try {
    const guest = await sharp(req.body, { limitInputPixels: 4_000_000 }).resize(portraitSize, portraitSize, { fit: 'cover' }).jpeg().toBuffer();
    const form = new FormData();
    form.append('image[]', new Blob([guest], { type: 'image/jpeg' }), 'guest.jpg');
    form.append('image[]', new Blob([suitForModel], { type: 'image/jpeg' }), 'reference-suit.jpg');
    form.append('prompt', editPrompt);
    form.append('size', `${portraitSize}x${portraitSize}`);
    form.append('n', '1');
    const response = await fetch(`${engine}/v1/images/edits`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(timeLimit), redirect: 'error',
    });
    if (!response.ok) {
      console.error(`Qwen Image Edit: HTTP ${response.status}`);
      return res.sendStatus(502);
    }
    const image = (await response.json()).data?.[0]?.b64_json;
    if (typeof image !== 'string' || !image.length) return res.sendStatus(502);
    const badgeWidth = Math.round(portraitSize * 0.102);
    const emblem = await sharp(badgePng).resize({ width: badgeWidth }).png().toBuffer();
    const finished = await sharp(Buffer.from(image, 'base64'), { limitInputPixels: 4_000_000 })
      .resize(portraitSize, portraitSize, { fit: 'cover' }).toColourspace('srgb')
      .composite([{ input: emblem, left: Math.round(portraitSize * 0.35 - badgeWidth / 2), top: Math.round(portraitSize * 0.606) }])
      .png().toBuffer();
    res.type('png').send(finished);
    console.log(`Кадр обработан за ${Math.round((Date.now() - started) / 1000)} с`);
  } catch (error) {
    console.error(`Обработка не завершена: ${error?.cause?.code || error.name}`);
    res.sendStatus(error.name === 'TimeoutError' ? 504 : 502);
  } finally {
    busy = false;
  }
});

await writeFile(configPath, kioskConfig, { mode: 0o600 });
app.listen(port, host, () => console.log(`Адрес для киоска ${kioskUrl}. Настройки второго ноутбука: ${configPath}`));
