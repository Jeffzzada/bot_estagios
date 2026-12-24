import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ImageOcrSettings } from '../config/types.js';
import { emitRuntimeLog } from './runtime-monitor.js';

const execFileAsync = promisify(execFile);

const DEFAULT_GEMINI_OCR_MODEL = 'gemini-2.5-flash';

const GEMINI_JOB_EXTRACTION_PROMPT = [
  'Você é um transcritor fiel de artes/prints de vagas de estágio e emprego.',
  'Extraia TODO o texto relevante desta imagem de vaga em português do Brasil, sem inventar dados que não estejam visíveis.',
  'Responda apenas com texto simples (sem markdown ```), usando estes rótulos quando a informação existir na imagem:',
  'Título: <cargo ou título da vaga>',
  'Empresa: <nome da empresa, se visível>',
  'Cursos: <cursos ou áreas aceitas, se visíveis>',
  'Local: <cidade/estado e modalidade presencial, híbrido ou remoto>',
  'Bolsa: <valor da bolsa-auxílio ou salário, se visível>',
  'Benefícios: <benefícios listados, se visíveis>',
  'Horário: <carga horária ou turno, se visível>',
  'Requisitos: <requisitos ou atividades resumidos>',
  'Candidatar-se: <copie exatamente o e-mail, assunto do e-mail, número de WhatsApp/telefone ou link exibido na imagem>',
  'Se a imagem não contiver texto legível de vaga, responda apenas o texto visível ou vazio.',
].join('\n');

export interface ImageOcrResult {
  text: string;
  provider: 'gemini' | 'tesseract' | 'ocrspace';
}

export class ImageOcrUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageOcrUnavailableError';
  }
}

function guessExtensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('webp')) return '.webp';
  return '.jpg';
}

export async function extractTextWithGeminiVision(params: {
  buffer: Buffer;
  mimeType: string;
  apiKey: string;
  model?: string;
}): Promise<string> {
  const model = (params.model || DEFAULT_GEMINI_OCR_MODEL).trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(params.apiKey.trim())}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: GEMINI_JOB_EXTRACTION_PROMPT },
            {
              inline_data: {
                mime_type: params.mimeType || 'image/jpeg',
                data: params.buffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 1024,
      },
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Gemini Vision HTTP ${response.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`);
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  const extracted =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('\n')
      .trim() ?? '';

  if (!extracted) {
    throw new Error('Gemini Vision não retornou texto legível para esta imagem.');
  }
  return extracted;
}

async function runTesseractCommand(imagePath: string, langArgs: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'tesseract',
    [imagePath, 'stdout', ...langArgs, '--psm', '6'],
    {
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  return String(stdout ?? '').trim();
}

export async function extractTextWithLocalTesseract(
  buffer: Buffer,
  mimeType: string,
): Promise<string | null> {
  const tmpFile = path.join(
    os.tmpdir(),
    `estagiobot-ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${guessExtensionFromMime(mimeType)}`,
  );

  try {
    await fs.writeFile(tmpFile, buffer);
    try {
      const text = await runTesseractCommand(tmpFile, ['-l', 'por+eng']);
      if (text) return text;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      // Retry with default language pack if Portuguese traineddata is not installed yet
      try {
        const fallback = await runTesseractCommand(tmpFile, []);
        if (fallback) return fallback;
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
}

export async function extractTextWithOcrSpace(params: {
  buffer: Buffer;
  mimeType: string;
  apiKey: string;
}): Promise<string> {
  const form = new URLSearchParams();
  form.set('apikey', params.apiKey.trim());
  form.set('language', 'por');
  form.set('isOverlayRequired', 'false');
  form.set('OCREngine', '2');
  form.set(
    'base64Image',
    `data:${params.mimeType || 'image/jpeg'};base64,${params.buffer.toString('base64')}`,
  );

  const response = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(25_000),
  });

  if (!response.ok) {
    throw new Error(`OCR.space HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    IsErroredOnProcessing?: boolean;
    ErrorMessage?: string[] | string;
    ParsedResults?: Array<{ ParsedText?: string }>;
  };
  if (data.IsErroredOnProcessing) {
    const msg = Array.isArray(data.ErrorMessage)
      ? data.ErrorMessage.join('; ')
      : String(data.ErrorMessage ?? 'erro desconhecido');
    throw new Error(`OCR.space falhou: ${msg}`);
  }

  const text = (data.ParsedResults ?? [])
    .map((r) => r.ParsedText ?? '')
    .join('\n')
    .trim();
  if (!text) {
    throw new Error('OCR.space não encontrou texto legível na imagem.');
  }
  return text;
}

/**
 * Extracts job text from an image buffer using a zero-native-dependency cascade:
 * 1) Gemini Vision API (best for stylized Instagram/LinkedIn flyers)
 * 2) Local `tesseract` CLI (free offline fallback — works on Termux via `pkg install tesseract tesseract-data-por`)
 * 3) OCR.space API (optional free key)
 */
export async function extractJobTextFromImage(params: {
  buffer: Buffer;
  mimeType?: string;
  settings?: ImageOcrSettings;
  env?: NodeJS.ProcessEnv;
}): Promise<ImageOcrResult> {
  const mimeType = params.mimeType?.trim() || 'image/jpeg';
  const env = params.env ?? process.env;
  const geminiKey = (params.settings?.geminiApiKey || env.GEMINI_API_KEY || '').trim();
  const geminiModel = (params.settings?.geminiModel || env.GEMINI_OCR_MODEL || DEFAULT_GEMINI_OCR_MODEL).trim();
  const ocrSpaceKey = (params.settings?.ocrSpaceApiKey || env.OCR_SPACE_API_KEY || '').trim();
  const errors: string[] = [];

  if (geminiKey) {
    try {
      const text = await extractTextWithGeminiVision({
        buffer: params.buffer,
        mimeType,
        apiKey: geminiKey,
        model: geminiModel,
      });
      emitRuntimeLog('info', `🖼️ [OCR] Texto extraído da imagem via Gemini Vision (${text.length} chars).`);
      return { text, provider: 'gemini' };
    } catch (err) {
      errors.push((err as Error).message);
      emitRuntimeLog('warn', `⚠️ [OCR] Gemini Vision falhou: ${(err as Error).message}`);
    }
  }

  const tesseractText = await extractTextWithLocalTesseract(params.buffer, mimeType);
  if (tesseractText && tesseractText.length >= 10) {
    emitRuntimeLog('info', `🖼️ [OCR] Texto extraído da imagem via Tesseract local (${tesseractText.length} chars).`);
    return { text: tesseractText, provider: 'tesseract' };
  }

  if (ocrSpaceKey) {
    try {
      const text = await extractTextWithOcrSpace({
        buffer: params.buffer,
        mimeType,
        apiKey: ocrSpaceKey,
      });
      emitRuntimeLog('info', `🖼️ [OCR] Texto extraído da imagem via OCR.space (${text.length} chars).`);
      return { text, provider: 'ocrspace' };
    } catch (err) {
      errors.push((err as Error).message);
      emitRuntimeLog('warn', `⚠️ [OCR] OCR.space falhou: ${(err as Error).message}`);
    }
  }

  const reasonSuffix = errors.length > 0 ? ` (${errors.join(' | ')})` : '';
  throw new ImageOcrUnavailableError(
    `Não consegui ler o texto da imagem automaticamente${reasonSuffix}. ` +
      `Configure uma chave gratuita do Gemini (Painel Web → Template & Disparo ou GEMINI_API_KEY no .env) ` +
      `OU instale o Tesseract no Termux: pkg install -y tesseract tesseract-data-por`,
  );
}
