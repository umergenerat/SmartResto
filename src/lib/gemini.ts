import { GoogleGenAI, Type } from '@google/genai';
import { Meal, DishEvaluation } from '../types';
import * as xlsx from 'xlsx';

const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-2.5-flash-lite',
  'gemini-1.5-flash'
];

export function cleanApiKey(rawKey?: string): string {
  const cleaned = (rawKey || '')
    .replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '')
    .trim();
  if (cleaned) return cleaned;

  const envKey = typeof process !== 'undefined' ? (process.env?.GEMINI_API_KEY || '') : '';
  if (envKey && envKey !== 'undefined' && envKey !== 'null') {
    return envKey.trim();
  }
  return '';
}

function extractRawErrorDetails(error: any): { status?: number; message: string; codeText?: string } {
  let status: number | undefined = typeof error?.status === 'number' ? error.status : undefined;
  let message: string = typeof error?.message === 'string' ? error.message : String(error || '');
  let codeText: string | undefined;

  if (message.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(message);
      const inner = parsed?.error || parsed;
      if (typeof inner?.code === 'number' && !status) status = inner.code;
      if (typeof inner?.status === 'string') codeText = inner.status;
      if (typeof inner?.message === 'string') message = inner.message;
    } catch {
      // Keep original message
    }
  }
  return { status, message, codeText };
}

function isAuthError(error: any): boolean {
  const { status, message, codeText } = extractRawErrorDetails(error);
  const lower = message.toLowerCase();
  if (status === 401 || status === 403) return true;
  if (codeText === 'UNAUTHENTICATED' || codeText === 'PERMISSION_DENIED') return true;
  if (
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('permission denied') ||
    lower.includes('referrer blocked') ||
    lower.includes('api_key_http_referrer_blocked')
  ) {
    return true;
  }
  return false;
}

export function formatGeminiError(error: any): Error {
  const { status, message } = extractRawErrorDetails(error);
  const lower = message.toLowerCase();

  if (
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    (status === 400 && lower.includes('api key'))
  ) {
    return new Error(
      'مفتاح API غير صالح. تأكد من نسخه كاملاً من Google AI Studio بدون مسافات أو أحرف ناقصة (يبدأ عادةً بـ AIzaSy).'
    );
  }

  if (lower.includes('referrer') || lower.includes('api_key_http_referrer_blocked')) {
    return new Error(
      'مفتاح API مقيد بنطاق موقع معين (HTTP Referrer). قم بإزالة قيود النطاق أو السماح بهذا الموقع من إعدادات المفتاح.'
    );
  }

  if (status === 401 || status === 403 || lower.includes('permission denied')) {
    return new Error(
      'مفتاح API مرفوض أو لا يملك صلاحية الوصول (403). تأكد من تفعيل Generative Language API في Google AI Studio / Google Cloud.'
    );
  }

  if (status === 429 || lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('rate limit')) {
    return new Error(
      'تم تجاوز حد الطلبات المسموح به لمفتاح API حالياً (429). انتظر قليلاً ثم أعد المحاولة أو راجع حصتك في Google AI Studio.'
    );
  }

  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network error') ||
    lower.includes('load failed') ||
    lower.includes('err_internet')
  ) {
    return new Error(
      'تعذر الاتصال بخوادم Google Gemini. تأكد من اتصال الإنترنت أو عدم حجب الشبكة لخدمة Google AI.'
    );
  }

  if (lower.includes('mime') || lower.includes('unsupported') || lower.includes('unable to process input image')) {
    return new Error(
      'تعذر قراءة صيغة الصورة المرفوعة. جرّب التقاط الصورة بصيغة JPG أو PNG أو تصغير حجمها.'
    );
  }

  if (lower.includes('safety') || lower.includes('blocked')) {
    return new Error('تم حجب الاستجابة بسبب سياسة المحتوى. جرّب صورة أوضح للطبق.');
  }

  if (status === 404 || lower.includes('not found')) {
    return new Error(
      'نموذج الذكاء الاصطناعي غير متاح حالياً لهذا المفتاح (404). تحقق من صلاحيات مفتاحك في Google AI Studio.'
    );
  }

  return new Error(
    message ? `حدث خطأ أثناء التحليل: ${message}` : 'حدث خطأ غير متوقع أثناء التحليل.'
  );
}

function parseJsonSafely<T = any>(rawText: string): T {
  const trimmed = (rawText || '').trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(stripped) as T;
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1)) as T;
    }
    throw new Error('تعذر قراءة استجابة الذكاء الاصطناعي كبيانات JSON صالحة.');
  }
}

function inferImageMimeType(file: File): string {
  const raw = (file.type || '').toLowerCase().trim();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (raw.startsWith('image/')) return raw;

  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.heif')) return 'image/heif';
  return 'image/jpeg';
}

export interface PreparedImage {
  data: string;
  mimeType: string;
}

async function readFileAsBase64(file: File): Promise<PreparedImage & { dataUrl: string }> {
  const mimeType = inferImageMimeType(file);

  // Attempt 1: FileReader.readAsDataURL
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        if (result.includes(',')) {
          resolve(result);
        } else {
          reject(new Error('empty data URL'));
        }
      };
      reader.onerror = () => reject(reader.error || new Error('FileReader error'));
      reader.readAsDataURL(file);
    });
    const commaIdx = dataUrl.indexOf(',');
    return {
      dataUrl,
      data: dataUrl.slice(commaIdx + 1),
      mimeType
    };
  } catch (frErr: any) {
    // Attempt 2: file.arrayBuffer() fallback for mobile WebViews / content:// URIs
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      const base64 = btoa(bin);
      return {
        dataUrl: `data:${mimeType};base64,${base64}`,
        data: base64,
        mimeType
      };
    } catch (abErr: any) {
      const reason = frErr?.message || abErr?.message || '';
      throw new Error(
        `فشل في قراءة الملف من الجهاز${reason ? ` (${reason})` : ''}. أعد اختيار الصورة وحاول مباشرة.`
      );
    }
  }
}

/**
 * Reads the file immediately into memory, then resizes/normalizes it via canvas
 * to a compact JPEG (<= 1280px) so it never depends on stale file handles later.
 */
export async function prepareImageForGemini(file: File): Promise<PreparedImage> {
  const raw = await readFileAsBase64(file);

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return { data: raw.data, mimeType: raw.mimeType };
  }

  return new Promise((resolve) => {
    const img = new Image();

    img.onload = () => {
      try {
        const maxDim = 1280;
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;

        if (!width || !height) {
          resolve({ data: raw.data, mimeType: raw.mimeType });
          return;
        }

        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ data: raw.data, mimeType: raw.mimeType });
          return;
        }

        // Fill white background before drawing so transparent PNGs convert cleanly to JPEG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const jpegUrl = canvas.toDataURL('image/jpeg', 0.86);
        const commaIdx = jpegUrl.indexOf(',');
        if (commaIdx === -1) {
          resolve({ data: raw.data, mimeType: raw.mimeType });
          return;
        }
        resolve({
          data: jpegUrl.slice(commaIdx + 1),
          mimeType: 'image/jpeg'
        });
      } catch {
        resolve({ data: raw.data, mimeType: raw.mimeType });
      }
    };

    img.onerror = () => {
      resolve({ data: raw.data, mimeType: raw.mimeType });
    };

    img.src = raw.dataUrl;
  });
}

async function generateWithModelFallback(
  ai: GoogleGenAI,
  buildRequest: (model: string) => any,
  onProgress?: (msg: string) => void
): Promise<{ text: string; model: string }> {
  let lastError: any = null;

  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    try {
      if (i > 0) {
        onProgress?.(`جاري المحاولة بنموذج بديل (${model})...`);
      }
      const response = await ai.models.generateContent(buildRequest(model));
      const text = response?.text;
      if (!text || !text.trim()) {
        throw new Error('لم يتم إرجاع أي نص من النموذج.');
      }
      return { text, model };
    } catch (err: any) {
      lastError = err;
      if (isAuthError(err)) {
        throw formatGeminiError(err);
      }
    }
  }

  throw formatGeminiError(lastError);
}

export const testGeminiApiKey = async (rawApiKey: string): Promise<{ model: string }> => {
  const apiKey = cleanApiKey(rawApiKey);
  if (!apiKey) {
    throw new Error('الرجاء إدخال مفتاح API أولاً.');
  }
  const ai = new GoogleGenAI({ apiKey });
  const result = await generateWithModelFallback(ai, (model) => ({
    model,
    contents: 'Reply with OK',
    config: { maxOutputTokens: 16 }
  }));
  return { model: result.model };
};

export const analyzeMenuDocument = async (
  file: File,
  rawApiKey: string,
  onProgress?: (msg: string) => void
): Promise<Meal[]> => {
  const apiKey = cleanApiKey(rawApiKey);
  if (!apiKey) {
    throw new Error('الرجاء توفير مفتاح API في الإعدادات.');
  }

  onProgress?.('جاري معالجة الملف...');
  const ai = new GoogleGenAI({ apiKey });

  const prompt = `
    أنت خبير في الإطعام الجماعي والمقاصف.
    يحتوي الملف المرفق على قوائم الوجبات (Menus) بالإضافة إلى جدول/قوائم تفصل المقادير والكميات المخصصة لكل فرد (Quantities per person). 
    مهمتك هي دمج هذه المعلومات واستخراج الوجبات مع مكوناتها وكمياتها الدقيقة للفرد الواحد.
    قم باستخراج البيانات وتنسيقها كـ JSON بالشكل التالي بدقة (يجب أن يكون الناتج JSON فقط بدون أي نصوص أخرى):
    {
      "meals": [
        {
          "day": "monday|tuesday|wednesday|thursday|friday|saturday|sunday (اختياري)",
          "type": "breakfast|lunch|dinner|suhoor|iftar",
          "name": "اسم الوجبة (مثلاً: الفطور، الغداء، العشاء)",
          "ingredients": [
            {
              "name": "اسم المادة بدقة (مثال: شاي، زيت زيتون، لحم بقر)",
              "quantityPerPerson": رقم (الكمية الدقيقة للفرد الواحد المذكورة في الوثيقة رقماً. مثلاً 125، 10، 1.5. لا تدع هذا الحقل فارغاً أو 0 إذا كان مذكوراً في الملف),
              "unit": "الوحدة (مثال: غ، كغ، لتر، مل، حبة، وحدة)"
            }
          ]
        }
      ]
    }
    ملاحظات هامة:
    - ابحث بدقة عن الكميات المخصصة لكل فرد في كامل الوثيقة واربطها بالمكونات المُناسبة في الوجبات.
    - قم بتوحيد الوحدات (مثلاً اجعل الغرام هو الأساس للأوزان الصغيرة "غ").
    - حافظ على أسماء المواد كما هي.
    - نوع الوجبة (type) يجب أن يكون فقط: "breakfast", "lunch", "dinner", "suhoor", "iftar".
    - اليوم (day) استنتجه من اسم اليوم في القائمة.
    - تأكد من أن quantityPerPerson رقم صالح وليس نصاً.
  `;

  const menuResponseSchema = {
    type: Type.OBJECT,
    properties: {
      meals: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            day: { type: Type.STRING },
            type: { type: Type.STRING },
            name: { type: Type.STRING },
            ingredients: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  quantityPerPerson: { type: Type.NUMBER },
                  unit: { type: Type.STRING }
                },
                required: ['name', 'quantityPerPerson', 'unit']
              }
            }
          },
          required: ['type', 'name', 'ingredients']
        }
      }
    },
    required: ['meals']
  };

  const parseResponseText = (text: string): Meal[] => {
    const jsonResponse = parseJsonSafely<any>(text);
    const list = Array.isArray(jsonResponse?.meals) ? jsonResponse.meals : [];
    return list.map((meal: any) => ({
      id: Math.random().toString(36).substring(2, 9),
      day: meal.day || 'monday',
      type: meal.type || 'lunch',
      name: meal.name || 'وجبة',
      ingredients: (meal.ingredients || []).map((ing: any) => ({
        id: Math.random().toString(36).substring(2, 9),
        name: ing.name || 'مادة مرجعية',
        quantityPerPerson: Number(ing.quantityPerPerson) || 0,
        unit: ing.unit || 'حبة'
      }))
    }));
  };

  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  const isExcel =
    name.endsWith('.xlsx') ||
    name.endsWith('.xls') ||
    name.endsWith('.csv') ||
    type.includes('excel') ||
    type.includes('spreadsheetml') ||
    type.includes('csv');

  if (isExcel) {
    onProgress?.('جاري قراءة محتوى دفتر الإكسيل...');
    const buffer = await file.arrayBuffer();
    const workbook = xlsx.read(buffer, { type: 'array' });

    let excelText = '';
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const csv = xlsx.utils.sheet_to_csv(sheet);
      excelText += `\n--- ورقة: ${sheetName} ---\n${csv}\n`;
    }

    onProgress?.('جاري تحليل المحتوى باستخدام الذكاء الاصطناعي...');
    const { text } = await generateWithModelFallback(
      ai,
      (model) => ({
        model,
        contents: prompt + '\n\n' + excelText,
        config: {
          responseMimeType: 'application/json',
          responseSchema: menuResponseSchema
        }
      }),
      onProgress
    );
    return parseResponseText(text);
  }

  const isImage =
    type.startsWith('image/') ||
    /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i.test(name);
  const supportedNonImageTypes = ['application/pdf', 'text/plain', 'text/csv', 'text/html'];
  if (!isImage && !supportedNonImageTypes.includes(type) && !name.endsWith('.pdf')) {
    throw new Error(
      `نوع الملف غير مدعوم للمعالجة المباشرة (${type || name}). يرجى رفع ملف إكسيل، PDF، أو صورة.`
    );
  }

  const prepared = isImage
    ? await prepareImageForGemini(file)
    : await readFileAsBase64(file).then(r => ({
        data: r.data,
        mimeType: type || (name.endsWith('.pdf') ? 'application/pdf' : 'text/plain')
      }));

  onProgress?.('جاري تحليل المحتوى باستخدام الذكاء الاصطناعي...');
  const { text } = await generateWithModelFallback(
    ai,
    (model) => ({
      model,
      contents: [
        prompt,
        {
          inlineData: {
            data: prepared.data,
            mimeType: prepared.mimeType
          }
        }
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: menuResponseSchema
      }
    }),
    onProgress
  );

  return parseResponseText(text);
};

export const analyzeDishImage = async (
  fileOrPrepared: File | PreparedImage,
  referenceMeal: Meal | null,
  rawApiKey: string,
  onProgress?: (msg: string) => void
): Promise<DishEvaluation> => {
  const apiKey = cleanApiKey(rawApiKey);
  if (!apiKey) {
    throw new Error('الرجاء توفير مفتاح API في الإعدادات أولاً.');
  }

  let prepared: PreparedImage;
  if ('data' in fileOrPrepared && typeof fileOrPrepared.data === 'string') {
    prepared = fileOrPrepared;
  } else {
    onProgress?.('جاري تجهيز وضغط الصورة للتحليل...');
    prepared = await prepareImageForGemini(fileOrPrepared as File);
  }

  onProgress?.('جاري تحليل الصورة باستخدام الذكاء الاصطناعي...');
  const ai = new GoogleGenAI({ apiKey });

  let prompt = `
    أنت خبير تغذية وطباخ محترف في الإطعام الجماعي.
    قم بتحليل صورة هذا الطبق واستخرج المكونات التي تراها بالعين المجردة مع تقدير كمياتها بالنسبة لفرد واحد.
  `;

  if (referenceMeal) {
    prompt += `
    وقارن الطبق المصور مع قائمة المقادير المخصصة لهذه الوجبة:
    اسم الوجبة: ${referenceMeal.name}
    المقادير المبرمجة للفرد:
    ${referenceMeal.ingredients.map(ing => `- ${ing.name}: ${ing.quantityPerPerson} ${ing.unit}`).join('\n')}
    
    قم بتقييم ما إذا كان الطبق في الصورة يطابق أو ينقص أو يزيد عن المقادير المبرمجة. هل هناك مكونات مفقودة؟ هل الكمية تبدو وفق المعايير؟
    `;
  }

  prompt += `
    قم بصياغة إجابتك كـ JSON بالشكل التالي:
    {
      "detectedIngredients": ["مكون 1 مع الكمية التقديرية", "مكون 2..."],
      "evaluation": "نص التقييم والمقارنة مع الوجبة المرجعية (إن وجدت)، مع ذكر النواقص والملاحظات حول جودة وكمية التقديم بصيغة احترافية.",
      "score": رقم من 1 إلى 10 يمثل مدى التطابق والوفرة والجودة
    }
  `;

  const dishSchema = {
    type: Type.OBJECT,
    properties: {
      detectedIngredients: {
        type: Type.ARRAY,
        items: { type: Type.STRING }
      },
      evaluation: { type: Type.STRING },
      score: { type: Type.NUMBER }
    },
    required: ['detectedIngredients', 'evaluation', 'score']
  };

  const { text } = await generateWithModelFallback(
    ai,
    (model) => ({
      model,
      contents: [
        prompt,
        {
          inlineData: {
            data: prepared.data,
            mimeType: prepared.mimeType
          }
        }
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: dishSchema
      }
    }),
    onProgress
  );

  const parsed = parseJsonSafely<any>(text);
  const rawScore = Number(parsed?.score);
  return {
    detectedIngredients: Array.isArray(parsed?.detectedIngredients)
      ? parsed.detectedIngredients.map((item: any) => String(item))
      : [],
    evaluation:
      typeof parsed?.evaluation === 'string' && parsed.evaluation.trim()
        ? parsed.evaluation
        : 'تم تحليل الصورة بنجاح.',
    score: Number.isFinite(rawScore) ? Math.min(10, Math.max(1, Math.round(rawScore))) : 5
  };
};
